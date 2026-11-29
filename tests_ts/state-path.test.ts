import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ensureSafeStateDirectory } from "../src/infrastructure/state-path.ts";

test("state directory creation rechecks the entry created by another writer", async (context) => {
  const root = await fs.mkdtemp(join(tmpdir(), "agentic-state-race-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const mkdir = fs.mkdir;

  for (const entry of ["directory", "symlink"] as const) {
    const directory = join(root, entry);
    const database = join(directory, "workflow.sqlite3");
    const competingMkdir = context.mock.method(fs, "mkdir", async (...[path, options]: Parameters<typeof mkdir>) => {
      assert.equal(path, directory);
      if (entry === "directory") await mkdir(directory, { mode: 0o755 });
      else await fs.symlink(root, directory, "dir");
      return mkdir(path, options);
    });
    syncBuiltinESMExports();
    try {
      if (entry === "directory") {
        await ensureSafeStateDirectory(database);
        assert.equal((await fs.stat(directory)).mode & 0o777, 0o700);
      } else {
        await assert.rejects(ensureSafeStateDirectory(database), { code: "UNSAFE_STATE_PATH" });
      }
      assert.equal(competingMkdir.mock.callCount(), 1);
    } finally {
      competingMkdir.mock.restore();
      syncBuiltinESMExports();
    }
  }
});
