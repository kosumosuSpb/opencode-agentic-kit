import { describeError, WorkflowError } from "../core/errors.ts";
import type { QualityRun } from "../core/quality.ts";
import type { ReviewContext, ReviewRecord } from "../core/review.ts";
import type { ReviewFinding } from "../core/review-result.ts";

function findingLine(finding: ReviewFinding): string {
  const location = [finding.path, finding.line].filter((part) => part !== undefined).join(":");
  const labels = [finding.severity.toUpperCase(), finding.criterionId, location].filter(Boolean);
  return `- ${labels.join(" · ")} — ${finding.description}`;
}

export function renderReview(
  record: Pick<ReviewRecord, "level" | "taskId" | "status" | "result" | "failure">,
  evidence?: Pick<ReviewContext, "tdd" | "previousQuality" | "currentChecks">,
): string {
  const { result } = record;
  const tdd = evidence?.tdd;
  const retry = record.level === "full" ? "/finalize" : "/review";
  const next =
    record.status === "passed"
      ? record.level === "full"
        ? "Use /accept to complete the task."
        : "Use /finalize for full verification."
      : record.status === "rejected"
        ? `Address the findings with /implement, then retry ${retry}.`
        : `Check the failure details, then retry ${retry}.`;
  return [
    `REVIEW ${record.level.toUpperCase()}: ${(result?.verdict ?? record.status).toUpperCase()}`,
    `Task: ${record.taskId}`,
    ...(result
      ? [
          result.summary,
          "",
          "Acceptance Criteria",
          ...result.criteria.flatMap(({ id, status, evidence }) => [
            `- ${id} — ${status.toUpperCase()}`,
            ...evidence.map((item) => `  - ${item}`),
          ]),
          "",
          "Findings",
          ...(result.findings.length ? result.findings.map(findingLine) : ["- None reported."]),
        ]
      : []),
    ...(record.failure ? [`Reason: ${record.failure}`] : []),
    ...(tdd
      ? [
          "",
          `TDD — ${tdd.completed.length} completed runs, ${tdd.audit.length} other attempts`,
          ...tdd.completed.map(
            ({ cycleId, stage, scope, result }) =>
              `- ${cycleId} · ${stage.toUpperCase()} ${scope.toUpperCase()}${result ? ` (exit ${result.exitCode})` : ""}`,
          ),
        ]
      : []),
    ...(evidence
      ? [
          `Current approved checks: ${evidence.currentChecks.length} verified`,
          ...evidence.previousQuality.map(
            ({ level, status }) => `Previous ${level.toUpperCase()}: ${status.toUpperCase()}`,
          ),
        ]
      : []),
    "",
    `Next: ${next}`,
  ].join("\n");
}

function renderQualityCommand({
  kind,
  tool,
  termination,
  exitCode,
  testEvidence,
}: QualityRun["commands"][number]): string {
  const outcome =
    termination === "exit"
      ? `exit ${exitCode ?? "unknown"}`
      : `${termination}${exitCode === null ? "" : ` (exit ${exitCode})`}`;
  const tests = testEvidence?.report.tests;
  const counts = tests ? Map.groupBy(tests, (test) => test.status) : new Map();
  const detail = [...counts].map(([status, cases]) => `${cases.length} ${status}`).join(", ");
  return `- ${tool}${kind === "tool" ? " (availability)" : ""} — ${outcome}${detail ? ` (${detail})` : ""}`;
}

export function renderQuality(
  run: Pick<
    QualityRun,
    "level" | "status" | "taskId" | "commands" | "coverage" | "crapper" | "dryer" | "mutation" | "wheel" | "failure"
  >,
  ready = false,
): string {
  const level = run.level.toUpperCase();
  const status = run.status === "passed" ? "PASS" : run.status.toUpperCase();
  const coverage = run.coverage;
  const mutation = run.mutation;
  const wheel = run.wheel;
  return [
    ready ? `${level} READY: CURRENT` : `QUALITY GATE ${level}: ${status}`,
    `Task: ${run.taskId}`,
    "",
    "Checks",
    ...run.commands.map(renderQualityCommand),
    ...(coverage
      ? [`Coverage evidence: verified (${coverage.sourceRecords} source records, ${coverage.lineRecords} line records)`]
      : []),
    ...(run.crapper ? [`CRAP: PASS (limit ${run.crapper.threshold})`] : []),
    ...(run.dryer ? [`Duplication: PASS (scores below ${run.dryer.threshold})`] : []),
    ...(mutation
      ? [
          mutation.status === "verified"
            ? `Mutation: PASS (${(mutation.score * 100).toFixed(1)}%, ${mutation.killed} killed, ${mutation.survived} survived, ${mutation.uncovered} uncovered)`
            : `Mutation: FAILED — ${mutation.reason}`,
        ]
      : []),
    `Packaging: ${wheel.status.replaceAll("_", " ").toUpperCase()} — ${wheel.reason}`,
    ...(run.failure ? [`Reason: ${run.failure}`] : []),
    "Next: /task status for the current workflow action.",
  ].join("\n");
}

function permissionDeclined(error: unknown): boolean {
  return typeof error === "object" && error !== null && "_tag" in error && error._tag === "Permission.DeclinedError";
}

export function renderCommandError(command: string, error: unknown): string {
  if (permissionDeclined(error) || (error instanceof Error && permissionDeclined(error.cause))) {
    return `${command}: DECLINED\nOpenCode permission was declined.`;
  }
  const interrupted =
    error instanceof Error &&
    (error.name === "AbortError" || (error instanceof WorkflowError && error.code.endsWith("_CANCELLED")));
  const details = error instanceof WorkflowError ? error.details : undefined;
  return [
    `${command}: ${interrupted ? "INTERRUPTED" : "FAILED"}`,
    describeError(error) || "No error details available.",
    ...(typeof details?.termination === "string" ? [`Termination: ${details.termination}`] : []),
    ...(typeof details?.exitCode === "number" ? [`Exit code: ${details.exitCode}`] : []),
  ].join("\n");
}
