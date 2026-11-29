import type { ApprovalRevision } from "../core/approval.ts";
import { draftMatchesApproval } from "../core/design-contract.ts";
import { designBinding, designSnapshot } from "../core/design-validation.ts";
import { describeError, hasErrorCode, WorkflowError } from "../core/errors.ts";
import type { ProjectIdentity } from "../core/project.ts";
import { type ActiveTaskContext, type TaskRecord, TaskService } from "../core/tasks.ts";
import { ApprovalFiles } from "./approval-files.ts";
import { ImplementationState } from "./implementation-state.ts";
import { designNextHint, designRevision, type OpenCodeDesign } from "./opencode-design.ts";
import type { SqliteStore } from "./sqlite-store.ts";
import { formatWorkflowDate } from "./workflow-output.ts";
import type { WorkflowSessions } from "./workflow-sessions.ts";

function draftBinding(task: ActiveTaskContext, approval: ApprovalRevision | undefined) {
  const files = new ApprovalFiles(task.projectRoot);
  try {
    return designBinding(task, approval?.id ?? null, designSnapshot(files, task));
  } catch (error) {
    if (!approval || !hasErrorCode(error, "DRAFT_MISSING")) throw error;
    const spec = files.readOptionalDraft(task.draftSpec);
    const plan = files.readOptionalDraft(task.draftPlan);
    if (
      (spec && !draftMatchesApproval(spec, approval.specContent, files.relative(task.draftSpec))) ||
      (plan && !draftMatchesApproval(plan, approval.planContent, files.relative(task.draftPlan)))
    )
      throw error;
    if (spec && plan) throw error;
    return undefined;
  }
}

export async function currentDesignHint(project: ProjectIdentity, store: SqliteStore): Promise<string> {
  const active = store.tasks.active();
  if (!active || active.completedAt !== null) return "NEXT: /task new <id> or /design to start a task";
  const tasks = new TaskService(project, store.tasks);
  try {
    const revision = designRevision(project, store, tasks);
    const task = tasks.getActiveContext();
    const approval = store.approvals.currentApproval(task.taskId);
    if ((approval?.id ?? null) !== revision || task.taskId !== active.id)
      throw new WorkflowError("DESIGN_TASK_CHANGED", "Task or Approval changed while checking status");
    const hint = designNextHint(
      () => draftBinding(task, approval),
      (taskId) => store.designValidations.latest(taskId),
      approval,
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

function taskLine(store: SqliteStore, task: TaskRecord, label: string, next = ""): string {
  if (task.completedAt !== null)
    return `${label} — COMPLETED · created ${formatWorkflowDate(task.createdAt)} · completed ${formatWorkflowDate(task.completedAt)}`;
  const approval = store.approvals.pendingApproval(task.id)
    ? "approval pending"
    : store.approvals.currentApproval(task.id)
      ? "approval recorded"
      : "unapproved";
  return `${label} — OPEN · ${approval} · created ${formatWorkflowDate(task.createdAt)}${next}`;
}

async function listTasks(project: ProjectIdentity, store: SqliteStore, all: boolean): Promise<string> {
  const { active, tasks } = store.transaction(() => ({ active: store.tasks.active(), tasks: store.tasks.list() }));
  const hint = active?.completedAt === null ? await currentDesignHint(project, store) : undefined;
  const rows = tasks
    .filter((task) => all || task.completedAt === null)
    .map((task) => {
      const isActive = task.id === active?.id;
      const label = `- ${task.id}${isActive ? " (active)" : ""}`;
      const next = isActive ? (hint ? `\n  ${hint.replaceAll("\n", "\n  ")}` : "") : ` · use /task use ${task.id}`;
      return taskLine(store, task, label, next);
    });
  if (rows.length) return ["TASKS", ...rows].join("\n");
  return [all ? "NO TASKS" : "NO OPEN TASKS", "Next: /task new <id> or /design to start a task"].join("\n");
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
  const completedAt = tasks.getActive().completedAt;
  if (completedAt !== null) {
    return [
      result,
      `State: COMPLETED · ${formatWorkflowDate(completedAt)}`,
      "Completed task is available for inspection.",
      "Next: /task status or /task new <id>",
    ].join("\n");
  }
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
  const task = store.tasks.active();
  return [
    task ? taskLine(store, task, `ACTIVE TASK: ${task.id}`) : "NO ACTIVE TASK",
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
