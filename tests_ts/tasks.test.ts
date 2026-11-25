import assert from "node:assert/strict";
import test from "node:test";

import { WorkflowError } from "../src/core/errors.ts";
import { type TaskRecord, type TaskRepository, TaskService } from "../src/core/tasks.ts";

class MemoryTasks implements TaskRepository {
  readonly records = new Map<string, TaskRecord>();
  activeId: string | null = null;

  list(): TaskRecord[] {
    return [...this.records.values()].sort((left, right) => left.id.localeCompare(right.id));
  }

  active(): TaskRecord | undefined {
    return this.activeId === null ? undefined : this.records.get(this.activeId);
  }

  createAndActivate(task: TaskRecord): void {
    if (this.records.has(task.id)) throw new WorkflowError("TASK_EXISTS", `Task already exists: ${task.id}`);
    this.records.set(task.id, task);
    this.activeId = task.id;
  }

  activate(id: string): TaskRecord {
    const task = this.records.get(id);
    if (!task) throw new WorkflowError("UNKNOWN_TASK", `Unknown task: ${id}`);
    this.activeId = id;
    return task;
  }
}

function service(repository = new MemoryTasks()): TaskService {
  return new TaskService(
    { id: "0123456789abcdef0123", root: "/work/project" },
    repository,
    () => "2026-11-22T10:15:00.000Z",
  );
}

test("empty status is explicit and creating a task activates it", () => {
  const tasks = service();
  assert.deepEqual(tasks.status(), { activeTask: null, tasks: [] });

  assert.equal(tasks.create("foundation-a"), "ACTIVE TASK: foundation-a (new, unapproved)");
  assert.deepEqual(tasks.status(), {
    activeTask: "foundation-a",
    tasks: [{ id: "foundation-a", createdAt: "2026-11-22T10:15:00.000Z", completedAt: null }],
  });
  assert.equal(tasks.getActive().id, "foundation-a");
});

test("task IDs follow the 1-64 ASCII contract", () => {
  const valid = ["a", "0", "A.b_c-9", `a${"b".repeat(63)}`];
  for (const id of valid) assert.doesNotThrow(() => service().create(id), id);
  const invalid = ["", "-starts-with-dash", "with space", "задача", `a${"b".repeat(64)}`];
  for (const id of invalid) {
    assert.throws(
      () => service().create(id),
      (error: unknown) => error instanceof WorkflowError && error.code === "INVALID_TASK_ID",
      id,
    );
  }
});

test("duplicate creation and selecting an unknown task are structured errors", () => {
  const tasks = service();
  tasks.create("one");
  assert.throws(
    () => tasks.create("one"),
    (error: unknown) => error instanceof WorkflowError && error.code === "TASK_EXISTS",
  );
  assert.throws(
    () => tasks.use("missing"),
    (error: unknown) => error instanceof WorkflowError && error.code === "UNKNOWN_TASK",
  );
});

test("selects a known task and derives deterministic task-scoped paths", () => {
  const tasks = service();
  tasks.create("one");
  tasks.create("two");
  assert.equal(tasks.use("one"), "ACTIVE TASK: one");
  assert.deepEqual(tasks.getActiveContext(), {
    projectId: "0123456789abcdef0123",
    projectRoot: "/work/project",
    taskId: "one",
    draftSpec: "/work/project/.agentic/tasks/one/drafts/spec.md",
    draftPlan: "/work/project/.agentic/tasks/one/drafts/plan.md",
    approvedSpec: "/work/project/specs/tasks/one/approved.md",
    approvedPlan: "/work/project/plans/tasks/one/approved.md",
  });
});

test("missing and completed active tasks cannot be treated as open", () => {
  const repository = new MemoryTasks();
  const tasks = service(repository);
  assert.throws(
    () => tasks.getActive(),
    (error: unknown) => error instanceof WorkflowError && error.code === "NO_ACTIVE_TASK",
  );
  repository.records.set("done", {
    id: "done",
    createdAt: "2026-11-20T00:00:00.000Z",
    completedAt: "2026-11-21T00:00:00.000Z",
  });
  repository.activeId = "done";
  assert.equal(tasks.getActive().completedAt, "2026-11-21T00:00:00.000Z");
  assert.throws(
    () => tasks.getActiveContext(),
    (error: unknown) => error instanceof WorkflowError && error.code === "TASK_COMPLETED",
  );
  assert.equal(tasks.use("done"), "ACTIVE TASK: done (completed)");
});

test("design reuses an open task and allocates a new ID after acceptance", () => {
  const repository = new MemoryTasks();
  const tasks = service(repository);
  assert.equal(tasks.ensureDesignTask().taskId, "task-1");
  assert.equal(tasks.ensureDesignTask().taskId, "task-1");
  assert.equal(repository.records.size, 1);
  tasks.create("task-2");
  tasks.use("task-1");
  const first = repository.records.get("task-1");
  assert.ok(first);
  first.completedAt = "2026-11-22T11:00:00.000Z";
  assert.equal(tasks.ensureDesignTask().taskId, "task-3");
  assert.equal(repository.records.size, 3);
});
