import { constants } from "node:fs";
import { access, lstat, realpath, stat } from "node:fs/promises";
import { join } from "node:path";

import { WorkflowError } from "../core/errors.ts";
import type { ProcessExecutorContract } from "../core/tdd.ts";

export async function safeExecutable(
  path: string,
  missingCode: string,
  preserveRequestedPath = false,
): Promise<string> {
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

export async function projectPython(root: string): Promise<string | undefined> {
  const environment = join(root, ".venv");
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

/** Test and Quality execution must never implicitly sync or download Python. */
export function uvRunPrefix(uv: string, root: string): [string, ...string[]] {
  return [
    uv,
    "run",
    "--project",
    root,
    "--locked",
    "--no-sync",
    "--no-python-downloads",
    "--no-active",
    "--no-env-file",
  ];
}

export function pythonEnvironment(root: string, inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...inherited };
  for (const key of [
    "PYTHONPATH",
    "PYTHONHOME",
    "VIRTUAL_ENV",
    "CONDA_PREFIX",
    "UV_PROJECT_ENVIRONMENT",
    "UV_NO_SYNC",
    "UV_ACTIVE",
    "PIP_TARGET",
    "PIP_PREFIX",
    "PIP_USER",
    "PIP_ROOT",
    "PIP_DRY_RUN",
    "UV_FROZEN",
    "UV_NO_PROJECT",
    "UV_ISOLATED",
    "UV_PYTHON",
    "UV_ENV_FILE",
  ])
    delete env[key];
  return {
    ...env,
    PYTHONDONTWRITEBYTECODE: "1",
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    PIP_CONFIG_FILE: "/dev/null",
    UV_PROJECT_ENVIRONMENT: join(root, ".venv"),
  };
}

/** Keep the prepared environment fixed even for child processes launched by Quality Tools. */
export function pythonWorkflowExecutor(root: string, executor: ProcessExecutorContract): ProcessExecutorContract {
  return {
    execute: (command, options) =>
      executor.execute(command, {
        ...options,
        env: pythonEnvironment(root, options.env),
      }),
  };
}
