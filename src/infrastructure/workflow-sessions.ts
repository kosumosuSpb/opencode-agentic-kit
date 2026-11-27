import type { Plugin } from "@opencode/plugin";

interface ModelIdentity {
  providerID: string;
  id: string;
  variant?: string | undefined;
}

export type DesignInput = { requirements: string; startMessageId: string };

type Purpose =
  | { role: "architect"; purpose: "design"; approvalRevisionId: string | null; input?: DesignInput | undefined }
  | { role: "developer"; purpose: "implementation"; approvalRevisionId: string };

type Binding = Purpose & {
  projectId: string;
  taskId: string;
  model: ModelIdentity;
};

type PendingBinding = { projectId: string };

interface Selection {
  agent?: string | undefined;
  model?: ModelIdentity | undefined;
}

// SDK selections and resolved requests can represent the default variant differently.
function sameModel(expected: ModelIdentity, selected?: ModelIdentity): boolean {
  return (
    expected.providerID === selected?.providerID &&
    expected.id === selected.id &&
    (expected.variant ?? "default") === (selected.variant ?? "default")
  );
}

/** Process-local grants. Active task and approval still come from the durable store. */
export class WorkflowSessions {
  readonly #bindings = new Map<string, Binding>();
  readonly #pending = new Map<string, PendingBinding>();
  #watchers = 0;

  async watch(ctx: Plugin.Context): Promise<() => Promise<void>> {
    const request = await ctx.session.hook("model.request", ({ sessionID, kind, agent, model }) => {
      if (kind !== "primary") return;
      this.#checkAgent(sessionID, agent);
      this.#checkModel(sessionID, model);
    });
    const subscription = new AbortController();
    this.#watchers += 1;
    void (async () => {
      for await (const event of ctx.event.subscribe({
        types: ["session.agent.selected", "session.model.selected", "session.moved", "session.deleted"],
        signal: subscription.signal,
      })) {
        const { sessionID } = event.data;
        switch (event.type) {
          case "session.agent.selected":
            this.#checkAgent(sessionID, event.data.agent);
            break;
          case "session.model.selected":
            this.#checkModel(sessionID, event.data.model);
            break;
          default:
            this.revoke(sessionID);
        }
      }
    })()
      .finally(() => {
        this.#watchers -= 1;
        if (this.#watchers === 0) {
          this.#bindings.clear();
          this.#pending.clear();
        }
      })
      .catch(() => subscription.abort());
    return async () => {
      subscription.abort();
      await request.dispose();
    };
  }

  bind(sessionID: string, binding: Binding): void {
    this.#bindings.set(sessionID, binding);
  }

  begin(sessionID: string, projectId: string): PendingBinding {
    this.revoke(sessionID);
    const pending = { projectId };
    this.#pending.set(sessionID, pending);
    return pending;
  }

  finish(sessionID: string, pending: PendingBinding, binding: Binding): boolean {
    if (this.#pending.get(sessionID) !== pending || pending.projectId !== binding.projectId) return false;
    this.#pending.delete(sessionID);
    this.bind(sessionID, binding);
    return true;
  }

  cancel(sessionID: string, pending: PendingBinding): void {
    if (this.#pending.get(sessionID) === pending) this.#pending.delete(sessionID);
  }

  lookup(sessionID: string): Binding | undefined {
    return this.#bindings.get(sessionID);
  }

  revoke(sessionID: string): void {
    this.#bindings.delete(sessionID);
    this.#pending.delete(sessionID);
  }

  taskSelected(projectId: string, taskId: string, initiatingDesign?: string): void {
    for (const [sessionID, pending] of this.#pending) {
      if (pending.projectId === projectId && sessionID !== initiatingDesign) this.revoke(sessionID);
    }
    for (const [sessionID, binding] of this.#bindings) {
      if (binding.projectId === projectId && binding.taskId !== taskId) this.revoke(sessionID);
    }
  }

  #checkAgent(sessionID: string, agent: Selection["agent"]): void {
    const binding = this.lookup(sessionID);
    if (binding && binding.role !== agent) this.revoke(sessionID);
  }

  #checkModel(sessionID: string, model: Selection["model"]): void {
    const binding = this.lookup(sessionID);
    if (binding && !sameModel(binding.model, model)) this.revoke(sessionID);
  }

  matches(
    sessionID: string,
    selection: Selection,
    target: Pick<Binding, "projectId" | "taskId" | "approvalRevisionId">,
  ): boolean {
    this.#checkAgent(sessionID, selection.agent);
    this.#checkModel(sessionID, selection.model);
    const binding = this.lookup(sessionID);
    if (!binding) return false;
    if (
      binding.projectId === target.projectId &&
      binding.taskId === target.taskId &&
      binding.approvalRevisionId === target.approvalRevisionId
    )
      return true;
    this.revoke(sessionID);
    return false;
  }
}
