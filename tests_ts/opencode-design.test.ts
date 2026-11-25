import assert from "node:assert/strict";
import test from "node:test";
import type { Plugin } from "@opencode/plugin";
import { describeError } from "../src/core/errors.ts";
import type { ActiveTaskContext } from "../src/core/tasks.ts";
import { designNextHint, OpenCodeDesign } from "../src/infrastructure/opencode-design.ts";
import { requireWorkflowModel } from "../src/infrastructure/opencode-workflow-model.ts";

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

function fixture() {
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
      switchModel: async (input: unknown) => calls.push(["switchModel", input]),
      prompt: async (input: unknown) => calls.push(["prompt", input]),
    },
  } as unknown as Plugin.Context;
  const design = new OpenCodeDesign(ctx);
  const invocation = {
    sessionID: "session",
    prompt: { text: "Add a feature" },
    delivery: "steer",
  } as Parameters<OpenCodeDesign["start"]>[0];
  const prepare = async () => {
    calls.push("prepare");
    return { target: task, hasApproval: false };
  };
  return { model, agent, session, calls, design, invocation, prepare };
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
  const [, prompt] = f.calls[4] as [string, { text: string; delivery: string; resume: boolean }];
  assert.equal(prompt.delivery, "steer");
  assert.equal(prompt.resume, true);
  for (const key of ["files", "agents", "skills"]) assert.equal(Object.hasOwn(prompt, key), false);
  assert.equal(f.design.taskForSession("session"), task.taskId);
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
  await f.design.start(f.invocation, project, async () => ({ target: task, hasApproval: true }));
  assert.match(JSON.stringify(f.calls), /\/approve --replace/);
  assert.match(JSON.stringify(f.calls), /approved\.md/);
});

test("shared role validation reports configuration rather than a fallback", () => {
  for (const role of ["architect", "developer", "reviewer"] as const) {
    assert.throws(() => requireWorkflowModel(role, { mode: "primary" }), new RegExp(`agents\\.${role}\\.model`));
  }
});

test("design hint depends on draft preflight and actual approval hashes", async () => {
  const hashes = { specSha256: "spec", planSha256: "plan" };
  assert.match((await designNextHint(async () => hashes)) ?? "", /\/approve\b/);
  assert.match(
    (await designNextHint(async () => {
      throw new Error("missing plan");
    })) ?? "",
    /\/design/,
  );
  assert.match(
    (await designNextHint(async () => hashes, { ...hashes, planSha256: "old" })) ?? "",
    /\/approve --replace/,
  );
  assert.equal(await designNextHint(async () => hashes, hashes), undefined);
});
