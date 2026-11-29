import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, open, readlink } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { projectFilePaths } from "../infrastructure/git.ts";
import { hasErrorCode, WorkflowError } from "./errors.ts";
import { sameWorktreeStat } from "./worktree-stat.ts";

export interface FingerprintOptions {
  afterRead?: (relativePath: string) => void | Promise<void>;
}

interface Snapshot {
  relativePath: string;
  path: string;
  stat?: BigIntStats;
}

type BigIntStats = Awaited<ReturnType<typeof bigLstat>>;

async function bigLstat(path: string) {
  return await lstat(path, { bigint: true });
}

function managedPath(projectRoot: string, relativePath: string): string {
  if (isAbsolute(relativePath) || relativePath.split("/").includes("..")) {
    throw new WorkflowError("UNSAFE_GIT_PATH", "Git returned a path outside the worktree", { relativePath });
  }
  const path = resolve(projectRoot, relativePath);
  if (path !== projectRoot && !path.startsWith(`${projectRoot}${sep}`)) {
    throw new WorkflowError("UNSAFE_GIT_PATH", "Git returned a path outside the worktree", { relativePath });
  }
  return path;
}

async function assertSafeParents(projectRoot: string, relativePath: string): Promise<void> {
  const parents = relativePath.split("/").slice(0, -1);
  let current = projectRoot;
  for (const part of parents) {
    current = join(current, part);
    try {
      const stat = await bigLstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new WorkflowError("UNSAFE_GIT_PATH", "A Git path has a symlink or non-directory parent", {
          relativePath,
          parent: current,
        });
      }
    } catch (error: unknown) {
      if (error instanceof WorkflowError) throw error;
      if (hasErrorCode(error, "ENOENT")) return;
      throw new WorkflowError(
        "WORKTREE_UNSTABLE",
        "A worktree parent could not be inspected",
        { relativePath, parent: current },
        error,
      );
    }
  }
}

async function hashFile(path: string, expected: BigIntStats): Promise<string> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameWorktreeStat(expected, opened)) {
      throw new WorkflowError("WORKTREE_UNSTABLE", "A worktree entry changed while it was inspected", { path });
    }
    const digest = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      digest.update(buffer.subarray(0, bytesRead));
    }
    const finished = await handle.stat({ bigint: true });
    if (!sameWorktreeStat(opened, finished)) {
      throw new WorkflowError("WORKTREE_UNSTABLE", "A file changed while it was read", { path });
    }
    return digest.digest("hex");
  } catch (error) {
    if (error instanceof WorkflowError) throw error;
    throw new WorkflowError("WORKTREE_UNSTABLE", "A file could not be read consistently", { path }, error);
  } finally {
    await handle?.close();
  }
}

async function inspectEntry(
  projectRoot: string,
  relativePath: string,
  digest: ReturnType<typeof createHash>,
): Promise<Snapshot> {
  const path = managedPath(projectRoot, relativePath);
  await assertSafeParents(projectRoot, relativePath);
  digest.update(relativePath).update("\0");
  let stat: BigIntStats;
  try {
    stat = await bigLstat(path);
  } catch (error: unknown) {
    if (hasErrorCode(error, "ENOENT")) {
      digest.update("DELETED\0");
      return { relativePath, path };
    }
    throw new WorkflowError("WORKTREE_UNSTABLE", "A worktree entry could not be inspected", { relativePath }, error);
  }
  if (stat.isSymbolicLink()) {
    const target = await readlink(path, { encoding: "buffer" });
    const finished = await bigLstat(path);
    if (!sameWorktreeStat(stat, finished)) {
      throw new WorkflowError("WORKTREE_UNSTABLE", "A symlink changed while it was read", { relativePath });
    }
    digest.update("LINK\0").update(target).update("\0");
  } else if (stat.isFile()) {
    digest
      .update("FILE\0")
      .update(await hashFile(path, stat))
      .update("\0");
  } else {
    digest.update("OTHER\0");
  }
  return { relativePath, path, stat };
}

async function assertStable(snapshots: readonly Snapshot[]): Promise<void> {
  for (const snapshot of snapshots) {
    try {
      const current = await bigLstat(snapshot.path);
      if (snapshot.stat === undefined || !sameWorktreeStat(snapshot.stat, current)) throw new Error("changed");
    } catch (error: unknown) {
      if (snapshot.stat === undefined && hasErrorCode(error, "ENOENT")) continue;
      throw new WorkflowError(
        "WORKTREE_UNSTABLE",
        "The worktree changed while its fingerprint was computed",
        { relativePath: snapshot.relativePath },
        error,
      );
    }
  }
}

export async function fingerprint(projectRoot: string, options: FingerprintOptions = {}): Promise<string> {
  const before = await projectFilePaths(projectRoot);
  // Earlier receipts may have used files that were absent from their fingerprint.
  const digest = createHash("sha256").update("project-file-inventory-v1\0");
  const snapshots: Snapshot[] = [];
  for (const entry of before) {
    snapshots.push(await inspectEntry(projectRoot, entry, digest));
    await options.afterRead?.(entry);
  }
  const after = await projectFilePaths(projectRoot);
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    throw new WorkflowError("WORKTREE_UNSTABLE", "The worktree path set changed during fingerprinting");
  }
  await assertStable(snapshots);
  return digest.digest("hex");
}
