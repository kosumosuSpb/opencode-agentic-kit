import { validatePlan } from "./design-plan.ts";
import { WorkflowError } from "./errors.ts";

const DRAFT_STATUS = "**Статус:** DRAFT";
const APPROVED_STATUS = "**Статус:** APPROVED — утверждено человеком";
const STATUS = /^\s*\*\*Статус:\*\*/iu;
const PENDING_APPROVAL = /\bDRAFT\b|требу\p{L}*\s+утверждени\p{L}*|не\s+(?:явля\p{L}+\s+)?утвержд\p{L}*/iu;
const CRITERION_DEFINITION =
  /^[ ]{0,3}(?:(?:#{1,6}|[-+*]|\d+[.)]|\|)[ \t]+)?(?:\[[ xX]\][ \t]+)?(?:\*\*|__|`)?(?<id>AC(?:[-_]?\d+))(?:(?:\*\*|__|`)[ \t]*[:–—|]|[ \t]*[:–—|][ \t]*(?:\*\*|__|`)?)/iu;
const CANONICAL_CRITERION = /^AC[1-9][0-9]{0,3}$/u;
const FENCE_OPEN = /^[ ]{0,3}(?<fence>`{3,}|~{3,})(?<info>.*)$/u;
const FENCE_CLOSE = /^[ ]{0,3}(?<fence>`{3,}|~{3,})[ \t]*$/u;

type Line = { text: string; index: number };
type Fence = { marker: string; info: string; lines: string[] };

function openingFence(text: string): Fence | undefined {
  const groups = FENCE_OPEN.exec(text)?.groups;
  const marker = groups?.fence;
  const info = groups?.info?.trim() ?? "";
  if (marker === undefined || (marker.startsWith("`") && info.includes("`"))) return undefined;
  return { marker, info, lines: [] };
}

function closesFence(fence: Fence, text: string): boolean {
  const marker = FENCE_CLOSE.exec(text)?.groups?.fence;
  return marker?.startsWith(fence.marker.charAt(0)) === true && marker.length >= fence.marker.length;
}

function scanMarkdown(text: string, label: string): { prose: Line[]; planBlocks: string[] } {
  const prose: Line[] = [];
  const planBlocks: string[] = [];
  let fence: Fence | undefined;
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.replace(/\r$/u, "");
    if (fence) {
      if (closesFence(fence, line)) {
        if (fence.info === "agentic-plan") planBlocks.push(fence.lines.join("\n"));
        fence = undefined;
      } else fence.lines.push(line);
      continue;
    }
    fence = openingFence(line);
    if (!fence) prose.push({ text: line, index });
  }
  if (fence) throw new WorkflowError("DESIGN_FENCE_UNCLOSED", `${label}: close the Markdown code fence`);
  return { prose, planBlocks };
}

function criterion(line: Line, label: string): string | undefined {
  const match = CRITERION_DEFINITION.exec(line.text);
  const id = match?.groups?.id;
  if (match === null || id === undefined) return undefined;
  if (!CANONICAL_CRITERION.test(id)) {
    throw new WorkflowError(
      "INVALID_ACCEPTANCE_CRITERION",
      `${label}:${line.index + 1}: ${id}; expected AC[1-9][0-9]{0,3}`,
    );
  }
  if (!line.text.slice(match[0].length).replace(/[|*_`\s]/gu, "")) {
    throw new WorkflowError("DESIGN_CRITERION_EMPTY", `${label}:${line.index + 1}: ${id} requires a description`);
  }
  return id;
}

function criteriaFromLines(lines: readonly Line[], label: string): string[] {
  const ids = new Set<string>();
  for (const line of lines) {
    const id = criterion(line, label);
    if (id === undefined) continue;
    if (ids.has(id))
      throw new WorkflowError("DESIGN_CRITERION_DUPLICATE", `${label}:${line.index + 1}: duplicate ${id}`);
    ids.add(id);
  }
  return [...ids];
}

export function acceptanceCriterionIds(text: string, label: string): string[] {
  return criteriaFromLines(scanMarkdown(text, label).prose, label);
}

function decode(source: Uint8Array, label: string): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(source);
  } catch (error) {
    throw new WorkflowError("APPROVAL_UTF8_REQUIRED", `${label} must be valid UTF-8`, { label }, error);
  }
  if (text.trim().length === 0) {
    throw new WorkflowError("APPROVAL_DOCUMENT_EMPTY", `${label} must not be empty`, { label });
  }
  return text;
}

function approvedText(text: string, prose: readonly Line[], label: string): string {
  const statuses = prose.filter((line) => STATUS.test(line.text));
  const status = statuses[0];
  const pending = prose.find((line) => !STATUS.test(line.text) && PENDING_APPROVAL.test(line.text));
  if (pending) {
    const line = pending.index + 1;
    throw new WorkflowError("PENDING_APPROVAL_TEXT", `${label}:${line} still contains pending approval text`, {
      label,
      line,
    });
  }
  if (statuses.length !== 1 || status?.text !== DRAFT_STATUS) {
    throw new WorkflowError("DESIGN_STATUS_INVALID", `${label}: expected exactly one metadata line ${DRAFT_STATUS}`);
  }
  const lines = text.split("\n");
  lines[status.index] = `${APPROVED_STATUS}${lines[status.index]?.endsWith("\r") ? "\r" : ""}`;
  return lines.join("\n");
}

function document(source: Uint8Array, label: string) {
  const text = decode(source, label);
  const { prose, planBlocks } = scanMarkdown(text, label);
  if (prose.some((line) => line.text.includes("<!--") || line.text.includes("-->"))) {
    throw new WorkflowError("DESIGN_HTML_COMMENT", `${label}: use fenced examples instead of HTML comments`);
  }
  const criteria = criteriaFromLines(prose, label);
  return { content: approvedText(text, prose, label), criteria, planBlocks };
}

export function draftMatchesApproval(draft: Buffer, approved: string, label: string): boolean {
  return document(draft, label).content === approved;
}

function assertCriteria(spec: string[], plan: Set<string>, planProse: string[]): void {
  const expected = new Set(spec);
  const missing = spec.filter((id) => !plan.has(id));
  const unknown = [...new Set([...plan, ...planProse])].filter((id) => !expected.has(id));
  if (missing.length || unknown.length) {
    throw new WorkflowError(
      "DESIGN_CRITERIA_MISMATCH",
      `Missing plan criteria: ${missing.join(", ") || "none"}; unknown criteria: ${unknown.join(", ") || "none"}`,
      { missing, unknown },
    );
  }
}

export function validateDesign(spec: Uint8Array, plan: Uint8Array, specLabel: string, planLabel: string) {
  const specification = document(spec, specLabel);
  const implementation = document(plan, planLabel);
  if (specification.criteria.length === 0) {
    throw new WorkflowError("DESIGN_CRITERIA_EMPTY", `${specLabel}: at least one acceptance criterion is required`);
  }
  const [block] = implementation.planBlocks;
  if (specification.planBlocks.length !== 0 || implementation.planBlocks.length !== 1 || block === undefined) {
    throw new WorkflowError("DESIGN_PLAN_BLOCK", "Only the Plan must contain exactly one agentic-plan code block");
  }
  const cycles = validatePlan(block);
  const covered = new Set(cycles.flatMap((cycle) => cycle.criteria));
  assertCriteria(specification.criteria, covered, implementation.criteria);
  return { specContent: specification.content, planContent: implementation.content };
}

/** Read the machine contract from a hash-validated Approval Revision snapshot. */
export function approvedPlanCycles(plan: string) {
  const { planBlocks } = scanMarkdown(plan, "Approved Plan");
  if (planBlocks.length !== 1 || planBlocks[0] === undefined)
    throw new WorkflowError("DESIGN_PLAN_BLOCK", "Approved Plan requires one agentic-plan block");
  return validatePlan(planBlocks[0]);
}
