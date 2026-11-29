import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkflowError } from "../src/core/errors.ts";
import { fingerprint } from "../src/core/fingerprint.ts";
import { PythonQualityProfile } from "../src/infrastructure/python-quality-profile.ts";

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "agentic-python-profile-"));
  execFileSync("git", ["init", "-q", root]);
  mkdirSync(join(root, ".venv", "bin"), { recursive: true });
  writeFileSync(join(root, ".venv", "bin", "python"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  mkdirSync(join(root, "src", "pkg"), { recursive: true });
  mkdirSync(join(root, "tests"), { recursive: true });
  writeFileSync(join(root, "src", "pkg", "core.py"), "VALUE = 1\n");
  writeFileSync(join(root, "flat.py"), "VALUE = 2\n");
  writeFileSync(join(root, "tests", "test_core.py"), "def test_it(): pass\n");
  return root;
}

test("profile discovers flat/src projects, excludes generated and symlinked paths, and builds FAST commands", async (context) => {
  const root = fixture();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "build"));
  writeFileSync(join(root, "build", "generated.py"), "bad\n");
  const outside = mkdtempSync(join(tmpdir(), "agentic-python-outside-"));
  context.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, "outside.py"), "bad\n");
  symlinkSync(outside, join(root, "linked"), "dir");

  const plan = await new PythonQualityProfile(root).prepareFast();

  assert.deepEqual(plan.sources, ["flat.py", "src/pkg/core.py"]);
  assert.deepEqual(plan.tests, ["tests/test_core.py"]);
  assert.equal(plan.commands.length, 8);
  assert.deepEqual(plan.commands.at(-4)?.command.slice(-6), [
    "ruff",
    "check",
    "--",
    "flat.py",
    "src/pkg/core.py",
    "tests/test_core.py",
  ]);
  assert.deepEqual(plan.commands.at(-1)?.command.slice(-3), ["-q", "--", "tests/test_core.py"]);
  assert.ok(plan.commands.every(({ command }) => command[0] === join(root, ".venv", "bin", "python")));

  const [ruffCheck, ruffFormat] = plan.commands.slice(4, 6);
  assert.ok(ruffCheck && ruffFormat);
  plan.commands.splice(4, 2, ruffFormat, ruffCheck);
  assert.throws(
    () => new PythonQualityProfile(root).assertFastPlan(plan),
    (error: unknown) => error instanceof WorkflowError && error.code === "INVALID_QUALITY_PLAN",
  );
});

test("uv.lock selects only a trusted uv executable with --project and --locked", async (context) => {
  const root = fixture();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "uv.lock"), "version = 1\n");
  const uv = join(root, "trusted-uv");
  writeFileSync(uv, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const plan = await new PythonQualityProfile(root, { trustedUvExecutable: uv }).prepareFast();
  assert.ok(
    plan.commands.every(
      ({ command }) =>
        command.slice(0, 9).join(" ") ===
        `${uv} run --project ${root} --locked --no-sync --no-python-downloads --no-active --no-env-file`,
    ),
  );

  chmodSync(uv, 0o777);
  await assert.rejects(
    new PythonQualityProfile(root, { trustedUvExecutable: uv }).prepareFast(),
    (error: unknown) => error instanceof WorkflowError && error.code === "UNSAFE_QUALITY_EXECUTABLE",
  );
});

test("uv project requires a prepared environment instead of implicitly syncing one", async (context) => {
  const root = fixture();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "uv.lock"), "version = 1\n");
  rmSync(join(root, ".venv"), { recursive: true });
  const uv = join(root, "trusted-uv");
  writeFileSync(uv, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  await assert.rejects(
    new PythonQualityProfile(root, { trustedUvExecutable: uv }).prepareFast(),
    (error: unknown) => error instanceof WorkflowError && error.code === "MISSING_PYTHON_ENVIRONMENT",
  );
});

test("a present but non-executable project interpreter fails without system fallback", async (context) => {
  const root = fixture();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  chmodSync(join(root, ".venv", "bin", "python"), 0o600);

  await assert.rejects(
    new PythonQualityProfile(root).prepareFast(),
    (error: unknown) => error instanceof WorkflowError && error.code === "INVALID_PYTHON_ENVIRONMENT",
  );
});

test("a standard interpreter symlink inside .venv remains supported", async (context) => {
  const root = fixture();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, "python-real");
  writeFileSync(target, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  rmSync(join(root, ".venv", "bin", "python"));
  symlinkSync(target, join(root, ".venv", "bin", "python"));

  const plan = await new PythonQualityProfile(root).prepareFast();
  assert.ok(plan.commands.every(({ command }) => command[0] === join(root, ".venv", "bin", "python")));
});

test("discovers the standard *_test.py pytest pattern", async (context) => {
  const root = fixture();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  rmSync(join(root, "tests", "test_core.py"));
  writeFileSync(join(root, "tests", "sample_test.py"), "def test_it(): pass\n");

  const plan = await new PythonQualityProfile(root).prepareFast();
  assert.deepEqual(plan.tests, ["tests/sample_test.py"]);
  assert.deepEqual(plan.commands.at(-1)?.command.slice(-3), ["-q", "--", "tests/sample_test.py"]);
});

test("a Python project without uv or .venv can use an explicitly trusted system interpreter", async (context) => {
  const root = fixture();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  rmSync(join(root, ".venv"), { recursive: true });
  const python = join(root, "trusted-python");
  writeFileSync(python, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const plan = await new PythonQualityProfile(root, { trustedPythonExecutable: python }).prepareFast();
  assert.ok(plan.commands.every(({ command }) => command[0] === python));
});

test("missing tests, sources, interpreter, or uv are explicit errors", async (context) => {
  const root = fixture();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  rmSync(join(root, "tests"), { recursive: true });
  await assert.rejects(new PythonQualityProfile(root).prepareFast(), /NO_PYTHON_TESTS/u);

  mkdirSync(join(root, "tests"));
  writeFileSync(join(root, "tests", "test_only.py"), "def test_it(): pass\n");
  rmSync(join(root, "flat.py"));
  rmSync(join(root, "src"), { recursive: true });
  await assert.rejects(new PythonQualityProfile(root).prepareFast(), /NO_PYTHON_SOURCES/u);

  writeFileSync(join(root, "module.py"), "VALUE = 1\n");
  rmSync(join(root, ".venv"), { recursive: true });
  await assert.rejects(
    new PythonQualityProfile(root, { trustedPythonExecutable: join(root, "missing-python") }).prepareFast(),
    (error: unknown) => error instanceof WorkflowError && error.code === "MISSING_PYTHON_ENVIRONMENT",
  );

  writeFileSync(join(root, "uv.lock"), "version = 1\n");
  await assert.rejects(
    new PythonQualityProfile(root, { trustedUvExecutable: join(root, "missing-uv") }).prepareFast(),
    (error: unknown) => error instanceof WorkflowError && error.code === "MISSING_QUALITY_TOOL",
  );
});

test("Quality projects only existing Python files from the fingerprint inventory", async (context) => {
  const root = fixture();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args]);
  writeFileSync(join(root, ".gitignore"), "local*.py\ntests/test_local.py\n");
  for (const name of ["local.py", "local tracked.py", "deleted.py", "новый file.py", "tests/test_local.py"]) {
    writeFileSync(join(root, name), "VALUE = 1\n");
  }
  git("add", "-f", "local tracked.py", "deleted.py");
  rmSync(join(root, "deleted.py"));
  mkdirSync(join(root, "src", "pkg", ".ruff_cache"));
  writeFileSync(join(root, "src", "pkg", ".ruff_cache", "generated.py"), "VALUE = 1\n");
  git("add", "-f", "src/pkg/.ruff_cache/generated.py");
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "dist", "maintained.py"), "VALUE = 1\n");
  git("add", "-f", "dist/maintained.py");

  const plan = await new PythonQualityProfile(root).prepareFast();
  assert.deepEqual(plan.sources, ["flat.py", "local tracked.py", "src/pkg/core.py", "новый file.py"]);
  assert.deepEqual(plan.tests, ["tests/test_core.py"]);
  assert.deepEqual(plan.commands.at(-4)?.command.slice(-5), [
    "flat.py",
    "local tracked.py",
    "src/pkg/core.py",
    "tests/test_core.py",
    "новый file.py",
  ]);
  const original = await fingerprint(root);
  for (const name of ["local.py", "tests/test_local.py", "src/pkg/.ruff_cache/generated.py"]) {
    writeFileSync(join(root, name), "VALUE = 2\n");
  }
  assert.equal(await fingerprint(root), original);
  for (const name of ["deleted.py", "local tracked.py", "новый file.py", "dist/maintained.py"]) {
    const before = await fingerprint(root);
    writeFileSync(join(root, name), "VALUE = 3\n");
    assert.notEqual(await fingerprint(root), before, name);
  }
});

test("Quality refuses an ignored implicit pytest conftest", async (context) => {
  const root = fixture();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, ".gitignore"), "conftest.py\n");
  writeFileSync(join(root, "tests", "conftest.py"), "raise RuntimeError('untracked configuration ran')\n");
  await assert.rejects(new PythonQualityProfile(root).prepareFast(), { code: "PYTHON_INPUT_OUTSIDE_INVENTORY" });
});

test("an ignored uv lock cannot select a Quality backend", async (context) => {
  const root = fixture();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, ".gitignore"), "uv.lock\n");
  writeFileSync(join(root, "uv.lock"), "version = 1\n");
  await assert.rejects(new PythonQualityProfile(root).prepareFast(), { code: "PYTHON_INPUT_OUTSIDE_INVENTORY" });
});
