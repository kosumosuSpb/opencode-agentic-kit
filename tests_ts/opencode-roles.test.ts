import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Plugin } from "@opencode/plugin";
import { OpenCodeRoles } from "../src/infrastructure/opencode-roles.ts";
import { REVIEW_TOOLS } from "../src/infrastructure/review-session.ts";
import { rolePermissions } from "../src/infrastructure/role-permission-policy.ts";

test("register all roles by upsert, replace default permissions, preserve native model settings", async () => {
  const model = { providerID: "custom", id: "model", variant: "high" };
  const agents = new Map<string, Record<string, unknown>>([
    ["developer", { model, permissions: [{ action: "*", resource: "*", effect: "allow" }] }],
  ]);
  let disposed = 0;
  const registration = {
    dispose: async () => {
      disposed += 1;
    },
  };
  const ctx = {
    agent: {
      transform: async (transform: (editor: unknown) => void) => {
        transform({
          update: (id: string, update: (agent: Record<string, unknown>) => void) => {
            const agent = agents.get(id) ?? { permissions: [{ action: "*", resource: "*", effect: "allow" }] };
            update(agent);
            agents.set(id, agent);
          },
        });
        return registration;
      },
    },
    permission: { hook: async () => registration },
    session: { hook: async () => registration },
    tool: { hook: async () => registration },
  } as unknown as Plugin.Context;
  const dispose = await new OpenCodeRoles(ctx, async () => ({
    root: "/",
    paths: [],
    stillBound: () => false,
  })).register();
  assert.deepEqual([...agents.keys()].sort(), ["architect", "developer", "reviewer"]);
  for (const id of ["architect", "developer", "reviewer"] as const) {
    const agent = agents.get(id);
    assert.equal(agent?.mode, "primary");
    assert.equal(agent?.hidden, false);
    assert.match(
      String(agent?.system),
      /Use the user's language for natural-language messages, reports, conclusions, and reasoning/u,
    );
    assert.match(String(agent?.system), /Preserve machine-readable fields, enum values, tool names, and error codes/u);
    assert.deepEqual(agent?.permissions, rolePermissions(id));
  }
  const architectSystem = String(agents.get("architect")?.system);
  assert.match(architectSystem, /unittest RED.*assertion failures.*no test errors/);
  assert.match(architectSystem, /\/env prepare/);
  assert.match(architectSystem, /FAST, VERIFY and FULL/);
  assert.match(architectSystem, /runtime dependencies.*development tools/);
  assert.match(architectSystem, /unanswered.*ask again/);
  const selfReview = architectSystem.split("## Mandatory Architect self-review\n")[1]?.split("\n## ")[0] ?? "";
  for (const expectation of [
    /Before calling agentic_design_submit/,
    /initial requirements.*available user clarifications/,
    /complete, unambiguous and verifiable/,
    /Spec and Plan consistency/,
    /TDD cycles.*expected RED.*regression checks.*Quality Gates/,
    /unverified assumptions.*unconfirmed commands/,
    /boundary cases/,
    /SOLID, DRY, KISS and YAGNI/,
    /unjustified abstractions.*scope/,
    /Fix.*blocking/,
    /ask the user for clarification/,
    /Disclose.*non-blocking.*uncertainties/,
    /Never claim to have verified unavailable information/,
    /Design Contract.*independent Design Validator.*Human Approval/,
  ]) {
    assert.match(selfReview, expectation);
  }
  assert.deepEqual(agents.get("developer")?.model, model);
  assert.equal(agents.get("architect")?.model, undefined);
  assert.equal(agents.get("reviewer")?.model, undefined);
  assert.deepEqual(
    rolePermissions("reviewer")
      .slice(1)
      .map((rule) => rule.action)
      .sort(),
    [...REVIEW_TOOLS].sort(),
  );
  await dispose();
  assert.equal(disposed, 5);
});

test("role hook rejects session overrides, checks drafts, and distinguishes approval from other confirmations", async () => {
  const root = await mkdtemp(join(tmpdir(), "ak-roles-"));
  try {
    await mkdir(join(root, ".git", "objects"), { recursive: true });
    await mkdir(join(root, ".git", "refs"));
    await writeFile(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    let agent = "architect";
    let active = "one";
    let evaluate: (input: Record<string, unknown>) => Promise<void> = async () => assert.fail("hook missing");
    const registration = { dispose: async () => {} };
    const ctx = {
      agent: { transform: async () => registration },
      session: { get: async () => ({ agent, location: { directory: root } }), hook: async () => registration },
      tool: { hook: async () => registration },
      permission: {
        hook: async (_: string, callback: typeof evaluate) => {
          evaluate = callback;
          return registration;
        },
      },
    } as unknown as Plugin.Context;
    const draft = (id: string) => join(root, ".agentic", "tasks", id, "drafts");
    await mkdir(draft("one"), { recursive: true });
    await mkdir(draft("two"), { recursive: true });
    const roles = new OpenCodeRoles(ctx, async () => {
      if (active !== "one") return undefined;
      return { root, paths: [join(draft("one"), "spec.md"), join(draft("one"), "plan.md")], stillBound: () => true };
    });
    await roles.register();
    async function effect(action: string, resource: string, options: Record<string, unknown> = {}) {
      const input = {
        sessionID: "session",
        action,
        resources: [resource],
        effect: "allow",
        source: { type: "tool" },
        ...options,
      };
      await evaluate(input);
      return input.effect;
    }
    assert.equal(await effect("edit", ".agentic/tasks/one/drafts/spec.md"), "allow");
    assert.equal(await effect("edit", ".agentic/tasks/two/drafts/spec.md"), "deny");
    assert.equal(await effect("edit", "src/app.py"), "deny");
    assert.equal(await effect("skill", "ub-mode"), "deny");
    assert.equal(await effect("shell", "touch src/app.py"), "deny");
    assert.equal(await effect("edit", "specs/tasks/one/approved.md"), "deny");
    for (const path of [
      ".env.local",
      ".aws/config",
      ".git/config",
      ".agentic/db",
      ".npmrc",
      "private.p12",
      "../outside",
    ]) {
      assert.equal(await effect("read", path), "deny", path);
    }
    await symlink(join(root, ".env.local"), join(root, "alias.txt"));
    assert.equal(await effect("read", "alias.txt"), "deny");
    await writeFile(join(root, ".env.example"), "FAKE=example");
    assert.equal(await effect("read", ".env.example"), "allow");
    assert.equal(await effect("read", "."), "deny");
    assert.equal(await effect("agentic.approve", "one"), "deny");
    assert.equal(await effect("agentic.approve", "one", { source: undefined }), "ask");
    assert.equal(await effect("agentic.accept", "one", { source: undefined }), "ask");
    active = "two";
    assert.equal(await effect("edit", ".agentic/tasks/one/drafts/spec.md"), "deny");
    assert.equal(await effect("edit", ".agentic/tasks/two/drafts/spec.md"), "deny");
    await symlink(join(root, "outside"), join(draft("two"), "plan.md"));
    assert.equal(await effect("edit", ".agentic/tasks/two/drafts/plan.md"), "deny");
    agent = "developer";
    assert.equal(await effect("edit", "src/app.py"), "deny");
    assert.equal(await effect("edit", "tests/test_app.py"), "deny");
    assert.equal(await effect("edit", "../outside.py"), "deny");
    assert.equal(await effect("edit", "specs/tasks/two/approved.md"), "deny");
    assert.equal(await effect("edit", "plans/tasks/two/approved.md"), "deny");
    assert.equal(await effect("edit", ".git/config"), "deny");
    assert.equal(await effect("edit", ".agentic/tasks/two/drafts/spec.md"), "deny");
    await symlink(join(root, "specs"), join(root, "redirect"));
    assert.equal(await effect("edit", "redirect/tasks/two/approved.md"), "deny");
    assert.equal(await effect("shell", "python -m pytest"), "deny");
    for (const command of ["git commit", "git push origin main", "npm publish", "kubectl apply -f release.yaml"]) {
      assert.equal(await effect("shell", command), "deny");
    }
    assert.equal(await effect("shell", "git push origin main"), "deny");
    assert.equal(await effect("mcp_write", "*"), "deny");
    assert.equal(await effect("edit", "src/app.py", { agent: "architect" }), "deny");
    assert.equal(await effect("edit", "src/app.py", { effect: "deny" }), "deny");
    agent = "reviewer";
    assert.equal(await effect("edit", "src/app.py"), "deny");
    assert.equal(await effect("agentic_review_read", "*"), "allow");
    agent = "build";
    assert.equal(await effect("edit", "src/app.py"), "allow");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
