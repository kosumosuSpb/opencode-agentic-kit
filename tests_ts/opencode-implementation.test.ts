import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Plugin } from "@opencode/plugin";
import { ApprovalService } from "../src/core/approval.ts";
import { CurrentCheckService } from "../src/core/current-checks.ts";
import type { WorkflowError } from "../src/core/errors.ts";
import { discoverProject } from "../src/core/project.ts";
import { QualityService } from "../src/core/quality.ts";
import { TaskService } from "../src/core/tasks.ts";
import { TDDService } from "../src/core/tdd.ts";
import { ImplementationState } from "../src/infrastructure/implementation-state.ts";
import { OpenCodeImplementation } from "../src/infrastructure/opencode-implementation.ts";
import type { SqliteStore } from "../src/infrastructure/sqlite-store.ts";
import { WorkflowSessions } from "../src/infrastructure/workflow-sessions.ts";

function fixture(project = { id: "project", root: "/work/project" }) {
  const binding = {
    projectId: project.id,
    taskId: "task",
    approvalRevisionId: "approval",
    role: "developer",
    purpose: "implementation",
    model: { providerID: "fixture", id: "model", variant: "high" },
  } as const;
  const session = {
    agent: "developer",
    model: binding.model,
    location: { directory: project.root },
    time: { busy: 0, idle: 1 },
  };
  const agent: { mode: string; model?: typeof binding.model } = { mode: "primary", model: binding.model };
  const skills = [{ id: "ub-mode", path: "/skills/ub-mode/SKILL.md", content: "Original fixture content" }];
  const hooks = new Map<string, (call: Record<string, unknown>) => Promise<void>>();
  const tools = new Map<string, { execute: (input: unknown, context: unknown) => Promise<unknown> }>();
  let prompt: Record<string, unknown> | undefined;
  let failPrompt = false;
  let closes = 0;
  const ctx = {
    agent: { get: async () => ({ data: agent }) },
    skill: { list: async () => ({ data: skills }) },
    session: {
      get: async () => session,
      switchAgent: async ({ agent }: { agent: string }) => {
        session.agent = agent;
      },
      switchModel: async ({ model }: { model: typeof binding.model }) => {
        session.model = model;
      },
      prompt: async (input: Record<string, unknown>) => {
        prompt = input;
        if (failPrompt) throw new Error("launch failed");
      },
    },
    tool: {
      hook: async (name: string, callback: (call: Record<string, unknown>) => Promise<void>) => {
        hooks.set(name, callback);
        return { dispose: async () => {} };
      },
      transform: async (transform: (editor: unknown) => void) => {
        transform({
          add: (tool: { name: string; execute: (input: unknown, context: unknown) => Promise<unknown> }) =>
            tools.set(tool.name, tool),
        });
        return { dispose: async () => {} };
      },
    },
  } as unknown as Plugin.Context;
  const sessions = new WorkflowSessions();
  sessions.bind("session", binding);
  const store = {
    tasks: {},
    approvals: {},
    tdd: {},
    quality: {},
    currentChecks: {},
    close: () => {
      closes++;
    },
  } as unknown as SqliteStore;
  const adapter = new OpenCodeImplementation(ctx, sessions, async () => store);
  const checked = async () => {
    const current = sessions.lookup("session");
    assert.ok(current);
    return { root: project.root, project, binding: current, stillBound: () => true };
  };
  return {
    ctx,
    project,
    binding,
    session,
    agent,
    skills,
    hooks,
    tools,
    sessions,
    adapter,
    checked,
    invocation: { sessionID: "session", prompt: { text: "extra context" }, delivery: "steer" } as Parameters<
      OpenCodeImplementation["start"]
    >[0],
    store,
    get closes() {
      return closes;
    },
    getPrompt() {
      return prompt;
    },
    failPrompt: () => {
      failPrompt = true;
    },
  };
}

test("protected operations revalidate skill, exact selection, task and Approval at use time", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ak-grant-revalidation-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", directory]);
  const project = await discoverProject(directory);
  const f = fixture(project);
  t.mock.method(ApprovalService.prototype, "validateCurrent", () => ({
    taskId: "task",
    revisionId: "approval",
    specSha256: "spec",
    planSha256: "plan",
  }));
  t.mock.method(ApprovalService.prototype, "tddPlan", () => ({
    criteria: ["AC1"],
    cycles: [
      {
        id: "cycle",
        criteria: ["AC1"],
        feature: ["python", "-m", "pytest", "-c", "checks.ini", "tests/test_feature.py"],
        regression: ["python", "-m", "pytest"],
        expectedRed: { testId: "test", reason: "missing" },
      },
    ],
  }));
  const skill = f.skills[0];
  assert.ok(skill);
  const binding = {
    ...f.binding,
    directory: project.root,
    skill: {
      path: skill.path,
      sha256: createHash("sha256").update(skill.content).digest("hex"),
    },
  };
  f.sessions.bind("session", binding);
  await assert.rejects(f.adapter.checked("session"), { code: "IMPLEMENTATION_SKILL_REQUIRED" });
  assert.equal(f.sessions.lookup("session"), binding);
  f.sessions.skillLoaded("session", binding);
  assert.deepEqual((await f.adapter.checked("session")).protectedPaths, [join(project.root, "checks.ini")]);
  for (const incompatible of [
    { ...binding, taskId: "other" },
    { ...binding, approvalRevisionId: "other" },
    { ...binding, model: { ...binding.model, variant: "other" } },
  ]) {
    f.sessions.bind("session", incompatible);
    await assert.rejects(f.adapter.checked("session", false), { code: "IMPLEMENTATION_CHANGED" });
    assert.equal(f.sessions.lookup("session"), undefined);
  }
  f.sessions.bind("session", binding);
  skill.content = "Changed native registry content";
  await assert.rejects(f.adapter.checked("session", false), { code: "IMPLEMENTATION_SKILL_CHANGED" });
  skill.content = "Original fixture content";
  f.sessions.bind("session", binding);
  f.session.agent = "architect";
  await assert.rejects(f.adapter.checked("session", false), { code: "IMPLEMENTATION_CHANGED" });
  f.session.agent = "developer";
  const subdirectory = join(project.root, "subdir");
  await mkdir(subdirectory);
  f.sessions.bind("session", binding);
  f.session.location.directory = subdirectory;
  await assert.rejects(f.adapter.checked("session", false), { code: "IMPLEMENTATION_CHANGED" });
  f.session.location.directory = project.root;
  f.sessions.bind("session", binding);
  delete f.agent.model;
  await assert.rejects(f.adapter.checked("session", false), { code: "MODEL_NOT_CONFIGURED" });
  assert.equal(f.sessions.lookup("session"), undefined);
});

test("a late native skill failure cannot revoke a newer implementation binding", async (t) => {
  const f = fixture();
  t.mock.method(f.adapter, "checked", f.checked);
  const dispose = await f.adapter.register();
  const call = {
    tool: "skill",
    sessionID: "session",
    agent: "developer",
    messageID: "message",
    id: "call",
    input: { id: "ub-mode" },
  };
  await f.hooks.get("execute.before")?.(call);
  const next = { ...f.binding };
  f.sessions.bind("session", next);
  await f.hooks.get("execute.after")?.({ ...call, status: "error" });
  assert.equal(f.sessions.lookup("session"), next);
  await dispose();
});

test("only an actual successful original skill call grants writes for its exact binding", async (t) => {
  const f = fixture();
  t.mock.method(f.adapter, "checked", f.checked);
  const dispose = await f.adapter.register();
  const call = {
    tool: "skill",
    sessionID: "session",
    agent: "developer",
    messageID: "message",
    id: "call",
    input: { id: "ub-mode" },
  };
  await f.hooks.get("execute.after")?.({ ...call, status: "completed" });
  assert.equal(f.sessions.hasSkill("session"), false);
  await assert.rejects(
    f.hooks.get("execute.before")?.({ ...call, input: { id: "other" } }) ?? Promise.resolve(),
    /Only the original/,
  );
  await f.hooks.get("execute.before")?.(call);
  await f.hooks.get("execute.after")?.({ ...call, status: "completed" });
  assert.equal(f.sessions.hasSkill("session"), true);
  await f.hooks.get("execute.before")?.(call);
  await f.hooks.get("execute.after")?.({ ...call, status: "error" });
  assert.equal(f.sessions.lookup("session"), undefined);
  await assert.rejects(
    f.tools.get("agentic_tdd")?.execute({}, { agent: "architect" }) ?? Promise.resolve(),
    /Developer tools require/,
  );
  await dispose();
});

test("preflight refuses missing model, missing original skill, busy session and cancellation without launching", async (t) => {
  const f = fixture();
  t.mock.method(ApprovalService.prototype, "validateCurrent", () => ({
    taskId: "task",
    revisionId: "approval",
    specSha256: "spec",
    planSha256: "plan",
  }));
  t.mock.method(f.adapter, "checked", f.checked);
  const inspect = t.mock.method(
    ImplementationState.prototype,
    "inspect",
    async () =>
      ({
        environment: { backend: "venv", missing: [], python: "python", probe: {}, dependencyCheck: "passed" },
      }) as unknown as Awaited<ReturnType<ImplementationState["inspect"]>>,
  );
  delete f.agent.model;
  await assert.rejects(f.adapter.start(f.invocation, f.project), /agents.developer.model/);
  assert.equal(f.sessions.lookup("session"), undefined);
  f.agent.model = f.binding.model;
  f.session.time.busy = 2;
  await assert.rejects(f.adapter.start(f.invocation, f.project), /Wait for or interrupt/);
  f.session.time.idle = 3;
  const original = f.skills.pop();
  await assert.rejects(f.adapter.start(f.invocation, f.project), /original ub-mode/);
  assert.ok(original);
  f.skills.push(original);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(f.adapter.start(f.invocation, f.project, controller.signal), /abort/i);
  assert.equal(f.getPrompt(), undefined);
  assert.equal(inspect.mock.callCount(), 1);
  await f.adapter.start(f.invocation, f.project);
  assert.equal(f.getPrompt()?.resume, true);
  assert.equal(f.getPrompt()?.delivery, "steer");
  assert.match(String(f.getPrompt()?.text), /extra context/);
  assert.equal(f.sessions.lookup("session")?.model.variant, "high");
  assert.equal(f.sessions.hasSkill("session"), false);
  f.failPrompt();
  await assert.rejects(f.adapter.start(f.invocation, f.project), /launch failed/);
  assert.equal(f.sessions.lookup("session"), undefined);
  assert.equal(f.closes, 6);
});

test("implementation launch serializes preflight, rejects a changed task and preserves a newer grant on failure", async (t) => {
  const f = fixture();
  t.mock.method(ApprovalService.prototype, "validateCurrent", () => ({
    taskId: "task",
    revisionId: "approval",
    specSha256: "spec",
    planSha256: "plan",
  }));
  t.mock.method(f.adapter, "checked", f.checked);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.mock.method(ImplementationState.prototype, "inspect", async () => {
    entered.resolve();
    await release.promise;
    return {
      environment: { backend: "venv", missing: [], python: "python", probe: {}, dependencyCheck: "passed" },
    } as unknown as Awaited<ReturnType<ImplementationState["inspect"]>>;
  });
  const preparing = f.adapter.start(f.invocation, f.project);
  await entered.promise;
  await assert.rejects(f.adapter.start(f.invocation, f.project), /already starting/);
  f.sessions.taskSelected(f.project.id, "another");
  release.resolve();
  await assert.rejects(preparing, { code: "IMPLEMENTATION_CHANGED" });
  assert.equal(f.sessions.lookup("session"), undefined);
  assert.equal(f.getPrompt(), undefined);

  let replacement: ReturnType<WorkflowSessions["lookup"]>;
  t.mock.method(f.ctx.session, "prompt", async () => {
    const current = f.sessions.lookup("session");
    assert.ok(current);
    replacement = { ...current };
    f.sessions.bind("session", replacement);
    throw new Error("Launch failed after a newer binding was installed");
  });
  await assert.rejects(f.adapter.start(f.invocation, f.project), /newer binding/);
  assert.ok(replacement);
  assert.equal(f.sessions.lookup("session"), replacement);
  assert.equal(f.sessions.hasSkill("session"), false);

  const cancellation = new AbortController();
  t.mock.method(f.ctx.session, "switchModel", async () => {
    cancellation.abort();
  });
  await assert.rejects(f.adapter.start(f.invocation, f.project, cancellation.signal), /abort/i);
  assert.equal(f.sessions.lookup("session"), undefined);
  const failedStore = new OpenCodeImplementation(f.ctx, f.sessions, async () => {
    throw new Error("Store unavailable");
  });
  await assert.rejects(failedStore.start(f.invocation, f.project), /Store unavailable/);
  assert.equal(f.sessions.lookup("session"), undefined);
  assert.equal(f.closes, 3);
});

for (const [name, method, input] of [
  ["agentic_tdd", "record", { cycleId: "cycle", stage: "red", scope: "feature" }],
  ["agentic_fast", "runFast", {}],
  ["agentic_current_checks", "ensure", {}],
] as const) {
  test(`${name} cannot run for a different Approval after opening the operation store`, async (t) => {
    const f = fixture();
    const opened = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const adapter = new OpenCodeImplementation(f.ctx, f.sessions, async () => {
      opened.resolve();
      await release.promise;
      return f.store;
    });
    t.mock.method(adapter, "checked", f.checked);
    let revisionId = f.binding.approvalRevisionId as string;
    t.mock.method(ApprovalService.prototype, "validateCurrent", () => ({
      taskId: f.binding.taskId,
      revisionId,
      specSha256: "spec",
      planSha256: "plan",
    }));
    t.mock.method(ApprovalService.prototype, "tddCycle", () => ({ feature: ["pytest"] }));
    const reached: string[] = [];
    const dispatch = async () => {
      reached.push(revisionId);
      throw new Error("Unexpected service dispatch");
    };
    if (method === "record") t.mock.method(TDDService.prototype, method, dispatch);
    if (method === "runFast") t.mock.method(QualityService.prototype, method, dispatch);
    if (method === "ensure") t.mock.method(CurrentCheckService.prototype, method, dispatch);
    t.mock.method(ImplementationState.prototype, "evidence", async () => ({}));
    t.after(await adapter.register());
    const tool = f.tools.get(name);
    assert.ok(tool);
    const operation = tool.execute(input, {
      agent: "developer",
      sessionID: "session",
      signal: new AbortController().signal,
    });
    await opened.promise;
    revisionId = "replacement";
    release.resolve();
    const outcome = await operation.catch((error: unknown) => error);
    assert.deepEqual(reached, [], "No service may capture the replacement Approval");
    assert.equal((outcome as WorkflowError).code, "IMPLEMENTATION_CHANGED");
    assert.equal(f.closes, 1);
  });

  test(`${name} rechecks the grant when the Core service captures its context`, async (t) => {
    const f = fixture();
    t.mock.method(f.adapter, "checked", f.checked);
    let reads = 0;
    t.mock.method(ApprovalService.prototype, "validateCurrent", () => ({
      taskId: f.binding.taskId,
      revisionId: ++reads === 1 ? f.binding.approvalRevisionId : "replacement",
      specSha256: "spec",
      planSha256: "plan",
    }));
    t.mock.method(TaskService.prototype, "getActiveContext", () => ({ taskId: f.binding.taskId }));
    t.mock.method(ApprovalService.prototype, "tddCycle", () => ({ feature: ["pytest"] }));
    t.mock.method(ImplementationState.prototype, "evidence", async () =>
      assert.fail("Stale operation returned evidence"),
    );
    t.after(await f.adapter.register());
    const tool = f.tools.get(name);
    assert.ok(tool);
    await assert.rejects(
      tool.execute(input, {
        agent: "developer",
        sessionID: "session",
        signal: new AbortController().signal,
      }),
      { code: "IMPLEMENTATION_CHANGED" },
    );
    assert.equal(reads, 3, "Pre-dispatch, service context and post-dispatch each validate Approval");
    assert.equal(f.closes, 1);
  });
}
