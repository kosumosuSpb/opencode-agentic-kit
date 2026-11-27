import {
  type DesignBinding,
  type DesignResult,
  draftsChanged,
  sameDesign,
  validateDesignResult,
} from "../core/design-validation.ts";
import { WorkflowError } from "../core/errors.ts";
import type { SqliteDatabase } from "./sqlite-database.ts";

export interface ValidationAttempt {
  id: string;
  binding: DesignBinding;
  sessionId: string;
  turnId: string;
  validatorSessionId: string;
  model: { providerID: string; id: string; variant?: string | undefined };
}

type ValidationState = { binding: DesignBinding } & (
  | { status: "finished"; result: DesignResult }
  | { status: "failed" }
  | { status: "pending" }
);

interface StoredAttempt {
  id: string;
  binding: string;
  result: string | null;
  completedAt: string | null;
}

function readAttempt(row: StoredAttempt): ValidationState {
  const binding = JSON.parse(row.binding) as DesignBinding;
  if (row.completedAt === null) return { binding, status: "pending" };
  if (row.result === null) return { binding, status: "failed" };
  return { binding, status: "finished", result: validateDesignResult(JSON.parse(row.result)) };
}

export class SqliteDesignValidation {
  readonly #db: SqliteDatabase;

  constructor(database: SqliteDatabase) {
    this.#db = database;
  }

  selectionVersion(): string | undefined {
    return this.#db
      .query<{ value: string }, []>("SELECT value FROM metadata WHERE key = 'design_task_selection_version'")
      .get()?.value;
  }

  latest(taskId: string): ValidationState | undefined {
    const row = this.#latest(taskId);
    return row === null ? undefined : readAttempt(row);
  }

  pass(binding: DesignBinding): DesignResult | undefined {
    const current = this.latest(binding.taskId);
    if (current?.status === "finished" && current.result.verdict === "pass" && sameDesign(current.binding, binding)) {
      return current.result;
    }
    return undefined;
  }

  reserve(attempt: ValidationAttempt): void {
    const { sessionId, turnId, binding } = attempt;
    const rows = this.#db
      .query<StoredAttempt, [string, string]>(
        `SELECT id, binding, result, completed_at AS completedAt FROM design_validations
        WHERE session_id = ? AND turn_id = ? ORDER BY sequence DESC LIMIT 2`,
      )
      .all(sessionId, turnId);
    const last = rows[0] && readAttempt(rows[0]);
    if (
      last &&
      (rows.length >= 2 ||
        last.status !== "finished" ||
        last.result.verdict !== "reject" ||
        !draftsChanged(last.binding, binding))
    ) {
      throw new WorkflowError(
        "DESIGN_VALIDATION_TURN_LIMIT",
        "Continue with the user's next turn. A second validation requires modified drafts after rejection.",
      );
    }
    this.#db.execute(
      `INSERT INTO design_validations(id, task_id, session_id, turn_id, validator_session_id, model, binding)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      attempt.id,
      binding.taskId,
      sessionId,
      turnId,
      attempt.validatorSessionId,
      JSON.stringify(attempt.model),
      JSON.stringify(binding),
    );
  }

  finish(attempt: ValidationAttempt, result: DesignResult): void {
    if (this.#latest(attempt.binding.taskId)?.id !== attempt.id) {
      throw new WorkflowError("STALE_DESIGN_VALIDATION", "A newer Design Validation superseded this attempt");
    }
    this.#finish(attempt.id, JSON.stringify(result));
  }

  fail(attempt: ValidationAttempt): void {
    this.#finish(attempt.id, null);
  }

  #finish(id: string, result: string | null): void {
    this.#db.execute(
      "UPDATE design_validations SET result = ?, completed_at = ? WHERE id = ? AND completed_at IS NULL",
      result,
      new Date().toISOString(),
      id,
    );
  }

  #latest(taskId: string): StoredAttempt | null {
    return this.#db
      .query<StoredAttempt, [string]>(
        `SELECT id, binding, result, completed_at AS completedAt FROM design_validations
        WHERE task_id = ? ORDER BY sequence DESC LIMIT 1`,
      )
      .get(taskId);
  }
}
