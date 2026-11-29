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
      quality: { commands: [], mutation: null, wheel: { status: "not_run", reason: "Fixture" } },
      previousQuality: [{ level: "fast", status: "missing" }],
      tdd: { completed: [], audit: [] },
      currentChecks: [
        {
          binding: { runId: "refresh" },
          result: {
            stdout: "FULL_REVIEW_STDOUT",
            stderr: `FULL_REVIEW_STDERR${"x".repeat(4000)} bounded review excerpt`,
            outputExcerpt: "bounded review excerpt",
            testEvidence: { sha256: "structured review evidence", report: { collected: [], tests: [], errors: [] } },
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

test("Reviewer SDK prompt projects process diagnostics without changing the proofs", async (t) => {
  const canary = 'fixture-credential-"quoted"-FRA01';
  const key = "AGENTIC_FRA01_TOKEN";
  const previous = process.env[key];
  process.env[key] = canary;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const binding = { projectId: "project", taskId: "task", approvalRevisionId: "revision", fingerprint: "tree" };
  const proofBinding = { ...binding, runId: "proof" };
  const command = ["python", "-m", "pytest"];
  const identity = { id: "tests/test_app.py::test_value", file: "/fixture/tests/test_app.py" };
  const parameterized = { ...identity, id: `tests/test_app.py::test_config[${canary}]` };
  const ordinary = { ...identity, id: "tests/test_app.py::test_config[token=fixture-label]" };
  const diagnostic = (label: string) => `${label} ${canary}`;
  const exception = { type: diagnostic("fixture.Error"), message: diagnostic("Missing behavior"), assertion: true };
  const processResult = { exitCode: 1, signal: null, termination: "exit" as const, outputSha256: "output-hash" };
  const evidence = {
    binding: proofBinding,
    root: "/fixture",
    files: [identity.file],
    originalCommand: command,
    command,
    executedCommand: command,
    process: processResult,
    sha256: "report-hash",
    report: {
      version: 1 as const,
      runId: proofBinding.runId,
      framework: "pytest" as const,
      collected: [identity, parameterized, ordinary],
      tests: [
        {
          ...identity,
          status: "failed" as const,
          events: [
            {
              phase: "call" as const,
              outcome: "failed" as const,
              exception,
              subtestId: `${identity.id} (value=${canary})`,
            },
          ],
        },
        ...[parameterized, ordinary].map((item) => ({
          ...item,
          status: "passed" as const,
          events: [{ phase: "call" as const, outcome: "passed" as const, exception: null, subtestId: null }],
        })),
      ],
      errors: [{ phase: "runner", ...exception }],
      completed: true,
      exitCode: 1,
    },
  };
  const stdout = `PRIVATE_STDOUT\n${diagnostic("output")}${"x".repeat(3970)}`;
  const stderr = "PRIVATE_STDERR";
  const outputExcerpt = (stdout + stderr).slice(-4000);
  const execution = {
    ...processResult,
    command,
    stdout,
    stderr,
    outputExcerpt,
    durationMs: 5,
    testEvidence: evidence,
    testEvidenceFailure: diagnostic("test evidence failure"),
  };
  const operation = {
    ...binding,
    id: "operation",
    cycleId: "cycle",
    stage: "red" as const,
    scope: "feature" as const,
    command,
    expectedFailure: "Missing behavior",
    expectedTestId: identity.id,
    status: "completed" as const,
    fingerprintBefore: "before",
    fingerprintAfter: "after",
    ownerId: "owner",
    ownerPid: 1,
    startedAt: "start",
    completedAt: "end",
    result: execution,
  };
  const context: ReviewContext = {
    binding: {
      ...binding,
      level: "full",
      specSha256: "spec-hash",
      planSha256: "plan-hash",
      qualityRunId: "quality",
      qualitySha256: "quality-hash",
      tddSha256: "tdd-hash",
    },
    spec: "Approved spec",
    plan: "Approved plan",
    criteria: ["AC1"],
    tdd: {
      completed: [operation],
      audit: [
        { ...operation, id: "aborted", status: "aborted", failure: diagnostic("aborted") },
        { ...operation, id: "pending", status: "pending", completedAt: null },
      ],
    },
    currentChecks: [
      {
        binding: proofBinding,
        result: {
          ...processResult,
          command,
          outputExcerpt: diagnostic("current check"),
          durationMs: 5,
          testEvidence: evidence,
        },
      },
    ],
    previousQuality: [
      { level: "fast", status: "missing" },
      {
        level: "verify",
        status: "historical",
        runId: "earlier",
        runStatus: "passed",
        fingerprint: "earlier-tree",
        approvalRevisionId: "revision",
        completedAt: "end",
      },
    ],
    quality: {
      ...binding,
      id: "quality",
      level: "full",
      specSha256: "spec-hash",
      planSha256: "plan-hash",
      ownerId: "owner",
      ownerPid: 1,
      startedAt: "start",
      completedAt: "end",
      status: "passed",
      sources: ["app.py"],
      tests: [identity.file],
      coverage: null,
      crapper: null,
      dryer: null,
      wheel: { applicable: true, status: "failed", reason: diagnostic("wheel failure") },
      mutation: {
        status: "failed",
        runId: "mutation",
        coverageRunId: "coverage",
        coverageSha256: "coverage-hash",
        command,
        exitCode: 1,
        termination: "exit",
        outputSha256: "mutation-hash",
        policy: "all_executed_killed",
        processed: null,
        killed: null,
        survived: null,
        uncovered: null,
        score: null,
        reason: diagnostic("mutation failure"),
      },
      failure: diagnostic("quality failure"),
      commands: [
        {
          ...processResult,
          kind: "check",
          tool: "pytest",
          command,
          outputExcerpt: diagnostic("journal"),
          durationMs: 5,
          testEvidence: evidence,
        },
      ],
    },
  };
  const before = structuredClone(context);
  // Stop at the SDK handoff, after capturing exactly what the runtime publishes.
  const captured = new Error("prompt captured");
  let prompt = "";
  const adapter = new OpenCodeReview({
    agent: { get: async () => ({ data: { id: "reviewer", model: { providerID: "fixture", id: "fixture" } } }) },
    session: {
      prompt: async ({ text }: { text: string }) => {
        prompt = text;
        throw captured;
      },
    },
  } as unknown as Plugin.Context);
  const runtime = await adapter.runtime({ id: "project", root: "/fixture" });
  await assert.rejects(runtime.run("review", context), (error) => error === captured);
  assert.deepEqual(context, before);
  assert.ok(!prompt.includes(JSON.stringify(canary).slice(1, -1)), "known credential reached the complete SDK prompt");
  const payload = JSON.parse(prompt.split("\n\n").at(-1) ?? "") as ReviewContext;
  assert.deepEqual(payload.binding, context.binding);
  assert.deepEqual(payload.previousQuality, context.previousQuality);
  assert.deepEqual(payload.criteria, context.criteria);
  const completed = payload.tdd.completed[0];
  assert.ok(completed?.result);
  assert.equal(completed.expectedFailure, operation.expectedFailure);
  assert.equal(completed.expectedTestId, identity.id);
  assert.equal(completed.fingerprintAfter, operation.fingerprintAfter);
  assert.deepEqual(completed.result.command, command);
  assert.equal(completed.result.stdout, "");
  assert.equal(completed.result.stderr, "");
  assert.ok(!prompt.includes("PRIVATE_STDOUT"));
  assert.ok(completed.result.outputExcerpt.endsWith("PRIVATE_STDERR"));
  assert.ok(completed.result.outputExcerpt.includes("[REDACTED]"));
  assert.ok(!completed.result.outputExcerpt.includes(canary.slice(-12)), "credential was cut before redaction");
  assert.equal(completed.result.outputSha256, "output-hash");
  assert.equal(completed.result.testEvidenceFailure, "test evidence failure [REDACTED]");
  assert.equal(payload.tdd.audit[0]?.failure, "aborted [REDACTED]");
  assert.equal(payload.tdd.audit[0]?.result?.outputExcerpt, completed.result.outputExcerpt);
  assert.equal(payload.tdd.audit[1]?.status, "pending");
  const current = payload.currentChecks[0];
  assert.ok(current);
  assert.deepEqual(current.binding, proofBinding);
  assert.ok(!Object.hasOwn(current.result, "stdout") && !Object.hasOwn(current.result, "stderr"));
  assert.equal(current.result.outputExcerpt, "current check [REDACTED]");
  assert.equal(payload.quality.commands[0]?.outputExcerpt, "journal [REDACTED]");
  assert.equal(payload.quality.failure, "quality failure [REDACTED]");
  assert.equal(
    payload.quality.mutation?.status === "failed" && payload.quality.mutation.reason,
    "mutation failure [REDACTED]",
  );
  assert.equal(payload.quality.wheel.reason, "wheel failure [REDACTED]");
  for (const result of [completed.result, payload.tdd.audit[0]?.result, current.result, payload.quality.commands[0]]) {
    const proof = result?.testEvidence;
    assert.ok(proof);
    assert.equal(proof.sha256, evidence.sha256);
    assert.deepEqual(proof.process, processResult);
    assert.deepEqual(proof.report.collected, [
      identity,
      { ...parameterized, id: "tests/test_app.py::test_config[[REDACTED]]" },
      ordinary,
    ]);
    assert.deepEqual(
      proof.report.tests.map(({ id, file }) => ({ id, file })),
      proof.report.collected,
    );
    const event = proof.report.tests[0]?.events[0];
    assert.equal(event?.exception?.message, "Missing behavior [REDACTED]");
    assert.equal(event?.subtestId, `${identity.id} (value=[REDACTED])`);
    assert.equal(proof.report.errors[0]?.message, "Missing behavior [REDACTED]");
    assert.equal(proof.report.errors[0]?.type, "fixture.Error [REDACTED]");
  }
});
