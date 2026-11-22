import { Database } from "bun:sqlite";
import { Plugin } from "@opencode/plugin";
import { Rpc } from "@opencode/plugin/rpc";

import { WorkflowError } from "../../../src/core/errors.ts";
import { discoverProject } from "../../../src/core/project.ts";
import { TaskService } from "../../../src/core/tasks.ts";
import { SqliteStore } from "../../../src/infrastructure/sqlite-store.ts";

const requestSchema = {
  type: "object",
  properties: {
    projectRoot: { type: "string" },
    stateRoot: { type: "string" },
    taskId: { type: "string" },
    action: { type: "string" },
    version: { type: "integer" },
    mode: { type: "string" },
    captureErrors: { type: "boolean" },
  },
  required: ["projectRoot", "stateRoot"],
  additionalProperties: false,
} as const;

const rpcMethod = { input: requestSchema, output: {} } as const;

const FoundationTestRpc = Rpc.define({
  id: "agentic-kit-foundation-test",
  methods: {
    storageInfo: rpcMethod,
    createTask: rpcMethod,
    useTask: rpcMethod,
    activeContext: rpcMethod,
    transaction: rpcMethod,
    setSchemaVersion: rpcMethod,
    corruptActiveTask: rpcMethod,
    crash: rpcMethod,
  },
  events: {},
});

interface Request {
  projectRoot: string;
  stateRoot: string;
  taskId?: string;
  action?: string;
  version?: number;
  mode?: string;
  captureErrors?: boolean;
}

function parseRequest(value: unknown): Request {
  if (typeof value !== "object" || value === null) throw new TypeError("RPC request must be an object");
  const input = value as Record<string, unknown>;
  if (typeof input.projectRoot !== "string" || typeof input.stateRoot !== "string") {
    throw new TypeError("RPC request requires projectRoot and stateRoot");
  }
  for (const field of ["taskId", "action", "mode"] as const) {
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
  callback: (store: SqliteStore, project: Awaited<ReturnType<typeof discoverProject>>) => unknown,
) {
  const project = await discoverProject(input.projectRoot);
  const store = await SqliteStore.open(project.id, { stateRoot: input.stateRoot });
  try {
    return callback(store, project);
  } finally {
    store.close();
  }
}

export default Plugin.define({
  id: "agentic-kit-foundation-test-wrapper",
  async setup(ctx) {
    const registration = await ctx.rpc.register(FoundationTestRpc, {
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
    });
    return async () => {
      await registration.dispose();
    };
  },
});
