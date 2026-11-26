import { execFile } from "node:child_process";

import { WorkflowError } from "../core/errors.ts";

interface GitResult {
  stdout: Buffer;
  stderr: Buffer;
}

export async function runGit(directory: string, args: readonly string[]): Promise<GitResult> {
  return await new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-c", "core.fsmonitor=false", "--no-pager", "-C", directory, ...args],
      { encoding: "buffer", maxBuffer: 16 * 1024 * 1024, timeout: 30_000 },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new WorkflowError(
              "GIT_COMMAND_FAILED",
              "Git could not inspect the project",
              { args: [...args], stderr: Buffer.from(stderr).toString("utf8").trim() },
              error,
            ),
          );
          return;
        }
        resolve({ stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) });
      },
    );
  });
}

const GENERATED_ROOTS = new Set([".git", ".venv", ".agentic", ".metrics", "target", "build", "node_modules"]);
const GENERATED_DIRECTORIES = new Set(["__pycache__", ".mypy_cache", ".pytest_cache", ".ruff_cache"]);

function generated(path: string): boolean {
  const parts = path.split("/");
  const root = parts[0] ?? "";
  return (
    GENERATED_ROOTS.has(root) ||
    path === ".coverage" ||
    parts.some((part) => GENERATED_DIRECTORIES.has(part) || part.endsWith(".egg-info"))
  );
}

async function worktreePaths(root: string, args: readonly string[]): Promise<string[]> {
  const { stdout } = await runGit(root, ["ls-files", "-z", "--others", "--exclude-standard", ...args]);
  const text = stdout.toString("utf8");
  if (!Buffer.from(text).equals(stdout)) {
    throw new WorkflowError("PATH_ENCODING_UNSUPPORTED", "Git path is not valid UTF-8");
  }
  return [...new Set(text.split("\0"))]
    .filter((path) => path !== "" && !generated(path))
    .sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
}

/** Tracked (including deleted) and untracked non-ignored Git paths, in byte order. */
export async function projectFilePaths(root: string): Promise<string[]> {
  return await worktreePaths(root, ["--cached"]);
}

/** Find ignored candidates by pathspec without adding them to the project inventory. */
export async function ignoredProjectPaths(root: string, pathspec: readonly string[]): Promise<string[]> {
  return await worktreePaths(root, ["--ignored", "--", ...pathspec]);
}
