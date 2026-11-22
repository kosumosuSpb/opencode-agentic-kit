import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { runGit } from "../infrastructure/git.ts";
import { WorkflowError } from "./errors.ts";

export interface ProjectIdentity {
  id: string;
  root: string;
}

export function projectId(canonicalRoot: string): string {
  return createHash("sha256").update(canonicalRoot).digest("hex").slice(0, 20);
}

export async function discoverProject(directory: string): Promise<ProjectIdentity> {
  let canonicalDirectory: string;
  try {
    canonicalDirectory = await realpath(directory);
  } catch (error) {
    throw new WorkflowError("PROJECT_UNRESOLVED", "Project directory does not exist", { directory }, error);
  }

  let output: Buffer;
  try {
    output = (await runGit(canonicalDirectory, ["rev-parse", "--show-toplevel"])).stdout;
  } catch (error) {
    throw new WorkflowError("NOT_GIT_REPOSITORY", "A Git worktree is required", { directory }, error);
  }
  const reportedRoot = output.toString("utf8").trim();
  if (!reportedRoot.startsWith("/")) {
    throw new WorkflowError("PROJECT_UNRESOLVED", "Git returned a non-absolute worktree root");
  }
  let root: string;
  try {
    root = await realpath(reportedRoot);
  } catch (error) {
    throw new WorkflowError("PROJECT_UNRESOLVED", "Git worktree root cannot be resolved", undefined, error);
  }
  return { id: projectId(root), root };
}
