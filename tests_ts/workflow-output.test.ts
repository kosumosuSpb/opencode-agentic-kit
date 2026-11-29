import assert from "node:assert/strict";
import { test } from "node:test";
import type { Plugin } from "@opencode/plugin";
import { WorkflowError } from "../src/core/errors.ts";
import type { ReviewResult } from "../src/core/review-result.ts";
import { omitWorkflowProgress, showResult } from "../src/infrastructure/opencode-feedback.ts";
import {
  boundedDiagnostic,
  formatWorkflowDate,
  renderCommandError,
  renderQuality,
  renderReview,
  renderTestCounts,
  sanitizeDiagnostic,
} from "../src/infrastructure/workflow-output.ts";

const binding = {
  taskId: "normalize-tags",
  level: "full",
  id: "internal-review-id",
  sessionId: "internal-session-id",
  qualityRunId: "internal-run-id",
  failure: null,
} as const;

function render(result: ReviewResult, model?: { providerID: string; id: string; variant?: string }): string {
  return renderReview(
    {
      ...binding,
      status: result.verdict === "pass" ? "passed" : "rejected",
      result,
    },
    undefined,
    model,
  );
}

test("Review PASS explains the criteria and next workflow action without exposing receipt IDs", () => {
  const result: ReviewResult = {
    verdict: "pass",
    summary: "Normalization meets the approved scope.",
    criteria: [{ id: "AC-1", status: "satisfied", evidence: ["Duplicate tags removed in the regression test."] }],
    findings: [],
  };
  const snapshot = structuredClone(result);
  const output = render(result, { providerID: "fixture", id: "reviewer", variant: "high" });
  assert.match(output, /FULL.*PASS/u);
  assert.match(output, /^Reviewer model: fixture\/reviewer · Effort: high$/mu);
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
  assert.match(output, /Mutation: PASS \(100.0%, 5 killed, 0 survived, 1 uncovered, 5 processed\)/u);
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
  assert.match(report, /Found 1 error/u);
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

test("Quality output hides successful availability probes and bounds and redacts failure excerpts", () => {
  const record = {
    kind: "tool",
    tool: "ruff",
    command: ["ruff", "--version"],
    termination: "exit",
    exitCode: 0,
    signal: null,
    outputSha256: "hash",
    outputExcerpt: "private successful probe output",
    durationMs: 50,
  } as const;
  const output = renderQuality({
    ...emptyQuality,
    level: "verify",
    status: "failed",
    commands: [
      { ...record, command: [...record.command] },
      { ...record, kind: "check", tool: "ruff-check", command: ["ruff", "check"] },
      {
        ...record,
        tool: "mypy",
        command: ["mypy", "--version"],
        termination: "spawn-error",
        exitCode: null,
        outputExcerpt: `prefix outside the limit ${"x".repeat(4100)}\nCould not start mypy. token=fixture-secret`,
      },
      {
        ...record,
        kind: "check",
        tool: "pytest",
        command: ["pytest"],
        exitCode: 1,
        outputExcerpt: "\u001b[31mAssertionError: invalid response\u001b[0m https://user:fixture-password@example.com",
      },
    ],
  });
  assert.match(output, /ruff-check — PASS/u);
  assert.match(output, /mypy \(availability\) — spawn-error/u);
  assert.match(output, /Could not start mypy\. token=\[REDACTED\]/u);
  assert.match(output, /AssertionError: invalid response https:\/\/\[REDACTED\]@example\.com/u);
  assert.doesNotMatch(
    output,
    /ruff \(availability\)|private successful probe output|prefix outside the limit|fixture-secret|fixture-password/u,
  );
  assert.ok(!output.includes("\u001b"));
});

test("Review EXCEPTION directs the user to retry and groups TDD evidence by cycle", () => {
  const run = {
    id: "internal-operation-id",
    taskId: binding.taskId,
    projectId: "project",
    approvalRevisionId: "internal-approval-id",
    cycleId: "deduplicate",
    scope: "feature",
    expectedFailure: null,
    command: ["pytest"],
    ownerId: "internal-owner-id",
    ownerPid: 123,
    status: "completed",
    fingerprintBefore: "hash",
    fingerprintAfter: "hash",
    startedAt: "2026-11-29T08:00:00.123Z",
    completedAt: "2026-11-29T08:00:01.234Z",
    stage: "red",
  } as const;
  const base = { ...run, command: [...run.command] };
  const output = renderReview(
    {
      ...binding,
      status: "exception",
      result: { verdict: "exception", summary: "Reviewer could not verify the result.", criteria: [], findings: [] },
    },
    {
      tdd: {
        completed: [
          base,
          { ...base, scope: "regression" },
          { ...base, stage: "green" },
          { ...base, stage: "refactor" },
        ],
        audit: [{ ...base, stage: "green", status: "aborted" }],
      },
      currentChecks: [],
      previousQuality: [],
    },
  );
  assert.match(output, /REVIEW FULL: EXCEPTION/u);
  assert.match(output, /Next: .*retry \/finalize/u);
  assert.match(output, /TDD — 1 cycle/u);
  assert.deepEqual(
    output.split("\n").filter((line) => line.includes("deduplicate")),
    ["- deduplicate — RED 2 · GREEN 1 · REFACTOR 1 · 1 other attempt"],
  );
  assert.doesNotMatch(output, /internal-|exit /u);
});

test("Workflow dates use UTC at second precision", () => {
  assert.equal(formatWorkflowDate("2026-11-29T08:00:01.234+03:00"), "2026-11-29 05:00:01 UTC");
  assert.equal(formatWorkflowDate("2026-11-29T08:00:01"), "unknown");
});

test("Test results summarize structured outcomes and run errors", () => {
  const identity = { id: "fixture", file: null };
  const binding = {
    projectId: "project",
    taskId: "task",
    approvalRevisionId: "revision",
    runId: "run",
    fingerprint: "fingerprint",
  };
  const process = { exitCode: 1, signal: null, termination: "exit", outputSha256: "hash" };
  const command = ["pytest"];
  assert.equal(
    renderTestCounts({
      binding,
      process,
      originalCommand: command,
      command,
      executedCommand: command,
      sha256: "hash",
      root: "/project",
      files: [],
      report: {
        version: 1,
        runId: binding.runId,
        framework: "pytest",
        completed: false,
        exitCode: 1,
        collected: [],
        tests: [
          { ...identity, status: "passed", events: [] },
          { ...identity, status: "failed", events: [] },
          { ...identity, status: "skipped", events: [] },
        ],
        errors: [{ phase: "collection", type: "ImportError", message: "Could not import fixture", assertion: false }],
      },
    }),
    "1 passed, 1 failed, 1 skipped, 1 run error, incomplete report",
  );
  assert.equal(renderTestCounts(), "");
});

test("diagnostics redact quoted JSON and plain-text secret fields", () => {
  const fields = String.raw`{"api_key":"fixture \"quoted\" key","credential":"fixture credential","authorization":"Bearer fixture auth","status":"ok"}`;
  const output = boundedDiagnostic(`${fields}\npassword='fixture plain password' other=visible`);
  assert.deepEqual(JSON.parse(output.split("\n")[0] ?? ""), {
    api_key: "[REDACTED]",
    credential: "[REDACTED]",
    authorization: "[REDACTED]",
    status: "ok",
  });
  assert.equal(boundedDiagnostic("Authorization: Bearer fixture-authorization"), "Authorization: [REDACTED]");
  assert.equal(boundedDiagnostic("access_token=fixture-token"), "access_token=[REDACTED]");
  assert.match(output, /password='\[REDACTED\]' other=visible/u);
});

test("diagnostics redact entire Authorization headers across schemes and preserve adjacent headers", () => {
  const headers = [
    "Authorization: Basic Zml4dHVyZTpwYXNz",
    "authorization: Bearer fixture-bearer",
    'Authorization: Digest username="fixture", nonce="fixture-nonce", response="fixture-digest"',
    "Proxy-Authorization: FixtureScheme realm=fixture credential=fixture-proxy",
  ];
  for (const header of headers) {
    const label = header.split(": ", 1)[0];
    const output = sanitizeDiagnostic(`${header}\r\nX-Request-Id: fixture-request`);
    assert.equal(output, `${label}: [REDACTED]\nX-Request-Id: fixture-request`);
    assert.equal(sanitizeDiagnostic(output), output);
  }
});

test("diagnostics redact unquoted multiword fields to the line boundary", () => {
  const diagnostic = "upstream password: fixture password with spaces\nretry=scheduled";
  const output = sanitizeDiagnostic(diagnostic);
  assert.equal(output, "upstream password: [REDACTED]\nretry=scheduled");
  assert.equal(sanitizeDiagnostic(output), output);
  assert.equal(sanitizeDiagnostic("token=fixture credential retry=uncertain"), "token=[REDACTED]");
});

test("diagnostic redaction preserves JSON and quoted field boundaries and is idempotent", () => {
  const diagnostic = String.raw`{"Authorization":"Digest username=\"fixture\", response=\"fixture-digest\"","password":"fixture password with spaces","requestId":"fixture-request"}`;
  const output = sanitizeDiagnostic(diagnostic);
  assert.deepEqual(JSON.parse(output), {
    Authorization: "[REDACTED]",
    password: "[REDACTED]",
    requestId: "fixture-request",
  });
  assert.equal(sanitizeDiagnostic(output), output);
  assert.equal(
    sanitizeDiagnostic('password="fixture password" retry=scheduled'),
    'password="[REDACTED]" retry=scheduled',
  );
  assert.equal(sanitizeDiagnostic(sanitizeDiagnostic("Bearer fixture-bearer")), "Bearer [REDACTED]");
});

test("diagnostics redact JSON string values separated from their keys by line breaks", () => {
  const diagnostic = '{\n  "authorization":\n    "Basic fixture-on-next-line",\n  "requestId": "fixture-request"\n}';
  const output = sanitizeDiagnostic(diagnostic);
  assert.ok(!output.includes("fixture-on-next-line"));
  assert.deepEqual(JSON.parse(output), { authorization: "[REDACTED]", requestId: "fixture-request" });
  assert.equal(sanitizeDiagnostic(output), output);
});

test("diagnostic markers stay idempotent when an environment secret matches a marker substring", (t) => {
  const name = "WF08_FIXTURE_MARKER_SECRET";
  const previous = process.env[name];
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
  process.env[name] = "REDACTED";
  const output = sanitizeDiagnostic("fixture says REDACTED");
  assert.equal(output, "fixture says [REDACTED]");
  assert.equal(sanitizeDiagnostic(output), output);
});

test("diagnostics redact overlapping environment values without leaking suffixes", (t) => {
  const fixtures = {
    WF08_FIXTURE_TOKEN: "fixture-overlap",
    WF08_FIXTURE_SECRET: "fixture-overlap-suffix",
    WF08_FIXTURE_CREDENTIAL: "suffix-tail",
  };
  for (const [name, value] of Object.entries(fixtures)) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = value;
  }
  assert.equal(boundedDiagnostic("fixture-overlap-suffix-tail / fixture-overlap"), "[REDACTED] / [REDACTED]");
});

test("diagnostics remove terminal escapes and controls while preserving multiline layout", () => {
  assert.equal(
    boundedDiagnostic("\u001b[31mfirst\u001b[0m\r\n\u0007\u0000\tsecond\u001b]0;hidden\u001b\\"),
    "first\n\tsecond",
  );
});

test("command errors retain the WorkflowError code when bounding long diagnostic text", () => {
  const report = renderCommandError("/gate", new WorkflowError("QUALITY_CHECK_FAILED", `${"x".repeat(4050)} tail`));
  assert.match(report, /QUALITY_CHECK_FAILED:/u);
  assert.match(report, / tail$/u);
  assert.ok(report.length < 4050);
});

test("synthetic history and model text receive safe diagnostics and progress stays out of model context", async () => {
  const messages: Parameters<Plugin.Context["session"]["synthetic"]>[0][] = [];
  const ctx: Parameters<typeof showResult>[0] = {
    session: {
      synthetic: async (message) => {
        messages.push(message);
        return {
          id: "fixture",
          sessionID: message.sessionID,
          time: { created: 0 },
          type: "synthetic",
          payload: { text: message.text, description: message.description ?? "", metadata: {} },
          delivery: "steer",
        };
      },
    },
  };
  const diagnostic =
    'Report\u0007: {"token":"fixture only"}\r\nAuthorization: Basic fixture-basic\npassword: fixture words';
  const safe = 'Report: {"token":"[REDACTED]"}\nAuthorization: [REDACTED]\npassword: [REDACTED]';
  await showResult(ctx, "fixture-session", diagnostic);
  await showResult(ctx, "fixture-session", diagnostic, true);
  for (const message of messages) {
    assert.equal(message.description, safe);
    assert.equal(message.resume, false);
  }
  assert.equal(messages[0]?.text, `[Agentic Kit task result]\n${safe}`);
  assert.equal(messages[1]?.text, "");
  const modelMessages = messages.map(({ metadata, text }) => ({
    role: "user" as const,
    content: [{ type: "text" as const, text }],
    ...(metadata === undefined ? {} : { metadata }),
  }));
  const request = { messages: modelMessages };
  omitWorkflowProgress(request);
  assert.deepEqual(request.messages, modelMessages.slice(0, 1));
});
