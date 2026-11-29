import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { type Role, RolePermissionPolicy } from "../src/infrastructure/role-permission-policy.ts";
import { IMPLEMENTATION_TOOLS } from "../src/infrastructure/workflow-sessions.ts";

test("Developer execution actions require a live grant and cannot be borrowed by other roles", async () => {
  let active = false;
  let current = true;
  const policy = new RolePermissionPolicy(
    async () => undefined,
    async () =>
      active
        ? {
            root: "/project",
            stillBound: () => current,
          }
        : undefined,
  );
  const effect = (role: Role, action: string) =>
    policy.evaluate(
      role,
      {
        sessionID: "session",
        agent: role,
        action,
        resources: ["*"],
        source: { type: "tool" },
      },
      "/project",
    );
  for (const action of IMPLEMENTATION_TOOLS) {
    assert.equal(await effect("developer", action), "deny");
    active = true;
    assert.equal(await effect("developer", action), "allow");
    assert.equal(await effect("architect", action), "deny");
    assert.equal(await effect("reviewer", action), "deny");
    current = false;
    assert.equal(await effect("developer", action), "deny");
    active = false;
    current = true;
  }
});

test("permission policy denies unauthorized edits, secrets, invalid paths and untrusted actions", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ak-policy-")));
  try {
    execFileSync("git", ["init", "-q", root]);
    const drafts = join(root, ".agentic", "tasks", "one", "drafts");
    const spec = join(drafts, "spec.md");
    const plan = join(drafts, "plan.md");
    await mkdir(drafts, { recursive: true });
    await writeFile(spec, "draft");
    await writeFile(join(root, "public.ts"), "public");
    await writeFile(join(root, ".env"), "FAKE_SECRET=value");
    await link(join(root, "public.ts"), join(root, "hardlink.ts"));
    await symlink(join(root, ".env"), join(root, "alias.ts"));
    let bound = true;
    const policy = new RolePermissionPolicy(async (sessionID) =>
      sessionID === "owner" ? { root, paths: [spec, plan], stillBound: () => bound } : undefined,
    );
    const effect = (role: Role, action: string, resources: string[], sessionID = "owner", agent?: string) =>
      policy.evaluate(role, { sessionID, action, resources, agent }, root);
    const patch = (hunks: string) => ({ patchText: `*** Begin Patch\n${hunks}*** End Patch` });
    const add = (path: string) => `*** Add File: ${path}\n+Draft text\n`;
    const patchAllowed = (input: unknown, agent = "architect") => policy.permitsDraftPatch("owner", agent, root, input);
    assert.equal(await patchAllowed(patch(add(plan))), true);
    assert.equal(await patchAllowed(patch(add(plan)), "developer"), false);
    for (const input of [
      undefined,
      { patchText: 1 },
      { patchText: "incomplete patch" },
      patch(""),
      patch(add(`~/${plan}`)),
      patch(add(`remote:${plan}`)),
      patch(add(plan) + add(".env")),
      patch(`*** Delete File: ${spec}\n`),
      patch(`*** Update File: ${spec}\n*** Move to: ${plan}\n@@\n-draft\n+Draft text\n`),
    ]) {
      assert.equal(await patchAllowed(input), false, JSON.stringify(input));
    }
    assert.equal(await effect("architect", "edit", [spec, plan]), "allow");
    assert.equal(await effect("architect", "read", [spec]), "allow");
    assert.equal(await effect("architect", "read", [plan]), "deny");
    assert.equal(await effect("architect", "edit", [spec, plan], "other"), "deny");
    assert.equal(await effect("architect", "edit", [spec], "owner", "developer"), "deny");
    assert.equal(await effect("architect", "edit", [spec, "public.ts"]), "deny");
    assert.equal(await effect("architect", "edit", []), "deny");
    assert.equal(await effect("developer", "edit", [spec]), "deny");
    assert.equal(await effect("developer", "skill", ["ub-mode"]), "allow");
    assert.equal(await effect("developer", "skill", []), "deny");
    assert.equal(await effect("developer", "skill", ["other"]), "deny");
    assert.equal(await effect("architect", "skill", ["ub-mode"]), "deny");
    for (const path of [".env", "alias.ts", "hardlink.ts", "public.ts", ".", "..", "missing.ts"]) {
      assert.equal(await effect("developer", "read", [path]), "deny", path);
    }
    await rm(join(root, "hardlink.ts"));
    assert.equal(await effect("developer", "read", ["public.ts"]), "allow");
    assert.equal(await effect("reviewer", "read", ["public.ts"]), "deny");
    assert.equal(await effect("reviewer", "agentic_review_read", ["public.ts"]), "allow");
    assert.equal(await effect("architect", "agentic.accept", ["one"]), "ask");
    assert.equal(
      await policy.evaluate(
        "architect",
        { sessionID: "owner", action: "agentic.accept", resources: ["one"], source: { type: "tool" } },
        root,
      ),
      "deny",
    );
    assert.equal(await effect("architect", "grep", ["fixture"]), "allow");
    assert.equal(await effect("architect", "shell", ["pwd"]), "deny");
    bound = false;
    assert.equal(await effect("architect", "edit", [spec, plan]), "deny");
    assert.equal(await effect("architect", "read", [spec, "public.ts"]), "deny");
    const broken = new RolePermissionPolicy(async () => {
      throw new Error("context unavailable");
    });
    assert.equal(
      await broken.evaluate("architect", { sessionID: "owner", action: "edit", resources: [spec] }, root),
      "deny",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
