import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkflowError } from "../src/core/errors.ts";
import { CommandJournal, type QualityRepository, type QualityRun, QualityService } from "../src/core/quality.ts";
import { ProcessExecutor } from "../src/infrastructure/process-executor.ts";
import { PythonQualityProfile } from "../src/infrastructure/python-quality-profile.ts";
import { structuredPythonExecutor } from "../src/infrastructure/python-test-evidence.ts";

const PYTHON = "/usr/bin/python3";

async function waitFor(path: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (readFileSync(path, { flag: "a+" }).length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Timed out waiting for ${path}`);
}

function project(mutatorBody: string, mutatorHelp = "Usage: mutator\n") {
  const root = mkdtempSync(join(tmpdir(), "agentic-full-profile-"));
  execFileSync("git", ["init", "-q", root]);
  mkdirSync(join(root, "tests"));
  writeFileSync(join(root, "app.py"), "def value():\n    return 1\n");
  writeFileSync(join(root, "tests", "test_app.py"), "def test_value():\n    assert True\n");
  writeFileSync(join(root, "ruff.py"), "import sys\nif '--version' in sys.argv: print('ruff 1.0.0')\n");
  writeFileSync(join(root, "mypy.py"), "import sys\nif '--version' in sys.argv: print('mypy 1.0.0')\n");
  writeFileSync(
    join(root, "pytest.py"),
    readFileSync(new URL("../tests/fixtures/python/pytest.py", import.meta.url), "utf8"),
  );
  const sources = ["app.py", "coverage.py", "mypy.py", "pytest.py", "ruff.py"];
  const lcov = sources.map((name) => `SF:${join(root, name)}\nDA:1,1\nend_of_record\n`).join("");
  writeFileSync(
    join(root, "coverage.py"),
    "import pathlib,sys\nif '--version' in sys.argv: print('Coverage.py, version 7.0.0')\n" +
      `elif 'lcov' in sys.argv: pathlib.Path(sys.argv[sys.argv.index('-o')+1]).write_text(${JSON.stringify(lcov)})\n`,
  );
  const tools = join(root, ".quality-tools");
  mkdirSync(tools);
  const crapper = join(tools, "crapper");
  const dryer = join(tools, "dryer");
  const mutator = join(tools, "mutator");
  writeFileSync(
    crapper,
    "#!/usr/bin/python3\nimport pathlib,sys\nif '--help' in sys.argv: print('Usage: crapper')\n" +
      "elif pathlib.Path('target/coverage/python/lcov.info').is_file(): print('CRAP Report')\nelse: raise SystemExit(1)\n",
    { mode: 0o755 },
  );
  writeFileSync(
    dryer,
    "#!/usr/bin/python3\nimport sys\nprint('Usage: dryer' if '--help' in sys.argv else 'No duplicate candidates found.')\n",
    { mode: 0o755 },
  );
  writeFileSync(
    mutator,
    `#!/usr/bin/python3\nimport pathlib,sys,time\nif '--help' in sys.argv:\n sys.stdout.write(${JSON.stringify(mutatorHelp)})\n raise SystemExit(0)\n${mutatorBody}\n`,
    { mode: 0o755 },
  );
  return {
    root,
    options: {
      trustedPythonExecutable: PYTHON,
      trustedCrapperExecutable: crapper,
      trustedDryerExecutable: dryer,
      trustedMutatorExecutable: mutator,
    },
  };
}

test("FULL runs Mutator against its private source and Coverage workspace", async (context) => {
  const help = `Usage: mutator\n${"long help line\n".repeat(400)}`;
  const fixture = project(
    "assert pathlib.Path('target/coverage/python/lcov.info').is_file()\n" +
      "assert pathlib.Path('tests/test_app.py').is_file()\n" +
      "assert not pathlib.Path('local.dat').exists()\n" +
      "assert not pathlib.Path('deleted.dat').exists()\n" +
      "assert pathlib.Path('fixture.dat').read_text() == 'fixture'\n" +
      "assert pathlib.Path('coverage.ini').read_text() == 'project config'\n" +
      "pathlib.Path('app.py').write_text('private mutation')\n" +
      "print('Function Namespace Killed Survived Uncovered Sites Score')\n" +
      "print('Total sample 2 0 1 3 100.0%')",
    help,
  );
  context.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  writeFileSync(join(fixture.root, ".gitignore"), "local.dat\nfixture.dat\n");
  writeFileSync(join(fixture.root, "local.dat"), "ignored");
  writeFileSync(join(fixture.root, "fixture.dat"), "fixture");
  writeFileSync(join(fixture.root, "coverage.ini"), "project config");
  writeFileSync(join(fixture.root, "deleted.dat"), "tracked");
  execFileSync("git", ["-C", fixture.root, "add", "-f", "fixture.dat", "deleted.dat"]);
  rmSync(join(fixture.root, "deleted.dat"));
  const profile = new PythonQualityProfile(fixture.root, fixture.options);
  assert.ok(profile.prepareFull);
  const plan = await profile.prepareFull({
    projectId: "0123456789abcdef0123",
    taskId: "full-task",
    approvalRevisionId: "revision-1",
    runId: "full-private",
    fingerprint: "f".repeat(64),
  });
  const journal = new CommandJournal(structuredPythonExecutor(new ProcessExecutor()), fixture.root, 10_000);

  const result = await plan.executeFull(journal);

  assert.deepEqual(result.mutation, {
    status: "verified",
    runId: "full-private",
    coverageRunId: "full-private",
    coverageSha256: result.coverage.sha256,
    command: result.mutation.command,
    exitCode: 0,
    termination: "exit",
    outputSha256: journal.snapshot().find(({ kind, tool }) => kind === "check" && tool === "mutator")?.outputSha256,
    processed: 2,
    killed: 2,
    survived: 0,
    uncovered: 1,
    score: 1,
    policy: "all_executed_killed",
  });
  assert.equal(readFileSync(join(fixture.root, "app.py"), "utf8"), "def value():\n    return 1\n");
  const mutationCommand = journal.snapshot().find(({ kind, tool }) => kind === "check" && tool === "mutator");
  assert.ok(mutationCommand);
  assert.deepEqual(result.mutation.command, mutationCommand.command);
  const scratch = mutationCommand.command[mutationCommand.command.indexOf("--root") + 1];
  assert.ok(scratch);
  assert.throws(() => readFileSync(scratch), /ENOENT/u);
  const receipt: QualityRun = {
    id: "full-private",
    projectId: "0123456789abcdef0123",
    taskId: "full-task",
    approvalRevisionId: "revision-1",
    specSha256: "a".repeat(64),
    planSha256: "b".repeat(64),
    level: "full",
    ownerId: "owner",
    ownerPid: 42,
    status: "passed",
    fingerprint: "f".repeat(64),
    startedAt: "2026-11-24T10:00:00.000Z",
    completedAt: "2026-11-24T10:01:00.000Z",
    commands: journal.snapshot(),
    sources: [...plan.sources],
    tests: [...plan.tests],
    coverage: result.coverage,
    crapper: result.crapper,
    dryer: result.dryer,
    mutation: result.mutation,
    wheel: result.wheel,
  };
  assert.ok(profile.assertFullEvidence);
  await profile.assertFullEvidence(plan, receipt);
  const probe = receipt.commands.find(({ kind, tool }) => kind === "tool" && tool === "mutator");
  assert.ok(probe);
  assert.match(probe.outputExcerpt, /^Usage: mutator/u);
  assert.ok(help.startsWith(probe.outputExcerpt));
  assert.ok(Buffer.byteLength(probe.outputExcerpt) <= 4_000);
  assert.equal(probe.termination, "exit");
  assert.equal(probe.exitCode, 0);
  const stdout = createHash("sha256").update(help).digest();
  const stderr = createHash("sha256").digest();
  assert.equal(probe.outputSha256, createHash("sha256").update(stdout).update(stderr).digest("hex"));
  const substituted = structuredClone(receipt);
  const mutationIndex = substituted.commands.findIndex(({ kind, tool }) => kind === "check" && tool === "mutator");
  const substitutedMutation = substituted.commands[mutationIndex];
  assert.ok(substitutedMutation);
  substitutedMutation.command[0] = "/bin/true";
  await assert.rejects(profile.assertFullEvidence(plan, substituted), /command argv differs/u);
});

test("FULL rejects exit-zero output without trustworthy mutation totals", async (context) => {
  const fixture = project("print('nothing to run')");
  context.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const profile = new PythonQualityProfile(fixture.root, fixture.options);
  assert.ok(profile.prepareFull);
  const plan = await profile.prepareFull({
    projectId: "0123456789abcdef0123",
    taskId: "full-task",
    approvalRevisionId: "revision-1",
    runId: "full-invalid",
    fingerprint: "f".repeat(64),
  });

  await assert.rejects(
    plan.executeFull(new CommandJournal(structuredPythonExecutor(new ProcessExecutor()), fixture.root, 10_000)),
    (error: unknown) => error instanceof WorkflowError && error.code === "INVALID_MUTATION_OUTPUT",
  );
});

test("FULL rejects surviving mutants and zero executed mutations", async (context) => {
  for (const [name, body, code] of [
    ["survived", "print('Total sample 1 1 0 2 50.0%')\nraise SystemExit(3)", "SURVIVING_MUTANTS"],
    ["empty", "print('Total sample 0 0 1 1 n/a')", "NO_EXECUTED_MUTATIONS"],
  ] as const) {
    const fixture = project(body);
    context.after(() => rmSync(fixture.root, { recursive: true, force: true }));
    const profile = new PythonQualityProfile(fixture.root, fixture.options);
    assert.ok(profile.prepareFull);
    const plan = await profile.prepareFull({
      projectId: "0123456789abcdef0123",
      taskId: "full-task",
      approvalRevisionId: "revision-1",
      runId: `full-${name}`,
      fingerprint: "f".repeat(64),
    });
    const journal = new CommandJournal(structuredPythonExecutor(new ProcessExecutor()), fixture.root, 10_000);
    await assert.rejects(
      plan.executeFull(journal),
      (error: unknown) => error instanceof WorkflowError && error.code === code,
    );
    const evidence = plan.snapshot().mutation;
    assert.equal(evidence?.status, "failed", `${name} must retain failed mutation evidence`);
    if (evidence?.status !== "failed") throw new Error("Missing failed mutation evidence");
    assert.equal(evidence.reason, code);
    assert.equal(evidence.exitCode, name === "survived" ? 3 : 0);
    assert.equal(evidence.termination, "exit");
    assert.equal(evidence.processed, name === "survived" ? 2 : 0);
    assert.equal(evidence.survived, name === "survived" ? 1 : 0);
    const command = journal.snapshot().find(({ tool, kind }) => tool === "mutator" && kind === "check");
    assert.ok(command);
    assert.equal(evidence.outputSha256, command.outputSha256);
    assert.deepEqual(evidence.command, command.command);
  }
});

test("FULL reports an actual Mutator execution error separately from malformed output", async (context) => {
  const fixture = project("print('baseline failed')\nraise SystemExit(2)");
  context.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const profile = new PythonQualityProfile(fixture.root, fixture.options);
  assert.ok(profile.prepareFull);
  const plan = await profile.prepareFull({
    projectId: "0123456789abcdef0123",
    taskId: "full-task",
    approvalRevisionId: "revision-1",
    runId: "full-error",
    fingerprint: "f".repeat(64),
  });

  const journal = new CommandJournal(structuredPythonExecutor(new ProcessExecutor()), fixture.root, 10_000);
  await assert.rejects(
    plan.executeFull(journal),
    (error: unknown) => error instanceof WorkflowError && error.code === "MUTATION_RUN_FAILED",
  );
  const evidence = plan.snapshot().mutation;
  assert.equal(evidence?.status, "failed");
  if (evidence?.status !== "failed") throw new Error("Missing failed mutation evidence");
  assert.equal(evidence.reason, "MUTATION_RUN_FAILED");
  assert.equal(evidence.exitCode, 2);
  assert.equal(evidence.termination, "exit");
  assert.equal(evidence.processed, null);
  assert.equal(evidence.score, null);
});

test("a failed FULL stores structured Mutation audit evidence without granting readiness", async (context) => {
  const fixture = project("print('Total sample 1 1 0 2 50.0%')\nraise SystemExit(3)");
  context.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const runs: QualityRun[] = [];
  const repository: QualityRepository = {
    reserve(run) {
      runs.push(structuredClone(run));
    },
    finish(run) {
      const index = runs.findIndex((item) => item.id === run.id);
      assert.notEqual(index, -1);
      runs[index] = structuredClone(run);
    },
    latest(projectId, level) {
      return runs.findLast((run) => run.projectId === projectId && run.level === level);
    },
  };
  const service = new QualityService({
    project: { id: "0123456789abcdef0123", root: fixture.root },
    repository,
    profile: new PythonQualityProfile(fixture.root, fixture.options),
    executor: structuredPythonExecutor(new ProcessExecutor()),
    activeContext: () => ({
      taskId: "task-1",
      approvalRevisionId: "approval-1",
      specSha256: "a".repeat(64),
      planSha256: "b".repeat(64),
    }),
    fingerprint: async () => "f".repeat(64),
    ownerPid: process.pid,
    timeoutMs: 10_000,
  });

  await assert.rejects(
    service.runFull(),
    (error: unknown) => error instanceof WorkflowError && error.code === "SURVIVING_MUTANTS",
  );
  const failed = repository.latest("0123456789abcdef0123", "full");
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.mutation?.status, "failed");
  if (failed?.mutation?.status !== "failed") throw new Error("Expected failed Mutation audit record");
  assert.equal(failed.mutation.processed, 2);
  assert.equal(failed.mutation.survived, 1);
  assert.equal(failed.mutation.reason, "SURVIVING_MUTANTS");
  assert.equal(failed.mutation.runId, failed.id);
  await assert.rejects(
    service.readyFull(),
    (error: unknown) => error instanceof WorkflowError && error.code === "FAILED_FULL_RECEIPT",
  );
});

test("FULL refuses Mutation when live sources differ from the Coverage snapshot", async (context) => {
  const fixture = project("print('must not run')");
  context.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  writeFileSync(
    fixture.options.trustedDryerExecutable,
    "#!/usr/bin/python3\nimport pathlib,sys\n" +
      "if '--help' in sys.argv: print('Usage: dryer')\n" +
      `else:\n pathlib.Path(${JSON.stringify(join(fixture.root, "app.py"))}).write_text('changed')\n print('No duplicate candidates found.')\n`,
    { mode: 0o755 },
  );
  const profile = new PythonQualityProfile(fixture.root, fixture.options);
  assert.ok(profile.prepareFull);
  const plan = await profile.prepareFull({
    projectId: "0123456789abcdef0123",
    taskId: "full-task",
    approvalRevisionId: "revision-1",
    runId: "full-source-change",
    fingerprint: "f".repeat(64),
  });

  await assert.rejects(
    plan.executeFull(new CommandJournal(structuredPythonExecutor(new ProcessExecutor()), fixture.root, 10_000)),
    (error: unknown) => error instanceof WorkflowError && error.code === "MUTATION_SOURCE_CHANGED",
  );
});

test("FULL mutation timeout is journaled and removes the private workspace", async (context) => {
  const fixture = project("time.sleep(5)");
  context.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const profile = new PythonQualityProfile(fixture.root, fixture.options);
  assert.ok(profile.prepareFull);
  const plan = await profile.prepareFull({
    projectId: "0123456789abcdef0123",
    taskId: "full-task",
    approvalRevisionId: "revision-1",
    runId: "full-timeout",
    fingerprint: "f".repeat(64),
  });
  const journal = new CommandJournal(
    structuredPythonExecutor(new ProcessExecutor({ killGraceMs: 10 })),
    fixture.root,
    500,
  );

  await assert.rejects(
    plan.executeFull(journal),
    (error: unknown) => error instanceof WorkflowError && error.code === "QUALITY_COMMAND_TIMEOUT",
  );
  const mutationCommand = journal.snapshot().find(({ kind, tool }) => kind === "check" && tool === "mutator");
  assert.ok(mutationCommand);
  const evidence = plan.snapshot().mutation;
  assert.equal(evidence?.status, "failed");
  if (evidence?.status !== "failed") throw new Error("Missing failed mutation evidence");
  assert.equal(evidence.reason, "QUALITY_COMMAND_TIMEOUT");
  assert.equal(evidence.termination, "timeout");
  assert.equal(evidence.outputSha256, mutationCommand.outputSha256);
  const scratch = mutationCommand.command[mutationCommand.command.indexOf("--root") + 1];
  assert.ok(scratch);
  assert.throws(() => readFileSync(scratch), /ENOENT/u);
});

test("FULL mutation cancellation terminates Mutator and removes the private workspace", async (context) => {
  const fixture = project("print('unused')");
  context.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const marker = join(fixture.root, ".mutator-started");
  writeFileSync(
    fixture.options.trustedMutatorExecutable,
    "#!/usr/bin/python3\nimport pathlib,sys,time\n" +
      "if '--help' in sys.argv: print('Usage: mutator')\n" +
      `else:\n pathlib.Path(${JSON.stringify(marker)}).write_text('started')\n time.sleep(5)\n`,
    { mode: 0o755 },
  );
  const profile = new PythonQualityProfile(fixture.root, fixture.options);
  assert.ok(profile.prepareFull);
  const plan = await profile.prepareFull({
    projectId: "0123456789abcdef0123",
    taskId: "full-task",
    approvalRevisionId: "revision-1",
    runId: "full-cancel",
    fingerprint: "f".repeat(64),
  });
  const controller = new AbortController();
  const journal = new CommandJournal(
    structuredPythonExecutor(new ProcessExecutor({ killGraceMs: 10 })),
    fixture.root,
    10_000,
    controller.signal,
  );
  const pending = plan.executeFull(journal);
  await waitFor(marker);
  controller.abort();

  await assert.rejects(
    pending,
    (error: unknown) => error instanceof WorkflowError && error.code === "QUALITY_COMMAND_CANCELLED",
  );
  const mutationCommand = journal.snapshot().find(({ kind, tool }) => kind === "check" && tool === "mutator");
  assert.ok(mutationCommand);
  const evidence = plan.snapshot().mutation;
  assert.equal(evidence?.status, "failed");
  if (evidence?.status !== "failed") throw new Error("Missing failed mutation evidence");
  assert.equal(evidence.reason, "QUALITY_COMMAND_CANCELLED");
  assert.equal(evidence.termination, "cancelled");
  assert.equal(evidence.outputSha256, mutationCommand.outputSha256);
  const scratch = mutationCommand.command[mutationCommand.command.indexOf("--root") + 1];
  assert.ok(scratch);
  assert.throws(() => readFileSync(scratch), /ENOENT/u);
});

test("FULL fails before execution when the trusted Mutator executable is missing", async (context) => {
  const fixture = project("print('unused')");
  context.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const profile = new PythonQualityProfile(fixture.root, {
    ...fixture.options,
    trustedMutatorExecutable: join(fixture.root, "missing-mutator"),
  });
  assert.ok(profile.prepareFull);

  await assert.rejects(
    profile.prepareFull({
      projectId: "0123456789abcdef0123",
      taskId: "full-task",
      approvalRevisionId: "revision-1",
      runId: "full-missing",
      fingerprint: "f".repeat(64),
    }),
    (error: unknown) => error instanceof WorkflowError && error.code === "MISSING_QUALITY_TOOL",
  );
});

test("concurrent FULL runs keep source, Coverage, and Mutation workspaces separate", async (context) => {
  const fixture = project(
    "time.sleep(0.1)\n" +
      "assert pathlib.Path('target/coverage/python/lcov.info').is_file()\n" +
      "assert pathlib.Path('tests/test_app.py').is_file()\n" +
      "print('Total sample 2 0 0 2 100.0%')",
  );
  context.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const profileA = new PythonQualityProfile(fixture.root, fixture.options);
  const profileB = new PythonQualityProfile(fixture.root, fixture.options);
  assert.ok(profileA.prepareFull);
  assert.ok(profileB.prepareFull);
  const planA = await profileA.prepareFull({
    projectId: "0123456789abcdef0123",
    taskId: "full-task",
    approvalRevisionId: "revision-1",
    runId: "full-a",
    fingerprint: "a".repeat(64),
  });
  const planB = await profileB.prepareFull({
    projectId: "0123456789abcdef0123",
    taskId: "full-task",
    approvalRevisionId: "revision-1",
    runId: "full-b",
    fingerprint: "b".repeat(64),
  });
  const journalA = new CommandJournal(structuredPythonExecutor(new ProcessExecutor()), fixture.root, 10_000);
  const journalB = new CommandJournal(structuredPythonExecutor(new ProcessExecutor()), fixture.root, 10_000);

  const [resultA, resultB] = await Promise.all([planA.executeFull(journalA), planB.executeFull(journalB)]);

  assert.notEqual(resultA.coverage.artifact, resultB.coverage.artifact);
  const rootOf = (journal: CommandJournal) => {
    const record = journal.snapshot().find(({ kind, tool }) => kind === "check" && tool === "mutator");
    assert.ok(record);
    return record.command[record.command.indexOf("--root") + 1];
  };
  const scratchA = rootOf(journalA);
  const scratchB = rootOf(journalB);
  assert.ok(scratchA && scratchB);
  assert.notEqual(scratchA, scratchB);
  assert.throws(() => readFileSync(scratchA), /ENOENT/u);
  assert.throws(() => readFileSync(scratchB), /ENOENT/u);
  assert.equal(readFileSync(join(fixture.root, "app.py"), "utf8"), "def value():\n    return 1\n");
});

test("native FAST VERIFY FULL persist real pytest hook evidence through the same mechanism", async (context) => {
  const fixture = project("print('Total sample 2 0 0 2 100.0%')");
  context.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const prepared = process.env.AGENTIC_EVIDENCE_PYTHON ?? PYTHON;
  execFileSync(prepared, ["-m", "venv", "--without-pip", join(fixture.root, ".venv")]);
  const python = join(fixture.root, ".venv/bin/python");
  const site = execFileSync(python, ["-c", "import site; print(site.getsitepackages()[0])"], {
    encoding: "utf8",
  }).trim();
  const preparedSite = execFileSync(prepared, ["-c", "import site; print(site.getsitepackages()[0])"], {
    encoding: "utf8",
  }).trim();
  writeFileSync(join(site, "prepared-test-tools.pth"), `${preparedSite}\n`);
  rmSync(join(fixture.root, "pytest.py"));
  rmSync(join(fixture.root, "coverage.py"));
  const runs: QualityRun[] = [];
  const repository: QualityRepository = {
    reserve(run) {
      runs.push(run);
    },
    finish(run) {
      const index = runs.findIndex((item) => item.id === run.id);
      runs[index] = structuredClone(run);
    },
    latest(projectId, level) {
      return runs.findLast((run) => run.projectId === projectId && run.level === level);
    },
  };
  let sequence = 0;
  const service = new QualityService({
    project: { id: "real-pytest", root: fixture.root },
    repository,
    profile: new PythonQualityProfile(fixture.root, fixture.options),
    executor: structuredPythonExecutor(new ProcessExecutor()),
    activeContext: () => ({
      taskId: "task",
      approvalRevisionId: "revision",
      specSha256: "a".repeat(64),
      planSha256: "b".repeat(64),
    }),
    fingerprint: async () => "f".repeat(64),
    runId: () => `real-${++sequence}`,
  });
  for (const level of ["Fast", "Verify", "Full"] as const) {
    const result = await service[`run${level}`]();
    assert.equal(result.status, "passed");
    const evidence = result.commands.find(
      (step) => step.tool === (level === "Fast" ? "pytest" : "pytest-coverage") && step.kind === "check",
    )?.testEvidence;
    assert.equal(evidence?.report.framework, "pytest");
    assert.equal(evidence?.report.tests[0]?.status, "passed");
    await service[`ready${level}`]();
  }
});
