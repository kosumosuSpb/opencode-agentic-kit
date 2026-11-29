import type { Plugin } from "@opencode/plugin";
import type { SessionRequest } from "@opencode/plugin/promise/session";
import { WorkflowError } from "../core/errors.ts";
import { sanitizeDiagnostic } from "./workflow-output.ts";

type SyntheticContext = { session: Pick<Plugin.Context["session"], "synthetic"> };

export type Progress = (message: string) => Promise<void>;

export function workflowBusy(label: string): WorkflowError {
  return new WorkflowError(
    "WORKFLOW_OPERATION_ACTIVE",
    `${label} is already running. Wait for it to finish before retrying.`,
  );
}

export async function showResult(
  ctx: SyntheticContext,
  sessionID: string,
  description: string,
  progress = false,
): Promise<void> {
  const safeDescription = sanitizeDiagnostic(description);
  await ctx.session.synthetic({
    sessionID,
    text: progress ? "" : `[Agentic Kit task result]\n${safeDescription}`,
    description: safeDescription,
    metadata: { agenticKitTaskResult: true, workflowFormat: "v0.9", ...(progress ? { agenticKitProgress: true } : {}) },
    resume: false,
  });
}

export async function showProgress(ctx: SyntheticContext, sessionID: string, message: string) {
  try {
    await showResult(ctx, sessionID, message, true);
  } catch {
    // Progress delivery must never invalidate a workflow operation or its receipt.
  }
}

export function omitWorkflowProgress(request: Pick<SessionRequest, "messages">): void {
  request.messages = request.messages.filter((message) => message.metadata?.agenticKitProgress !== true);
}
