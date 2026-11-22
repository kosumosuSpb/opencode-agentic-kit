import { Database, type SQLQueryBindings } from "bun:sqlite";
import { chmod } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { ApprovalDraft, ApprovalRepository, ApprovalRevision } from "../core/approval.ts";
import { WorkflowError } from "../core/errors.ts";
import type { TaskRecord, TaskRepository } from "../core/tasks.ts";
import {
  assertSafeDatabaseFile,
  ensureSafeStateDirectory,
  type StatePathOptions,
  stateDatabasePath,
} from "./state-path.ts";

const SCHEMA_VERSION = 2;
const FORMAT = "opencode-agentic-kit.workflow.v0.9";
const BUSY_TIMEOUT_MS = 5_000;

interface SqlTask {
  id: string;
  createdAt: string;
  completedAt: string | null;
}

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

function thenable(value: unknown): value is PromiseLike<unknown> {
  return (
    ((typeof value === "object" && value !== null) || typeof value === "function") &&
    typeof (value as PromiseLike<unknown>).then === "function"
  );
}

export class SqliteStore implements TaskRepository, ApprovalRepository {
  readonly path: string;
  readonly projectId: string;
  #database: Database;
  #closed = false;

  private constructor(database: Database, path: string, projectId: string) {
    this.#database = database;
    this.path = path;
    this.projectId = projectId;
  }

  static async open(projectId: string, options: StatePathOptions = {}): Promise<SqliteStore> {
    const path = stateDatabasePath(projectId, options);
    await ensureSafeStateDirectory(path);
    const existed = (await assertSafeDatabaseFile(path)) === "file";
    let database: Database | undefined;
    try {
      database = new Database(path, { create: true, strict: true });
      const store = new SqliteStore(database, path, projectId);
      await store.#configure();
      store.#loadOrInitialize();
      await assertSafeDatabaseFile(path);
      if (!existed) await chmod(path, 0o600);
      return store;
    } catch (error) {
      database?.close(false);
      if (error instanceof WorkflowError) throw error;
      throw new WorkflowError("INVALID_STATE", "Workflow database is corrupt or unreadable", { path }, error);
    }
  }

  async #configure(): Promise<void> {
    this.#database.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    await this.#enableWal();
    this.#database.exec("PRAGMA synchronous = FULL");
    this.#database.exec("PRAGMA foreign_keys = ON");
  }

  async #enableWal(): Promise<void> {
    const deadline = Date.now() + BUSY_TIMEOUT_MS;
    for (;;) {
      try {
        const result = this.#database.query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL").get();
        if (result?.journal_mode !== "wal") {
          throw new WorkflowError("INVALID_STATE", "SQLite refused WAL journal mode");
        }
        return;
      } catch (error: unknown) {
        if (!this.#isBusy(error) || Date.now() >= deadline) throw error;
        await delay(25);
      }
    }
  }

  #isBusy(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    const code = "code" in error ? String(error.code) : "";
    return code === "SQLITE_BUSY" || error.message.includes("database is locked");
  }

  #loadOrInitialize(): void {
    this.transaction(() => this.#loadOrInitializeLocked());
  }

  #loadOrInitializeLocked(): void {
    const version = Number(
      this.#database.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version,
    );
    if (version === 0) {
      const tables = this.#database
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all();
      if (tables.length !== 0) {
        throw new WorkflowError("UNKNOWN_SCHEMA_VERSION", "Unversioned workflow state is not a clean v0.9 database");
      }
      this.#createSchema();
      return;
    }
    if (version === 1) {
      this.#createApprovalSchema();
      this.#database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      this.#validateExistingSchema();
      return;
    }
    if (version !== SCHEMA_VERSION) {
      throw new WorkflowError("UNKNOWN_SCHEMA_VERSION", `Unsupported workflow schema version: ${version}`, {
        expected: SCHEMA_VERSION,
        actual: version,
      });
    }
    this.#validateExistingSchema();
  }

  #createSchema(): void {
    this.#database.exec(`
      CREATE TABLE metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE TABLE active_task (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        task_id TEXT NOT NULL REFERENCES tasks(id)
      );
    `);
    this.#createApprovalSchema();
    this.execute("INSERT INTO metadata(key, value) VALUES ('format', ?)", FORMAT);
    this.execute("INSERT INTO metadata(key, value) VALUES ('project_id', ?)", this.projectId);
    this.#database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  #validateExistingSchema(): void {
    const integrity = this.#database.query<{ quick_check: string }, []>("PRAGMA quick_check").get();
    if (integrity?.quick_check !== "ok") {
      throw new WorkflowError("INVALID_STATE", "SQLite integrity check failed");
    }
    const foreignKeyViolations = this.#database.query("PRAGMA foreign_key_check").all();
    if (foreignKeyViolations.length !== 0) {
      throw new WorkflowError("INVALID_STATE", "SQLite foreign key integrity check failed", {
        violations: foreignKeyViolations.length,
      });
    }
    const metadata = new Map(
      this.#database
        .query<{ key: string; value: string }, []>("SELECT key, value FROM metadata")
        .all()
        .map((row) => [row.key, row.value]),
    );
    if (metadata.get("format") !== FORMAT) {
      throw new WorkflowError("INVALID_STATE", "Workflow database format marker is missing or corrupt");
    }
    const storedProject = metadata.get("project_id");
    if (storedProject !== this.projectId) {
      throw new WorkflowError("PROJECT_STATE_MISMATCH", "Workflow database belongs to another project", {
        expected: this.projectId,
        actual: storedProject,
      });
    }
    this.#database.query("SELECT id, created_at, completed_at FROM tasks LIMIT 1").all();
    this.#database.query("SELECT singleton, task_id FROM active_task LIMIT 1").all();
    this.#database
      .query(`
        SELECT id, task_id, sequence, spec_content, plan_content, spec_sha256, plan_sha256,
          approved_at, owner_id, owner_pid, previous_revision_id, status
        FROM approval_revisions LIMIT 1
      `)
      .all();
  }

  #createApprovalSchema(): void {
    this.#database.exec(`
      CREATE TABLE approval_revisions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        sequence INTEGER NOT NULL CHECK (sequence > 0),
        spec_content TEXT NOT NULL,
        plan_content TEXT NOT NULL,
        spec_sha256 TEXT NOT NULL CHECK (length(spec_sha256) = 64),
        plan_sha256 TEXT NOT NULL CHECK (length(plan_sha256) = 64),
        approved_at TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        owner_pid INTEGER NOT NULL CHECK (owner_pid > 0),
        previous_revision_id TEXT REFERENCES approval_revisions(id),
        status TEXT NOT NULL CHECK (status IN ('pending', 'current', 'superseded', 'aborted')),
        UNIQUE (task_id, sequence)
      );
      CREATE UNIQUE INDEX approval_one_pending_per_task
        ON approval_revisions(task_id) WHERE status = 'pending';
      CREATE UNIQUE INDEX approval_one_current_per_task
        ON approval_revisions(task_id) WHERE status = 'current';
    `);
  }

  transaction<T>(callback: () => T): T {
    this.#assertOpen();
    if (callback.constructor.name === "AsyncFunction") {
      throw new WorkflowError("ASYNC_TRANSACTION_UNSUPPORTED", "bun:sqlite transaction callbacks must be synchronous");
    }
    let output: { value: T } | undefined;
    const transaction = this.#database.transaction(() => {
      const result = callback();
      if (thenable(result)) {
        throw new WorkflowError(
          "ASYNC_TRANSACTION_UNSUPPORTED",
          "bun:sqlite transaction callbacks must be synchronous",
        );
      }
      output = { value: result };
    });
    transaction.immediate();
    if (output === undefined) {
      throw new WorkflowError("TRANSACTION_FAILED", "SQLite transaction callback did not run");
    }
    return output.value;
  }

  execute(sql: string, ...parameters: SQLQueryBindings[]): unknown {
    this.#assertOpen();
    return this.#database.query<unknown, SQLQueryBindings[]>(sql).run(...parameters);
  }

  list(): TaskRecord[] {
    this.#assertOpen();
    return this.#database
      .query<SqlTask, []>(`
      SELECT id, created_at AS createdAt, completed_at AS completedAt
      FROM tasks ORDER BY id
    `)
      .all()
      .map((row) => ({ ...row }));
  }

  active(): TaskRecord | undefined {
    this.#assertOpen();
    const row = this.#database
      .query<SqlTask, []>(`
      SELECT tasks.id, tasks.created_at AS createdAt, tasks.completed_at AS completedAt
      FROM active_task JOIN tasks ON tasks.id = active_task.task_id
      WHERE active_task.singleton = 1
    `)
      .get();
    return row === null ? undefined : { ...row };
  }

  createAndActivate(task: TaskRecord): void {
    this.transaction(() => {
      if (this.#task(task.id) !== undefined) {
        throw new WorkflowError("TASK_EXISTS", `Task already exists: ${task.id}`, { taskId: task.id });
      }
      this.execute(
        "INSERT INTO tasks(id, created_at, completed_at) VALUES (?, ?, ?)",
        task.id,
        task.createdAt,
        task.completedAt,
      );
      this.#activate(task.id);
    });
  }

  activate(id: string): TaskRecord {
    return this.transaction(() => {
      const task = this.#task(id);
      if (task === undefined) {
        throw new WorkflowError("UNKNOWN_TASK", `Unknown task: ${id}`, { taskId: id });
      }
      this.#activate(id);
      return task;
    });
  }

  currentApproval(taskId: string): ApprovalRevision | undefined {
    return this.#approvalByStatus(taskId, "current");
  }

  pendingApproval(taskId: string): ApprovalRevision | undefined {
    return this.#approvalByStatus(taskId, "pending");
  }

  approvalRevision(taskId: string, revisionId: string): ApprovalRevision | undefined {
    const revision = this.#approvalById(revisionId);
    return revision?.taskId === taskId ? revision : undefined;
  }

  beginApproval(draft: ApprovalDraft): { kind: "existing" | "pending"; revision: ApprovalRevision } {
    return this.transaction(() => {
      const active = this.#activeOpenTask();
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
        return { kind: "existing", revision: current };
      }
      if (current && !draft.replace) {
        throw new WorkflowError(
          "APPROVAL_REPLACE_REQUIRED",
          "Approved content changed; repeat the explicit human action with --replace",
          { taskId: draft.taskId, currentRevisionId: current.id },
        );
      }
      if (!current && draft.replace) {
        throw new WorkflowError("NO_APPROVAL_TO_REPLACE", "The active task has no approval to replace", {
          taskId: draft.taskId,
        });
      }
      const sequence =
        (this.#database
          .query<{ sequence: number }, [string]>(
            "SELECT COALESCE(MAX(sequence), 0) AS sequence FROM approval_revisions WHERE task_id = ?",
          )
          .get(draft.taskId)?.sequence ?? 0) + 1;
      this.execute(
        `
        INSERT INTO approval_revisions(
          id, task_id, sequence, spec_content, plan_content, spec_sha256, plan_sha256,
          approved_at, owner_id, owner_pid, previous_revision_id, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
        `,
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
      const revision = this.#approvalById(draft.id);
      if (!revision) throw new WorkflowError("TRANSACTION_FAILED", "Pending approval was not persisted");
      return { kind: "pending", revision };
    });
  }

  finalizeApproval(taskId: string, revisionId: string): ApprovalRevision {
    return this.transaction(() => {
      const active = this.#activeOpenTask();
      if (active?.id !== taskId) {
        throw new WorkflowError("APPROVAL_TASK_CHANGED", "The active task changed during approval", {
          expected: taskId,
          actual: active?.id ?? null,
        });
      }
      const pending = this.#approvalById(revisionId);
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
      if (current) this.execute("UPDATE approval_revisions SET status = 'superseded' WHERE id = ?", current.id);
      this.execute("UPDATE approval_revisions SET status = 'current' WHERE id = ? AND status = 'pending'", revisionId);
      const revision = this.#approvalById(revisionId);
      if (revision?.status !== "current") {
        throw new WorkflowError("TRANSACTION_FAILED", "Approval revision was not finalized");
      }
      return revision;
    });
  }

  abortApproval(taskId: string, revisionId: string): void {
    this.transaction(() => {
      this.execute(
        "UPDATE approval_revisions SET status = 'aborted' WHERE id = ? AND task_id = ? AND status = 'pending'",
        revisionId,
        taskId,
      );
    });
  }

  approvalHistory(taskId: string): ApprovalRevision[] {
    this.#assertOpen();
    return this.#database
      .query<SqlApprovalRevision, [string]>(`
        SELECT id, task_id AS taskId, sequence, spec_content AS specContent,
          plan_content AS planContent, spec_sha256 AS specSha256, plan_sha256 AS planSha256,
          approved_at AS approvedAt, owner_id AS ownerId, owner_pid AS ownerPid,
          previous_revision_id AS previousRevisionId, status
        FROM approval_revisions
        WHERE task_id = ? AND status IN ('current', 'superseded')
        ORDER BY sequence
      `)
      .all(taskId)
      .map((row) => ({ ...row }));
  }

  #activeOpenTask(): TaskRecord | undefined {
    const task = this.active();
    return task?.completedAt === null ? task : undefined;
  }

  #approvalByStatus(taskId: string, status: ApprovalRevision["status"]): ApprovalRevision | undefined {
    this.#assertOpen();
    const row = this.#database
      .query<SqlApprovalRevision, [string, string]>(`
        SELECT id, task_id AS taskId, sequence, spec_content AS specContent,
          plan_content AS planContent, spec_sha256 AS specSha256, plan_sha256 AS planSha256,
          approved_at AS approvedAt, owner_id AS ownerId, owner_pid AS ownerPid,
          previous_revision_id AS previousRevisionId, status
        FROM approval_revisions WHERE task_id = ? AND status = ?
      `)
      .get(taskId, status);
    return row === null ? undefined : { ...row };
  }

  #approvalById(id: string): ApprovalRevision | undefined {
    this.#assertOpen();
    const row = this.#database
      .query<SqlApprovalRevision, [string]>(`
        SELECT id, task_id AS taskId, sequence, spec_content AS specContent,
          plan_content AS planContent, spec_sha256 AS specSha256, plan_sha256 AS planSha256,
          approved_at AS approvedAt, owner_id AS ownerId, owner_pid AS ownerPid,
          previous_revision_id AS previousRevisionId, status
        FROM approval_revisions WHERE id = ?
      `)
      .get(id);
    return row === null ? undefined : { ...row };
  }

  #task(id: string): TaskRecord | undefined {
    const row = this.#database
      .query<SqlTask, [string]>(`
      SELECT id, created_at AS createdAt, completed_at AS completedAt FROM tasks WHERE id = ?
    `)
      .get(id);
    return row === null ? undefined : { ...row };
  }

  #activate(id: string): void {
    this.execute(
      `
      INSERT INTO active_task(singleton, task_id) VALUES (1, ?)
      ON CONFLICT(singleton) DO UPDATE SET task_id = excluded.task_id
    `,
      id,
    );
  }

  pragmas(): Record<string, string | number> {
    this.#assertOpen();
    return {
      journalMode: String(
        this.#database.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode,
      ),
      synchronous: Number(this.#database.query<{ synchronous: number }, []>("PRAGMA synchronous").get()?.synchronous),
      foreignKeys: Number(
        this.#database.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys,
      ),
      busyTimeout: Number(this.#database.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout),
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#database.close(false);
  }

  #assertOpen(): void {
    if (this.#closed) throw new WorkflowError("STORE_CLOSED", "Workflow database is closed");
  }
}
