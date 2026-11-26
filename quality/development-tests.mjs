import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const setupHint = "Run npm run setup:test, or set AGENTIC_EVIDENCE_PYTHON to an absolute prepared interpreter path.";

export function developmentTestEnvironment(projectRoot = root, environment = process.env) {
  const python = environment.AGENTIC_EVIDENCE_PYTHON ?? join(projectRoot, ".venv-dev/bin/python");
  if (!isAbsolute(python))
    throw new Error(`DEVELOPMENT_TEST_PREREQUISITES: interpreter must be absolute. ${setupHint}`);
  const requirements = readFileSync(join(root, "requirements-dev-test.txt"), "utf8").trim().split("\n");
  const probe = spawnSync(
    python,
    [
      "-c",
      "import importlib.metadata as m, json, sys; expected=json.loads(sys.argv[1]); actual={n:m.version(n) for n in expected}; assert actual == expected, f'Expected {expected}; found {actual}'",
      JSON.stringify(Object.fromEntries(requirements.map((line) => line.split("==")))),
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  if (probe.error || probe.status !== 0)
    throw new Error(
      `DEVELOPMENT_TEST_PREREQUISITES: ${python}: ${probe.error?.message ?? probe.stderr.trim()}. ${setupHint}`,
    );
  return { ...environment, AGENTIC_EVIDENCE_PYTHON: python };
}

function prepare() {
  const directory = join(root, ".venv-dev");
  for (const [command, args] of [
    ["python3", ["-m", "venv", directory]],
    [join(directory, "bin/python"), ["-m", "pip", "install", "-r", join(root, "requirements-dev-test.txt")]],
  ]) {
    const result = spawnSync(command, args, { stdio: "inherit" });
    if (result.error || result.status !== 0)
      throw new Error(`Development environment preparation failed: ${result.error?.message ?? result.status}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const [action, ...args] = process.argv.slice(2);
    if (action === "prepare") prepare();
    const env = developmentTestEnvironment();
    if (action === "test" || action === "integration") {
      const command = action === "test" ? process.execPath : env.AGENTIC_EVIDENCE_PYTHON;
      const arguments_ =
        action === "test"
          ? ["--test", ...args, "tests_ts/*.test.ts"]
          : ["-m", "unittest", "discover", "-s", "tests_integration", "-p", "test_*.py", "-v"];
      const result = spawnSync(command, arguments_, { env, stdio: "inherit" });
      if (result.error) throw result.error;
      process.exitCode = result.status ?? 1;
    } else if (action !== "check" && action !== "prepare")
      throw new Error("Usage: development-tests.mjs prepare|check|test|integration [node test options]");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
