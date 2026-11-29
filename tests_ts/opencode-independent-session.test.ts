import assert from "node:assert/strict";
import test from "node:test";
import type { Plugin } from "@opencode/plugin";
import { WorkflowError } from "../src/core/errors.ts";
import { waitForIndependentSession } from "../src/infrastructure/opencode-independent-session.ts";

function fixture(outcome: string | undefined, messages: unknown[] = [], time = { busy: 1, idle: 2 }) {
  const calls: string[] = [];
  const ctx = {
    session: {
      wait: async () => {
        calls.push("wait");
      },
      get: async () => {
        calls.push("get");
        return { outcome, time };
      },
      context: async () => {
        calls.push("context");
        return messages;
      },
    },
  } as unknown as Plugin.Context;
  return { calls, run: () => waitForIndependentSession(ctx, "session", "TEST", "Independent role") };
}

test("SDK idle success is checked before submission without inspecting historical errors", async () => {
  const f = fixture("succeeded", [{ type: "assistant", error: { type: "provider.api" } }]);
  await f.run();
  assert.deepEqual(f.calls, ["wait", "get"]);
});

test("SDK interruption has a cancellation error", async () => {
  const f = fixture("interrupted");
  await assert.rejects(f.run(), { code: "TEST_CANCELLED" });
  assert.deepEqual(f.calls, ["wait", "get"]);
});

for (const outcome of ["failed", undefined, "succeeded"]) {
  test(`missing terminal error fails closed: ${outcome}`, async () => {
    await assert.rejects(fixture(outcome, [], { busy: 3, idle: 2 }).run(), { code: "TEST_RUNTIME" });
  });
}

for (const terminal of ["assistant", "idle"]) {
  for (const status of [undefined, 401, 429, 503]) {
    test(`terminal ${terminal} provider error preserves safe status ${status}`, async () => {
      const f = fixture("failed", [
        {
          type: terminal,
          error: {
            type: "provider.api",
            status,
            message: "SECRET_MESSAGE",
            response: { body: "SECRET_RESPONSE" },
          },
        },
      ]);
      await assert.rejects(f.run(), (error: unknown) => {
        assert.ok(error instanceof WorkflowError);
        assert.equal(error.code, "TEST_PROVIDER_ERROR");
        assert.deepEqual(error.details, { type: "provider.api", ...(status === undefined ? {} : { status }) });
        if (status !== undefined) assert.match(error.message, new RegExp(`HTTP ${status}`, "u"));
        assert.doesNotMatch(JSON.stringify(error), /SECRET/u);
        return true;
      });
    });
  }
}

test("terminal idle error takes precedence over an earlier assistant error", async () => {
  const f = fixture("failed", [
    { type: "assistant", error: { type: "provider.api", status: 503 } },
    { type: "idle", error: { type: "provider.free-limit", status: 429 } },
  ]);
  await assert.rejects(f.run(), (error: unknown) => {
    assert.ok(error instanceof WorkflowError);
    assert.match(error.message, /provider.free-limit.*HTTP 429.*free-model usage/u);
    return true;
  });
});

for (const status of [0, 99, 600, 429.5, Number.NaN]) {
  test(`unsafe error fields are omitted: ${status}`, async () => {
    await assert.rejects(
      fixture("failed", [
        {
          type: "idle",
          error: {
            type: "provider.api\nSECRET",
            status,
            message: "SECRET_MESSAGE",
          },
        },
      ]).run(),
      (error: unknown) => {
        assert.ok(error instanceof WorkflowError);
        assert.equal(error.code, "TEST_RUNTIME");
        assert.deepEqual(error.details, { type: "unknown" });
        assert.doesNotMatch(JSON.stringify(error), /SECRET|HTTP/u);
        return true;
      },
    );
  });
}

test("SDK transport rejection is preserved", async () => {
  const expected = new WorkflowError("TRANSPORT", "Local transport unavailable");
  const ctx = {
    session: {
      wait: async () => {
        throw expected;
      },
    },
  } as unknown as Plugin.Context;
  await assert.rejects(waitForIndependentSession(ctx, "session", "TEST", "Independent role"), (e) => e === expected);
});
