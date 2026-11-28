import { designBinding, designSnapshot } from "../core/design-validation.ts";
import { describeError, WorkflowError } from "../core/errors.ts";
import type { ProjectIdentity } from "../core/project.ts";
import { type TaskRecord, TaskService } from "../core/tasks.ts";
import { ApprovalFiles } from "./approval-files.ts";
import { ImplementationState } from "./implementation-state.ts";
import { designNextHint, designRevision, type OpenCodeDesign } from "./opencode-design.ts";
import type { SqliteStore } from "./sqlite-store.ts";
import type { WorkflowSessions } from "./workflow-sessions.ts";

export async function currentDesignHint(project: ProjectIdentity, store: SqliteStore): Promise<string> {
  const active = store.tasks.active();
  if (!active || active.completedAt !== null) return "NEXT: /task new <id> or /design to start a task";
  const tasks = new TaskService(project, store.tasks);
  try {
    const revision = designRevision(project, store, tasks);
    const task = tasks.getActiveContext();
    const hint = designNextHint(
      () => designBinding(task, revision, designSnapshot(new ApprovalFiles(project.root), task)),
      (taskId) => store.designValidations.latest(taskId),
      store.approvals.currentApproval(active.id),
    );
    if (revision === null) return hint ?? "NEXT: /design";
    const implementation = await new ImplementationState(project, store).evidence();
    return [hint, `APPROVED. ${implementation.next}. If environment preparation is required, use /env prepare.`]
      .filter(Boolean)
      .join("\n");
  } catch (error) {
    return describeError(error);
  }
}

function taskLine(store: SqliteStore, task: TaskRecord, isActive: boolean, hint?: string): string {
  const label = `- ${task.id}${isActive ? " (active)" : ""}`;
  if (task.completedAt !== null) return `${label} — completed`;
  const approval = store.approvals.pendingApproval(task.id)
    ? "approval pending"
    : store.approvals.currentApproval(task.id)
      ? "approval recorded"
      : "unapproved";
  const next = isActive ? (hint ?? "/task status") : `/task use ${task.id}`;
  return `${label} — open, ${approval}; next: ${next}`;
}

async function listTasks(project: ProjectIdentity, store: SqliteStore, all: boolean): Promise<string> {
  const { active, tasks } = store.transaction(() => ({ active: store.tasks.active(), tasks: store.tasks.list() }));
  const hint = active?.completedAt === null ? await currentDesignHint(project, store) : undefined;
  const rows = tasks
    .filter((task) => all || task.completedAt === null)
    .map((task) => taskLine(store, task, task.id === active?.id, hint));
  return rows.length ? ["TASKS", ...rows].join("\n") : all ? "NO TASKS" : "NO OPEN TASKS";
}

async function useTask(
  project: ProjectIdentity,
  store: SqliteStore,
  sessions: WorkflowSessions,
  design: OpenCodeDesign,
  sessionID: string,
  taskId: string,
): Promise<string> {
  const tasks = new TaskService(project, store.tasks);
  const result = tasks.use(taskId);
  sessions.taskSelected(project.id, taskId);
  sessions.revoke(sessionID);
  if (tasks.getActive().completedAt !== null) return `${result}\nCompleted task is available for inspection.`;
  try {
    const { target } = await design.resume(sessionID, project, async () => {
      const target = tasks.getActiveContext();
      if (target.taskId !== taskId) throw new WorkflowError("DESIGN_TASK_CHANGED", "Select the task again");
      return { target, approvalRevisionId: designRevision(project, store, tasks) };
    });
    const hint = (await currentDesignHint(project, store)).replace(
      "Continue /design.",
      "Continue with the Architect in this session.",
    );
    return `${result}\nDESIGN CONTEXT RESTORED\nDrafts: ${target.draftSpec} and ${target.draftPlan}\n${hint}`;
  } catch (error) {
    return `${result}\nDESIGN CONTEXT UNAVAILABLE: ${describeError(error)}`;
  }
}

const TASK_USAGE = "TASK_USAGE: /task status | /task list [--all] | /task new <id> | /task use <id>";

function taskId(argument: string | undefined): string {
  if (argument === undefined) throw new Error(TASK_USAGE);
  return argument;
}

async function taskStatus(project: ProjectIdentity, store: SqliteStore): Promise<string> {
  const status = new TaskService(project, store.tasks).status();
  return [
    status.activeTask === null ? "NO ACTIVE TASK" : `ACTIVE TASK: ${status.activeTask}`,
    JSON.stringify(status),
    await currentDesignHint(project, store),
  ].join("\n");
}

export async function executeTaskCommand(
  project: ProjectIdentity,
  store: SqliteStore,
  sessions: WorkflowSessions,
  design: OpenCodeDesign,
  sessionID: string,
  words: readonly string[],
): Promise<string> {
  const [operation, argument, extra] = words;
  if (extra !== undefined) throw new Error(TASK_USAGE);
  switch (operation) {
    case "list":
      if (argument !== undefined && argument !== "--all") throw new Error(TASK_USAGE);
      return await listTasks(project, store, argument === "--all");
    case "status":
      if (argument !== undefined) throw new Error(TASK_USAGE);
      return await taskStatus(project, store);
    case "new": {
      const id = taskId(argument);
      const result = new TaskService(project, store.tasks).create(id);
      sessions.taskSelected(project.id, id);
      return `${result}\n${await currentDesignHint(project, store)}`;
    }
    case "use":
      return await useTask(project, store, sessions, design, sessionID, taskId(argument));
    default:
      throw new Error(TASK_USAGE);
  }
}
