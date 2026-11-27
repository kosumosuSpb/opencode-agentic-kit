import { Database, type SQLQueryBindings } from "bun:sqlite";
import { chmod } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

import { WorkflowError } from "../core/errors.ts";
import {
  assertSafeDatabaseFile,
  ensureSafeStateDirectory,
  type StatePathOptions,
  stateDatabasePath,
} from "./state-path.ts";

const SCHEMA_VERSION = 11;
const FORMAT = "opencode-agentic-kit.workflow.v0.9";
const BUSY_TIMEOUT_MS = 5_000;

function thenable(value: unknown): value is PromiseLike<unknown> {
  return (
    ((typeof value === "object" && value !== null) || typeof value === "function") &&
    typeof (value as PromiseLike<unknown>).then === "function"
  );
}

/** Owns the SQLite connection, schema, transaction boundary, and lifecycle. */
export class SqliteDatabase {
  readonly path: string;
  readonly projectId: string;
  readonly #connection: Database;
  #closed = false;

  private constructor(connection: Database, path: string, projectId: string) {
    this.#connection = connection;
    this.path = path;
    this.projectId = projectId;
  }

  static async open(projectId: string, options: StatePathOptions = {}): Promise<SqliteDatabase> {
    const path = stateDatabasePath(projectId, options);
    await ensureSafeStateDirectory(path);
    const existed = (await assertSafeDatabaseFile(path)) === "file";
    let connection: Database | undefined;
    try {
      connection = new Database(path, { create: true, strict: true });
      const database = new SqliteDatabase(connection, path, projectId);
      await database.#configure();
      database.#loadOrInitialize();
      await assertSafeDatabaseFile(path);
      if (!existed) await chmod(path, 0o600);
      return database;
    } catch (error) {
      connection?.close(false);
      if (error instanceof WorkflowError) throw error;
      throw new WorkflowError("INVALID_STATE", "Workflow database is corrupt or unreadable", { path }, error);
    }
  }

  async #configure(): Promise<void> {
    this.#connection.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    await this.#enableWal();
    this.#connection.exec("PRAGMA synchronous = FULL");
    this.#connection.exec("PRAGMA foreign_keys = ON");
  }

  async #enableWal(): Promise<void> {
    const deadline = Date.now() + BUSY_TIMEOUT_MS;
    for (;;) {
      try {
        const result = this.query<{ journal_mode: string }, []>("PRAGMA journal_mode = WAL").get();
        if (result?.journal_mode !== "wal") throw new WorkflowError("INVALID_STATE", "SQLite refused WAL journal mode");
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
    const version = this.#migrateDesignValidations(
      this.#migrateCurrentChecks(
        this.#migrateTddEvidence(
          Number(this.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version),
        ),
      ),
    );
    if (version === 0) {
      const tables = this.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      ).all();
      if (tables.length !== 0) {
        throw new WorkflowError("UNKNOWN_SCHEMA_VERSION", "Unversioned workflow state is not a clean v0.9 database");
      }
      this.#createSchema();
      return;
    }
    if (version === 1) {
      this.#createApprovalSchema();
      this.#createTddSchema();
      this.#createQualitySchema();
      this.#createReviewSchema();
      this.#createAcceptanceSchema();
      this.#connection.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      this.#validateExistingSchema();
      return;
    }
    if (version === 2) {
      this.#createTddSchema();
      this.#createQualitySchema();
      this.#createReviewSchema();
      this.#createAcceptanceSchema();
      this.#connection.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      this.#validateExistingSchema();
      return;
    }
    if (version === 3) {
      this.#createQualitySchema();
      this.#createReviewSchema();
      this.#createAcceptanceSchema();
      this.#connection.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      this.#validateExistingSchema();
      return;
    }
    if (version === 4) {
      this.#migrateQualityV4();
      this.#createReviewSchema();
      this.#createAcceptanceSchema();
      this.#connection.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      this.#validateExistingSchema();
      return;
    }
    if (version === 5) {
      this.#migrateQualityV5();
      this.#createReviewSchema();
      this.#createAcceptanceSchema();
      this.#connection.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      this.#validateExistingSchema();
      return;
    }
    if (version === 6) {
      this.#createReviewSchema();
      this.#createAcceptanceSchema();
      this.#connection.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      this.#validateExistingSchema();
      return;
    }
    if (version === 7) {
      this.#createAcceptanceSchema();
      this.#connection.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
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

  #migrateTddEvidence(version: number): number {
    if (version < 3 || version > 8) return version;
    const columns = this.query<{ name: string }, []>("PRAGMA table_info(tdd_operations)")
      .all()
      .map((column) => column.name);
    for (const column of ["expected_test_id", "test_evidence_json"]) {
      if (!columns.includes(column)) this.#connection.exec(`ALTER TABLE tdd_operations ADD COLUMN ${column} TEXT`);
    }
    if (version === 8) {
      this.#connection.exec("PRAGMA user_version = 9");
      return 9;
    }
    return version;
  }

  #migrateCurrentChecks(version: number): number {
    if (version < 1 || version > 9) return version;
    this.#createCurrentChecksSchema();
    if (version !== 9) return version;
    this.#connection.exec("PRAGMA user_version = 10");
    return 10;
  }

  #createCurrentChecksSchema(): void {
    this.#connection.exec(`CREATE TABLE IF NOT EXISTS current_checks (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      approval_revision_id TEXT NOT NULL REFERENCES approval_revisions(id),
      document TEXT NOT NULL,
      environment_state TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS current_checks_history ON current_checks(task_id, approval_revision_id, sequence);`);
  }

  #migrateDesignValidations(version: number): number {
    if (version < 1 || version > 10) return version;
    this.#createDesignValidationSchema();
    if (version !== 10) return version;
    this.#connection.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    return SCHEMA_VERSION;
  }

  #createDesignValidationSchema(): void {
    this.#connection.exec(`CREATE TABLE IF NOT EXISTS design_validations (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      validator_session_id TEXT NOT NULL UNIQUE,
      model TEXT NOT NULL,
      binding TEXT NOT NULL,
      result TEXT,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS design_validation_latest ON design_validations(task_id, sequence);
    CREATE INDEX IF NOT EXISTS design_validation_turn ON design_validations(session_id, turn_id, sequence);
    CREATE TRIGGER IF NOT EXISTS design_task_selection_changed AFTER UPDATE OF task_id ON active_task
      WHEN OLD.task_id <> NEW.task_id BEGIN
        INSERT INTO metadata(key, value) VALUES ('design_task_selection_version', '1')
        ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1;
      END;`);
  }

  #createSchema(): void {
    this.#connection.exec(`
      CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, completed_at TEXT);
      CREATE TABLE active_task (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        task_id TEXT NOT NULL REFERENCES tasks(id)
      );
    `);
    this.#createApprovalSchema();
    this.#createCurrentChecksSchema();
    this.#createDesignValidationSchema();
    this.#createTddSchema();
    this.#createQualitySchema();
    this.#createReviewSchema();
    this.#createAcceptanceSchema();
    this.execute("INSERT INTO metadata(key, value) VALUES ('format', ?)", FORMAT);
    this.execute("INSERT INTO metadata(key, value) VALUES ('project_id', ?)", this.projectId);
    this.#connection.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  #createApprovalSchema(): void {
    this.#connection.exec(`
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

  #createTddSchema(): void {
    this.#connection.exec(`
      CREATE TABLE tdd_operations (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        approval_revision_id TEXT NOT NULL REFERENCES approval_revisions(id),
        cycle_id TEXT NOT NULL,
        stage TEXT NOT NULL CHECK (stage IN ('red', 'green', 'refactor')),
        scope TEXT NOT NULL CHECK (scope IN ('feature', 'regression')),
        expected_failure TEXT,
        expected_test_id TEXT,
        test_evidence_json TEXT,
        command_json TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        owner_pid INTEGER NOT NULL CHECK (owner_pid > 0),
        status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'aborted')),
        fingerprint_before TEXT NOT NULL,
        fingerprint_after TEXT,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        exit_code INTEGER,
        signal TEXT,
        output_sha256 TEXT CHECK (output_sha256 IS NULL OR length(output_sha256) = 64),
        output_excerpt TEXT,
        termination TEXT CHECK (termination IS NULL OR termination IN ('exit', 'timeout', 'cancelled', 'signal', 'spawn-error')),
        duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
        failure TEXT
      );
      CREATE UNIQUE INDEX tdd_one_pending_per_cycle
        ON tdd_operations(task_id, approval_revision_id, cycle_id) WHERE status = 'pending';
      CREATE UNIQUE INDEX tdd_completed_stage_scope
        ON tdd_operations(task_id, approval_revision_id, cycle_id, stage, scope) WHERE status = 'completed';
      CREATE INDEX tdd_operations_history
        ON tdd_operations(task_id, approval_revision_id, cycle_id, sequence);
    `);
  }

  #createQualitySchema(): void {
    this.#connection.exec(`
      CREATE TABLE quality_runs (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        approval_revision_id TEXT NOT NULL REFERENCES approval_revisions(id),
        spec_sha256 TEXT NOT NULL CHECK (length(spec_sha256) = 64),
        plan_sha256 TEXT NOT NULL CHECK (length(plan_sha256) = 64),
        level TEXT NOT NULL CHECK (level IN ('fast', 'verify', 'full')),
        owner_id TEXT NOT NULL,
        owner_pid INTEGER NOT NULL CHECK (owner_pid > 0),
        status TEXT NOT NULL CHECK (status IN ('pending', 'passed', 'failed', 'aborted')),
        fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
        started_at TEXT NOT NULL,
        completed_at TEXT,
        commands_json TEXT NOT NULL,
        sources_json TEXT NOT NULL,
        tests_json TEXT NOT NULL,
        coverage_json TEXT NOT NULL,
        crapper_json TEXT NOT NULL,
        dryer_json TEXT NOT NULL,
        mutation_json TEXT NOT NULL,
        wheel_json TEXT NOT NULL,
        failure TEXT
      );
      CREATE INDEX quality_runs_history ON quality_runs(project_id, level, sequence);
      CREATE INDEX quality_runs_binding
        ON quality_runs(project_id, task_id, approval_revision_id, level, fingerprint, sequence);
    `);
  }

  #createReviewSchema(): void {
    this.#connection.exec(`
      CREATE TABLE review_runs (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        approval_revision_id TEXT NOT NULL REFERENCES approval_revisions(id),
        spec_sha256 TEXT NOT NULL CHECK (length(spec_sha256) = 64),
        plan_sha256 TEXT NOT NULL CHECK (length(plan_sha256) = 64),
        fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
        level TEXT NOT NULL CHECK (level IN ('verify', 'full')),
        quality_run_id TEXT NOT NULL REFERENCES quality_runs(id),
        quality_sha256 TEXT NOT NULL CHECK (length(quality_sha256) = 64),
        tdd_sha256 TEXT NOT NULL CHECK (length(tdd_sha256) = 64),
        owner_id TEXT NOT NULL,
        owner_pid INTEGER NOT NULL CHECK (owner_pid > 0),
        session_id TEXT UNIQUE CHECK (session_id IS NULL OR length(trim(session_id)) > 0),
        status TEXT NOT NULL CHECK (status IN ('pending', 'passed', 'rejected', 'exception', 'aborted')),
        started_at TEXT NOT NULL,
        completed_at TEXT,
        result_json TEXT,
        failure TEXT,
        CHECK (
          (status = 'pending' AND completed_at IS NULL AND result_json IS NULL AND failure IS NULL) OR
          (status = 'aborted' AND completed_at IS NOT NULL AND result_json IS NULL AND failure IS NOT NULL) OR
          (status IN ('passed', 'rejected', 'exception') AND session_id IS NOT NULL AND
            completed_at IS NOT NULL AND result_json IS NOT NULL AND failure IS NULL)
        )
      );
      CREATE UNIQUE INDEX review_one_pending_per_task_level
        ON review_runs(task_id, level) WHERE status = 'pending';
      CREATE INDEX review_runs_history ON review_runs(task_id, level, sequence);
    `);
  }

  #createAcceptanceSchema(): void {
    this.#connection.exec(`
      CREATE TABLE acceptance_receipts (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id),
        review_id TEXT NOT NULL UNIQUE REFERENCES review_runs(id),
        quality_run_id TEXT NOT NULL REFERENCES quality_runs(id),
        review_sha256 TEXT NOT NULL CHECK (length(review_sha256) = 64),
        accepted_at TEXT NOT NULL CHECK (length(trim(accepted_at)) > 0),
        session_id TEXT NOT NULL CHECK (length(trim(session_id)) > 0)
      );
    `);
  }

  #migrateQualityV4(): void {
    this.#connection.exec(`
      DROP INDEX quality_runs_history;
      DROP INDEX quality_runs_binding;
      ALTER TABLE quality_runs RENAME TO quality_runs_v4;
    `);
    this.#createQualitySchema();
    this.#connection.exec(`
      INSERT INTO quality_runs(
        sequence, id, project_id, task_id, approval_revision_id, spec_sha256, plan_sha256,
        level, owner_id, owner_pid, status, fingerprint, started_at, completed_at,
        commands_json, sources_json, tests_json, coverage_json, crapper_json, dryer_json,
        mutation_json, wheel_json, failure
      )
      SELECT sequence, id, project_id, task_id, approval_revision_id, spec_sha256, plan_sha256,
        level, owner_id, owner_pid, status, fingerprint, started_at, completed_at,
        commands_json, sources_json, tests_json, 'null', 'null', 'null', 'null', wheel_json, failure
      FROM quality_runs_v4;
      DROP TABLE quality_runs_v4;
    `);
  }

  #migrateQualityV5(): void {
    this.#connection.exec(`
      DROP INDEX quality_runs_history;
      DROP INDEX quality_runs_binding;
      ALTER TABLE quality_runs RENAME TO quality_runs_v5;
    `);
    this.#createQualitySchema();
    this.#connection.exec(`
      INSERT INTO quality_runs(
        sequence, id, project_id, task_id, approval_revision_id, spec_sha256, plan_sha256,
        level, owner_id, owner_pid, status, fingerprint, started_at, completed_at,
        commands_json, sources_json, tests_json, coverage_json, crapper_json, dryer_json,
        mutation_json, wheel_json, failure
      )
      SELECT sequence, id, project_id, task_id, approval_revision_id, spec_sha256, plan_sha256,
        level, owner_id, owner_pid, status, fingerprint, started_at, completed_at,
        commands_json, sources_json, tests_json, coverage_json, crapper_json, dryer_json,
        'null', wheel_json, failure
      FROM quality_runs_v5;
      DROP TABLE quality_runs_v5;
    `);
  }

  #validateExistingSchema(): void {
    const integrity = this.query<{ quick_check: string }, []>("PRAGMA quick_check").get();
    if (integrity?.quick_check !== "ok") throw new WorkflowError("INVALID_STATE", "SQLite integrity check failed");
    const violations = this.query("PRAGMA foreign_key_check").all();
    if (violations.length !== 0) {
      throw new WorkflowError("INVALID_STATE", "SQLite foreign key integrity check failed", {
        violations: violations.length,
      });
    }
    const metadata = new Map(
      this.query<{ key: string; value: string }, []>("SELECT key, value FROM metadata")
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
    this.query(
      "SELECT sequence, id, task_id, approval_revision_id, document, environment_state FROM current_checks LIMIT 1",
    ).all();
    this.query(`SELECT sequence, id, task_id, session_id, turn_id, validator_session_id, model, binding, result,
      completed_at FROM design_validations LIMIT 1`).all();
    this.query("SELECT id, created_at, completed_at FROM tasks LIMIT 1").all();
    this.query("SELECT singleton, task_id FROM active_task LIMIT 1").all();
    this.query(`SELECT id, task_id, sequence, spec_content, plan_content, spec_sha256, plan_sha256,
      approved_at, owner_id, owner_pid, previous_revision_id, status FROM approval_revisions LIMIT 1`).all();
    this.query(`SELECT id, project_id, task_id, approval_revision_id, cycle_id, stage, scope,
      expected_failure, command_json, owner_id, owner_pid, status, fingerprint_before,
      fingerprint_after, started_at, completed_at, exit_code, signal, output_sha256,
      output_excerpt, termination, duration_ms, failure, expected_test_id, test_evidence_json FROM tdd_operations LIMIT 1`).all();
    this.query(`SELECT id, project_id, task_id, approval_revision_id, spec_sha256, plan_sha256,
      level, owner_id, owner_pid, status, fingerprint, started_at, completed_at, commands_json,
      sources_json, tests_json, coverage_json, crapper_json, dryer_json, mutation_json, wheel_json, failure
      FROM quality_runs LIMIT 1`).all();
    this.query(`SELECT sequence, id, project_id, task_id, approval_revision_id, spec_sha256, plan_sha256,
      fingerprint, level, quality_run_id, quality_sha256, tdd_sha256, owner_id, owner_pid,
      session_id, status, started_at, completed_at, result_json, failure FROM review_runs LIMIT 1`).all();
    this.query(`SELECT task_id, review_id, quality_run_id, review_sha256, accepted_at, session_id
      FROM acceptance_receipts LIMIT 1`).all();
  }

  query<Row = unknown, Parameters extends SQLQueryBindings[] = SQLQueryBindings[]>(sql: string) {
    this.#assertOpen();
    return this.#connection.query<Row, Parameters>(sql);
  }

  execute(sql: string, ...parameters: SQLQueryBindings[]): unknown {
    return this.query<unknown, SQLQueryBindings[]>(sql).run(...parameters);
  }

  transaction<T>(callback: () => T): T {
    this.#assertOpen();
    if (callback.constructor.name === "AsyncFunction") {
      throw new WorkflowError("ASYNC_TRANSACTION_UNSUPPORTED", "bun:sqlite transaction callbacks must be synchronous");
    }
    let output: { value: T } | undefined;
    const transaction = this.#connection.transaction(() => {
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
    if (output === undefined) throw new WorkflowError("TRANSACTION_FAILED", "SQLite transaction callback did not run");
    return output.value;
  }

  pragmas(): Record<string, string | number> {
    return {
      journalMode: String(this.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode),
      synchronous: Number(this.query<{ synchronous: number }, []>("PRAGMA synchronous").get()?.synchronous),
      foreignKeys: Number(this.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys),
      busyTimeout: Number(this.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout),
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#connection.close(false);
  }

  #assertOpen(): void {
    if (this.#closed) throw new WorkflowError("STORE_CLOSED", "Workflow database is closed");
  }
}
