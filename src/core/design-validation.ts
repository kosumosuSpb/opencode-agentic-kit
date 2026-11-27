import { createHash } from "node:crypto";
import { validateDesign } from "./design-contract.ts";
import { WorkflowError } from "./errors.ts";
import type { ActiveTaskContext } from "./tasks.ts";

export const DESIGN_SUBMIT = "agentic_design_submit";

export interface DesignHashes {
  draftSpecSha256: string;
  draftPlanSha256: string;
  specSha256: string;
  planSha256: string;
}

export interface DesignBinding extends DesignHashes {
  projectId: string;
  taskId: string;
  approvalRevisionId: string | null;
}

interface DesignFinding {
  reference: string;
  description: string;
  correction: string;
}

export type DesignResult =
  | { verdict: "pass"; findings: []; summary: string }
  | { verdict: "reject"; findings: [DesignFinding, ...DesignFinding[]]; summary: string }
  | { verdict: "exception"; findings: []; summary: string };

export function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

interface DesignFiles {
  readDrafts(task: ActiveTaskContext): [Buffer, Buffer];
  relative(path: string): string;
}

export function designSnapshot(files: DesignFiles, task: ActiveTaskContext) {
  const [spec, plan] = files.readDrafts(task);
  const approved = validateDesign(spec, plan, files.relative(task.draftSpec), files.relative(task.draftPlan));
  return {
    spec: spec.toString("utf8"),
    plan: plan.toString("utf8"),
    ...approved,
    draftSpecSha256: sha256(spec),
    draftPlanSha256: sha256(plan),
    specSha256: sha256(approved.specContent),
    planSha256: sha256(approved.planContent),
  };
}

export function designBinding(
  { projectId, taskId }: ActiveTaskContext,
  approvalRevisionId: string | null,
  { draftSpecSha256, draftPlanSha256, specSha256, planSha256 }: DesignHashes,
): DesignBinding {
  return { projectId, taskId, approvalRevisionId, draftSpecSha256, draftPlanSha256, specSha256, planSha256 };
}

export function sameDesign(left: DesignBinding, right: DesignBinding): boolean {
  return (
    left.projectId === right.projectId &&
    left.taskId === right.taskId &&
    left.approvalRevisionId === right.approvalRevisionId &&
    !draftsChanged(left, right) &&
    left.specSha256 === right.specSha256 &&
    left.planSha256 === right.planSha256
  );
}

export function draftsChanged(left: DesignHashes, right: DesignHashes): boolean {
  return left.draftSpecSha256 !== right.draftSpecSha256 || left.draftPlanSha256 !== right.draftPlanSha256;
}

function malformed(): never {
  throw new WorkflowError("DESIGN_VALIDATION_SUBMISSION", "Expected one valid structured Design Validation result");
}

function record(value: unknown, keys: string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Object.keys(value).length !== keys.length) malformed();
  if (!keys.every((key) => Object.hasOwn(value, key))) malformed();
  return value as Record<string, unknown>;
}

function requiredText(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > 2_000) malformed();
  return value.trim();
}

function finding(value: unknown): DesignFinding {
  const { reference, description, correction } = record(value, ["reference", "description", "correction"]);
  return {
    reference: requiredText(reference),
    description: requiredText(description),
    correction: requiredText(correction),
  };
}

export function validateDesignResult(value: unknown): DesignResult {
  const { verdict, summary, findings } = record(value, ["verdict", "summary", "findings"]);
  const text = requiredText(summary);
  if (!Array.isArray(findings) || findings.length > 20) malformed();
  const [first, ...rest] = findings.map(finding);
  if (verdict === "reject" && first) return { verdict, summary: text, findings: [first, ...rest] };
  if ((verdict === "pass" || verdict === "exception") && first === undefined) {
    return { verdict, summary: text, findings: [] };
  }
  return malformed();
}
