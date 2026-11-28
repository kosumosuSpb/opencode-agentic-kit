import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RolePermissionPolicy } from "../src/infrastructure/role-permission-policy.ts";

test("implementation grant allows ordinary edits only after original skill, protecting workflow and gate inputs", async () => {
  const root = await mkdtemp(join(tmpdir(), "ak-implementation-policy-"));
  try {
    execFileSync("git", ["init", "-q", root]);
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/app.py"), "value = 1\n");
    let loaded = false;
    let bound = true;
    const policy = new RolePermissionPolicy(
      async () => undefined,
      async () =>
        loaded ? { root, stillBound: () => bound, protectedPaths: [join(root, "custom-check.ini")] } : undefined,
    );
    const edit = (paths: string[], agent = "developer") =>
      policy.evaluate(
        "developer",
        {
          sessionID: "owner",
          agent,
          action: "edit",
          resources: paths,
        },
        root,
      );
    assert.equal(await edit(["src/app.py"]), "deny");
    loaded = true;
    assert.equal(await edit(["src/app.py", "tests/test_new.py"]), "allow");
    assert.equal(await edit(["src/app.py"], "architect"), "deny");
    await symlink(join(root, "src/app.py"), join(root, "alias.py"));
    await link(join(root, "src/app.py"), join(root, "hard.py"));
    for (const path of [
      "ruff.py",
      "mypy/__init__.py",
      "pytest.py",
      "unittest.py",
      "sitecustomize.py",
      "custom-check.ini",
      ".gitignore",
      "alias.py",
      "hard.py",
      "src/app.py",
      "../outside.py",
      "src/../new.py",
      "specs/tasks/other/approved.md",
      "plans/approved.md",
      ".agentic/tasks/other/drafts/spec.md",
      ".git/config",
      ".env",
      "quality/targets.json",
      "ruff.toml",
      "pyproject.toml",
      "pytest.ini",
      "conftest.py",
      "nested/conftest.py",
      "opencode.json",
      "AGENTS.md",
      "target/receipt.json",
      ".opencode/skills/ub-mode/SKILL.md",
      "workflow.sqlite3",
      ".github/workflows/check.yml",
    ]) {
      assert.equal(await edit([path]), "deny", path);
    }
    await rm(join(root, "hard.py"));
    const patch = (text: string) => ({ patchText: `*** Begin Patch\n${text}*** End Patch` });
    assert.equal(
      await policy.permitsImplementationPatch(
        "owner",
        "developer",
        root,
        patch("*** Update File: src/app.py\n@@\n-value = 1\n+value = 2\n"),
      ),
      true,
    );
    assert.equal(
      await policy.permitsImplementationPatch(
        "owner",
        "developer",
        root,
        patch("*** Update File: .env\n@@\n-secret\n+changed\n*** Add File: src/new.py\n+ok\n"),
      ),
      false,
    );
    bound = false;
    assert.equal(await edit(["src/app.py"]), "deny");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
