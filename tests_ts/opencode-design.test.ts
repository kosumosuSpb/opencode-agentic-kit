import assert from "node:assert/strict";
import test from "node:test";
import type { Plugin } from "@opencode/plugin";
import { describeError } from "../src/core/errors.ts";
import type { ActiveTaskContext } from "../src/core/tasks.ts";
import { designNextHint, OpenCodeDesign } from "../src/infrastructure/opencode-design.ts";
import { requireWorkflowModel } from "../src/infrastructure/opencode-workflow-model.ts";
import { WorkflowSessions } from "../src/infrastructure/workflow-sessions.ts";

const project = { id: "project", root: "/work/project" };
const task: ActiveTaskContext = {
  projectId: project.id,
  projectRoot: project.root,
  taskId: "task-1",
  draftSpec: "/work/project/.agentic/tasks/task-1/drafts/spec.md",
  draftPlan: "/work/project/.agentic/tasks/task-1/drafts/plan.md",
  approvedSpec: "/work/project/specs/tasks/task-1/approved.md",
  approvedPlan: "/work/project/plans/tasks/task-1/approved.md",
};

function fixture(onSwitchModel: () => Promise<void> = async () => {}) {
  const model = { providerID: "fixture", id: "model", variant: "high" };
  const agent: { id: string; mode: string; model?: typeof model } = { id: "architect", mode: "primary", model };
  const session = { agent: "build", time: { busy: 0, idle: 1 } };
  const calls: unknown[] = [];
  const ctx = {
    agent: {
      get: async (input: unknown) => {
        calls.push(["getAgent", input]);
        return { data: agent };
      },
    },
    session: {
      get: async () => session,
      switchAgent: async (input: { agent: string }) => {
        calls.push(["switchAgent", input]);
        session.agent = input.agent;
      },
      switchModel: async (input: unknown) => {
        calls.push(["switchModel", input]);
        await onSwitchModel();
      },
      prompt: async (input: unknown) => calls.push(["prompt", input]),
    },
  } as unknown as Plugin.Context;
  const sessions = new WorkflowSessions();
  const design = new OpenCodeDesign(ctx, sessions);
  const invocation = {
    sessionID: "session",
    prompt: { text: "Add a feature" },
    delivery: "steer",
  } as Parameters<OpenCodeDesign["start"]>[0];
  const prepare = async () => {
    calls.push("prepare");
    return { target: task, approvalRevisionId: null };
  };
  return { model, agent, session, calls, design, invocation, prepare, sessions };
}

test("design checks explicit model before task creation and switches both agent and exact model", async () => {
  const f = fixture();
  delete f.agent.model;
  await assert.rejects(f.design.start(f.invocation, project, f.prepare), (error: unknown) =>
    /MODEL_NOT_CONFIGURED.*agents\.architect\.model/.test(describeError(error)),
  );
  assert.deepEqual(f.calls, [["getAgent", { agentID: "architect", location: { directory: project.root } }]]);
  f.agent.model = f.model;
  f.calls.length = 0;
  await f.design.start(f.invocation, project, f.prepare);
  assert.deepEqual(f.calls.slice(0, 4), [
    ["getAgent", { agentID: "architect", location: { directory: project.root } }],
    "prepare",
    ["switchAgent", { sessionID: "session", agent: "architect" }],
    ["switchModel", { sessionID: "session", model: f.model }],
  ]);
  const [, prompt] = f.calls[4] as [string, { id: string; text: string; delivery: string; resume: boolean }];
  assert.equal(prompt.delivery, "steer");
  assert.equal(prompt.resume, true);
  for (const key of ["files", "agents", "skills"]) assert.equal(Object.hasOwn(prompt, key), false);
  assert.equal(f.design.taskForSession("session"), task.taskId);
  const binding = f.sessions.lookup("session");
  assert.equal(binding?.purpose, "design");
  assert.match(prompt.id, /^msg_[a-f0-9]{32}$/);
  assert.deepEqual(binding.input, { requirements: "Add a feature", startMessageId: prompt.id });
  assert.equal(f.design.shouldShowHint("session", "hint"), true);
  assert.equal(f.design.shouldShowHint("session", "hint"), false);
  for (const value of [task.taskId, task.draftSpec, task.draftPlan, "Add a feature", "/approve"]) {
    assert.ok(prompt.text.includes(value), value);
  }
});

test("design forwards attachments and mentions in the Session SDK shape", async () => {
  const f = fixture();
  const uri = "file:///work/project/requirements.md";
  const promptWithAttachments: typeof f.invocation.prompt = {
    ...f.invocation.prompt,
    files: [
      { uri, source: { type: "uri", uri }, name: "requirements.md", description: undefined },
      { uri: "file:///work/project/notes.md", description: "", mention: undefined },
    ],
    agents: [
      { name: "reviewer", mention: undefined },
      { name: "architect", mention: { start: 0, end: 1, text: "@" } },
    ],
    skills: undefined,
  };
  await f.design.start({ ...f.invocation, prompt: promptWithAttachments }, project, f.prepare);
  const call = f.calls.at(-1);
  assert.ok(Array.isArray(call));
  const [method, prompt]: unknown[] = call;
  assert.equal(method, "prompt");
  assert.ok(prompt && typeof prompt === "object" && "files" in prompt && "agents" in prompt);
  assert.deepEqual(prompt.files, [
    { uri, source: { type: "uri", uri }, name: "requirements.md" },
    { uri: "file:///work/project/notes.md", description: "" },
  ]);
  assert.ok("skills" in prompt);
  assert.equal(prompt.skills, undefined);
  assert.deepEqual(prompt.agents, [
    { name: "reviewer" },
    { name: "architect", mention: { start: 0, end: 1, text: "@" } },
  ]);
});

test("design refuses a busy session and describes replacement without approving", async () => {
  const f = fixture();
  f.session.time.busy = 2;
  await assert.rejects(f.design.start(f.invocation, project, f.prepare), (error: unknown) =>
    describeError(error).startsWith("DESIGN_SESSION_BUSY:"),
  );
  assert.ok(!f.calls.includes("prepare"));
  f.session.time.idle = 3;
  await f.design.start(f.invocation, project, async () => ({ target: task, approvalRevisionId: "revision" }));
  assert.match(JSON.stringify(f.calls), /\/approve --replace/);
  assert.match(JSON.stringify(f.calls), /approved\.md/);
});

test("shared role validation reports configuration rather than a fallback", () => {
  for (const role of ["architect", "developer", "reviewer"] as const) {
    assert.throws(() => requireWorkflowModel(role, { mode: "primary" }), new RegExp(`agents\\.${role}\\.model`));
  }
});

test("design hint depends on draft preflight, validation and actual approval hashes", () => {
  const hashes = {
    projectId: project.id,
    taskId: task.taskId,
    approvalRevisionId: null,
    specSha256: "spec",
    planSha256: "plan",
    draftSpecSha256: "draft spec",
    draftPlanSha256: "draft plan",
  };
  const pass = () => ({
    binding: hashes,
    status: "finished" as const,
    result: { verdict: "pass" as const, summary: "Clear", findings: [] as [] },
  });
  assert.match(
    designNextHint(
      () => hashes,
      () => undefined,
    ) ?? "",
    /AWAIT DESIGN VALIDATION/,
  );
  assert.match(designNextHint(() => hashes, pass) ?? "", /\/approve\b/);
  assert.match(designNextHint(() => hashes, pass) ?? "", /Design Validation summary: Clear/);
  assert.match(
    designNextHint(() => {
      throw new Error("missing plan");
    }, pass) ?? "",
    /\/design/,
  );
  assert.match(designNextHint(() => hashes, pass, { ...hashes, planSha256: "old" }) ?? "", /\/approve --replace/);
  assert.equal(
    designNextHint(
      () => hashes,
      () => undefined,
      hashes,
    ),
    undefined,
  );
});

test("a pending Design cannot regain its grant after a task switch and return", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = fixture(async () => {
    entered.resolve();
    await release.promise;
  });
  const pending = f.design.resume("session", project, f.prepare);
  await entered.promise;
  f.sessions.taskSelected(project.id, "another-task");
  f.sessions.taskSelected(project.id, task.taskId);
  release.resolve();
  await assert.rejects(pending, { code: "DESIGN_TASK_CHANGED" });
  assert.equal(f.sessions.lookup("session"), undefined);
});

test("failed Design launch revokes its grant and permits a new attempt", async () => {
  const f = fixture();
  await assert.rejects(
    f.design.resume("session", project, f.prepare, async () => {
      throw new Error("launch failed");
    }),
    /launch failed/,
  );
  assert.equal(f.sessions.lookup("session"), undefined);
  await f.design.resume("session", project, f.prepare);
  assert.equal(f.design.taskForSession("session"), task.taskId);
});

test("task selection while Design prepares its target invalidates the pending grant", async () => {
  const f = fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const pending = f.design.resume("session", project, async () => {
    const selection = await f.prepare();
    entered.resolve();
    await release.promise;
    return selection;
  });
  await entered.promise;
  f.sessions.taskSelected(project.id, "another-task");
  f.sessions.taskSelected(project.id, task.taskId);
  release.resolve();
  await assert.rejects(pending, { code: "DESIGN_TASK_CHANGED" });
  assert.equal(f.sessions.lookup("session"), undefined);
});
