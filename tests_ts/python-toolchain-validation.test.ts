import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkflowError } from "../src/core/errors.ts";
import { type QualityRepository, type QualityRun, QualityService } from "../src/core/quality.ts";
import { ProcessExecutor } from "../src/infrastructure/process-executor.ts";
import { PythonQualityProfile } from "../src/infrastructure/python-quality-profile.ts";
import { structuredPythonExecutor } from "../src/infrastructure/python-test-evidence.ts";

class MemoryQualityRepository implements QualityRepository {
  readonly runs: QualityRun[] = [];

  reserve(run: QualityRun): void {
    this.runs.push(structuredClone(run));
  }

  finish(run: QualityRun): void {
    const index = this.runs.findIndex(({ id }) => id === run.id);
    assert.notEqual(index, -1);
    this.runs[index] = structuredClone(run);
  }

  latest(projectId: string, level: "fast"): QualityRun | undefined {
    return this.runs.findLast((run) => run.projectId === projectId && run.level === level);
  }
}

function project(root: string): void {
  execFileSync("git", ["init", "-q", root]);
  mkdirSync(join(root, "tests"), { recursive: true });
  writeFileSync(join(root, "app.py"), "VALUE = 1\n");
  writeFileSync(join(root, "tests", "test_app.py"), "def test_ok(): pass\n");
}

function service(
  root: string,
  repository: MemoryQualityRepository,
  profile = new PythonQualityProfile(root),
): QualityService {
  return new QualityService({
    project: { id: "toolchain-validation", root },
    repository,
    profile,
    executor: structuredPythonExecutor(new ProcessExecutor()),
    activeContext: () => ({
      taskId: "quality-a",
      approvalRevisionId: "revision-1",
      specSha256: "a".repeat(64),
      planSha256: "b".repeat(64),
    }),
    fingerprint: async () => "c".repeat(64),
    runId: () => "run-1",
    ownerId: "owner",
    ownerPid: process.pid,
  });
}

test("trusted system Python executes a valid probe when the project has no environment", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "agentic-system-python-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  project(root);
  for (const [name, version] of [
    ["ruff", "ruff 1.0.0"],
    ["mypy", "mypy 1.0.0"],
    ["pytest", "pytest 1.0.0"],
  ]) {
    writeFileSync(
      join(root, `${name}.py`),
      `import sys\nif "--version" in sys.argv: print(${JSON.stringify(version)})\n`,
    );
  }
  writeFileSync(join(root, "pytest.py"), readFileSync(new URL("../tests/fixtures/python/pytest.py", import.meta.url)));
  const repository = new MemoryQualityRepository();
  const quality = service(
    root,
    repository,
    new PythonQualityProfile(root, { trustedPythonExecutable: "/usr/bin/python3" }),
  );

  const receipt = await quality.runFast();
  await quality.readyFast();

  assert.equal(receipt.status, "passed");
  assert.equal(receipt.commands.length, 8);
  const [python] = receipt.commands;
  assert.ok(python);
  assert.equal(python.command[0], realpathSync("/usr/bin/python3"));
  assert.match(python.outputExcerpt, /^AGENTIC_PYTHON_PROBE=/mu);
  assert.match(python.outputExcerpt, /"prefix": "\/usr"/u);
});

test("an exit-zero shell masquerading as .venv Python cannot publish FAST", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "agentic-fake-python-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  project(root);
  writeFileSync(join(root, "app.py"), "this is invalid Python !!!\n");
  writeFileSync(join(root, "tests", "test_app.py"), "also invalid !!!\n");
  mkdirSync(join(root, ".venv", "bin"), { recursive: true });
  writeFileSync(join(root, ".venv", "bin", "python"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const repository = new MemoryQualityRepository();
  const quality = service(root, repository);

  await assert.rejects(
    quality.runFast(),
    (error: unknown) => error instanceof WorkflowError && error.code === "INVALID_QUALITY_TOOL_OUTPUT",
  );
  assert.equal(repository.runs.at(-1)?.status, "failed");
  assert.equal(repository.runs.at(-1)?.commands.length, 1);
  await assert.rejects(quality.readyFast(), /latest FAST gate did not pass/u);
});

test("an empty successful tool version is rejected before checks run", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "agentic-empty-version-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  project(root);
  mkdirSync(join(root, ".venv", "bin"), { recursive: true });
  const evidence = JSON.stringify({
    schema: 1,
    implementation: "CPython",
    version: "3.13.0",
    prefix: join(root, ".venv"),
    base_prefix: "/usr",
    executable: "/usr/bin/python3",
  });
  writeFileSync(
    join(root, ".venv", "bin", "python"),
    `#!/bin/sh\ncase "$1" in -c) echo 'AGENTIC_PYTHON_PROBE=${evidence}' ;; esac\nexit 0\n`,
    { mode: 0o755 },
  );
  const repository = new MemoryQualityRepository();

  await assert.rejects(
    service(root, repository).runFast(),
    (error: unknown) => error instanceof WorkflowError && error.code === "INVALID_QUALITY_TOOL_OUTPUT",
  );
  assert.equal(repository.runs.at(-1)?.commands.length, 2);
  assert.match(repository.runs.at(-1)?.failure ?? "", /unrecognized version/u);
});

test("a real venv with its standard Python symlink passes the eight-step FAST contract", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "agentic-real-python-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  project(root);
  const setup = await new ProcessExecutor().execute(["/usr/bin/python3", "-m", "venv", join(root, ".venv")], {
    cwd: root,
    timeoutMs: 30_000,
  });
  assert.equal(setup.exitCode, 0, setup.outputExcerpt);
  assert.ok(readlinkSync(join(root, ".venv", "bin", "python")).length > 0);
  for (const [name, version] of [
    ["ruff", "ruff 1.0.0"],
    ["mypy", "mypy 1.0.0"],
    ["pytest", "pytest 1.0.0"],
  ]) {
    writeFileSync(
      join(root, `${name}.py`),
      `import sys\nif "--version" in sys.argv: print(${JSON.stringify(version)})\n`,
    );
  }
  const repository = new MemoryQualityRepository();

  writeFileSync(join(root, "pytest.py"), readFileSync(new URL("../tests/fixtures/python/pytest.py", import.meta.url)));
  const quality = service(root, repository);
  const receipt = await quality.runFast();

  assert.equal(receipt.status, "passed");
  assert.equal(receipt.commands.length, 8);
  assert.equal(repository.runs.at(-1)?.status, "passed");

  const persisted = repository.runs.at(-1);
  assert.ok(persisted);
  const ruff = persisted.commands[1];
  assert.ok(ruff);
  ruff.outputExcerpt = "";
  await assert.rejects(
    quality.readyFast(),
    (error: unknown) => error instanceof WorkflowError && error.code === "INVALID_QUALITY_TOOL_OUTPUT",
  );
});
