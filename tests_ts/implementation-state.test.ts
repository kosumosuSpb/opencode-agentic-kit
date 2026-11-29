import assert from "node:assert/strict";
import test from "node:test";
import type { TddEvidenceView, TddOperation, TddPlanContract } from "../src/core/tdd.ts";
import { implementationProgress } from "../src/infrastructure/implementation-state.ts";

const cycle = {
  id: "one",
  criteria: ["AC1"],
  feature: ["python", "-m", "unittest"],
  regression: ["python", "-m", "unittest", "discover"],
  expectedRed: { testId: "test", reason: "missing" },
};
const plan: Pick<TddPlanContract, "cycles" | "criteria"> = {
  cycles: [cycle, { ...cycle, id: "two" }],
  criteria: ["AC1"],
};
test("continuation chooses only legal missing stage/scope and preserves completed cycles", () => {
  const history: TddEvidenceView = { completed: [], audit: [] };
  assert.deepEqual(implementationProgress(plan, history)[0]?.next, ["red/feature", "red/regression"]);
  const add = (stage: string, scope: string) =>
    history.completed.push({ cycleId: "one", stage, scope } as TddOperation);
  add("red", "feature");
  assert.deepEqual(implementationProgress(plan, history)[0]?.next, ["red/regression"]);
  add("red", "regression");
  assert.deepEqual(implementationProgress(plan, history)[0]?.next, ["green/feature", "green/regression"]);
  for (const stage of ["green", "refactor"]) for (const scope of ["feature", "regression"]) add(stage, scope);
  const result = implementationProgress(plan, history);
  assert.deepEqual(result[0]?.next, []);
  assert.equal(result[0]?.complete, true);
  assert.equal(result[1]?.complete, false);
  assert.deepEqual(result[1]?.next, ["red/feature", "red/regression"]);
  assert.equal(history.completed.length, 6);
});

test("environment blockers are actionable and require an existing prepared project toolchain", async () => {
  const { requireImplementationEnvironment, boundedExecution } = await import(
    "../src/infrastructure/implementation-state.ts"
  );
  const inspection = {
    backend: "venv",
    missing: [],
    python: "/project/.venv/bin/python",
    probe: {},
    dependencyCheck: "passed",
  } as unknown as Parameters<typeof requireImplementationEnvironment>[0];
  requireImplementationEnvironment(inspection);
  for (const patch of [
    { backend: "system" },
    { missing: ["ruff"] },
    { python: null },
    { probe: null },
    { dependencyCheck: "not_run" },
  ]) {
    assert.throws(
      () => requireImplementationEnvironment({ ...inspection, ...patch } as typeof inspection),
      /\/env inspect.*\/env prepare.*\/implement/,
    );
  }
  const result = boundedExecution({
    exitCode: 1,
    termination: "exit",
    outputSha256: "hash",
    outputExcerpt: `${"x".repeat(5000)}\nAPI_KEY=fake-value\npassword=fixture-value`,
    testEvidenceFailure: "runner error",
  });
  assert.ok(result.outputExcerpt.length <= 4000);
  assert.ok(!result.outputExcerpt.includes("fake-value"));
  assert.ok(!result.outputExcerpt.includes("fixture-value"));
  assert.equal(result.testEvidenceFailure, "runner error");
});

test("workflow hint never treats a current rejected or pending Review as completion", async () => {
  const { implementationHint } = await import("../src/infrastructure/implementation-state.ts");
  const state = { tdd: "current", fast: "current", currentChecks: "current" };
  assert.match(implementationHint(state), /use \/review/);
  assert.match(implementationHint({ ...state, tdd: "incomplete" }), /missing approved TDD/);
  assert.match(implementationHint({ ...state, fast: "stale" }), /run FAST/);
  assert.match(implementationHint({ ...state, currentChecks: "stale" }), /refresh approved current checks/);
  assert.match(implementationHint({ ...state, review: { status: "rejected", level: "verify" } }), /resolve.*Review/);
  assert.match(implementationHint({ ...state, review: { status: "exception", level: "verify" } }), /retry \/review/);
  assert.match(implementationHint({ ...state, review: { status: "pending", level: "verify" } }), /Wait.*Reviewer/);
});

test("process excerpts redact inherited secret values even without a label", async () => {
  const { boundedExecution } = await import("../src/infrastructure/implementation-state.ts");
  const key = "WF06_FIXTURE_API_KEY";
  const previous = process.env[key];
  process.env[key] = "fixture-only-secret-value";
  try {
    const result = boundedExecution({
      exitCode: 1,
      termination: "exit",
      outputSha256: "hash",
      outputExcerpt: "plain output: fixture-only-secret-value",
    });
    assert.equal(result.outputExcerpt, "plain output: [REDACTED]");
    const stdout = `private head: fixture-only-secret-value${"x".repeat(3990)}`;
    const fullOutput = {
      exitCode: 1,
      termination: "exit",
      outputSha256: "hash",
      stdout,
      outputExcerpt: stdout.slice(-4000),
    };
    assert.equal(boundedExecution(fullOutput).outputExcerpt, `[REDACTED]${"x".repeat(3990)}`);
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

test("continuation keeps current-revision Review findings and identifies a current rejection", async () => {
  const { implementationReviews, implementationHint } = await import("../src/infrastructure/implementation-state.ts");
  const record = {
    id: "rejected",
    level: "verify" as const,
    approvalRevisionId: "revision",
    fingerprint: "current",
    status: "rejected" as const,
    startedAt: "2026-11-28T00:00:00Z",
    result: {
      verdict: "reject" as const,
      summary: "Resolve the boundary condition",
      findings: [{ severity: "major" as const, description: "AC1 boundary is missing", criterionId: "AC1" }],
      criteria: [],
    },
  };
  const context = implementationReviews(
    [
      undefined,
      { ...record, approvalRevisionId: "old" },
      { ...record, id: "stale", fingerprint: "old", startedAt: "2026-11-27T00:00:00Z" },
      record,
    ],
    "revision",
    "current",
  );
  assert.equal(context.candidates[0]?.status, "rejected");
  assert.deepEqual(
    context.reviews.map((item) => item.id),
    ["rejected", "stale"],
  );
  assert.deepEqual(
    context.candidates.map(({ id }) => id),
    ["rejected"],
  );
  assert.equal(context.reviews[0]?.findings?.[0]?.description, "AC1 boundary is missing");
  assert.match(
    implementationHint({ tdd: "current", fast: "current", currentChecks: "current", review: context.candidates[0] }),
    /resolve.*Review/,
  );
  assert.deepEqual(implementationReviews([], "revision", "current").candidates, []);
});

test("Review recommendations use the current revision and fingerprint at either level", async () => {
  const { implementationReviews, implementationHint } = await import("../src/infrastructure/implementation-state.ts");
  const implementation = { tdd: "current", currentChecks: "current", fast: "current" };
  for (const level of ["verify", "full"] as const) {
    const record = {
      id: level,
      approvalRevisionId: "current-revision",
      fingerprint: "current-tree",
      level,
      status: "passed" as const,
      startedAt: "2026-11-28T00:00:00Z",
      result: null,
    };
    for (const [revision, fingerprint] of [
      ["current-revision", "changed-tree"],
      ["replaced-revision", "current-tree"],
    ] as const) {
      const { candidates } = implementationReviews([record], revision, fingerprint);
      assert.deepEqual(candidates, []);
      assert.match(implementationHint({ ...implementation, review: candidates[0] }), /use \/review/);
    }
    assert.match(
      implementationHint({ ...implementation, review: record }),
      level === "verify" ? /use \/finalize/ : /use \/accept/,
    );
  }
});
