import { isDeepStrictEqual } from "node:util";
import { acceptanceCriterionIds } from "../core/design-contract.ts";
import { WorkflowError } from "../core/errors.ts";
import type { ReviewLevel, ReviewRecord, ReviewRepository } from "../core/review.ts";
import { validateReviewResult } from "../core/review-result.ts";
import { processIsAlive } from "../process-owner.ts";
import { environmentRevision } from "./environment-state.ts";
import type { SqliteDatabase } from "./sqlite-database.ts";

type ReviewRow = Omit<ReviewRecord, "result"> & { resultJson: string | null };

const SELECT = `SELECT id, project_id AS projectId, task_id AS taskId,
  approval_revision_id AS approvalRevisionId, spec_sha256 AS specSha256, plan_sha256 AS planSha256,
  fingerprint, level, quality_run_id AS qualityRunId, quality_sha256 AS qualitySha256,
  tdd_sha256 AS tddSha256, owner_id AS ownerId, owner_pid AS ownerPid, session_id AS sessionId,
  status, started_at AS startedAt, completed_at AS completedAt, result_json AS resultJson, failure
  FROM review_runs`;

function invalid(message: string): never {
  throw new WorkflowError("INVALID_REVIEW_RECORD", message);
}

export class SqliteReviewRepository implements ReviewRepository {
  readonly #database: SqliteDatabase;
  readonly #ownerAlive: (pid: number, ownerId?: string) => boolean;

  constructor(database: SqliteDatabase, isOwnerAlive = processIsAlive) {
    this.#database = database;
    this.#ownerAlive = isOwnerAlive;
  }

  #pending(taskId: string, level: ReviewLevel) {
    return this.#database
      .query<ReviewRow, [string, ReviewLevel]>(`${SELECT} WHERE task_id = ? AND level = ? AND status = 'pending'`)
      .get(taskId, level);
  }

  #assertOwnerInactive(pending: ReviewRow): void {
    if (this.#ownerAlive(pending.ownerPid, pending.ownerId)) {
      throw new WorkflowError(
        "REVIEW_ALREADY_PENDING",
        "This task and level have an active or unverified Review owner; finish that Review or restore process-identity access before retrying",
      );
    }
  }

  assertAvailable(taskId: string, level: ReviewLevel): void {
    const pending = this.#pending(taskId, level);
    if (pending !== null) this.#assertOwnerInactive(pending);
  }

  reserve(record: ReviewRecord, assertCurrent: () => void): void {
    this.#database.transaction(() => {
      environmentRevision(this.#database);
      if (
        record.status !== "pending" ||
        record.sessionId !== null ||
        record.completedAt !== null ||
        record.result !== null ||
        record.failure !== null
      )
        invalid("Expected a new pending reservation");
      this.#assertBinding(record);
      assertCurrent();
      const pending = this.#pending(record.taskId, record.level);
      if (pending !== null) {
        this.#assertOwnerInactive(pending);
        this.#database.execute(
          `UPDATE review_runs SET status = 'aborted', completed_at = ?, failure = ?
          WHERE id = ? AND status = 'pending'`,
          record.startedAt,
          "REVIEW_OWNER_EXITED: recovered stale reservation",
          pending.id,
        );
      }
      this.#database.execute(
        `INSERT INTO review_runs(id, project_id, task_id, approval_revision_id,
        spec_sha256, plan_sha256, fingerprint, level, quality_run_id, quality_sha256, tdd_sha256,
        owner_id, owner_pid, session_id, status, started_at, completed_at, result_json, failure)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pending', ?, NULL, NULL, NULL)`,
        record.id,
        record.projectId,
        record.taskId,
        record.approvalRevisionId,
        record.specSha256,
        record.planSha256,
        record.fingerprint,
        record.level,
        record.qualityRunId,
        record.qualitySha256,
        record.tddSha256,
        record.ownerId,
        record.ownerPid,
        record.startedAt,
      );
    });
  }

  get(id: string): ReviewRecord | undefined {
    const row = this.#database.query<ReviewRow, [string]>(`${SELECT} WHERE id = ?`).get(id);
    return row === null ? undefined : this.#map(row);
  }

  latest(taskId: string, level: ReviewLevel): ReviewRecord | undefined {
    const row = this.#database
      .query<ReviewRow, [string, ReviewLevel]>(
        `${SELECT} WHERE task_id = ? AND level = ? ORDER BY sequence DESC LIMIT 1`,
      )
      .get(taskId, level);
    return row === null ? undefined : this.#map(row);
  }

  replace(expected: ReviewRecord, next: ReviewRecord, assertCurrent: () => void): void {
    this.#database.transaction(() => {
      const current = this.get(expected.id);
      if (current?.status !== "pending" || !isDeepStrictEqual(current, expected)) {
        throw new WorkflowError("REVIEW_RESERVATION_CHANGED", "Review reservation is no longer owned or current");
      }
      if (
        !isDeepStrictEqual(expected, {
          ...next,
          sessionId: expected.sessionId,
          status: expected.status,
          completedAt: expected.completedAt,
          result: expected.result,
          failure: expected.failure,
        })
      )
        invalid("Immutable Review binding changed");
      if (next.status === "pending") {
        if (
          expected.sessionId !== null ||
          !next.sessionId?.trim() ||
          next.completedAt !== null ||
          next.result !== null ||
          next.failure !== null
        )
          invalid("Invalid session assignment");
      } else {
        if (next.sessionId !== expected.sessionId || !next.completedAt) invalid("Invalid terminal transition");
        if (next.status === "aborted") {
          if (next.result !== null || !next.failure?.trim()) invalid("Abort requires a reason and no result");
        } else {
          if (next.sessionId === null || next.failure !== null)
            invalid("Completed Review requires an assigned session");
          this.#validatedResult(next, next.result);
        }
      }
      if (next.status !== "aborted") this.#assertBinding(next);
      assertCurrent();
      this.#database.execute(
        `UPDATE review_runs SET session_id = ?, status = ?, completed_at = ?, result_json = ?,
        failure = ? WHERE id = ? AND status = 'pending'`,
        next.sessionId,
        next.status,
        next.completedAt,
        next.result === null ? null : JSON.stringify(next.result),
        next.failure,
        next.id,
      );
    });
  }

  #assertBinding(record: ReviewRecord): void {
    if (record.projectId !== this.#database.projectId) invalid("Review belongs to another project");
    const current = this.#database
      .query<{ id: string }, [string, string, string, string, string, string, string, string]>(`
      SELECT q.id FROM quality_runs q JOIN approval_revisions a ON a.id = q.approval_revision_id
      JOIN active_task active ON active.task_id = q.task_id JOIN tasks t ON t.id = q.task_id
      WHERE q.id = ? AND q.project_id = ? AND q.task_id = ? AND q.approval_revision_id = ?
        AND q.spec_sha256 = ? AND q.plan_sha256 = ? AND q.fingerprint = ? AND q.level = ?
        AND q.status = 'passed' AND q.completed_at IS NOT NULL AND a.status = 'current'
        AND a.task_id = q.task_id AND a.spec_sha256 = q.spec_sha256 AND a.plan_sha256 = q.plan_sha256
        AND t.completed_at IS NULL
        AND q.sequence = (SELECT max(sequence) FROM quality_runs WHERE project_id = q.project_id AND level = q.level)
      `)
      .get(
        record.qualityRunId,
        record.projectId,
        record.taskId,
        record.approvalRevisionId,
        record.specSha256,
        record.planSha256,
        record.fingerprint,
        record.level,
      );
    if (current === null)
      throw new WorkflowError("STALE_REVIEW", "Review no longer binds current task, Approval and Quality run");
  }

  #validatedResult(record: ReviewRecord, output: unknown) {
    const approval = this.#database
      .query<{ spec: string; plan: string }, [string, string]>(
        "SELECT spec_content AS spec, plan_content AS plan FROM approval_revisions WHERE id = ? AND task_id = ?",
      )
      .get(record.approvalRevisionId, record.taskId);
    if (approval === null) invalid("Review Approval is missing");
    const criteria = [
      ...new Set([...acceptanceCriterionIds(approval.spec, "Spec"), ...acceptanceCriterionIds(approval.plan, "Plan")]),
    ];
    const result = validateReviewResult(output, criteria);
    const statuses = { pass: "passed", reject: "rejected", exception: "exception" } as const;
    if (record.status !== statuses[result.verdict]) invalid("Review status contradicts verdict");
    return result;
  }

  #map(row: ReviewRow): ReviewRecord {
    const { resultJson, ...fields } = row;
    const record: ReviewRecord = { ...fields, result: null };
    if (record.projectId !== this.#database.projectId) invalid("Stored Review belongs to another project");
    if (resultJson !== null) {
      let output: unknown;
      try {
        output = JSON.parse(resultJson);
      } catch (error) {
        throw new WorkflowError("INVALID_REVIEW_RECORD", "Stored Review result is corrupt", { id: record.id }, error);
      }
      record.result = this.#validatedResult(record, output);
    } else if (record.status !== "pending" && record.status !== "aborted") {
      invalid("Stored completed Review has no result");
    }
    return record;
  }
}
