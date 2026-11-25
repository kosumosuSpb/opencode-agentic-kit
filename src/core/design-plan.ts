import { WorkflowError } from "./errors.ts";

const CRITERION_ID = /^AC[1-9][0-9]{0,3}$/u;
const CYCLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

function invalid(path: string, requirement: string): never {
  throw new WorkflowError("DESIGN_PLAN_SCHEMA", `${path}: ${requirement}`, { path });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown, keys: readonly string[], path: string): Record<string, unknown> {
  if (!isRecord(value)) return invalid(path, "expected an object");
  const actual = Object.keys(value);
  if (actual.length !== keys.length || !keys.every((key) => Object.hasOwn(value, key))) {
    return invalid(path, `expected exactly these fields: ${keys.join(", ")}`);
  }
  return value;
}

function nonemptyText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string");
}

function validateStages(value: unknown): void {
  const stages = record(value, ["red", "green", "refactor"], "stages");
  for (const [stage, code] of [
    ["red", 1],
    ["green", 0],
    ["refactor", 0],
  ] as const) {
    const run = record(stages[stage], ["feature", "regression"], `stages.${stage}`);
    if (run.feature !== code || run.regression !== code) invalid(`stages.${stage}`, `both exit codes must be ${code}`);
  }
}

function isPythonModule(command: readonly string[]): boolean {
  return command[1] === "-m" && (command[2] === "pytest" || command[2] === "unittest");
}

function supportedCommand(command: readonly string[]): boolean {
  switch (command[0]) {
    case "pytest":
    case "py.test":
      return true;
    case "python":
    case "python3":
      return isPythonModule(command);
    case "uv":
      return (
        command[1] === "run" &&
        command[2] === "--locked" &&
        (command[3] === "pytest" || (command[3] === "python" && isPythonModule(command.slice(3))))
      );
    default:
      return false;
  }
}

function validateCommand(value: unknown, path: string): string[] {
  if (!strings(value) || value.some((arg) => arg.includes("\0")) || !supportedCommand(value)) {
    return invalid(path, "expected a supported Python test command as a JSON argv array");
  }
  return value;
}

function validateExpectedRed(value: unknown, path: string): { testId: string; reason: string } {
  const red = record(value, ["testId", "reason"], path);
  if (!nonemptyText(red.testId, 500) || !nonemptyText(red.reason, 500)) {
    return invalid(path, "testId and reason must each contain 1–500 characters");
  }
  return { testId: red.testId, reason: red.reason };
}

function cycleCriteria(value: unknown, path: string): string[] {
  if (!strings(value) || !value.every((id) => CRITERION_ID.test(id)) || new Set(value).size !== value.length) {
    return invalid(path, "expected unique canonical AC identifiers");
  }
  return value;
}

type PlanCycle = {
  id: string;
  criteria: string[];
  feature: string[];
  regression: string[];
  expectedRed: { testId: string; reason: string };
};

function validateCycle(value: unknown, index: number): PlanCycle {
  const path = `cycles[${index}]`;
  const cycle = record(value, ["id", "criteria", "feature", "regression", "expectedRed"], path);
  if (typeof cycle.id !== "string" || !CYCLE_ID.test(cycle.id)) return invalid(`${path}.id`, "invalid TDD cycle ID");
  const criteria = cycleCriteria(cycle.criteria, `${path}.criteria`);
  return {
    id: cycle.id,
    criteria,
    feature: validateCommand(cycle.feature, `${path}.feature`),
    regression: validateCommand(cycle.regression, `${path}.regression`),
    expectedRed: validateExpectedRed(cycle.expectedRed, `${path}.expectedRed`),
  };
}

function validateCycles(value: unknown): PlanCycle[] {
  if (!Array.isArray(value) || value.length === 0) return invalid("cycles", "at least one TDD cycle is required");
  const cycles = value.map(validateCycle);
  const ids = new Set<string>();
  for (const cycle of cycles) {
    if (ids.has(cycle.id)) throw new WorkflowError("DESIGN_CYCLE_DUPLICATE", `Duplicate TDD cycle: ${cycle.id}`);
    ids.add(cycle.id);
  }
  return cycles;
}

/** JSON.parse already checked syntax. Scan complete string tokens so braces inside strings are ignored. */
function assertUniqueKeys(text: string): void {
  const objects: Set<string>[] = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/gsu)) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (token.endsWith(":")) {
      const key: string = JSON.parse(token.slice(0, -1));
      const current = objects.at(-1);
      if (current?.has(key)) {
        throw new WorkflowError("DESIGN_PLAN_DUPLICATE_KEY", `Duplicate JSON property: ${key}`);
      }
      current?.add(key);
    }
  }
}

function parsePlan(text: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new WorkflowError("DESIGN_PLAN_JSON", "The agentic-plan block must contain valid JSON", undefined, error);
  }
  assertUniqueKeys(text);
  return value;
}

export function validatePlan(text: string): PlanCycle[] {
  const plan = record(parsePlan(text), ["version", "environment", "qualityGates", "stages", "cycles"], "agentic-plan");
  if (plan.version !== 1) invalid("version", "expected 1");
  if (plan.environment !== "inspect" && plan.environment !== "prepare") {
    invalid("environment", "expected inspect or prepare");
  }
  if (JSON.stringify(plan.qualityGates) !== '["FAST","VERIFY","FULL"]') {
    invalid("qualityGates", "expected FAST, VERIFY, FULL in that order");
  }
  validateStages(plan.stages);
  return validateCycles(plan.cycles);
}
