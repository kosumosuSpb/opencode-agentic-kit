import assert from "node:assert/strict";
import test from "node:test";
import { assertTddPlanEvidence, assertTddTransition, type TddOperation } from "../src/core/tdd.ts";
import { completedPlan, contract, cycle } from "../tests/fixtures/foundation-runtime/tdd-plan-fixture.ts";

test("all approved cycles and each stage/scope are required", () => {
  for (const completed of [[], completedPlan().slice(0, 4), completedPlan().slice(0, 5)]) {
    assert.throws(() => assertTddPlanEvidence({ completed, audit: [] }, contract), { code: "TDD_INCOMPLETE" });
  }
  const multiple = { ...contract, cycles: [cycle, { ...cycle, id: "other" }] };
  assert.throws(
    () => assertTddPlanEvidence({ completed: completedPlan(), audit: [] }, multiple),
    /other\/red\/feature/u,
  );
  assertTddPlanEvidence({ completed: completedPlan(), audit: [] }, contract);
});

test("both scopes must complete before advancing, with either scope first", () => {
  const operations = completedPlan();
  for (const stage of ["red", "green"] as const) {
    const prior = operations.filter((o) => o.stage === stage);
    const next = { stage: stage === "red" ? ("green" as const) : ("refactor" as const), scope: "feature" as const };
    for (const operation of prior) assert.throws(() => assertTddTransition([operation], next), { code: "TDD_ORDER" });
    assertTddTransition(prior.toReversed(), next);
  }
  const firstGreen = operations[2];
  const redRegression = operations[1];
  assert(firstGreen && redRegression);
  const reordered = operations.toSpliced(1, 2, firstGreen, redRegression);
  assert.throws(() => assertTddPlanEvidence({ completed: reordered, audit: [] }, contract), { code: "TDD_ORDER" });
});

test("foreign, unapproved, duplicate, failed, aborted and invalid evidence never proves completeness", () => {
  for (const change of [
    (o: TddOperation) => {
      o.projectId = "foreign";
    },
    (o: TddOperation) => {
      o.cycleId = "unknown";
    },
    (o: TddOperation) => {
      o.failure = "failed";
    },
    (o: TddOperation) => {
      assert(o.result?.testEvidence);
      o.result.testEvidence.sha256 = "corrupt";
    },
  ]) {
    const completed = completedPlan();
    const first = completed[0];
    assert(first);
    change(first);
    assert.throws(() => assertTddPlanEvidence({ completed, audit: [] }, contract));
  }
  const completed = completedPlan();
  const first = completed[0];
  const last = completed.pop();
  assert(first && last);
  assert.throws(() => assertTddPlanEvidence({ completed: [...completed, first], audit: [] }, contract));
  const aborted = { ...last, status: "aborted" as const, failure: "cancelled" };
  assert.throws(() => assertTddPlanEvidence({ completed, audit: [aborted] }, contract), { code: "TDD_INCOMPLETE" });
  assert.throws(
    () =>
      assertTddPlanEvidence(
        { completed: completedPlan(), audit: [{ ...aborted, id: "pending", status: "pending", completedAt: null }] },
        contract,
      ),
    { code: "REVIEW_TDD_PENDING" },
  );
  assert.throws(
    () => assertTddPlanEvidence({ completed: completedPlan(), audit: [] }, { ...contract, criteria: ["AC1", "AC2"] }),
    /AC2/u,
  );
});

test("stored operation shape and provenance reject malformed enums, commands and fingerprints", () => {
  for (const changed of [
    { stage: "blue" },
    { scope: "other" },
    { status: "failed" },
    { command: [] },
    { command: null },
    { fingerprintBefore: "" },
  ]) {
    const completed = completedPlan();
    const operation = completed[0];
    assert(operation);
    Object.assign(operation, changed);
    assert.throws(() => assertTddPlanEvidence({ completed, audit: [] }, contract), { code: "INVALID_TDD_EVIDENCE" });
  }
});
