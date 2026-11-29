import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { WorkflowError } from "../src/core/errors.ts";
import { fingerprint } from "../src/core/fingerprint.ts";
import { discoverProject } from "../src/core/project.ts";

function repository(): string {
  const root = mkdtempSync(join(tmpdir(), "agentic-project-test-"));
  execFileSync("git", ["init", "-q", root]);
  return root;
}

function git(root: string, ...args: string[]): void {
  execFileSync("git", args, { cwd: root });
}

test("discovers the canonical Git root and gives each project a stable identity", async (context) => {
  const first = repository();
  const second = repository();
  context.after(() => {
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  });
  mkdirSync(join(first, "nested"));

  const fromRoot = await discoverProject(first);
  const fromNested = await discoverProject(join(first, "nested"));
  const other = await discoverProject(second);

  assert.deepEqual(fromNested, fromRoot);
  assert.notEqual(other.id, fromRoot.id);
  assert.match(fromRoot.id, /^[0-9a-f]{20}$/);
});

test("rejects a directory outside a Git worktree with a structured error", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "agentic-not-git-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));

  await assert.rejects(
    discoverProject(directory),
    (error: unknown) => error instanceof WorkflowError && error.code === "NOT_GIT_REPOSITORY",
  );
});

test("fingerprint covers tracked, deleted, renamed, and untracked non-ignored files", async (context) => {
  const root = repository();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, ".gitignore"), "ignored.txt\n");
  writeFileSync(join(root, "tracked.txt"), "one");
  writeFileSync(join(root, "ignored.txt"), "ignored one");
  git(root, "add", ".gitignore", "tracked.txt");
  const original = await fingerprint(root);

  writeFileSync(join(root, "ignored.txt"), "ignored two");
  assert.equal(await fingerprint(root), original);

  writeFileSync(join(root, "tracked.txt"), "two");
  const contentChanged = await fingerprint(root);
  assert.notEqual(contentChanged, original);

  renameSync(join(root, "tracked.txt"), join(root, "renamed.txt"));
  const renamed = await fingerprint(root);
  assert.notEqual(renamed, contentChanged);

  rmSync(join(root, "renamed.txt"));
  const deleted = await fingerprint(root);
  assert.notEqual(deleted, renamed);

  writeFileSync(join(root, "untracked.txt"), "new");
  assert.notEqual(await fingerprint(root), deleted);
});

test("fingerprint handles Unicode and spaces, excludes generated paths, and hashes symlinks as links", async (context) => {
  const root = repository();
  const outside = mkdtempSync(join(tmpdir(), "agentic-link-target-"));
  context.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  const unusual = "каталог с пробелом/файл [1].txt";
  mkdirSync(join(root, "каталог с пробелом"));
  writeFileSync(join(root, unusual), "unicode");
  writeFileSync(join(outside, "target.txt"), "outside-one");
  symlinkSync(join(outside, "target.txt"), join(root, "external-link"));
  git(root, "add", unusual, "external-link");
  const original = await fingerprint(root);

  writeFileSync(join(outside, "target.txt"), "outside-two");
  assert.equal(await fingerprint(root), original, "external target content is not worktree state");

  rmSync(join(root, "external-link"));
  symlinkSync(join(outside, "other-target.txt"), join(root, "external-link"));
  const linkChanged = await fingerprint(root);
  assert.notEqual(linkChanged, original);

  mkdirSync(join(root, "node_modules"));
  writeFileSync(join(root, "node_modules", "generated.js"), "one");
  const generated = await fingerprint(root);
  writeFileSync(join(root, "node_modules", "generated.js"), "two");
  assert.equal(await fingerprint(root), generated);
});

test("fingerprint rejects a tracked file reached through a symlink parent", async (context) => {
  const root = repository();
  const outside = mkdtempSync(join(tmpdir(), "agentic-parent-link-"));
  context.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  mkdirSync(join(root, "dir"));
  writeFileSync(join(root, "dir", "inside.txt"), "tracked");
  git(root, "add", "dir/inside.txt");
  rmSync(join(root, "dir"), { recursive: true });
  writeFileSync(join(outside, "inside.txt"), "external");
  symlinkSync(outside, join(root, "dir"), "dir");

  await assert.rejects(
    fingerprint(root),
    (error: unknown) => error instanceof WorkflowError && error.code === "UNSAFE_GIT_PATH",
  );
});

test("reports an unstable worktree instead of returning an authoritative fingerprint", async (context) => {
  const root = repository();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "moving.txt"), "before");
  git(root, "add", "moving.txt");

  await assert.rejects(
    fingerprint(root, {
      afterRead(relativePath) {
        if (relativePath === "moving.txt") writeFileSync(join(root, relativePath), "after");
      },
    }),
    (error: unknown) => error instanceof WorkflowError && error.code === "WORKTREE_UNSTABLE",
  );
});

test("fingerprint rejects an inventory path that cannot be represented as UTF-8", async (context) => {
  const root = repository();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0xff])]), "unrepresentable filename");
  await assert.rejects(fingerprint(root), { code: "PATH_ENCODING_UNSUPPORTED" });
});

test("the inventory contract invalidates fingerprints from before inventory-backed Quality", async (context) => {
  const root = repository();
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const legacyEmptyFingerprint = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  assert.notEqual(await fingerprint(root), legacyEmptyFingerprint);
});
