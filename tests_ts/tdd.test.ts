import assert from "node:assert/strict";
import { chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { WorkflowError } from "../src/core/errors.ts";
import {
  type ProcessExecution,
  type ProcessExecutorContract,
  TDDService,
  type TddOperation,
  type TddRepository,
} from "../src/core/tdd.ts";
import { parseTddCommand } from "../src/core/tdd-command.ts";
import { ProcessExecutor } from "../src/infrastructure/process-executor.ts";
import { PythonTestCommandProfile } from "../src/infrastructure/python-test-command.ts";

class MemoryTddRepository implements TddRepository {
  readonly operations: TddOperation[] = [];

  reserve(operation: TddOperation): void {
    const cycle = this.operations.filter(
      (item) =>
        item.taskId === operation.taskId &&
        item.approvalRevisionId === operation.approvalRevisionId &&
        item.cycleId === operation.cycleId,
    );
    if (cycle.some((item) => item.status === "pending")) {
      throw new WorkflowError("TDD_IN_PROGRESS", "cycle is reserved");
    }
    if (
      cycle.some(
        (item) => item.status === "completed" && item.stage === operation.stage && item.scope === operation.scope,
      )
    ) {
      throw new WorkflowError("TDD_SCOPE_DUPLICATE", "duplicate stage/scope");
    }
    const completed = cycle.filter((item) => item.status === "completed");
    const current = completed.at(-1)?.stage;
    if (completed.length === 0 && operation.stage !== "red") {
      throw new WorkflowError("TDD_ORDER", "first stage must be red");
    }
    if (current !== undefined) {
      const stages = ["red", "green", "refactor"] as const;
      const currentIndex = stages.indexOf(current);
      const targetIndex = stages.indexOf(operation.stage);
      const currentScopes = new Set(completed.filter((item) => item.stage === current).map((item) => item.scope));
      if (targetIndex !== currentIndex && !(targetIndex === currentIndex + 1 && currentScopes.has("feature"))) {
        throw new WorkflowError("TDD_ORDER", "invalid transition");
      }
    }
    this.operations.push(operation);
  }

  complete(id: string, result: ProcessExecution, fingerprintAfter: string, completedAt: string): void {
    const operation = this.operations.find((item) => item.id === id);
    assert(operation);
    operation.status = "completed";
    operation.result = result;
    operation.fingerprintAfter = fingerprintAfter;
    operation.completedAt = completedAt;
  }

  abort(id: string, reason: string, completedAt: string, result?: ProcessExecution, fingerprintAfter?: string): void {
    const operation = this.operations.find((item) => item.id === id);
    assert(operation);
    operation.status = "aborted";
    operation.failure = reason;
    operation.completedAt = completedAt;
    operation.result = result;
    operation.fingerprintAfter = fingerprintAfter ?? null;
  }

  history(taskId: string, approvalRevisionId: string): TddOperation[] {
    return this.operations.filter((item) => item.taskId === taskId && item.approvalRevisionId === approvalRevisionId);
  }
}

class FakeExecutor implements ProcessExecutorContract {
  result: ProcessExecution = {
    command: ["/project/.venv/bin/python", "-m", "pytest"],
    exitCode: 1,
    signal: null,
    stdout: "failed as expected\n",
    stderr: "",
    outputSha256: "a".repeat(64),
    outputExcerpt: "failed as expected\n",
    termination: "exit",
    durationMs: 4,
  };

  async execute(): Promise<ProcessExecution> {
    return this.result;
  }
}

function fixture() {
  const repository = new MemoryTddRepository();
  const executor = new FakeExecutor();
  let taskId = "task-a";
  let revisionId = "approval-a";
  let fingerprintValue = "fingerprint-a";
  let sequence = 0;
  const service = new TDDService({
    project: { id: "project-a", root: "/project" },
    repository,
    executor,
    resolveCommand: async (command) => [...command],
    activeContext: () => ({ taskId, approvalRevisionId: revisionId }),
    fingerprint: async () => fingerprintValue,
    operationId: () => `operation-${++sequence}`,
    now: () => "2026-11-22T10:00:00.000Z",
    ownerId: "owner-a",
    ownerPid: 123,
  });
  return {
    executor,
    repository,
    service,
    switchTask: () => (taskId = "task-b"),
    replaceApproval: () => (revisionId = "approval-b"),
    changeFingerprint: () => (fingerprintValue = "fingerprint-b"),
  };
}

test("TDD stages enforce RED feature before GREEN and REFACTOR while keeping scopes independent", async () => {
  const { executor, repository, service } = fixture();
  await assert.rejects(
    service.record({ cycleId: "math", stage: "green", scope: "feature", command: ["python", "-m", "pytest"] }),
    { code: "TDD_ORDER" },
  );
  await service.record({
    cycleId: "math",
    stage: "red",
    scope: "feature",
    expectedFailure: "missing add function",
    command: ["python", "-m", "pytest"],
  });
  await assert.rejects(
    service.record({
      cycleId: "math",
      stage: "red",
      scope: "feature",
      expectedFailure: "duplicate",
      command: ["python", "-m", "pytest"],
    }),
    { code: "TDD_SCOPE_DUPLICATE" },
  );
  await service.record({
    cycleId: "math",
    stage: "red",
    scope: "regression",
    expectedFailure: "suite contains the failure",
    command: ["python", "-m", "pytest"],
  });
  executor.result = { ...executor.result, exitCode: 0, stdout: "ok\n", outputExcerpt: "ok\n" };
  await service.record({ cycleId: "math", stage: "green", scope: "feature", command: ["python", "-m", "pytest"] });
  await service.record({ cycleId: "math", stage: "green", scope: "regression", command: ["python", "-m", "pytest"] });
  await service.record({ cycleId: "math", stage: "refactor", scope: "feature", command: ["python", "-m", "pytest"] });
  assert.deepEqual(
    repository
      .history("task-a", "approval-a")
      .filter((item) => item.status === "completed")
      .map(({ stage, scope }) => [stage, scope]),
    [
      ["red", "feature"],
      ["red", "regression"],
      ["green", "feature"],
      ["green", "regression"],
      ["refactor", "feature"],
    ],
  );
});

test("/tdd parser preserves quoted argv without shell interpretation", () => {
  assert.deepEqual(
    parseTddCommand(
      '--cycle quoted --stage red --scope regression --expect "missing > value; $(touch nope)" -- python -m pytest "tests/a b.py"',
    ),
    {
      cycleId: "quoted",
      stage: "red",
      scope: "regression",
      expectedFailure: "missing > value; $(touch nope)",
      command: ["python", "-m", "pytest", "tests/a b.py"],
    },
  );
  assert.deepEqual(parseTddCommand("--cycle x --stage red -- python -m pytest; touch nope").command, [
    "python",
    "-m",
    "pytest;",
    "touch",
    "nope",
  ]);
  assert.throws(() => parseTddCommand("--cycle x --stage red python -m pytest"), { code: "TDD_USAGE" });
});

test("RED accepts only a genuine test failure and rejected results never become evidence", async () => {
  const { executor, repository, service } = fixture();
  await assert.rejects(
    service.record({ cycleId: "bad-red", stage: "red", scope: "feature", command: ["python", "-m", "pytest"] }),
    { code: "RED_EXPECTATION_REQUIRED" },
  );
  executor.result = { ...executor.result, exitCode: 2 };
  await assert.rejects(
    service.record({
      cycleId: "bad-red",
      stage: "red",
      scope: "feature",
      expectedFailure: "assertion mismatch",
      command: ["python", "-m", "pytest"],
    }),
    { code: "TDD_RED_UNEXPECTED_EXIT" },
  );
  assert.equal(repository.operations.at(-1)?.status, "aborted");
  assert.equal(
    repository.history("task-a", "approval-a").some((item) => item.status === "completed"),
    false,
  );
});

test("unittest import and discovery errors abort RED and do not open GREEN", async () => {
  const { executor, repository, service } = fixture();
  executor.result = {
    ...executor.result,
    command: ["/project/.venv/bin/python", "-m", "unittest", "discover"],
    stderr:
      "ERROR: test_broken (unittest.loader._FailedTest.test_broken)\n" +
      "ModuleNotFoundError: No module named 'broken'\n\nFAILED (errors=1)\n",
    outputExcerpt: "ModuleNotFoundError: No module named 'broken'\nFAILED (errors=1)\n",
  };
  await assert.rejects(
    service.record({
      cycleId: "unittest-import",
      stage: "red",
      scope: "feature",
      expectedFailure: "expected assertion failure",
      command: ["python", "-m", "unittest", "discover"],
    }),
    { code: "TDD_RED_RUNNER_ERROR" },
  );
  assert.equal(repository.operations.at(-1)?.status, "aborted");
  assert.equal(repository.operations.at(-1)?.result?.exitCode, 1);
  executor.result = { ...executor.result, exitCode: 0, stderr: "OK\n", outputExcerpt: "OK\n" };
  await assert.rejects(
    service.record({
      cycleId: "unittest-import",
      stage: "green",
      scope: "feature",
      command: ["python", "-m", "unittest", "discover"],
    }),
    { code: "TDD_ORDER" },
  );
});

test("Evidence API separates confirmed records from audit operations and rejects corrupt completed data", async () => {
  const context = fixture();
  await context.service.record({
    cycleId: "confirmed",
    stage: "red",
    scope: "feature",
    expectedFailure: "assertion mismatch",
    command: ["python", "-m", "pytest"],
  });
  context.executor.result = { ...context.executor.result, exitCode: 2, termination: "exit" };
  await assert.rejects(
    context.service.record({
      cycleId: "audit-only",
      stage: "red",
      scope: "feature",
      expectedFailure: "assertion mismatch",
      command: ["python", "-m", "pytest"],
    }),
  );
  const evidence = context.service.evidence();
  assert.deepEqual(
    evidence.completed.map((item) => item.cycleId),
    ["confirmed"],
  );
  assert.deepEqual(
    evidence.audit.map((item) => item.cycleId),
    ["audit-only"],
  );
  const corrupt = context.repository.operations.find((item) => item.cycleId === "confirmed");
  assert(corrupt?.result);
  corrupt.result.termination = "timeout";
  assert.throws(() => context.service.evidence(), { code: "INVALID_TDD_EVIDENCE" });
});

test("task or approval changes during execution abort evidence", async () => {
  for (const change of ["task", "approval"] as const) {
    const context = fixture();
    context.executor.execute = async () => {
      if (change === "task") context.switchTask();
      else context.replaceApproval();
      return context.executor.result;
    };
    await assert.rejects(
      context.service.record({
        cycleId: `switch-${change}`,
        stage: "red",
        scope: "feature",
        expectedFailure: "expected failure",
        command: ["python", "-m", "pytest"],
      }),
      { code: change === "task" ? "TDD_TASK_CHANGED" : "TDD_APPROVAL_CHANGED" },
    );
    assert.equal(context.repository.operations.at(-1)?.status, "aborted");
  }
});

test("Python profile resolves only project toolchain commands and rejects arbitrary executables", async (t) => {
  const root = join(t.mock.timers ? "/tmp" : "/tmp", `agentic-profile-${process.pid}-${Date.now()}`);
  await mkdir(join(root, ".venv", "bin"), { recursive: true });
  for (const name of ["python", "pytest"]) {
    const path = join(root, ".venv", "bin", name);
    await writeFile(path, "#!/bin/sh\nexit 0\n");
    await chmod(path, 0o700);
  }
  const profile = new PythonTestCommandProfile(root);
  assert.deepEqual(await profile.resolve(["python", "-m", "pytest", "-q"]), [
    join(root, ".venv", "bin", "python"),
    "-m",
    "pytest",
    "-q",
  ]);
  assert.deepEqual(await profile.resolve(["pytest", "tests/test_math.py"]), [
    join(root, ".venv", "bin", "pytest"),
    "tests/test_math.py",
  ]);
  await assert.rejects(profile.resolve(["python", "-c", "print(1)"]), { code: "TDD_COMMAND_DENIED" });
  await assert.rejects(profile.resolve(["python", "-m", "pytest;", "touch", "nope"]), {
    code: "TDD_COMMAND_DENIED",
  });
  await assert.rejects(profile.resolve(["bash", "-c", "pytest"]), { code: "TDD_COMMAND_DENIED" });
  await assert.rejects(profile.resolve(["/tmp/python", "-m", "pytest"]), { code: "TDD_COMMAND_DENIED" });

  const linkedRoot = `${root}-linked`;
  await mkdir(join(linkedRoot, ".venv", "bin"), { recursive: true });
  await symlink("/bin/sh", join(linkedRoot, ".venv", "bin", "python"));
  assert.deepEqual(await new PythonTestCommandProfile(linkedRoot).resolve(["python", "-m", "unittest"]), [
    join(linkedRoot, ".venv", "bin", "python"),
    "-m",
    "unittest",
  ]);
});

test("Python profile rejects an unpinned executable masquerading as uv", async () => {
  const root = join(tmpdir(), `agentic-fake-uv-${process.pid}-${Date.now()}`);
  await mkdir(root, { recursive: true });
  const fakeUv = join(root, "uv");
  await writeFile(fakeUv, "#!/bin/sh\nexit 1\n");
  await chmod(fakeUv, 0o700);
  try {
    await assert.rejects(new PythonTestCommandProfile(root).resolve([fakeUv, "run", "--locked", "pytest"]), {
      code: "TDD_COMMAND_DENIED",
    });
    assert.deepEqual(
      await new PythonTestCommandProfile(root, { trustedUvExecutable: fakeUv }).resolve([
        "uv",
        "run",
        "--locked",
        "python",
        "-m",
        "pytest",
      ]),
      [fakeUv, "run", "--locked", "python", "-m", "pytest"],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ProcessExecutor captures real exits with bounded output", async () => {
  const executor = new ProcessExecutor({ outputLimitBytes: 64 });
  const result = await executor.execute(
    ["/bin/sh", "-c", "head -c 200 /dev/zero | tr '\\0' x; printf failure >&2; exit 1"],
    { cwd: process.cwd(), timeoutMs: 5_000 },
  );
  assert.equal(result.exitCode, 1);
  assert.equal(result.termination, "exit");
  assert.equal(result.stdout.length <= 64, true);
  assert.equal(result.stderr, "failure");
  assert.match(result.outputSha256, /^[0-9a-f]{64}$/);
});

test("ProcessExecutor reports timeout and cancellation without a false exit", async () => {
  const executor = new ProcessExecutor({ killGraceMs: 20 });
  const timedOut = await executor.execute(["/bin/sh", "-c", "sleep 60"], {
    cwd: process.cwd(),
    timeoutMs: 30,
  });
  assert.equal(timedOut.termination, "timeout");
  assert.equal(timedOut.exitCode, null);

  const controller = new AbortController();
  const running = executor.execute(["/bin/sh", "-c", "sleep 60"], {
    cwd: process.cwd(),
    timeoutMs: 5_000,
    signal: controller.signal,
  });
  controller.abort();
  const cancelled = await running;
  assert.equal(cancelled.termination, "cancelled");
  assert.equal(cancelled.exitCode, null);
});

test("ProcessExecutor reports an executable launch failure instead of an exit", async () => {
  const result = await new ProcessExecutor().execute(["/definitely/missing/agentic-test"], {
    cwd: process.cwd(),
    timeoutMs: 1_000,
  });
  assert.equal(result.termination, "spawn-error");
  assert.equal(result.exitCode, null);
});

test("ProcessExecutor SIGKILLs a group child that ignores SIGTERM after the leader exits", async () => {
  const root = join(tmpdir(), `agentic-process-tree-${process.pid}-${Date.now()}`);
  await mkdir(root, { recursive: true });
  const pidFile = join(root, "child.pid");
  const childScript = join(root, "child.sh");
  const leaderScript = join(root, "leader.sh");
  await writeFile(childScript, `#!/bin/sh\ntrap '' TERM\nexec 1>&- 2>&-\nwhile :; do /bin/sleep 1; done\n`);
  await writeFile(leaderScript, `#!/bin/sh\n'${childScript}' &\necho $! > '${pidFile}'\ntrap 'exit 0' TERM\nwait\n`);
  await chmod(childScript, 0o700);
  await chmod(leaderScript, 0o700);
  let survivorPid: number | undefined;
  try {
    const result = await new ProcessExecutor({ killGraceMs: 40 }).execute([leaderScript], {
      cwd: root,
      timeoutMs: 80,
    });
    const recordedPid = Number((await readFile(pidFile, "utf8")).trim());
    survivorPid = recordedPid;
    assert.equal(result.termination, "timeout");
    assert.equal(result.exitCode, null);
    assert.throws(() => process.kill(recordedPid, 0), { code: "ESRCH" });
  } finally {
    if (survivorPid !== undefined) {
      try {
        process.kill(survivorPid, "SIGKILL");
      } catch {}
    }
    await rm(root, { recursive: true, force: true });
  }
});
