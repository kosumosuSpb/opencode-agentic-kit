import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Plugin } from "@opencode/plugin";
import { describeError } from "../src/core/errors.ts";
import type { ReviewContext, ReviewRecord } from "../src/core/review.ts";
import { OpenCodeReview } from "../src/infrastructure/opencode-review.ts";
import { REVIEW_FILES, REVIEW_READ, REVIEW_SUBMIT } from "../src/infrastructure/review-session.ts";

type SessionContext = Parameters<Parameters<Plugin.Context["session"]["hook"]>[1]>[0];

test("OpenCode adapter filters tool exposure and requires successful matching transcript", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ak-native-review-")));
  try {
    execFileSync("git", ["init", "-q", root]);
    await writeFile(join(root, "source.py"), "VALUE = 1\n");
    const hooks = new Map<string, (value: unknown) => Promise<void>>();
    const tools = new Map<string, { execute: (input: unknown, context: unknown) => Promise<unknown> }>();
    const registration = { dispose: async () => {} };
    const hook = async (name: string, callback: (value: unknown) => Promise<void>) => {
      hooks.set(name, callback);
      return registration;
    };
    const model: { id: string; providerID: string; variant?: string } = { id: "fixture", providerID: "fixture" };
    let sessionModel = { ...model, variant: "default" };
    let transcriptModel = { ...sessionModel };
    const agent = { id: "reviewer", mode: "primary", model };
    const output = { verdict: "pass", summary: "fixture", findings: [], criteria: [] };
    let session: Record<string, unknown> = {};
    let promptId = "";
    let failed = false;
    let providerError = false;
    let submitted = true;
    const call = { messageID: "message", id: "call", signal: new AbortController().signal };
    const ctx = {
      agent: { get: async () => ({ data: agent }) },
      permission: { hook },
      tool: {
        hook,
        transform: async (transform: (editor: unknown) => void) => {
          transform({
            add: (tool: { name: string; execute: (input: unknown, context: unknown) => Promise<unknown> }) =>
              tools.set(tool.name, tool),
          });
          return registration;
        },
      },
      session: {
        hook,
        get: async ({ sessionID }: { sessionID: string }) => (sessionID === session.id ? session : { id: sessionID }),
        create: async (input: Record<string, unknown>) => {
          session = { ...input, model: sessionModel, outcome: "succeeded", time: { idle: 2 } };
          return session;
        },
        prompt: async (input: { sessionID: string; id: string; text: string }) => {
          assert.doesNotMatch(input.text, /FULL_REVIEW_STDOUT|FULL_REVIEW_STDERR/u);
          assert.match(input.text, /bounded review excerpt/u);
          assert.match(input.text, /structured review evidence/u);
          assert.match(input.text, /"previousQuality":\[\{"level":"fast","status":"missing"\}\]/u);
          assert.match(input.text, /cannot establish that either historical event occurred/u);
          assert.match(
            input.text,
            /infer the user's language from the available task context and approved Spec and Plan/u,
          );
          promptId = input.id;
          await hooks.get("prompt")?.({ sessionID: input.sessionID, messageID: input.id });
          const context = {
            sessionID: input.sessionID,
            tools: { shell: {}, mcp_write: {}, [REVIEW_FILES]: {}, [REVIEW_READ]: {}, [REVIEW_SUBMIT]: {} },
          };
          await hooks.get("context")?.(context);
          assert.deepEqual(Object.keys(context.tools), [REVIEW_FILES, REVIEW_READ, REVIEW_SUBMIT]);
          const permission = { sessionID: input.sessionID, action: "shell", effect: "allow" };
          await hooks.get("evaluate")?.(permission);
          assert.equal(permission.effect, "deny");
          await assert.rejects(
            hooks.get("execute.before")?.({ sessionID: input.sessionID, tool: "shell" }) ?? Promise.resolve(),
          );
          const tool = tools.get(REVIEW_SUBMIT);
          assert.ok(tool);
          await assert.rejects(tool.execute(output, { ...call, sessionID: "developer" }));
          if (submitted) await tool.execute(output, { ...call, sessionID: input.sessionID });
          return { id: input.id };
        },
        wait: async () => {
          if (providerError) session.outcome = "failed";
          else if (failed) session.outcome = "interrupted";
        },
        context: async () =>
          providerError
            ? [
                {
                  type: "assistant",
                  error: {
                    type: "provider.free-limit",
                    status: 429,
                    message: "SECRET_PROVIDER_MESSAGE",
                    response: { body: "SECRET_RESPONSE_BODY" },
                  },
                },
                {
                  type: "idle",
                  outcome: "failed",
                  error: {
                    type: "provider.free-limit",
                    status: 429,
                    message: "SECRET_PROVIDER_MESSAGE",
                    response: { body: "SECRET_RESPONSE_BODY" },
                  },
                },
              ]
            : [
                { type: "user", id: promptId },
                {
                  type: "assistant",
                  id: call.messageID,
                  agent: agent.id,
                  model: transcriptModel,
                  time: { created: 1 },
                  content: [{ type: "tool", name: REVIEW_SUBMIT, id: call.id, state: { status: "completed" } }],
                },
                {
                  type: "assistant",
                  agent: agent.id,
                  model: transcriptModel,
                  time: { created: 2, completed: 3 },
                  finish: "stop",
                  content: [],
                },
              ],
        interrupt: async () => {},
      },
    } as unknown as Plugin.Context;
    const adapter = new OpenCodeReview(ctx);
    const dispose = await adapter.register();
    const developer = {
      sessionID: "developer",
      tools: { shell: {}, [REVIEW_SUBMIT]: {} },
    } as unknown as SessionContext;
    await hooks.get("context")?.(developer);
    assert.deepEqual((developer as unknown as { tools: unknown }).tools, { shell: {} });
    const context = {
      binding: { taskId: "task" },
      criteria: [],
      previousQuality: [{ level: "fast", status: "missing" }],
      tdd: { completed: [], audit: [] },
      currentChecks: [
        {
          binding: { runId: "refresh" },
          result: {
            stdout: "FULL_REVIEW_STDOUT",
            stderr: "FULL_REVIEW_STDERR",
            outputExcerpt: "bounded review excerpt",
            testEvidence: { sha256: "structured review evidence" },
          },
        },
      ],
    } as unknown as ReviewContext;
    const record = { id: "review", status: "pending" } as ReviewRecord;
    let completed = false;
    let aborted = false;
    const service = {
      begin: async () => ({ record, context }),
      assignSession: () => record,
      complete: async () => {
        completed = true;
        return { ...record, status: "passed" as const };
      },
      abort: () => {
        aborted = true;
        return record;
      },
    };
    const verifyRuntime = await adapter.runtime({ id: "project", root });
    assert.equal(verifyRuntime.verifiedModel, undefined);
    await adapter.sessions.run(service, "verify", verifyRuntime, 1000);
    assert.deepEqual(verifyRuntime.verifiedModel, transcriptModel);
    assert.ok(completed);
    await assert.rejects(adapter.assertCommandAllowed(String(session.id)));
    providerError = true;
    for (const hasSubmission of [false, true]) {
      submitted = hasSubmission;
      completed = false;
      aborted = false;
      await assert.rejects(
        adapter.sessions.run(service, "verify", await adapter.runtime({ id: "project", root }), 1000),
        (error: unknown) => {
          assert.match(describeError(error), /REVIEW_PROVIDER_ERROR.*provider.free-limit.*HTTP 429/u);
          assert.doesNotMatch(JSON.stringify(error), /SECRET/u);
          return true;
        },
      );
      assert.ok(aborted);
      assert.ok(!completed);
    }
    providerError = false;
    submitted = true;
    failed = true;
    completed = false;
    await assert.rejects(adapter.sessions.run(service, "verify", await adapter.runtime({ id: "project", root }), 1000));
    assert.ok(aborted);
    assert.ok(!completed);
    failed = false;
    // A default variant is not a wildcard: other models/providers/variants must fail.
    const defaultModel = { ...model, variant: "default" };
    for (const changed of [
      { ...defaultModel, id: "other" },
      { ...defaultModel, providerID: "other" },
      { ...defaultModel, variant: "high" },
    ]) {
      for (const atSession of [true, false]) {
        sessionModel = atSession ? changed : defaultModel;
        transcriptModel = atSession ? defaultModel : changed;
        completed = false;
        aborted = false;
        await assert.rejects(
          adapter.sessions.run(service, "verify", await adapter.runtime({ id: "project", root }), 1000),
          /REVIEW_RUNTIME|Reviewer/,
        );
        assert.ok(aborted);
        assert.ok(!completed);
      }
    }
    // A configured explicit variant remains mandatory.
    model.variant = "high";
    sessionModel = { ...model, variant: "high" };
    transcriptModel = { ...sessionModel };
    completed = false;
    const fullRuntime = await adapter.runtime({ id: "project", root });
    await adapter.sessions.run(service, "full", fullRuntime, 1000);
    assert.deepEqual(fullRuntime.verifiedModel, transcriptModel);
    assert.ok(completed);
    transcriptModel = defaultModel;
    completed = false;
    aborted = false;
    const mismatchRuntime = await adapter.runtime({ id: "project", root });
    await assert.rejects(adapter.sessions.run(service, "verify", mismatchRuntime, 1000), /REVIEW_RUNTIME|Reviewer/);
    assert.ok(aborted);
    assert.ok(!completed);
    assert.equal(mismatchRuntime.verifiedModel, undefined);
    await dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("plugin disposal cancels operations and waits for their resource cleanup", async () => {
  let subscriptions = 0;
  const registration = { dispose: async () => {} };
  const adapter = new OpenCodeReview({
    permission: { hook: async () => registration },
    session: { hook: async () => registration },
    tool: { hook: async () => registration, transform: async () => registration },
    event: {
      async *subscribe({ signal }: { signal: AbortSignal }) {
        subscriptions++;
        try {
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        } finally {
          subscriptions--;
        }
      },
    },
  } as unknown as Plugin.Context);
  const dispose = await adapter.register();
  const first = adapter.watchCancellation("first");
  const second = adapter.watchCancellation("second");
  let disposed = false;
  const closing = dispose().then(() => {
    disposed = true;
  });
  assert.equal(first.signal.aborted, true);
  assert.equal(second.signal.aborted, true);
  await Promise.resolve();
  assert.equal(disposed, false);
  first.close();
  second.close();
  await closing;
  assert.equal(subscriptions, 0);
  const late = adapter.watchCancellation("late");
  assert.equal(late.signal.aborted, true);
  late.close();
});

test("cancellation revokes a pending confirmation even if permission arrives later", async () => {
  const permission = Promise.withResolvers<void>();
  const controller = new AbortController();
  const adapter = new OpenCodeReview({ permission: { assert: () => permission.promise } } as unknown as Plugin.Context);
  const confirming = adapter.confirmPermission(
    { sessionID: "session", action: "agentic.accept", resources: [] },
    controller.signal,
  );
  controller.abort();
  permission.resolve();
  await assert.rejects(confirming);
});

test("pre-cancelled permission is not requested and allowed confirmation completes", async () => {
  let requests = 0;
  const adapter = new OpenCodeReview({
    permission: {
      assert: async () => {
        requests++;
      },
    },
  } as unknown as Plugin.Context);
  const input = { sessionID: "session", action: "agentic.accept", resources: [] };
  await assert.rejects(adapter.confirmPermission(input, AbortSignal.abort()));
  assert.equal(requests, 0);
  await adapter.confirmPermission(input, new AbortController().signal);
  assert.equal(requests, 1);
});
