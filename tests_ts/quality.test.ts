import assert from "node:assert/strict";
import test from "node:test";
import { WorkflowError } from "../src/core/errors.ts";
import {
  type QualityContext,
  type QualityProfile,
  type QualityRepository,
  type QualityRun,
  QualityService,
  type QualityServiceOptions,
} from "../src/core/quality.ts";
import type { ProcessExecution, ProcessExecutionOptions, ProcessExecutorContract } from "../src/core/tdd.ts";
import { renderQuality } from "../src/infrastructure/workflow-output.ts";
import { observedResult } from "../tests/fixtures/foundation-runtime/test-evidence-fixture.ts";

const CONTEXT: QualityContext = {
  taskId: "quality-a",
  approvalRevisionId: "revision-1",
  specSha256: "a".repeat(64),
  planSha256: "b".repeat(64),
};

class MemoryQualityRepository implements QualityRepository {
  readonly runs: QualityRun[] = [];

  reserve(run: QualityRun): void {
    this.runs.push(structuredClone(run));
  }

  finish(run: QualityRun): void {
    const index = this.runs.findIndex(({ id }) => id === run.id);
    if (index < 0) throw new WorkflowError("QUALITY_RESERVATION_LOST", "lost");
    this.runs[index] = structuredClone(run);
  }

  latest(projectId: string, level: "fast"): QualityRun | undefined {
    return this.runs.findLast((run) => run.projectId === projectId && run.level === level);
  }
}

class FakeExecutor implements ProcessExecutorContract {
  readonly commands: string[][] = [];
  failAt = -1;
  termination: ProcessExecution["termination"] = "exit";
  error?: WorkflowError;

  async execute(command: readonly string[], options: ProcessExecutionOptions): Promise<ProcessExecution> {
    const index = this.commands.push([...command]) - 1;
    if (this.error) throw this.error;
    const result: ProcessExecution = {
      command: [...command],
      exitCode: index === this.failAt ? 1 : this.termination === "exit" ? 0 : null,
      signal: null,
      stdout: "",
      stderr: index === this.failAt ? "failed" : "",
      outputSha256: String(index).padStart(64, "0"),
      outputExcerpt: index === this.failAt ? "failed" : "",
      termination: this.termination,
      durationMs: 1,
    };
    return options.testRun ? observedResult(result, options.testRun, options.cwd, ["tests/test_example.py"]) : result;
  }
}

const profile: QualityProfile = {
  async prepareFast() {
    return {
      sources: ["src/example.py"],
      tests: ["tests/test_example.py"],
      commands: [
        { kind: "tool", tool: "python", command: ["python", "--version"] },
        { kind: "tool", tool: "ruff", command: ["python", "-m", "ruff", "--version"] },
        { kind: "tool", tool: "mypy", command: ["python", "-m", "mypy", "--version"] },
        { kind: "tool", tool: "pytest", command: ["python", "-m", "pytest", "--version"] },
        { kind: "check", tool: "ruff-check", command: ["python", "-m", "ruff", "check"] },
        { kind: "check", tool: "ruff-format", command: ["python", "-m", "ruff", "format", "--check"] },
        { kind: "check", tool: "mypy", command: ["python", "-m", "mypy"] },
        { kind: "check", tool: "pytest", command: ["python", "-m", "pytest"] },
      ],
    };
  },
  assertFastPlan(plan) {
    assert.equal(plan.commands.length, 8);
  },
  assertFastEvidence() {},
};

function fixture(selectedProfile: QualityProfile = profile, onFailed?: QualityServiceOptions["onFailed"]) {
  const repository = new MemoryQualityRepository();
  const executor = new FakeExecutor();
  let context = structuredClone(CONTEXT);
  let fingerprint = "c".repeat(64);
  let id = 0;
  const service = new QualityService({
    project: { id: "0123456789abcdef0123", root: "/work/project" },
    repository,
    ...(onFailed ? { onFailed } : {}),
    profile: selectedProfile,
    executor,
    activeContext: () => structuredClone(context),
    fingerprint: async () => fingerprint,
    runId: () => `run-${++id}`,
    now: () => "2026-11-23T10:00:00.000Z",
    ownerId: "owner",
    ownerPid: 42,
  });
  return {
    service,
    repository,
    executor,
    setContext(value: QualityContext) {
      context = structuredClone(value);
    },
    setFingerprint(value: string) {
      fingerprint = value;
    },
  };
}

test("FAST rejects an empty profile plan without invoking the executor", async () => {
  const f = fixture({
    async prepareFast() {
      return { sources: ["app.py"], tests: ["test_app.py"], commands: [] };
    },
    assertFastPlan() {},
    assertFastEvidence() {},
  });

  await assert.rejects(
    f.service.runFast(),
    (error: unknown) => error instanceof WorkflowError && error.code === "INVALID_QUALITY_PLAN",
  );
  assert.equal(f.executor.commands.length, 0);
  assert.equal(f.repository.runs.at(-1)?.status, "failed");
});

test("ready FAST rejects an empty or contradictory persisted command journal", async () => {
  const f = fixture();
  await f.service.runFast();
  const persisted = f.repository.runs.at(-1);
  assert.ok(persisted);
  persisted.commands = [];
  await assert.rejects(
    f.service.readyFast(),
    (error: unknown) => error instanceof WorkflowError && error.code === "INVALID_FAST_RECEIPT",
  );

  persisted.commands = [
    {
      kind: "tool",
      tool: "python",
      command: ["python", "--version"],
      exitCode: 1,
      signal: null,
      termination: "exit",
      outputSha256: "0".repeat(64),
      outputExcerpt: "failed",
      durationMs: 1,
    },
  ];
  await assert.rejects(
    f.service.readyFast(),
    (error: unknown) => error instanceof WorkflowError && error.code === "INVALID_FAST_RECEIPT",
  );
});

test("FAST runs versions and checks in the required order and publishes not_run wheel state", async () => {
  const f = fixture();
  const receipt = await f.service.runFast();
  assert.deepEqual(
    f.executor.commands.map((command) => command.slice(-2).join(" ")),
    [
      "python --version",
      "ruff --version",
      "mypy --version",
      "pytest --version",
      "ruff check",
      "format --check",
      "-m mypy",
      "-m pytest",
    ],
  );
  assert.equal(receipt.status, "passed");
  assert.deepEqual(receipt.wheel, {
    applicable: null,
    status: "not_run",
    reason: "FAST does not run wheel verification",
  });
  assert.equal((await f.service.readyFast()).id, receipt.id);
});

test("every failed tool or check is journaled and cannot publish a successful receipt", async () => {
  for (let index = 0; index < 8; index += 1) {
    const f = fixture();
    f.executor.failAt = index;
    await assert.rejects(
      f.service.runFast(),
      (error: unknown) =>
        error instanceof WorkflowError && error.code === (index < 4 ? "MISSING_QUALITY_TOOL" : "QUALITY_CHECK_FAILED"),
    );
    assert.equal(f.repository.runs.at(-1)?.status, "failed");
    assert.equal(f.repository.runs.at(-1)?.commands.length, index + 1);
    await assert.rejects(f.service.readyFast(), /did not pass/u);
  }
});

test("exit-zero FAST probe rejection reports safe live diagnostics and preserves audit evidence", async () => {
  const code = "INVALID_QUALITY_TOOL_OUTPUT";
  let report = "";
  const f = fixture(
    {
      ...profile,
      assertFastEvidence() {
        throw new WorkflowError(code, "Probe output was rejected");
      },
    },
    async (run, failure) => {
      report = renderQuality(run, "gate", failure);
    },
  );
  const execute = f.executor.execute.bind(f.executor);
  f.executor.execute = async (command, options) => {
    const result = await execute(command, options);
    const stdout = `token=${"z".repeat(4100)}\nFixture invalid tool version`;
    return { ...result, stdout, outputExcerpt: stdout.slice(-4000) };
  };
  await assert.rejects(f.service.runFast(), { code });
  assert.match(report, /QUALITY GATE FAST: FAILED/u);
  assert.match(report, /python \(availability\) — FAILED \(exit 0\)/u);
  assert.match(report, /token=\[REDACTED\]\n {2}Fixture invalid tool version/u);
  assert.ok(!report.includes("z".repeat(10)));
  assert.match(report, new RegExp(code, "u"));
  const audit = f.repository.runs.at(-1);
  assert.equal(audit?.status, "failed");
  const record = audit?.commands[0];
  assert.equal(record?.exitCode, 0);
  assert.equal(record?.outputExcerpt.length, 4000);
  assert.ok(record?.outputExcerpt.startsWith("z"));
});

test("timeout and cancellation remain failed audit runs", async () => {
  for (const [termination, code] of [
    ["timeout", "QUALITY_COMMAND_TIMEOUT"],
    ["cancelled", "QUALITY_COMMAND_CANCELLED"],
  ] as const) {
    let report = "";
    const f = fixture(profile, async (run, failure) => {
      report = renderQuality(run, "gate", failure);
    });
    f.executor.termination = termination;
    await assert.rejects(
      f.service.runFast(),
      (error: unknown) => error instanceof WorkflowError && error.code === code,
    );
    assert.equal(f.repository.runs.at(-1)?.status, "failed");
    assert.ok(report.includes(`python (availability) — ${termination}`));
    assert.ok(report.includes(code));
  }
});

test("task, approval, or fingerprint changes during FAST prevent PASS", async () => {
  for (const mutation of ["task", "approval", "fingerprint"] as const) {
    const f = fixture();
    const originalExecute = f.executor.execute.bind(f.executor);
    f.executor.execute = async (command, options) => {
      const result = await originalExecute(command, options);
      if (f.executor.commands.length === 8) {
        if (mutation === "task") f.setContext({ ...CONTEXT, taskId: "quality-b" });
        if (mutation === "approval") f.setContext({ ...CONTEXT, approvalRevisionId: "revision-2" });
        if (mutation === "fingerprint") f.setFingerprint("d".repeat(64));
      }
      return result;
    };
    await assert.rejects(
      f.service.runFast(),
      (error: unknown) => error instanceof WorkflowError && error.code === `QUALITY_${mutation.toUpperCase()}_CHANGED`,
    );
    assert.equal(f.repository.runs.at(-1)?.status, "failed");
  }
});

test("repeated runs own isolated journals and stale receipts are rejected", async () => {
  const f = fixture();
  const first = await f.service.runFast();
  const second = await f.service.runFast();
  assert.notEqual(first.id, second.id);
  assert.equal(first.commands.length, 8);
  assert.equal(second.commands.length, 8);
  f.setFingerprint("e".repeat(64));
  await assert.rejects(
    f.service.readyFast(),
    (error: unknown) => error instanceof WorkflowError && error.code === "STALE_FAST_RECEIPT",
  );
});

test("FAST cancellation between commands stops the journal before the next command", async () => {
  const f = fixture();
  const controller = new AbortController();
  const execute = f.executor.execute.bind(f.executor);
  f.executor.execute = async (command, options) => {
    const result = await execute(command, options);
    controller.abort();
    return result;
  };
  await assert.rejects(f.service.runFast(controller.signal));
  assert.equal(f.executor.commands.length, 1);
  assert.equal(f.repository.runs.at(-1)?.status, "failed");
});

test("FAST cancellation at the last evidence validation cannot publish PASS", async () => {
  const controller = new AbortController();
  const f = fixture({
    ...profile,
    assertFastEvidence(_plan, commands) {
      if (commands.length === 8) controller.abort();
    },
  });
  await assert.rejects(f.service.runFast(controller.signal));
  assert.equal(f.repository.runs.at(-1)?.status, "failed");
});

test("a committed Quality success remains successful if cancellation follows the write", async () => {
  const f = fixture();
  const controller = new AbortController();
  const finish = f.repository.finish.bind(f.repository);
  f.repository.finish = (run) => {
    finish(run);
    controller.abort();
  };
  assert.equal((await f.service.runFast(controller.signal)).status, "passed");
  assert.equal(f.repository.runs.at(-1)?.status, "passed");
});

test("pre-cancelled Quality does not reserve or execute", async () => {
  const f = fixture();
  await assert.rejects(f.service.runFast(AbortSignal.abort()));
  assert.equal(f.repository.runs.length, 0);
  assert.equal(f.executor.commands.length, 0);
});

test("FAST retains its reservation when process cleanup is unconfirmed", async () => {
  const error = new WorkflowError("PROCESS_GROUP_OWNERSHIP_UNCERTAIN", "Cleanup could not be confirmed");
  const f = fixture();
  f.executor.error = error;
  await assert.rejects(f.service.runFast(), (actual) => actual === error);
  assert.equal(f.executor.commands.length, 1);
  const pending = f.repository.latest("0123456789abcdef0123", "fast");
  assert.equal(pending?.status, "pending");
  assert.equal(pending?.completedAt, null);
  assert.deepEqual(pending?.commands, []);
  await assert.rejects(f.service.readyFast(), { code: "FAILED_FAST_RECEIPT" });
});
