import { lstat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { hasErrorCode, WorkflowError } from "../core/errors.ts";
import { ignoredProjectPaths } from "./git.ts";
import { regularProjectFile } from "./sensitive-path.ts";

const PYTHON_OUTPUT_DIRECTORIES = new Set([
  ".agentic",
  ".metrics",
  ".venv",
  "venv",
  ".tox",
  "dist",
  "build",
  "target",
  "node_modules",
]);

export function pythonProjectPath(path: string): boolean {
  return !path
    .split("/")
    .slice(0, -1)
    .some((part) => PYTHON_OUTPUT_DIRECTORIES.has(part));
}

const ROOT_INPUTS = [
  "uv.lock",
  "uv.toml",
  ".python-version",
  "mypy.ini",
  ".mypy.ini",
  ".coveragerc",
  "setup.py",
  "unittest.py",
  "unittest/__init__.py",
  "pytest.py",
  "pytest/__init__.py",
  "coverage.py",
  "coverage/__init__.py",
  "ruff.py",
  "ruff/__init__.py",
  "mypy.py",
  "mypy/__init__.py",
];

const DIRECTORY_INPUTS = [
  "pyproject.toml",
  "setup.cfg",
  "ruff.toml",
  ".ruff.toml",
  "pytest.toml",
  ".pytest.toml",
  "pytest.ini",
  ".pytest.ini",
  "tox.ini",
  "conftest.py",
];

function parentDirectories(paths: readonly string[]): Set<string> {
  const directories = new Set(["."]);
  for (const path of paths) {
    for (let directory = dirname(path); !directories.has(directory); directory = dirname(directory)) {
      directories.add(directory);
    }
  }
  return directories;
}

const DISCOVERY_PATHSPEC = [
  ...DIRECTORY_INPUTS.map((name) => `:(glob)**/${name}`),
  ...[...PYTHON_OUTPUT_DIRECTORIES].map((directory) => `:(exclude,glob)**/${directory}/**`),
];

interface PythonProjectInputOptions {
  discovery?: boolean;
  configurations?: readonly string[];
}

async function inputExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error: unknown) {
    if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) return false;
    throw error;
  }
}

async function requireProjectInput(root: string, inventory: Set<string>, path: string): Promise<void> {
  const absolute = resolve(root, path);
  if (
    path.split("/").includes("..") ||
    !inventory.has(relative(root, absolute)) ||
    !(await regularProjectFile(root, absolute))
  ) {
    throw new WorkflowError(
      "PYTHON_INPUT_OUTSIDE_INVENTORY",
      `Python tool input must be a regular Git inventory file: ${path || "(empty path)"}`,
    );
  }
}

/** Check known live-worktree inputs named by the managed Python tools. */
export async function assertPythonProjectInputs(
  root: string,
  inventory: readonly string[],
  targets: readonly string[],
  options: PythonProjectInputOptions = {},
): Promise<void> {
  const paths = new Set(inventory);
  const candidates = new Set(ROOT_INPUTS);
  for (const directory of parentDirectories(targets)) {
    for (const name of DIRECTORY_INPUTS) candidates.add(join(directory, name));
  }
  if (options.discovery) {
    for (const path of await ignoredProjectPaths(root, DISCOVERY_PATHSPEC)) candidates.add(path);
  }
  for (const path of candidates) {
    if (await inputExists(join(root, path))) await requireProjectInput(root, paths, path);
  }
  for (const path of options.configurations ?? []) await requireProjectInput(root, paths, path);
}
