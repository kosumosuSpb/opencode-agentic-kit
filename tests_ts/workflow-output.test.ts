import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkflowError } from "../src/core/errors.ts";
import type { ReviewResult } from "../src/core/review-result.ts";
import { renderCommandError, renderQuality, renderReview } from "../src/infrastructure/workflow-output.ts";

const binding = {
  taskId: "normalize-tags",
  level: "full",
  id: "internal-review-id",
  sessionId: "internal-session-id",
  qualityRunId: "internal-run-id",
  failure: null,
} as const;

function render(result: ReviewResult): string {
  return renderReview({
    ...binding,
    status: result.verdict === "pass" ? "passed" : "rejected",
    result,
  });
}

test("Review PASS explains the criteria and next workflow action without exposing receipt IDs", () => {
  const result: ReviewResult = {
    verdict: "pass",
    summary: "Normalization meets the approved scope.",
    criteria: [{ id: "AC-1", status: "satisfied", evidence: ["Duplicate tags removed in the regression test."] }],
    findings: [],
  };
  const snapshot = structuredClone(result);
  const output = render(result);
  assert.match(output, /FULL.*PASS/u);
  assert.match(output, /AC-1.*SATISFIED/u);
  assert.match(output, /Duplicate tags removed/u);
  assert.match(output, /\/accept/u);
  assert.doesNotMatch(output, /internal-|\{"|^\s*"verdict"/mu);
  assert.deepEqual(result, snapshot);
});

test("Review REJECT retains severity, criterion, location and the entire finding", () => {
  const output = render({
    verdict: "reject",
    summary: "A normalization case is still broken.",
    criteria: [{ id: "AC-2", status: "violated", evidence: ["Empty input raises an error."] }],
    findings: [
      {
        severity: "major",
        criterionId: "AC-2",
        path: "tags.py",
        line: 42,
        description: "Handle empty input before deduplication.",
      },
    ],
  });
  assert.match(output, /FULL.*REJECT/u);
  assert.match(output, /MAJOR.*AC-2.*tags\.py:42/u);
  assert.match(output, /Handle empty input before deduplication\./u);
  assert.match(output, /\/finalize/u);
  assert.doesNotMatch(output, /\/accept/u);
});

const emptyQuality = {
  status: "passed",
  taskId: "normalize-tags",
  commands: [],
  coverage: null,
  crapper: null,
  dryer: null,
  mutation: null,
  wheel: { status: "not_applicable", applicable: false, reason: "Project has no package metadata" },
} as const;

test("Quality output skips missing metrics and names the packaging decision", () => {
  const run = {
    ...emptyQuality,
    level: "fast" as const,
    commands: [],
    wheel: { status: "not_run", applicable: null, reason: "FAST does not run wheel verification" } as const,
  };
  const output = renderQuality(run);
  assert.match(output, /QUALITY GATE FAST: PASS/u);
  assert.match(output, /Packaging: NOT RUN/u);
  assert.doesNotMatch(output, /Coverage|CRAP|Duplication|Mutation/u);
  assert.match(renderQuality({ ...emptyQuality, level: "verify", commands: [] }), /Packaging: NOT APPLICABLE/u);
});

test("FULL shows verified metrics and preserves their receipt fields", () => {
  const run = {
    ...emptyQuality,
    level: "full" as const,
    commands: [],
    coverage: {
      status: "verified",
      runId: "full-id",
      fingerprint: "fp",
      artifact: "coverage",
      sha256: "hash",
      sourceRecords: 2,
      lineRecords: 10,
      sources: ["tags.py"],
    } as const,
    crapper: { status: "passed", threshold: 10, outputSha256: "hash" } as const,
    dryer: { status: "passed", threshold: 0.8, outputSha256: "hash" } as const,
    mutation: {
      status: "verified",
      processed: 5,
      killed: 5,
      survived: 0,
      uncovered: 1,
      score: 1,
      runId: "full-id",
      coverageRunId: "full-id",
      coverageSha256: "hash",
      command: ["mutator"],
      outputSha256: "hash",
      termination: "exit",
      exitCode: 0,
      policy: "all_executed_killed",
    } as const,
  };
  const input = {
    ...run,
    coverage: { ...run.coverage, sources: [...run.coverage.sources] },
    mutation: { ...run.mutation, command: [...run.mutation.command] },
  };
  const snapshot = structuredClone(input);
  const output = renderQuality(input);
  assert.match(output, /FULL: PASS/u);
  assert.match(output, /Coverage evidence: verified \(2 source records, 10 line records\)/u);
  assert.match(output, /CRAP: PASS \(limit 10\)/u);
  assert.match(output, /Duplication: PASS \(scores below 0.8\)/u);
  assert.match(output, /Mutation: PASS \(100.0%, 5 killed, 0 survived, 1 uncovered\)/u);
  assert.doesNotMatch(output, /full-id|sha256|hash/u);
  assert.deepEqual(input, snapshot);
});

test("failed checks report actual termination and never fabricate missing metrics", () => {
  const error = new WorkflowError("QUALITY_CHECK_FAILED", "ruff-check failed", { termination: "exit", exitCode: 1 });
  const rendered = renderCommandError("/gate", error);
  assert.deepEqual(rendered.split("\n"), [
    "/gate: FAILED",
    "QUALITY_CHECK_FAILED: ruff-check failed",
    "Termination: exit",
    "Exit code: 1",
  ]);
  const report = renderQuality({
    ...emptyQuality,
    level: "full",
    status: "failed",
    commands: [
      {
        kind: "check",
        tool: "ruff-check",
        command: ["ruff", "check"],
        termination: "exit",
        exitCode: 1,
        signal: null,
        outputSha256: "hash",
        outputExcerpt: "Found 1 error",
        durationMs: 50,
      },
    ],
    failure: error.message,
  });
  assert.match(report, /QUALITY GATE FULL: FAILED/u);
  assert.match(report, /ruff-check — exit 1/u);
  assert.match(report, /Reason: ruff-check failed/u);
  assert.doesNotMatch(report, /Coverage|CRAP|Duplication|Mutation/u);
});

test("an explicit permission decline stays distinct from a workflow failure", () => {
  const declined = { _tag: "Permission.DeclinedError" };
  assert.equal(
    renderCommandError("/approve", new Error("", { cause: declined })),
    "/approve: DECLINED\nOpenCode permission was declined.",
  );
});
