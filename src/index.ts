import { Plugin } from "@opencode/plugin";

import { describeError } from "./core/errors.ts";
import { discoverProject, type ProjectIdentity } from "./core/project.ts";
import { TaskService, type TaskStatus } from "./core/tasks.ts";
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
    });
    return async () => await registration.dispose();
  },
});
