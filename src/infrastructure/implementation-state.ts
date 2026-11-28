import { type ApprovalBaseline, ApprovalService } from "../core/approval.ts";
import { describeError, WorkflowError } from "../core/errors.ts";
import type { ProjectIdentity } from "../core/project.ts";
import type { ReviewRecord } from "../core/review.ts";
import { TaskService } from "../core/tasks.ts";
import { assertTddTransition, type TddEvidenceView, type TddPlanContract } from "../core/tdd.ts";
import { ApprovalFiles } from "./approval-files.ts";
import { environmentRevision, workflowFingerprint } from "./environment-state.ts";
import { ProcessExecutor } from "./process-executor.ts";
import { type EnvironmentInspection, PythonEnvironment } from "./python-environment.ts";
import type { SqliteStore } from "./sqlite-store.ts";
import { currentCheckService, pythonProfile, qualityService, tddService } from "./workflow-services.ts";

export function implementationProgress(plan: Pick<TddPlanContract, "cycles" | "criteria">, history: TddEvidenceView) {
  return plan.cycles.map((cycle) => {
    const completed = history.completed.filter((item) => item.cycleId === cycle.id);
    const next: string[] = [];
    for (const stage of ["red", "green", "refactor"] as const) {
      for (const scope of ["feature", "regression"] as const) {
        try {
          assertTddTransition(completed, { stage, scope });
          next.push(`${stage}/${scope}`);
        } catch {
          // The Core owns stage ordering and duplicate rejection.
        }
      }
    }
    return {
      ...cycle,
      completed: completed.map((item) => `${item.stage}/${item.scope}`),
      next,
      complete: completed.length === 6,
    };
  });
}

function diagnostic(check: () => unknown): string {
  try {
    check();
    return "current";
  } catch (error) {
    return implementationText(describeError(error));
  }
}
async function asyncDiagnostic(check: () => Promise<unknown>): Promise<string> {
  try {
    await check();
    return "current";
  } catch (error) {
    return implementationText(describeError(error));
  }
}

export function requireImplementationEnvironment(inspection: EnvironmentInspection): void {
  const missing = [...inspection.missing];
  if (inspection.backend === "system") missing.push("prepared project .venv");
  if (!inspection.python || !inspection.probe) missing.push("Python toolchain");
  if (missing.length || inspection.dependencyCheck !== "passed") {
    throw new WorkflowError(
      "IMPLEMENTATION_ENVIRONMENT_BLOCKED",
      `Inspect with /env inspect, then explicitly confirm /env prepare before /implement. Missing: ${missing.join(", ") || "dependency verification"}`,
    );
  }
}

/** Readiness is recomputed from durable Core evidence, never from the Developer's prose. */
export class ImplementationState {
  readonly approval: ApprovalService;
  readonly tdd;
  readonly quality;
  readonly checks;
  readonly #readApproval: () => ApprovalBaseline;
  readonly #project: ProjectIdentity;
  readonly #store: SqliteStore;
  constructor(project: ProjectIdentity, store: SqliteStore, assertGrant?: (baseline: ApprovalBaseline) => void) {
    this.#project = project;
    this.#store = store;
    this.approval = new ApprovalService(
      new TaskService(project, store.tasks),
      store.approvals,
      new ApprovalFiles(project.root),
    );
    this.#readApproval = () => {
      const baseline = this.approval.validateCurrent();
      assertGrant?.(baseline);
      return baseline;
    };
    const readApproval = assertGrant ? this.#readApproval : undefined;
    this.tdd = tddService(project, store, readApproval);
    this.quality = qualityService(project, store, readApproval);
    this.checks = currentCheckService(project, store, readApproval);
  }

  async inspect(signal?: AbortSignal) {
    const baseline = this.approval.validateCurrent();
    const revision = environmentRevision(this.#store.database);
    const inspection = await new PythonEnvironment(
      this.#project.root,
      pythonProfile(this.#project),
      new ProcessExecutor(),
    ).inspect(signal);
    const state = await this.evidence();
    signal?.throwIfAborted();
    if (
      JSON.stringify(baseline) !== JSON.stringify(this.approval.validateCurrent()) ||
      revision !== environmentRevision(this.#store.database)
    )
      throw new WorkflowError(
        "IMPLEMENTATION_CHANGED",
        "Task, Approval or environment changed during preflight; retry /implement",
      );
    return { ...state, environment: inspection };
  }

  async evidence() {
    const baseline = this.#readApproval();
    const target = new TaskService(this.#project, this.#store.tasks).getActiveContext();
    const plan = this.approval.tddPlan();
    const history = this.tdd.history();
    const fingerprint = await workflowFingerprint(this.#project.root, this.#store.database);
    const tdd = diagnostic(() => this.tdd.evidence());
    const fast = await asyncDiagnostic(() => this.quality.readyFast());
    const currentChecks = tdd === "current" ? diagnostic(() => this.checks.ready(fingerprint)) : "TDD incomplete";
    const latestFast = this.#store.quality.latest(this.#project.id, "fast");
    const reviewContext = implementationReviews(
      [this.#store.reviews.latest(baseline.taskId, "verify"), this.#store.reviews.latest(baseline.taskId, "full")],
      baseline.revisionId,
      fingerprint,
    );
    const review = reviewContext.current;
    const next = implementationHint({ tdd, fast, currentChecks, ...(review === undefined ? {} : { review }) });
    return {
      project: this.#project,
      target,
      approval: baseline,
      fingerprint,
      cycles: implementationProgress(plan, history),
      tdd,
      fast,
      currentChecks,
      next,
      reviews: reviewContext.reviews,
      recentFast:
        latestFast?.taskId === baseline.taskId && latestFast.approvalRevisionId === baseline.revisionId
          ? {
              id: latestFast.id,
              status: latestFast.status,
              fingerprint: latestFast.fingerprint,
              commands: latestFast.commands
                .slice(-3)
                .map((command) => ({ tool: command.tool, ...boundedExecution(command) })),
            }
          : null,
      recentChecks: this.#store.currentChecks
        .history(baseline.taskId, baseline.revisionId)
        .slice(-3)
        .map((check) => ({
          id: check.binding.runId,
          status: check.status,
          failure: check.failure && implementationText(check.failure),
          result: check.result && boundedExecution(check.result),
        })),
      recentAttempts: history.audit.slice(-5).map((item) => ({
        id: item.id,
        cycle: item.cycleId,
        stage: item.stage,
        scope: item.scope,
        status: item.status,
        failure: item.failure && implementationText(item.failure),
        result: item.result && boundedExecution(item.result),
      })),
    };
  }
}

export function boundedExecution(result: {
  exitCode: number | null;
  termination: string;
  outputSha256: string;
  outputExcerpt: string;
  testEvidenceFailure?: string;
}) {
  return {
    exitCode: result.exitCode,
    termination: result.termination,
    outputSha256: result.outputSha256,
    outputExcerpt: implementationText(result.outputExcerpt),
    testEvidenceFailure: result.testEvidenceFailure && implementationText(result.testEvidenceFailure),
  };
}

export function implementationText(text: string): string {
  let output = text
    .replace(/((?:api[_-]?key|token|password|secret)\s*[=:]\s*)\S+/giu, "$1[REDACTED]")
    .replace(/(Bearer\s+)\S+/giu, "$1[REDACTED]");
  for (const [name, value] of Object.entries(process.env)) {
    if (value && /key|token|password|secret|credential|authorization/iu.test(name))
      output = output.replaceAll(value, "[REDACTED]");
  }
  return output.slice(-4000);
}

export function implementationHint(state: {
  tdd: string;
  fast: string;
  currentChecks: string;
  review?: string;
}): string {
  if (state.review === "pending") return "Wait for the current Reviewer conclusion";
  if (["rejected", "exception", "aborted"].includes(state.review ?? ""))
    return "Continue /implement to resolve the current Review findings or exception";
  if (state.tdd !== "current") return "Continue /implement with the missing approved TDD runs";
  if (state.fast !== "current") return "Continue /implement and run FAST";
  if (state.currentChecks !== "current") return "Continue /implement and refresh approved current checks";
  return "IMPLEMENTATION EVIDENCE READY: use /review";
}

type ImplementationReview = Pick<
  ReviewRecord,
  "id" | "approvalRevisionId" | "fingerprint" | "status" | "startedAt" | "result"
>;
export function implementationReviews(
  records: readonly (ImplementationReview | undefined)[],
  revisionId: string,
  fingerprint: string,
) {
  const reviews = records
    .filter(
      (review): review is ImplementationReview => review !== undefined && review.approvalRevisionId === revisionId,
    )
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return {
    current: reviews.find((item) => item.fingerprint === fingerprint)?.status,
    reviews: reviews.map((item) => ({
      id: item.id,
      status: item.status,
      current: item.fingerprint === fingerprint,
      summary: item.result && implementationText(item.result.summary),
      findings: item.result?.findings
        .slice(0, 10)
        .map((finding) => ({ ...finding, description: implementationText(finding.description) })),
    })),
  };
}
