import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs, { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WorkflowError } from "../src/core/errors.ts";
import { fingerprint } from "../src/core/fingerprint.ts";
import {
  assertTddApproval,
  type ProcessExecution,
  type ProcessExecutorContract,
  TDDService,
  type TddOperation,
  type TddRepository,
} from "../src/core/tdd.ts";
import { parseTddCommand } from "../src/core/tdd-command.ts";
import { ProcessExecutor } from "../src/infrastructure/process-executor.ts";
import { PythonTestCommandProfile } from "../src/infrastructure/python-test-command.ts";
import { pythonWorkflowExecutor } from "../src/infrastructure/python-toolchain.ts";
import { observedResult } from "../tests/fixtures/foundation-runtime/test-evidence-fixture.ts";

interface LinuxProcessState {
  state: string;
  startTime: string;
}

async function linuxProcessState(pid: number): Promise<LinuxProcessState | undefined> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const commandEnd = stat.lastIndexOf(")");
    if (commandEnd < 0) throw new Error(`Invalid /proc stat for PID ${pid}`);
    const fields = stat
      .slice(commandEnd + 2)
      .trim()
      .split(/\s+/u);
    const startTime = fields[19];
    if (startTime === undefined) throw new Error(`Missing process start time for PID ${pid}`);
    return { state: fields[0] ?? "", startTime };
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH")) {
      return undefined;
    }
    throw error;
  }
}

async function waitForLinuxExecutionEnd(
  pid: number,
  expectedStartTime: string,
  timeoutMs: number,
): Promise<"absent" | "zombie" | "reused"> {
  const deadline = performance.now() + timeoutMs;
  let lastState = "unknown";
  do {
    const current = await linuxProcessState(pid);
    if (current === undefined) return "absent";
    if (current.startTime !== expectedStartTime) return "reused";
    if (current.state === "Z") return "zombie";
    lastState = current.state;
    await delay(10);
  } while (performance.now() < deadline);
  throw new Error(`PROCESS_STILL_RUNNING: PID ${pid}, state ${lastState}`);
}

async function waitForRecordedPid(path: string, timeoutMs: number): Promise<number> {
  const deadline = performance.now() + timeoutMs;
  do {
    try {
      const pid = Number((await readFile(path, "utf8")).trim());
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
    } catch (error: unknown) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
    await delay(10);
  } while (performance.now() < deadline);
  throw new Error(`PID file was not written: ${path}`);
}

async function killOriginalProcess(pid: number, expectedStartTime: string): Promise<void> {
  const current = await linuxProcessState(pid);
  if (current === undefined || current.state === "Z" || current.startTime !== expectedStartTime) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (error: unknown) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
  }
}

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
      if (
        targetIndex !== currentIndex &&
        !(targetIndex === currentIndex + 1 && currentScopes.has("feature") && currentScopes.has("regression"))
      ) {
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
    if (result === undefined) delete operation.result;
    else operation.result = result;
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

function fixture(resolveCommand: (command: readonly string[]) => Promise<string[]> = async (command) => [...command]) {
  const repository = new MemoryTddRepository();
  const executor = new FakeExecutor();
  let taskId = "task-a";
  let revisionId = "approval-a";
  let fingerprintValue = "fingerprint-a";
  let sequence = 0;
  const service = new TDDService({
    project: { id: "project-a", root: "/project" },
    repository,
    executor: {
      execute: async (command, options) => {
        const result = await executor.execute();
        assert(options.testRun);
        return observedResult({ ...result, command: [...command] }, options.testRun, options.cwd);
      },
    },
    approvedPlan: () => ({ cycles: [], criteria: [] }),
    approvedCycle: (id) => {
      const command = id.includes("unittest") ? ["python", "-m", "unittest", "discover"] : ["python", "-m", "pytest"];
      const approved = id.startsWith("uv-") ? ["uv", "run", "--locked", ...command] : command;
      return {
        feature: approved,
        regression: approved,
        expectedRed: { testId: "test_example.py::test_value", reason: "expected failure" },
      };
    },
    resolveCommand,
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

    command: ["python", "-m", "pytest"],
  });
  await assert.rejects(
    service.record({
      cycleId: "math",
      stage: "red",
      scope: "feature",

      command: ["python", "-m", "pytest"],
    }),
    { code: "TDD_SCOPE_DUPLICATE" },
  );
  await service.record({
    cycleId: "math",
    stage: "red",
    scope: "regression",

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
    parseTddCommand('--cycle quoted --stage red --scope regression -- python -m pytest "tests/a b.py"'),
    {
      cycleId: "quoted",
      stage: "red",
      scope: "regression",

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
    service.record({
      cycleId: "bad-red",
      stage: "red",
      scope: "feature",
      expectedFailure: "override",
      command: ["python", "-m", "pytest"],
    }),
    { code: "TDD_EXPECTATION_OVERRIDE" },
  );
  executor.result = { ...executor.result, exitCode: 2 };
  await assert.rejects(
    service.record({
      cycleId: "bad-red",
      stage: "red",
      scope: "feature",

      command: ["python", "-m", "pytest"],
    }),
    { code: "INVALID_TEST_EVIDENCE" },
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

      command: ["python", "-m", "unittest", "discover"],
    }),
    { code: "INVALID_TEST_EVIDENCE" },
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

test("resolved uv unittest commands still reject RED runner errors", async () => {
  const { executor, service } = fixture(async () => [
    "/trusted/uv",
    "run",
    "--project",
    "/project",
    "--locked",
    "--no-sync",
    "--no-python-downloads",
    "--no-active",
    "--no-env-file",
    "python",
    "-m",
    "unittest",
    "discover",
  ]);
  executor.result = { ...executor.result, stderr: "FAILED (errors=1)\n" };
  await assert.rejects(
    service.record({
      cycleId: "uv-unittest-import",
      stage: "red",
      scope: "feature",

      command: ["uv", "run", "--locked", "python", "-m", "unittest", "discover"],
    }),
    { code: "INVALID_TEST_EVIDENCE" },
  );
});

test("Evidence API separates confirmed records from audit operations and rejects corrupt completed data", async () => {
  const context = fixture();
  await context.service.record({
    cycleId: "confirmed",
    stage: "red",
    scope: "feature",

    command: ["python", "-m", "pytest"],
  });
  context.executor.result = { ...context.executor.result, exitCode: 2, termination: "exit" };
  await assert.rejects(
    context.service.record({
      cycleId: "audit-only",
      stage: "red",
      scope: "feature",

      command: ["python", "-m", "pytest"],
    }),
  );
  const evidence = context.service.history();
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
  assert.throws(() => context.service.history(), { code: "INVALID_TDD_EVIDENCE" });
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
  execFileSync("git", ["init", "-q", root]);
  await mkdir(join(root, "tests"));
  await writeFile(join(root, "tests", "test_math.py"), "");
  t.after(() => rm(root, { recursive: true, force: true }));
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
  await assert.rejects(profile.resolve([]), { code: "EMPTY_TDD_COMMAND" });
  await assert.rejects(profile.resolve(["python", "-c", "print(1)"]), { code: "TDD_COMMAND_DENIED" });
  await assert.rejects(profile.resolve(["python", "-m"]), { code: "TDD_COMMAND_DENIED" });
  await assert.rejects(profile.resolve(["python", "-m", "pytest;", "touch", "nope"]), {
    code: "TDD_COMMAND_DENIED",
  });
  await assert.rejects(profile.resolve(["bash", "-c", "pytest"]), { code: "TDD_COMMAND_DENIED" });
  await assert.rejects(profile.resolve(["/tmp/python", "-m", "pytest"]), { code: "TDD_COMMAND_DENIED" });

  const linkedRoot = `${root}-linked`;
  await mkdir(join(linkedRoot, ".venv", "bin"), { recursive: true });
  t.after(() => rm(linkedRoot, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", linkedRoot]);
  await symlink("/bin/sh", join(linkedRoot, ".venv", "bin", "python"));
  assert.deepEqual(await new PythonTestCommandProfile(linkedRoot).resolve(["python", "-m", "unittest"]), [
    join(linkedRoot, ".venv", "bin", "python"),
    "-m",
    "unittest",
  ]);
});

test("explicit Python test files must belong to the project inventory", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "agentic-test-inventory-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  await mkdir(join(root, ".venv", "bin"), { recursive: true });
  await symlink("/bin/sh", join(root, ".venv", "bin", "python"));
  await writeFile(join(root, ".gitignore"), "test_*.py\n");
  await writeFile(join(root, "test_local.py"), "");
  await writeFile(join(root, "test_tracked.py"), "");
  execFileSync("git", ["-C", root, "add", "-f", "test_tracked.py"]);
  const profile = new PythonTestCommandProfile(root);
  for (const args of [
    ["pytest", "-q", "test_local.py::test_value"],
    ["pytest", "--", join(root, "test_local.py")],
    ["pytest", "tests/../test_tracked.py"],
    ["unittest", "test_local.py"],
  ]) {
    await assert.rejects(profile.resolve(["python", "-m", ...args]), { code: "TDD_TEST_OUTSIDE_INVENTORY" });
  }
  const tracked = ["-m", "pytest", "./test_tracked.py::test_value"];
  assert.deepEqual(await profile.resolve(["python", ...tracked]), [join(root, ".venv", "bin", "python"), ...tracked]);
});

async function tddProject(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "agentic-tdd-inputs-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  await mkdir(join(root, ".venv", "bin"), { recursive: true });
  for (const name of ["python", "pytest", "py.test"]) {
    await symlink("/bin/sh", join(root, ".venv", "bin", name));
  }
  const uv = join(root, "uv");
  await writeFile(uv, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  return { root, profile: new PythonTestCommandProfile(root, { trustedUvExecutable: uv }) };
}

test("TDD checks implicit inputs for explicit and discovery invocations", async (context) => {
  const { root, profile } = await tddProject(context);
  const nested = "tests/local/conftest.py";
  await mkdir(join(root, "tests", "local"), { recursive: true });
  await writeFile(join(root, ".gitignore"), "tests/local/\nconftest.py\npytest.ini\nuv.toml\n");
  await writeFile(join(root, "tests", "test_app.py"), "");
  const commands = [
    ["pytest", "tests/test_app.py"],
    ["py.test", "tests"],
    ["python3", "-m", "pytest"],
    ["python", "-m", "unittest", "discover"],
    ["uv", "run", "--locked", "pytest"],
    ["uv", "run", "--locked", "python", "-m", "pytest"],
    ["uv", "run", "--locked", "python", "-m", "unittest"],
  ];
  const before = await fingerprint(root);
  const valid = await Promise.all(commands.map((command) => profile.resolve(command)));
  for (const path of ["tests/conftest.py", "pytest.ini", "uv.toml"]) {
    await writeFile(join(root, path), "");
    await assert.rejects(profile.resolve(["uv", "run", "--locked", "pytest", "tests/test_app.py"]), {
      code: "PYTHON_INPUT_OUTSIDE_INVENTORY",
      message: `Python tool input must be a regular Git inventory file: ${path}`,
    });
    await rm(join(root, path));
  }
  await writeFile(join(root, nested), "def pytest_sessionstart(session): assert False\n");
  assert.equal(await fingerprint(root), before);
  for (const command of commands) {
    await assert.rejects(profile.resolve(command), { code: "PYTHON_INPUT_OUTSIDE_INVENTORY" });
  }
  execFileSync("git", ["-C", root, "add", "-f", nested]);
  assert.deepEqual(await Promise.all(commands.map((command) => profile.resolve(command))), valid);
});

test("TDD validates known explicit pytest configuration options", async (context) => {
  const { root, profile } = await tddProject(context);
  const config = "local settings.ini";
  await writeFile(join(root, ".gitignore"), "*.ini\n");
  await writeFile(join(root, config), "[pytest]\n");
  const options = [
    ["-c", config],
    [`-c${config}`],
    [`-c=${config}`],
    ["--config-file", join(root, config)],
    [`--config-file=${config}`],
    ["-qc", config],
  ];
  for (const args of options) {
    await assert.rejects(profile.resolve(["pytest", ...args]), { code: "PYTHON_INPUT_OUTSIDE_INVENTORY" });
  }
  execFileSync("git", ["-C", root, "add", "-f", config]);
  for (const args of options) {
    assert.deepEqual(await profile.resolve(["pytest", ...args]), [join(root, ".venv", "bin", "pytest"), ...args]);
  }
  for (const args of [["-c"], ["-c", "missing.ini"], ["-c", "/dev/null"], ["-c", `tests/../${config}`]]) {
    await assert.rejects(profile.resolve(["pytest", ...args]), { code: "PYTHON_INPUT_OUTSIDE_INVENTORY" });
  }
  await symlink(config, join(root, "linked.ini"));
  execFileSync("git", ["-C", root, "add", "-f", "linked.ini"]);
  await assert.rejects(profile.resolve(["pytest", "-c", "linked.ini"]), { code: "PYTHON_INPUT_OUTSIDE_INVENTORY" });
  assert.deepEqual(await profile.resolve(["python", "-m", "unittest", "-c"]), [
    join(root, ".venv", "bin", "python"),
    "-m",
    "unittest",
    "-c",
  ]);
  assert.deepEqual(await profile.resolve(["pytest", "--", "-c"]), [join(root, ".venv", "bin", "pytest"), "--", "-c"]);
});

test("Python profile rejects an unpinned executable masquerading as uv", async () => {
  const root = join(tmpdir(), `agentic-fake-uv-${process.pid}-${Date.now()}`);
  await mkdir(root, { recursive: true });
  execFileSync("git", ["init", "-q", root]);
  const fakeUv = join(root, "uv");
  await writeFile(fakeUv, "#!/bin/sh\nexit 1\n");
  await chmod(fakeUv, 0o700);
  try {
    await assert.rejects(new PythonTestCommandProfile(root).resolve([fakeUv, "run", "--locked", "pytest"]), {
      code: "TDD_COMMAND_DENIED",
    });
    await mkdir(join(root, ".venv", "bin"), { recursive: true });
    await symlink("/bin/sh", join(root, ".venv", "bin", "python"));
    assert.deepEqual(
      await new PythonTestCommandProfile(root, { trustedUvExecutable: fakeUv }).resolve([
        "uv",
        "run",
        "--locked",
        "python",
        "-m",
        "pytest",
      ]),
      [
        fakeUv,
        "run",
        "--project",
        root,
        "--locked",
        "--no-sync",
        "--no-python-downloads",
        "--no-active",
        "--no-env-file",
        "python",
        "-m",
        "pytest",
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("uv TDD requires a prepared project interpreter", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "agentic-uv-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const uv = join(root, "uv");
  await writeFile(uv, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const profile = new PythonTestCommandProfile(root, { trustedUvExecutable: uv });
  await assert.rejects(profile.resolve(["uv", "run", "--locked", "pytest"]), {
    code: "MISSING_PYTHON_ENVIRONMENT",
  });
});

test("Python workflow execution pins the prepared environment instead of inherited overrides", async () => {
  const executor = pythonWorkflowExecutor("/project", new ProcessExecutor());
  const result = await executor.execute(
    ["/bin/sh", "-c", 'printf "%s|%s|%s|%s" "$UV_PROJECT_ENVIRONMENT" "$UV_ISOLATED" "$UV_PYTHON" "$CUSTOM"'],
    {
      cwd: process.cwd(),
      timeoutMs: 5_000,
      env: { UV_PROJECT_ENVIRONMENT: "/other", UV_ISOLATED: "1", UV_PYTHON: "3.99", CUSTOM: "preserved" },
    },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "/project/.venv|||preserved");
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

test("ProcessExecutor reports cancellation when the signal is already aborted at entry", async () => {
  const result = await new ProcessExecutor({ killGraceMs: 20 }).execute(["/bin/sleep", "60"], {
    cwd: process.cwd(),
    timeoutMs: 500,
    signal: AbortSignal.abort(),
  });
  assert.equal(result.termination, "cancelled");
  assert.equal(result.exitCode, null);
});

test("ProcessExecutor reports a spawn error for an empty command", async () => {
  const result = await new ProcessExecutor().execute([], { cwd: process.cwd(), timeoutMs: 5_000 });
  assert.deepEqual(result.command, []);
  assert.equal(result.exitCode, null);
  assert.equal(result.termination, "spawn-error");
  assert.match(result.stderr, /"file".*string.*undefined/u);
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
  let originalProcess: { pid: number; startTime: string } | undefined;
  try {
    const execution = new ProcessExecutor({ killGraceMs: 40 }).execute([leaderScript], {
      cwd: root,
      timeoutMs: 250,
    });
    const recordedPid = await waitForRecordedPid(pidFile, 1_000);
    const initial = await linuxProcessState(recordedPid);
    assert(initial, "child process disappeared before its Linux identity was captured");
    originalProcess = { pid: recordedPid, startTime: initial.startTime };
    const result = await execution;
    assert.equal(result.termination, "timeout");
    assert.equal(result.exitCode, null);
    assert.match(await waitForLinuxExecutionEnd(recordedPid, initial.startTime, 1_000), /^(?:absent|zombie|reused)$/u);
  } finally {
    if (originalProcess !== undefined) await killOriginalProcess(originalProcess.pid, originalProcess.startTime);
    await rm(root, { recursive: true, force: true });
  }
});

test("Linux execution-end check rejects a still-live process", async () => {
  const child = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  assert(child.pid);
  const initial = await linuxProcessState(child.pid);
  assert(initial, "live child has no /proc identity");
  const closed = once(child, "close");
  try {
    await assert.rejects(waitForLinuxExecutionEnd(child.pid, initial.startTime, 40), /PROCESS_STILL_RUNNING/u);
  } finally {
    await killOriginalProcess(child.pid, initial.startTime);
    await closed;
  }
});

test("TDD rejects a fingerprint changed during execution and retains stable historical cycles", async () => {
  const changed = fixture();
  changed.executor.execute = async () => {
    changed.changeFingerprint();
    return changed.executor.result;
  };
  await assert.rejects(
    changed.service.record({ cycleId: "changed", stage: "red", scope: "feature", command: ["python", "-m", "pytest"] }),
    { code: "TDD_FINGERPRINT_CHANGED" },
  );
  assert.equal(changed.repository.operations[0]?.status, "aborted");
  const stable = fixture();
  await stable.service.record({
    cycleId: "historical",
    stage: "red",
    scope: "feature",
    command: ["python", "-m", "pytest"],
  });
  stable.changeFingerprint();
  assert.equal(stable.service.history().completed.length, 1);
});

test("Developer cannot supply or replace the approved RED expectation", async () => {
  assert.throws(() => parseTddCommand("--cycle x --stage red --expect override -- python -m pytest"), {
    code: "TDD_EXPECTATION_OVERRIDE",
  });
  const context = fixture();
  await assert.rejects(
    context.service.record({
      cycleId: "x",
      stage: "red",
      scope: "feature",
      expectedFailure: "override",
      command: ["python", "-m", "pytest"],
    }),
    { code: "TDD_EXPECTATION_OVERRIDE" },
  );
  assert.equal(context.repository.operations.length, 0);
});

test("TDD reads enforce approved identity, reason and original command", async () => {
  const context = fixture();
  const operation = await context.service.record({
    cycleId: "bound",
    stage: "red",
    scope: "feature",
    command: ["python", "-m", "pytest"],
  });
  const cycle = {
    feature: ["python", "-m", "pytest"],
    regression: ["python", "-m", "pytest"],
    expectedRed: { testId: "test_example.py::test_value", reason: "expected failure" },
  };
  assertTddApproval(operation, cycle);
  assertTddApproval({ ...operation, status: "aborted" }, undefined);
  for (const changed of [
    undefined,
    { ...cycle, expectedRed: { ...cycle.expectedRed, testId: "other" } },
    { ...cycle, expectedRed: { ...cycle.expectedRed, reason: "other" } },
    { ...cycle, feature: ["pytest", "other.py"] },
  ]) {
    assert.throws(() => assertTddApproval(operation, changed), { code: "INVALID_TDD_EVIDENCE" });
  }
  await assert.rejects(
    context.service.record({ cycleId: "invalid cycle", stage: "red", scope: "feature", command: ["pytest"] }),
    { code: "INVALID_TDD_CYCLE" },
  );
  await assert.rejects(context.service.record({ cycleId: "empty", stage: "red", scope: "feature", command: [] }), {
    code: "EMPTY_TDD_COMMAND",
  });
});

test("TDD cancellation after a successful subprocess cannot publish evidence", async () => {
  const f = fixture();
  const controller = new AbortController();
  f.executor.execute = async () => {
    controller.abort();
    return f.executor.result;
  };
  await assert.rejects(
    f.service.record({
      cycleId: "cancel-publication",
      stage: "red",
      scope: "feature",
      command: ["python", "-m", "pytest"],
      signal: controller.signal,
    }),
  );
  assert.equal(f.repository.operations.at(-1)?.status, "aborted");
});

test("ProcessExecutor never spawns an already cancelled command", async () => {
  let spawns = 0;
  const hook = createHook({
    init(_id, type) {
      if (type === "PROCESSWRAP") spawns++;
    },
  }).enable();
  const result = await new ProcessExecutor().execute(["/definitely/missing/cancelled-command"], {
    cwd: process.cwd(),
    timeoutMs: 1000,
    signal: AbortSignal.abort(),
  });
  assert.equal(result.termination, "cancelled");
  hook.disable();
  assert.equal(result.stderr, "");
  assert.equal(spawns, 0);
});

test("ProcessExecutor cleans up background children after a successful leader exits", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agentic-background-child-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fifo = join(root, "block");
  execFileSync("mkfifo", [fifo]);
  const pidFile = join(root, "child.pid");
  const result = await new ProcessExecutor({ killGraceMs: 20 }).execute(
    ["/bin/sh", "-c", `cat '${fifo}' >/dev/null 2>&1 & echo $! > '${pidFile}'`],
    { cwd: root, timeoutMs: 5000 },
  );
  const pid = Number(await readFile(pidFile, "utf8"));
  const identity = await linuxProcessState(pid);
  try {
    assert.equal(result.termination, "signal");
    if (identity) assert.equal(identity.state, "Z", "background child must finish before evidence returns");
  } finally {
    if (identity) await killOriginalProcess(pid, identity.startTime);
  }
});

test("a committed TDD success is not revoked by later cancellation", async () => {
  const f = fixture();
  const controller = new AbortController();
  const complete = f.repository.complete.bind(f.repository);
  f.repository.complete = (...args) => {
    complete(...args);
    controller.abort();
  };
  const result = await f.service.record({
    cycleId: "committed",
    stage: "red",
    scope: "feature",
    command: ["python", "-m", "pytest"],
    signal: controller.signal,
  });
  assert.equal(result.status, "completed");
  assert.equal(f.repository.operations.at(-1)?.status, "completed");
});

test("an unrelated disappearing proc directory cannot fail successful execution", async (t) => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const readDirectory = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (path: import("node:fs").PathLike, options?: unknown) => {
    if (
      path === "/proc" &&
      options &&
      typeof options === "object" &&
      "withFileTypes" in options &&
      options.withFileTypes
    )
      throw Object.assign(new Error("proc entry disappeared during dirent lookup"), { code: "ENOENT" });
    return readDirectory(path);
  });
  syncBuiltinESMExports();
  try {
    const result = await new ProcessExecutor().execute(["/bin/true"], { cwd: process.cwd(), timeoutMs: 5000 });
    assert.equal(result.termination, "exit");
    assert.equal(result.exitCode, 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("cancellation cleans up a child created by the leader's TERM handler", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agentic-term-handler-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fifo = join(root, "block");
  execFileSync("mkfifo", [fifo]);
  const ready = join(root, "ready.pid");
  const pidFile = join(root, "child.pid");
  const controller = new AbortController();
  const execution = new ProcessExecutor({ killGraceMs: 30 }).execute(
    [
      "/bin/sh",
      "-c",
      `trap 'cat "${fifo}" >/dev/null 2>&1 & echo $! > "${pidFile}"; exit 0' TERM; echo $$ > '${ready}'; while :; do :; done`,
    ],
    { cwd: root, timeoutMs: 5000, signal: controller.signal },
  );
  await waitForRecordedPid(ready, 1000);
  controller.abort();
  const result = await execution;
  assert.equal(result.termination, "cancelled");
  const pid = Number(await readFile(pidFile, "utf8"));
  const identity = await linuxProcessState(pid);
  try {
    if (identity) assert.equal(identity.state, "Z", "TERM-handler child survived cancellation");
  } finally {
    if (identity) await killOriginalProcess(pid, identity.startTime);
  }
});

test("verified group cleanup does not require readable environment markers", async (t) => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  for (const mode of ["foreign", "absent", "denied"] as const) {
    const read = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (path: unknown, ...options: unknown[]) => {
      if (typeof path === "string" && path.startsWith("/proc/") && path.endsWith("/environ")) {
        if (mode === "foreign") return "UNRELATED_PROCESS=1\0";
        throw Object.assign(new Error("membership unavailable"), { code: mode === "absent" ? "ENOENT" : "EACCES" });
      }
      return Reflect.apply(read, fs, [path, ...options]);
    });
    syncBuiltinESMExports();
    try {
      const result = await new ProcessExecutor({ killGraceMs: 20 }).execute(["/bin/sleep", "0.4"], {
        cwd: process.cwd(),
        timeoutMs: 50,
      });
      assert.equal(result.termination, "timeout");
      assert.equal(result.exitCode, null);
      assert(result.durationMs < 300, "verified leader cleanup depended on its environment");
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  }
});

test("TDD retains its reservation when process cleanup is unconfirmed", async (t) => {
  const { executor, repository, service } = fixture();
  const error = new WorkflowError("PROCESS_GROUP_OWNERSHIP_UNCERTAIN", "Cleanup could not be confirmed");
  t.mock.method(executor, "execute", async () => {
    throw error;
  });
  await assert.rejects(
    service.record({ cycleId: "cleanup", stage: "red", scope: "feature", command: ["python", "-m", "pytest"] }),
    (actual) => actual === error,
  );
  assert.equal(repository.operations[0]?.status, "pending");
  assert.equal(repository.operations[0]?.completedAt, null);
  assert.deepEqual(service.history().completed, []);
});

test("structured Python execution preserves unconfirmed process cleanup when report removal could fail", async (t) => {
  const error = new WorkflowError("PROCESS_GROUP_CLEANUP_FAILED", "Cleanup could not be confirmed");
  const remove = fs.rm;
  const scratch = await mkdtemp(join(tmpdir(), "agentic-report-cleanup-test-"));
  t.mock.method(fs, "mkdtemp", async () => scratch);
  t.mock.method(fs, "rm", async (path: string, options: Parameters<typeof remove>[1]) => {
    if (path === scratch) throw new Error("Report directory could not be removed");
    await remove(path, options);
  });
  syncBuiltinESMExports();
  try {
    const executor = pythonWorkflowExecutor(process.cwd(), {
      async execute() {
        throw error;
      },
    });
    await assert.rejects(
      executor.execute(["python", "-m", "unittest", "discover"], {
        cwd: process.cwd(),
        timeoutMs: 1000,
        testInventory: { root: process.cwd(), files: [] },
      }),
      (actual) => actual === error,
    );
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await remove(scratch, { recursive: true, force: true });
  }
});
