import { constants } from "node:fs";
import { access, lstat, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative, resolve } from "node:path";

import { hasErrorCode, WorkflowError } from "../core/errors.ts";
import type {
  QualityCommand,
  QualityCommandRecord,
  QualityFullPlan,
  QualityPlan,
  QualityProfile,
  QualityRun,
  QualityVerifyBinding,
  QualityVerifyPlan,
} from "../core/quality.ts";
import { PythonVerifyRunner, trustedExecutable } from "./python-verify-runner.ts";

const EXCLUDED_DIRECTORIES = new Set([
  ".git",
  ".venv",
  "venv",
  ".agentic",
  ".metrics",
  "target",
  "build",
  "dist",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".tox",
  "__pycache__",
  "node_modules",
]);
const DEFAULT_UV_PATHS = ["/usr/bin/uv", "/usr/local/bin/uv", join(homedir(), ".local", "bin", "uv")];
const DEFAULT_PYTHON_PATHS = ["/usr/bin/python3", "/usr/local/bin/python3"];
export const COMPANION_NAMES = ["crapper", "dryer", "mutator"] as const;
export type CompanionName = (typeof COMPANION_NAMES)[number];

const PYTHON_FAST_STEPS: ReadonlyArray<Pick<QualityCommand, "kind" | "tool">> = [
  { kind: "tool", tool: "python" },
  { kind: "tool", tool: "ruff" },
  { kind: "tool", tool: "mypy" },
  { kind: "tool", tool: "pytest" },
  { kind: "check", tool: "ruff-check" },
  { kind: "check", tool: "ruff-format" },
  { kind: "check", tool: "mypy" },
  { kind: "check", tool: "pytest" },
];
const PYTHON_PROBE_MARKER = "AGENTIC_PYTHON_PROBE=";
const VERSION_PATTERNS = [
  /^ruff\s+\d+\.\d+(?:\.\d+)?(?:\s|$)/imu,
  /^mypy\s+\d+\.\d+(?:\.\d+)?(?:\s|$)/imu,
  /^pytest\s+\d+\.\d+(?:\.\d+)?(?:\s|$)/imu,
] as const;

function assertPythonProbe(output: string, expectedPrefix: string | null, errorCode: string): void {
  const marker = output.split(/\r?\n/u).find((line) => line.startsWith(PYTHON_PROBE_MARKER));
  let evidence: unknown;
  try {
    evidence = marker === undefined ? undefined : JSON.parse(marker.slice(PYTHON_PROBE_MARKER.length));
  } catch {
    evidence = undefined;
  }
  const record = evidence as Record<string, unknown> | undefined;
  if (
    record?.schema !== 1 ||
    typeof record.implementation !== "string" ||
    !/^[A-Za-z][A-Za-z0-9 _.-]*$/u.test(record.implementation) ||
    !/^\d+\.\d+\.\d+(?:[A-Za-z0-9.+-]*)?$/u.test(String(record.version)) ||
    typeof record.prefix !== "string" ||
    !record.prefix.startsWith("/") ||
    typeof record.executable !== "string" ||
    !record.executable.startsWith("/") ||
    (expectedPrefix !== null && record.prefix !== expectedPrefix)
  ) {
    throw new WorkflowError(errorCode, "Python probe did not prove a valid interpreter and expected environment");
  }
}

export interface PythonQualityProfileOptions {
  trustedUvExecutable?: string;
  trustedPythonExecutable?: string;
  trustedCrapperExecutable?: string;
  trustedDryerExecutable?: string;
  trustedMutatorExecutable?: string;
}

interface PythonFiles {
  sources: string[];
  tests: string[];
  lint: string[];
}

function isTest(path: string): boolean {
  const parts = path.split("/");
  const name = parts.at(-1) ?? "";
  return (
    parts.slice(0, -1).some((part) => part === "tests" || part === "test") ||
    name === "conftest.py" ||
    name.startsWith("test_") ||
    name.endsWith("_test.py")
  );
}

async function discover(root: string): Promise<PythonFiles> {
  const files: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRECTORIES.has(entry.name) && !entry.name.endsWith(".egg-info")) await visit(path);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".py")) continue;
      const metadata = await lstat(path);
      if (!metadata.isFile() || metadata.isSymbolicLink()) continue;
      files.push(relative(root, path).split("\\").join("/"));
    }
  };
  await visit(root);
  const lint = [...new Set(files)].sort();
  const tests = lint.filter((path) => {
    const name = basename(path);
    return isTest(path) && (name.startsWith("test_") || name.endsWith("_test.py"));
  });
  const sources = lint.filter((path) => path !== "setup.py" && !isTest(path));
  if (tests.length === 0)
    throw new WorkflowError("NO_PYTHON_TESTS", "NO_PYTHON_TESTS: no Python test files were found");
  if (sources.length === 0)
    throw new WorkflowError("NO_PYTHON_SOURCES", "NO_PYTHON_SOURCES: no production Python files were found");
  return { sources, tests, lint };
}

async function safeExecutable(path: string, missingCode: string, preserveRequestedPath = false): Promise<string> {
  try {
    const canonical = await realpath(path);
    const metadata = await stat(canonical);
    if (!metadata.isFile()) throw new Error("not a regular file");
    await access(canonical, constants.X_OK);
    if ((metadata.mode & 0o022) !== 0) {
      throw new WorkflowError("UNSAFE_QUALITY_EXECUTABLE", `Quality executable is group/world writable: ${path}`, {
        path,
      });
    }
    return preserveRequestedPath ? path : canonical;
  } catch (error) {
    if (error instanceof WorkflowError) throw error;
    throw new WorkflowError(missingCode, `Trusted quality executable is unavailable: ${path}`, { path }, error);
  }
}

export class PythonQualityProfile implements QualityProfile {
  readonly #root: string;
  readonly #uvCandidates: string[];
  readonly #pythonCandidates: string[];
  readonly #companionOverrides: Record<CompanionName, string | undefined>;

  constructor(projectRoot: string, options: PythonQualityProfileOptions = {}) {
    this.#root = resolve(projectRoot);
    this.#uvCandidates =
      options.trustedUvExecutable === undefined ? DEFAULT_UV_PATHS : [resolve(options.trustedUvExecutable)];
    this.#pythonCandidates =
      options.trustedPythonExecutable === undefined ? DEFAULT_PYTHON_PATHS : [resolve(options.trustedPythonExecutable)];
    this.#companionOverrides = {
      crapper: options.trustedCrapperExecutable,
      dryer: options.trustedDryerExecutable,
      mutator: options.trustedMutatorExecutable,
    };
  }

  get companionEnvironment(): string {
    return join(this.#root, ".agentic", "tools", ".venv");
  }

  get managedCompanionNames(): readonly CompanionName[] {
    return COMPANION_NAMES.filter((name) => this.#companionOverrides[name] === undefined);
  }

  /** Inspect only: never follow a symlink in the managed environment's directory chain. */
  async managedCompanionPython(): Promise<string | undefined> {
    for (const path of [
      join(this.#root, ".agentic"),
      join(this.#root, ".agentic", "tools"),
      this.companionEnvironment,
      join(this.companionEnvironment, "bin"),
    ]) {
      try {
        const metadata = await lstat(path);
        if (!metadata.isDirectory() || metadata.isSymbolicLink())
          throw new WorkflowError(
            "INVALID_PYTHON_ENVIRONMENT",
            `Companion environment requires a real directory: ${path}`,
          );
      } catch (error) {
        if (hasErrorCode(error, "ENOENT") && path !== join(this.companionEnvironment, "bin")) return undefined;
        throw error;
      }
    }
    return await safeExecutable(join(this.companionEnvironment, "bin", "python"), "INVALID_PYTHON_ENVIRONMENT", true);
  }

  async companionExecutable(tool: CompanionName): Promise<string> {
    const override = this.#companionOverrides[tool];
    if (override !== undefined) return await trustedExecutable(resolve(override), tool);
    const python = await this.managedCompanionPython();
    const path = join(this.companionEnvironment, "bin", tool);
    if (!python) throw new WorkflowError("MISSING_QUALITY_TOOL", `Missing ${tool}; run /env prepare`, { path });
    const executable = await trustedExecutable(path, tool);
    if (executable !== path)
      throw new WorkflowError("UNSAFE_QUALITY_EXECUTABLE", `Managed ${tool} must not be a symlink: ${path}`);
    return executable;
  }

  async prepareFast(): Promise<QualityPlan> {
    const files = await discover(this.#root);
    const python = await this.#pythonPrefix();
    const expectedPrefix = this.#usesProjectEnvironment(python) ? join(this.#root, ".venv") : null;
    const module = (name: string, ...args: string[]) => [...python, "-m", name, ...args];
    const tool = (name: string, command: string[]): QualityCommand => ({ kind: "tool", tool: name, command });
    const check = (name: string, command: string[]): QualityCommand => ({ kind: "check", tool: name, command });
    return {
      sources: files.sources,
      tests: files.tests,
      commands: [
        tool("python", [...python, "-c", this.#pythonProbe(expectedPrefix)]),
        tool("ruff", module("ruff", "--version")),
        tool("mypy", module("mypy", "--version")),
        tool("pytest", module("pytest", "--version")),
        check("ruff-check", module("ruff", "check", "--", ...files.lint)),
        check("ruff-format", module("ruff", "format", "--check", "--", ...files.lint)),
        check("mypy", module("mypy", "--", ...files.sources)),
        check("pytest", module("pytest", "-q", "--", ...files.tests)),
      ],
    };
  }

  assertFastPlan(plan: QualityPlan): void {
    const actual = plan.commands.map(({ kind, tool }) => ({ kind, tool }));
    if (JSON.stringify(actual) !== JSON.stringify(PYTHON_FAST_STEPS)) {
      throw new WorkflowError("INVALID_QUALITY_PLAN", "Python FAST plan is missing or reorders mandatory steps");
    }
  }

  assertFastEvidence(plan: QualityPlan, commands: readonly QualityCommandRecord[]): void {
    if (commands.length === 0) return;
    const expectedPrefix = this.#usesProjectEnvironment(plan.commands[0]?.command ?? [])
      ? join(this.#root, ".venv")
      : null;
    assertPythonProbe(commands[0]?.outputExcerpt ?? "", expectedPrefix, "INVALID_QUALITY_TOOL_OUTPUT");
    for (let index = 1; index <= 3 && index < commands.length; index += 1) {
      if (!VERSION_PATTERNS[index - 1].test(commands[index]?.outputExcerpt ?? "")) {
        throw new WorkflowError(
          "INVALID_QUALITY_TOOL_OUTPUT",
          `${PYTHON_FAST_STEPS[index]?.tool ?? "quality tool"} returned an unrecognized version`,
        );
      }
    }
  }

  async prepareVerify(binding: QualityVerifyBinding): Promise<QualityVerifyPlan> {
    return await this.#prepareRunner(binding);
  }

  async prepareFull(binding: QualityVerifyBinding): Promise<QualityFullPlan> {
    return await this.#prepareRunner(binding, await this.companionExecutable("mutator"));
  }

  async #prepareRunner(binding: QualityVerifyBinding, mutator?: string): Promise<PythonVerifyRunner> {
    const files = await discover(this.#root);
    const python = await this.#pythonPrefix();
    const expectedPrefix = this.#usesProjectEnvironment(python) ? join(this.#root, ".venv") : null;
    return new PythonVerifyRunner({
      root: this.#root,
      python,
      crapper: await this.companionExecutable("crapper"),
      dryer: await this.companionExecutable("dryer"),
      ...(mutator === undefined ? {} : { mutator }),
      sources: files.sources,
      tests: files.tests,
      lint: files.lint,
      binding,
      pythonProbe: this.#pythonProbe(expectedPrefix),
    });
  }

  async assertVerifyEvidence(plan: QualityVerifyPlan, run: QualityRun): Promise<void> {
    if (!(plan instanceof PythonVerifyRunner)) {
      throw new WorkflowError("INVALID_VERIFY_RECEIPT", "VERIFY evidence was not produced by the Python profile");
    }
    if (
      JSON.stringify(plan.sources) !== JSON.stringify(run.sources) ||
      JSON.stringify(plan.tests) !== JSON.stringify(run.tests)
    ) {
      throw new WorkflowError("INVALID_VERIFY_RECEIPT", "VERIFY source or test targets changed");
    }
    assertPythonProbe(run.commands[0]?.outputExcerpt ?? "", plan.expectedPythonPrefix, "INVALID_VERIFY_RECEIPT");
    const versions = [
      VERSION_PATTERNS[0],
      VERSION_PATTERNS[1],
      VERSION_PATTERNS[2],
      /^Coverage\.py, version\s+\d+/imu,
      /Usage:\s+crapper/iu,
      /Usage:\s+dryer/iu,
    ];
    for (let index = 0; index < versions.length; index += 1) {
      if (!versions[index].test(run.commands[index + 1]?.outputExcerpt ?? "")) {
        throw new WorkflowError("INVALID_VERIFY_RECEIPT", `VERIFY tool probe is invalid at step ${index + 1}`);
      }
    }
    await plan.assertEvidence(run);
  }

  async assertFullEvidence(plan: QualityFullPlan, run: QualityRun): Promise<void> {
    if (!(plan instanceof PythonVerifyRunner) || !plan.supportsFull) {
      throw new WorkflowError("INVALID_FULL_RECEIPT", "FULL evidence was not produced by the Python profile");
    }
    if (
      JSON.stringify(plan.sources) !== JSON.stringify(run.sources) ||
      JSON.stringify(plan.tests) !== JSON.stringify(run.tests)
    ) {
      throw new WorkflowError("INVALID_FULL_RECEIPT", "FULL source or test targets changed");
    }
    assertPythonProbe(run.commands[0]?.outputExcerpt ?? "", plan.expectedPythonPrefix, "INVALID_FULL_RECEIPT");
    const versions = [
      VERSION_PATTERNS[0],
      VERSION_PATTERNS[1],
      VERSION_PATTERNS[2],
      /^Coverage\.py, version\s+\d+/imu,
      /Usage:\s+crapper/iu,
      /Usage:\s+dryer/iu,
      /Usage:\s+mutator/iu,
    ];
    for (let index = 0; index < versions.length; index += 1) {
      if (!versions[index].test(run.commands[index + 1]?.outputExcerpt ?? "")) {
        throw new WorkflowError("INVALID_FULL_RECEIPT", `FULL tool probe is invalid at step ${index + 1}`);
      }
    }
    await plan.assertEvidence(run);
  }

  #usesProjectEnvironment(command: readonly string[]): boolean {
    return command[0] === join(this.#root, ".venv", "bin", "python") || command.includes("--no-sync");
  }

  #pythonProbe(expectedPrefix: string | null): string {
    return [
      "import json,os,platform,sys",
      `expected=${expectedPrefix === null ? "None" : JSON.stringify(expectedPrefix)}`,
      "actual=os.path.realpath(sys.prefix)",
      'expected is None or actual == expected or sys.exit("unexpected sys.prefix: "+actual)',
      `print(${JSON.stringify(PYTHON_PROBE_MARKER)}+json.dumps({"schema":1,"implementation":platform.python_implementation(),"version":platform.python_version(),"prefix":actual,"base_prefix":os.path.realpath(sys.base_prefix),"executable":os.path.realpath(sys.executable)},sort_keys=True))`,
    ].join(";");
  }

  async #pythonPrefix(): Promise<string[]> {
    try {
      const lock = await lstat(join(this.#root, "uv.lock"));
      if (lock.isFile() && !lock.isSymbolicLink()) {
        const uv = await this.uvExecutable();
        const projectPython = await this.projectPython();
        if (projectPython === undefined) {
          throw new WorkflowError(
            "MISSING_PYTHON_ENVIRONMENT",
            "uv FAST requires an existing prepared project .venv; environment setup is explicit",
          );
        }
        return [uv, "run", "--project", this.#root, "--locked", "--no-sync", "python"];
      }
    } catch (error: unknown) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    const projectPython = await this.projectPython();
    if (projectPython !== undefined) return [projectPython];
    return [await this.systemPython()];
  }

  async systemPython(): Promise<string> {
    let last: unknown;
    for (const systemPython of this.#pythonCandidates) {
      try {
        return await safeExecutable(systemPython, "MISSING_PYTHON_ENVIRONMENT");
      } catch (error) {
        if (error instanceof WorkflowError && error.code === "UNSAFE_QUALITY_EXECUTABLE") throw error;
        last = error;
      }
    }
    throw new WorkflowError(
      "MISSING_PYTHON_ENVIRONMENT",
      "Neither project .venv nor a trusted system Python is available",
      undefined,
      last,
    );
  }

  async projectPython(): Promise<string | undefined> {
    const environment = join(this.#root, ".venv");
    try {
      const metadata = await lstat(environment);
      if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
        throw new WorkflowError("INVALID_PYTHON_ENVIRONMENT", "Project .venv must be a real directory", {
          path: environment,
        });
      }
    } catch (error: unknown) {
      if (error instanceof WorkflowError) throw error;
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw new WorkflowError(
        "INVALID_PYTHON_ENVIRONMENT",
        "Project .venv cannot be inspected",
        {
          path: environment,
        },
        error,
      );
    }
    const bin = join(environment, "bin");
    try {
      if ((await realpath(bin)) !== bin) {
        throw new WorkflowError("INVALID_PYTHON_ENVIRONMENT", "Project .venv/bin must be a real directory", {
          path: bin,
        });
      }
      return await safeExecutable(join(bin, "python"), "INVALID_PYTHON_ENVIRONMENT", true);
    } catch (error) {
      if (error instanceof WorkflowError) throw error;
      throw new WorkflowError("INVALID_PYTHON_ENVIRONMENT", "Project .venv Python is unusable", { path: bin }, error);
    }
  }

  async uvExecutable(): Promise<string> {
    let last: unknown;
    for (const candidate of this.#uvCandidates) {
      try {
        return await safeExecutable(candidate, "MISSING_QUALITY_TOOL");
      } catch (error) {
        if (error instanceof WorkflowError && error.code === "UNSAFE_QUALITY_EXECUTABLE") throw error;
        last = error;
      }
    }
    throw new WorkflowError("MISSING_QUALITY_TOOL", "Trusted uv executable is unavailable", undefined, last);
  }
}
