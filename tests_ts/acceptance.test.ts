import assert from "node:assert/strict";
import test from "node:test";
import { type AcceptanceReceipt, AcceptanceService } from "../src/core/acceptance.ts";
import type { ReviewRecord } from "../src/core/review.ts";
import type { TaskRecord } from "../src/core/tasks.ts";

function fixture() {
  const state = {
    task: { id: "task", createdAt: "created", completedAt: null } as TaskRecord,
    review: { id: "review", taskId: "task", level: "full", status: "passed", qualityRunId: "full" } as ReviewRecord,
    receipt: undefined as AcceptanceReceipt | undefined,
    beforeWrite: () => {},
    ready: true,
  };
  const service = new AcceptanceService({
    activeTask: () => structuredClone(state.task),
    readyReview: async () => {
      if (!state.ready) throw new Error("not ready");
      return structuredClone(state.review);
    },
    assertReadyReview: (review) => {
      if (!state.ready) throw new Error("not ready");
      assert.deepEqual(review, state.review);
    },
    repository: {
      get: () => structuredClone(state.receipt),
      accept: (receipt, guard) => {
        state.beforeWrite();
        guard();
        assert.equal(state.task.completedAt, null);
        state.receipt = structuredClone(receipt);
        state.task.completedAt = receipt.acceptedAt;
      },
    },
    now: () => "accepted",
  });
  return { state, service };
}

test("acceptance binds confirmation to the exact FULL Review and is idempotent after completion", async () => {
  const { state, service } = fixture();
  const prepared = await service.prepare();
  assert.equal(prepared.kind, "confirm");
  if (prepared.kind !== "confirm") throw new Error("expected confirmation");
  assert.equal(state.task.completedAt, null);
  const receipt = await service.acceptPrepared(prepared, "human-session");
  assert.equal(receipt.reviewId, "review");
  assert.equal(receipt.sessionId, "human-session");
  assert.equal(state.task.completedAt, "accepted");
  state.ready = false;
  assert.deepEqual(await service.prepare(), { kind: "accepted", receipt });
  assert.deepEqual(await service.acceptPrepared(prepared, "other-session"), receipt);
});

test("cannot accept with missing FULL readiness or an explicitly different Review", async () => {
  const { state, service } = fixture();
  await assert.rejects(service.prepare("other"), /Review/);
  state.ready = false;
  await assert.rejects(service.prepare(), /not ready/);
  assert.equal(state.receipt, undefined);
});

test("confirmation cannot be reused after task, review, or evidence changes", async () => {
  for (const mutation of ["task", "review", "evidence", "write-race", "cancel"] as const) {
    const { state, service } = fixture();
    const prepared = await service.prepare();
    if (prepared.kind !== "confirm") throw new Error("expected confirmation");
    const cancellation = new AbortController();
    if (mutation === "task") state.task.id = "other";
    if (mutation === "review") state.review.id = "other";
    if (mutation === "evidence") state.ready = false;
    if (mutation === "write-race")
      state.beforeWrite = () => {
        state.review.qualityRunId = "other";
      };
    if (mutation === "cancel") state.beforeWrite = () => cancellation.abort();
    await assert.rejects(service.acceptPrepared(prepared, "human-session", cancellation.signal));
    assert.equal(state.receipt, undefined);
    assert.equal(state.task.completedAt, null);
  }
});

test("a completed task without a matching acceptance receipt fails closed", async () => {
  const { state, service } = fixture();
  state.task.completedAt = "unknown";
  await assert.rejects(service.prepare(), /receipt/i);
});
