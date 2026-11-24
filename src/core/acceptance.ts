import { isDeepStrictEqual } from "node:util";
import { WorkflowError } from "./errors.ts";
import { type ReviewRecord, reviewRecordDigest } from "./review.ts";
import type { TaskRecord } from "./tasks.ts";

export interface AcceptanceReceipt {
  taskId: string;
  reviewId: string;
  qualityRunId: string;
  reviewSha256: string;
  acceptedAt: string;
  sessionId: string;
}

export interface AcceptanceRepository {
  get(taskId: string): AcceptanceReceipt | undefined;
  /** Run guard and write receipt + task completion atomically. */
  accept(receipt: AcceptanceReceipt, guard: () => void): void;
}

export interface AcceptanceConfirmation {
  kind: "confirm";
  taskId: string;
  review: ReviewRecord;
}

export type AcceptancePreparation = AcceptanceConfirmation | { kind: "accepted"; receipt: AcceptanceReceipt };

interface AcceptanceOptions {
  activeTask: () => TaskRecord;
  readyReview: () => Promise<ReviewRecord>;
  assertReadyReview: (review: ReviewRecord) => void;
  repository: AcceptanceRepository;
  now?: () => string;
}

function stale(): never {
  throw new WorkflowError("STALE_ACCEPTANCE", "Task or FULL Review changed after confirmation; run /accept again");
}

export class AcceptanceService {
  readonly #options: AcceptanceOptions;

  constructor(options: AcceptanceOptions) {
    this.#options = options;
  }

  async prepare(reviewId?: string): Promise<AcceptancePreparation> {
    const task = this.#options.activeTask();
    const accepted = this.#completed(task);
    if (accepted) {
      if (reviewId !== undefined && reviewId !== accepted.reviewId) stale();
      return { kind: "accepted", receipt: accepted };
    }
    const review = await this.#options.readyReview();
    if (review.level !== "full" || review.status !== "passed" || review.taskId !== task.id) stale();
    if (reviewId !== undefined && review.id !== reviewId) stale();
    if (!isDeepStrictEqual(this.#options.activeTask(), task)) stale();
    return { kind: "confirm", taskId: task.id, review: structuredClone(review) };
  }

  /** Only called by the trusted command adapter after explicit human permission. */
  async acceptPrepared(
    prepared: AcceptanceConfirmation,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<AcceptanceReceipt> {
    signal?.throwIfAborted();
    if (!sessionId.trim()) throw new WorkflowError("ACCEPTANCE_SESSION", "Acceptance requires a human command session");
    const task = this.#options.activeTask();
    if (task.id !== prepared.taskId || prepared.review.taskId !== task.id) stale();
    const prior = this.#completed(task);
    if (prior) {
      if (prior.reviewId !== prepared.review.id || prior.reviewSha256 !== reviewRecordDigest(prepared.review)) stale();
      return prior;
    }
    const review = await this.#options.readyReview();
    if (review.level !== "full" || review.status !== "passed" || !isDeepStrictEqual(review, prepared.review)) stale();
    const receipt: AcceptanceReceipt = {
      taskId: task.id,
      reviewId: review.id,
      qualityRunId: review.qualityRunId,
      reviewSha256: reviewRecordDigest(review),
      acceptedAt: (this.#options.now ?? (() => new Date().toISOString()))(),
      sessionId,
    };
    this.#options.repository.accept(receipt, () => {
      signal?.throwIfAborted();
      if (!isDeepStrictEqual(this.#options.activeTask(), task)) stale();
      this.#options.assertReadyReview(review);
    });
    return receipt;
  }

  #completed(task: TaskRecord): AcceptanceReceipt | undefined {
    const receipt = this.#options.repository.get(task.id);
    if (task.completedAt === null && receipt === undefined) return undefined;
    if (receipt === undefined || receipt.taskId !== task.id || receipt.acceptedAt !== task.completedAt) {
      throw new WorkflowError("INVALID_ACCEPTANCE", "Task completion has no matching acceptance receipt");
    }
    return receipt;
  }
}
