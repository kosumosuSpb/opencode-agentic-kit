import { type ApprovalBaseline, ApprovalService } from "../core/approval.ts";
import { CurrentCheckService } from "../core/current-checks.ts";
import { WorkflowError } from "../core/errors.ts";
import type { ProjectIdentity } from "../core/project.ts";
import { QualityService, type QualityServiceOptions } from "../core/quality.ts";
import { ReviewService } from "../core/review.ts";
import { TaskService } from "../core/tasks.ts";
import { TDDService } from "../core/tdd.ts";
import { ApprovalFiles } from "./approval-files.ts";
import { environmentStateToken, workflowFingerprint } from "./environment-state.ts";
import { ProcessExecutor } from "./process-executor.ts";
import { PythonQualityProfile } from "./python-quality-profile.ts";
import { PythonTestCommandProfile } from "./python-test-command.ts";
import { pythonWorkflowExecutor } from "./python-toolchain.ts";
import type { SqliteStore } from "./sqlite-store.ts";

type ReadApproval = () => ApprovalBaseline;

export function pythonProfile(project: ProjectIdentity): PythonQualityProfile {
  const {
    AGENTIC_UV_EXECUTABLE: uv,
    AGENTIC_PYTHON_EXECUTABLE: python,
    AGENTIC_CRAPPER_EXECUTABLE: crapper,
    AGENTIC_DRYER_EXECUTABLE: dryer,
    AGENTIC_MUTATOR_EXECUTABLE: mutator,
  } = process.env;
  return new PythonQualityProfile(project.root, {
    ...(uv === undefined ? {} : { trustedUvExecutable: uv }),
    ...(python === undefined ? {} : { trustedPythonExecutable: python }),
    ...(crapper ? { trustedCrapperExecutable: crapper } : {}),
    ...(dryer ? { trustedDryerExecutable: dryer } : {}),
    ...(mutator ? { trustedMutatorExecutable: mutator } : {}),
  });
}

export function qualityService(
  project: ProjectIdentity,
  store: SqliteStore,
  readApproval?: ReadApproval,
  onFailed?: QualityServiceOptions["onFailed"],
): QualityService {
  const tasks = new TaskService(project, store.tasks);
  const approval = new ApprovalService(tasks, store.approvals, new ApprovalFiles(project.root));
  return new QualityService({
    project,
    repository: store.quality,
    ...(onFailed === undefined ? {} : { onFailed }),
    profile: pythonProfile(project),
    executor: pythonWorkflowExecutor(project.root, new ProcessExecutor()),
    activeContext: () => {
      const baseline = readApproval ? readApproval() : approval.validateCurrent();
      return {
        taskId: baseline.taskId,
        approvalRevisionId: baseline.revisionId,
        specSha256: baseline.specSha256,
        planSha256: baseline.planSha256,
      };
    },
    fingerprint: async () => await workflowFingerprint(project.root, store.database),
  });
}

export function tddService(project: ProjectIdentity, store: SqliteStore, readApproval?: ReadApproval): TDDService {
  const tasks = new TaskService(project, store);
  const approval = new ApprovalService(tasks, store, new ApprovalFiles(project.root));
  const uv = process.env.AGENTIC_UV_EXECUTABLE;
  const profile = new PythonTestCommandProfile(project.root, uv === undefined ? {} : { trustedUvExecutable: uv });
  return new TDDService({
    project,
    repository: store.tdd,
    executor: pythonWorkflowExecutor(project.root, new ProcessExecutor()),
    resolveCommand: (command) => profile.resolve(command),
    approvedPlan: () => {
      readApproval?.();
      return approval.tddPlan();
    },
    approvedCycle: (id) => {
      readApproval?.();
      return approval.tddCycle(id);
    },
    activeContext: () => {
      const taskId = tasks.getActiveContext().taskId;
      if (!readApproval && !store.currentApproval(taskId)) return { taskId, approvalRevisionId: null };
      const baseline = readApproval ? readApproval() : approval.validateCurrent();
      return { taskId: baseline.taskId, approvalRevisionId: baseline.revisionId };
    },
    fingerprint: () => workflowFingerprint(project.root, store.database),
  });
}

export function currentCheckService(
  project: ProjectIdentity,
  store: SqliteStore,
  readApproval?: ReadApproval,
): CurrentCheckService {
  const approval = new ApprovalService(
    new TaskService(project, store.tasks),
    store.approvals,
    new ApprovalFiles(project.root),
  );
  const tdd = tddService(project, store, readApproval);
  const uv = process.env.AGENTIC_UV_EXECUTABLE;
  const profile = new PythonTestCommandProfile(project.root, uv === undefined ? {} : { trustedUvExecutable: uv });
  return new CurrentCheckService({
    project,
    repository: store.currentChecks,
    executor: pythonWorkflowExecutor(project.root, new ProcessExecutor()),
    resolveCommand: (command) => profile.resolve(command),
    contract: () => {
      const baseline = readApproval ? readApproval() : approval.validateCurrent();
      return {
        ...approval.tddPlan(),
        projectId: project.id,
        taskId: baseline.taskId,
        approvalRevisionId: baseline.revisionId,
      };
    },
    tddEvidence: () => tdd.evidence(),
    fingerprint: () => workflowFingerprint(project.root, store.database),
  });
}

export function reviewService(
  project: ProjectIdentity,
  store: SqliteStore,
  quality = qualityService(project, store),
  expectedQualityRunId?: string,
): ReviewService {
  const tasks = new TaskService(project, store.tasks);
  const approval = new ApprovalService(tasks, store.approvals, new ApprovalFiles(project.root));
  const tdd = tddService(project, store);
  const checks = currentCheckService(project, store);
  return new ReviewService({
    project,
    repository: store.reviews,
    activeContext: () => approval.validateCurrent(),
    currentApproval: (taskId) => store.approvals.currentApproval(taskId),
    readyQuality: async (level) => {
      const receipt = await (level === "verify" ? quality.readyVerify() : quality.readyFull());
      if (expectedQualityRunId !== undefined && receipt.id !== expectedQualityRunId) {
        throw new WorkflowError("STALE_REVIEW", "A newer Quality run superseded this command");
      }
      return receipt;
    },
    latestQuality: (level) => store.quality.latest(project.id, level),
    latestPreviousQuality: (level, taskId) => store.quality.latest(project.id, level, taskId),
    validatePreviousQuality: (run) => quality.validatePrevious(run),
    tddEvidence: () => tdd.evidence(),
    currentChecks: (fingerprint) => checks.ready(fingerprint),
    refreshChecks: (signal) => checks.ensure(signal),
    stateToken: () => environmentStateToken(store.database),
    fingerprint: () => workflowFingerprint(project.root, store.database),
  });
}
