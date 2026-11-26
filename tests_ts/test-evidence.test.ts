import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { assertTestResult, parseTestReport, testEvidenceDigest } from "../src/core/test-evidence.ts";
import { ProcessExecutor } from "../src/infrastructure/process-executor.ts";
import { structuredPythonExecutor, uvRunPrefix } from "../src/infrastructure/python-test-evidence.ts";

const binding = { projectId: "p", taskId: "t", approvalRevisionId: "a", runId: "r", fingerprint: "f" };

test("real unittest RED checks test identity and literal assertion message", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agentic-structured-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  await writeFile(
    join(root, "test_value.py"),
    "import unittest\nclass Value(unittest.TestCase):\n def test_value(self):\n  self.assertEqual(1, 2, 'missing value')\n",
  );
  const command = ["/usr/bin/python3", "-m", "unittest", "discover"];
  const result = await structuredPythonExecutor(new ProcessExecutor()).execute(command, {
    cwd: root,
    timeoutMs: 5000,
    testRun: binding,
  });
  const expected = { testId: "test_value.Value.test_value", reason: "missing value" };
  assertTestResult(result, binding, expected, "red");
  assert.throws(() => assertTestResult(result, binding, { ...expected, testId: "other" }, "red"));
  assert.throws(() => assertTestResult(result, binding, { ...expected, reason: "other" }, "red"));
});

const pytestPython = process.env.AGENTIC_EVIDENCE_PYTHON ?? "/usr/bin/python3";

async function runSource(
  t: import("node:test").TestContext,
  framework: "pytest" | "unittest",
  source: string,
  args: string[] = [],
) {
  const root = await mkdtemp(join(tmpdir(), "agentic-evidence-case-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  await writeFile(join(root, "test_case.py"), source);
  const command = [
    framework === "pytest" ? pytestPython : (process.env.AGENTIC_UNITTEST_PYTHON ?? "/usr/bin/python3"),
    "-m",
    framework,
    ...(framework === "unittest" ? ["discover"] : []),
    ...args,
  ];
  const result = await structuredPythonExecutor(new ProcessExecutor()).execute(command, {
    cwd: root,
    timeoutMs: 5000,
    testRun: binding,
  });
  return { root, result };
}

for (const framework of ["pytest", "unittest"] as const) {
  const id = framework === "pytest" ? "test_case.py::test_value" : "test_case.Case.test_value";
  const expected = { testId: id, reason: "approved message" };
  const code = (body: string) =>
    framework === "pytest"
      ? `def test_value():\n ${body}\n`
      : `import unittest\nclass Case(unittest.TestCase):\n def test_value(self):\n  ${body}\n`;
  test(`${framework}: real assertion RED, GREEN and report integrity`, async (t) => {
    const { result } = await runSource(t, framework, code("assert False, 'approved message'"));
    assertTestResult(result, binding, expected, "red");
    assert.throws(() => assertTestResult(result, binding, { ...expected, reason: "Approved Message" }, "red"));
    assert.throws(() => assertTestResult(result, { ...binding, runId: "replay" }, expected, "red"));
    assert.throws(() => assertTestResult({ ...result, exitCode: 0 }, binding, expected, "red"));
    assert.throws(() => assertTestResult({ ...result, termination: "timeout" }, binding, expected, "red"));
    const corrupt = structuredClone(result);
    assert(corrupt.testEvidence);
    const failedEvent = corrupt.testEvidence.report.tests[0]?.events.find((event) => event.outcome === "failed");
    assert(failedEvent);
    failedEvent.outcome = "passed";
    assert.throws(() => assertTestResult(corrupt, binding, expected, "red"));
    const { result: green } = await runSource(t, framework, code("assert True"));
    assertTestResult(green, binding, expected, "green");
    assertTestResult(green, binding, expected, "refactor");
    assert.throws(() => assertTestResult(green, binding, { ...expected, testId: "missing" }, "green"));
  });
  test(`${framework}: import, non-assertion, zero tests and additional failures cannot confirm RED`, async (t) => {
    const sources = [
      "import nonexistent_agentic_module\n",
      code("raise ValueError('approved message')"),
      "VALUE = 1\n",
      code("assert False, 'approved message'") +
        (framework === "pytest"
          ? "def test_other():\n assert False, 'other'\n"
          : " def test_other(self):\n  assert False, 'other'\n"),
    ];
    for (const source of sources) {
      const { result } = await runSource(t, framework, source);
      assert.throws(() => assertTestResult(result, binding, expected, "red"));
      assert.throws(() => assertTestResult(result, binding, undefined, "green"));
    }
  });
  test(`${framework}: fixture assertions never stand in for call assertions`, async (t) => {
    for (const phase of ["setup", "teardown"]) {
      const source =
        framework === "pytest"
          ? `import pytest\n@pytest.fixture(autouse=True)\ndef fixture():\n ${phase === "setup" ? "assert False, 'approved message'\n yield" : "yield\n assert False, 'approved message'"}\ndef test_value():\n assert True\n`
          : `import unittest\nclass Case(unittest.TestCase):\n def ${phase === "setup" ? "setUp" : "tearDown"}(self):\n  assert False, 'approved message'\n def test_value(self):\n  assert True\n`;
      const { result } = await runSource(t, framework, source);
      assert.throws(() => assertTestResult(result, binding, expected, "red"));
    }
  });
  test(`${framework}: skipped, xfail and unexpected success do not fulfill a required test`, async (t) => {
    const marks =
      framework === "pytest"
        ? ["@pytest.mark.skip(reason='skip')", "@pytest.mark.xfail", "@pytest.mark.xfail"]
        : ["@unittest.skip('skip')", "@unittest.expectedFailure", "@unittest.expectedFailure"];
    for (const [index, mark] of marks.entries()) {
      const body = index === 2 ? "assert True" : "assert False, 'approved message'";
      const source =
        framework === "pytest"
          ? `import pytest\n${mark}\ndef test_value():\n ${body}\n`
          : `import unittest\nclass Case(unittest.TestCase):\n ${mark}\n def test_value(self):\n  ${body}\n`;
      const { result } = await runSource(t, framework, source);
      assert.throws(() => assertTestResult(result, binding, expected, "red"));
      assert.throws(() => assertTestResult(result, binding, expected, "green"));
    }
  });
  test(`${framework}: collected ignored files cannot be accepted`, async (t) => {
    const { root, result } = await runSource(t, framework, code("assert True"));
    assertTestResult(result, binding, undefined, "green");
    await writeFile(join(root, ".gitignore"), "test_case.py\n");
    const repeated = await structuredPythonExecutor(new ProcessExecutor()).execute(result.command, {
      cwd: root,
      timeoutMs: 5000,
      testRun: binding,
    });
    assert.throws(() => assertTestResult(repeated, binding, undefined, "green"));
  });
}

test("pytest parametrization preserves full custom node IDs", async (t) => {
  const { result } = await runSource(
    t,
    "pytest",
    "import pytest\n@pytest.mark.parametrize('value', [1,2], ids=['first','second'])\ndef test_value(value):\n assert value == 1, 'approved message'\n",
  );
  assertTestResult(result, binding, { testId: "test_case.py::test_value[second]", reason: "approved message" }, "red");
});

test("unittest subtests preserve parent/custom IDs and actual failing messages", async (t) => {
  const { result } = await runSource(
    t,
    "unittest",
    "import unittest\nclass Case(unittest.TestCase):\n def id(self): return 'custom-id'\n def test_value(self):\n  for value in [1,2]:\n   with self.subTest(value=value):\n    self.assertEqual(value, 1, 'approved message')\n",
  );
  assertTestResult(result, binding, { testId: "custom-id", reason: "approved message" }, "red");
  assert(result.testEvidence?.report.tests[0]?.events.some((event) => event.subtestId?.includes("value=2")));
});

test("missing, malformed, oversized and reused private reports are rejected", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agentic-report-channel-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  for (const body of [
    "",
    "open(sys.argv[3], 'w').write('broken')",
    "open(sys.argv[3], 'w').write('x' * (4*1024*1024+1))",
    "import json; json.dump({'version': 1, 'runId': 'previous'}, open(sys.argv[3], 'w'))",
  ]) {
    const executable = join(root, "python");
    await writeFile(executable, `#!/usr/bin/python3\nimport sys\n${body}\n`, { mode: 0o700 });
    const result = await structuredPythonExecutor(new ProcessExecutor()).execute([executable, "-m", "pytest"], {
      cwd: root,
      timeoutMs: 5000,
      testRun: binding,
    });
    assert.equal(result.exitCode, 0);
    assert(result.testEvidenceFailure);
    assert.throws(() => assertTestResult(result, binding, undefined, "green"), { code: "INVALID_TEST_EVIDENCE" });
  }
});

test("real framework timeout and cancellation cannot confirm RED", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agentic-evidence-stop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  await writeFile(
    join(root, "test_wait.py"),
    "import time,unittest\nclass Case(unittest.TestCase):\n def test_wait(self): time.sleep(10)\n",
  );
  for (const mode of ["timeout", "cancelled"] as const) {
    const controller = new AbortController();
    const timer = mode === "cancelled" ? setTimeout(() => controller.abort(), 100) : undefined;
    try {
      const result = await structuredPythonExecutor(new ProcessExecutor({ killGraceMs: 10 })).execute(
        ["/usr/bin/python3", "-m", "unittest", "discover"],
        { cwd: root, timeoutMs: mode === "timeout" ? 100 : 5000, signal: controller.signal, testRun: binding },
      );
      assert.equal(result.termination, mode);
      assert.throws(() =>
        assertTestResult(result, binding, { testId: "test_wait.Case.test_wait", reason: "message" }, "red"),
      );
    } finally {
      clearTimeout(timer);
    }
  }
});

test("schema and internal-consistency validation rejects contradictory reports even with a fresh digest", async (t) => {
  const { result } = await runSource(
    t,
    "unittest",
    "import unittest\nclass Case(unittest.TestCase):\n def test_value(self): self.assertTrue(True)\n",
  );
  const evidence = result.testEvidence;
  assert(evidence);
  const raw = JSON.stringify(evidence.report);
  for (const invalid of [
    "null",
    "[]",
    "{}",
    "{",
    raw.replace('"version":1', '"version":1,"version":1'),
    raw.replace('"framework":"unittest"', '"framework":"unknown"'),
    raw.replace('"completed":true', '"completed":null'),
    raw.replace('"exitCode":0', '"exitCode":-1'),
    raw.replace('"tests":[', '"tests":null,"unused":['),
  ]) {
    assert.throws(() => parseTestReport(invalid, evidence.report.runId));
  }
  const changes: ((item: NonNullable<typeof evidence>) => void)[] = [
    (item) => {
      item.report.completed = false;
    },
    (item) => {
      item.report.collected = [];
    },
    (item) => {
      item.report.tests = [];
    },
    (item) => {
      item.report.collected.push({ ...(item.report.collected[0] as { id: string; file: string }) });
    },
    (item) => {
      const row = item.report.tests[0];
      assert(row);
      row.events = [];
    },
    (item) => {
      const row = item.report.tests[0];
      assert(row);
      row.id = "other";
    },
    (item) => {
      const row = item.report.tests[0];
      assert(row);
      row.file = "/outside.py";
    },
    (item) => {
      const row = item.report.tests[0];
      assert(row);
      row.status = "failed";
    },
    (item) => {
      const row = item.report.tests[0];
      assert(row);
      row.status = "skipped";
    },
    (item) => {
      const row = item.report.tests[0];
      assert(row);
      row.status = "xfailed";
    },
    (item) => {
      const row = item.report.tests[0]?.events[0];
      assert(row);
      row.exception = { type: "AssertionError", message: "oops", assertion: true };
    },
    (item) => {
      item.files = [];
    },
    (item) => {
      item.executedCommand = [];
    },
    (item) => {
      item.originalCommand = [];
    },
    (item) => {
      item.root = "relative";
    },
    (item) => {
      item.process.outputSha256 = "b".repeat(64);
    },
    (item) => {
      item.report.errors.push({ phase: "runner", type: "RuntimeError", message: "oops", assertion: false });
    },
  ];
  for (const change of changes) {
    const altered = structuredClone(evidence);
    change(altered);
    const { sha256: _old, ...content } = altered;
    altered.sha256 = testEvidenceDigest(content);
    assert.throws(() => assertTestResult({ ...result, testEvidence: altered }, binding, undefined, "green"));
  }
});

test("nonmandatory skips and expected failures are allowed alongside an actual required pass", async (t) => {
  const { result } = await runSource(
    t,
    "pytest",
    "import pytest\ndef test_value(): assert True\n@pytest.mark.skip(reason='optional')\ndef test_optional(): pass\n@pytest.mark.xfail\ndef test_future(): assert False\n",
  );
  assertTestResult(result, binding, { testId: "test_case.py::test_value", reason: "unused for green" }, "green", [
    "test_case.py",
  ]);
  assert.throws(() => assertTestResult(result, binding, undefined, "green", ["missing.py"]));
});

test("duplicate custom unittest IDs and partial failfast execution are rejected", async (t) => {
  const source =
    "import unittest\nclass Case(unittest.TestCase):\n def id(self): return 'same'\n def test_a(self): assert False, 'reason'\n def test_b(self): assert True\n";
  for (const args of [[], ["-f"]]) {
    const { result } = await runSource(t, "unittest", source, args);
    assert.throws(() => assertTestResult(result, binding, { testId: "same", reason: "reason" }, "red"));
  }
});

test("a skipped unittest subtest cannot hide inside a mandatory passing parent", async (t) => {
  const { result } = await runSource(
    t,
    "unittest",
    "import unittest\nclass Case(unittest.TestCase):\n def test_value(self):\n  with self.subTest(value=1): self.skipTest('optional branch')\n  with self.subTest(value=2): self.assertTrue(True)\n",
  );
  assert.throws(() =>
    assertTestResult(result, binding, { testId: "test_case.Case.test_value", reason: "required" }, "green"),
  );
});

test("an ignored symlink test origin cannot masquerade as its inventory target", async (t) => {
  const { root, result } = await runSource(t, "pytest", "def test_value(): assert True\n");
  await writeFile(join(root, ".gitignore"), "test_alias.py\n");
  await symlink("test_case.py", join(root, "test_alias.py"));
  const aliased = await structuredPythonExecutor(new ProcessExecutor()).execute(result.command, {
    cwd: root,
    timeoutMs: 5000,
    testRun: binding,
  });
  assert.throws(() => assertTestResult(aliased, binding, undefined, "green"));
});

test("real unittest class fixtures and runner exceptions remain diagnostic errors", async (t) => {
  for (const method of ["setUpClass", "tearDownClass"]) {
    const { result } = await runSource(
      t,
      "unittest",
      `import unittest\nclass Case(unittest.TestCase):\n @classmethod\n def ${method}(cls): raise AssertionError('fixture assertion')\n def test_value(self): assert True\n`,
    );
    assert(result.testEvidence?.report.errors.length);
    assert.throws(() =>
      assertTestResult(result, binding, { testId: "test_case.Case.test_value", reason: "fixture assertion" }, "red"),
    );
  }
  const { result } = await runSource(
    t,
    "unittest",
    "import unittest\nclass Case(unittest.TestCase):\n @classmethod\n def setUpClass(cls): raise unittest.SkipTest('class skip')\n def test_value(self): assert True\n",
  );
  assert.throws(() => assertTestResult(result, binding, undefined, "green"));
  const invalidArgs = await runSource(t, "unittest", "", ["--unknown-option"]);
  assert.equal(invalidArgs.result.testEvidence?.report.completed, false);
});

test("pytest marker arguments stay with their runner across command forms", async (t) => {
  const { root } = await runSource(t, "pytest", "def test_setup(): pass\n");
  await writeFile(join(root, "pytest.ini"), "[pytest]\nmarkers =\n pytest: test marker\n unittest: test marker\n");
  await writeFile(
    join(root, "test_case.py"),
    "import pytest\n@pytest.mark.pytest\ndef test_pytest(): pass\n@pytest.mark.unittest\ndef test_unittest(): pass\n",
  );
  const directory = dirname(pytestPython);
  const executor = structuredPythonExecutor(new ProcessExecutor());
  for (const runner of [
    [join(directory, "pytest")],
    [join(directory, "py.test")],
    [pytestPython, "-m", "pytest"],
    [join(directory, "python3"), "-m", "pytest"],
  ]) {
    for (const marker of ["pytest", "unittest"]) {
      const result = await executor.execute([...runner, "-m", marker], {
        cwd: root,
        timeoutMs: 5000,
        testRun: binding,
      });
      assert.deepEqual(
        result.testEvidence?.report.tests.map(({ id }) => id),
        [`test_case.py::test_${marker}`],
        runner.join(" "),
      );
      assertTestResult(result, binding, undefined, "green");
    }
  }
});

test("a redigested passing parent cannot include a skipped subtest", async (t) => {
  const { result } = await runSource(
    t,
    "unittest",
    "import unittest\nclass Case(unittest.TestCase):\n def test_value(self):\n  with self.subTest(value=1): self.assertTrue(True)\n",
  );
  const expected = { testId: "test_case.Case.test_value", reason: "required" };
  assertTestResult(result, binding, expected, "green");
  const evidence = structuredClone(result.testEvidence);
  const row = evidence?.report.tests[0];
  assert(evidence && row);
  row.events.push({
    phase: "call",
    outcome: "skipped",
    exception: null,
    subtestId: "test_case.Case.test_value (value=2)",
  });
  const { sha256: _old, ...content } = evidence;
  evidence.sha256 = testEvidenceDigest(content);
  assert.throws(
    () => assertTestResult({ ...result, testEvidence: evidence }, binding, expected, "green"),
    /Contradictory passing test/u,
  );
});

for (const framework of ["unittest", "pytest"] as const) {
  test(`${framework}: fixture-like names in user helpers preserve unittest call phase`, async (t) => {
    const { result } = await runSource(
      t,
      framework,
      "import unittest\ndef doCleanups(): raise AssertionError('approved')\ndef _callCleanup(): doCleanups()\ndef _callTearDown(): _callCleanup()\ndef _callSetUp(): _callTearDown()\nclass Case(unittest.TestCase):\n def test_value(self): _callSetUp()\n",
    );
    const testId = framework === "pytest" ? "test_case.py::Case::test_value" : "test_case.Case.test_value";
    assertTestResult(result, binding, { testId, reason: "approved" }, "red");
  });
}

for (const framework of ["unittest", "pytest"] as const) {
  test(`${framework}: real unittest fixture and cleanup assertions never confirm RED`, async (t) => {
    for (const [method, body, phase] of [
      ["setUp", "raise AssertionError('fixture')", "setup"],
      ["tearDown", "raise AssertionError('fixture')", "teardown"],
      ["setUp", "self.addCleanup(self.fail, 'fixture')", "teardown"],
    ] as const) {
      const { result } = await runSource(
        t,
        framework,
        `import unittest\nclass Case(unittest.TestCase):\n def ${method}(self): ${body}\n def test_value(self): pass\n`,
      );
      const row = result.testEvidence?.report.tests[0];
      assert.equal(row?.status, "error", method);
      assert.equal(row.events.find((event) => event.outcome === "failed")?.phase, phase);
      assert.throws(() => assertTestResult(result, binding, { testId: row.id, reason: "fixture" }, "red"));
    }
  });
}

test("native pytest reports its own phase when a user helper resembles a fixture", async (t) => {
  const { result } = await runSource(
    t,
    "pytest",
    "def _callTearDown(): raise AssertionError('approved')\ndef test_value(): _callTearDown()\n",
  );
  assertTestResult(result, binding, { testId: "test_case.py::test_value", reason: "approved" }, "red");
});

test("contradictory optional statuses reject otherwise permissible GREEN with a fresh digest", async (t) => {
  const { result } = await runSource(
    t,
    "unittest",
    "import unittest\nclass Case(unittest.TestCase):\n def test_value(self): pass\n @unittest.expectedFailure\n def test_future(self): raise ValueError('expected by unittest')\n @unittest.skip('optional')\n def test_optional(self): pass\n",
  );
  assertTestResult(result, binding, undefined, "green");
  for (const [from, to, message] of [
    ["xfailed", "failed", /Failed case requires assertion failures/u],
    ["xfailed", "skipped", /Contradictory skipped test/u],
    ["skipped", "xfailed", /Contradictory expected failure/u],
    ["skipped", "error", /Failure has no failed event/u],
    ["passed", "xpassed", /Unexpected test errors or successes/u],
  ] as const) {
    const evidence = structuredClone(result.testEvidence);
    const row = evidence?.report.tests.find(({ status }) => status === from);
    assert(evidence && row);
    row.status = to;
    const { sha256: _old, ...content } = evidence;
    evidence.sha256 = testEvidenceDigest(content);
    assert.throws(() => assertTestResult({ ...result, testEvidence: evidence }, binding, undefined, "green"), message);
  }
});

test("fixed uv prefix preserves the runner position for pytest and unittest", async (t) => {
  const { root } = await runSource(t, "pytest", "def test_setup(): pass\n");
  const uv = process.env.AGENTIC_UV_EXECUTABLE ?? join(homedir(), ".local/bin/uv");
  await writeFile(join(root, "pyproject.toml"), '[project]\nname = "test-evidence-fixture"\nversion = "0.1.0"\n');
  execFileSync(uv, ["lock", "--offline", "--no-python-downloads", "--project", root, "--python", pytestPython], {
    stdio: "pipe",
  });
  await writeFile(join(root, "pytest.ini"), "[pytest]\nmarkers =\n unittest: evidence marker\n");
  await mkdir(join(root, "cases"));
  await writeFile(
    join(root, "cases/test_marker.py"),
    "import pytest\n@pytest.mark.unittest\ndef test_marker(): pass\n",
  );
  await writeFile(
    join(root, "test_case.py"),
    "import unittest\nclass Case(unittest.TestCase):\n def test_value(self): pass\n",
  );
  const executor = structuredPythonExecutor(new ProcessExecutor());
  const env = { ...process.env, UV_PROJECT_ENVIRONMENT: dirname(dirname(pytestPython)) };
  for (const [framework, runner] of [
    ["pytest", ["pytest", "-m", "unittest", "cases/test_marker.py"]],
    ["pytest", ["python", "-m", "pytest", "-m", "unittest", "cases/test_marker.py"]],
    ["unittest", ["python", "-m", "unittest", "discover"]],
  ] as const) {
    const result = await executor.execute([...uvRunPrefix(uv, root), ...runner], {
      cwd: root,
      timeoutMs: 5000,
      testRun: binding,
      env,
    });
    assert.equal(result.testEvidence?.report.framework, framework, result.outputExcerpt);
    assertTestResult(result, binding, undefined, "green");
  }
});

test("non-runner commands and their arguments pass through unchanged", async (t) => {
  const { root } = await runSource(
    t,
    "unittest",
    "import unittest\nclass Case(unittest.TestCase):\n def test_value(self): pass\n",
  );
  const executor = structuredPythonExecutor(new ProcessExecutor());
  const command = [
    "/usr/bin/python3",
    "-c",
    "print('probe')",
    "pytest",
    "-m",
    "unittest",
    "# AGENTIC_WHEEL_TEST_BRIDGE_V1",
  ];
  const result = await executor.execute(command, { cwd: root, timeoutMs: 5000, testRun: binding });
  assert.equal(result.stdout.trim(), "probe");
  assert.equal(result.testEvidence, undefined);
});
