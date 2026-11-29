import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { operationOwnerId } from "../process-owner.ts";
import type { ApprovalBaseline, ApprovalRevision } from "./approval.ts";
import { assertCurrentProofs, type CurrentProof } from "./current-checks.ts";
import { acceptanceCriterionIds, approvedPlanCycles } from "./design-contract.ts";
import { WorkflowError } from "./errors.ts";
import type { ProjectIdentity } from "./project.ts";
import type { QualityRun } from "./quality.ts";
import { type ReviewResult, validateReviewResult } from "./review-result.ts";
import { assertTddPlanEvidence, type TddEvidenceView } from "./tdd.ts";

export type ReviewLevel = "verify" | "full";
export type ReviewStatus = "pending" | "passed" | "rejected" | "exception" | "aborted";

export interface ReviewBinding {
  projectId: string;
  taskId: string;
  approvalRevisionId: string;
  specSha256: string;
  planSha256: string;
  fingerprint: string;
  level: ReviewLevel;
  qualityRunId: string;
  qualitySha256: string;
  tddSha256: string;
}

type EarlierLevel = "fast" | "verify";

export type PreviousQuality =
  | { level: EarlierLevel; status: "missing" }
  | {
      level: EarlierLevel;
      status: "current" | "historical" | "stale" | "failed" | "aborted" | "pending";
      runId: string;
      runStatus: QualityRun["status"];
      fingerprint: string;
      approvalRevisionId: string;
      completedAt: string | null;
    };

export interface ReviewContext {
  binding: ReviewBinding;
  spec: string;
  plan: string;
  criteria: string[];
  quality: QualityRun;
  previousQuality: PreviousQuality[];
  tdd: TddEvidenceView;
  currentChecks: CurrentProof[];
}

export interface ReviewRecord extends ReviewBinding {
  id: string;
  ownerId: string;
  ownerPid: number;
  sessionId: string | null;
  status: ReviewStatus;
  startedAt: string;
  completedAt: string | null;
  result: ReviewResult | null;
  failure: string | null;
}

/** Project-scoped storage. Writes must execute the guard inside the same transaction as the mutation. */
export interface ReviewRepository {
  /** Reserve exclusively per task and level, recovering only dead-owner reservations. */
  reserve(record: ReviewRecord, assertCurrent: () => void): void;
  get(id: string): ReviewRecord | undefined;
  /** Includes unsuccessful and pending runs, ordered by reservation, not completion. */
  latest(taskId: string, level: ReviewLevel): ReviewRecord | undefined;
  /** Atomic compare-and-swap of the exact expected record; never overwrite a terminal record. */
  replace(expected: ReviewRecord, next: ReviewRecord, assertCurrent: () => void): void;
}

export interface ReviewServiceOptions {
  project: ProjectIdentity;
  repository: ReviewRepository;
  /** Uses ApprovalService.validateCurrent(), including published-file verification. */
  activeContext: () => ApprovalBaseline;
  currentApproval: (taskId: string) => ApprovalRevision | undefined;
  /** Uses QualityService.readyVerify()/readyFull(), never a raw receipt lookup. */
  readyQuality: (level: ReviewLevel) => Promise<QualityRun>;
  latestQuality: (level: ReviewLevel) => QualityRun | undefined;
  latestPreviousQuality: (level: EarlierLevel, taskId: string) => QualityRun | undefined;
  validatePreviousQuality: (run: QualityRun) => Promise<void>;
  /** Uses TDDService.evidence(), not model-supplied reports. */
  tddEvidence: () => TddEvidenceView;
  currentChecks: (fingerprint: string) => CurrentProof[];
  refreshChecks: (signal?: AbortSignal) => Promise<void>;
  stateToken: () => string;
  fingerprint: () => Promise<string>;
  reviewId?: () => string;
  ownerId?: string;
  ownerPid?: number;
  now?: () => string;
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function evidenceDigest(value: unknown): string {
  // Stable across persistence round trips, regardless of object property order.
  return digest(
    JSON.stringify(value, (_key, item: unknown) => {
      if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
      return Object.fromEntries(
        Object.entries(item).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
      );
    }),
  );
}

export function reviewRecordDigest(record: ReviewRecord): string {
  return evidenceDigest(record);
}

function stale(): never {
  throw new WorkflowError("STALE_REVIEW", "Task, Approval, worktree or evidence changed during Review");
}

function assertBinding(expected: ReviewBinding, current: ReviewBinding): void {
  if (Object.entries(current).some(([key, value]) => expected[key as keyof ReviewBinding] !== value)) stale();
}

function previousQualityStatus(level: EarlierLevel, run: QualityRun, current: QualityRun) {
  if (
    run.level !== level ||
    run.projectId !== current.projectId ||
    run.taskId !== current.taskId ||
    run.approvalRevisionId !== current.approvalRevisionId ||
    run.specSha256 !== current.specSha256 ||
    run.planSha256 !== current.planSha256
  )
    return "stale";
  if (run.status !== "passed") return run.status;
  return run.fingerprint === current.fingerprint ? "current" : "historical";
}

export class ReviewService {
  readonly #options: ReviewServiceOptions;
  readonly #ownerId: string;
  readonly #ownerPid: number;
  readonly #now: () => string;
  readonly #reviewId: () => string;

  constructor(options: ReviewServiceOptions) {
    this.#options = options;
    this.#ownerId = options.ownerId ?? operationOwnerId();
    this.#ownerPid = options.ownerPid ?? process.pid;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#reviewId = options.reviewId ?? randomUUID;
  }

  async begin(level: ReviewLevel, signal?: AbortSignal): Promise<{ record: ReviewRecord; context: ReviewContext }> {
    signal?.throwIfAborted();
    const baseline = this.#options.activeContext();
    this.#historical();
    await this.#options.refreshChecks(signal);
    if (!isDeepStrictEqual(baseline, this.#options.activeContext())) stale();
    const context = await this.#capture(level);
    const record: ReviewRecord = {
      ...context.binding,
      id: this.#reviewId(),
      ownerId: this.#ownerId,
      ownerPid: this.#ownerPid,
      sessionId: null,
      status: "pending",
      startedAt: this.#now(),
      completedAt: null,
      result: null,
      failure: null,
    };
    this.#options.repository.reserve(record, () => {
      signal?.throwIfAborted();
      this.#assertCurrent(record);
    });
    return { record, context };
  }

  assignSession(id: string, sessionId: string): ReviewRecord {
    const record = this.#ownedPending(id);
    if (!sessionId.trim() || record.sessionId !== null) {
      throw new WorkflowError("INVALID_REVIEW_SESSION", "Review session must be assigned exactly once");
    }
    const next = { ...record, sessionId };
    this.#options.repository.replace(record, next, () => this.#assertCurrent(record));
    return next;
  }

  /** Called by the trusted adapter after successful completion of the assigned session. */
  async complete(
    id: string,
    sessionId: string,
    output: unknown,
    assertActive: () => void = () => {},
  ): Promise<ReviewRecord> {
    assertActive();
    const record = this.#ownedPending(id);
    if (record.sessionId === null || record.sessionId !== sessionId) {
      throw new WorkflowError("REVIEW_SESSION_MISMATCH", "Result must originate in the assigned Review session");
    }
    const context = await this.#capture(record.level);
    assertBinding(record, context.binding);
    const result = validateReviewResult(output, context.criteria);
    const status = { pass: "passed", reject: "rejected", exception: "exception" } as const;
    const next: ReviewRecord = { ...record, result, status: status[result.verdict], completedAt: this.#now() };
    this.#options.repository.replace(record, next, () => {
      this.#assertCurrent(record);
      assertActive();
    });
    return next;
  }

  abort(id: string, reason: string): ReviewRecord {
    const record = this.#ownedPending(id);
    const next: ReviewRecord = {
      ...record,
      status: "aborted",
      completedAt: this.#now(),
      failure: reason.trim().slice(0, 4096) || "Review interrupted",
    };
    // Abort must be possible even when the task, baseline or evidence became stale.
    this.#options.repository.replace(record, next, () => {});
    return next;
  }

  async ready(level: ReviewLevel): Promise<ReviewRecord> {
    const baseline = this.#options.activeContext();
    const record = this.#options.repository.latest(baseline.taskId, level);
    if (record && record.approvalRevisionId !== baseline.revisionId) stale();
    this.#historical();
    if (record?.status !== "passed" || record.sessionId === null || record.completedAt === null) {
      throw new WorkflowError("REVIEW_NOT_PASSED", "The latest Review must be completed and passed");
    }
    if (record.approvalRevisionId !== baseline.revisionId || record.taskId !== baseline.taskId) stale();
    const context = await this.#capture(level);
    assertBinding(record, context.binding);
    this.assertReadyRecord(record);
    return record;
  }

  /** Synchronous guard for a caller publishing a decision inside the storage transaction.
   * Must follow ready(), which also validates filesystem evidence and fingerprint.
   */
  assertReadyRecord(record: ReviewRecord): void {
    if (
      record.status !== "passed" ||
      record.sessionId === null ||
      record.completedAt === null ||
      record.failure !== null
    ) {
      throw new WorkflowError("REVIEW_NOT_PASSED", "The latest Review must be completed and passed");
    }
    const latest = this.#options.latestQuality(record.level);
    if (latest === undefined) stale();
    const context = this.#context(record.level, latest);
    assertBinding(record, context.binding);
    if (validateReviewResult(record.result, context.criteria).verdict !== "pass") {
      throw new WorkflowError("INVALID_REVIEW_RESULT", "Persisted PASS has contradictory result fields");
    }
    if (!isDeepStrictEqual(record, this.#options.repository.latest(record.taskId, record.level))) stale();
  }

  #ownedPending(id: string): ReviewRecord {
    const record = this.#options.repository.get(id);
    if (record?.status !== "pending") {
      throw new WorkflowError("REVIEW_NOT_PENDING", "Review is missing or no longer pending", { id });
    }
    if (
      record.projectId !== this.#options.project.id ||
      record.ownerId !== this.#ownerId ||
      record.ownerPid !== this.#ownerPid
    ) {
      throw new WorkflowError("REVIEW_OWNER_MISMATCH", "Review belongs to a different owner", { id });
    }
    return record;
  }

  async #capture(level: ReviewLevel): Promise<ReviewContext> {
    this.#historical();
    const baseline = this.#options.activeContext();
    const token = this.#options.stateToken();
    const receipt = await this.#options.readyQuality(level);
    const previous = this.#previous(receipt);
    for (const { summary, run } of previous) {
      if (summary.status === "current" && run) await this.#options.validatePreviousQuality(run);
    }
    const fingerprint = await this.#options.fingerprint();
    if (
      fingerprint !== receipt.fingerprint ||
      token !== this.#options.stateToken() ||
      !isDeepStrictEqual(baseline, this.#options.activeContext())
    )
      stale();
    const context = this.#context(level, receipt, previous);
    this.#assertCurrent(context.binding);
    return context;
  }

  #assertCurrent(expected: ReviewBinding): void {
    const latest = this.#options.latestQuality(expected.level);
    if (latest === undefined) stale();
    assertBinding(expected, this.#context(expected.level, latest).binding);
  }

  #historical(): void {
    const baseline = this.#options.activeContext();
    const revision = this.#options.currentApproval(baseline.taskId);
    if (!revision || revision.id !== baseline.revisionId) stale();
    assertTddPlanEvidence(this.#options.tddEvidence(), {
      projectId: this.#options.project.id,
      taskId: baseline.taskId,
      approvalRevisionId: baseline.revisionId,
      cycles: approvedPlanCycles(revision.planContent),
      criteria: acceptanceCriterionIds(revision.specContent, "Spec"),
    });
  }

  #previous(receipt: QualityRun): { summary: PreviousQuality; run?: QualityRun }[] {
    const levels: EarlierLevel[] = receipt.level === "full" ? ["fast", "verify"] : ["fast"];
    return levels.map((level) => {
      const run = this.#options.latestPreviousQuality(level, receipt.taskId);
      if (!run) return { summary: { level, status: "missing" } };
      return {
        run,
        summary: {
          level,
          status: previousQualityStatus(level, run, receipt),
          runId: run.id,
          runStatus: run.status,
          fingerprint: run.fingerprint,
          approvalRevisionId: run.approvalRevisionId,
          completedAt: run.completedAt,
        },
      };
    });
  }

  #context(level: ReviewLevel, receipt: QualityRun, previous = this.#previous(receipt)): ReviewContext {
    const { project, activeContext, currentApproval, tddEvidence } = this.#options;
    const baseline = activeContext();
    const revision = currentApproval(baseline.taskId);
    if (
      revision?.status !== "current" ||
      revision.taskId !== baseline.taskId ||
      revision.id !== baseline.revisionId ||
      revision.specSha256 !== baseline.specSha256 ||
      revision.planSha256 !== baseline.planSha256 ||
      digest(revision.specContent) !== baseline.specSha256 ||
      digest(revision.planContent) !== baseline.planSha256 ||
      receipt.status !== "passed" ||
      receipt.completedAt === null ||
      receipt.level !== level ||
      receipt.projectId !== project.id ||
      receipt.taskId !== baseline.taskId ||
      receipt.approvalRevisionId !== baseline.revisionId ||
      receipt.specSha256 !== baseline.specSha256 ||
      receipt.planSha256 !== baseline.planSha256
    )
      stale();
    const tdd = tddEvidence();
    if (
      [...tdd.completed, ...tdd.audit].some(
        (operation) =>
          operation.projectId !== project.id ||
          operation.taskId !== baseline.taskId ||
          operation.approvalRevisionId !== baseline.revisionId,
      )
    )
      stale();
    this.#historical();
    const currentChecks = this.#options.currentChecks(receipt.fingerprint);
    assertCurrentProofs(
      currentChecks,
      {
        projectId: project.id,
        taskId: baseline.taskId,
        approvalRevisionId: baseline.revisionId,
        cycles: approvedPlanCycles(revision.planContent),
        criteria: acceptanceCriterionIds(revision.specContent, "Spec"),
      },
      receipt.fingerprint,
    );
    return {
      binding: {
        projectId: project.id,
        taskId: baseline.taskId,
        approvalRevisionId: baseline.revisionId,
        specSha256: baseline.specSha256,
        planSha256: baseline.planSha256,
        fingerprint: receipt.fingerprint,
        level,
        qualityRunId: receipt.id,
        qualitySha256: evidenceDigest({ receipt, previous }),
        tddSha256: evidenceDigest({ tdd, currentChecks, stateToken: this.#options.stateToken() }),
      },
      spec: revision.specContent,
      plan: revision.planContent,
      criteria: acceptanceCriterionIds(revision.specContent, "Spec"),
      quality: structuredClone(receipt),
      previousQuality: previous.map(({ summary }) => summary),
      tdd: structuredClone(tdd),
      currentChecks: structuredClone(currentChecks),
    };
  }
}
