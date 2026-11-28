import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { WorkflowError } from "../core/errors.ts";
import { projectFilePaths } from "./git.ts";
import { assertPythonProjectInputs, pythonProjectPath } from "./python-project-inputs.ts";
import { uvRunPrefix } from "./python-test-evidence.ts";
import { projectPython } from "./python-toolchain.ts";
import { regularProjectFile } from "./sensitive-path.ts";

const MODULES = new Set(["pytest", "unittest"]);
const PYTHON_NAMES = new Set(["python", "python3"]);
const SELECTOR_OPTION_VALUES = new Set(["-k", "-m", "-p", "--pattern"]);
const PREDEFINED_UV_PATHS = ["/usr/bin/uv", "/usr/local/bin/uv", join(homedir(), ".local", "bin", "uv")];

export interface PythonTestCommandProfileOptions {
  trustedUvExecutable?: string;
}

async function executable(path: string): Promise<string> {
  try {
    const canonical = await realpath(path);
    const metadata = await stat(canonical);
    if (!metadata.isFile()) throw new Error("not a file");
    await access(canonical, constants.X_OK);
    return canonical;
  } catch (error) {
    throw new WorkflowError(
      "MISSING_TEST_EXECUTABLE",
      `Trusted test executable is unavailable: ${path}`,
      { path },
      error,
    );
  }
}

export function pytestConfigurations(args: readonly string[]): string[] {
  const separator = args.indexOf("--");
  const options = args.slice(0, separator < 0 ? undefined : separator);
  return options.flatMap((arg, index) => {
    // Pytest allows -c with a separate or attached value, including in a short flag group.
    const option = /^(?:--config-file(?:=(.*))?|-[qvslxhV]*c(?:=(.*)|(.+))?)$/su.exec(arg);
    if (!option) return [];
    return [option[1] ?? option[2] ?? option[3] ?? options[index + 1] ?? ""];
  });
}

export class PythonTestCommandProfile {
  readonly #projectRoot: string;
  readonly #trustedUvPaths: string[];

  constructor(projectRoot: string, options: PythonTestCommandProfileOptions = {}) {
    this.#projectRoot = resolve(projectRoot);
    this.#trustedUvPaths = [
      ...(options.trustedUvExecutable === undefined ? [] : [resolve(options.trustedUvExecutable)]),
      ...PREDEFINED_UV_PATHS,
    ];
  }

  async resolve(command: readonly string[]): Promise<string[]> {
    const [invoked] = command;
    if (invoked === undefined) throw new WorkflowError("EMPTY_TDD_COMMAND", "A test command is required");
    const name = basename(invoked);
    let selected: string;
    if (PYTHON_NAMES.has(name)) {
      if (command[1] !== "-m" || !MODULES.has(command[2] ?? "")) return this.#denied();
      selected = await this.#projectExecutable(invoked, "python");
    } else if (name === "pytest" || name === "py.test") {
      selected = await this.#projectExecutable(invoked, name);
    } else if (name === "uv") {
      return await this.#resolveUv(invoked, command);
    } else return this.#denied();
    await this.#assertProjectInputs(command);
    return [selected, ...command.slice(1)];
  }

  async #projectExecutable(invoked: string, name: string): Promise<string> {
    const expected = join(this.#projectRoot, ".venv", "bin", name);
    if (invoked.includes("/") && resolve(invoked) !== expected) return this.#denied();
    const expectedDirectory = dirname(expected);
    try {
      if ((await realpath(expectedDirectory)) !== expectedDirectory) return this.#denied();
      const metadata = await stat(expected);
      if (!metadata.isFile()) return this.#denied();
      await access(expected, constants.X_OK);
      return expected;
    } catch (error) {
      throw new WorkflowError(
        "MISSING_TEST_EXECUTABLE",
        `Trusted project test executable is unavailable: ${expected}`,
        { path: expected },
        error,
      );
    }
  }

  async #resolveUv(invoked: string, command: readonly string[]): Promise<string[]> {
    const shape =
      command[1] === "run" &&
      command[2] === "--locked" &&
      (command[3] === "pytest" || (command[3] === "python" && command[4] === "-m" && MODULES.has(command[5] ?? "")));
    if (!shape) return this.#denied();
    const selected = await this.#trustedUv(invoked);
    if ((await projectPython(this.#projectRoot)) === undefined) {
      throw new WorkflowError(
        "MISSING_PYTHON_ENVIRONMENT",
        "uv TDD requires a prepared project .venv; run /env prepare",
      );
    }
    await this.#assertProjectInputs(command.slice(3));
    return [...uvRunPrefix(selected, this.#projectRoot), ...command.slice(3)];
  }

  async #assertProjectInputs(command: readonly string[]): Promise<void> {
    const moduleInvocation = PYTHON_NAMES.has(basename(command[0] ?? ""));
    const args = command.slice(moduleInvocation ? 3 : 1);
    const inventory = await projectFilePaths(this.#projectRoot);
    await this.#assertFileSelectors(args, new Set(inventory));
    const projectInputs = inventory.filter(pythonProjectPath);
    const configurations = moduleInvocation && command[2] === "unittest" ? [] : pytestConfigurations(args);
    await assertPythonProjectInputs(this.#projectRoot, projectInputs, projectInputs, {
      discovery: true,
      configurations,
    });
  }

  async #assertFileSelectors(args: readonly string[], inventory: Set<string>): Promise<void> {
    const separator = args.indexOf("--");
    const selectors = args
      .filter((arg, index) => {
        if (separator !== -1 && index > separator) return true;
        return !arg.startsWith("-") && !SELECTOR_OPTION_VALUES.has(args[index - 1] ?? "");
      })
      .map((arg) => arg.split("::", 1)[0] ?? "")
      .filter((path) => path.endsWith(".py"));
    for (const path of selectors) {
      const absolute = resolve(this.#projectRoot, path);
      if (
        path.split("/").includes("..") ||
        !inventory.has(relative(this.#projectRoot, absolute)) ||
        !(await regularProjectFile(this.#projectRoot, absolute))
      ) {
        throw new WorkflowError("TDD_TEST_OUTSIDE_INVENTORY", `Select a regular Git inventory test file: ${path}`);
      }
    }
  }

  async #trustedUv(invoked: string): Promise<string> {
    const requested = invoked.includes("/") ? resolve(invoked) : undefined;
    const candidates =
      requested === undefined ? this.#trustedUvPaths : this.#trustedUvPaths.filter((path) => path === requested);
    let selected: string | undefined;
    for (const candidate of candidates) {
      try {
        selected = await executable(candidate);
        break;
      } catch (error) {
        if (requested !== undefined) throw error;
      }
    }
    if (selected === undefined) return this.#denied();
    const metadata = await stat(selected);
    if ((metadata.mode & 0o022) !== 0) return this.#denied();
    return selected;
  }

  #denied(): never {
    throw new WorkflowError(
      "TDD_COMMAND_DENIED",
      "Use the project .venv pytest/Python interpreter, or an absolute non-writable uv with run --locked",
    );
  }
}
