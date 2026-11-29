import { join } from "node:path";

import { WorkflowError } from "./errors.ts";
import type { ProjectIdentity } from "./project.ts";

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface TaskRecord {
  id: string;
  createdAt: string;
  completedAt: string | null;
}

export interface TaskRepository {
  list(): TaskRecord[];
  active(): TaskRecord | undefined;
  createAndActivate(task: TaskRecord): void;
  activate(id: string): TaskRecord;
}

export interface TaskStatus {
  activeTask: string | null;
  tasks: TaskRecord[];
}

export interface ActiveTaskContext {
  projectId: string;
  projectRoot: string;
  taskId: string;
  draftSpec: string;
  draftPlan: string;
  approvedSpec: string;
  approvedPlan: string;
}

export class TaskService {
  readonly #project: ProjectIdentity;
  readonly #repository: TaskRepository;
  readonly #now: () => string;

  constructor(project: ProjectIdentity, repository: TaskRepository, now = () => new Date().toISOString()) {
    this.#project = project;
    this.#repository = repository;
    this.#now = now;
  }

  status(): TaskStatus {
    return {
      activeTask: this.#repository.active()?.id ?? null,
      tasks: this.#repository.list(),
    };
  }

  create(id: string): string {
    if (!TASK_ID.test(id)) {
      throw new WorkflowError(
        "INVALID_TASK_ID",
        "Task ID must be 1-64 ASCII characters: alphanumeric first, then alphanumeric, dot, underscore, or dash",
        { id },
      );
    }
    this.#repository.createAndActivate({ id, createdAt: this.#now(), completedAt: null });
    return `ACTIVE TASK: ${id} (new, unapproved)`;
  }

  use(id: string): string {
    const task = this.#repository.activate(id);
    return `ACTIVE TASK: ${id}${task.completedAt === null ? "" : " (completed)"}`;
  }

  /** The caller serializes selection/allocation with the task repository transaction. */
  ensureDesignTask(): ActiveTaskContext {
    const active = this.#repository.active();
    if (active?.completedAt === null) return this.getActiveContext();
    const ids = new Set(this.#repository.list().map((task) => task.id));
    let index = 1;
    while (ids.has(`task-${index}`)) index += 1;
    this.create(`task-${index}`);
    return this.getActiveContext();
  }

  getActive(): TaskRecord {
    const task = this.#repository.active();
    if (!task) {
      throw new WorkflowError("NO_ACTIVE_TASK", "Create or select a task first");
    }
    return task;
  }

  getActiveContext(): ActiveTaskContext {
    const task = this.getActive();
    if (task.completedAt !== null) {
      throw new WorkflowError("TASK_COMPLETED", "The active task is completed; create or select an open task", {
        taskId: task.id,
      });
    }
    const taskRoot = join(this.#project.root, ".agentic", "tasks", task.id, "drafts");
    return {
      projectId: this.#project.id,
      projectRoot: this.#project.root,
      taskId: task.id,
      draftSpec: join(taskRoot, "spec.md"),
      draftPlan: join(taskRoot, "plan.md"),
      approvedSpec: join(this.#project.root, "specs", "tasks", task.id, "approved.md"),
      approvedPlan: join(this.#project.root, "plans", "tasks", task.id, "approved.md"),
    };
  }
}
