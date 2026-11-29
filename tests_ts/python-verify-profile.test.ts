import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { WorkflowError } from "../src/core/errors.ts";
import { CommandJournal, type QualityRun, type QualityVerifyEvidence } from "../src/core/quality.ts";
import { ProcessExecutor } from "../src/infrastructure/process-executor.ts";
import { PythonQualityProfile } from "../src/infrastructure/python-quality-profile.ts";
import { structuredPythonExecutor } from "../src/infrastructure/python-test-evidence.ts";

const PYTHON = "/usr/bin/python3";
const runFile = promisify(execFile);

async function waitFor(path: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      readFileSync(path);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  assert.fail(`Timed out waiting for ${path}`);
}

function qualityTools(root: string): { trustedCrapperExecutable: string; trustedDryerExecutable: string } {
  const directory = join(root, ".quality-tools");
  mkdirSync(directory, { recursive: true });
  const crapper = join(directory, "crapper");
  const dryer = join(directory, "dryer");
  writeFileSync(
    crapper,
    "#!/usr/bin/python3\nimport pathlib,sys\nif '--help' in sys.argv: print('Usage: crapper')\nelse:\n p=pathlib.Path('target/coverage/python/lcov.info')\n if not p.is_file(): raise SystemExit('missing run coverage')\n print('CRAP Report')\n",
    { mode: 0o755 },
  );
  writeFileSync(
    dryer,
    "#!/usr/bin/python3\nimport sys\nif '--help' in sys.argv: print('Usage: dryer')\nelse: print('No duplicate candidates found.')\n",
    { mode: 0o755 },
  );
  return { trustedCrapperExecutable: crapper, trustedDryerExecutable: dryer };
}

function receipt(
  id: string,
  fingerprint: string,
  plan: { sources: string[]; tests: string[] },
  journal: CommandJournal,
  evidence: QualityVerifyEvidence,
): QualityRun {
  return {
    id,
    projectId: "0123456789abcdef0123",
    taskId: "verify-task",
    approvalRevisionId: "revision-1",
    specSha256: "a".repeat(64),
    planSha256: "b".repeat(64),
    level: "verify",
    ownerId: "owner",
    ownerPid: 42,
    status: "passed",
    fingerprint,
    startedAt: "2026-11-24T10:00:00.000Z",
    completedAt: "2026-11-24T10:01:00.000Z",
    commands: journal.snapshot(),
    sources: [...plan.sources],
    tests: [...plan.tests],
    coverage: evidence.coverage,
    crapper: evidence.crapper,
    dryer: evidence.dryer,
    mutation: null,
    wheel: evidence.wheel,
  };
}

function project(): string {
  const root = mkdtempSync(join(tmpdir(), "agentic-verify-profile-"));
  execFileSync("git", ["init", "-q", root]);
  mkdirSync(join(root, "tests"));
  writeFileSync(join(root, "app.py"), "VALUE = 1\n");
  writeFileSync(join(root, "tests", "test_app.py"), "def test_value():\n    assert True\n");
  writeFileSync(join(root, "ruff.py"), "import sys\nif '--version' in sys.argv: print('ruff 1.0.0')\n");
  writeFileSync(join(root, "mypy.py"), "import sys\nif '--version' in sys.argv: print('mypy 1.0.0')\n");
  writeFileSync(
    join(root, "pytest.py"),
    readFileSync(new URL("../tests/fixtures/python/pytest.py", import.meta.url), "utf8"),
  );
  const lcov = ["app.py", "coverage.py", "mypy.py", "pytest.py", "ruff.py"]
    .map((name) => `SF:${join(root, name)}\nDA:1,1\nend_of_record\n`)
    .join("");
  writeFileSync(
    join(root, "coverage.py"),
    `${[
      "import pathlib, sys",
      "if '--version' in sys.argv: print('Coverage.py, version 7.0.0')",
      "elif 'lcov' in sys.argv:",
      "    output = pathlib.Path(sys.argv[sys.argv.index('-o') + 1])",
      `    output.write_text(${JSON.stringify(lcov)})`,
    ].join("\n")}\n`,
  );
  return root;
}

async function wheelProject(failingSmoke = false): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "agentic-verify-wheel-"));
  execFileSync("git", ["init", "-q", root]);
  const environment = join(root, ".venv");
  await runFile(PYTHON, ["-m", "venv", "--system-site-packages", environment]);
  const python = join(environment, "bin", "python");
  const site = (await runFile(python, ["-c", "import site; print(site.getsitepackages()[0])"])).stdout.trim();
  mkdirSync(join(root, "samplepkg"));
  mkdirSync(join(root, "tests"));
  writeFileSync(join(root, "samplepkg", "__init__.py"), "VALUE = 1\n");
  writeFileSync(
    join(root, "tests", "test_public.py"),
    `import samplepkg\nfrom samplepkg import VALUE\ndef test_value():\n    assert VALUE == (2 if ${failingSmoke ? "True" : "False"} and "/site/" in samplepkg.__file__ else 1)\n`,
  );
  writeFileSync(
    join(root, "pyproject.toml"),
    '[build-system]\nrequires = []\nbuild-backend = "setuptools.build_meta:__legacy__"\n\n' +
      '[project]\nname = "samplepkg"\nversion = "0.1"\n',
  );
  writeFileSync(join(site, "ruff.py"), "import sys\nif '--version' in sys.argv: print('ruff 1.0.0')\n");
  writeFileSync(join(site, "mypy.py"), "import sys\nif '--version' in sys.argv: print('mypy 1.0.0')\n");
  writeFileSync(
    join(site, "coverage.py"),
    `${[
      "import pathlib, sys",
      "if '--version' in sys.argv: print('Coverage.py, version 7.0.0')",
      "elif 'lcov' in sys.argv:",
      "    output = pathlib.Path(sys.argv[sys.argv.index('-o') + 1])",
      `    output.write_text(${JSON.stringify(`SF:${join(root, "samplepkg", "__init__.py")}\nDA:1,1\nend_of_record\n`)})`,
    ].join("\n")}\n`,
  );
  writeFileSync(
    join(site, "pytest.py"),
    readFileSync(new URL("../tests/fixtures/python/pytest.py", import.meta.url), "utf8"),
  );
  const pytestMetadata = join(site, "pytest-1.0.0.dist-info");
  mkdirSync(pytestMetadata);
  writeFileSync(join(pytestMetadata, "METADATA"), "Metadata-Version: 2.1\nName: pytest\nVersion: 1.0.0\n");
  writeFileSync(
    join(pytestMetadata, "RECORD"),
    "pytest.py,,\npytest-1.0.0.dist-info/METADATA,,\npytest-1.0.0.dist-info/RECORD,,\n",
  );
  return root;
}

test("VERIFY generates fresh strict LCOV and runs prepared Crapper/Dryer executables", async (context) => {
  const root = project();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, ".coverage"), "stale");
  mkdirSync(join(root, "target", "coverage", "python"), { recursive: true });
  writeFileSync(join(root, "target", "coverage", "python", "lcov.info"), "stale-lcov");
  const profile = new PythonQualityProfile(root, {
    trustedPythonExecutable: PYTHON,
    ...qualityTools(root),
  });
  assert.ok(profile.prepareVerify);
  const plan = await profile.prepareVerify({
    projectId: "0123456789abcdef0123",
    taskId: "verify-task",
    approvalRevisionId: "revision-1",
    runId: "verify-1",
    fingerprint: "f".repeat(64),
  });
  const journal = new CommandJournal(structuredPythonExecutor(new ProcessExecutor()), root, 10_000);

  const result = await plan.execute(journal);

  assert.equal(result.coverage.runId, "verify-1");
  assert.deepEqual(result.coverage.sources, ["app.py", "coverage.py", "mypy.py", "pytest.py", "ruff.py"]);
  assert.equal(result.crapper.threshold, 10);
  assert.equal(result.dryer.threshold, 0.8);
  assert.deepEqual(result.wheel, {
    applicable: false,
    status: "not_applicable",
    reason: "no supported Python packaging metadata",
  });
  assert.equal(readFileSync(join(root, ".coverage"), "utf8"), "stale");
  assert.equal(readFileSync(join(root, "target", "coverage", "python", "lcov.info"), "utf8"), "stale-lcov");
  assert.match(readFileSync(join(root, ...result.coverage.artifact.split("/")), "utf8"), /^SF:/u);
  assert.deepEqual(
    journal.snapshot().map(({ kind, tool }) => [kind, tool]),
    [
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
    ],
  );
});

test("VERIFY receipt accepts a long tool probe and rejects substituted argv or probe output", async (context) => {
  const root = project();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    join(root, "ruff.py"),
    "import sys\nif '--version' in sys.argv:\n print('ruff 1.0.0', file=sys.stderr)\n print('details' * 600, file=sys.stderr)\n",
  );
  const profile = new PythonQualityProfile(root, {
    trustedPythonExecutable: PYTHON,
    ...qualityTools(root),
  });
  assert.ok(profile.prepareVerify);
  assert.ok(profile.assertVerifyEvidence);
  const fingerprint = "f".repeat(64);
  const plan = await profile.prepareVerify({
    projectId: "0123456789abcdef0123",
    taskId: "verify-task",
    approvalRevisionId: "revision-1",
    runId: "receipt-integrity",
    fingerprint,
  });
  const journal = new CommandJournal(structuredPythonExecutor(new ProcessExecutor()), root, 10_000);
  const result = await plan.execute(journal);
  const run = receipt("receipt-integrity", fingerprint, plan, journal, result);
  await profile.assertVerifyEvidence(plan, run);

  const invalidTool = structuredClone(run);
  const ruff = invalidTool.commands.find(({ kind, tool }) => kind === "tool" && tool === "ruff");
  assert.ok(ruff);
  ruff.outputExcerpt = "ruff ready";
  await assert.rejects(profile.assertVerifyEvidence(plan, invalidTool), /VERIFY tool probe is invalid/u);

  const argv = structuredClone(run);
  const step = argv.commands[7];
  assert.ok(step);
  step.command = ["/bin/true"];
  await assert.rejects(profile.assertVerifyEvidence(plan, argv), /command argv differs/u);

  const probe = structuredClone(run);
  const [python] = probe.commands;
  assert.ok(python);
  python.outputExcerpt = "AGENTIC_PYTHON_PROBE={}";
  await assert.rejects(profile.assertVerifyEvidence(plan, probe), /valid interpreter/u);
});

test("VERIFY rejects invalid, empty, and nonzero tool probes", async (context) => {
  const root = project();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = new PythonQualityProfile(root, { trustedPythonExecutable: PYTHON, ...qualityTools(root) });
  const plan = await profile.prepareVerify({
    projectId: "0123456789abcdef0123",
    taskId: "verify-task",
    approvalRevisionId: "revision-1",
    runId: "invalid-tool-probes",
    fingerprint: "f".repeat(64),
  });
  const cases = [
    { output: "ruff 1invalid", exit: 0, code: "INVALID_QUALITY_TOOL_OUTPUT" },
    { output: "", exit: 0, code: "INVALID_QUALITY_TOOL_OUTPUT" },
    { output: "ruff 1.0.0", exit: 3, code: "MISSING_QUALITY_TOOL" },
  ];
  for (const { output, exit, code } of cases) {
    writeFileSync(
      join(root, "ruff.py"),
      `import sys\nsys.stdout.write(${JSON.stringify(output)})\nsys.exit(${exit})\n`,
    );
    const journal = new CommandJournal(structuredPythonExecutor(new ProcessExecutor()), root, 10_000);
    await assert.rejects(plan.execute(journal), { code });
    const probe = journal.snapshot().at(-1);
    assert.equal(probe?.tool, "ruff");
    assert.equal(probe?.termination, "exit");
    assert.equal(probe?.exitCode, exit);
  }
});

test("VERIFY receipt rejects missing or changed immutable LCOV", async (context) => {
  for (const corruption of ["missing", "changed"] as const) {
    const root = project();
    context.after(() => rmSync(root, { recursive: true, force: true }));
    const profile = new PythonQualityProfile(root, {
      trustedPythonExecutable: PYTHON,
      ...qualityTools(root),
    });
    assert.ok(profile.prepareVerify);
    assert.ok(profile.assertVerifyEvidence);
    const fingerprint = "f".repeat(64);
    const id = `lcov-${corruption}`;
    const plan = await profile.prepareVerify({
      projectId: "0123456789abcdef0123",
      taskId: "verify-task",
      approvalRevisionId: "revision-1",
      runId: id,
      fingerprint,
    });
    const journal = new CommandJournal(structuredPythonExecutor(new ProcessExecutor()), root, 10_000);
    const result = await plan.execute(journal);
    const run = receipt(id, fingerprint, plan, journal, result);
    const artifact = join(root, ...result.coverage.artifact.split("/"));
    if (corruption === "missing") rmSync(artifact);
    else writeFileSync(artifact, "tampered\n");

    await assert.rejects(profile.assertVerifyEvidence(plan, run), /Published VERIFY LCOV/u);
  }
});

test("concurrent VERIFY runs cannot consume each other's LCOV", async (context) => {
  const root = project();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const runA = "coverage-race-a";
  const runB = "coverage-race-b";
  const keyA = createHash("sha256").update(runA).digest("hex");
  const keyB = createHash("sha256").update(runB).digest("hex");
  writeFileSync(
    join(root, "coverage.py"),
    `${[
      "import pathlib, sys",
      "if '--version' in sys.argv: print('Coverage.py, version 7.0.0')",
      "elif 'lcov' in sys.argv:",
      "    output = pathlib.Path(sys.argv[sys.argv.index('-o') + 1])",
      `    hit = 1 if ${JSON.stringify(keyA)} in str(output) else 2 if ${JSON.stringify(keyB)} in str(output) else 0`,
      "    root = pathlib.Path.cwd()",
      "    names = ['app.py', 'coverage.py', 'mypy.py', 'pytest.py', 'ruff.py']",
      "    output.write_text(''.join(f'SF:{root / name}\\nDA:1,{hit}\\nend_of_record\\n' for name in names))",
    ].join("\n")}\n`,
  );
  const tools = qualityTools(root);
  const started = join(root, ".coverage-a-consumed");
  const bDone = join(root, ".coverage-b-consumed");
  writeFileSync(
    tools.trustedCrapperExecutable,
    `${[
      "#!/usr/bin/python3",
      "import pathlib, sys, time",
      "if '--help' in sys.argv: print('Usage: crapper'); raise SystemExit(0)",
      "coverage = pathlib.Path('target/coverage/python/lcov.info')",
      "first = coverage.read_text()",
      `root = pathlib.Path(${JSON.stringify(root)})`,
      "if 'DA:1,1' in first:",
      "    (root / '.observed-a').write_text(first)",
      "    (root / '.coverage-a-consumed').write_text('ready')",
      "    deadline = time.monotonic() + 10",
      "    while not (root / '.coverage-b-consumed').exists() and time.monotonic() < deadline: time.sleep(0.01)",
      "    if coverage.read_text() != first: raise SystemExit('coverage A was replaced')",
      "elif 'DA:1,2' in first:",
      "    (root / '.observed-b').write_text(first)",
      "    (root / '.coverage-b-consumed').write_text('done')",
      "else: raise SystemExit('unexpected coverage')",
      "print('CRAP Report')",
    ].join("\n")}\n`,
    { mode: 0o755 },
  );
  const profileA = new PythonQualityProfile(root, { trustedPythonExecutable: PYTHON, ...tools });
  const profileB = new PythonQualityProfile(root, { trustedPythonExecutable: PYTHON, ...tools });
  assert.ok(profileA.prepareVerify);
  assert.ok(profileB.prepareVerify);
  const planA = await profileA.prepareVerify({
    projectId: "0123456789abcdef0123",
    taskId: "verify-task",
    approvalRevisionId: "revision-1",
    runId: runA,
    fingerprint: "a".repeat(64),
  });
  const planB = await profileB.prepareVerify({
    projectId: "0123456789abcdef0123",
    taskId: "verify-task",
    approvalRevisionId: "revision-1",
    runId: runB,
    fingerprint: "b".repeat(64),
  });
  const pendingA = planA.execute(new CommandJournal(structuredPythonExecutor(new ProcessExecutor()), root, 15_000));
  await waitFor(started);
  const pendingB = planB.execute(new CommandJournal(structuredPythonExecutor(new ProcessExecutor()), root, 15_000));
  const [evidenceA, evidenceB] = await Promise.all([pendingA, pendingB]);

  assert.match(readFileSync(join(root, ".observed-a"), "utf8"), /DA:1,1/u);
  assert.match(readFileSync(join(root, ".observed-b"), "utf8"), /DA:1,2/u);
  assert.notEqual(evidenceA.coverage.sha256, evidenceB.coverage.sha256);
  assert.match(readFileSync(join(root, ...evidenceA.coverage.artifact.split("/")), "utf8"), /DA:1,1/u);
  assert.match(readFileSync(join(root, ...evidenceB.coverage.artifact.split("/")), "utf8"), /DA:1,2/u);
  assert.equal(readFileSync(bDone, "utf8"), "done");
});

test("Dryer duplicate output fails VERIFY even with exit zero", async (context) => {
  const root = project();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const dryer = join(root, "dryer");
  writeFileSync(
    dryer,
    "#!/bin/sh\nif [ \"$1\" = \"--help\" ]; then echo 'Usage: dryer'; else echo 'DUPLICATE score=0.91'; fi\n",
    { mode: 0o755 },
  );
  const crapper = join(root, "crapper");
  writeFileSync(
    crapper,
    "#!/bin/sh\nif [ \"$1\" = \"--help\" ]; then echo 'Usage: crapper'; else echo 'CRAP Report'; fi\n",
    { mode: 0o755 },
  );
  const profile = new PythonQualityProfile(root, {
    trustedPythonExecutable: PYTHON,
    trustedCrapperExecutable: crapper,
    trustedDryerExecutable: dryer,
  });
  assert.ok(profile.prepareVerify);
  const plan = await profile.prepareVerify({
    projectId: "0123456789abcdef0123",
    taskId: "verify-task",
    approvalRevisionId: "revision-1",
    runId: "verify-2",
    fingerprint: "f".repeat(64),
  });

  await assert.rejects(
    plan.execute(new CommandJournal(structuredPythonExecutor(new ProcessExecutor()), root, 10_000)),
    (error: unknown) => error instanceof WorkflowError && error.code === "DRYER_DUPLICATES",
  );
});

test("empty, foreign, or incomplete LCOV is rejected before Crapper", async (context) => {
  for (const invalid of ["empty", "foreign", "missing"] as const) {
    const root = project();
    context.after(() => rmSync(root, { recursive: true, force: true }));
    const foreign = join(tmpdir(), "foreign.py");
    const records =
      invalid === "empty"
        ? ""
        : invalid === "foreign"
          ? `SF:${foreign}\nDA:1,1\nend_of_record\n`
          : `SF:${join(root, "app.py")}\nDA:1,1\nend_of_record\n`;
    writeFileSync(
      join(root, "coverage.py"),
      `${[
        "import pathlib, sys",
        "if '--version' in sys.argv: print('Coverage.py, version 7.0.0')",
        "elif 'lcov' in sys.argv:",
        "    output = pathlib.Path(sys.argv[sys.argv.index('-o') + 1])",
        `    output.write_text(${JSON.stringify(records)})`,
      ].join("\n")}\n`,
    );
    const profile = new PythonQualityProfile(root, {
      trustedPythonExecutable: PYTHON,
      ...qualityTools(root),
    });
    assert.ok(profile.prepareVerify);
    const plan = await profile.prepareVerify({
      projectId: "0123456789abcdef0123",
      taskId: "verify-task",
      approvalRevisionId: "revision-1",
      runId: `verify-${invalid}`,
      fingerprint: "f".repeat(64),
    });
    const journal = new CommandJournal(structuredPythonExecutor(new ProcessExecutor()), root, 10_000);

    await assert.rejects(
      plan.execute(journal),
      (error: unknown) => error instanceof WorkflowError && error.code === "INVALID_COVERAGE_ARTIFACT",
    );
    assert.equal(journal.snapshot().at(-1)?.tool, "coverage-validate");
    assert.equal(journal.snapshot().at(-1)?.exitCode, 1);
  }
});

test("applicable wheel is built, hashed, installed, provenance-checked, and smoke-tested", async (context) => {
  const root = await wheelProject();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, ".gitignore"), "local.dat\n");
  writeFileSync(join(root, "local.dat"), "ignored");
  writeFileSync(join(root, "tests", "local.dat"), "ignored");
  writeFileSync(join(root, "tests", "fixture data.txt"), "42");
  writeFileSync(join(root, "tests", "helper.py"), "VALUE = 42\n");
  const profile = new PythonQualityProfile(root, {
    ...qualityTools(root),
  });
  assert.ok(profile.prepareVerify);
  const plan = await profile.prepareVerify({
    projectId: "0123456789abcdef0123",
    taskId: "verify-task",
    approvalRevisionId: "revision-1",
    runId: "verify-wheel",
    fingerprint: "f".repeat(64),
  });
  const executor = structuredPythonExecutor(new ProcessExecutor());
  const journal = new CommandJournal(
    {
      async execute(command, options) {
        if (command.includes("wheel")) {
          const build = command.at(-1) ?? "";
          assert.throws(() => readFileSync(join(build, "local.dat")), { code: "ENOENT" });
          assert.throws(() => readFileSync(join(build, "tests", "local.dat")), { code: "ENOENT" });
        }
        if (command.some((argument) => argument.includes("AGENTIC_WHEEL_TEST_BRIDGE_V1"))) {
          const smoke = command.at(-3) ?? "";
          assert.equal(readFileSync(join(smoke, "tests", "fixture data.txt"), "utf8"), "42");
          assert.equal(readFileSync(join(smoke, "tests", "helper.py"), "utf8"), "VALUE = 42\n");
          assert.throws(() => readFileSync(join(smoke, "tests", "local.dat")), { code: "ENOENT" });
        }
        return await executor.execute(command, options);
      },
    },
    root,
    30_000,
  );

  const result = await plan.execute(journal);
  assert.ok(profile.assertVerifyEvidence);
  await profile.assertVerifyEvidence(plan, receipt("verify-wheel", "f".repeat(64), plan, journal, result));

  assert.equal(result.wheel.status, "verified");
  assert.equal(result.wheel.applicable, true);
  if (result.wheel.status !== "verified") assert.fail("wheel did not verify");
  assert.match(result.wheel.artifact ?? "", /\.whl$/u);
  assert.match(result.wheel.sha256 ?? "", /^[0-9a-f]{64}$/u);
  assert.deepEqual(result.wheel.imports, ["samplepkg"]);
  assert.deepEqual(
    journal
      .snapshot()
      .slice(-6)
      .map(({ tool }) => tool),
    ["wheel-build", "wheel-inspect", "wheel-install", "wheel-import-provenance", "wheel-test-toolchain", "wheel-smoke"],
  );
});

test("wheel smoke failure records failed wheel evidence and fails VERIFY", async (context) => {
  const root = await wheelProject(true);
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = new PythonQualityProfile(root, {
    ...qualityTools(root),
  });
  assert.ok(profile.prepareVerify);
  const plan = await profile.prepareVerify({
    projectId: "0123456789abcdef0123",
    taskId: "verify-task",
    approvalRevisionId: "revision-1",
    runId: "verify-wheel-fail",
    fingerprint: "f".repeat(64),
  });
  const journal = new CommandJournal(structuredPythonExecutor(new ProcessExecutor()), root, 30_000);

  await assert.rejects(
    plan.execute(journal),
    (error: unknown) => error instanceof WorkflowError && error.code === "QUALITY_CHECK_FAILED",
  );
  assert.equal(plan.snapshot().wheel.status, "failed");
  assert.equal(journal.snapshot().at(-1)?.tool, "wheel-smoke");
  const coverage = plan.snapshot().coverage;
  assert(coverage);
  assert(existsSync(join(root, coverage.artifact)));
});

test("wheel build failure is journaled and marks wheel failed", async (context) => {
  const root = await wheelProject();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    join(root, "pyproject.toml"),
    '[build-system]\nrequires = []\nbuild-backend = "missing.backend"\n\n' +
      '[project]\nname = "samplepkg"\nversion = "0.1"\n',
  );
  const profile = new PythonQualityProfile(root, {
    ...qualityTools(root),
  });
  assert.ok(profile.prepareVerify);
  const plan = await profile.prepareVerify({
    projectId: "0123456789abcdef0123",
    taskId: "verify-task",
    approvalRevisionId: "revision-1",
    runId: "verify-build-fail",
    fingerprint: "f".repeat(64),
  });
  const journal = new CommandJournal(structuredPythonExecutor(new ProcessExecutor()), root, 30_000);

  await assert.rejects(plan.execute(journal), /wheel-build failed/u);
  assert.equal(plan.snapshot().wheel.status, "failed");
  assert.equal(journal.snapshot().at(-1)?.tool, "wheel-build");
});

test("wheel import provenance rejects an origin that points at the source checkout", async (context) => {
  const root = await wheelProject();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    join(root, "samplepkg", "__init__.py"),
    `VALUE = 1\n__file__ = ${JSON.stringify(join(root, "samplepkg", "__init__.py"))}\n`,
  );
  const profile = new PythonQualityProfile(root, {
    ...qualityTools(root),
  });
  assert.ok(profile.prepareVerify);
  const plan = await profile.prepareVerify({
    projectId: "0123456789abcdef0123",
    taskId: "verify-task",
    approvalRevisionId: "revision-1",
    runId: "verify-provenance-fail",
    fingerprint: "f".repeat(64),
  });
  const journal = new CommandJournal(structuredPythonExecutor(new ProcessExecutor()), root, 30_000);

  await assert.rejects(plan.execute(journal), /wheel-import-provenance failed/u);
  assert.equal(plan.snapshot().wheel.status, "failed");
  assert.equal(journal.snapshot().at(-1)?.tool, "wheel-import-provenance");
});

test("wheel staging rejects inventory links before any build runs", async (context) => {
  const root = await wheelProject();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const outside = mkdtempSync(join(tmpdir(), "agentic-wheel-outside-"));
  context.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, "data.txt"), "outside project");
  symlinkSync(join(outside, "data.txt"), join(root, "tests", "link.txt"));
  const profile = new PythonQualityProfile(root, qualityTools(root));
  const plan = await profile.prepareVerify({
    projectId: "0123456789abcdef0123",
    taskId: "verify-task",
    approvalRevisionId: "revision-1",
    runId: "verify-wheel-link",
    fingerprint: "f".repeat(64),
  });
  const journal = new CommandJournal(structuredPythonExecutor(new ProcessExecutor()), root, 30_000);
  await assert.rejects(plan.execute(journal), { code: "WHEEL_SMOKE_SYMLINK" });
  assert.equal(journal.snapshot().at(-1)?.tool, "wheel-applicability");
});

test("VERIFY leaves coverage unpublished when a later subprocess has unconfirmed cleanup", async (context) => {
  const root = project();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = new PythonQualityProfile(root, { trustedPythonExecutable: PYTHON, ...qualityTools(root) });
  const plan = await profile.prepareVerify({
    projectId: "0123456789abcdef0123",
    taskId: "verify-task",
    approvalRevisionId: "revision-1",
    runId: "verify-uncertain-cleanup",
    fingerprint: "f".repeat(64),
  });
  const error = new WorkflowError("PROCESS_GROUP_CLEANUP_FAILED", "Cleanup could not be confirmed");
  const executor = structuredPythonExecutor(new ProcessExecutor());
  const journal = new CommandJournal(
    {
      execute(command, options) {
        if (command.some((argument) => argument.includes("AGENTIC_WHEEL_APPLICABILITY="))) throw error;
        return executor.execute(command, options);
      },
    },
    root,
    10_000,
  );

  await assert.rejects(plan.execute(journal), (actual) => actual === error);
  assert.equal(journal.snapshot().at(-1)?.tool, "dryer");
  const coverage = plan.snapshot().coverage;
  assert(coverage);
  assert.equal(existsSync(join(root, coverage.artifact)), false);
});

for (const phase of ["coverage", "wheel"] as const) {
  for (const unconfirmed of [false, true]) {
    const cleanup = unconfirmed ? "unconfirmed" : "confirmed";
    test(`VERIFY handles ${phase} workspace cleanup when process cleanup is ${cleanup}`, async (context) => {
      const root = phase === "wheel" ? await wheelProject() : project();
      context.after(() => rmSync(root, { recursive: true, force: true }));
      const profile = new PythonQualityProfile(root, qualityTools(root));
      const plan = await profile.prepareVerify({
        projectId: "0123456789abcdef0123",
        taskId: "verify-task",
        approvalRevisionId: "revision-1",
        runId: "verify-cleanup",
        fingerprint: "f".repeat(64),
      });
      const error = new WorkflowError(
        unconfirmed ? "PROCESS_GROUP_CLEANUP_FAILED" : "QUALITY_CHECK_FAILED",
        "Fixture command failed",
      );
      const executor = structuredPythonExecutor(new ProcessExecutor());
      let scratch: string | undefined;
      const journal = new CommandJournal(
        {
          execute(command, options) {
            if (phase === "wheel" && command.includes("--wheel-dir")) {
              const path = options.cwd;
              assert.equal(dirname(path), tmpdir());
              assert.match(basename(path), /^agentic-wheel-/u);
              context.after(() => rmSync(path, { recursive: true, force: true }));
              scratch = path;
              throw error;
            }
            if (phase === "coverage" && command.includes("lcov")) {
              const data = options.env?.COVERAGE_FILE;
              assert(data);
              scratch = dirname(data);
              throw error;
            }
            return executor.execute(command, options);
          },
        },
        root,
        10_000,
      );

      await assert.rejects(plan.execute(journal), (actual) => actual === error);
      assert(scratch);
      assert.equal(existsSync(scratch), unconfirmed);
      const coverage = plan.snapshot().coverage;
      if (phase === "wheel") {
        assert(coverage);
        assert.equal(existsSync(join(root, coverage.artifact)), !unconfirmed);
        assert.equal(plan.snapshot().wheel.status, "failed");
      } else {
        assert.equal(coverage, null);
      }
    });
  }
}
