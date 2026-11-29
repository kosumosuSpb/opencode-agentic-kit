import assert from "node:assert/strict";
import test from "node:test";
import { validateDesign } from "../src/core/design-contract.ts";
import { validateDesignResult } from "../src/core/design-validation.ts";
import { WorkflowError } from "../src/core/errors.ts";

const status = "**Статус:** DRAFT";
const spec = `# Spec\n${status}\n\n- AC1: Return the value.\n- AC2: Reject invalid input.\n`;
const matrix = {
  red: { feature: 1, regression: 1 },
  green: { feature: 0, regression: 0 },
  refactor: { feature: 0, regression: 0 },
};
const cycle = {
  id: "behavior",
  criteria: ["AC1", "AC2"],
  feature: ["python", "-m", "pytest", "tests/test_feature.py"],
  regression: ["python", "-m", "pytest"],
  expectedRed: { testId: "tests/test_feature.py::test_behavior", reason: "Expected value is missing" },
};
const contract = {
  version: 1,
  environment: "inspect",
  qualityGates: ["FAST", "VERIFY", "FULL"],
  stages: matrix,
  cycles: [cycle],
};
const plan = (value: unknown = contract) =>
  `# Plan\n${status}\n\nImplement the behavior.\n\n\`\`\`agentic-plan\n${JSON.stringify(value)}\n\`\`\`\n`;
const bytes = (text: string) => Buffer.from(text);
const validate = (s = spec, p = plan()) => validateDesign(bytes(s), bytes(p), "Spec", "Plan");
const rejects = (code: string, s = spec, p = plan()) =>
  assert.throws(
    () => validate(s, p),
    (e: unknown) => e instanceof WorkflowError && e.code === code,
  );

test("validates both drafts, normalizes only real metadata, and preserves fenced examples", () => {
  const example = "\n```md\n**Статус:** DRAFT\nAC99: example\n```\n";
  const result = validate(spec + example, plan());
  assert.equal(result.specContent, (spec + example).replace(status, "**Статус:** APPROVED — утверждено человеком"));
  assert.equal(result.planContent, plan().replace(status, "**Статус:** APPROVED — утверждено человеком"));
  assert.equal(
    validate(spec.replaceAll("\n", "\r\n")).specContent,
    result.specContent.replace(example, "").replaceAll("\n", "\r\n"),
  );
});

test("rejects missing, duplicate and incorrect metadata and pending prose", () => {
  rejects("DESIGN_STATUS_INVALID", spec.replace(status, ""));
  rejects("DESIGN_STATUS_INVALID", `${spec + status}\n`);
  rejects("DESIGN_STATUS_INVALID", spec.replace("DRAFT", "APPROVED"));
  rejects("DESIGN_STATUS_INVALID", spec.replace(status, `\`\`\`md\n${status}\n\`\`\``));
  rejects("PENDING_APPROVAL_TEXT", `${spec}The document is a DRAFT.\n`);
  rejects("DESIGN_FENCE_UNCLOSED", `${spec}~~~md\n`);
});

test("rejects empty, malformed and duplicate criteria", () => {
  rejects("DESIGN_CRITERIA_EMPTY", `# Spec\n${status}\n`);
  rejects("INVALID_ACCEPTANCE_CRITERION", spec.replace("AC1", "AC-1"));
  rejects("DESIGN_CRITERION_DUPLICATE", `${spec}- AC1: repeated\n`);
  rejects("DESIGN_CRITERION_EMPTY", spec.replace("Return the value.", ""));
  rejects("DESIGN_CRITERIA_MISMATCH", spec, `${plan()}- AC99: unrelated\n`);
});

test("rejects missing, duplicate, malformed and unsupported plan blocks", () => {
  rejects("DESIGN_PLAN_BLOCK", spec, `# Plan\n${status}\n`);
  rejects("DESIGN_PLAN_BLOCK", spec, plan() + plan().slice(plan().indexOf("```agentic-plan")));
  rejects("DESIGN_PLAN_JSON", spec, plan().replace(JSON.stringify(contract), "{"));
  rejects("DESIGN_PLAN_SCHEMA", spec, plan({ ...contract, version: 2 }));
  rejects("DESIGN_PLAN_SCHEMA", spec, plan({ ...contract, unexpected: true }));
  rejects("DESIGN_PLAN_SCHEMA", spec, plan({ ...contract, environment: "skip" }));
  rejects("DESIGN_PLAN_SCHEMA", spec, plan({ ...contract, qualityGates: ["FAST", "FULL"] }));
  rejects("DESIGN_PLAN_SCHEMA", spec, plan({ ...contract, stages: { ...matrix, red: { feature: 0, regression: 1 } } }));
  rejects("DESIGN_PLAN_SCHEMA", spec, plan({ ...contract, stages: { ...matrix, green: { feature: 0 } } }));
  rejects("DESIGN_PLAN_SCHEMA", spec, plan({ ...contract, cycles: [] }));
});

test("checks cycle identity, coverage, supported commands and expected RED", () => {
  const withCycle = (change: object) => plan({ ...contract, cycles: [{ ...cycle, ...change }] });
  rejects("DESIGN_PLAN_SCHEMA", spec, withCycle({ id: "bad id" }));
  rejects("DESIGN_CYCLE_DUPLICATE", spec, plan({ ...contract, cycles: [cycle, cycle] }));
  rejects("DESIGN_CRITERIA_MISMATCH", spec, withCycle({ criteria: ["AC1"] }));
  rejects("DESIGN_CRITERIA_MISMATCH", spec, withCycle({ criteria: ["AC1", "AC2", "AC3"] }));
  rejects("DESIGN_PLAN_SCHEMA", spec, withCycle({ criteria: ["AC1", "AC1", "AC2"] }));
  rejects("DESIGN_PLAN_SCHEMA", spec, withCycle({ feature: ["bash", "-c", "pytest"] }));
  rejects("DESIGN_PLAN_SCHEMA", spec, withCycle({ regression: [] }));
  rejects("DESIGN_PLAN_SCHEMA", spec, withCycle({ expectedRed: { testId: "", reason: "missing" } }));
  rejects("DESIGN_PLAN_SCHEMA", spec, withCycle({ expectedRed: { testId: "test", reason: " ".repeat(501) } }));
  assert.doesNotThrow(() =>
    validate(
      spec,
      plan({
        ...contract,
        environment: "prepare",
        cycles: [
          { ...cycle, criteria: ["AC1"] },
          {
            ...cycle,
            id: "second",
            criteria: ["AC2"],
            feature: ["uv", "run", "--locked", "pytest", "tests/test_other.py"],
          },
        ],
      }),
    ),
  );
});

test("does not accept hidden criteria or ambiguous JSON keys", () => {
  rejects("DESIGN_CRITERIA_EMPTY", `# Spec\n${status}\n\n    - AC1: code example\n`);
  rejects("DESIGN_HTML_COMMENT", `# Spec\n${status}\n<!--\n- AC1: hidden\n-->\n`);
  rejects("DESIGN_PLAN_DUPLICATE_KEY", spec, plan().replace('"version":1', '"version":2,"version":1'));
  rejects("DESIGN_PLAN_DUPLICATE_KEY", spec, plan().replace('"testId":', '"testId":"other","test\\u0049d":'));
  assert.doesNotThrow(() =>
    validate(
      spec,
      plan({ ...contract, cycles: [{ ...cycle, expectedRed: { testId: "test", reason: 'Expected {"example": 1}' } }] }),
    ),
  );
});

test("accepts the supported portable Python runner forms and rejects invalid argv", () => {
  for (const command of [
    ["pytest"],
    ["py.test"],
    ["python3", "-m", "pytest"],
    ["python", "-m", "unittest"],
    ["uv", "run", "--locked", "python", "-m", "unittest"],
  ])
    assert.doesNotThrow(() => validate(spec, plan({ ...contract, cycles: [{ ...cycle, feature: command }] })));
  for (const command of [
    ["python", "-m", "unrelated"],
    ["uv", "run", "pytest"],
    ["uv", "run", "--locked", "bash"],
    ["pytest", "bad\0arg"],
    ["pytest", 1],
    "python -m pytest",
  ])
    rejects("DESIGN_PLAN_SCHEMA", spec, plan({ ...contract, cycles: [{ ...cycle, feature: command }] }));
  rejects("DESIGN_PLAN_SCHEMA", spec, plan(null));
  rejects("DESIGN_PLAN_SCHEMA", spec, plan({ ...contract, cycles: null }));
  rejects("DESIGN_PLAN_SCHEMA", spec, plan({ ...contract, cycles: [{ ...cycle, criteria: ["AC0"] }] }));
  rejects(
    "DESIGN_PLAN_SCHEMA",
    spec,
    plan({ ...contract, cycles: [{ ...cycle, expectedRed: { testId: "test", reason: "a".repeat(501) } }] }),
  );
});

test("semantic validation requires a concrete correction for REJECT and no findings for PASS or EXCEPTION", () => {
  const finding = { reference: "AC1", description: "Behavior is missing", correction: "Cover AC1 in the Plan" };
  const result = { verdict: "reject", summary: "One mismatch", findings: [finding] };
  assert.deepEqual(validateDesignResult(result), result);
  for (const value of [
    "pass",
    { ...result, verdict: "pass" },
    { ...result, verdict: "exception" },
    { ...result, findings: [] },
    { ...result, findings: [{ ...finding, reference: " " }] },
    { ...result, findings: [{ ...finding, correction: "" }] },
    { ...result, unknown: true },
  ]) {
    assert.throws(() => validateDesignResult(value), { code: "DESIGN_VALIDATION_SUBMISSION" });
  }
});
