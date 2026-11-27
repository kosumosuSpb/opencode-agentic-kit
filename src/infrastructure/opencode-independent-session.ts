import { isDeepStrictEqual } from "node:util";
import type { Plugin } from "@opencode/plugin";
import type { Submission } from "./independent-sessions.ts";

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
type Message = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number];
type Assistant = Extract<Message, { type: "assistant" }>;
type SubmissionIdentity = Pick<Submission<unknown>, "messageId" | "callId">;

type ModelIdentity = { providerID: string; id: string; variant?: string | undefined };

export function sameSessionModel(actual: ModelIdentity | undefined, expected: ModelIdentity | undefined): boolean {
  if (!actual || !expected) return false;
  return isDeepStrictEqual(
    { ...actual, variant: actual.variant === undefined ? "default" : actual.variant },
    { ...expected, variant: expected.variant === undefined ? "default" : expected.variant },
  );
}

export async function verifyIndependentTranscript(
  ctx: Plugin.Context,
  id: string,
  expected: { promptId: string | undefined; agent: string; model: Session["model"]; tool: string; label: string },
  submission: SubmissionIdentity,
  fail: (message: string) => never,
): Promise<void> {
  const { promptId, agent, model, tool, label } = expected;
  const messages = await ctx.session.context({ sessionID: id });
  const users = messages.filter((message) => message.type === "user");
  const assistant = messages.filter((message) => message.type === "assistant");
  const last = assistant.sort((a, b) => a.time.created - b.time.created).at(-1);
  if (
    users.length !== 1 ||
    !users.some(({ id }) => id === promptId) ||
    !last ||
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
