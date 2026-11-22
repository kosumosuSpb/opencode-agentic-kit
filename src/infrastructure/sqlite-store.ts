import { Database, type SQLQueryBindings } from "bun:sqlite";
import { chmod } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

import { WorkflowError } from "../core/errors.ts";
import type { TaskRecord, TaskRepository } from "../core/tasks.ts";
import {
  assertSafeDatabaseFile,
  ensureSafeStateDirectory,
  type StatePathOptions,
  stateDatabasePath,
} from "./state-path.ts";

const SCHEMA_VERSION = 1;
const FORMAT = "opencode-agentic-kit.workflow.v0.9";
const BUSY_TIMEOUT_MS = 5_000;

interface SqlTask {
  id: string;
  createdAt: string;
  completedAt: string | null;
}

function thenable(value: unknown): value is PromiseLike<unknown> {
  return (
    ((typeof value === "object" && value !== null) || typeof value === "function") &&
    typeof (value as PromiseLike<unknown>).then === "function"
  );
}

export class SqliteStore implements TaskRepository {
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
