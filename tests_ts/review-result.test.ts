import assert from "node:assert/strict";
import test from "node:test";

import { WorkflowError } from "../src/core/errors.ts";
import { validateReviewResult } from "../src/core/review-result.ts";

const minor = { severity: "minor", description: "Clarify a comment", path: "src/app.py", line: 12 };
const major = { severity: "major", description: "Incorrect result", criterionId: "AC1" };
const processFinding = { severity: "process", description: "Required evidence is missing" };
const satisfied = { id: "AC1", status: "satisfied", evidence: ["src/app.py:12", "VERIFY pytest"] };

function result(overrides: Record<string, unknown> = {}) {
  return { verdict: "pass", summary: "Reviewed code and evidence", findings: [], criteria: [satisfied], ...overrides };
}

function rejects(value: unknown, ids: readonly string[] = ["AC1"]) {
  assert.throws(
    () => validateReviewResult(value, ids),
    (error: unknown) => error instanceof WorkflowError && error.code === "INVALID_REVIEW_RESULT",
  );
}

test("accepts a complete PASS with nonblocking findings", () => {
  const input = result({ findings: [minor] });
  const output = validateReviewResult(input, ["AC1"]);
  assert.deepEqual(output, input);
  assert.notEqual(output, input);
  assert.notEqual(output.findings[0], minor);
});

test("accepts a completed REJECT with violated or unproven criteria", () => {
  for (const status of ["violated", "unproven"]) {
    const input = result({ verdict: "reject", findings: [major], criteria: [{ ...satisfied, status }] });
    assert.deepEqual(validateReviewResult(input, ["AC1"]), input);
  }
});

test("accepts an incomplete EXCEPTION without inventing criterion assessments", () => {
  const input = result({ verdict: "exception", findings: [processFinding], criteria: [] });
  assert.deepEqual(validateReviewResult(input, ["AC1"]), input);
});

test("does not require invented AC IDs for approved documents without defined criteria", () => {
  const input = result({ criteria: [] });
  assert.deepEqual(validateReviewResult(input, []), input);
});

test("rejects unknown or malformed verdicts and invalid result envelopes", () => {
  for (const value of [
    null,
    [],
    "PASS",
    {},
    result({ verdict: "passed" }),
    result({ summary: " " }),
    result({ findings: null }),
    result({ criteria: {} }),
    result({ status: "passed" }),
  ]) {
    rejects(value);
  }
});

test("PASS cannot contain blocking findings or unresolved criteria", () => {
  for (const finding of [major, processFinding]) rejects(result({ findings: [finding] }));
  for (const status of ["violated", "unproven"]) rejects(result({ criteria: [{ ...satisfied, status }] }));
});

test("REJECT and EXCEPTION require concrete findings", () => {
  for (const verdict of ["reject", "exception"]) rejects(result({ verdict }));
});

test("completed reviews must assess every approved criterion exactly once", () => {
  rejects(result({ criteria: [] }));
  rejects(result({ criteria: [satisfied, satisfied] }));
  rejects(result({ criteria: [{ ...satisfied, id: "AC2" }] }));
  rejects(result({ verdict: "reject", findings: [major], criteria: [] }));
  rejects(result(), ["AC1", "AC2"]);
});

test("rejects malformed findings and invalid criterion references", () => {
  for (const finding of [
    null,
    { ...minor, severity: "critical" },
    { ...minor, description: " " },
    { ...minor, line: 0 },
    { ...minor, line: 1.5 },
    { ...minor, path: " " },
    { severity: "minor", description: "Issue", line: 2 },
    { ...major, criterionId: "AC2" },
  ]) {
    rejects(result({ findings: [finding] }));
  }
});

test("rejects malformed or empty evidence for satisfied criteria", () => {
  for (const evidence of [null, [], [" "], [42], "test"]) {
    rejects(result({ criteria: [{ ...satisfied, evidence }] }));
  }
  rejects(result({ criteria: [{ ...satisfied, status: "maybe" }] }));
});

test("rejects oversized output and unexpected fields", () => {
  rejects(result({ summary: "x".repeat(32_769) }));
  rejects(result({ findings: Array.from({ length: 257 }, () => minor) }));
  rejects(result({ findings: [{ ...minor, authority: "human" }] }));
  rejects(result({ criteria: [{ ...satisfied, currentPass: true }] }));
});
