import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { AcceptanceService } from "../src/core/acceptance.ts";
import type { ApprovalRevision } from "../src/core/approval.ts";
import { WorkflowError } from "../src/core/errors.ts";
import type { QualityRun } from "../src/core/quality.ts";
import { type ReviewRecord, type ReviewRepository, ReviewService } from "../src/core/review.ts";
import type { TddEvidenceView, TddOperation } from "../src/core/tdd.ts";

import { completedPlan, planDocument } from "../tests/fixtures/foundation-runtime/tdd-plan-fixture.ts";

const code = (expected: string) => (error: unknown) => error instanceof WorkflowError && error.code === expected;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const spec = "# Spec\n- AC1: behavior\n- AC2: regression\n```md\nAC99: example\n```\n";
const plan = planDocument;
const result = {
  verdict: "pass",
  summary: "Reviewed",
  findings: [],
  criteria: ["AC1", "AC2"].map((id) => ({ id, status: "satisfied", evidence: ["source:1"] })),
};

class MemoryReviews implements ReviewRepository {
  records: ReviewRecord[] = [];
  beforeWrite?: () => void;
  reserve(record: ReviewRecord, assertCurrent: () => void): void {
    this.beforeWrite?.();
    assertCurrent();
    if (this.records.some((r) => r.status === "pending" && r.taskId === record.taskId && r.level === record.level)) {
      throw new Error("REVIEW_IN_PROGRESS");
    }
    this.records.push(structuredClone(record));
  }
  get(id: string): ReviewRecord | undefined {
    const record = this.records.find((r) => r.id === id);
    return record && structuredClone(record);
  }
  latest(taskId: string, level: "verify" | "full"): ReviewRecord | undefined {
    const record = this.records.findLast((r) => r.taskId === taskId && r.level === level);
    return record && structuredClone(record);
  }
  replace(expected: ReviewRecord, next: ReviewRecord, assertCurrent: () => void): void {
    this.beforeWrite?.();
    assertCurrent();
    const index = this.records.findIndex((r) => r.id === expected.id);
    assert.deepEqual(this.records[index], expected);
    this.records[index] = structuredClone(next);
  }
}

function fixture() {
  const repo = new MemoryReviews();
  let sequence = 0;
  const revision: ApprovalRevision = {
    id: "rev",
    taskId: "task",
    sequence: 1,
    specContent: spec,
    planContent: plan,
    specSha256: hash(spec),
    planSha256: hash(plan),
    approvedAt: "now",
    ownerId: "approval",
    ownerPid: 1,
    previousRevisionId: null,
    status: "current",
  };
  const state = {
    revision,
    fingerprint: "tree",
    token: "environment",
    taskId: "task",
    evidence: { completed: completedPlan(), audit: [] } as TddEvidenceView,
    receipt: {
      id: "gate",
      projectId: "project",
      taskId: "task",
      approvalRevisionId: "rev",
      specSha256: revision.specSha256,
      planSha256: revision.planSha256,
      level: "verify",
      status: "passed",
      fingerprint: "tree",
      commands: [],
      sources: [],
      tests: [],
      coverage: null,
      crapper: null,
      dryer: null,
      mutation: null,
      wheel: { applicable: null, status: "not_run", reason: "fixture" },
      ownerId: "quality",
      ownerPid: 1,
      startedAt: "now",
      completedAt: "now",
    } as QualityRun,
    onReady: () => {},
  };
  const options: ConstructorParameters<typeof ReviewService>[0] = {
    project: { id: "project", root: "/project" },
    repository: repo,
    activeContext: () => ({
      taskId: state.taskId,
      revisionId: state.revision.id,
      specSha256: state.revision.specSha256,
      planSha256: state.revision.planSha256,
    }),
    currentApproval: () => structuredClone(state.revision),
    readyQuality: async () => {
      const run = structuredClone(state.receipt);
      state.onReady();
      return run;
    },
    latestQuality: () => structuredClone(state.receipt),
    latestPreviousQuality: () => undefined,
    validatePreviousQuality: async () => {},
    tddEvidence: () => structuredClone(state.evidence),
    currentChecks: () =>
      state.evidence.completed
        .filter((o) => o.stage === "refactor" && o.result)
        .map((o) => {
          assert(o.result?.testEvidence);
          return { binding: o.result.testEvidence.binding, result: o.result };
        }),
    refreshChecks: async () => {},
    stateToken: () => state.token,
    fingerprint: async () => state.fingerprint,
    reviewId: () => `review-${++sequence}`,
    ownerId: "owner",
    ownerPid: 1,
    now: () => "now",
  };
  const service = new ReviewService(options);
  return { service, state, repo, options };
}

test("captures approved documents and criterion definitions, and only the assigned session can complete", async () => {
  const { service } = fixture();
  const { record, context } = await service.begin("verify");
  assert.deepEqual(context.criteria, ["AC1", "AC2"]);
  assert.equal(context.spec, spec);
  assert.equal(context.quality.id, "gate");
  await assert.rejects(service.complete(record.id, "reviewer", result), code("REVIEW_SESSION_MISMATCH"));
  service.assignSession(record.id, "reviewer");
  await assert.rejects(service.complete(record.id, "developer", result), code("REVIEW_SESSION_MISMATCH"));
  const completed = await service.complete(record.id, "reviewer", result);
  assert.equal(completed.status, "passed");
  assert.deepEqual(await service.ready("verify"), completed);
  await assert.rejects(service.complete(record.id, "reviewer", result), code("REVIEW_NOT_PENDING"));
});

test("rejects stale or failed Quality evidence before reservation", async () => {
  for (const change of [
    (s: ReturnType<typeof fixture>["state"]) => {
      s.receipt.status = "failed";
    },
    (s: ReturnType<typeof fixture>["state"]) => {
      s.receipt.id = "different";
    },
    (s: ReturnType<typeof fixture>["state"]) => {
      s.taskId = "other";
    },
    (s: ReturnType<typeof fixture>["state"]) => {
      s.fingerprint = "changed";
    },
  ]) {
    const { service, state, repo } = fixture();
    state.onReady = () => change(state);
    await assert.rejects(service.begin("verify"), code("STALE_REVIEW"));
    assert.equal(repo.records.length, 0);
  }
});

test("rechecks binding inside publication and refuses a later Quality run", async () => {
  const { service, state, repo } = fixture();
  const { record } = await service.begin("verify");
  service.assignSession(record.id, "reviewer");
  repo.beforeWrite = () => {
    state.receipt.id = "new-gate";
  };
  await assert.rejects(service.complete(record.id, "reviewer", result), code("STALE_REVIEW"));
  assert.equal(repo.get(record.id)?.status, "pending");
});

test("changed fingerprint, approval or Quality run prevents readiness", async () => {
  for (const change of [
    (s: ReturnType<typeof fixture>["state"]) => {
      s.fingerprint = "other";
    },
    (s: ReturnType<typeof fixture>["state"]) => {
      s.revision.id = "other";
    },
    (s: ReturnType<typeof fixture>["state"]) => {
      s.receipt.id = "other";
    },
  ]) {
    const { service, state } = fixture();
    const { record } = await service.begin("verify");
    service.assignSession(record.id, "reviewer");
    await service.complete(record.id, "reviewer", result);
    change(state);
    await assert.rejects(service.ready("verify"), code("STALE_REVIEW"));
  }
});

test("invalid results cannot publish PASS and aborted or rejected runs invalidate earlier PASS", async () => {
  const { service } = fixture();
  const first = await service.begin("verify");
  service.assignSession(first.record.id, "reviewer");
  await assert.rejects(
    service.complete(first.record.id, "reviewer", { ...result, criteria: [] }),
    code("INVALID_REVIEW_RESULT"),
  );
  await service.complete(first.record.id, "reviewer", result);
  const second = await service.begin("verify");
  service.abort(second.record.id, "cancelled");
  await assert.rejects(service.ready("verify"), code("REVIEW_NOT_PASSED"));
  const third = await service.begin("verify");
  service.assignSession(third.record.id, "reviewer2");
  const rejected = await service.complete(third.record.id, "reviewer2", {
    ...result,
    verdict: "reject",
    findings: [{ severity: "major", description: "bug" }],
  });
  assert.equal(rejected.status, "rejected");
  await assert.rejects(service.ready("verify"), code("REVIEW_NOT_PASSED"));
});

test("only the reservation owner can assign or abort and sessions cannot be reassigned", async () => {
  const { service, options } = fixture();
  const { record } = await service.begin("verify");
  const other = new ReviewService({ ...options, ownerId: "other" });
  assert.throws(() => other.assignSession(record.id, "other"), code("REVIEW_OWNER_MISMATCH"));
  assert.throws(() => other.abort(record.id, "other"), code("REVIEW_OWNER_MISMATCH"));
  service.assignSession(record.id, "reviewer");
  assert.throws(() => service.assignSession(record.id, "other"), code("INVALID_REVIEW_SESSION"));
  await assert.rejects(other.complete(record.id, "reviewer", result), code("REVIEW_OWNER_MISMATCH"));
});

test("same run ID with changed evidence and changed TDD invalidate an existing review", async () => {
  for (const change of [
    (s: ReturnType<typeof fixture>["state"]) => {
      s.receipt.sources.push("changed.py");
    },
    (s: ReturnType<typeof fixture>["state"]) => {
      s.evidence.audit.push({ ...pendingTdd(), status: "aborted", completedAt: "now", failure: "changed evidence" });
    },
  ]) {
    const { service, state } = fixture();
    const { record } = await service.begin("verify");
    service.assignSession(record.id, "reviewer");
    change(state);
    await assert.rejects(service.complete(record.id, "reviewer", result), code("STALE_REVIEW"));
  }
});

test("a newer Review during async readiness invalidates an older PASS", async () => {
  const { service, state, repo } = fixture();
  const { record } = await service.begin("verify");
  service.assignSession(record.id, "reviewer");
  const completed = await service.complete(record.id, "reviewer", result);
  state.onReady = () => {
    repo.records.push({ ...completed, id: "newer", status: "aborted", result: null });
  };
  await assert.rejects(service.ready("verify"), code("STALE_REVIEW"));
});

test("tampered approval snapshots and contradictory stored PASS fail closed", async () => {
  const { service, state, repo } = fixture();
  state.revision.specContent += "changed";
  await assert.rejects(service.begin("verify"), code("STALE_REVIEW"));
  state.revision.specContent = spec;
  const { record } = await service.begin("verify");
  service.assignSession(record.id, "reviewer");
  await service.complete(record.id, "reviewer", result);
  const stored = repo.records[0];
  assert.ok(stored?.result);
  stored.result.verdict = "reject";
  stored.result.findings.push({ severity: "major", description: "broken" });
  await assert.rejects(service.ready("verify"), code("INVALID_REVIEW_RESULT"));
});

test("FULL and VERIFY require separate evidence and do not share readiness", async () => {
  const { service, state } = fixture();
  const first = await service.begin("verify");
  service.assignSession(first.record.id, "reviewer");
  await service.complete(first.record.id, "reviewer", result);
  await assert.rejects(service.ready("full"), code("REVIEW_NOT_PASSED"));
  await assert.rejects(service.begin("full"), code("STALE_REVIEW"));
  state.receipt.level = "full";
  state.receipt.id = "full-gate";
  const full = await service.begin("full");
  service.assignSession(full.record.id, "full-reviewer");
  await service.complete(full.record.id, "full-reviewer", result);
  assert.equal((await service.ready("full")).qualityRunId, "full-gate");
});

function pendingTdd(): TddOperation {
  return {
    id: "tdd-pending",
    projectId: "project",
    taskId: "task",
    approvalRevisionId: "rev",
    cycleId: "value",
    stage: "red",
    scope: "feature",
    expectedFailure: "missing behavior",
    command: ["python", "-m", "pytest"],
    ownerId: "tdd-owner",
    ownerPid: 1,
    status: "pending",
    fingerprintBefore: "tree",
    fingerprintAfter: null,
    startedAt: "now",
    completedAt: null,
  };
}

test("pending TDD blocks Review reservation while historical aborted operations do not", async () => {
  const { service, state, repo } = fixture();
  const pending = pendingTdd();
  state.evidence.audit.push(pending);
  await assert.rejects(service.begin("verify"), code("REVIEW_TDD_PENDING"));
  assert.equal(repo.records.length, 0);
  pending.status = "aborted";
  pending.completedAt = "now";
  pending.failure = "earlier test execution aborted";
  const { record, context } = await service.begin("verify");
  assert.equal(context.tdd.audit[0]?.status, "aborted");
  assert.equal(context.currentChecks.length, 2);
  service.assignSession(record.id, "reviewer");
  assert.equal((await service.complete(record.id, "reviewer", result)).status, "passed");
});

test("pending TDD blocks session assignment and completion, including the publication guard", async () => {
  const { service, state, repo } = fixture();
  const { record } = await service.begin("verify");
  state.evidence.audit.push(pendingTdd());
  assert.throws(() => service.assignSession(record.id, "reviewer"), code("REVIEW_TDD_PENDING"));
  assert.equal(repo.get(record.id)?.sessionId, null);
  state.evidence.audit = [];
  service.assignSession(record.id, "reviewer");
  state.evidence.audit.push(pendingTdd());
  await assert.rejects(service.complete(record.id, "reviewer", result), code("REVIEW_TDD_PENDING"));
  state.evidence.audit = [];
  repo.beforeWrite = () => state.evidence.audit.push(pendingTdd());
  await assert.rejects(service.complete(record.id, "reviewer", result), code("REVIEW_TDD_PENDING"));
  assert.equal(repo.get(record.id)?.status, "pending");
  delete repo.beforeWrite;
  assert.equal(service.abort(record.id, "TDD started during Review").status, "aborted");
});

test("pending TDD invalidates readiness of an earlier successful Review", async () => {
  const { service, state } = fixture();
  const { record } = await service.begin("verify");
  service.assignSession(record.id, "reviewer");
  await service.complete(record.id, "reviewer", result);
  state.evidence.audit.push(pendingTdd());
  await assert.rejects(service.ready("verify"), code("REVIEW_TDD_PENDING"));
});

test("cancellation immediately before the durable write prevents publishing Review PASS", async () => {
  const { service, repo } = fixture();
  const { record } = await service.begin("verify");
  service.assignSession(record.id, "reviewer");
  const cancellation = new AbortController();
  repo.beforeWrite = () => cancellation.abort();
  await assert.rejects(
    service.complete(record.id, "reviewer", result, () => cancellation.signal.throwIfAborted()),
    {
      name: "AbortError",
    },
  );
  assert.equal(repo.get(record.id)?.status, "pending");
});

test("Review rejects legacy completed TDD without structured evidence", async () => {
  const { service, state } = fixture();
  const legacy = { ...pendingTdd(), status: "completed" as const, completedAt: "now", fingerprintAfter: "tree" };
  state.evidence.completed.push(legacy);
  await assert.rejects(service.begin("verify"), code("INVALID_TDD_EVIDENCE"));
});

test("empty or partial approved TDD blocks direct VERIFY and FULL before Quality readiness", async () => {
  for (const completed of [[], completedPlan().slice(0, 5)]) {
    const { service, state, repo } = fixture();
    state.evidence.completed = completed;
    let called = false;
    state.onReady = () => {
      called = true;
    };
    for (const level of ["verify", "full"] as const) await assert.rejects(service.begin(level), code("TDD_INCOMPLETE"));
    assert.equal(called, false);
    assert.equal(repo.records.length, 0);
  }
});

test("environment and current proof changes during Review prevent publication and readiness", async () => {
  for (const change of ["environment", "current-proof"] as const) {
    const { service, state, repo } = fixture();
    const { record } = await service.begin("verify");
    service.assignSession(record.id, "reviewer");
    repo.beforeWrite = () => {
      if (change === "environment") state.token = "new-environment";
      else state.evidence.completed = state.evidence.completed.slice(0, 4);
    };
    await assert.rejects(service.complete(record.id, "reviewer", result));
    assert.equal(repo.get(record.id)?.status, "pending");
  }
});

test("Acceptance rechecks incomplete history at preparation and after human confirmation", async () => {
  const { service, state } = fixture();
  state.receipt.level = "full";
  const { record } = await service.begin("full");
  service.assignSession(record.id, "reviewer");
  await service.complete(record.id, "reviewer", result);
  const acceptance = new AcceptanceService({
    activeTask: () => ({ id: "task", createdAt: "now", completedAt: null }),
    readyReview: () => service.ready("full"),
    assertReadyReview: (review) => service.assertReadyRecord(review),
    repository: {
      get: () => undefined,
      accept: (_receipt, guard) => {
        guard();
        assert.fail("Incomplete evidence must not be accepted");
      },
    },
  });
  const prepared = await acceptance.prepare();
  assert.equal(prepared.kind, "confirm");
  state.evidence.completed = state.evidence.completed.slice(0, 5);
  await assert.rejects(acceptance.prepare(), code("TDD_INCOMPLETE"));
  assert(prepared.kind === "confirm");
  await assert.rejects(acceptance.acceptPrepared(prepared, "human"), code("TDD_INCOMPLETE"));
});

test("replacement of valid current proof inside publication invalidates the captured binding", async () => {
  const { service, options, repo } = fixture();
  const read = options.currentChecks;
  let replacement = false;
  options.currentChecks = (fingerprint) =>
    read(fingerprint).map((proof) =>
      replacement ? { ...proof, result: { ...proof.result, outputExcerpt: "later successful execution" } } : proof,
    );
  const { record } = await service.begin("verify");
  service.assignSession(record.id, "reviewer");
  repo.beforeWrite = () => {
    replacement = true;
  };
  await assert.rejects(service.complete(record.id, "reviewer", result), code("STALE_REVIEW"));
  assert.equal(repo.get(record.id)?.status, "pending");
});

test("task changes while refreshing checks stop Review before Quality readiness", async () => {
  const { service, options, state, repo } = fixture();
  options.refreshChecks = async () => {
    state.taskId = "other";
  };
  state.onReady = () => assert.fail("Changed task must be rejected before reading Quality");
  await assert.rejects(service.begin("verify"), code("STALE_REVIEW"));
  assert.equal(repo.records.length, 0);
});

test("Review captures previous Gate evidence without substituting the current Gate", async () => {
  for (const level of ["verify", "full"] as const) {
    const { service, state, options } = fixture();
    state.receipt.level = level;
    options.latestPreviousQuality = (requested) => ({ ...state.receipt, level: requested, id: requested });
    const checked: string[] = [];
    options.validatePreviousQuality = async (run) => {
      checked.push(run.id);
    };
    const { context } = await service.begin(level);
    const expected = level === "verify" ? ["fast"] : ["fast", "verify"];
    assert.deepEqual(checked, expected);
    assert.deepEqual(
      context.previousQuality.map((run) => [run.level, run.status, "runId" in run ? run.runId : undefined]),
      expected.map((level) => [level, "current", level]),
    );
  }
});

test("Review distinguishes absent, historical, failed and stale earlier Gates", async () => {
  for (const example of [
    { run: undefined, status: "missing" },
    { run: { fingerprint: "earlier" }, status: "historical" },
    { run: { status: "failed" as const }, status: "failed" },
    { run: { approvalRevisionId: "old" }, status: "stale" },
    { run: { projectId: "other" }, status: "stale" },
    { run: { taskId: "other" }, status: "stale" },
  ]) {
    const { service, state, options } = fixture();
    state.receipt.level = "full";
    options.latestPreviousQuality = (level) => {
      if (level === "fast" || !example.run) return undefined;
      return { ...state.receipt, id: "prior-verify", level, ...example.run };
    };
    options.validatePreviousQuality = async () =>
      assert.fail("Only current passes can be validated against the live profile");
    const { context } = await service.begin("full");
    assert.deepEqual(
      context.previousQuality.map((run) => run.status),
      ["missing", example.status],
    );
  }
});

test("Review binds previous receipts across restart and catches a race inside publication", async () => {
  const { service, state, options, repo } = fixture();
  let fast = { ...state.receipt, id: "fast", level: "fast" as const };
  options.latestPreviousQuality = (level) => (level === "fast" ? structuredClone(fast) : undefined);
  options.validatePreviousQuality = async () => {};
  const { record } = await service.begin("verify");
  service.assignSession(record.id, "reviewer");
  const restarted = new ReviewService(options);
  repo.beforeWrite = () => {
    fast = { ...fast, id: "newer-fast" };
  };
  await assert.rejects(restarted.complete(record.id, "reviewer", result), code("STALE_REVIEW"));
  assert.equal(repo.get(record.id)?.status, "pending");
  delete repo.beforeWrite;
  fast = { ...fast, id: "fast" };
  await restarted.complete(record.id, "reviewer", result);
  assert.equal((await new ReviewService(options).ready("verify")).id, record.id);
});
