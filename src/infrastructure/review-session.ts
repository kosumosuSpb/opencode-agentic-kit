import { randomUUID } from "node:crypto";
import { describeError } from "../core/errors.ts";
import type { ReviewContext, ReviewLevel, ReviewRecord, ReviewService } from "../core/review.ts";
import { type ReviewResult, validateReviewResult } from "../core/review-result.ts";
import { type IndependentRuntime, IndependentSessions } from "./independent-sessions.ts";

export const REVIEW_SUBMIT = "agentic_review_submit";
export const REVIEW_FILES = "agentic_review_files";
export const REVIEW_READ = "agentic_review_read";
export const REVIEW_TOOLS = new Set([REVIEW_SUBMIT, REVIEW_FILES, REVIEW_READ]);
export const REVIEW_MARKER = "agenticKitReviewer";

export type ReviewSessionRuntime = IndependentRuntime<ReviewContext, ReviewResult>;
type ReviewLifecycle = Pick<ReviewService, "begin" | "assignSession" | "complete" | "abort">;

/** Review owns its inputs and durable lifecycle, while the session transport owns submission. */
export class ReviewSessions {
  readonly #transport = new IndependentSessions<ReviewContext, ReviewResult>("REVIEW", "Reviewer", (value, context) =>
    validateReviewResult(value, context.criteria),
  );

  has(id: string): boolean {
    return this.#transport.has(id);
  }

  accepts(id: string): boolean {
    return this.#transport.accepts(id);
  }

  submit(id: string, messageId: string, callId: string, value: unknown): void {
    this.#transport.submit(id, messageId, callId, value);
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
    return await this.#transport.run(
      id,
      context,
      runtime,
      {
        assign: () => service.assignSession(record.id, id),
        complete: (result, assertActive) => service.complete(record.id, id, result, assertActive),
        abort: (error) => service.abort(record.id, describeError(error)),
      },
      timeoutMs,
      signal,
    );
  }
}
