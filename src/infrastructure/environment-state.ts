import { createHash, randomUUID } from "node:crypto";
import { WorkflowError } from "../core/errors.ts";
import { fingerprint } from "../core/fingerprint.ts";
import { operationOwnerId, processIsAlive } from "../process-owner.ts";
import { recoverPendingOperations } from "./operation-recovery.ts";
import type { SqliteDatabase } from "./sqlite-database.ts";

interface Reservation {
  id: string;
  pid: number;
  ownerId?: string;
}

function metadata(database: SqliteDatabase, key: string): string | undefined {
  return database.query<{ value: string }, [string]>("SELECT value FROM metadata WHERE key = ?").get(key)?.value;
}

function reservation(database: SqliteDatabase): Reservation | undefined {
  const raw = metadata(database, "environment_prepare");
  if (raw === undefined) return undefined;
  try {
    const value = JSON.parse(raw) as Reservation;
    if (!/^[0-9a-f-]{36}$/u.test(value.id) || !Number.isSafeInteger(value.pid) || value.pid <= 0)
      throw new Error("invalid reservation");
    return value;
  } catch (error) {
    throw new WorkflowError("INVALID_ENVIRONMENT_STATE", "Environment reservation is corrupt", undefined, error);
  }
}

export function environmentRevision(database: SqliteDatabase): string | undefined {
  if (reservation(database))
    throw new WorkflowError(
      "ENVIRONMENT_PREPARING",
      "Environment preparation is in progress or was interrupted; after verifying the old installer stopped, use /env prepare --recover",
    );
  const revision = metadata(database, "environment_revision");
  if (revision !== undefined && !/^[0-9a-f-]{36}$/u.test(revision))
    throw new WorkflowError("INVALID_ENVIRONMENT_STATE", "Environment revision is corrupt");
  return revision;
}

export async function workflowFingerprint(root: string, database: SqliteDatabase): Promise<string> {
  const revision = environmentRevision(database);
  const worktree = await fingerprint(root);
  if (revision !== environmentRevision(database))
    throw new WorkflowError("ENVIRONMENT_CHANGED", "Environment changed during fingerprint calculation");
  // Preserve existing receipts until the first explicit prepare.
  return revision === undefined ? worktree : createHash("sha256").update(`${worktree}:${revision}`).digest("hex");
}

/** Reserve across processes and invalidate old receipts before starting subprocesses. */
export function environmentStateToken(database: SqliteDatabase): string {
  return JSON.stringify([
    metadata(database, "environment_revision") ?? null,
    metadata(database, "environment_prepare") ?? null,
  ]);
}

export function reserveEnvironment(
  database: SqliteDatabase,
  expectedState: string,
  recoverInterrupted = false,
): () => void {
  const id = randomUUID();
  database.transaction(() => {
    if (environmentStateToken(database) !== expectedState)
      throw new WorkflowError("ENVIRONMENT_CHANGED", "Environment state changed after confirmation");
    const prior = reservation(database);
    if (prior) {
      if (processIsAlive(prior.pid, prior.ownerId))
        throw new WorkflowError("ENVIRONMENT_PREPARING", "Another process is preparing this environment");
      // An orphaned installer could still be running. Never silently reclaim its lock.
      if (!recoverInterrupted)
        throw new WorkflowError(
          "ENVIRONMENT_PREPARE_INTERRUPTED",
          "Previous preparation was interrupted; verify no installer is running, then use /env prepare --recover",
        );
    } else if (recoverInterrupted) {
      throw new WorkflowError("ENVIRONMENT_RECOVERY_NOT_NEEDED", "No interrupted preparation to recover");
    }
    recoverPendingOperations(database);
    const pending = database
      .query<{ pending: number }, []>(`SELECT 1 AS pending WHERE
      EXISTS (SELECT 1 FROM current_checks WHERE json_extract(document, '$.status') = 'pending') OR
      EXISTS (SELECT 1 FROM tdd_operations WHERE status = 'pending') OR
      EXISTS (SELECT 1 FROM quality_runs WHERE status = 'pending') OR
      EXISTS (SELECT 1 FROM review_runs WHERE status = 'pending')`)
      .get();
    if (pending)
      throw new WorkflowError(
        "ENVIRONMENT_WORKFLOW_PENDING",
        "Pending workflow work may have active owners or surviving subprocesses; finish it and retry. For unknown identities, see docs/worklogs/WF-04.md#manual-recovery",
      );
    database.execute("INSERT OR REPLACE INTO metadata(key, value) VALUES ('environment_revision', ?)", id);
    database.execute(
      "INSERT OR REPLACE INTO metadata(key, value) VALUES ('environment_prepare', ?)",
      JSON.stringify({ id, pid: process.pid, ownerId: operationOwnerId() }),
    );
  });
  return () =>
    database.transaction(() => {
      if (reservation(database)?.id !== id)
        throw new WorkflowError(
          "ENVIRONMENT_RESERVATION_LOST",
          "Environment preparation reservation no longer belongs to this operation",
        );
      database.execute("DELETE FROM metadata WHERE key = 'environment_prepare'");
    });
}
