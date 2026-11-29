import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { filterNativeSearch, scopeNativeSearch } from "../src/infrastructure/opencode-search.ts";

test("native search scopes the query and only renders hits with safe worktree provenance", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ak-search-")));
  try {
    execFileSync("git", ["init", "-q", root]);
    const subdirectory = join(root, "nested");
    await mkdir(subdirectory);
    const publicSource = join(subdirectory, "code.ts");
    await writeFile(publicSource, "fixture public");
    await writeFile(join(root, ".env"), "fixture private");
    await symlink(root, join(subdirectory, "redirect"));
    assert.deepEqual(await scopeNativeSearch("grep", subdirectory, { pattern: "fixture", limit: 200 }), {
      pattern: "fixture",
      limit: 100,
      path: subdirectory,
    });
    assert.deepEqual(await scopeNativeSearch("grep", root, { path: publicSource, pattern: "fixture" }), {
      path: publicSource,
      pattern: "fixture",
      limit: 100,
    });
    for (const path of [".env", "..", "nested/redirect"]) {
      await assert.rejects(scopeNativeSearch("grep", root, { path, pattern: "fixture" }), {
        code: "SEARCH_SCOPE_DENIED",
      });
    }
    const hit = (path: string, text: string) => ({ entry: { path, type: "file" }, line: 1, text });
    const result = await filterNativeSearch("grep", subdirectory, [
      hit("code.ts", "fixture public"),
      hit("../.env", "fixture private"),
      hit("redirect/.env", "fixture private"),
      { text: "fixture private with no file provenance" },
    ]);
    assert.deepEqual(JSON.parse(result), [{ path: publicSource, line: 1, text: "fixture public" }]);
    const glob = await filterNativeSearch("glob", subdirectory, [
      { type: "file", path: "code.ts" },
      { type: "file", path: "../.env" },
      { type: "directory", path: "." },
      { type: "file", path: 1 },
      null,
    ]);
    assert.deepEqual(JSON.parse(glob), [{ path: publicSource }]);
    assert.deepEqual(
      JSON.parse(
        await filterNativeSearch("grep", subdirectory, [
          { entry: { path: "code.ts", type: "file" }, line: "1", text: "fixture" },
          { entry: { path: "code.ts", type: "file" }, line: 1, text: null },
        ]),
      ),
      [],
    );
    await assert.rejects(filterNativeSearch("glob", root, { content: "unexpected result with no structured entries" }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
