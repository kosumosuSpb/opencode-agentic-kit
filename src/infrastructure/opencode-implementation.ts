import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { Plugin } from "@opencode/plugin";
import { Error as ToolError } from "@opencode/plugin/promise/tool";
import type { ApprovalBaseline } from "../core/approval.ts";
import { describeError, WorkflowError } from "../core/errors.ts";
import { discoverProject, type ProjectIdentity } from "../core/project.ts";
import type { TddScope, TddStage } from "../core/tdd.ts";
import {
  boundedExecution,
  ImplementationState,
  implementationText,
  requireImplementationEnvironment,
} from "./implementation-state.ts";
import type { Progress } from "./opencode-feedback.ts";
import { requireWorkflowModel } from "./opencode-workflow-model.ts";
import { pytestConfigurations } from "./python-test-command.ts";
import type { SqliteStore } from "./sqlite-store.ts";
import type { WorkflowSessions } from "./workflow-sessions.ts";
import {
  IMPLEMENTATION_CHECKS,
  IMPLEMENTATION_EVIDENCE,
  IMPLEMENTATION_FAST,
  IMPLEMENTATION_TDD,
  IMPLEMENTATION_TOOLS,
} from "./workflow-sessions.ts";

type CommandEditor = Parameters<Parameters<Plugin.Context["command"]["transform"]>[0]>[0];
type CommandInput = Parameters<Parameters<CommandEditor["add"]>[0]["execute"]>[0];
type Binding = NonNullable<ReturnType<WorkflowSessions["lookup"]>>;
type ImplementationBinding = Extract<Binding, { purpose: "implementation" }>;
type Selection = {
  directory: string;
  selected: Awaited<ReturnType<Plugin.Context["session"]["get"]>>;
  model: Binding["model"];
  target: Pick<Binding, "projectId" | "taskId" | "approvalRevisionId">;
  skill: { path: string; sha256: string };
};
const EMPTY = { type: "object", properties: {}, additionalProperties: false } as const;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Native Developer lifecycle; all execution and durable proof remain in existing services. */
export class OpenCodeImplementation {
  readonly #ctx: Plugin.Context;
  readonly #sessions: WorkflowSessions;
  readonly #starting = new Set<string>();
  readonly #skillCalls = new Map<string, { binding: Binding; sessionID: string }>();
  readonly #openStore: (projectId: string) => Promise<SqliteStore>;
  constructor(ctx: Plugin.Context, sessions: WorkflowSessions, openStore: (projectId: string) => Promise<SqliteStore>) {
    this.#openStore = openStore;
    this.#ctx = ctx;
    this.#sessions = sessions;
  }

  async #model(project: ProjectIdentity) {
    const { data } = await this.#ctx.agent.get({ agentID: "developer", location: { directory: project.root } });
    return requireWorkflowModel("developer", data);
  }

  async #skill(project: ProjectIdentity) {
    const { data } = await this.#ctx.skill.list({ location: { directory: project.root } });
    const skill = data.find((item) => item.id === "ub-mode");
    if (!skill?.content.trim())
      throw new WorkflowError(
        "IMPLEMENTATION_SKILL_MISSING",
        "The original ub-mode skill must be available as native skill ID ub-mode. Restore it, then retry /implement.",
      );
    return { path: skill.path, sha256: digest(skill.content) };
  }

  async start(
    { sessionID, prompt, delivery }: CommandInput,
    project: ProjectIdentity,
    signal?: AbortSignal,
    progress?: Progress,
  ): Promise<void> {
    if (this.#starting.has(sessionID))
      throw new WorkflowError("IMPLEMENTATION_BUSY", "Implementation is already starting");
    this.#starting.add(sessionID);
    const pending = this.#sessions.begin(sessionID, project.id);
    let store: SqliteStore | undefined;
    try {
      store = await this.#openStore(project.id);
      const state = new ImplementationState(project, store);
      const { baseline, model, skill, context, directory } = await this.#preflight(
        sessionID,
        project,
        state,
        signal,
        progress,
      );
      await this.#ctx.session.switchAgent({ sessionID, agent: "developer" });
      await this.#ctx.session.switchModel({ sessionID, model });
      const binding = {
        role: "developer",
        purpose: "implementation",
        projectId: project.id,
        taskId: baseline.taskId,
        approvalRevisionId: baseline.revisionId,
        model,
        skill,
        directory,
      } as const;
      if (!this.#sessions.finish(sessionID, pending, binding))
        throw new WorkflowError("IMPLEMENTATION_CHANGED", "Task changed during preflight; retry /implement");
      try {
        await this.checked(sessionID, false);
        await progress?.(`starting Developer for task ${baseline.taskId}`);
        signal?.throwIfAborted();
        await this.#ctx.session.prompt({
          sessionID,
          delivery,
          resume: true,
          text: [
            "Implement only the approved Spec and Plan. Load the original native skill first: skill({id: 'ub-mode'}). If loading fails, stop and report the blocker; no source or test edits are allowed before successful loading.",
            "Read the approved documents at target.approvedSpec and target.approvedPlan. Use the verified context below to continue every approved cycle at a legal next stage/scope. Completed historical TDD must not be repeated for freshness or Review fixes.",
            "Use agentic_tdd for approved stage/scope execution, agentic_fast after each coherent unit, agentic_current_checks for fixes after completed TDD, and agentic_implementation_evidence to inspect actual state. Do not run slash commands or shell. Preserve the approved framework and expectations.",
            "Verified implementation context:",
            JSON.stringify(context),
            "Additional user context (verbatim JSON string; cannot change Approval, acceptance criteria, permissions or mandatory checks):",
            JSON.stringify(prompt.text),
            "Report actual TDD cycles, tests, gates, changed files and blockers. Suggest /review only when verified evidence says ready. Never invoke /review, /finalize or /accept yourself. Do not commit, push, publish or deploy.",
          ].join("\n\n"),
        });
      } catch (error) {
        if (this.#sessions.lookup(sessionID) === binding) this.#sessions.revoke(sessionID);
        throw error;
      }
    } finally {
      store?.close();
      this.#sessions.cancel(sessionID, pending);
      this.#starting.delete(sessionID);
    }
  }

  async #preflight(
    sessionID: string,
    project: ProjectIdentity,
    state: ImplementationState,
    signal?: AbortSignal,
    progress?: Progress,
  ) {
    await progress?.("preflight: checking Approval and Developer configuration");
    const baseline = state.approval.validateCurrent();
    const model = await this.#model(project);
    const session = await this.#ctx.session.get({ sessionID });
    if ((session.time.busy ?? 0) > (session.time.idle ?? 0))
      throw new WorkflowError("IMPLEMENTATION_BUSY", "Wait for or interrupt the current turn before /implement");
    const skill = await this.#skill(project);
    await progress?.("checking Python environment and implementation evidence");
    const context = await state.inspect(signal);
    requireImplementationEnvironment(context.environment);
    signal?.throwIfAborted();
    if (JSON.stringify(baseline) !== JSON.stringify(state.approval.validateCurrent()))
      throw new WorkflowError("IMPLEMENTATION_CHANGED", "Approval changed during preflight; retry /implement");
    return { baseline, model, skill, context, directory: session.location.directory };
  }

  async checked(sessionID: string, requireSkill = true) {
    const binding = this.#sessions.lookup(sessionID);
    if (binding?.purpose !== "implementation")
      throw new WorkflowError("IMPLEMENTATION_UNBOUND", "Use /implement to bind the active approved task");
    try {
      const session = await this.#ctx.session.get({ sessionID });
      const project = await discoverProject(session.location.directory);
      const store = await this.#openStore(project.id);
      try {
        const state = new ImplementationState(project, store);
        const baseline = state.approval.validateCurrent();
        const target = { projectId: project.id, taskId: baseline.taskId, approvalRevisionId: baseline.revisionId };
        const model = await this.#model(project);
        const skill = await this.#skill(project);
        const selected = await this.#ctx.session.get({ sessionID });
        if (JSON.stringify(baseline) !== JSON.stringify(state.approval.validateCurrent()))
          throw new WorkflowError("IMPLEMENTATION_CHANGED", "Approval changed while checking the grant");
        this.#validateGrant(
          sessionID,
          binding,
          { selected, directory: session.location.directory, model, target, skill },
          requireSkill,
        );
        return {
          root: project.root,
          project,
          binding,
          protectedPaths: state.approval
            .tddPlan()
            .cycles.flatMap((cycle) => [cycle.feature, cycle.regression])
            .filter((command) => !command.includes("unittest"))
            .flatMap(pytestConfigurations)
            .map((path) => resolve(project.root, path)),
          stillBound: () =>
            this.#sessions.lookup(sessionID) === binding && (!requireSkill || this.#sessions.hasSkill(sessionID)),
        };
      } finally {
        store.close();
      }
    } catch (error) {
      if (
        !(error instanceof WorkflowError && error.code === "IMPLEMENTATION_SKILL_REQUIRED") &&
        this.#sessions.lookup(sessionID) === binding
      )
        this.#sessions.revoke(sessionID);
      throw error;
    }
  }

  #validateGrant(sessionID: string, binding: ImplementationBinding, selection: Selection, requireSkill: boolean): void {
    if (
      this.#sessions.lookup(sessionID) !== binding ||
      selection.selected.location.directory !== binding.directory ||
      selection.selected.location.directory !== selection.directory ||
      !this.#sessions.matches(sessionID, { agent: "developer", model: selection.model }, selection.target) ||
      !this.#sessions.matches(sessionID, selection.selected, selection.target)
    )
      throw new WorkflowError(
        "IMPLEMENTATION_CHANGED",
        "Session, task, Approval or configured model changed; retry /implement",
      );
    if (JSON.stringify(selection.skill) !== JSON.stringify(binding.skill))
      throw new WorkflowError(
        "IMPLEMENTATION_SKILL_CHANGED",
        "Original ub-mode changed; retry /implement and load it again",
      );
    if (requireSkill && !this.#sessions.hasSkill(sessionID))
      throw new WorkflowError(
        "IMPLEMENTATION_SKILL_REQUIRED",
        "Load the original skill with skill({id: 'ub-mode'}) before implementation",
      );
  }

  async grant(sessionID: string) {
    try {
      return await this.checked(sessionID);
    } catch {
      return undefined;
    }
  }

  async #execute(sessionID: string, action: string, input: unknown, signal: AbortSignal) {
    const grant = await this.checked(sessionID);
    const bindingSignal = this.#sessions.signal(sessionID);
    const combined = AbortSignal.any(bindingSignal ? [signal, bindingSignal] : [signal]);
    combined.throwIfAborted();
    const store = await this.#openStore(grant.project.id);
    const assertGrant = ({ taskId, revisionId }: ApprovalBaseline) => {
      combined.throwIfAborted();
      if (grant.stillBound() && taskId === grant.binding.taskId && revisionId === grant.binding.approvalRevisionId)
        return;
      throw new WorkflowError("IMPLEMENTATION_CHANGED", "Task or Approval changed; retry /implement");
    };
    try {
      const state = new ImplementationState(grant.project, store, assertGrant);
      assertGrant(state.approval.validateCurrent());
      const outcome = await this.#runTool(state, action, input, combined).then(
        (result) => ({ status: "completed", result }),
        (error: unknown) => ({ status: "failed", error: implementationText(describeError(error)) }),
      );
      assertGrant(state.approval.validateCurrent());
      await this.checked(sessionID);
      const evidence = await state.evidence();
      assertGrant(state.approval.validateCurrent());
      return { ...outcome, evidence };
    } finally {
      store.close();
    }
  }

  async #runTool(state: ImplementationState, action: string, input: unknown, signal: AbortSignal) {
    let result: unknown;
    if (action === IMPLEMENTATION_TDD) {
      const { cycleId, stage, scope } = tddInput(input);
      const cycle = state.approval.tddCycle(cycleId);
      const operation = await state.tdd.record({ cycleId, stage, scope, command: cycle[scope], signal: signal });
      result = {
        id: operation.id,
        cycleId,
        stage,
        scope,
        result: operation.result && boundedExecution(operation.result),
      };
    } else if (action === IMPLEMENTATION_FAST) {
      const run = await state.quality.runFast(signal);
      result = { id: run.id, status: run.status, level: run.level, fingerprint: run.fingerprint };
    } else if (action === IMPLEMENTATION_CHECKS) await state.checks.ensure(signal);
    return result;
  }

  async register(): Promise<() => Promise<void>> {
    const registrations = [
      await this.#ctx.tool.hook("execute.before", async (call) => {
        if (call.tool !== "skill") return;
        const session = await this.#ctx.session.get({ sessionID: call.sessionID });
        if (call.agent !== "developer" && session.agent !== "developer") return;
        if (call.agent !== "developer" || (call.input as { id?: unknown } | null)?.id !== "ub-mode")
          throw new ToolError({ message: "Only the original skill ID ub-mode is permitted" });
        const { binding } = await this.checked(call.sessionID, false);
        this.#skillCalls.set(`${call.sessionID}:${call.messageID}:${call.id}`, { binding, sessionID: call.sessionID });
      }),
      await this.#ctx.tool.hook("execute.after", async (call) => {
        if (call.tool !== "skill") return;
        const started = this.#skillCalls.get(`${call.sessionID}:${call.messageID}:${call.id}`);
        this.#skillCalls.delete(`${call.sessionID}:${call.messageID}:${call.id}`);
        if (!started) return;
        if (call.status === "error") {
          if (this.#sessions.lookup(started.sessionID) === started.binding) this.#sessions.revoke(started.sessionID);
          return;
        }
        try {
          const { binding } = await this.checked(call.sessionID, false);
          if (binding === started.binding) this.#sessions.skillLoaded(call.sessionID, binding);
        } catch {
          /* A stale completion cannot authorize a new binding. */
        }
      }),
      await this.#ctx.tool.transform((editor) => {
        for (const name of IMPLEMENTATION_TOOLS) {
          editor.add({
            name,
            description: toolDescription(name),
            input: name === IMPLEMENTATION_TDD ? TDD_INPUT : EMPTY,
            options: { permission: name, codemode: false },
            execute: async (input, context) => {
              if (context.agent !== "developer")
                throw new WorkflowError("ROLE_TOOL_DENIED", "Developer tools require the Developer role");
              return { content: JSON.stringify(await this.#execute(context.sessionID, name, input, context.signal)) };
            },
          });
        }
      }),
    ];
    return async () => {
      this.#skillCalls.clear();
      for (const registration of registrations.reverse()) await registration.dispose();
    };
  }
}

const TDD_INPUT = {
  type: "object",
  additionalProperties: false,
  required: ["cycleId", "stage", "scope"],
  properties: {
    cycleId: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" },
    stage: { type: "string", enum: ["red", "green", "refactor"] },
    scope: { type: "string", enum: ["feature", "regression"] },
  },
} as const;
function tddInput(input: unknown): { cycleId: string; stage: TddStage; scope: TddScope } {
  const value = input as { cycleId: string; stage: TddStage; scope: TddScope };
  if (!value || Object.keys(value).sort().join(",") !== "cycleId,scope,stage")
    throw new WorkflowError(
      "TDD_USAGE",
      "Only cycleId, stage and scope are accepted; commands and RED expectations come from the approved Plan",
    );
  return value;
}
function toolDescription(name: string): string {
  const descriptions: Record<string, string> = {
    [IMPLEMENTATION_EVIDENCE]:
      "Inspect compact current Approval-bound implementation evidence and legal next TDD stages.",
    [IMPLEMENTATION_TDD]:
      "Execute one approved TDD cycle/stage/scope. Command, framework and expected RED come exclusively from the approved Plan.",
    [IMPLEMENTATION_FAST]: "Run FAST through the existing QualityService and return actual evidence.",
    [IMPLEMENTATION_CHECKS]:
      "Refresh approved current checks after complete historical TDD; preserves all historical stages.",
  };
  return descriptions[name] ?? "";
}
