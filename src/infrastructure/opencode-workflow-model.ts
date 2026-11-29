import { WorkflowError } from "../core/errors.ts";

export function requireWorkflowModel<T>(
  role: "architect" | "developer" | "reviewer",
  agent: { mode: string; model?: T },
): T {
  if (agent.model === undefined || agent.model === null) {
    throw new WorkflowError(
      "MODEL_NOT_CONFIGURED",
      `Configure agents.${role}.model in opencode.json (provider/model). Use /connect and /models to find available models, then restart OpenCode.`,
      { role },
    );
  }
  if (agent.mode === "subagent") {
    throw new WorkflowError("ROLE_NOT_PRIMARY", `Configure ${role} as a primary workflow agent`);
  }
  return agent.model;
}
