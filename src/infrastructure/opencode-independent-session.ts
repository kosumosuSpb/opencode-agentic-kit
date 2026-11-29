import { isDeepStrictEqual } from "node:util";
import type { Plugin } from "@opencode/plugin";
import { WorkflowError } from "../core/errors.ts";
import type { Submission } from "./independent-sessions.ts";

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type Message = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number];
type Assistant = Extract<Message, { type: "assistant" }>;
type SubmissionIdentity = Pick<Submission<unknown>, "messageId" | "callId">;

export type ModelIdentity = { providerID: string; id: string; variant?: string | undefined };

export function sameSessionModel(actual: ModelIdentity | undefined, expected: ModelIdentity | undefined): boolean {
  if (!actual || !expected) return false;
  return isDeepStrictEqual(
    { ...actual, variant: actual.variant === undefined ? "default" : actual.variant },
    { ...expected, variant: expected.variant === undefined ? "default" : expected.variant },
  );
}

/** SDK wait resolves on idle even when generation failed; inspect the terminal state before requiring a result. */
export async function waitForIndependentSession(
  ctx: Plugin.Context,
  id: string,
  code: string,
  label: string,
): Promise<void> {
  await ctx.session.wait({ sessionID: id });
  const session = await ctx.session.get({ sessionID: id });
  if (session.outcome === "interrupted") throw new WorkflowError(`${code}_CANCELLED`, `${label} was cancelled`);
  if (session.outcome === "succeeded" && (session.time.busy ?? 0) <= (session.time.idle ?? 0)) return;
  const messages = await ctx.session.context({ sessionID: id });
  const terminal =
    messages.findLast((message) => message.type === "idle") ??
    messages.findLast((message) => message.type === "assistant");
  const error = terminal?.error;
  if (error) throw sessionFailure(error, code, label);
  throw new WorkflowError(`${code}_RUNTIME`, `${label} did not finish successfully`);
}

function safeHttpStatus(status: number | undefined): number | undefined {
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
}

function sessionFailure(error: NonNullable<Assistant["error"]>, code: string, label: string): WorkflowError {
  // Only bounded protocol fields cross this boundary. Provider prose, response bodies and headers may contain secrets.
  const type = /^[a-z][a-z0-9.-]{0,79}$/u.test(error.type) ? error.type : "unknown";
  const status = safeHttpStatus(error.status);
  const hint =
    type === "provider.free-limit"
      ? "The provider refused free-model usage. Retry after the limit resets or explicitly select another configured model."
      : "Check the provider and model configuration before retrying.";
  return new WorkflowError(
    `${code}_${type.startsWith("provider.") ? "PROVIDER_ERROR" : "RUNTIME"}`,
    `${label} failed: ${type}${status === undefined ? "" : ` (HTTP ${status})`}. ${hint}`,
    { type, ...(status === undefined ? {} : { status }) },
  );
}

export async function verifyIndependentTranscript(
  ctx: Plugin.Context,
  id: string,
  expected: { promptId: string | undefined; agent: string; model: Session["model"]; tool: string; label: string },
  submission: SubmissionIdentity,
  fail: (message: string) => never,
): Promise<ModelIdentity> {
  const { promptId, agent, model, tool, label } = expected;
  const messages = await ctx.session.context({ sessionID: id });
  const users = messages.filter((message) => message.type === "user");
  const assistant = messages.filter((message) => message.type === "assistant");
  const last = assistant.sort((a, b) => a.time.created - b.time.created).at(-1);
  if (
    users.length !== 1 ||
    !users.some(({ id }) => id === promptId) ||
    !last?.model ||
    last.finish !== "stop" ||
    last.error ||
    !last.time.completed ||
    assistant.some((message) => message.agent !== agent || !sameSessionModel(message.model, model))
  ) {
    fail(`${label} transcript is incomplete or contains unexpected user input`);
  }
  if (!transcriptConfirmsSubmission(assistant, tool, submission)) {
    fail(`${label} transcript does not confirm the trusted submission`);
  }
  return last.model;
}

function transcriptConfirmsSubmission(assistant: Assistant[], tool: string, submission: SubmissionIdentity): boolean {
  const calls = assistant.flatMap((message) =>
    message.content.flatMap((part) => (part.type === "tool" && part.name === tool ? [{ message, part }] : [])),
  );
  return (
    calls.length === 1 &&
    calls.some(
      ({ message, part }) =>
        message.id === submission.messageId && part.id === submission.callId && part.state.status === "completed",
    )
  );
}
