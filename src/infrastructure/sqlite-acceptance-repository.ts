import type { AcceptanceReceipt, AcceptanceRepository } from "../core/acceptance.ts";
import { WorkflowError } from "../core/errors.ts";
import { reviewRecordDigest } from "../core/review.ts";
import { environmentRevision } from "./environment-state.ts";
import { recoverPendingOperations } from "./operation-recovery.ts";
import type { SqliteDatabase } from "./sqlite-database.ts";
import type { SqliteReviewRepository } from "./sqlite-review-repository.ts";
import type { SqliteTaskRepository } from "./sqlite-task-repository.ts";

export class SqliteAcceptanceRepository implements AcceptanceRepository {
  constructor(
    readonly database: SqliteDatabase,
    readonly tasks: SqliteTaskRepository,
    readonly reviews: SqliteReviewRepository,
  ) {}

  get(taskId: string): AcceptanceReceipt | undefined {
    const receipt = this.database
      .query<AcceptanceReceipt, [string]>(
        `SELECT task_id AS taskId, review_id AS reviewId, quality_run_id AS qualityRunId,
       review_sha256 AS reviewSha256, accepted_at AS acceptedAt, session_id AS sessionId
       FROM acceptance_receipts WHERE task_id = ?`,
      )
      .get(taskId);
    if (receipt === null) return undefined;
    const review = this.reviews.get(receipt.reviewId);
    if (
      review?.taskId !== taskId ||
      review.level !== "full" ||
      review.status !== "passed" ||
      review.qualityRunId !== receipt.qualityRunId ||
      reviewRecordDigest(review) !== receipt.reviewSha256 ||
      this.tasks.byId(taskId)?.completedAt !== receipt.acceptedAt
    ) {
      throw new WorkflowError(
        "INVALID_ACCEPTANCE",
        "Stored acceptance does not match the completed task and FULL Review",
      );
    }
    return receipt;
  }

  accept(receipt: AcceptanceReceipt, guard: () => void): void {
    this.database.transaction(() => {
      environmentRevision(this.database);
      if (this.tasks.activeOpen()?.id !== receipt.taskId || this.get(receipt.taskId) !== undefined) {
        throw new WorkflowError("STALE_ACCEPTANCE", "Task is no longer open and active");
      }
      const review = this.reviews.latest(receipt.taskId, "full");
      if (
        review?.id !== receipt.reviewId ||
        review.status !== "passed" ||
        review.qualityRunId !== receipt.qualityRunId ||
        reviewRecordDigest(review) !== receipt.reviewSha256
      ) {
        throw new WorkflowError("STALE_ACCEPTANCE", "Acceptance must reference the latest passed FULL Review");
      }
      recoverPendingOperations(this.database);
      // Do not close a task with work in flight, including independent FAST/VERIFY operations.
      const pending = this.database
        .query<{ pending: number }, [string, string, string, string, string]>(`
        SELECT 1 AS pending WHERE EXISTS (SELECT 1 FROM approval_revisions WHERE task_id = ? AND status = 'pending')
          OR EXISTS (SELECT 1 FROM tdd_operations WHERE task_id = ? AND status = 'pending')
          OR EXISTS (SELECT 1 FROM quality_runs WHERE task_id = ? AND status = 'pending')
          OR EXISTS (SELECT 1 FROM review_runs WHERE task_id = ? AND status = 'pending')
          OR EXISTS (SELECT 1 FROM current_checks WHERE task_id = ? AND json_extract(document, '$.status') = 'pending')
      `)
        .get(receipt.taskId, receipt.taskId, receipt.taskId, receipt.taskId, receipt.taskId);
      if (pending !== null)
        throw new WorkflowError(
          "ACCEPTANCE_PENDING",
          "Pending workflow work may have active owners or surviving subprocesses; finish it and retry. For unknown identities, see docs/worklogs/WF-04.md#manual-recovery",
        );
      guard();
      this.database.execute(
        `INSERT INTO acceptance_receipts(task_id, review_id, quality_run_id, review_sha256, accepted_at, session_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
        receipt.taskId,
        receipt.reviewId,
        receipt.qualityRunId,
        receipt.reviewSha256,
        receipt.acceptedAt,
        receipt.sessionId,
      );
      this.database.execute(
        "UPDATE tasks SET completed_at = ? WHERE id = ? AND completed_at IS NULL",
        receipt.acceptedAt,
        receipt.taskId,
      );
      if (this.get(receipt.taskId) === undefined)
        throw new WorkflowError("INVALID_ACCEPTANCE", "Acceptance publication failed");
    });
  }
}
