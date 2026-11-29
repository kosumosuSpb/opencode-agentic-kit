import type { ApprovalDraft, ApprovalRepository, ApprovalRevision } from "../core/approval.ts";
import type { DesignBinding } from "../core/design-validation.ts";
import { WorkflowError } from "../core/errors.ts";
import type { SqliteDatabase } from "./sqlite-database.ts";
import type { SqliteDesignValidation } from "./sqlite-design-validation.ts";
import type { SqliteTaskRepository } from "./sqlite-task-repository.ts";

interface SqlApprovalRevision {
  id: string;
  taskId: string;
  sequence: number;
  specContent: string;
  planContent: string;
  specSha256: string;
  planSha256: string;
  approvedAt: string;
  ownerId: string;
  ownerPid: number;
  previousRevisionId: string | null;
  status: ApprovalRevision["status"];
}

export class SqliteApprovalRepository implements ApprovalRepository {
  readonly database: SqliteDatabase;
  readonly #tasks: SqliteTaskRepository;

  readonly #design: SqliteDesignValidation;

  constructor(database: SqliteDatabase, tasks: SqliteTaskRepository, design: SqliteDesignValidation) {
    this.#design = design;
    this.database = database;
    this.#tasks = tasks;
  }

  hasDesignPass(binding: DesignBinding): boolean {
    return this.#design.pass(binding) !== undefined;
  }

  currentApproval(taskId: string): ApprovalRevision | undefined {
    return this.#byStatus(taskId, "current");
  }

  pendingApproval(taskId: string): ApprovalRevision | undefined {
    return this.#byStatus(taskId, "pending");
  }

  approvalRevision(taskId: string, revisionId: string): ApprovalRevision | undefined {
    const revision = this.#byId(revisionId);
    return revision?.taskId === taskId ? revision : undefined;
  }

  beginApproval(
    draft: ApprovalDraft,
    preflight: (current: ApprovalRevision | undefined) => void,
  ): { kind: "existing" | "pending"; revision: ApprovalRevision } {
    return this.database.transaction(() => {
      const active = this.#tasks.activeOpen();
      if (active?.id !== draft.taskId) {
        throw new WorkflowError("APPROVAL_TASK_CHANGED", "The active task changed during approval", {
          expected: draft.taskId,
          actual: active?.id ?? null,
        });
      }
      if (this.pendingApproval(draft.taskId)) {
        throw new WorkflowError("APPROVAL_IN_PROGRESS", "Another approval is already in progress", {
          taskId: draft.taskId,
        });
      }
      const current = this.currentApproval(draft.taskId);
      if (
        current?.specSha256 === draft.specSha256 &&
        current.planSha256 === draft.planSha256 &&
        current.specContent === draft.specContent &&
        current.planContent === draft.planContent
      ) {
        preflight(current);
        return { kind: "existing", revision: current };
      }
      if (current && !draft.replace) {
        throw new WorkflowError(
          "APPROVAL_REPLACE_REQUIRED",
          "Approved content changed; repeat the explicit human action with --replace",
          {
            taskId: draft.taskId,
            currentRevisionId: current.id,
          },
        );
      }
      if (!current && draft.replace) {
        throw new WorkflowError("NO_APPROVAL_TO_REPLACE", "The active task has no approval to replace", {
          taskId: draft.taskId,
        });
      }
      const sequence =
        (this.database
          .query<{ sequence: number }, [string]>(
            "SELECT COALESCE(MAX(sequence), 0) AS sequence FROM approval_revisions WHERE task_id = ?",
          )
          .get(draft.taskId)?.sequence ?? 0) + 1;
      preflight(current);
      this.database.execute(
        `INSERT INTO approval_revisions(id, task_id, sequence, spec_content, plan_content, spec_sha256,
          plan_sha256, approved_at, owner_id, owner_pid, previous_revision_id, status)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        draft.id,
        draft.taskId,
        sequence,
        draft.specContent,
        draft.planContent,
        draft.specSha256,
        draft.planSha256,
        draft.approvedAt,
        draft.ownerId,
        draft.ownerPid,
        current?.id ?? null,
      );
      const revision = this.#byId(draft.id);
      if (!revision) throw new WorkflowError("TRANSACTION_FAILED", "Pending approval was not persisted");
      return { kind: "pending", revision };
    });
  }

  claimApprovalRecovery(
    taskId: string,
    revisionId: string,
    expectedOwnerId: string,
    expectedOwnerPid: number,
    ownerId: string,
    ownerPid: number,
  ): ApprovalRevision | undefined {
    return this.database.transaction(() => {
      this.database.execute(
        `UPDATE approval_revisions SET owner_id = ?, owner_pid = ?
          WHERE id = ? AND task_id = ? AND status = 'pending' AND owner_id = ? AND owner_pid = ?`,
        ownerId,
        ownerPid,
        revisionId,
        taskId,
        expectedOwnerId,
        expectedOwnerPid,
      );
      const claimed = this.#byId(revisionId);
      if (
        claimed?.taskId !== taskId ||
        claimed.status !== "pending" ||
        claimed.ownerId !== ownerId ||
        claimed.ownerPid !== ownerPid
      ) {
        return undefined;
      }
      return claimed;
    });
  }

  finalizeApproval(taskId: string, revisionId: string): ApprovalRevision {
    return this.database.transaction(() => {
      const active = this.#tasks.activeOpen();
      if (active?.id !== taskId) {
        throw new WorkflowError("APPROVAL_TASK_CHANGED", "The active task changed during approval", {
          expected: taskId,
          actual: active?.id ?? null,
        });
      }
      const pending = this.#byId(revisionId);
      if (!pending || pending.taskId !== taskId || pending.status !== "pending") {
        throw new WorkflowError("APPROVAL_OPERATION_LOST", "Pending approval operation is unavailable", {
          taskId,
          revisionId,
        });
      }
      const current = this.currentApproval(taskId);
      if ((current?.id ?? null) !== pending.previousRevisionId) {
        throw new WorkflowError("APPROVAL_OPERATION_LOST", "Current approval changed during publication", {
          taskId,
          revisionId,
        });
      }
      if (current)
        this.database.execute("UPDATE approval_revisions SET status = 'superseded' WHERE id = ?", current.id);
      this.database.execute(
        "UPDATE approval_revisions SET status = 'current' WHERE id = ? AND status = 'pending'",
        revisionId,
      );
      const revision = this.#byId(revisionId);
      if (revision?.status !== "current")
        throw new WorkflowError("TRANSACTION_FAILED", "Approval revision was not finalized");
      return revision;
    });
  }

  abortApproval(taskId: string, revisionId: string): void {
    this.database.transaction(() => {
      this.database.execute(
        "UPDATE approval_revisions SET status = 'aborted' WHERE id = ? AND task_id = ? AND status = 'pending'",
        revisionId,
        taskId,
      );
    });
  }

  approvalHistory(taskId: string): ApprovalRevision[] {
    return this.database
      .query<SqlApprovalRevision, [string]>(
        `${this.#select()} WHERE task_id = ? AND status IN ('current', 'superseded') ORDER BY sequence`,
      )
      .all(taskId)
      .map((row) => ({ ...row }));
  }

  #byStatus(taskId: string, status: ApprovalRevision["status"]): ApprovalRevision | undefined {
    const row = this.database
      .query<SqlApprovalRevision, [string, string]>(`${this.#select()} WHERE task_id = ? AND status = ?`)
      .get(taskId, status);
    return row === null ? undefined : { ...row };
  }

  #byId(id: string): ApprovalRevision | undefined {
    const row = this.database.query<SqlApprovalRevision, [string]>(`${this.#select()} WHERE id = ?`).get(id);
    return row === null ? undefined : { ...row };
  }

  #select(): string {
    return `SELECT id, task_id AS taskId, sequence, spec_content AS specContent,
      plan_content AS planContent, spec_sha256 AS specSha256, plan_sha256 AS planSha256,
      approved_at AS approvedAt, owner_id AS ownerId, owner_pid AS ownerPid,
      previous_revision_id AS previousRevisionId, status FROM approval_revisions`;
  }
}
