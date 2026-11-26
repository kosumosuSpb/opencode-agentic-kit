import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyProjectFiles } from "../../src/infrastructure/project-file-copy.ts";
import { projectFilePaths } from "../../src/infrastructure/git.ts";
import { ProcessExecutor } from "../../src/infrastructure/process-executor.ts";

const python = process.env.AGENTIC_EVIDENCE_PYTHON ?? "/usr/bin/python3";
const executor = new ProcessExecutor();
const scratch = await mkdtemp(join(tmpdir(), "agentic-staged-experiment-"));
const results = [];
async function run(name, command, cwd, extra = {}) {
  const result = await executor.execute(command, { cwd, timeoutMs: 30_000, ...extra });
  results.push({ name, exitCode: result.exitCode, termination: result.termination, output: result.outputExcerpt.slice(-1600) });
  return result;
}
try {
  for (const layout of ["flat", "src"]) {
    const original = join(scratch, layout, "original");
    const staged = join(scratch, layout, "stage");
    const sources = layout === "src" ? "src" : ".";
    await mkdir(join(original, sources, "sample"), { recursive: true });
    await mkdir(join(original, "tests"));
    await mkdir(staged, { recursive: true });
    execFileSync("git", ["init", "-q", original]);
    await writeFile(join(original, ".gitignore"), "ignored_dependency.py\n");
    await writeFile(join(original, sources, "sample", "__init__.py"), "import ignored_dependency\nVALUE = ignored_dependency.VALUE\n");
    await writeFile(join(original, "ignored_dependency.py"), "VALUE = 7\n");
    await writeFile(join(original, "tests", "test_sample.py"), "import unittest\nfrom sample import VALUE\nclass Sample(unittest.TestCase):\n def test_value(self): self.assertEqual(VALUE, 7)\n");
    await copyProjectFiles(original, await projectFilePaths(original), staged);
    const environment = { ...process.env, PYTHONPATH: layout === "src" ? join(original, "src") : "", PYTHONDONTWRITEBYTECODE: "1" };
    for (const framework of ["pytest", "unittest"]) {
      const args = framework === "pytest" ? ["-q", "tests"] : ["discover", "-s", "tests"];
      await run(`${layout}-${framework}-checkout`, [python, "-m", framework, ...args], original, { env: environment });
      await run(`${layout}-${framework}-stage`, [python, "-m", framework, ...args], staged, { env: { ...environment, PYTHONPATH: layout === "src" ? join(staged, "src") : "" } });
    }
    await run(`${layout}-stage-inherited-PYTHONPATH`, [python, "-m", "pytest", "-q", "tests"], staged, { env: { ...environment, PYTHONPATH: [original, join(original, sources)].join(":") } });
    await writeFile(join(original, sources, "sample", "__init__.py"), "def value(number):\n    return number + 1\nVALUE = value(6)\n");
    await writeFile(join(original, "tests/test_sample.py"), "import unittest,subprocess,sys\nfrom sample import value\nclass Sample(unittest.TestCase):\n def test_value(self): self.assertEqual(value(6), 7)\n def test_child(self): subprocess.run([sys.executable, '-c', 'from sample import value; assert value(6) == 7'], check=True)\n");
    await rm(staged, { recursive: true });
    await mkdir(staged);
    await copyProjectFiles(original, await projectFilePaths(original), staged);
    const stagedEnv = { ...environment, PYTHONPATH: layout === "src" ? join(staged, "src") : "", COVERAGE_FILE: join(staged, ".coverage") };
    const coverageConfig = join(staged, "coverage.ini");
    await writeFile(coverageConfig, "[run]\npatch = subprocess\nrelative_files = True\n");
    await run(`${layout}-pytest-cov`, [python, "-m", "pytest", "-q", "--cov=.", "--cov-report=", `--cov-config=${coverageConfig}`, "tests"], staged, { env: stagedEnv });
    await run(`${layout}-lcov`, [python, "-m", "coverage", "lcov", "-o", "lcov.info"], staged, { env: stagedEnv });
    results.push({ name: `${layout}-lcov-paths`, paths: (await readFile(join(staged, "lcov.info"), "utf8")).split("\n").filter((line) => line.startsWith("SF:")) });
    await writeFile(join(staged, "type_input.py"), "import ignored_dependency\nVALUE = ignored_dependency.VALUE\n");
    await run(`${layout}-mypy-stage`, [python, "-m", "mypy", "--no-incremental", "type_input.py"], staged, { env: stagedEnv });
    await run(`${layout}-mypy-inherited-path`, [python, "-m", "mypy", "--no-incremental", "--follow-untyped-imports", "type_input.py"], staged, { env: { ...stagedEnv, MYPYPATH: original } });
    for (const tool of ["crapper", "dryer", "mutator"]) {
      const executable = join(process.env.HOME, ".local/share/opencode-agentic/tools", tool, ".venv/bin", tool);
      if (!existsSync(executable)) { results.push({ name: tool, status: "NOT RUN: executable missing" }); continue; }
      if (tool === "crapper") {
        await mkdir(join(staged, "target/coverage/python"), { recursive: true });
        await writeFile(join(staged, "target/coverage/python/lcov.info"), await readFile(join(staged, "lcov.info")));
      }
      const source = join(sources, "sample/__init__.py");
      const args = tool === "crapper" ? ["--use-existing-coverage", "--threshold", "10", source] : tool === "dryer" ? ["--threshold", "0.8", source] : ["--root", staged, "--use-existing-coverage", "--mutate-all", "--test-command", `${python} -m pytest -q tests`, "--max-workers", "1", source];
      await run(`${layout}-${tool}`, [executable, ...args], staged, { env: stagedEnv });
    }
    // Explicit temporary environment setup; never change the prepared interpreter environment.
    const venv = join(scratch, layout, "venv");
    await run(`${layout}-temporary-environment`, [python, "-m", "venv", venv], scratch);
    const localPython = join(venv, "bin/python");
    const site = execFileSync(localPython, ["-c", "import site; print(site.getsitepackages()[0])"], { encoding: "utf8" }).trim();
    const toolsite = execFileSync(python, ["-c", "import site; print(site.getsitepackages()[0])"], { encoding: "utf8" }).trim();
    await writeFile(join(site, "prepared-tools.pth"), `${toolsite}\n/usr/lib/python3/dist-packages\n`);
    await writeFile(join(original, "pyproject.toml"), `[build-system]\nrequires = ["setuptools"]\nbuild-backend = "setuptools.build_meta"\n[project]\nname = "staged-sample"\nversion = "0.1"\n[tool.setuptools.packages.find]\nwhere = ["${sources}"]\ninclude = ["sample*"]\n`);
    await run(`${layout}-editable-install`, [localPython, "-m", "pip", "install", "--no-index", "--no-deps", "--no-build-isolation", "-e", original], scratch);
    // In a src project the editable finder/PTH can expose the checkout even after staging.
    await run(`${layout}-editable-origin`, [localPython, "-c", "import sample; print(sample.__file__)"], staged, { env: { ...environment, PYTHONPATH: "" } });
    await writeFile(join(site, "checkout.pth"), `${original}\n${join(original, sources)}\n`);
    await rm(join(staged, sources, "sample"), { recursive: true });
    await run(`${layout}-pth-leak`, [localPython, "-c", "import sample,sys; print(sample.__file__); print(sys.path)"], staged, { env: { ...environment, PYTHONPATH: "" } });
    // uv resolves an explicitly prepared external environment without syncing it.
    const uv = process.env.AGENTIC_UV_EXECUTABLE ?? join(process.env.HOME, ".local/bin/uv");
    await run(`${layout}-uv-lock`, [uv, "lock", "--offline", "--project", original], scratch);
    if (existsSync(join(original, "uv.lock"))) {
      await writeFile(join(staged, "pyproject.toml"), await readFile(join(original, "pyproject.toml")));
      await writeFile(join(staged, "uv.lock"), await readFile(join(original, "uv.lock")));
      await run(`${layout}-uv-no-sync-origin`, [uv, "run", "--project", staged, "--locked", "--no-sync", "--no-python-downloads", "--no-active", "--no-env-file", "python", "-c", "import sample; print(sample.__file__)"], staged, { env: { ...environment, PYTHONPATH: "", UV_PROJECT_ENVIRONMENT: venv } });
    }
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
  results.push({ name: "cleanup", removed: !existsSync(scratch) });
  console.log(JSON.stringify(results, null, 2));
}
