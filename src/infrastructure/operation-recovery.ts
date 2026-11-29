import type { CurrentCheck } from "../core/current-checks.ts";
import { operationMayExecute, processIsAlive } from "../process-owner.ts";
import type { SqliteDatabase } from "./sqlite-database.ts";

interface PendingOwner {
  id: string;
  ownerId: string;
  ownerPid: number;
}

/** Reconcile existing journals only. Approval requires file rollback; Environment requires human recovery. */
export function recoverPendingOperations(database: SqliteDatabase): void {
  database.transaction(() => {
    for (const [table, prefix, mayRun] of [
      ["tdd_operations", "TDD", operationMayExecute],
      ["quality_runs", "QUALITY", operationMayExecute],
      ["review_runs", "REVIEW", processIsAlive],
    ] as const) {
      const pending = database
        .query<PendingOwner, []>(
          `SELECT id, owner_id AS ownerId, owner_pid AS ownerPid FROM ${table} WHERE status = 'pending'`,
        )
        .all();
      for (const record of pending) {
        if (mayRun(record.ownerPid, record.ownerId)) continue;
        database.execute(
          `UPDATE ${table} SET status = 'aborted', completed_at = ?, failure = ?
            WHERE id = ? AND owner_id = ? AND owner_pid = ? AND status = 'pending'`,
          new Date().toISOString(),
          `${prefix}_OWNER_EXITED: recovered stale ${prefix === "QUALITY" ? "run" : "reservation"}`,
          record.id,
          record.ownerId,
          record.ownerPid,
        );
      }
    }
    recoverCurrentChecks(database);
  });
}

function recoverCurrentChecks(database: SqliteDatabase): void {
  const pending = database
    .query<{ id: string; document: string }, []>(
      "SELECT id, document FROM current_checks WHERE json_extract(document, '$.status') = 'pending'",
    )
    .all();
  for (const row of pending) {
    const check = JSON.parse(row.document) as CurrentCheck;
    if (operationMayExecute(check.ownerPid, check.ownerId)) continue;
    database.execute(
      "UPDATE current_checks SET document = ? WHERE id = ? AND document = ?",
      JSON.stringify({ ...check, status: "failed", failure: "Current check owner exited" }),
      row.id,
      row.document,
    );
  }
}
