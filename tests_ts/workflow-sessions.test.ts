import assert from "node:assert/strict";
import test from "node:test";
import { classifyShell } from "../src/infrastructure/shell-policy.ts";
import { WorkflowSessions } from "../src/infrastructure/workflow-sessions.ts";

const model = { providerID: "provider", id: "model", variant: "high" };
const binding = {
  role: "architect",
  purpose: "design",
  projectId: "project",
  taskId: "task",
  approvalRevisionId: "revision",
  model,
} as const;

test("a session grant requires the same project, task, role, explicit model and revision", () => {
  const sessions = new WorkflowSessions();
  const selection = { agent: "architect", model };
  for (const target of [
    { ...binding, projectId: "another-project" },
    { ...binding, taskId: "another-task" },
    { ...binding, approvalRevisionId: "replacement" },
  ]) {
    sessions.bind("owner", binding);
    assert.equal(sessions.matches("another-session", selection, binding), false);
    assert.equal(sessions.matches("owner", selection, target), false);
    assert.equal(sessions.matches("owner", selection, binding), false);
  }
  for (const incompatible of [
    { agent: "developer", model },
    { agent: "architect" },
    { agent: "architect", model: { ...model, variant: "low" } },
  ]) {
    sessions.bind("owner", binding);
    assert.equal(sessions.matches("owner", incompatible, binding), false);
    assert.equal(sessions.matches("owner", selection, binding), false);
  }
  sessions.bind("owner", binding);
  sessions.taskSelected("unrelated-project", "another-task");
  sessions.taskSelected("project", "task");
  assert.equal(sessions.matches("owner", selection, binding), true);
  sessions.taskSelected("project", "another-task");
  sessions.taskSelected("project", "task");
  assert.equal(sessions.matches("owner", selection, binding), false);
});

test("shell policy separates recognized forbidden operations, safe and unclassified commands", () => {
  for (const command of [
    "git commit",
    "git -C . push origin main",
    "npm publish",
    "cargo publish",
    "twine upload dist/*",
    "docker push image",
    "terraform apply",
    "make deploy",
    "touch a",
    "sed -i s/a/b/ a",
    "echo data > path",
    "pwd && git push",
    "echo $(pwd)",
    "cat .aws/config",
    "cat './.env.local'",
    "python -c snapshot()",
  ]) {
    assert.equal(classifyShell(command), "forbidden", command);
  }
  assert.equal(classifyShell(" pwd "), "safe");
  assert.equal(classifyShell("python -m pytest"), "confirm");
});

test("pending grants are isolated by project, canceled on revoke and cannot replace a newer grant", () => {
  const sessions = new WorkflowSessions();
  const first = sessions.begin("owner", binding.projectId);
  sessions.taskSelected("other-project", "another-task");
  sessions.taskSelected(binding.projectId, binding.taskId, "owner");
  assert.equal(sessions.finish("owner", first, binding), true);
  const second = sessions.begin("owner", binding.projectId);
  assert.equal(sessions.lookup("owner"), undefined);
  const third = sessions.begin("owner", binding.projectId);
  sessions.cancel("owner", second);
  assert.equal(sessions.finish("owner", second, binding), false);
  assert.equal(sessions.finish("owner", third, { ...binding, projectId: "other-project" }), false);
  sessions.revoke("owner");
  assert.equal(sessions.finish("owner", third, binding), false);
  const fourth = sessions.begin("owner", binding.projectId);
  sessions.cancel("owner", fourth);
  assert.equal(sessions.finish("owner", fourth, binding), false);
});
