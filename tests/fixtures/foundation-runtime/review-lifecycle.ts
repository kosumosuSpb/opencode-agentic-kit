import { ApprovalService } from "../../../src/core/approval.ts";
import { CurrentCheckService } from "../../../src/core/current-checks.ts";
import type { ProjectIdentity } from "../../../src/core/project.ts";
import { QualityService } from "../../../src/core/quality.ts";
import { ReviewService } from "../../../src/core/review.ts";
import { TaskService } from "../../../src/core/tasks.ts";
import { TDDService } from "../../../src/core/tdd.ts";
import { ApprovalFiles } from "../../../src/infrastructure/approval-files.ts";
import { environmentStateToken, workflowFingerprint } from "../../../src/infrastructure/environment-state.ts";
import { ProcessExecutor } from "../../../src/infrastructure/process-executor.ts";
import {
  PythonQualityProfile,
  type PythonQualityProfileOptions,
} from "../../../src/infrastructure/python-quality-profile.ts";
import { PythonTestCommandProfile } from "../../../src/infrastructure/python-test-command.ts";
import { pythonWorkflowExecutor } from "../../../src/infrastructure/python-toolchain.ts";
import type { SqliteStore } from "../../../src/infrastructure/sqlite-store.ts";

/** Exercise real Core services and persistence; only the model's conclusion is supplied by the test. */
export function reviewFixtureService(project: ProjectIdentity, store: SqliteStore, tools: PythonQualityProfileOptions) {
  const tasks = new TaskService(project, store.tasks);
  const approval = new ApprovalService(tasks, store.approvals, new ApprovalFiles(project.root));
  const current = () => approval.validateCurrent();
  const worktree = () => workflowFingerprint(project.root, store.database);
  const executor = pythonWorkflowExecutor(project.root, new ProcessExecutor());
  const testProfile = new PythonTestCommandProfile(project.root);
  const tdd = new TDDService({
    project,
    repository: store.tdd,
    executor,
    resolveCommand: (command) => testProfile.resolve(command),
    approvedPlan: () => approval.tddPlan(),
    approvedCycle: (id) => approval.tddCycle(id),
    activeContext: () => {
      const baseline = current();
      return { taskId: baseline.taskId, approvalRevisionId: baseline.revisionId };
    },
    fingerprint: worktree,
  });
  const quality = new QualityService({
    project,
    repository: store.quality,
    profile: new PythonQualityProfile(project.root, tools),
    executor,
    activeContext: () => {
      const baseline = current();
      return {
        taskId: baseline.taskId,
        approvalRevisionId: baseline.revisionId,
        specSha256: baseline.specSha256,
        planSha256: baseline.planSha256,
      };
    },
    fingerprint: worktree,
  });
  const checks = new CurrentCheckService({
    project,
    repository: store.currentChecks,
    executor,
    resolveCommand: (command) => testProfile.resolve(command),
    contract: () => {
      const baseline = current();
      return {
        ...approval.tddPlan(),
        projectId: project.id,
        taskId: baseline.taskId,
        approvalRevisionId: baseline.revisionId,
      };
    },
    tddEvidence: () => tdd.evidence(),
    fingerprint: worktree,
  });
  const review = new ReviewService({
    project,
    repository: store.reviews,
    activeContext: current,
    currentApproval: (taskId) => store.approvals.currentApproval(taskId),
    readyQuality: (level) => (level === "verify" ? quality.readyVerify() : quality.readyFull()),
    latestQuality: (level) => store.quality.latest(project.id, level),
    latestPreviousQuality: (level, taskId) => store.quality.latest(project.id, level, taskId),
    validatePreviousQuality: (run) => quality.validatePrevious(run),
    tddEvidence: () => tdd.evidence(),
    currentChecks: (fingerprint) => checks.ready(fingerprint),
    refreshChecks: () => checks.ensure(),
    stateToken: () => environmentStateToken(store.database),
    fingerprint: worktree,
  });
  return { review, quality, tdd, checks };
}
