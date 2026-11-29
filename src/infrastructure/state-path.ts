import { chmod, lstat, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { hasErrorCode, WorkflowError } from "../core/errors.ts";

const PROJECT_ID = /^[0-9a-f]{20}$/;

export interface StatePathOptions {
  stateRoot?: string;
}

export function defaultStateRoot(): string {
  const xdgState = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(xdgState, "opencode-agentic-kit", "v0.9");
}

export function stateDatabasePath(projectId: string, options: StatePathOptions = {}): string {
  if (!PROJECT_ID.test(projectId)) {
    throw new WorkflowError("INVALID_PROJECT_ID", "Project ID is not a valid v0.9 identity");
  }
  const configured = options.stateRoot ?? process.env.AGENTIC_STATE_ROOT ?? defaultStateRoot();
  if (!isAbsolute(configured)) {
    throw new WorkflowError("UNSAFE_STATE_PATH", "State root must be absolute", { stateRoot: configured });
  }
  const stateRoot = resolve(configured);
  if (stateRoot !== configured) {
    throw new WorkflowError("UNSAFE_STATE_PATH", "State root must not contain traversal or redundant segments", {
      stateRoot: configured,
    });
  }
  return join(stateRoot, "projects", projectId, "workflow.sqlite3");
}

async function inspectDirectory(path: string): Promise<"missing" | "directory"> {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new WorkflowError("UNSAFE_STATE_PATH", "State path ancestor must be a real directory", { path });
    }
    return "directory";
  } catch (error: unknown) {
    if (hasErrorCode(error, "ENOENT")) return "missing";
    throw error;
  }
}

/** Create one component at a time so an existing symlink is never followed silently. */
export async function ensureSafeStateDirectory(databasePath: string): Promise<void> {
  const directory = resolve(databasePath, "..");
  const parts = directory.split("/").filter(Boolean);
  let current = "/";
  for (const part of parts) {
    current = join(current, part);
    if ((await inspectDirectory(current)) === "missing") {
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (error: unknown) {
        if (!hasErrorCode(error, "EEXIST")) throw error;
      }
      if ((await inspectDirectory(current)) !== "directory") {
        throw new WorkflowError("UNSAFE_STATE_PATH", "State directory could not be created safely", { path: current });
      }
      await chmod(current, 0o700);
    }
  }
}

export async function assertSafeDatabaseFile(databasePath: string): Promise<"missing" | "file"> {
  try {
    const stat = await lstat(databasePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new WorkflowError("INVALID_STATE_FILE", "Workflow database must be a regular file", {
        path: databasePath,
      });
    }
    return "file";
  } catch (error: unknown) {
    if (hasErrorCode(error, "ENOENT")) return "missing";
    throw error;
  }
}
