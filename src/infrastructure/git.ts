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
