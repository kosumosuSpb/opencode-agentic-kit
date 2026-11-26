import { randomUUID } from "node:crypto";
import { describeError, WorkflowError } from "../core/errors.ts";
import type { ReviewContext, ReviewLevel, ReviewRecord, ReviewService } from "../core/review.ts";
import { type ReviewResult, validateReviewResult } from "../core/review-result.ts";

export const REVIEW_SUBMIT = "agentic_review_submit";
export const REVIEW_FILES = "agentic_review_files";
export const REVIEW_READ = "agentic_review_read";
export const REVIEW_TOOLS = new Set([REVIEW_SUBMIT, REVIEW_FILES, REVIEW_READ]);
export const REVIEW_MARKER = "agenticKitReviewer";

export interface ReviewSubmission {
  messageId: string;
  callId: string;
  result: ReviewResult;
}

export interface ReviewSessionRuntime {
  create(id: string, context: ReviewContext): Promise<void>;
  run(id: string, context: ReviewContext): Promise<void>;
  verify(id: string, submission: ReviewSubmission): Promise<void>;
  interrupt(id: string): Promise<void>;
}

type ReviewLifecycle = Pick<ReviewService, "begin" | "assignSession" | "complete" | "abort">;
interface ActiveReview {
  context: ReviewContext;
  accepting: boolean;
  invalid: boolean;
  submission?: ReviewSubmission;
}

/** In-memory transport only. The durable lifecycle and its ownership remain in ReviewService. */
export class ReviewSessions {
  readonly #active = new Map<string, ActiveReview>();

  has(id: string): boolean {
    return this.#active.has(id);
  }

  accepts(id: string): boolean {
    return this.#active.get(id)?.accepting === true;
  }

  submit(id: string, messageId: string, callId: string, value: unknown): void {
    const active = this.#active.get(id);
    if (!active?.accepting) throw new WorkflowError("REVIEW_SESSION", "No active assigned Review session");
    if (active.submission !== undefined || active.invalid) {
      active.invalid = true;
      throw new WorkflowError("REVIEW_SUBMISSION", "A Review permits exactly one valid submission");
    }
    try {
      active.submission = { messageId, callId, result: validateReviewResult(value, active.context.criteria) };
    } catch (error) {
      active.invalid = true;
      throw error;
    }
  }

  async run(
    service: ReviewLifecycle,
    level: ReviewLevel,
    runtime: ReviewSessionRuntime,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ReviewRecord> {
    signal?.throwIfAborted();
    const { record, context } = await service.begin(level, signal);
    const id = `ses_${randomUUID().replaceAll("-", "")}`;
    const active: ActiveReview = { context, accepting: false, invalid: false };
    this.#active.set(id, active);
    const deadline = Date.now() + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new WorkflowError("REVIEW_TIMEOUT", "Reviewer exceeded the deadline")),
        timeoutMs,
      );
      cancel = () => reject(new WorkflowError("REVIEW_CANCELLED", "Review was cancelled"));
      signal?.addEventListener("abort", cancel, { once: true });
    });
    const assertActive = () => {
      if (signal?.aborted) throw new WorkflowError("REVIEW_CANCELLED", "Review was cancelled");
      if (Date.now() >= deadline) throw new WorkflowError("REVIEW_TIMEOUT", "Reviewer exceeded the deadline");
    };
    try {
      assertActive();
      const creation = runtime.create(id, context);
      // If creation returns after the deadline, clean up the late session as well.
      void creation
        .then(async () => {
          if (!this.#active.has(id)) await runtime.interrupt(id);
        })
        .catch(() => {});
      await Promise.race([creation, timeout]);
      assertActive();
      service.assignSession(record.id, id);
      active.accepting = true;
      await Promise.race([runtime.run(id, context), timeout]);
      active.accepting = false;
      const submission = active.submission;
      if (submission === undefined || active.invalid) {
        throw new WorkflowError("REVIEW_SUBMISSION", "Reviewer did not submit exactly one valid result");
      }
      await Promise.race([runtime.verify(id, submission), timeout]);
      assertActive();
      // Do not race the durable write against a timer: a successful commit must not be reported as aborted.
      return await service.complete(record.id, id, submission.result, assertActive);
    } catch (error) {
      active.accepting = false;
      this.#active.delete(id);
      try {
        service.abort(record.id, describeError(error));
      } finally {
        // A failed/unknown interrupt cannot revive the revoked submission capability.
        void runtime.interrupt(id).catch(() => {});
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (cancel) signal?.removeEventListener("abort", cancel);
      this.#active.delete(id);
    }
  }
}
