import { stripVTControlCharacters } from "node:util";
import { describeError, WorkflowError } from "../core/errors.ts";
import type { QualityFailureReport, QualityRun } from "../core/quality.ts";
import type { ReviewContext, ReviewRecord } from "../core/review.ts";
import type { ReviewFinding } from "../core/review-result.ts";
import type { ProcessExecution, TddEvidenceView } from "../core/tdd.ts";
import type { TestEvidence } from "../core/test-evidence.ts";
import type { ModelIdentity } from "./opencode-independent-session.ts";

const diagnosticLimit = 4000;
const redacted = "[REDACTED]";
const secretEnvironmentName = /key|token|password|secret|credential|authorization/iu;
const secretFieldName = String.raw`[\w-]*(?:api[_-]?key|token|password|secret|credentials?|authorization)`;
// Quoted field names allow JSON whitespace. Unquoted values end at the next line.
const secretField = new RegExp(
  String.raw`(?<![\w-])((?:(["'])${secretFieldName}\2\s*[=:]\s*|${secretFieldName}[ \t]*[=:][ \t]*))` +
    String.raw`("(?:\\[^\n]|[^"\\\n])*"|'(?:\\[^\n]|[^'\\\n])*'|[^\n]*)`,
  "giu",
);

function plainDiagnostic(text: string): string {
  return stripVTControlCharacters(text).replace(/\p{Cc}/gu, (character) =>
    character === "\t" || character === "\n" ? character : "",
  );
}

export function knownCredentialRedactor(): (text: string) => string {
  const values = Object.entries(process.env)
    .filter(([name, value]) => value && secretEnvironmentName.test(name))
    .map(([, value]) => plainDiagnostic(value ?? ""))
    .filter(Boolean);
  if (values.length === 0) return (text) => text;
  // Include existing markers so a shorter secret inside one cannot expand it.
  values.push(redacted);
  values.sort((a, b) => b.length - a.length);
  // A lookahead finds overlaps even when the next secret starts inside a previous match.
  const pattern = new RegExp(`(?=(${values.map((value) => RegExp.escape(value)).join("|")}))`, "gu");
  return (text) => {
    let result = "";
    let end = 0;
    for (const match of text.matchAll(pattern)) {
      const start = match.index;
      const length = match[1]?.length ?? 0;
      if (start >= end) result += text.slice(end, start) + redacted;
      end = Math.max(end, start + length);
    }
    return result + text.slice(end);
  };
}

export function sanitizeDiagnostic(text: string): string {
  return knownCredentialRedactor()(plainDiagnostic(text))
    .replace(secretField, (_match, label: string, _labelQuote: string, value: string) => {
      const quote = value[0];
      return quote === '"' || quote === "'" ? `${label}${quote}${redacted}${quote}` : label + redacted;
    })
    .replace(/(https?:\/\/)[^\s/@]+@/gu, "$1[REDACTED]@")
    .replace(/(Bearer[ \t]+)\S+/giu, "$1[REDACTED]");
}

export function boundedDiagnostic(text: string): string {
  return sanitizeDiagnostic(text).slice(-diagnosticLimit);
}

export function boundedProcessExcerpt({
  outputExcerpt,
  stdout = "",
  stderr = "",
}: Pick<ProcessExecution, "outputExcerpt"> & Partial<Pick<ProcessExecution, "stdout" | "stderr">>): string {
  return boundedDiagnostic(stdout + stderr || outputExcerpt);
}

export function diagnosticError(error: unknown): string {
  if (!(error instanceof WorkflowError)) return boundedDiagnostic(describeError(error));
  const prefix = `${error.code}: `;
  return prefix + sanitizeDiagnostic(error.message).slice(-Math.max(1, diagnosticLimit - prefix.length));
}

export function formatWorkflowDate(timestamp: string): string {
  if (!/(?:Z|[+-]\d{2}:\d{2})$/u.test(timestamp)) return "unknown";
  const milliseconds = Date.parse(timestamp);
  if (!Number.isFinite(milliseconds)) return "unknown";
  return `${new Date(milliseconds).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

function renderTddSummary(tdd: TddEvidenceView): string[] {
  const completed = Map.groupBy(tdd.completed, ({ cycleId }) => cycleId);
  const audit = Map.groupBy(tdd.audit, ({ cycleId }) => cycleId);
  const cycles = [...new Set([...completed.keys(), ...audit.keys()])];
  return [
    `TDD — ${cycles.length} ${cycles.length === 1 ? "cycle" : "cycles"}`,
    ...cycles.map((id) => {
      const byStage = Map.groupBy(completed.get(id) ?? [], ({ stage }) => stage);
      const stages = (["red", "green", "refactor"] as const).map(
        (stage) => `${stage.toUpperCase()} ${byStage.get(stage)?.length ?? 0}`,
      );
      const attempts = audit.get(id)?.length ?? 0;
      if (attempts) stages.push(`${attempts} other ${attempts === 1 ? "attempt" : "attempts"}`);
      return `- ${id} — ${stages.join(" · ")}`;
    }),
  ];
}

function findingLine(finding: ReviewFinding): string {
  const location = [finding.path, finding.line].filter((part) => part !== undefined).join(":");
  const labels = [finding.severity.toUpperCase(), finding.criterionId, location].filter(Boolean);
  return `- ${labels.join(" · ")} — ${finding.description}`;
}

export function formatWorkflowModel(model: ModelIdentity): string {
  return `${model.providerID}/${model.id} · Effort: ${model.variant ?? "default"}`;
}

export function renderReview(
  record: Pick<ReviewRecord, "level" | "taskId" | "status" | "result" | "failure">,
  evidence?: Pick<ReviewContext, "tdd" | "previousQuality" | "currentChecks">,
  model?: ModelIdentity,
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
    ...(model ? [`Reviewer model: ${formatWorkflowModel(model)}`] : []),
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
    ...(tdd ? ["", ...renderTddSummary(tdd)] : []),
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

export function renderTestCounts(evidence?: TestEvidence): string {
  if (!evidence) return "";
  const { tests, errors, completed } = evidence.report;
  const counts = Map.groupBy(tests, (test) => test.status);
  const details = [...counts].map(([status, cases]) => `${cases.length} ${status}`);
  if (tests.length === 0) details.push("0 test results");
  if (errors.length) details.push(`${errors.length} ${errors.length === 1 ? "run error" : "run errors"}`);
  if (!completed) details.push("incomplete report");
  return details.join(", ");
}

function renderQualityCommand(
  record: QualityRun["commands"][number],
  rejected: boolean,
  diagnostic = record.outputExcerpt,
): string[] {
  const { kind, tool, termination, exitCode, signal, testEvidence } = record;
  const passed = !rejected && termination === "exit" && exitCode === 0;
  if (passed && kind === "tool") return [];
  const outcome = passed
    ? "PASS"
    : termination !== "exit"
      ? termination
      : exitCode === 0
        ? "FAILED (exit 0)"
        : `exit ${exitCode ?? "unknown"}`;
  const tests = renderTestCounts(testEvidence);
  const details = [signal, tests].filter(Boolean).join(", ");
  const heading = `- ${tool}${kind === "tool" ? " (availability)" : ""} — ${outcome}${details ? ` (${details})` : ""}`;
  const excerpt = passed ? "" : boundedDiagnostic(diagnostic).trim();
  return excerpt ? [heading, ...excerpt.split("\n").map((line) => `  ${line}`)] : [heading];
}

function renderMutation(mutation: NonNullable<QualityRun["mutation"]>): string {
  const { score, processed, killed, survived, uncovered } = mutation;
  const totals = [
    score === null ? "" : `${(score * 100).toFixed(1)}%`,
    killed === null ? "" : `${killed} killed`,
    survived === null ? "" : `${survived} survived`,
    uncovered === null ? "" : `${uncovered} uncovered`,
    processed === null ? "" : `${processed} processed`,
  ].filter(Boolean);
  const metrics = totals.length ? ` (${totals.join(", ")})` : "";
  return mutation.status === "verified"
    ? `Mutation: PASS${metrics}`
    : `Mutation: FAILED${metrics} — ${boundedDiagnostic(mutation.reason)}`;
}

export function renderQuality(
  run: Pick<
    QualityRun,
    "level" | "status" | "taskId" | "commands" | "coverage" | "crapper" | "dryer" | "mutation" | "wheel" | "failure"
  >,
  context: "gate" | "ready" | "review" = "gate",
  failure?: QualityFailureReport,
): string {
  const level = run.level.toUpperCase();
  const status = run.status === "passed" ? "PASS" : run.status.toUpperCase();
  const coverage = run.coverage;
  const mutation = run.mutation;
  const wheel = run.wheel;
  const checks = run.commands.flatMap((command, index) =>
    renderQualityCommand(
      command,
      index === failure?.rejectedCommandIndex,
      index === run.commands.length - 1 ? failure?.lastOutput : undefined,
    ),
  );
  const reason = failure ? diagnosticError(failure.error) : run.failure && boundedDiagnostic(run.failure);
  return [
    context === "ready" ? `${level} READY: CURRENT` : `QUALITY GATE ${level}: ${status}`,
    ...(context === "review" ? [] : [`Task: ${run.taskId}`]),
    ...(checks.length ? ["", "Checks", ...checks] : []),
    ...(coverage
      ? [`Coverage evidence: verified (${coverage.sourceRecords} source records, ${coverage.lineRecords} line records)`]
      : []),
    ...(run.crapper ? [`CRAP: PASS (limit ${run.crapper.threshold})`] : []),
    ...(run.dryer ? [`Duplication: PASS (scores below ${run.dryer.threshold})`] : []),
    ...(mutation ? [renderMutation(mutation)] : []),
    `Packaging: ${wheel.status.replaceAll("_", " ").toUpperCase()} — ${boundedDiagnostic(wheel.reason)}`,
    ...(reason ? [`Reason: ${reason}`] : []),
    ...(context === "review" ? [] : ["Next: /task status for the current workflow action."]),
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
    diagnosticError(error) || "No error details available.",
    ...(typeof details?.termination === "string" ? [`Termination: ${details.termination}`] : []),
    ...(typeof details?.exitCode === "number" ? [`Exit code: ${details.exitCode}`] : []),
  ].join("\n");
}
