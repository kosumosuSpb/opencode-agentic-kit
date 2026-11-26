import assert from "node:assert/strict";
import test from "node:test";
import { type CurrentCheck, type CurrentCheckRepository, CurrentCheckService } from "../src/core/current-checks.ts";
import { WorkflowError } from "../src/core/errors.ts";
import type { ProcessExecutionOptions, TddEvidenceView } from "../src/core/tdd.ts";
import { completedPlan, contract, cycle } from "../tests/fixtures/foundation-runtime/tdd-plan-fixture.ts";
import { observedResult } from "../tests/fixtures/foundation-runtime/test-evidence-fixture.ts";

function fixture() {
  const records: CurrentCheck[] = [];
  const state = {
    contract: structuredClone(contract),
    fingerprint: "tree",
    tdd: { completed: completedPlan(), audit: [] } as TddEvidenceView,
    calls: 0,
    fails: false,
    duringRun: () => {},
  };
  const repository: CurrentCheckRepository = {
    history: (taskId, revision) =>
      records.filter((c) => c.binding.taskId === taskId && c.binding.approvalRevisionId === revision),
    reserve(check, guard) {
      guard();
      records.push(structuredClone(check));
    },
    finish(check, guard) {
      guard();
      records[records.findIndex((c) => c.binding.runId === check.binding.runId)] = structuredClone(check);
    },
  };
  const options = {
    project: { id: "project", root: "/project" },
    repository,
    contract: () => state.contract,
    tddEvidence: () => state.tdd,
    fingerprint: async () => state.fingerprint,
    resolveCommand: async (command: readonly string[]) => [...command],
    executor: {
      async execute(command: readonly string[], options: ProcessExecutionOptions) {
        state.calls++;
        state.duringRun();
        assert(options.testRun);
        return observedResult(
          {
            command: [...command],
            exitCode: state.fails ? 1 : 0,
            signal: null,
            termination: "exit",
            stdout: "FULL_REFRESH_STDOUT",
            stderr: "FULL_REFRESH_STDERR",
            outputSha256: "a".repeat(64),
            outputExcerpt: `${"x".repeat(5000)}bounded tail`,
            durationMs: 1,
          },
          options.testRun,
          options.cwd,
        );
      },
    },
  };
  return { state, records, options, service: new CurrentCheckService(options) };
}

test("completed TDD survives stale evidence and fresh current checks, deduplicated and reusable after restart", async () => {
  const f = fixture();
  const history = JSON.stringify(f.state.tdd);
  await f.service.ensure();
  assert.equal(f.state.calls, 0);
  f.state.fingerprint = "changed";
  assert.throws(() => f.service.ready("changed"), { code: "CURRENT_CHECK_REQUIRED" });
  await f.service.ensure();
  assert.equal(f.state.calls, 1);
  assert.equal(f.service.ready("changed").length, 1);
  await new CurrentCheckService(f.options).ensure();
  assert.equal(f.state.calls, 1);
  assert.equal(JSON.stringify(f.state.tdd), history);
  f.state.fingerprint = "environment-revision";
  await f.service.ensure();
  assert.equal(f.state.calls, 2);
});

test("failed refresh blocks readiness and preserves history", async () => {
  const f = fixture();
  const history = JSON.stringify(f.state.tdd);
  f.state.fingerprint = "changed";
  f.state.fails = true;
  await assert.rejects(f.service.ensure(), { code: "INVALID_TEST_EVIDENCE" });
  assert.equal(f.records[0]?.status, "failed");
  assert.throws(() => f.service.ready("changed"), { code: "CURRENT_CHECK_REQUIRED" });
  assert.equal(JSON.stringify(f.state.tdd), history);
  f.state.fails = false;
  await f.service.ensure();
  assert.equal(f.records.at(-1)?.status, "passed");
});

test("incomplete history blocks refresh before tests; approval, task and fingerprint races cannot publish", async () => {
  const f = fixture();
  f.state.tdd.completed = [];
  await assert.rejects(f.service.ensure(), { code: "TDD_INCOMPLETE" });
  assert.equal(f.state.calls, 0);
  for (const field of ["taskId", "approvalRevisionId", "fingerprint"] as const) {
    const f = fixture();
    f.state.fingerprint = "changed";
    f.state.duringRun = () => {
      if (field === "fingerprint") f.state.fingerprint = "new";
      else f.state.contract = { ...f.state.contract, [field]: "new" };
    };
    await assert.rejects(f.service.ensure());
    assert.equal(f.records[0]?.status, "failed");
  }
});

test("current proof rejects corrupt or foreign persisted records and missing required test identity", async () => {
  for (const field of ["projectId", "digest", "testId"] as const) {
    const f = fixture();
    f.state.fingerprint = "changed";
    await f.service.ensure();
    const record = f.records[0];
    assert(record);
    assert(record.result?.testEvidence);
    if (field === "projectId") record.binding.projectId = "foreign";
    else if (field === "digest") record.result.testEvidence.sha256 = "corrupt";
    else {
      const selected = record.result.testEvidence.report.tests[0];
      assert(selected);
      selected.id = "other";
    }
    assert.throws(() => f.service.ready("changed"));
  }
});

test("a shared command must prove every approved test identity before deduplication", async () => {
  const f = fixture();
  const otherId = "test_other.py::test_value";
  f.state.contract.cycles.push({ ...cycle, id: "other", expectedRed: { ...cycle.expectedRed, testId: otherId } });
  f.state.tdd.completed.push(...completedPlan("other", otherId));
  await assert.rejects(f.service.ensure(), { code: "INVALID_TEST_EVIDENCE" });
  const execute = f.options.executor.execute;
  f.options.executor.execute = async (command, options) => {
    const result = await execute(command, options);
    assert(options.testRun);
    return observedResult(result, options.testRun, options.cwd, ["test_example.py", "test_other.py"]);
  };
  await f.service.ensure();
  assert.equal(f.state.calls, 2);
  await f.service.ensure();
  assert.equal(f.state.calls, 2);
});

test("failed or pending current operations supersede historical passing proof at the same fingerprint", () => {
  for (const status of ["failed", "pending"] as const) {
    const f = fixture();
    f.records.push({
      binding: {
        projectId: "project",
        taskId: "task",
        approvalRevisionId: "rev",
        runId: "later-attempt",
        fingerprint: "tree",
      },
      ownerPid: process.pid,
      originalCommand: cycle.feature,
      status,
      result: null,
      failure: status === "failed" ? "failed" : null,
    });
    assert.throws(() => f.service.ready("tree"), { code: "CURRENT_CHECK_REQUIRED" });
  }
});

test("successful and failed refresh records retain only bounded process evidence", async () => {
  for (const fails of [false, true]) {
    const f = fixture();
    f.state.fingerprint = "changed";
    f.state.fails = fails;
    if (fails) await assert.rejects(f.service.ensure(), { code: "INVALID_TEST_EVIDENCE" });
    else await f.service.ensure();

    const record = f.records[0];
    assert(record?.result);
    assert.equal(record.status, fails ? "failed" : "passed");
    assert.equal(Object.hasOwn(record.result, "stdout"), false);
    assert.equal(Object.hasOwn(record.result, "stderr"), false);
    assert.equal(record.result.outputSha256, "a".repeat(64));
    assert.equal(record.result.outputExcerpt, `${"x".repeat(5000)}bounded tail`.slice(-4000));
    assert.equal(record.result.testEvidence?.report.tests[0]?.status, fails ? "failed" : "passed");

    if (!fails) {
      const restarted = new CurrentCheckService(f.options);
      await restarted.ensure();
      assert.deepEqual(restarted.ready("changed")[0]?.result, record.result);
      assert.equal(f.state.calls, 1);
    }
  }
});

test("current checks recheck cancellation after the final asynchronous fingerprint", async () => {
  const f = fixture();
  const controller = new AbortController();
  f.state.fingerprint = "changed";
  f.options.fingerprint = async () => {
    if (f.state.calls) controller.abort();
    return f.state.fingerprint;
  };
  await assert.rejects(f.service.ensure(controller.signal));
  assert.equal(f.records.at(-1)?.status, "failed");
});

test("current checks retain their reservation and stop refreshing after unconfirmed cleanup", async () => {
  const f = fixture();
  f.state.fingerprint = "changed";
  const error = new WorkflowError("PROCESS_GROUP_TERMINATION_FAILED", "Cleanup could not be confirmed");
  f.state.duringRun = () => {
    throw error;
  };
  await assert.rejects(f.service.ensure(), (actual) => actual === error);
  assert.equal(f.state.calls, 1);
  assert.deepEqual(
    f.records.map(({ status, result, failure }) => ({ status, result, failure })),
    [{ status: "pending", result: null, failure: null }],
  );
  assert.throws(() => f.service.ready(f.state.fingerprint), { code: "CURRENT_CHECK_REQUIRED" });
});
