import type { CurrentCheck, CurrentCheckRepository } from "../core/current-checks.ts";
import { WorkflowError } from "../core/errors.ts";
import { operationMayExecute } from "../process-owner.ts";
import { environmentRevision, environmentStateToken } from "./environment-state.ts";
import type { SqliteDatabase } from "./sqlite-database.ts";

/** Serializes refresh reservations and publication on the existing project connection. */
export class SqliteCurrentCheckRepository implements CurrentCheckRepository {
  readonly #database: SqliteDatabase;
  constructor(database: SqliteDatabase) {
    this.#database = database;
  }

  history(taskId: string, revisionId: string): CurrentCheck[] {
    return this.#database
      .query<{ document: string }, [string, string]>(
        "SELECT document FROM current_checks WHERE task_id = ? AND approval_revision_id = ? ORDER BY sequence",
      )
      .all(taskId, revisionId)
      .map((row) => JSON.parse(row.document) as CurrentCheck);
  }

  reserve(check: CurrentCheck, guard: () => void): void {
    this.#database.transaction(() => {
      environmentRevision(this.#database);
      guard();
      this.#recoverPending(check);
      this.#database.execute(
        "INSERT INTO current_checks(id, task_id, approval_revision_id, document, environment_state) VALUES (?, ?, ?, ?, ?)",
        check.binding.runId,
        check.binding.taskId,
        check.binding.approvalRevisionId,
        JSON.stringify(check),
        environmentStateToken(this.#database),
      );
    });
  }

  #recoverPending(check: CurrentCheck): void {
    for (const previous of this.history(check.binding.taskId, check.binding.approvalRevisionId)) {
      if (previous.status !== "pending") continue;
      if (operationMayExecute(previous.ownerPid, previous.ownerId))
        throw new WorkflowError(
          "CURRENT_CHECK_PENDING",
          "Current checks have an active or unverified owner/subprocess; stop the owning operation and retry. For unknown identities, see docs/worklogs/WF-04.md#manual-recovery",
        );
      this.finish({ ...previous, status: "failed", failure: "Current check owner exited" }, () => {});
    }
  }

  finish(check: CurrentCheck, guard: () => void): void {
    this.#database.transaction(() => {
      guard();
      const row = this.#database
        .query<{ document: string; environment: string }, [string]>(
          "SELECT document, environment_state AS environment FROM current_checks WHERE id = ?",
        )
        .get(check.binding.runId);
      if (!row || (JSON.parse(row.document) as CurrentCheck).status !== "pending")
        throw new WorkflowError("CURRENT_CHECK_RESERVATION_LOST", "Current check is no longer pending");
      if (check.status === "passed" && row.environment !== environmentStateToken(this.#database))
        throw new WorkflowError("STALE_CURRENT_CHECK", "Environment changed during current checks");
      this.#database.execute(
        "UPDATE current_checks SET document = ? WHERE id = ?",
        JSON.stringify(check),
        check.binding.runId,
      );
    });
  }
}
