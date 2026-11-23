import { Plugin } from "@opencode/plugin";
import { type ApprovalDraft, type ApprovalOutcome, ApprovalService } from "./core/approval.ts";
import { describeError } from "./core/errors.ts";
import { fingerprint } from "./core/fingerprint.ts";
import { discoverProject, type ProjectIdentity } from "./core/project.ts";
import { TaskService, type TaskStatus } from "./core/tasks.ts";
import { TDDService } from "./core/tdd.ts";
import { parseTddCommand } from "./core/tdd-command.ts";
import { ApprovalFiles } from "./infrastructure/approval-files.ts";
import { ProcessExecutor } from "./infrastructure/process-executor.ts";
import { PythonTestCommandProfile } from "./infrastructure/python-test-command.ts";
import { SqliteStore } from "./infrastructure/sqlite-store.ts";

async function currentProject(ctx: Plugin.Context, sessionID: string): Promise<ProjectIdentity> {
  const session = await ctx.session.get({ sessionID });
  const directory = session.location.directory;
  if (typeof directory !== "string" || !directory.startsWith("/")) {
    throw new Error("PROJECT_UNRESOLVED: OpenCode session has no absolute directory");
  }
  return await discoverProject(directory);
}

function renderStatus(status: TaskStatus): string {
  const prefix = status.activeTask === null ? "NO ACTIVE TASK" : `ACTIVE TASK: ${status.activeTask}`;
  return `${prefix}\n${JSON.stringify(status)}`;
}

function renderApproval(outcome: ApprovalOutcome): string {
  return [
    `APPROVAL ${outcome.kind.toUpperCase()}`,
    `task: ${outcome.revision.taskId}`,
    `revision: ${outcome.revision.id}`,
    `spec_sha256: ${outcome.revision.specSha256}`,
    `plan_sha256: ${outcome.revision.planSha256}`,
  ].join("\n");
}

async function showResult(ctx: Plugin.Context, sessionID: string, result: string): Promise<void> {
  await ctx.session.synthetic({
    sessionID,
    text: `[Agentic Kit task result]\n${result}`,
    description: result,
    metadata: { agenticKitTaskResult: true, workflowFormat: "v0.9" },
    resume: false,
  });
}

export default Plugin.define({
  id: "agentic-kit.workflow.v0.9",
  async setup(ctx) {
    const permissionRegistration = await ctx.permission.hook("evaluate", (evaluation) => {
      if (evaluation.action !== "agentic.approve") return;
      if (evaluation.effect !== "deny") evaluation.effect = "ask";
      const taskId = evaluation.metadata?.taskId;
      evaluation.message =
        typeof taskId === "string"
          ? `Approve Spec and Plan for task ${taskId}?`
          : "Approve Spec and Plan for the active task?";
    });
    const registration = await ctx.command.transform((editor) => {
      editor.add({
        name: "task",
        description: "Task management: status, new <id>, use <id>",
        execute: async ({ sessionID, prompt }) => {
          const project = await currentProject(ctx, sessionID);
          const words = String(prompt?.text ?? "status")
            .trim()
            .split(/\s+/)
            .filter(Boolean);
          const operation = words[0] ?? "status";
          const store = await SqliteStore.open(project.id);
          try {
            const tasks = new TaskService(project, store);
            let result: string;
            if (operation === "status" && words.length === 1) result = renderStatus(tasks.status());
            else if (operation === "new" && words.length === 2) result = tasks.create(words[1]);
            else if (operation === "use" && words.length === 2) result = tasks.use(words[1]);
            else throw new Error("TASK_USAGE: /task status | /task new <id> | /task use <id>");
            await showResult(ctx, sessionID, result);
          } catch (error) {
            throw new Error(describeError(error), { cause: error });
          } finally {
            store.close();
          }
        },
      });
      editor.add({
        name: "approve",
        description: "Human approval for the active task: /approve [--replace]",
        execute: async ({ sessionID, prompt }) => {
          const argument = String(prompt?.text ?? "").trim();
          if (argument !== "" && argument !== "--replace") {
            throw new Error("APPROVE_USAGE: /approve | /approve --replace");
          }
          const project = await currentProject(ctx, sessionID);
          const store = await SqliteStore.open(project.id);
          try {
            const tasks = new TaskService(project, store);
            const approval = new ApprovalService(tasks, store, new ApprovalFiles(project.root));
            let draft: ApprovalDraft;
            try {
              draft = await approval.prepare({ replace: argument === "--replace" });
            } catch (error) {
              throw new Error(describeError(error), { cause: error });
            }
            await ctx.permission.assert({
              sessionID,
              action: "agentic.approve",
              resources: [tasks.getActiveContext().approvedSpec, tasks.getActiveContext().approvedPlan],
              save: [],
              metadata: {
                taskId: draft.taskId,
                revisionId: draft.id,
                replace: draft.replace,
                specSha256: draft.specSha256,
                planSha256: draft.planSha256,
              },
            });
            try {
              await showResult(ctx, sessionID, renderApproval(await approval.approvePrepared(draft)));
            } catch (error) {
              throw new Error(describeError(error), { cause: error });
            }
          } finally {
            store.close();
          }
        },
      });
      editor.add({
        name: "tdd",
        description: "Record native TDD evidence: RED, GREEN, or REFACTOR",
        execute: async ({ sessionID, prompt }) => {
          const project = await currentProject(ctx, sessionID);
          const store = await SqliteStore.open(project.id);
          try {
            const tasks = new TaskService(project, store);
            const approval = new ApprovalService(tasks, store, new ApprovalFiles(project.root));
            const profile = new PythonTestCommandProfile(project.root, {
              trustedUvExecutable: process.env.AGENTIC_UV_EXECUTABLE,
            });
            const service = new TDDService({
              project,
              repository: store,
              executor: new ProcessExecutor(),
              resolveCommand: async (command) => await profile.resolve(command),
              activeContext: () => {
                const taskId = tasks.getActiveContext().taskId;
                if (!store.currentApproval(taskId)) return { taskId, approvalRevisionId: null };
                const baseline = approval.validateCurrent();
                return { taskId, approvalRevisionId: baseline.revisionId };
              },
              fingerprint: async () => await fingerprint(project.root),
            });
            const evidence = await service.record(parseTddCommand(String(prompt?.text ?? "")));
            await showResult(
              ctx,
              sessionID,
              [
                `TDD EVIDENCE RECORDED: ${evidence.cycleId} ${evidence.stage.toUpperCase()} ${evidence.scope.toUpperCase()}`,
                `task: ${evidence.taskId}`,
                `approval_revision: ${evidence.approvalRevisionId}`,
                `exit_code: ${evidence.result?.exitCode}`,
                `output_sha256: ${evidence.result?.outputSha256}`,
              ].join("\n"),
            );
          } catch (error) {
            throw new Error(describeError(error), { cause: error });
          } finally {
            store.close();
          }
        },
      });
    });
    return async () => {
      await registration.dispose();
      await permissionRegistration.dispose();
    };
  },
});
