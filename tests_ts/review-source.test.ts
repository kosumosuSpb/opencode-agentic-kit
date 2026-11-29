import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ReviewSource } from "../src/infrastructure/review-source.ts";

test("Reviewer source is restricted to fingerprinted non-secret files and preserves UTF-8 chunk boundaries", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ak-review-source-")));
  try {
    execFileSync("git", ["init", "-q", root]);
    await writeFile(join(root, ".gitignore"), "ignored.txt\n");
    await writeFile(join(root, "ignored.txt"), "hidden");
    await writeFile(join(root, ".env"), "secret");
    await writeFile(join(root, "prod.env"), "secret");
    await writeFile(join(root, "private.pem"), "secret");
    await writeFile(join(root, "source.py"), `${"x".repeat(16383)}ёж\n`);
    await symlink(".env", join(root, "symlink.py"));
    const source = await ReviewSource.open(root);
    assert.deepEqual(source.list(0), { paths: [".gitignore", "source.py", "symlink.py"], nextOffset: null });
    const first = await source.read("source.py", 0);
    assert.equal(first.text, "x".repeat(16383));
    assert.equal(first.nextOffset, 16383);
    assert.deepEqual(await source.read("source.py", 16383), { text: "ёж\n", nextOffset: null });
    for (const name of [".env", "prod.env", "private.pem", "ignored.txt", "symlink.py", "../outside", "/etc/passwd"]) {
      await assert.rejects(source.read(name, 0), { code: "REVIEW_SOURCE_DENIED" });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
