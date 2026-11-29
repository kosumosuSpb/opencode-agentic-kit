import { Database, SQLiteError, type SQLQueryBindings } from "bun:sqlite";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { Plugin } from "@opencode/plugin";
import { Rpc } from "@opencode/plugin/rpc";
import { ApprovalService } from "../../../src/core/approval.ts";
import { designBinding, designSnapshot } from "../../../src/core/design-validation.ts";
import { WorkflowError } from "../../../src/core/errors.ts";
import { fingerprint } from "../../../src/core/fingerprint.ts";
import { discoverProject } from "../../../src/core/project.ts";
import type { QualityRun } from "../../../src/core/quality.ts";
import type { ReviewRecord } from "../../../src/core/review.ts";
import { TaskService } from "../../../src/core/tasks.ts";
import { TDDService } from "../../../src/core/tdd.ts";
import { ApprovalFiles } from "../../../src/infrastructure/approval-files.ts";
import { workflowFingerprint } from "../../../src/infrastructure/environment-state.ts";
import { ProcessExecutor } from "../../../src/infrastructure/process-executor.ts";
import { PythonTestCommandProfile } from "../../../src/infrastructure/python-test-command.ts";
import { pythonWorkflowExecutor } from "../../../src/infrastructure/python-toolchain.ts";
import { SqliteDatabase } from "../../../src/infrastructure/sqlite-database.ts";
import { SqliteStore } from "../../../src/infrastructure/sqlite-store.ts";
import { ensureSafeStateDirectory, stateDatabasePath } from "../../../src/infrastructure/state-path.ts";
import { OPERATION_OWNER_ENV, operationOwnerId } from "../../../src/process-owner.ts";
import { reviewFixtureService } from "./review-lifecycle.ts";
import { observedResult } from "./test-evidence-fixture.ts";

function seedDesignPass(store: SqliteStore, tasks: TaskService, files: ApprovalFiles): void {
  const task = tasks.getActiveContext();
  const binding = designBinding(task, store.currentApproval(task.taskId)?.id ?? null, designSnapshot(files, task));
  const attempt = {
    id: randomUUID(),
    binding,
    sessionId: "fixture",
    turnId: randomUUID(),
    validatorSessionId: randomUUID(),
    model: { providerID: "fixture", id: "fixture" },
  };
  store.transaction(() => {
    if (!store.designValidations.pass(binding)) {
      store.designValidations.reserve(attempt);
      store.designValidations.finish(attempt, { verdict: "pass", summary: "Trusted test fixture", findings: [] });
    }
  });
}

const requestSchema = {
  type: "object",
  properties: {
    projectRoot: { type: "string" },
    stateRoot: { type: "string" },
    taskId: { type: "string" },
    sessionID: { type: "string" },
    resources: { type: "array", items: { type: "string" } },
    action: { type: "string" },
    version: { type: "integer" },
    mode: { type: "string" },
    captureErrors: { type: "boolean" },
    replace: { type: "boolean" },
    delayMs: { type: "integer" },
    cycleId: { type: "string" },
    stage: { type: "string" },
    scope: { type: "string" },
    expectedFailure: { type: "string" },
    command: { type: "array", items: { type: "string" } },
    timeoutMs: { type: "integer" },
    crapperPath: { type: "string" },
    dryerPath: { type: "string" },
  },
  required: ["projectRoot", "stateRoot"],
  additionalProperties: false,
} as const;

const rpcMethod = { input: requestSchema, output: {} } as const;

const FoundationTestRpc = Rpc.define({
  id: "agentic-kit-foundation-test",
  methods: {
    rolePermission: rpcMethod,
    storageInfo: rpcMethod,
    storageWalRetry: rpcMethod,
    environmentFingerprint: rpcMethod,
    createTask: rpcMethod,
    useTask: rpcMethod,
    activeContext: rpcMethod,
    transaction: rpcMethod,
    setSchemaVersion: rpcMethod,
    corruptActiveTask: rpcMethod,
    crash: rpcMethod,
    approve: rpcMethod,
    seedDesignPass: rpcMethod,
    approvalStatus: rpcMethod,
    crashApproval: rpcMethod,
    corruptApprovalHash: rpcMethod,
    recordTdd: rpcMethod,
    tddHistory: rpcMethod,
    crashTddReservation: rpcMethod,
    crashQualityReservation: rpcMethod,
    recoverQualityReservation: rpcMethod,
    reviewReservation: rpcMethod,
    reviewLifecycle: rpcMethod,
  },
  events: {},
});

interface Request {
  projectRoot: string;
  stateRoot: string;
  taskId?: string;
  sessionID?: string;
  resources?: string[];
  action?: string;
  version?: number;
  mode?: string;
  captureErrors?: boolean;
  replace?: boolean;
  delayMs?: number;
  cycleId?: string;
  stage?: "red" | "green" | "refactor";
  scope?: "feature" | "regression";
  expectedFailure?: string;
  command?: string[];
  timeoutMs?: number;
  crapperPath?: string;
  dryerPath?: string;
}

function parseRequest(value: unknown): Request {
  if (typeof value !== "object" || value === null) throw new TypeError("RPC request must be an object");
  const input = value as Record<string, unknown>;
  if (typeof input.projectRoot !== "string" || typeof input.stateRoot !== "string") {
    throw new TypeError("RPC request requires projectRoot and stateRoot");
  }
  for (const field of ["taskId", "sessionID", "action", "mode", "crapperPath", "dryerPath"] as const) {
    if (input[field] !== undefined && typeof input[field] !== "string") {
      throw new TypeError(`${field} must be a string`);
    }
  }
  if (input.version !== undefined && typeof input.version !== "number") {
    throw new TypeError("version must be a number");
  }
  if (input.captureErrors !== undefined && typeof input.captureErrors !== "boolean") {
    throw new TypeError("captureErrors must be a boolean");
  }
  if (input.replace !== undefined && typeof input.replace !== "boolean") {
    throw new TypeError("replace must be a boolean");
  }
  if (input.delayMs !== undefined && typeof input.delayMs !== "number") {
    throw new TypeError("delayMs must be a number");
  }
  if (input.timeoutMs !== undefined && typeof input.timeoutMs !== "number")
    throw new TypeError("timeoutMs must be a number");
  if (
    input.command !== undefined &&
    (!Array.isArray(input.command) || !input.command.every((item) => typeof item === "string"))
  ) {
    throw new TypeError("command must be a string array");
  }
  if (
    input.resources !== undefined &&
    (!Array.isArray(input.resources) || !input.resources.every((item) => typeof item === "string"))
  ) {
    throw new TypeError("resources must be a string array");
  }
  return input as unknown as Request;
}

function withRequest(callback: (request: Request) => unknown) {
  return async (input: unknown) => await callback(parseRequest(input));
}

async function capture(input: Request, callback: () => unknown): Promise<unknown> {
  try {
    return await callback();
  } catch (error: unknown) {
    if (!input.captureErrors) throw error;
    const record =
      error instanceof WorkflowError
        ? error.toJSON()
        : {
            code: error instanceof Error ? error.name : "UNEXPECTED_ERROR",
            message: error instanceof Error ? error.message : String(error),
          };
    return {
      error: record,
    };
  }
}

async function useStore(
  input: Request,
  callback: (store: SqliteStore, project: Awaited<ReturnType<typeof discoverProject>>) => unknown | Promise<unknown>,
) {
  const project = await discoverProject(input.projectRoot);
  const store = await SqliteStore.open(project.id, { stateRoot: input.stateRoot });
  try {
    return await callback(store, project);
  } finally {
    store.close();
  }
}

async function storageWalRetry(input: Request) {
  const { id } = await discoverProject(input.projectRoot);
  const options = { stateRoot: input.stateRoot };
  const path = stateDatabasePath(id, options);
  await ensureSafeStateDirectory(path);
  const blocker = new Database(path, { create: true });
  const query = SqliteDatabase.prototype.query;
  const busyErrors: string[] = [];
  let walAttempts = 0;
  try {
    const initialMode = blocker.query("PRAGMA journal_mode = DELETE").get();
    blocker.exec("BEGIN IMMEDIATE");
    // Release the real SQLite write lock only after the WAL statement reports contention.
    SqliteDatabase.prototype.query = function <Row, Bindings extends SQLQueryBindings[]>(
      this: SqliteDatabase,
      sql: string,
    ) {
      const statement = query.call(this, sql) as ReturnType<typeof query<Row, Bindings>>;
      if (this.path === path && sql === "PRAGMA journal_mode = WAL") {
        walAttempts++;
        if (walAttempts === 1) {
          const get = statement.get;
          statement.get = (...parameters) => {
            statement.get = get;
            try {
              return get.apply(statement, parameters);
            } catch (error: unknown) {
              if (error instanceof SQLiteError && error.code === "SQLITE_BUSY") {
                busyErrors.push(error.code);
                blocker.exec("ROLLBACK");
              }
              throw error;
            }
          };
        }
      }
      return statement;
    };
    const database = await SqliteDatabase.open(id, options);
    try {
      return { initialMode, journalMode: database.pragmas().journalMode, busyErrors, walAttempts };
    } finally {
      database.close();
    }
  } finally {
    SqliteDatabase.prototype.query = query;
    blocker.close();
  }
}

function qualityRun(
  store: SqliteStore,
  id: string,
  status: QualityRun["status"] = "pending",
  level: QualityRun["level"] = "fast",
): QualityRun {
  const task = store.tasks.active();
  if (!task) throw new WorkflowError("NO_ACTIVE_TASK", "Create or select a task first");
  const approval = store.approvals.currentApproval(task.id);
  if (!approval) throw new WorkflowError("NO_APPROVAL", "The active task has no approved baseline");
  return {
    id,
    projectId: store.projectId,
    taskId: task.id,
    approvalRevisionId: approval.id,
    specSha256: approval.specSha256,
    planSha256: approval.planSha256,
    level,
    ownerId: operationOwnerId(),
    ownerPid: process.pid,
    status,
    fingerprint: "f".repeat(64),
    startedAt: "2026-11-23T00:00:00.000Z",
    completedAt: status === "pending" ? null : "2026-11-23T00:00:01.000Z",
    commands: [],
    sources: ["sample.py"],
    tests: ["tests/test_sample.py"],
    coverage: null,
    crapper: null,
    dryer: null,
    mutation: null,
    wheel: {
      applicable: null,
      status: "not_run",
      reason: level === "fast" ? "FAST does not run wheel verification" : `${level.toUpperCase()} is pending`,
    },
  };
}

function passedQualityRun(pending: QualityRun): QualityRun {
  const tools = ["python", "ruff", "mypy", "pytest", "coverage", "crapper", "dryer"];
  const checks = [
    "ruff-check",
    "ruff-format",
    "mypy",
    "pytest-coverage",
    "coverage-lcov",
    "coverage-validate",
    "crapper",
    "dryer",
    "wheel-applicability",
  ];
  const names =
    pending.level === "verify"
      ? [...tools, ...checks]
      : pending.level === "full"
        ? [...tools, "mutator", ...checks.slice(0, -1), "mutator", "wheel-applicability"]
        : ["probe"];
  const commands = names.map((tool, index) => ({
    kind: (pending.level !== "fast" && index < tools.length + (pending.level === "full" ? 1 : 0) ? "tool" : "check") as
      | "tool"
      | "check",
    tool,
    command: [tool],
    exitCode: 0,
    signal: null,
    termination: "exit" as const,
    outputSha256: String(index).padStart(64, "0"),
    outputExcerpt: tool === "mutator" && index >= tools.length + 1 ? "Total sample 2 0 0 2 100.0%" : "ok",
    durationMs: 0,
  }));
  return {
    ...pending,
    status: "passed",
    completedAt: "2026-11-23T00:00:01.000Z",
    commands: commands.map((entry) =>
      entry.tool === "pytest-coverage"
        ? {
            ...entry,
            testEvidence: observedResult(
              { ...entry, stdout: "", stderr: "" },
              {
                projectId: pending.projectId,
                taskId: pending.taskId,
                approvalRevisionId: pending.approvalRevisionId,
                runId: pending.id,
                fingerprint: pending.fingerprint,
              },
              "/fixture",
              pending.tests,
            ).testEvidence,
          }
        : entry,
    ),
    ...(pending.level !== "fast"
      ? {
          coverage: {
            status: "verified" as const,
            runId: pending.id,
            fingerprint: pending.fingerprint,
            artifact: "target/coverage/python/lcov.info",
            sha256: "a".repeat(64),
            sources: ["sample.py"],
            sourceRecords: 1,
            lineRecords: 1,
          },
          crapper: { status: "passed" as const, threshold: 10, outputSha256: "b".repeat(64) },
          dryer: { status: "passed" as const, threshold: 0.8, outputSha256: "c".repeat(64) },
          mutation:
            pending.level === "full"
              ? {
                  status: "verified" as const,
                  runId: pending.id,
                  coverageRunId: pending.id,
                  coverageSha256: "a".repeat(64),
                  command: ["mutator"],
                  exitCode: 0 as const,
                  termination: "exit" as const,
                  outputSha256: String(16).padStart(64, "0"),
                  processed: 2,
                  killed: 2,
                  survived: 0,
                  uncovered: 0,
                  score: 1,
                  policy: "all_executed_killed" as const,
                }
              : null,
          wheel: { applicable: false as const, status: "not_applicable" as const, reason: "no metadata" },
        }
      : {}),
  };
}

export default Plugin.define({
  id: "agentic-kit-foundation-test-wrapper",
  async setup(ctx) {
    const registration = await ctx.rpc.register(FoundationTestRpc, {
      rolePermission: withRequest(async (raw) => {
        const { sessionID, action, resources } = raw;
        if (!sessionID || !action || !resources) throw new Error("Missing permission probe input");
        // Real OpenCode permission evaluation; this fixture does not execute the requested action.
        return await capture(raw, async () => {
          await ctx.permission.assert({
            sessionID,
            action,
            resources,
            save: [],
          });
          return { allowed: true };
        });
      }),
      environmentFingerprint: withRequest(
        async (raw) =>
          await capture(raw, () =>
            useStore(raw, async (store, project) => ({
              worktree: await fingerprint(project.root),
              workflow: await workflowFingerprint(project.root, store.database),
            })),
          ),
      ),
      storageInfo: withRequest(
        async (raw) =>
          await capture(raw, () =>
            useStore(raw, (store) => ({
              path: store.path,
              pragmas: store.pragmas(),
              status: new TaskService({ id: store.projectId, root: raw.projectRoot }, store).status(),
            })),
          ),
      ),
      storageWalRetry: withRequest(storageWalRetry),
      createTask: withRequest(
        async (raw) =>
          await capture(raw, () =>
            useStore(raw, (store, project) => new TaskService(project, store).create(String(raw.taskId))),
          ),
      ),
      useTask: withRequest(
        async (raw) =>
          await capture(raw, () =>
            useStore(raw, (store, project) => new TaskService(project, store).use(String(raw.taskId))),
          ),
      ),
      activeContext: withRequest(
        async (raw) =>
          await capture(raw, () =>
            useStore(raw, (store, project) => new TaskService(project, store).getActiveContext()),
          ),
      ),
      transaction: withRequest(
        async (raw) =>
          await capture(raw, () =>
            useStore(raw, (store) => {
              const id = String(raw.taskId);
              if (raw.action === "commit") {
                store.transaction(() =>
                  store.execute(
                    "INSERT INTO tasks(id, created_at, completed_at) VALUES (?, ?, NULL)",
                    id,
                    "2026-11-22T00:00:00.000Z",
                  ),
                );
                return { committed: true };
              }
              if (raw.action === "rollback") {
                try {
                  store.transaction(() => {
                    store.execute(
                      "INSERT INTO tasks(id, created_at, completed_at) VALUES (?, ?, NULL)",
                      id,
                      "2026-11-22T00:00:00.000Z",
                    );
                    throw new Error("EXPECTED_ROLLBACK");
                  });
                } catch (error: unknown) {
                  if (!(error instanceof Error) || error.message !== "EXPECTED_ROLLBACK") throw error;
                }
                return { rolledBack: true };
              }
              if (raw.action === "async") {
                store.transaction(async () => undefined);
                return { unexpected: true };
              }
              throw new Error("UNKNOWN_TRANSACTION_ACTION");
            }),
          ),
      ),
      setSchemaVersion: withRequest(
        async (raw) =>
          await useStore(raw, (store) => {
            const path = store.path;
            store.close();
            const database = new Database(path);
            database.exec(`PRAGMA user_version = ${Number(raw.version)}`);
            database.close();
            return {};
          }),
      ),
      corruptActiveTask: withRequest(
        async (raw) =>
          await useStore(raw, (store) => {
            const path = store.path;
            store.close();
            const database = new Database(path);
            database.exec("PRAGMA foreign_keys = OFF");
            database.query("INSERT OR REPLACE INTO active_task(singleton, task_id) VALUES (1, 'missing-task')").run();
            database.close();
            return {};
          }),
      ),
      crash: withRequest(async (raw) => {
        const project = await discoverProject(raw.projectRoot);
        const store = await SqliteStore.open(project.id, { stateRoot: raw.stateRoot });
        const id = String(raw.taskId);
        if (raw.mode === "uncommitted") {
          store.transaction(() => {
            store.execute(
              "INSERT INTO tasks(id, created_at, completed_at) VALUES (?, ?, NULL)",
              id,
              "2026-11-22T00:00:00.000Z",
            );
            process.kill(process.pid, "SIGKILL");
          });
        } else {
          store.transaction(() =>
            store.execute(
              "INSERT INTO tasks(id, created_at, completed_at) VALUES (?, ?, NULL)",
              id,
              "2026-11-22T00:00:00.000Z",
            ),
          );
          store.close();
          process.kill(process.pid, "SIGKILL");
        }
        return {};
      }),
      seedDesignPass: withRequest(
        async (raw) =>
          await useStore(raw, (store, project) => {
            seedDesignPass(store, new TaskService(project, store), new ApprovalFiles(project.root));
            return {};
          }),
      ),
      approve: withRequest(
        async (raw) =>
          await capture(raw, () =>
            useStore(raw, async (store, project) => {
              const tasks = new TaskService(project, store);
              const files = new ApprovalFiles(project.root, {
                afterPublish(index) {
                  if (index === 0 && raw.delayMs && raw.delayMs > 0) {
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, raw.delayMs);
                  }
                },
              });
              seedDesignPass(store, tasks, files);
              const outcome = await new ApprovalService(tasks, store, files).approve(
                raw.replace === undefined ? {} : { replace: raw.replace },
              );
              return {
                kind: outcome.kind,
                revisionId: outcome.revision.id,
                sequence: outcome.revision.sequence,
              };
            }),
          ),
      ),
      approvalStatus: withRequest(
        async (raw) =>
          await capture(raw, () =>
            useStore(raw, (store, project) => {
              const approval = new ApprovalService(
                new TaskService(project, store),
                store,
                new ApprovalFiles(project.root),
              );
              return {
                baseline: approval.validateCurrent(),
                history: approval.history().map(({ id, sequence, status, previousRevisionId }) => ({
                  id,
                  sequence,
                  status,
                  previousRevisionId,
                })),
              };
            }),
          ),
      ),
      corruptApprovalHash: withRequest(
        async (raw) =>
          await useStore(raw, (store, project) => {
            const taskId = new TaskService(project, store).getActive().id;
            store.execute(
              "UPDATE approval_revisions SET spec_sha256 = ? WHERE task_id = ? AND status = 'current'",
              "0".repeat(64),
              taskId,
            );
            return {};
          }),
      ),
      crashApproval: withRequest(async (raw) => {
        const project = await discoverProject(raw.projectRoot);
        const store = await SqliteStore.open(project.id, { stateRoot: raw.stateRoot });
        const tasks = new TaskService(project, store);
        const files = new ApprovalFiles(project.root, {
          afterPublish(index) {
            if (index === 0) process.kill(process.pid, "SIGKILL");
          },
        });
        seedDesignPass(store, tasks, files);
        await new ApprovalService(tasks, store, files).approve(
          raw.replace === undefined ? {} : { replace: raw.replace },
        );
        return {};
      }),
      recordTdd: withRequest(
        async (raw) =>
          await capture(raw, () =>
            useStore(raw, async (store, project) => {
              const tasks = new TaskService(project, store);
              const approval = new ApprovalService(tasks, store, new ApprovalFiles(project.root));
              const profile = new PythonTestCommandProfile(project.root);
              const service = new TDDService({
                project,
                repository: store,
                executor: pythonWorkflowExecutor(project.root, new ProcessExecutor({ killGraceMs: 20 })),
                resolveCommand: async (command) => await profile.resolve(command),
                approvedPlan: () => approval.tddPlan(),
                approvedCycle: (id) => approval.tddCycle(id),
                activeContext: () => {
                  const taskId = tasks.getActiveContext().taskId;
                  if (!store.currentApproval(taskId)) return { taskId, approvalRevisionId: null };
                  const baseline = approval.validateCurrent();
                  return { taskId, approvalRevisionId: baseline.revisionId };
                },
                fingerprint: async () => await fingerprint(project.root),
              });
              const controller = raw.mode === "cancel" ? new AbortController() : undefined;
              if (controller) setTimeout(() => controller.abort(), 30);
              const signal = raw.mode === "pre-cancel" ? AbortSignal.abort() : controller?.signal;
              const recorded = await service.record({
                cycleId: String(raw.cycleId),
                stage: raw.stage ?? "red",
                scope: raw.scope ?? "feature",
                command: raw.command ?? ["python", "-m", "unittest", "discover"],
                ...(raw.expectedFailure === undefined ? {} : { expectedFailure: raw.expectedFailure }),
                ...(raw.timeoutMs === undefined ? {} : { timeoutMs: raw.timeoutMs }),
                ...(signal === undefined ? {} : { signal }),
              });
              return {
                id: recorded.id,
                status: recorded.status,
                exitCode: recorded.result?.exitCode,
                termination: recorded.result?.termination,
              };
            }),
          ),
      ),
      tddHistory: withRequest(
        async (raw) =>
          await capture(raw, () =>
            useStore(raw, (store, project) => {
              const tasks = new TaskService(project, store);
              const approval = new ApprovalService(tasks, store, new ApprovalFiles(project.root)).validateCurrent();
              return store.history(approval.taskId, approval.revisionId).map((item) => ({
                id: item.id,
                cycleId: item.cycleId,
                stage: item.stage,
                scope: item.scope,
                status: item.status,
                approvalRevisionId: item.approvalRevisionId,
                termination: item.result?.termination,
              }));
            }),
          ),
      ),
      crashTddReservation: withRequest(async (raw) => {
        const project = await discoverProject(raw.projectRoot);
        const store = await SqliteStore.open(project.id, { stateRoot: raw.stateRoot });
        const tasks = new TaskService(project, store);
        const baseline = new ApprovalService(tasks, store, new ApprovalFiles(project.root)).validateCurrent();
        const ownerId = operationOwnerId();
        store.reserve({
          id: randomUUID(),
          projectId: project.id,
          taskId: baseline.taskId,
          approvalRevisionId: baseline.revisionId,
          cycleId: String(raw.cycleId),
          stage: raw.stage ?? "red",
          scope: raw.scope ?? "feature",
          expectedFailure: raw.expectedFailure ?? "expected failure",
          command: raw.command ?? ["python", "-m", "unittest", "discover"],
          ownerId,
          ownerPid: process.pid,
          status: "pending",
          fingerprintBefore: await fingerprint(project.root),
          fingerprintAfter: null,
          startedAt: new Date().toISOString(),
          completedAt: null,
        });
        if (raw.mode === "orphan" || raw.mode === "orphan-unmarked") {
          const child = spawn(
            "/usr/bin/python3",
            [
              "-c",
              "import os, pathlib, signal, sys; pathlib.Path(sys.argv[1]).write_text(str(os.getpid())); print('ready', flush=True); signal.pause()",
              String(raw.taskId),
            ],
            {
              env: raw.mode === "orphan-unmarked" ? {} : { ...process.env, [OPERATION_OWNER_ENV]: ownerId },
              detached: true,
              stdio: ["ignore", "pipe", "ignore"],
            },
          );
          await once(child.stdout, "data");
        }
        process.kill(process.pid, "SIGKILL");
        return {};
      }),
      crashQualityReservation: withRequest(async (raw) => {
        const project = await discoverProject(raw.projectRoot);
        const store = await SqliteStore.open(project.id, { stateRoot: raw.stateRoot });
        const level = raw.mode === "full" ? "full" : raw.mode === "verify" ? "verify" : "fast";
        const id = `crashed-quality-run${level === "fast" ? "" : `-${level}`}`;
        store.quality.reserve(qualityRun(store, id, "pending", level));
        process.kill(process.pid, "SIGKILL");
        return {};
      }),
      reviewLifecycle: withRequest(
        async (raw) =>
          await capture(raw, () =>
            useStore(raw, async (store, project) => {
              const { review, tdd, checks } = reviewFixtureService(project, store, {
                ...(raw.crapperPath === undefined ? {} : { trustedCrapperExecutable: raw.crapperPath }),
                ...(raw.dryerPath === undefined ? {} : { trustedDryerExecutable: raw.dryerPath }),
              });
              if (raw.action === "historical") return tdd.evidence();
              if (raw.action === "refresh") {
                await checks.ensure();
                return checks.ready(await workflowFingerprint(project.root, store.database));
              }
              if (raw.action === "current-ready")
                return checks.ready(await workflowFingerprint(project.root, store.database));
              if (raw.action === "ready") return await review.ready("verify");
              if (raw.action !== "complete") throw new Error("Unknown Review lifecycle action");
              const { record, context } = await review.begin("verify");
              const sessionId = `fixture-${record.id}`;
              review.assignSession(record.id, sessionId);
              const completed = await review.complete(record.id, sessionId, {
                verdict: "pass",
                summary: "Fixture Reviewer conclusion",
                findings: [],
                criteria: context.criteria.map((id) => ({
                  id,
                  status: "satisfied",
                  evidence: ["Fixture code inspection and current VERIFY"],
                })),
              });
              return {
                record: completed,
                criteria: context.criteria,
                tddStages: context.tdd.completed.map((operation) => operation.stage),
                qualityRunId: context.quality.id,
                previousQuality: context.previousQuality,
              };
            }),
          ),
      ),
      reviewReservation: withRequest(
        async (raw) =>
          await capture(raw, () =>
            useStore(raw, (store) => {
              const level = raw.mode === "full" ? "full" : "verify";
              const id = String(raw.taskId);
              if (raw.action === "get") return store.reviews.get(id);
              if (raw.action === "latest") {
                const active = store.tasks.active();
                if (!active) throw new Error("No task");
                return store.reviews.latest(active.id, level);
              }
              const existing = store.reviews.get(id);
              if (
                raw.action === "assign" ||
                raw.action === "pass" ||
                raw.action === "abort" ||
                raw.action === "guard-fail"
              ) {
                if (!existing) throw new Error("Missing Review");
                const next: ReviewRecord =
                  raw.action === "assign" || raw.action === "guard-fail"
                    ? { ...existing, sessionId: `session-${id}` }
                    : raw.action === "abort"
                      ? { ...existing, status: "aborted", completedAt: new Date().toISOString(), failure: "cancelled" }
                      : {
                          ...existing,
                          status: "passed",
                          completedAt: new Date().toISOString(),
                          result: {
                            verdict: "pass",
                            summary: "Fixture only",
                            findings: [],
                            criteria: [{ id: "AC1", status: "satisfied", evidence: ["Fixture only"] }],
                          },
                        };
                store.reviews.replace(existing, next, () => {
                  if (raw.action === "guard-fail") throw new WorkflowError("TEST_GUARD", "guard rejected");
                });
                return store.reviews.get(id);
              }
              const quality = store.quality.latest(store.projectId, level);
              if (!quality) throw new Error("Missing Quality run");
              const record: ReviewRecord = {
                id,
                projectId: quality.projectId,
                taskId: quality.taskId,
                approvalRevisionId: quality.approvalRevisionId,
                specSha256: quality.specSha256,
                planSha256: quality.planSha256,
                fingerprint: quality.fingerprint,
                level,
                qualityRunId: quality.id,
                qualitySha256: "a".repeat(64),
                tddSha256: "b".repeat(64),
                ownerId: operationOwnerId(),
                ownerPid: process.pid,
                sessionId: null,
                status: "pending",
                startedAt: new Date().toISOString(),
                completedAt: null,
                result: null,
                failure: null,
              };
              store.reviews.reserve(record, () => {});
              if (raw.action === "crash") process.kill(process.pid, "SIGKILL");
              return store.reviews.get(id);
            }),
          ),
      ),
      recoverQualityReservation: withRequest(
        async (raw) =>
          await useStore(raw, (store) => {
            const level = raw.mode === "full" ? "full" : raw.mode === "verify" ? "verify" : "fast";
            const pending = qualityRun(store, randomUUID(), "pending", level);
            store.quality.reserve(pending);
            store.quality.finish(passedQualityRun(pending));
            return store.quality.latest(store.projectId, level);
          }),
      ),
    });
    return async () => {
      await registration.dispose();
    };
  },
});
