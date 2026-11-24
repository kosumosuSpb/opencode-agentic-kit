import { WorkflowError } from "./errors.ts";

export type ReviewVerdict = "pass" | "reject" | "exception";
export type ReviewSeverity = "major" | "minor" | "process";
export type CriterionStatus = "satisfied" | "violated" | "unproven";

export interface ReviewFinding {
  severity: ReviewSeverity;
  description: string;
  path?: string;
  line?: number;
  criterionId?: string;
}

export interface CriterionAssessment {
  id: string;
  status: CriterionStatus;
  evidence: string[];
}

/** Model claims, not authoritative workflow evidence or a persisted review receipt. */
export interface ReviewResult {
  verdict: ReviewVerdict;
  summary: string;
  findings: ReviewFinding[];
  criteria: CriterionAssessment[];
}

function invalid(field: string, reason: string): never {
  throw new WorkflowError("INVALID_REVIEW_RESULT", `${field}: ${reason}`);
}

function record(value: unknown, field: string, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    invalid(field, "expected an object");
  }
  const object = value as Record<string, unknown>;
  if (Object.keys(object).some((key) => !keys.includes(key))) invalid(field, "unexpected field");
  return object;
}

function text(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLength) {
    invalid(field, `expected nonblank text of at most ${maxLength} characters`);
  }
  return value;
}

function array(value: unknown, field: string, maxLength: number): unknown[] {
  if (!Array.isArray(value) || value.length > maxLength) invalid(field, `expected array of at most ${maxLength} items`);
  return value;
}

function finding(value: unknown, expected: ReadonlySet<string>, field: string): ReviewFinding {
  const item = record(value, field, ["severity", "description", "path", "line", "criterionId"]);
  const { severity } = item;
  if (severity !== "major" && severity !== "minor" && severity !== "process") {
    invalid(`${field}.severity`, "unknown severity");
  }
  const result: ReviewFinding = { severity, description: text(item.description, `${field}.description`, 8192) };
  if (item.path !== undefined) result.path = text(item.path, `${field}.path`, 4096);
  if (item.line !== undefined) {
    if (
      typeof item.line !== "number" ||
      !Number.isSafeInteger(item.line) ||
      item.line < 1 ||
      result.path === undefined
    ) {
      invalid(`${field}.line`, "expected positive integer and path");
    }
    result.line = item.line;
  }
  if (item.criterionId !== undefined) {
    const id = text(item.criterionId, `${field}.criterionId`, 6);
    if (!expected.has(id)) invalid(`${field}.criterionId`, "not an approved criterion");
    result.criterionId = id;
  }
  return result;
}

function assessment(value: unknown, expected: ReadonlySet<string>, field: string): CriterionAssessment {
  const item = record(value, field, ["id", "status", "evidence"]);
  const id = text(item.id, `${field}.id`, 6);
  if (!expected.has(id)) invalid(`${field}.id`, "not an approved criterion");
  const { status } = item;
  if (status !== "satisfied" && status !== "violated" && status !== "unproven") {
    invalid(`${field}.status`, "unknown criterion status");
  }
  const evidence = array(item.evidence, `${field}.evidence`, 32).map((entry, index) =>
    text(entry, `${field}.evidence[${index}]`, 4096),
  );
  if (status === "satisfied" && evidence.length === 0) invalid(`${field}.evidence`, "evidence required");
  return { id, status, evidence };
}

/** Validate untrusted model output against criterion IDs supplied by trusted core context. */
export function validateReviewResult(value: unknown, expectedCriteria: readonly string[]): ReviewResult {
  const expected = new Set(expectedCriteria);
  const input = record(value, "result", ["verdict", "summary", "findings", "criteria"]);
  const { verdict } = input;
  if (verdict !== "pass" && verdict !== "reject" && verdict !== "exception") invalid("verdict", "unknown verdict");
  const summary = text(input.summary, "summary", 32_768);
  const findings = array(input.findings, "findings", 256).map((entry, index) =>
    finding(entry, expected, `findings[${index}]`),
  );
  const criteria = array(input.criteria, "criteria", expected.size).map((entry, index) =>
    assessment(entry, expected, `criteria[${index}]`),
  );
  const assessed = new Set(criteria.map(({ id }) => id));
  if (assessed.size !== criteria.length) invalid("criteria", "duplicate criterion assessment");
  if (verdict !== "exception" && assessed.size !== expected.size) invalid("criteria", "incomplete assessments");
  if (verdict !== "pass" && findings.length === 0) invalid("findings", "reject/exception requires a finding");
  if (verdict === "pass") {
    if (findings.some(({ severity }) => severity !== "minor")) invalid("findings", "PASS with blocking findings");
    if (criteria.some(({ status }) => status !== "satisfied")) invalid("criteria", "PASS with unresolved criterion");
  }
  return { verdict, summary, findings, criteria };
}
