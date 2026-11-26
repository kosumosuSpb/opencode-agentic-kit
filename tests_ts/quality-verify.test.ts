import assert from "node:assert/strict";
import test from "node:test";
import { WorkflowError } from "../src/core/errors.ts";
import {
  type QualityContext,
  type QualityLevel,
  type QualityProfile,
  type QualityRepository,
  type QualityRun,
  QualityService,
  type QualityVerifyEvidence,
} from "../src/core/quality.ts";
import type { ProcessExecution, ProcessExecutionOptions, ProcessExecutorContract } from "../src/core/tdd.ts";
import { observedResult } from "../tests/fixtures/foundation-runtime/test-evidence-fixture.ts";

const CONTEXT: QualityContext = {
  taskId: "verify-task",
  approvalRevisionId: "revision-1",
  specSha256: "a".repeat(64),
  planSha256: "b".repeat(64),
};

const VERIFY_STEPS = [
  ["tool", "python"],
  ["tool", "ruff"],
  ["tool", "mypy"],
  ["tool", "pytest"],
  ["tool", "coverage"],
  ["tool", "crapper"],
  ["tool", "dryer"],
  ["check", "ruff-check"],
  ["check", "ruff-format"],
  ["check", "mypy"],
  ["check", "pytest-coverage"],
  ["check", "coverage-lcov"],
  ["check", "coverage-validate"],
  ["check", "crapper"],
  ["check", "dryer"],
  ["check", "wheel-applicability"],
] as const;

function evidence(): QualityVerifyEvidence {
  return {
    coverage: {
      status: "verified",
      runId: "run-1",
      fingerprint: "c".repeat(64),
      artifact: "target/coverage/python/lcov.info",
      sha256: "1".repeat(64),
      sources: ["src/example.py"],
      sourceRecords: 1,
      lineRecords: 1,
    },
    crapper: { status: "passed", threshold: 10, outputSha256: "2".repeat(64) },
    dryer: { status: "passed", threshold: 0.8, outputSha256: "3".repeat(64) },
    wheel: {
      applicable: false,
      status: "not_applicable",
      reason: "no supported Python packaging metadata",
    },
  };
}

class Repository implements QualityRepository {
  readonly runs: QualityRun[] = [];

  reserve(run: QualityRun): void {
    this.runs.push(structuredClone(run));
  }

  finish(run: QualityRun): void {
    const index = this.runs.findIndex(({ id }) => id === run.id);
    assert.notEqual(index, -1);
    this.runs[index] = structuredClone(run);
  }

  latest(projectId: string, level: QualityLevel): QualityRun | undefined {
    return this.runs.findLast((run) => run.projectId === projectId && run.level === level);
  }
}

class Executor implements ProcessExecutorContract {
  async execute(command: readonly string[], options: ProcessExecutionOptions): Promise<ProcessExecution> {
    const result: ProcessExecution = {
      command: [...command],
      exitCode: 0,
      signal: null,
      stdout: "ok",
      stderr: "",
      outputSha256: "4".repeat(64),
      outputExcerpt: "ok",
      termination: "exit",
      durationMs: 1,
    };
    return options.testRun ? observedResult(result, options.testRun, options.cwd, ["tests/test_example.py"]) : result;
  }
}

function fixture(executor: ProcessExecutorContract = new Executor()) {
  const repository = new Repository();
  let fingerprint = "c".repeat(64);
  let context = structuredClone(CONTEXT);
  let id = 0;
  const profile: QualityProfile = {
    async prepareFast() {
      throw new Error("FAST is not used by this fixture");
    },
    assertFastPlan() {},
    assertFastEvidence() {},
    async prepareVerify(binding) {
      const current = evidence();
      current.coverage.runId = binding.runId;
      current.coverage.fingerprint = binding.fingerprint;
      return {
        sources: ["src/example.py"],
        tests: ["tests/test_example.py"],
        async execute(journal) {
          for (const [kind, tool] of VERIFY_STEPS) {
            await journal.run({ kind, tool, command: [tool] });
          }
          return structuredClone(current);
        },
        snapshot: () => ({ ...structuredClone(current), mutation: null }),
      };
    },
    assertVerifyEvidence(_plan, run) {
      assert.equal(run.commands.length, VERIFY_STEPS.length);
      for (const [index, [, command]] of VERIFY_STEPS.entries()) {
        if (run.commands[index]?.command.join("\0") !== command) {
          throw new WorkflowError("INVALID_VERIFY_RECEIPT", "VERIFY command argv differs");
        }
      }
    },
  };
  const service = new QualityService({
    project: { id: "0123456789abcdef0123", root: "/work/project" },
    repository,
    profile,
    executor,
    activeContext: () => structuredClone(context),
    fingerprint: async () => fingerprint,
    runId: () => `run-${++id}`,
    now: () => "2026-11-23T12:00:00.000Z",
    ownerId: "owner",
    ownerPid: 42,
  });
  return {
    service,
    profile,
    repository,
    setFingerprint(value: string) {
      fingerprint = value;
    },
    setContext(value: QualityContext) {
      context = structuredClone(value);
    },
  };
}

test("VERIFY is an independent current receipt with complete structured evidence", async () => {
  const f = fixture();
  const receipt = await f.service.runVerify();

  assert.equal(receipt.level, "verify");
  assert.equal(receipt.status, "passed");
  assert.equal(receipt.commands.length, VERIFY_STEPS.length);
  assert.equal(receipt.coverage?.status, "verified");
  assert.equal(receipt.crapper?.threshold, 10);
  assert.equal(receipt.dryer?.threshold, 0.8);
  assert.equal(receipt.wheel.status, "not_applicable");
  assert.equal((await f.service.readyVerify()).id, receipt.id);
  await assert.rejects(f.service.readyFast(), /Run \/gate fast first/u);
});

test("latest failed VERIFY invalidates an older successful VERIFY", async () => {
  const f = fixture();
  await f.service.runVerify();
  const latest = structuredClone(f.repository.runs.at(-1));
  assert.ok(latest);
  f.repository.runs.push({
    ...latest,
    id: "failed-later",
    status: "failed",
    failure: "QUALITY_CHECK_FAILED",
  });

  await assert.rejects(
    f.service.readyVerify(),
    (error: unknown) => error instanceof WorkflowError && error.code === "FAILED_VERIFY_RECEIPT",
  );
});

test("VERIFY readiness rejects missing commands, substituted argv, and tampered evidence", async () => {
  for (const corrupt of ["commands", "argv", "coverage", "wheel"] as const) {
    const f = fixture();
    await f.service.runVerify();
    const run = f.repository.runs.at(-1);
    assert.ok(run);
    if (corrupt === "commands") run.commands.splice(12, 1);
    if (corrupt === "argv") {
      const step = run.commands[7];
      assert.ok(step);
      step.command = ["/bin/true"];
    }
    if (corrupt === "coverage" && run.coverage) run.coverage.fingerprint = "d".repeat(64);
    if (corrupt === "wheel") run.wheel = { applicable: true, status: "verified", reason: "forged" };

    await assert.rejects(
      f.service.readyVerify(),
      (error: unknown) => error instanceof WorkflowError && error.code === "INVALID_VERIFY_RECEIPT",
    );
  }
});

test("VERIFY freshness is bound to task, Approval Revision, and fingerprint", async () => {
  for (const mutation of ["task", "approval", "fingerprint"] as const) {
    const f = fixture();
    await f.service.runVerify();
    if (mutation === "task") f.setContext({ ...CONTEXT, taskId: "other-task" });
    if (mutation === "approval") f.setContext({ ...CONTEXT, approvalRevisionId: "revision-2" });
    if (mutation === "fingerprint") f.setFingerprint("e".repeat(64));

    await assert.rejects(
      f.service.readyVerify(),
      (error: unknown) => error instanceof WorkflowError && error.code === "STALE_VERIFY_RECEIPT",
    );
  }
});

test("VERIFY rechecks cancellation after asynchronous evidence validation", async () => {
  const f = fixture();
  const controller = new AbortController();
  const validate = f.profile.assertVerifyEvidence;
  f.profile.assertVerifyEvidence = async (plan, run) => {
    await validate?.call(f.profile, plan, run);
    controller.abort();
  };
  await assert.rejects(f.service.runVerify(controller.signal));
  assert.equal(f.repository.runs.at(-1)?.status, "failed");
});

test("VERIFY retains its reservation when process cleanup is unconfirmed", async () => {
  const error = new WorkflowError("PROCESS_GROUP_TERMINATION_FAILED", "Cleanup could not be confirmed");
  let calls = 0;
  const f = fixture({
    async execute() {
      calls++;
      throw error;
    },
  });
  await assert.rejects(f.service.runVerify(), (actual) => actual === error);
  assert.equal(calls, 1);
  const pending = f.repository.latest("0123456789abcdef0123", "verify");
  assert.equal(pending?.status, "pending");
  assert.equal(pending?.completedAt, null);
  assert.deepEqual(pending?.commands, []);
  await assert.rejects(f.service.readyVerify(), { code: "FAILED_VERIFY_RECEIPT" });
});
