import { join } from "node:path";
import type { ProcessExecution } from "../../../src/core/tdd.ts";
import { type TestEvidence, type TestRunBinding, testEvidenceDigest } from "../../../src/core/test-evidence.ts";

/** Explicit test double for service/repository tests; real framework coverage lives in test-evidence.test.ts. */
export function observedResult(
  result: ProcessExecution,
  binding: TestRunBinding,
  root: string,
  files = ["test_example.py"],
  id = "test_example.py::test_value",
): ProcessExecution & { testEvidence: TestEvidence } {
  const failed = result.exitCode !== 0;
  const content: Omit<TestEvidence, "sha256"> = {
    binding,
    root,
    files,
    originalCommand: result.command,
    command: result.command,
    executedCommand: ["python", "bridge.py"],
    process: {
      exitCode: result.exitCode,
      signal: result.signal,
      termination: result.termination,
      outputSha256: result.outputSha256,
    },
    report: {
      version: 1,
      runId: `attempt-${binding.runId}`,
      framework: "pytest",
      completed: true,
      exitCode: result.exitCode,
      collected: files.map((file, index) => ({ id: index === 0 ? id : `${file}::test_value`, file: join(root, file) })),
      tests: files.map((file, index) => ({
        id: index === 0 ? id : `${file}::test_value`,
        file: join(root, file),
        status: failed ? "failed" : "passed",
        events: [
          {
            phase: "call",
            outcome: failed ? "failed" : "passed",
            subtestId: null,
            exception: failed
              ? { type: "builtins.AssertionError", message: "expected failure", assertion: true }
              : null,
          },
        ],
      })),
      errors: result.stderr.includes("errors=1")
        ? [{ phase: "discovery", type: "ImportError", message: "import error", assertion: false }]
        : [],
    },
  };
  return { ...result, testEvidence: { ...content, sha256: testEvidenceDigest(content) } };
}
