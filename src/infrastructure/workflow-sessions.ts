import type { Plugin } from "@opencode/plugin";

interface ModelIdentity {
  providerID: string;
  id: string;
  variant?: string | undefined;
}

export const IMPLEMENTATION_EVIDENCE = "agentic_implementation_evidence";
export const IMPLEMENTATION_TDD = "agentic_tdd";
export const IMPLEMENTATION_FAST = "agentic_fast";
export const IMPLEMENTATION_CHECKS = "agentic_current_checks";
export const IMPLEMENTATION_TOOLS = new Set([
  IMPLEMENTATION_EVIDENCE,
  IMPLEMENTATION_TDD,
  IMPLEMENTATION_FAST,
  IMPLEMENTATION_CHECKS,
]);

export type DesignInput = { requirements: string; startMessageId: string };

type Purpose =
  | { role: "architect"; purpose: "design"; approvalRevisionId: string | null; input?: DesignInput | undefined }
  | {
      role: "developer";
      purpose: "implementation";
      approvalRevisionId: string;
      skill?: { path: string; sha256: string };
    };

type Binding = Purpose & {
  projectId: string;
  taskId: string;
  model: ModelIdentity;
  directory?: string;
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
  readonly #skills = new WeakSet<Binding>();
  readonly #cancellations = new WeakMap<Binding, AbortController>();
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
          for (const sessionID of this.#bindings.keys()) this.revoke(sessionID);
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
    this.revoke(sessionID);
    this.#bindings.set(sessionID, binding);
    this.#cancellations.set(binding, new AbortController());
  }

  skillLoaded(sessionID: string, binding: Binding): void {
    if (binding.purpose === "implementation" && this.lookup(sessionID) === binding) this.#skills.add(binding);
  }

  hasSkill(sessionID: string): boolean {
    const binding = this.lookup(sessionID);
    return binding !== undefined && this.#skills.has(binding);
  }

  signal(sessionID: string): AbortSignal | undefined {
    const binding = this.lookup(sessionID);
    return binding && this.#cancellations.get(binding)?.signal;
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
    const binding = this.lookup(sessionID);
    if (binding) {
      this.#cancellations.get(binding)?.abort();
      this.#skills.delete(binding);
    }
    this.#bindings.delete(sessionID);
    this.#pending.delete(sessionID);
  }

  approvalReplaced(projectId: string, taskId: string, previousRevisionId: string): void {
    for (const [sessionID, binding] of this.#bindings) {
      if (
        binding.purpose === "implementation" &&
        binding.projectId === projectId &&
        binding.taskId === taskId &&
        binding.approvalRevisionId === previousRevisionId
      )
        this.revoke(sessionID);
    }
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
