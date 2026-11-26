import { assertSnapshotIntegrity } from "../core/approval.ts";
import { approvedPlanCycles } from "../core/design-contract.ts";
import { WorkflowError } from "../core/errors.ts";
import {
  assertTddApproval,
  assertTddOperationIntegrity,
  type ProcessExecution,
  type TddOperation,
  type TddRepository,
  type TddStage,
} from "../core/tdd.ts";
import type { TestEvidence } from "../core/test-evidence.ts";
import { environmentRevision } from "./environment-state.ts";
import type { SqliteApprovalRepository } from "./sqlite-approval-repository.ts";
import type { SqliteDatabase } from "./sqlite-database.ts";
import type { SqliteTaskRepository } from "./sqlite-task-repository.ts";

interface SqlTddOperation {
  sequence: number;
  id: string;
  projectId: string;
  taskId: string;
  approvalRevisionId: string;
  cycleId: string;
  stage: TddOperation["stage"];
  scope: TddOperation["scope"];
  expectedFailure: string | null;
  commandJson: string;
  expectedTestId: string | null;
  testEvidenceJson: string | null;
  ownerId: string;
  ownerPid: number;
  status: TddOperation["status"];
  fingerprintBefore: string;
  fingerprintAfter: string | null;
  startedAt: string;
  completedAt: string | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  outputSha256: string | null;
  outputExcerpt: string | null;
  termination: ProcessExecution["termination"] | null;
  durationMs: number | null;
  failure: string | null;
}

export class SqliteTddRepository implements TddRepository {
  readonly database: SqliteDatabase;
  readonly #tasks: SqliteTaskRepository;
  readonly #approvals: SqliteApprovalRepository;

  constructor(database: SqliteDatabase, tasks: SqliteTaskRepository, approvals: SqliteApprovalRepository) {
    this.database = database;
    this.#tasks = tasks;
    this.#approvals = approvals;
  }

  reserve(
    operation: TddOperation,
    ownerAlive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error: unknown) {
        return !(error instanceof Error && "code" in error && error.code === "ESRCH");
      }
    },
  ): void {
    this.database.transaction(() => {
      environmentRevision(this.database);
      this.#assertContext(operation);
      const pending = this.database
        .query<SqlTddOperation, [string, string, string]>(`${this.#select()}
          WHERE task_id = ? AND approval_revision_id = ? AND cycle_id = ? AND status = 'pending'`)
        .get(operation.taskId, operation.approvalRevisionId, operation.cycleId);
      if (pending) {
        if (pending.ownerId === operation.ownerId || ownerAlive(pending.ownerPid)) {
          throw new WorkflowError("TDD_IN_PROGRESS", "Another process owns this TDD cycle", {
            cycleId: operation.cycleId,
          });
        }
        this.database.execute(
          "UPDATE tdd_operations SET status = 'aborted', completed_at = ?, failure = ? WHERE id = ? AND status = 'pending'",
          operation.startedAt,
          "TDD_OWNER_EXITED: recovered stale reservation",
          pending.id,
        );
      }
      const completed = this.#completedCycle(operation);
      this.#validateTransition(completed, operation);
      this.database.execute(
        `INSERT INTO tdd_operations(id, project_id, task_id, approval_revision_id, cycle_id, stage, scope,
          expected_failure, expected_test_id, command_json, owner_id, owner_pid, status, fingerprint_before, started_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        operation.id,
        operation.projectId,
        operation.taskId,
        operation.approvalRevisionId,
        operation.cycleId,
        operation.stage,
        operation.scope,
        operation.expectedFailure,
        operation.expectedTestId ?? null,
        JSON.stringify(operation.command),
        operation.ownerId,
        operation.ownerPid,
        operation.fingerprintBefore,
        operation.startedAt,
      );
    });
  }

  complete(id: string, result: ProcessExecution, fingerprintAfter: string, completedAt: string): void {
    this.database.transaction(() => {
      const operation = this.#byId(id);
      if (operation?.status !== "pending") {
        throw new WorkflowError("TDD_RESERVATION_LOST", "TDD reservation is no longer pending", { operationId: id });
      }
      const pending = this.#map(operation);
      this.#assertContext(pending);
      assertTddOperationIntegrity({ ...pending, status: "completed", result, fingerprintAfter, completedAt });
      this.database.execute(
        `UPDATE tdd_operations SET status = 'completed', fingerprint_after = ?, completed_at = ?,
          exit_code = ?, signal = ?, output_sha256 = ?, output_excerpt = ?, termination = ?, duration_ms = ?, test_evidence_json = ?
          WHERE id = ? AND status = 'pending'`,
        fingerprintAfter,
        completedAt,
        result.exitCode,
        result.signal,
        result.outputSha256,
        result.outputExcerpt,
        result.termination,
        result.durationMs,
        result.testEvidence === undefined ? null : JSON.stringify(result.testEvidence),
        id,
      );
    });
  }

  abort(id: string, reason: string, completedAt: string, result?: ProcessExecution, fingerprintAfter?: string): void {
    this.database.transaction(() => {
      this.database.execute(
        `UPDATE tdd_operations SET status = 'aborted', completed_at = ?, failure = ?, fingerprint_after = ?,
          exit_code = ?, signal = ?, output_sha256 = ?, output_excerpt = ?, termination = ?, duration_ms = ?, test_evidence_json = ?
          WHERE id = ? AND status = 'pending'`,
        completedAt,
        reason,
        fingerprintAfter ?? null,
        result?.exitCode ?? null,
        result?.signal ?? null,
        result?.outputSha256 ?? null,
        result?.outputExcerpt ?? null,
        result?.termination ?? null,
        result?.durationMs ?? null,
        result?.testEvidence === undefined ? null : JSON.stringify(result.testEvidence),
        id,
      );
    });
  }

  history(taskId: string, approvalRevisionId: string): TddOperation[] {
    return this.database
      .query<SqlTddOperation, [string, string]>(`${this.#select()}
        WHERE task_id = ? AND approval_revision_id = ? ORDER BY sequence`)
      .all(taskId, approvalRevisionId)
      .map((row) => this.#map(row));
  }

  #assertContext(operation: Pick<TddOperation, "projectId" | "taskId" | "approvalRevisionId">): void {
    if (operation.projectId !== this.database.projectId) {
      throw new WorkflowError("TDD_PROJECT_CHANGED", "TDD operation belongs to another project");
    }
    const active = this.#tasks.activeOpen();
    if (active?.id !== operation.taskId) {
      throw new WorkflowError("TDD_TASK_CHANGED", "The active task changed while recording TDD evidence", {
        expected: operation.taskId,
        actual: active?.id ?? null,
      });
    }
    const approval = this.#approvals.currentApproval(operation.taskId);
    if (approval?.id !== operation.approvalRevisionId) {
      throw new WorkflowError("TDD_APPROVAL_CHANGED", "The current Approval Revision changed", {
        expected: operation.approvalRevisionId,
        actual: approval?.id ?? null,
      });
    }
  }

  #completedCycle(operation: Pick<TddOperation, "taskId" | "approvalRevisionId" | "cycleId">): SqlTddOperation[] {
    return this.database
      .query<SqlTddOperation, [string, string, string]>(`${this.#select()}
        WHERE task_id = ? AND approval_revision_id = ? AND cycle_id = ? AND status = 'completed' ORDER BY sequence`)
      .all(operation.taskId, operation.approvalRevisionId, operation.cycleId);
  }

  #validateTransition(completed: SqlTddOperation[], operation: Pick<TddOperation, "stage" | "scope">): void {
    if (completed.some((item) => item.stage === operation.stage && item.scope === operation.scope)) {
      throw new WorkflowError("TDD_SCOPE_DUPLICATE", `${operation.stage}/${operation.scope} is already recorded`);
    }
    if (completed.length === 0) {
      if (operation.stage !== "red")
        throw new WorkflowError("TDD_ORDER", `${operation.stage} requires RED feature evidence`);
      return;
    }
    const current = completed.at(-1)?.stage;
    if (current === undefined) throw new WorkflowError("INVALID_STATE", "TDD cycle has no current stage");
    const currentIndex = (["red", "green", "refactor"] as TddStage[]).indexOf(current);
    const targetIndex = (["red", "green", "refactor"] as TddStage[]).indexOf(operation.stage);
    const scopes = new Set(completed.filter((item) => item.stage === current).map((item) => item.scope));
    if (targetIndex === currentIndex) return;
    if (targetIndex === currentIndex + 1 && scopes.has("feature")) return;
    throw new WorkflowError("TDD_ORDER", `Cannot record ${operation.stage}/${operation.scope} after ${current}`);
  }

  #byId(id: string): SqlTddOperation | undefined {
    const row = this.database.query<SqlTddOperation, [string]>(`${this.#select()} WHERE id = ?`).get(id);
    return row === null ? undefined : row;
  }

  #select(): string {
    return `SELECT sequence, id, project_id AS projectId, task_id AS taskId,
      approval_revision_id AS approvalRevisionId, cycle_id AS cycleId, stage, scope,
      expected_failure AS expectedFailure, expected_test_id AS expectedTestId, test_evidence_json AS testEvidenceJson, command_json AS commandJson, owner_id AS ownerId,
      owner_pid AS ownerPid, status, fingerprint_before AS fingerprintBefore,
      fingerprint_after AS fingerprintAfter, started_at AS startedAt, completed_at AS completedAt,
      exit_code AS exitCode, signal, output_sha256 AS outputSha256,
      output_excerpt AS outputExcerpt, termination, duration_ms AS durationMs, failure FROM tdd_operations`;
  }

  #map(row: SqlTddOperation): TddOperation {
    let command: string[];
    try {
      const parsed: unknown = JSON.parse(row.commandJson);
      if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string"))
        throw new Error("invalid command");
      command = parsed;
    } catch (error) {
      throw new WorkflowError("INVALID_STATE", "Stored TDD command is corrupt", { operationId: row.id }, error);
    }
    const result = this.#result(row, command);
    const operation: TddOperation = {
      id: row.id,
      projectId: row.projectId,
      taskId: row.taskId,
      approvalRevisionId: row.approvalRevisionId,
      cycleId: row.cycleId,
      stage: row.stage,
      scope: row.scope,
      expectedFailure: row.expectedFailure,
      ...(row.expectedTestId === null ? {} : { expectedTestId: row.expectedTestId }),
      command,
      ownerId: row.ownerId,
      ownerPid: row.ownerPid,
      status: row.status,
      fingerprintBefore: row.fingerprintBefore,
      fingerprintAfter: row.fingerprintAfter,
      startedAt: row.startedAt,
      completedAt: row.completedAt,
      ...(result === undefined ? {} : { result }),
      ...(row.failure === null ? {} : { failure: row.failure }),
    };
    assertTddOperationIntegrity(operation);
    this.#assertApproval(operation);
    return operation;
  }
  #result(row: SqlTddOperation, command: string[]): ProcessExecution | undefined {
    return row.termination === null || row.outputSha256 === null
      ? undefined
      : {
          command,
          exitCode: row.exitCode,
          signal: row.signal,
          stdout: "",
          stderr: "",
          outputSha256: row.outputSha256,
          outputExcerpt: row.outputExcerpt ?? "",
          termination: row.termination,
          durationMs: row.durationMs ?? 0,
          ...(row.testEvidenceJson === null ? {} : { testEvidence: JSON.parse(row.testEvidenceJson) as TestEvidence }),
        };
  }

  #assertApproval(operation: TddOperation): void {
    if (operation.status === "completed") {
      const revision = this.#approvals.approvalRevision(operation.taskId, operation.approvalRevisionId);
      if (!revision) throw new WorkflowError("INVALID_TDD_EVIDENCE", "Approval Revision is missing");
      assertSnapshotIntegrity(revision);
      assertTddApproval(
        operation,
        approvedPlanCycles(revision.planContent).find((cycle) => cycle.id === operation.cycleId),
      );
    }
  }
}
