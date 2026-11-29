import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReviewContext, ReviewRecord } from "../src/core/review.ts";
import { type ReviewSessionRuntime, ReviewSessions } from "../src/infrastructure/review-session.ts";

const result = { verdict: "pass", summary: "Reviewed", findings: [], criteria: [] };

function fixture(mode = "success") {
  const sessions = new ReviewSessions();
  const calls: string[] = [];
  const context = { criteria: [] } as unknown as ReviewContext;
  const record = { id: "review", status: "pending" } as ReviewRecord;
  let session = "";
  const service = {
    async begin() {
      calls.push("begin");
      return { record, context };
    },
    assignSession(_id: string, id: string) {
      session = id;
      calls.push("assign");
      return record;
    },
    async complete(_id: string, id: string, output: unknown) {
      assert.equal(id, session);
      assert.deepEqual(output, result);
      calls.push("complete");
      return { ...record, status: "passed" as const };
    },
    abort() {
      calls.push("abort");
      return record;
    },
  };
  const runtime: ReviewSessionRuntime = {
    async create(id) {
      session = id;
      calls.push("create");
      if (mode === "create-error") throw Error("create");
    },
    async run(id) {
      calls.push("run");
      assert.equal(id, session);
      assert.throws(() => sessions.submit("developer", "m", "c", result), { code: "REVIEW_SESSION" });
      if (mode !== "missing") {
        sessions.submit(id, "m", "c", result);
        if (mode === "duplicate")
          assert.throws(() => sessions.submit(id, "m", "d", result), { code: "REVIEW_SUBMISSION" });
      }
      if (mode === "failed") throw Error("model failed");
      if (mode === "timeout") await new Promise<void>(() => {});
    },
    async verify() {
      calls.push("verify");
      if (mode === "bad-transcript") throw Error("transcript");
    },
    async interrupt() {
      calls.push("interrupt");
      if (mode === "timeout") throw Error("interrupt failed after submission was revoked");
    },
  };
  return { sessions, calls, service, runtime, id: () => session };
}

test("submission is staged until successful runtime completion", async () => {
  const f = fixture();
  const review = await f.sessions.run(f.service, "verify", f.runtime, 1000);
  assert.equal(review.status, "passed");
  assert.deepEqual(f.calls, ["begin", "create", "assign", "run", "verify", "complete"]);
  assert.throws(() => f.sessions.submit(f.id(), "m", "c", result), { code: "REVIEW_SESSION" });
});

for (const mode of ["create-error", "missing", "failed", "duplicate", "bad-transcript", "timeout"]) {
  test(`Review fails closed: ${mode}`, async () => {
    const f = fixture(mode);
    await assert.rejects(f.sessions.run(f.service, "verify", f.runtime, 30));
    assert.ok(f.calls.includes("abort"));
    assert.ok(f.calls.includes("interrupt"));
    assert.ok(!f.calls.includes("complete"));
    assert.throws(() => f.sessions.submit(f.id(), "m", "c", result), { code: "REVIEW_SESSION" });
  });
}

test("caller cancellation revokes the Reviewer and aborts the reservation", async () => {
  const f = fixture("timeout");
  const cancellation = new AbortController();
  const pending = f.sessions.run(f.service, "verify", f.runtime, 1000, cancellation.signal);
  setTimeout(() => cancellation.abort(), 10);
  await assert.rejects(pending, { code: "REVIEW_CANCELLED" });
  assert.ok(f.calls.includes("abort"));
  assert.ok(!f.calls.includes("complete"));
});
