import { WorkflowError } from "../core/errors.ts";
import type {
  QualityCommandRecord,
  QualityCoverageEvidence,
  QualityLevel,
  QualityMetricEvidence,
  QualityMutationEvidence,
  QualityRepository,
  QualityRun,
  QualityRunStatus,
  QualityWheelResult,
} from "../core/quality.ts";
import { assertQualityRunIntegrity } from "../core/quality.ts";
import { environmentRevision } from "./environment-state.ts";
import type { SqliteApprovalRepository } from "./sqlite-approval-repository.ts";
import type { SqliteDatabase } from "./sqlite-database.ts";
import type { SqliteTaskRepository } from "./sqlite-task-repository.ts";

interface SqlQualityRun {
  sequence: number;
  id: string;
  projectId: string;
  taskId: string;
  approvalRevisionId: string;
  specSha256: string;
  planSha256: string;
  level: QualityLevel;
  ownerId: string;
  ownerPid: number;
  status: QualityRunStatus;
  fingerprint: string;
  startedAt: string;
  completedAt: string | null;
  commandsJson: string;
  sourcesJson: string;
  testsJson: string;
  coverageJson: string;
  crapperJson: string;
  dryerJson: string;
  mutationJson: string;
  wheelJson: string;
  failure: string | null;
}

function parseStringArray(value: string, runId: string, field: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) throw new Error("invalid");
    return parsed;
  } catch (error) {
    throw new WorkflowError("INVALID_STATE", `Stored Quality ${field} is corrupt`, { runId }, error);
  }
}

function parseCommands(value: string, runId: string): QualityCommandRecord[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) throw new Error("invalid");
    for (const item of parsed) {
      if (
        typeof item !== "object" ||
        item === null ||
        !Array.isArray((item as QualityCommandRecord).command) ||
        !(item as QualityCommandRecord).command.every((part) => typeof part === "string")
      ) {
        throw new Error("invalid");
      }
    }
    return parsed as QualityCommandRecord[];
  } catch (error) {
    throw new WorkflowError("INVALID_STATE", "Stored Quality command journal is corrupt", { runId }, error);
  }
}

function parseWheel(value: string, runId: string): QualityWheelResult {
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null) throw new Error("invalid");
    const wheel = parsed as Record<string, unknown>;
    const valid =
      typeof wheel.reason === "string" &&
      wheel.reason.length > 0 &&
      ((wheel.applicable === null && wheel.status === "not_run") ||
        (wheel.applicable === false && wheel.status === "not_applicable") ||
        (wheel.applicable === true && (wheel.status === "verified" || wheel.status === "failed")));
    if (!valid) throw new Error("invalid");
    return parsed as QualityWheelResult;
  } catch (error) {
    throw new WorkflowError("INVALID_STATE", "Stored Quality wheel result is corrupt", { runId }, error);
  }
}

function parseCoverage(value: string, runId: string): QualityCoverageEvidence | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null) return null;
    if (
      typeof parsed !== "object" ||
      (parsed as QualityCoverageEvidence).status !== "verified" ||
      !Array.isArray((parsed as QualityCoverageEvidence).sources)
    ) {
      throw new Error("invalid");
    }
    return parsed as QualityCoverageEvidence;
  } catch (error) {
    throw new WorkflowError("INVALID_STATE", "Stored Quality coverage evidence is corrupt", { runId }, error);
  }
}

function parseMetric(value: string, runId: string, field: string): QualityMetricEvidence | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null) return null;
    if (typeof parsed !== "object" || (parsed as QualityMetricEvidence).status !== "passed") {
      throw new Error("invalid");
    }
    return parsed as QualityMetricEvidence;
  } catch (error) {
    throw new WorkflowError("INVALID_STATE", `Stored Quality ${field} evidence is corrupt`, { runId }, error);
  }
}

function parseMutation(value: string, runId: string): QualityMutationEvidence | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null) return null;
    if (typeof parsed !== "object" || parsed === null) throw new Error("invalid");
    const evidence = parsed as Record<string, unknown>;
    if (evidence.status !== "verified" && evidence.status !== "failed") throw new Error("invalid");
    if (evidence.status === "failed") {
      const validCount = (value: unknown): boolean =>
        value === null || (Number.isSafeInteger(value) && (value as number) >= 0);
      if (
        evidence.runId !== runId ||
        evidence.coverageRunId !== runId ||
        typeof evidence.coverageSha256 !== "string" ||
        !/^[0-9a-f]{64}$/u.test(evidence.coverageSha256) ||
        !Array.isArray(evidence.command) ||
        evidence.command.length === 0 ||
        !evidence.command.every((part: unknown) => typeof part === "string" && part.length > 0) ||
        (evidence.exitCode !== null && !Number.isSafeInteger(evidence.exitCode)) ||
        !["exit", "signal", "timeout", "cancelled", "spawn-error"].includes(String(evidence.termination)) ||
        typeof evidence.outputSha256 !== "string" ||
        !/^[0-9a-f]{64}$/u.test(evidence.outputSha256) ||
        evidence.policy !== "all_executed_killed" ||
        typeof evidence.reason !== "string" ||
        evidence.reason.length === 0 ||
        !validCount(evidence.processed) ||
        !validCount(evidence.killed) ||
        !validCount(evidence.survived) ||
        !validCount(evidence.uncovered) ||
        (evidence.score !== null && (typeof evidence.score !== "number" || evidence.score < 0 || evidence.score > 1))
      ) {
        throw new Error("invalid");
      }
      const counts = [evidence.processed, evidence.killed, evidence.survived, evidence.uncovered];
      if (counts.some((item) => item === null) !== counts.every((item) => item === null)) {
        throw new Error("partial mutation counts");
      }
      if (
        evidence.processed !== null &&
        evidence.processed !== (evidence.killed as number) + (evidence.survived as number)
      ) {
        throw new Error("contradictory mutation counts");
      }
    }
    return parsed as QualityMutationEvidence;
  } catch (error) {
    throw new WorkflowError("INVALID_STATE", "Stored Quality Mutation Evidence is corrupt", { runId }, error);
  }
}

export class SqliteQualityRepository implements QualityRepository {
  readonly database: SqliteDatabase;
  readonly #tasks: SqliteTaskRepository;
  readonly #approvals: SqliteApprovalRepository;

  constructor(database: SqliteDatabase, tasks: SqliteTaskRepository, approvals: SqliteApprovalRepository) {
    this.database = database;
    this.#tasks = tasks;
    this.#approvals = approvals;
  }

  reserve(
    run: QualityRun,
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
      if (run.status !== "pending" || run.completedAt !== null || run.commands.length !== 0) {
        throw new WorkflowError("INVALID_QUALITY_RUN", "A new Quality run must be an empty pending record");
      }
      this.#assertContext(run);
      const pending = this.database
        .query<SqlQualityRun, [string, string]>(`${this.#select()}
          WHERE project_id = ? AND level = ? AND status = 'pending' ORDER BY sequence`)
        .all(run.projectId, run.level);
      for (const stale of pending) {
        if (stale.ownerId !== run.ownerId && !ownerAlive(stale.ownerPid)) {
          this.database.execute(
            `UPDATE quality_runs SET status = 'aborted', completed_at = ?, failure = ?
              WHERE id = ? AND status = 'pending'`,
            run.startedAt,
            "QUALITY_OWNER_EXITED: recovered stale run",
            stale.id,
          );
        }
      }
      this.database.execute(
        `INSERT INTO quality_runs(id, project_id, task_id, approval_revision_id, spec_sha256,
          plan_sha256, level, owner_id, owner_pid, status, fingerprint, started_at, completed_at,
          commands_json, sources_json, tests_json, coverage_json, crapper_json, dryer_json,
          mutation_json, wheel_json, failure)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL, '[]', '[]', '[]',
            'null', 'null', 'null', 'null', ?, NULL)`,
        run.id,
        run.projectId,
        run.taskId,
        run.approvalRevisionId,
        run.specSha256,
        run.planSha256,
        run.level,
        run.ownerId,
        run.ownerPid,
        run.fingerprint,
        run.startedAt,
        JSON.stringify(run.wheel),
      );
    });
  }

  finish(run: QualityRun): void {
    assertQualityRunIntegrity(run);
    const superseded = this.database.transaction(() => {
      const stored = this.#byId(run.id);
      if (stored?.status !== "pending") {
        throw new WorkflowError("QUALITY_RESERVATION_LOST", "Quality reservation is no longer pending", {
          runId: run.id,
        });
      }
      if (run.status !== "passed" && run.status !== "failed") {
        throw new WorkflowError("INVALID_QUALITY_RUN", "Finished Quality run must be passed or failed");
      }
      if (run.status === "passed") {
        this.#assertContext(run);
        const newer = this.database
          .query<{ present: number }, [string, string, number]>(
            "SELECT 1 AS present FROM quality_runs WHERE project_id = ? AND level = ? AND sequence > ? LIMIT 1",
          )
          .get(run.projectId, run.level, stored.sequence);
        if (newer !== null) {
          this.database.execute(
            `UPDATE quality_runs SET status = 'aborted', completed_at = ?, commands_json = ?,
              sources_json = ?, tests_json = ?, coverage_json = ?, crapper_json = ?, dryer_json = ?,
              mutation_json = ?, wheel_json = ?, failure = ? WHERE id = ? AND status = 'pending'`,
            run.completedAt,
            JSON.stringify(run.commands),
            JSON.stringify(run.sources),
            JSON.stringify(run.tests),
            JSON.stringify(run.coverage),
            JSON.stringify(run.crapper),
            JSON.stringify(run.dryer),
            JSON.stringify(run.mutation),
            JSON.stringify(run.wheel),
            "QUALITY_RUN_SUPERSEDED: a newer run exists",
            run.id,
          );
          return true;
        }
      }
      this.database.execute(
        `UPDATE quality_runs SET status = ?, completed_at = ?, commands_json = ?, sources_json = ?,
          tests_json = ?, coverage_json = ?, crapper_json = ?, dryer_json = ?, wheel_json = ?,
          mutation_json = ?, failure = ? WHERE id = ? AND status = 'pending'`,
        run.status,
        run.completedAt,
        JSON.stringify(run.commands),
        JSON.stringify(run.sources),
        JSON.stringify(run.tests),
        JSON.stringify(run.coverage),
        JSON.stringify(run.crapper),
        JSON.stringify(run.dryer),
        JSON.stringify(run.wheel),
        JSON.stringify(run.mutation),
        run.failure ?? null,
        run.id,
      );
      return false;
    });
    if (superseded) {
      throw new WorkflowError(
        "QUALITY_RUN_SUPERSEDED",
        `A newer ${run.level.toUpperCase()} run superseded this result`,
        {
          runId: run.id,
        },
      );
    }
  }

  latest(projectId: string, level: QualityLevel): QualityRun | undefined {
    const row = this.database
      .query<SqlQualityRun, [string, string]>(`${this.#select()}
        WHERE project_id = ? AND level = ? ORDER BY sequence DESC LIMIT 1`)
      .get(projectId, level);
    return row === null ? undefined : this.#map(row);
  }

  #assertContext(
    run: Pick<QualityRun, "projectId" | "taskId" | "approvalRevisionId" | "specSha256" | "planSha256">,
  ): void {
    if (run.projectId !== this.database.projectId) {
      throw new WorkflowError("QUALITY_PROJECT_CHANGED", "Quality run belongs to another project");
    }
    const active = this.#tasks.activeOpen();
    if (active?.id !== run.taskId)
      throw new WorkflowError("QUALITY_TASK_CHANGED", "The active task changed during FAST");
    const approval = this.#approvals.currentApproval(run.taskId);
    if (
      approval?.id !== run.approvalRevisionId ||
      approval.specSha256 !== run.specSha256 ||
      approval.planSha256 !== run.planSha256
    ) {
      throw new WorkflowError("QUALITY_APPROVAL_CHANGED", "The current Approval Revision changed during FAST");
    }
  }

  #byId(id: string): SqlQualityRun | undefined {
    const row = this.database.query<SqlQualityRun, [string]>(`${this.#select()} WHERE id = ?`).get(id);
    return row === null ? undefined : row;
  }

  #select(): string {
    return `SELECT sequence, id, project_id AS projectId, task_id AS taskId,
      approval_revision_id AS approvalRevisionId, spec_sha256 AS specSha256,
      plan_sha256 AS planSha256, level, owner_id AS ownerId, owner_pid AS ownerPid,
      status, fingerprint, started_at AS startedAt, completed_at AS completedAt,
      commands_json AS commandsJson, sources_json AS sourcesJson, tests_json AS testsJson,
      coverage_json AS coverageJson, crapper_json AS crapperJson, dryer_json AS dryerJson,
      mutation_json AS mutationJson, wheel_json AS wheelJson, failure FROM quality_runs`;
  }

  #map(row: SqlQualityRun): QualityRun {
    const run: QualityRun = {
      id: row.id,
      projectId: row.projectId,
      taskId: row.taskId,
      approvalRevisionId: row.approvalRevisionId,
      specSha256: row.specSha256,
      planSha256: row.planSha256,
      level: row.level,
      ownerId: row.ownerId,
      ownerPid: row.ownerPid,
      status: row.status,
      fingerprint: row.fingerprint,
      startedAt: row.startedAt,
      completedAt: row.completedAt,
      commands: parseCommands(row.commandsJson, row.id),
      sources: parseStringArray(row.sourcesJson, row.id, "sources"),
      tests: parseStringArray(row.testsJson, row.id, "tests"),
      coverage: parseCoverage(row.coverageJson, row.id),
      crapper: parseMetric(row.crapperJson, row.id, "Crapper"),
      dryer: parseMetric(row.dryerJson, row.id, "Dryer"),
      mutation: parseMutation(row.mutationJson, row.id),
      wheel: parseWheel(row.wheelJson, row.id),
      ...(row.failure === null ? {} : { failure: row.failure }),
    };
    assertQualityRunIntegrity(run);
    return run;
  }
}
