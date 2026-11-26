import { createHash } from "node:crypto";
import { isAbsolute, relative } from "node:path";
import { WorkflowError } from "./errors.ts";
import { parseUniqueJson } from "./json.ts";

interface TestProcess {
  command: string[];
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  termination: string;
  outputSha256: string;
  testEvidence?: TestEvidence;
}

export interface TestRunBinding {
  projectId: string;
  taskId: string;
  approvalRevisionId: string;
  runId: string;
  fingerprint: string;
  cycleId?: string;
  stage?: string;
}

export interface ExpectedRed {
  testId: string;
  reason: string;
}

type TestException = { type: string; message: string; assertion: boolean };
type TestPhase = "setup" | "call" | "teardown";
type TestEvent = {
  phase: TestPhase;
  outcome: "passed" | "failed" | "skipped";
  exception: TestException | null;
  subtestId: string | null;
};
type TestIdentity = { id: string; file: string | null };
type TestCase = TestIdentity & {
  status: "passed" | "failed" | "error" | "skipped" | "xfailed" | "xpassed";
  events: TestEvent[];
};
export interface TestReport {
  version: 1;
  runId: string;
  framework: "pytest" | "unittest";
  collected: TestIdentity[];
  tests: TestCase[];
  errors: (TestException & { phase: string })[];
  completed: boolean;
  exitCode: number | null;
}

export interface TestEvidence {
  report: TestReport;
  binding: TestRunBinding;
  root: string;
  files: string[];
  originalCommand: string[];
  command: string[];
  executedCommand: string[];
  process: Pick<TestProcess, "exitCode" | "signal" | "termination" | "outputSha256">;
  sha256: string;
}

export function invalidTestEvidence(message: string): never {
  throw new WorkflowError("INVALID_TEST_EVIDENCE", message);
}

function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return invalidTestEvidence("Expected object");
  if (Object.keys(value).sort().join() !== [...keys].sort().join())
    return invalidTestEvidence("Unexpected report fields");
  return value as Record<string, unknown>;
}

function text(value: unknown, empty = false): string {
  if (typeof value !== "string" || (!empty && !value.length) || value.includes("\0"))
    return invalidTestEvidence("Invalid report text");
  return value;
}

function boolean(value: unknown): boolean {
  if (typeof value !== "boolean") return invalidTestEvidence("Expected boolean");
  return value;
}

function choice<T extends string>(value: unknown, choices: readonly T[]): T {
  if (typeof value !== "string" || !choices.includes(value as T)) return invalidTestEvidence("Invalid report enum");
  return value as T;
}

function array<T>(value: unknown, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > 100_000) return invalidTestEvidence("Invalid report array");
  return value.map(parse);
}

function identity(value: Record<string, unknown>): TestIdentity {
  return { id: text(value.id), file: value.file === null ? null : text(value.file) };
}

function exception(value: unknown): TestException {
  const item = object(value, ["type", "message", "assertion"]);
  return { type: text(item.type), message: text(item.message, true), assertion: boolean(item.assertion) };
}

function event(value: unknown): TestEvent {
  const item = object(value, ["phase", "outcome", "exception", "subtestId"]);
  return {
    phase: choice(item.phase, ["setup", "call", "teardown"]),
    outcome: choice(item.outcome, ["passed", "failed", "skipped"]),
    exception: item.exception === null ? null : exception(item.exception),
    subtestId: item.subtestId === null ? null : text(item.subtestId),
  };
}

function testCase(value: unknown): TestCase {
  const item = object(value, ["id", "file", "status", "events"]);
  return {
    ...identity(item),
    status: choice(item.status, ["passed", "failed", "error", "skipped", "xfailed", "xpassed"]),
    events: array(item.events, event),
  };
}

export function parseTestReport(raw: string, runId: string): TestReport {
  if (Buffer.byteLength(raw) > 4 * 1024 * 1024) return invalidTestEvidence("Test report exceeds 4 MiB");
  let value: unknown;
  try {
    value = parseUniqueJson(raw);
  } catch {
    return invalidTestEvidence("Malformed test report JSON");
  }
  const item = object(value, [
    "version",
    "runId",
    "framework",
    "collected",
    "tests",
    "errors",
    "completed",
    "exitCode",
  ]);
  if (item.version !== 1 || item.runId !== runId) return invalidTestEvidence("Report version or attempt ID mismatch");
  if (item.exitCode !== null && (!Number.isSafeInteger(item.exitCode) || Number(item.exitCode) < 0))
    return invalidTestEvidence("Invalid report exit code");
  return {
    version: 1,
    runId,
    framework: choice(item.framework, ["pytest", "unittest"]),
    collected: array(item.collected, (entry) => identity(object(entry, ["id", "file"]))),
    tests: array(item.tests, testCase),
    errors: array(item.errors, (entry) => {
      const error = object(entry, ["phase", "type", "message", "assertion"]);
      return {
        phase: choice(error.phase, ["collection", "discovery", "runner", "setup", "teardown"]),
        type: text(error.type),
        message: text(error.message, true),
        assertion: boolean(error.assertion),
      };
    }),
    completed: boolean(item.completed),
    exitCode: item.exitCode as number | null,
  };
}

export function testEvidenceDigest(evidence: Omit<TestEvidence, "sha256">): string {
  return createHash("sha256")
    .update(
      JSON.stringify(evidence, (_key, value: unknown) => {
        if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
        return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
      }),
    )
    .digest("hex");
}

function assertCaseStatus(test: TestCase, failures: TestEvent[]): void {
  switch (test.status) {
    case "passed":
      assertPassedCase(test);
      break;
    case "skipped":
      assertSkippedCase(test, failures);
      break;
    case "xfailed":
      assertExpectedFailure(test);
      break;
    case "failed":
      assertFailedCase(failures);
      break;
    case "error":
      if (!failures.length) invalidTestEvidence("Failure has no failed event");
  }
}

function assertPassedCase(test: TestCase): void {
  if (!test.events.some(passedCall) || test.events.some((item) => item.outcome !== "passed"))
    invalidTestEvidence("Contradictory passing test");
}

function assertSkippedCase(test: TestCase, failures: TestEvent[]): void {
  if (failures.length || !test.events.some((item) => item.outcome === "skipped"))
    invalidTestEvidence("Contradictory skipped test");
}

function assertFailedCase(failures: TestEvent[]): void {
  if (!failures.length || failures.some((item) => !item.exception?.assertion))
    invalidTestEvidence("Failed case requires assertion failures");
}

function assertExpectedFailure(test: TestCase): void {
  if (!test.events.some((item) => item.outcome !== "passed" && item.exception !== null))
    invalidTestEvidence("Contradictory expected failure");
}

function assertCase(test: TestCase): void {
  const failures = test.events.filter((item) => item.outcome === "failed");
  if (test.events.length === 0) invalidTestEvidence("Test has no events");
  assertCaseStatus(test, failures);
  if (test.events.some((item) => item.exception !== null && item.outcome === "passed"))
    invalidTestEvidence("Passing exception");
  if (failures.some((item) => item.phase !== "call") && test.status !== "error")
    invalidTestEvidence("Fixture failure misclassified");
}

function passedCall(event: TestEvent): boolean {
  return event.phase === "call" && event.outcome === "passed";
}

function assertCases(report: TestReport): void {
  const collected = new Map(report.collected.map((item) => [item.id, item.file]));
  const executed = new Set(report.tests.map((item) => item.id));
  if (
    !collected.size ||
    collected.size !== report.collected.length ||
    executed.size !== report.tests.length ||
    collected.size !== executed.size
  )
    invalidTestEvidence("Empty, duplicate or incomplete test execution");
  for (const test of report.tests) {
    if (!collected.has(test.id) || collected.get(test.id) !== test.file) invalidTestEvidence("Test identity mismatch");
    assertCase(test);
  }
}

function assertProvenance(
  evidence: TestEvidence,
  result: Pick<TestProcess, "command" | "exitCode" | "signal" | "termination" | "outputSha256">,
  binding: TestRunBinding,
): void {
  object(evidence, [
    "report",
    "binding",
    "root",
    "files",
    "originalCommand",
    "command",
    "executedCommand",
    "process",
    "sha256",
  ]);
  object(evidence.binding, Object.keys(binding));
  object(evidence.process, ["exitCode", "signal", "termination", "outputSha256"]);
  const { sha256, ...content } = evidence;
  if (sha256 !== testEvidenceDigest(content)) invalidTestEvidence("Test evidence digest mismatch");
  if (Object.entries(binding).some(([key, value]) => evidence.binding[key as keyof TestRunBinding] !== value))
    invalidTestEvidence("Test evidence provenance mismatch");
  if (
    JSON.stringify(evidence.command) !== JSON.stringify(result.command) ||
    Object.entries(evidence.process).some(([key, value]) => result[key as keyof typeof result] !== value)
  )
    invalidTestEvidence("Process and evidence mismatch");
  for (const command of [evidence.originalCommand, evidence.command, evidence.executedCommand]) {
    if (!array(command, (part) => text(part)).length) invalidTestEvidence("Missing command provenance");
  }
  if (!isAbsolute(text(evidence.root))) invalidTestEvidence("Invalid root provenance");
  array(evidence.files, (file) => text(file));
}

function assertReportProcess(
  report: TestReport,
  result: Pick<TestProcess, "exitCode" | "signal" | "termination">,
): void {
  if (
    result.termination !== "exit" ||
    result.signal !== null ||
    !report.completed ||
    report.errors.length ||
    report.exitCode !== result.exitCode
  )
    invalidTestEvidence("Incomplete, erroneous or contradictory test process");
}

function assertInventory(report: TestReport, evidence: TestEvidence): void {
  const files = new Set(evidence.files);
  for (const test of report.collected) {
    const path = test.file === null ? "" : relative(evidence.root, test.file);
    if (!path || isAbsolute(path) || path.split(/[\\/]/u).includes("..") || !files.has(path))
      invalidTestEvidence("Collected test outside Git inventory");
  }
}

export function assertTestEvidence(
  evidence: TestEvidence | undefined,
  result: Pick<TestProcess, "command" | "exitCode" | "signal" | "termination" | "outputSha256">,
  binding: TestRunBinding,
): TestReport {
  if (!evidence) return invalidTestEvidence("Structured test evidence is required");
  assertProvenance(evidence, result, binding);
  const report = parseTestReport(JSON.stringify(evidence.report), evidence.report.runId);
  assertReportProcess(report, result);
  assertCases(report);
  assertInventory(report, evidence);
  return report;
}

function assertRed(report: TestReport, exitCode: number | null, expected: ExpectedRed | undefined): void {
  if (!expected?.reason.length) invalidTestEvidence("Approved RED expectation is required");
  const failed = report.tests.filter((test) => test.status === "failed");
  const selected = failed[0];
  if (failed.length !== 1 || selected?.id !== expected.testId || exitCode !== 1)
    invalidTestEvidence("RED requires exactly the approved failed test");
  assertAssertionEvent(selected.events, expected.reason);
}

function assertAssertionEvent(events: TestEvent[], reason: string): void {
  const failures = events.filter((item) => item.outcome === "failed");
  const failure = failures[0];
  if (
    failures.length !== 1 ||
    failure?.phase !== "call" ||
    !failure.exception?.assertion ||
    !failure.exception.message.includes(reason)
  )
    invalidTestEvidence("RED assertion type, phase or message mismatch");
}

function assertRequiredFiles(report: TestReport, evidence: TestEvidence, required: readonly string[]): void {
  const passedFiles = new Set(
    report.tests
      .filter((test) => test.status === "passed" && test.file !== null)
      .map((test) => relative(evidence.root, test.file ?? "")),
  );
  for (const file of required) {
    if (!passedFiles.has(file)) invalidTestEvidence(`Required test file did not pass: ${file}`);
  }
}

export function assertTestResult(
  result: TestProcess,
  binding: TestRunBinding,
  expected: ExpectedRed | undefined,
  stage: "red" | "green" | "refactor",
  requiredFiles: readonly string[] = [],
): void {
  const report = assertTestEvidence(result.testEvidence, result, binding);
  if (report.tests.some((test) => test.status === "error" || test.status === "xpassed"))
    invalidTestEvidence("Unexpected test errors or successes");
  if (stage === "red") {
    assertRed(report, result.exitCode, expected);
    return;
  }
  assertGreen(report, result.exitCode, expected);
  if (result.testEvidence) assertRequiredFiles(report, result.testEvidence, requiredFiles);
}

function assertGreen(report: TestReport, exitCode: number | null, expected: ExpectedRed | undefined): void {
  if (
    exitCode !== 0 ||
    report.tests.some((test) => test.status === "failed") ||
    !report.tests.some((test) => test.status === "passed")
  )
    invalidTestEvidence("Successful stage requires passing tests");
  if (expected && report.tests.find((test) => test.id === expected.testId)?.status !== "passed")
    invalidTestEvidence("Approved test must pass");
}
