import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execute = promisify(execFile);
const MUTATOR = join(homedir(), ".local", "share", "opencode-agentic", "tools", "mutator", "mutator");

test("installed Mutator consumes existing LCOV and kills a real Python mutant", async (context) => {
  if (!existsSync(MUTATOR)) {
    context.skip("installed Mutator is unavailable");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "agentic-real-mutator-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "tests"));
  mkdirSync(join(root, "target", "coverage", "python"), { recursive: true });
  writeFileSync(join(root, "app.py"), "def is_positive(value):\n    return value > 0\n");
  writeFileSync(
    join(root, "tests", "test_app.py"),
    "import unittest\nfrom app import is_positive\n\n" +
      "class AppTests(unittest.TestCase):\n" +
      "    def test_boundary(self):\n" +
      "        self.assertFalse(is_positive(0))\n" +
      "        self.assertTrue(is_positive(1))\n",
  );
  writeFileSync(
    join(root, "target", "coverage", "python", "lcov.info"),
    `SF:${join(root, "app.py")}\nDA:1,1\nDA:2,1\nend_of_record\n`,
  );

  const result = await execute(
    MUTATOR,
    [
      "--use-existing-coverage",
      "--mutate-all",
      "--test-command",
      "/usr/bin/python3 -m unittest discover -s tests -q",
      "--max-workers",
      "2",
      "app.py",
    ],
    { cwd: root, timeout: 20_000 },
  );

  assert.equal(result.stderr.includes("Traceback"), false, result.stderr);
  assert.match(result.stdout, /^Total\s+[1-9]\d*\s+0\s+\d+\s+\d+\s+100\.0%\s*$/mu);
  assert.equal(readFileSync(join(root, "app.py"), "utf8"), "def is_positive(value):\n    return value > 0\n");
});
