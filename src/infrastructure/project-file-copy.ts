import { type BigIntStats, constants, createWriteStream } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { hasErrorCode, WorkflowError } from "../core/errors.ts";
import { sameWorktreeStat } from "../core/worktree-stat.ts";
import { regularProjectFile } from "./sensitive-path.ts";

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return right.isFile() && right.nlink === 1n && sameWorktreeStat(left, right);
}

function unsafeCopy(path: string): WorkflowError {
  return new WorkflowError("WHEEL_SMOKE_SYMLINK", `Unsafe workspace input: ${path}`);
}

async function copyProjectFile(root: string, path: string, destination: string): Promise<void> {
  const source = join(root, path);
  if (!(await regularProjectFile(root, source, true))) throw unsafeCopy(path);
  const before = await lstat(source, { bigint: true }).catch((error: unknown) => {
    if (hasErrorCode(error, "ENOENT")) return undefined;
    throw error;
  });
  if (before === undefined) return; // A tracked path can be deleted.
  const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if ((await realpath(source)) !== source || !sameFile(before, await handle.stat({ bigint: true }))) {
      throw unsafeCopy(path);
    }
    await mkdir(dirname(destination), { recursive: true });
    await pipeline(
      handle.createReadStream({ autoClose: false }),
      createWriteStream(destination, { flags: "wx", mode: Number(before.mode & 0o777n) }),
    );
    if (!sameFile(before, await lstat(source, { bigint: true }))) {
      throw new WorkflowError("WORKTREE_UNSTABLE", `Workspace input changed while it was copied: ${path}`);
    }
  } finally {
    await handle.close();
  }
}

/** Copy inventory members into a private workspace, preserving worktree paths and executable bits. */
export async function copyProjectFiles(root: string, paths: readonly string[], destination: string): Promise<void> {
  for (const path of paths) await copyProjectFile(root, path, join(destination, path));
}
