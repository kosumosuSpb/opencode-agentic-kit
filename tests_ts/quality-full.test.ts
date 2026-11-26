import assert from "node:assert/strict";
import test from "node:test";
import { WorkflowError } from "../src/core/errors.ts";
import {
  type QualityContext,
  type QualityFullEvidence,
  type QualityLevel,
  type QualityProfile,
  type QualityRepository,
  type QualityRun,
  QualityService,
} from "../src/core/quality.ts";
import type { ProcessExecution, ProcessExecutionOptions, ProcessExecutorContract } from "../src/core/tdd.ts";
import { observedResult } from "../tests/fixtures/foundation-runtime/test-evidence-fixture.ts";

const context: QualityContext = {
  taskId: "full-task",
  approvalRevisionId: "revision-1",
  specSha256: "a".repeat(64),
  planSha256: "b".repeat(64),
};

const steps = [
  ["tool", "python"],
  ["tool", "ruff"],
  ["tool", "mypy"],
  ["tool", "pytest"],
  ["tool", "coverage"],
  ["tool", "crapper"],
  ["tool", "dryer"],
  ["tool", "mutator"],
  ["check", "ruff-check"],
  ["check", "ruff-format"],
  ["check", "mypy"],
  ["check", "pytest-coverage"],
  ["check", "coverage-lcov"],
  ["check", "coverage-validate"],
  ["check", "crapper"],
  ["check", "dryer"],
  ["check", "mutator"],
  ["check", "wheel-applicability"],
] as const;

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

function fullEvidence(runId: string, fingerprint: string): QualityFullEvidence {
  return {
    coverage: {
      status: "verified",
      runId,
      fingerprint,
      artifact: "target/coverage/python/runs/evidence/lcov.info",
      sha256: "1".repeat(64),
      sources: ["src/example.py"],
      sourceRecords: 1,
      lineRecords: 1,
    },
    crapper: { status: "passed", threshold: 10, outputSha256: "2".repeat(64) },
    dryer: { status: "passed", threshold: 0.8, outputSha256: "3".repeat(64) },
    mutation: {
      status: "verified",
      runId,
      coverageRunId: runId,
      coverageSha256: "1".repeat(64),
      command: ["mutator"],
      exitCode: 0,
      termination: "exit",
      outputSha256: "4".repeat(64),
      processed: 2,
      killed: 2,
      survived: 0,
      uncovered: 1,
      score: 1,
      policy: "all_executed_killed",
    },
    wheel: { applicable: false, status: "not_applicable", reason: "no packaging metadata" },
  };
}

function fixture(executor: ProcessExecutorContract = new Executor()) {
  const repository = new Repository();
  let run = 0;
  const profile: QualityProfile = {
    async prepareFast() {
      throw new Error("not used");
    },
    assertFastPlan() {},
    assertFastEvidence() {},
    async prepareVerify() {
      throw new Error("not reached without a VERIFY receipt");
    },
    assertVerifyEvidence() {},
    async prepareFull(binding) {
      const result = fullEvidence(binding.runId, binding.fingerprint);
      return {
        sources: ["src/example.py"],
        tests: ["tests/test_example.py"],
        async executeFull(journal) {
          for (const [kind, tool] of steps) await journal.run({ kind, tool, command: [tool] });
          return structuredClone(result);
        },
        snapshot: () => structuredClone(result),
      };
    },
    assertFullEvidence(_plan, receipt) {
      assert.equal(receipt.commands.length, steps.length);
    },
  };
  return {
    repository,
    profile,
    service: new QualityService({
      project: { id: "0123456789abcdef0123", root: "/work/project" },
      repository,
      profile,
      executor,
      activeContext: () => structuredClone(context),
      fingerprint: async () => "c".repeat(64),
      runId: () => `full-${++run}`,
      now: () => "2026-11-24T12:00:00.000Z",
      ownerId: "owner",
      ownerPid: 42,
    }),
  };
}

test("FULL publishes independent mutation evidence and readiness", async () => {
  const f = fixture();
  const receipt = await f.service.runFull();

  assert.equal(receipt.level, "full");
  assert.equal(receipt.mutation?.processed, 2);
  assert.equal((await f.service.readyFull()).id, receipt.id);
  await assert.rejects(f.service.readyVerify(), /Run \/gate verify first/u);
});

test("FULL readiness rejects missing, foreign, or contradictory mutation evidence", async () => {
  for (const corruption of ["missing", "foreign", "counts", "score"] as const) {
    const f = fixture();
    await f.service.runFull();
    const receipt = f.repository.runs.at(-1);
    assert.ok(receipt);
    if (corruption === "missing") receipt.mutation = null;
    if (corruption === "foreign" && receipt.mutation) receipt.mutation.coverageRunId = "other-run";
    if (corruption === "counts" && receipt.mutation) receipt.mutation.processed = 3;
    if (corruption === "score" && receipt.mutation) receipt.mutation.score = 0.5;

    await assert.rejects(
      f.service.readyFull(),
      (error: unknown) => error instanceof WorkflowError && error.code === "INVALID_FULL_RECEIPT",
    );
  }
});

test("latest failed FULL invalidates an older successful FULL only", async () => {
  const f = fixture();
  const passed = await f.service.runFull();
  f.repository.runs.push({ ...structuredClone(passed), id: "failed-full", status: "failed", failure: "mutation" });

  await assert.rejects(
    f.service.readyFull(),
    (error: unknown) => error instanceof WorkflowError && error.code === "FAILED_FULL_RECEIPT",
  );
});

test("FULL rechecks cancellation after asynchronous evidence validation", async () => {
  const f = fixture();
  const controller = new AbortController();
  const validate = f.profile.assertFullEvidence;
  f.profile.assertFullEvidence = async (plan, run) => {
    await validate?.call(f.profile, plan, run);
    controller.abort();
  };
  await assert.rejects(f.service.runFull(controller.signal));
  assert.equal(f.repository.runs.at(-1)?.status, "failed");
});

test("FULL retains its reservation when process cleanup is unconfirmed", async () => {
  const error = new WorkflowError("PROCESS_GROUP_CLEANUP_FAILED", "Cleanup could not be confirmed");
  let calls = 0;
  const f = fixture({
    async execute() {
      calls++;
      throw error;
    },
  });
  await assert.rejects(f.service.runFull(), (actual) => actual === error);
  assert.equal(calls, 1);
  const pending = f.repository.latest("0123456789abcdef0123", "full");
  assert.equal(pending?.status, "pending");
  assert.equal(pending?.completedAt, null);
  assert.deepEqual(pending?.commands, []);
  await assert.rejects(f.service.readyFull(), { code: "FAILED_FULL_RECEIPT" });
});
