import type { TddOperation } from "../../../src/core/tdd.ts";
import { observedResult } from "./test-evidence-fixture.ts";
export const cycle = {
  id: "value",
  criteria: ["AC1"],
  feature: ["python", "-m", "pytest"],
  regression: ["python", "-m", "pytest"],
  expectedRed: { testId: "test_example.py::test_value", reason: "expected failure" },
};
export const contract = {
  projectId: "project",
  taskId: "task",
  approvalRevisionId: "rev",
  cycles: [cycle],
  criteria: ["AC1"],
};
export function completedPlan(cycleId = "value", testId = cycle.expectedRed.testId): TddOperation[] {
  return (["red", "green", "refactor"] as const).flatMap((stage) =>
    (["feature", "regression"] as const).map((scope) => {
      const id = `${cycleId}-${stage}-${scope}`;
      const result = observedResult(
        {
          command: cycle[scope],
          exitCode: stage === "red" ? 1 : 0,
          signal: null,
          stdout: "",
          stderr: "",
          outputSha256: "a".repeat(64),
          outputExcerpt: "",
          termination: "exit",
          durationMs: 1,
        },
        {
          projectId: "project",
          taskId: "task",
          approvalRevisionId: "rev",
          runId: id,
          fingerprint: "tree",
          cycleId,
          stage,
        },
        "/project",
        ["test_example.py"],
        testId,
      );
      return {
        id,
        projectId: "project",
        taskId: "task",
        approvalRevisionId: "rev",
        cycleId,
        stage,
        scope,
        expectedFailure: cycle.expectedRed.reason,
        expectedTestId: testId,
        command: cycle[scope],
        ownerId: "owner",
        ownerPid: 1,
        status: "completed" as const,
        fingerprintBefore: "tree",
        fingerprintAfter: "tree",
        startedAt: "now",
        completedAt: "now",
        result,
      };
    }),
  );
}

export const planDocument =
  "# Plan\n```agentic-plan\n" +
  JSON.stringify({
    version: 1,
    environment: "inspect",
    qualityGates: ["FAST", "VERIFY", "FULL"],
    stages: {
      red: { feature: 1, regression: 1 },
      green: { feature: 0, regression: 0 },
      refactor: { feature: 0, regression: 0 },
    },
    cycles: [{ ...cycle, criteria: ["AC1", "AC2"] }],
  }) +
  "\n```\n";
