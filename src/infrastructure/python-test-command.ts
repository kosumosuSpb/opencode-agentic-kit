import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { WorkflowError } from "../core/errors.ts";

const MODULES = new Set(["pytest", "unittest"]);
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
    if (command.length === 0) throw new WorkflowError("EMPTY_TDD_COMMAND", "A test command is required");
    const invoked = command[0];
    const name = basename(invoked);
    let selected: string;
    if (name === "python" || name === "python3") {
      if (command[1] !== "-m" || !MODULES.has(command[2] ?? "")) return this.#denied();
      selected = await this.#projectExecutable(invoked, "python");
    } else if (name === "pytest" || name === "py.test") {
      selected = await this.#projectExecutable(invoked, name);
    } else if (name === "uv") {
      return await this.#resolveUv(command);
    } else return this.#denied();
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

  async #resolveUv(command: readonly string[]): Promise<string[]> {
    const shape =
      command[1] === "run" &&
      command[2] === "--locked" &&
      (command[3] === "pytest" || (command[3] === "python" && command[4] === "-m" && MODULES.has(command[5] ?? "")));
    if (!shape) return this.#denied();
    const invoked = command[0];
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
    return [selected, ...command.slice(1)];
  }

  #denied(): never {
    throw new WorkflowError(
      "TDD_COMMAND_DENIED",
      "Use the project .venv pytest/Python interpreter, or an absolute non-writable uv with run --locked",
    );
  }
}
