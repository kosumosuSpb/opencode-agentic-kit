import { Plugin } from "@opencode/plugin";
import { type AcceptanceReceipt, AcceptanceService } from "./core/acceptance.ts";
import { type ApprovalOutcome, ApprovalService } from "./core/approval.ts";
import { describeError, WorkflowError } from "./core/errors.ts";
import { discoverProject, type ProjectIdentity } from "./core/project.ts";
import type { QualityCommand, QualityService } from "./core/quality.ts";
import { type ReviewContext, ReviewService } from "./core/review.ts";
import { TaskService } from "./core/tasks.ts";
import { parseTddCommand } from "./core/tdd-command.ts";
import { ApprovalFiles } from "./infrastructure/approval-files.ts";
import {
  environmentRevision,
  environmentStateToken,
  reserveEnvironment,
  workflowFingerprint,
} from "./infrastructure/environment-state.ts";
import { ImplementationState } from "./infrastructure/implementation-state.ts";
import { designRevision, OpenCodeDesign } from "./infrastructure/opencode-design.ts";
import { OpenCodeDesignValidation } from "./infrastructure/opencode-design-validation.ts";
import {
  omitWorkflowProgress,
  type Progress,
  showProgress,
  showResult,
  workflowBusy,
} from "./infrastructure/opencode-feedback.ts";
import { OpenCodeImplementation } from "./infrastructure/opencode-implementation.ts";
import { OpenCodeReview } from "./infrastructure/opencode-review.ts";
import { OpenCodeRoles } from "./infrastructure/opencode-roles.ts";
import { currentDesignHint, executeTaskCommand } from "./infrastructure/opencode-tasks.ts";
import { ProcessExecutor } from "./infrastructure/process-executor.ts";
import {
  PythonEnvironment,
  renderEnvironment,
  renderPreparationCommands,
} from "./infrastructure/python-environment.ts";
import { SqliteStore } from "./infrastructure/sqlite-store.ts";
import { renderCommandError, renderQuality, renderReview } from "./infrastructure/workflow-output.ts";
import { currentCheckService, pythonProfile, qualityService, tddService } from "./infrastructure/workflow-services.ts";
import { WorkflowSessions } from "./infrastructure/workflow-sessions.ts";

async function currentProject(ctx: Plugin.Context, sessionID: string): Promise<ProjectIdentity> {
  const session = await ctx.session.get({ sessionID });
  const directory = session.location.directory;
  if (typeof directory !== "string" || !directory.startsWith("/")) {
    throw new Error("PROJECT_UNRESOLVED: OpenCode session has no absolute directory");
  }
  return await discoverProject(directory);
}

function renderApproval(outcome: ApprovalOutcome): string {
  return [
    `APPROVAL ${outcome.kind.toUpperCase()}`,
    `Task: ${outcome.revision.taskId}`,
    `Approved at: ${outcome.revision.approvedAt}`,
  ].join("\n");
}

function qualityStep({ kind, tool }: Pick<QualityCommand, "kind" | "tool">): string {
  return `running ${tool}${kind === "tool" ? " availability probe" : ""}`;
}

function reviewService(
  project: ProjectIdentity,
  store: SqliteStore,
  quality: QualityService,
  expectedQualityRunId?: string,
): ReviewService {
  const tasks = new TaskService(project, store.tasks);
  const approval = new ApprovalService(tasks, store.approvals, new ApprovalFiles(project.root));
  const tdd = tddService(project, store);
  const checks = currentCheckService(project, store);
  return new ReviewService({
    project,
    repository: store.reviews,
    activeContext: () => approval.validateCurrent(),
    currentApproval: (taskId) => store.approvals.currentApproval(taskId),
    readyQuality: async (level) => {
      const receipt = await (level === "verify" ? quality.readyVerify() : quality.readyFull());
      if (expectedQualityRunId !== undefined && receipt.id !== expectedQualityRunId) {
        throw new WorkflowError("STALE_REVIEW", "A newer Quality run superseded this command");
      }
      return receipt;
    },
    latestQuality: (level) => store.quality.latest(project.id, level),
    latestPreviousQuality: (level, taskId) => store.quality.latest(project.id, level, taskId),
    validatePreviousQuality: (run) => quality.validatePrevious(run),
    tddEvidence: () => tdd.evidence(),
    currentChecks: (fingerprint) => checks.ready(fingerprint),
    refreshChecks: (signal) => checks.ensure(signal),
    stateToken: () => environmentStateToken(store.database),
    fingerprint: () => workflowFingerprint(project.root, store.database),
  });
}

function renderAcceptance(receipt: AcceptanceReceipt, alreadyAccepted = false): string {
  return [
    alreadyAccepted ? "TASK ALREADY ACCEPTED" : "TASK ACCEPTED",
    `Task: ${receipt.taskId} — COMPLETED`,
    `Accepted at: ${receipt.acceptedAt}`,
    "Next: /task status or /task new <id>",
  ].join("\n");
}

async function idleWorkflowHint(
  project: ProjectIdentity,
  store: SqliteStore,
  agent: string | undefined,
  boundTask: string,
): Promise<string> {
  if (store.tasks.active()?.id !== boundTask)
    return "WORKFLOW TASK CHANGED: use /task use <id> for the currently selected task";
  return agent === "developer"
    ? (await new ImplementationState(project, store).evidence()).next
    : await currentDesignHint(project, store);
}

// OpenCode can independently load the module for multiple location scopes in one process.
const bindingKey = Symbol.for("agentic-kit.workflow.v0.9.sessions");
const host = globalThis as typeof globalThis & { [bindingKey]?: WorkflowSessions };
host[bindingKey] ??= new WorkflowSessions();
const workflowSessions = host[bindingKey];
const operationsKey = Symbol.for("agentic-kit.workflow.v0.9.operations");
const operationHost = globalThis as typeof globalThis & { [operationsKey]?: Map<string, string> };
operationHost[operationsKey] ??= new Map();
const activeOperations = operationHost[operationsKey];

export default Plugin.define({
  id: "agentic-kit.workflow.v0.9",
  async setup(ctx) {
    const sessions = workflowSessions;
    const disposeSessions = await sessions.watch(ctx);
    const design = new OpenCodeDesign(ctx, sessions);
    const implementation = new OpenCodeImplementation(ctx, sessions, (id) => SqliteStore.open(id));
    const disposeImplementation = await implementation.register();
    const roles = new OpenCodeRoles(
      ctx,
      (sessionID) => design.drafts(sessionID, (id) => SqliteStore.open(id)),
      (sessionID) => implementation.grant(sessionID),
    );
    const disposeRoles = await roles.register();
    const review = new OpenCodeReview(ctx);
    const disposeReview = await review.register();
    const validation = new OpenCodeDesignValidation(ctx, design, (sessionID, message) =>
      showProgress(ctx, sessionID, message),
    );
    const disposeValidation = await validation.register();

    async function assertCommandAllowed(sessionID: string): Promise<void> {
      await review.assertCommandAllowed(sessionID);
      if (await validation.isValidator(sessionID)) {
        throw new WorkflowError(
          "DESIGN_VALIDATION_RUNTIME",
          "Workflow commands are unavailable in Design Validator sessions",
        );
      }
    }
    async function withOperation<T>(
      sessionID: string,
      label: string,
      run: (project: ProjectIdentity, store: SqliteStore, signal: AbortSignal, progress: Progress) => Promise<T>,
      accepted = "command accepted",
    ): Promise<T> {
      const progress: Progress = (message) => showProgress(ctx, sessionID, `${label}: ${message}`);
      const key = `session:${sessionID}:${label}`;
      const active = activeOperations.get(key);
      if (active) throw workflowBusy(active);
      activeOperations.set(key, label);
      const cancellation = review.watchCancellation(sessionID);
      let store: SqliteStore | undefined;
      try {
        await progress(accepted);
        const project = await currentProject(ctx, sessionID);
        cancellation.signal.throwIfAborted();
        store = await SqliteStore.open(project.id);
        cancellation.signal.throwIfAborted();
        return await run(project, store, cancellation.signal, progress);
      } finally {
        try {
          store?.close();
        } finally {
          cancellation.close();
          activeOperations.delete(key);
        }
      }
    }

    async function executeReview(
      project: ProjectIdentity,
      store: SqliteStore,
      signal: AbortSignal,
      level: "verify" | "full",
      progress: Progress,
      expectedTaskId: string | undefined,
    ) {
      const approval = new ApprovalService(
        new TaskService(project, store.tasks),
        store.approvals,
        new ApprovalFiles(project.root),
      );
      await progress("checking Approval and approved test evidence");
      const baseline = approval.validateCurrent();
      if (baseline.taskId !== expectedTaskId)
        throw new WorkflowError("STALE_REVIEW", "The task changed while starting Review");
      const readBoundApproval = () => {
        const current = approval.validateCurrent();
        if (JSON.stringify(baseline) !== JSON.stringify(current))
          throw new WorkflowError("STALE_REVIEW", "Task or Approval changed during Review");
        return current;
      };
      store.reviews.assertAvailable(baseline.taskId, level);
      tddService(project, store).evidence();
      let evidence: ReviewContext | undefined;
      await progress("checking current tests and refreshing missing evidence");
      await currentCheckService(project, store).ensure(signal);
      const runtime = await review.runtime(project, (source) => {
        evidence = source;
        return progress(level === "full" ? "starting independent final Reviewer" : "starting independent Reviewer");
      });
      const quality = qualityService(project, store, readBoundApproval, (run) => progress(renderQuality(run)));
      const gate = level.toUpperCase();
      await progress(`preparing Quality Gate ${gate}`);
      signal.throwIfAborted();
      const onStep = (step: Pick<QualityCommand, "kind" | "tool">) => progress(`${gate} ${qualityStep(step)}`);
      const receipt =
        level === "verify" ? await quality.runVerify(signal, onStep) : await quality.runFull(signal, onStep);
      await progress(`Quality Gate ${gate} passed. Validating Review evidence`);
      readBoundApproval();
      const result = await review.sessions.run(
        reviewService(project, store, quality, receipt.id),
        level,
        runtime,
        20 * 60_000,
        signal,
      );
      return { receipt, result, evidence };
    }

    async function runReview(
      project: ProjectIdentity,
      store: SqliteStore,
      signal: AbortSignal,
      level: "verify" | "full",
      progress: Progress,
    ) {
      const taskId = store.tasks.active()?.id;
      const key = `review:${project.id}:${taskId}`;
      const active = activeOperations.get(key);
      if (active) throw workflowBusy(active);
      activeOperations.set(key, level === "verify" ? "Review" : "Finalization");
      try {
        return await executeReview(project, store, signal, level, progress, taskId);
      } finally {
        activeOperations.delete(key);
      }
    }

    const permissionRegistration = await ctx.permission.hook("evaluate", (evaluation) => {
      if (!["agentic.environment.prepare", "agentic.approve", "agentic.accept"].includes(evaluation.action)) return;
      if (evaluation.effect !== "deny") evaluation.effect = evaluation.source === undefined ? "ask" : "deny";
      const task = evaluation.metadata?.taskId;
      switch (evaluation.action) {
        case "agentic.environment.prepare": {
          const commands = evaluation.metadata?.commands;
          const validPlan =
            Array.isArray(commands) &&
            commands.every((argv) => Array.isArray(argv) && argv.every((argument) => typeof argument === "string"));
          if (!validPlan) {
            evaluation.effect = "deny";
            break;
          }
          evaluation.message = [
            "Prepare the Python environment?",
            renderPreparationCommands(commands),
            evaluation.metadata?.recover
              ? "Confirm the previous installer and its subprocesses are no longer running."
              : "",
          ]
            .filter(Boolean)
            .join("\n");
          break;
        }
        case "agentic.approve":
          if (typeof task !== "string") {
            evaluation.effect = "deny";
            break;
          }
          evaluation.message = evaluation.metadata?.replace
            ? `Replace the approved Spec and Plan for ${task} with the prepared drafts?`
            : `Approve the prepared Spec and Plan for ${task}?`;
          break;
        case "agentic.accept":
          evaluation.message = `Accept and complete ${task} after its current FULL Review?`;
          break;
      }
    });
    const outputHooks = await Promise.all([
      ctx.session.hook("context", omitWorkflowProgress),
      ctx.session.hook("compaction", omitWorkflowProgress),
      ctx.session.hook("generate", omitWorkflowProgress),
    ]);
    const designIdle = await ctx.session.hook("experimental.idle", async ({ sessionID, background }) => {
      if (background.length !== 0) return;
      const boundTask = design.taskForSession(sessionID);
      if (boundTask === undefined) return;
      try {
        const session = await ctx.session.get({ sessionID });
        if (!["architect", "developer"].includes(session.agent ?? "") || (await review.isReviewer(sessionID))) return;
        const project = await currentProject(ctx, sessionID);
        const store = await SqliteStore.open(project.id);
        try {
          const hint = await idleWorkflowHint(project, store, session.agent, boundTask);
          if (hint && design.shouldShowHint(sessionID, hint)) await showResult(ctx, sessionID, hint);
        } finally {
          store.close();
        }
      } catch {
        // A hint is advisory; failure to inspect it must not fail the Architect's model turn.
        // /task status can still report the current persisted state.
      }
    });
    const registration = await ctx.command.transform((editor) => {
      const add = ({ name, description, execute }: Parameters<typeof editor.add>[0]) => {
        editor.add({
          name,
          ...(description === undefined ? {} : { description }),
          execute: async (invocation) => {
            const { sessionID } = invocation;
            await assertCommandAllowed(sessionID);
            try {
              await execute(invocation);
            } catch (error) {
              await showProgress(ctx, sessionID, renderCommandError(`/${name}`, error));
              throw new Error(describeError(error), { cause: error });
            }
          },
        });
      };
      add({
        name: "design",
        description: "Start or continue task design with the configured Architect: /design [requirements]",
        execute: async (invocation) => {
          await withOperation(
            invocation.sessionID,
            "DESIGN",
            async (project, store, signal, progress) => {
              await design.start(
                invocation,
                project,
                async () => {
                  signal.throwIfAborted();
                  return store.transaction(() => {
                    const tasks = new TaskService(project, store.tasks);
                    const target = tasks.ensureDesignTask();
                    sessions.taskSelected(project.id, target.taskId, invocation.sessionID);
                    return { target, approvalRevisionId: designRevision(project, store, tasks) };
                  });
                },
                progress,
                signal,
              );
            },
            "command accepted. Preparing context",
          );
        },
      });
      add({
        name: "implement",
        description: "Start or continue the approved task with Developer: /implement [additional context]",
        execute: async (invocation) => {
          await withOperation(invocation.sessionID, "IMPLEMENT", async (project, _store, signal, progress) => {
            await implementation.start(invocation, project, signal, progress);
          });
        },
      });
      add({
        name: "env",
        description: "Inspect or explicitly prepare the Python environment: /env inspect | /env prepare",
        execute: async ({ sessionID, prompt }) => {
          const operation = String(prompt?.text ?? "").trim() || "inspect";
          if (operation !== "inspect" && operation !== "prepare" && operation !== "prepare --recover")
            throw new Error("ENV_USAGE: /env inspect | /env prepare [--recover]");
          if (operation === "inspect") {
            const project = await currentProject(ctx, sessionID);
            const service = new PythonEnvironment(project.root, pythonProfile(project), new ProcessExecutor());
            const cancellation = review.watchCancellation(sessionID);
            try {
              await showResult(ctx, sessionID, renderEnvironment(await service.inspect(cancellation.signal)));
            } finally {
              cancellation.close();
            }
            return;
          }
          await withOperation(sessionID, "ENV PREPARE", async (project, store, signal, progress) => {
            const service = new PythonEnvironment(project.root, pythonProfile(project), new ProcessExecutor());
            const recover = operation === "prepare --recover";
            const state = environmentStateToken(store.database);
            if (!recover) environmentRevision(store.database);
            await progress("checking the environment and preparation plan");
            const plan = await service.plan(signal);
            const displayPlan = renderPreparationCommands(plan.commands);
            await showResult(ctx, sessionID, `${renderEnvironment(plan.inspection)}\n\n${displayPlan}`);
            await review.confirmPermission(
              {
                sessionID,
                action: "agentic.environment.prepare",
                resources: [project.root],
                save: [],
                metadata: {
                  projectId: project.id,
                  worktree: plan.worktree,
                  commands: plan.commands,
                  recover,
                },
              },
              signal,
            );
            if ((await currentProject(ctx, sessionID)).root !== project.root)
              throw new WorkflowError("ENVIRONMENT_CHANGED", "Session project changed after confirmation");
            const result = await service.prepare(
              plan,
              () => reserveEnvironment(store.database, state, recover),
              signal,
              (message) => showProgress(ctx, sessionID, message),
            );
            await showResult(ctx, sessionID, renderEnvironment(result, true));
          });
        },
      });
      add({
        name: "task",
        description: "Task management: status, list [--all], new <id>, use <id>",
        execute: async ({ sessionID, prompt }) => {
          const project = await currentProject(ctx, sessionID);
          const words = (String(prompt?.text ?? "").trim() || "status").split(/\s+/).filter(Boolean);
          const store = await SqliteStore.open(project.id);
          try {
            await showResult(
              ctx,
              sessionID,
              await executeTaskCommand(project, store, sessions, design, sessionID, words),
            );
          } finally {
            store.close();
          }
        },
      });
      add({
        name: "approve",
        description: "Human approval for the active task: /approve [--replace]",
        execute: async ({ sessionID, prompt }) => {
          const argument = String(prompt?.text ?? "").trim();
          if (argument !== "" && argument !== "--replace") {
            throw new Error("APPROVE_USAGE: /approve | /approve --replace");
          }
          await withOperation(sessionID, "APPROVAL", async (project, store, signal, progress) => {
            const tasks = new TaskService(project, store);
            const approval = new ApprovalService(tasks, store, new ApprovalFiles(project.root));
            await progress("reading the approval drafts");
            signal.throwIfAborted();
            const prepared = await approval.prepare({ replace: argument === "--replace" });
            await progress(`awaiting confirmation for task ${prepared.taskId}`);
            await review.confirmPermission(
              {
                sessionID,
                action: "agentic.approve",
                resources: [prepared.taskId],
                save: [],
                metadata: {
                  taskId: prepared.taskId,
                  replace: prepared.replace,
                  specSha256: prepared.specSha256,
                  planSha256: prepared.planSha256,
                  previousRevisionId: prepared.previousRevisionId,
                },
              },
              signal,
            );
            if ((await currentProject(ctx, sessionID)).root !== project.root)
              throw new WorkflowError("APPROVAL_PROJECT_CHANGED", "Session project changed after confirmation");
            signal.throwIfAborted();
            const outcome = await approval.approvePrepared(prepared);
            const { taskId, previousRevisionId } = outcome.revision;
            if (outcome.kind === "replaced" && previousRevisionId !== null) {
              sessions.approvalReplaced(project.id, taskId, previousRevisionId);
            }
            await showResult(
              ctx,
              sessionID,
              `${renderApproval(outcome)}\nAPPROVED: use /implement; if environment preparation is required, confirm /env prepare first.`,
            );
          });
        },
      });
      add({
        name: "tdd",
        description: "Record native TDD evidence: RED, GREEN, or REFACTOR",
        execute: async ({ sessionID, prompt }) => {
          const request = parseTddCommand(String(prompt?.text ?? ""));
          const stage = `${request.stage.toUpperCase()} ${request.scope.toUpperCase()}`;
          return await withOperation(sessionID, "TDD", async (project, store, signal, progress) => {
            const evidence = await tddService(project, store).record({ ...request, signal }, () =>
              progress(`running cycle ${request.cycleId} ${stage}`),
            );
            await showResult(
              ctx,
              sessionID,
              [
                `TDD EVIDENCE RECORDED: ${evidence.cycleId} ${evidence.stage.toUpperCase()} ${evidence.scope.toUpperCase()}`,
                `Task: ${evidence.taskId}`,
                evidence.stage === "red" ? "The expected test failure was observed." : "The required test run passed.",
                `Test exit code: ${evidence.result?.exitCode}`,
                "Next: /task status for the current TDD or Review step.",
              ].join("\n"),
            );
          });
        },
      });
      add({
        name: "gate",
        description: "Run a native Quality Gate: /gate fast | /gate verify | /gate full",
        execute: async ({ sessionID, prompt }) => {
          const level = String(prompt?.text ?? "").trim();
          if (level !== "fast" && level !== "verify" && level !== "full")
            throw new Error("GATE_USAGE: /gate fast | /gate verify | /gate full");
          return await withOperation(sessionID, level.toUpperCase(), async (project, store, signal, progress) => {
            const service = qualityService(project, store, undefined, (run) => progress(renderQuality(run)));
            const onStep = (step: Pick<QualityCommand, "kind" | "tool">) => progress(qualityStep(step));
            const result =
              level === "fast"
                ? await service.runFast(signal, onStep)
                : level === "verify"
                  ? await service.runVerify(signal, onStep)
                  : await service.runFull(signal, onStep);
            await showResult(ctx, sessionID, renderQuality(result));
          });
        },
      });
      add({
        name: "review",
        description: "Run fresh VERIFY and independent read-only Review",
        execute: async ({ sessionID, prompt }) => {
          if (String(prompt?.text ?? "").trim() !== "") throw new Error("REVIEW_USAGE: /review");
          return await withOperation(sessionID, "REVIEW", async (project, store, signal, progress) => {
            const { receipt, result, evidence } = await runReview(project, store, signal, "verify", progress);
            await showResult(ctx, sessionID, `${renderQuality(receipt)}\n\n${renderReview(result, evidence)}`);
          });
        },
      });
      add({
        name: "finalize",
        description: "Run fresh FULL and independent final Review; does not complete the task",
        execute: async ({ sessionID, prompt }) => {
          if (String(prompt?.text ?? "").trim() !== "") throw new Error("FINALIZE_USAGE: /finalize");
          return await withOperation(sessionID, "FINALIZE", async (project, store, signal, progress) => {
            const { receipt, result, evidence } = await runReview(project, store, signal, "full", progress);
            await showResult(ctx, sessionID, `${renderQuality(receipt)}\n\n${renderReview(result, evidence)}`);
          });
        },
      });
      add({
        name: "accept",
        description: "Human acceptance: /accept [review-id]",
        execute: async ({ sessionID, prompt }) => {
          const argument = String(prompt?.text ?? "").trim();
          if (/\s/u.test(argument)) throw new Error("ACCEPT_USAGE: /accept [review-id]");
          return await withOperation(sessionID, "ACCEPT", async (project, store, signal, progress) => {
            const tasks = new TaskService(project, store.tasks);
            const service = reviewService(project, store, qualityService(project, store));
            let revision: string | undefined;
            const acceptance = new AcceptanceService({
              activeTask: () => tasks.getActive(),
              readyReview: () => service.ready("full"),
              assertReadyReview: (record) => {
                if (revision !== environmentRevision(store.database))
                  throw new WorkflowError("ENVIRONMENT_CHANGED", "Environment changed during acceptance");
                service.assertReadyRecord(record);
              },
              repository: store.acceptance,
            });
            await progress("checking the current final Review");
            const prepared = await acceptance.prepare(argument || undefined);
            if (prepared.kind === "accepted") {
              await showResult(ctx, sessionID, renderAcceptance(prepared.receipt, true));
              return;
            }
            await progress(`awaiting confirmation to complete task ${prepared.taskId}`);
            await review.confirmPermission(
              {
                sessionID,
                action: "agentic.accept",
                resources: [`${prepared.taskId}/${prepared.review.id}`],
                save: [],
                metadata: {
                  taskId: prepared.taskId,
                  reviewId: prepared.review.id,
                  qualityRunId: prepared.review.qualityRunId,
                  approvalRevisionId: prepared.review.approvalRevisionId,
                  fingerprint: prepared.review.fingerprint,
                },
              },
              signal,
            );
            revision = environmentRevision(store.database);
            await showResult(
              ctx,
              sessionID,
              renderAcceptance(await acceptance.acceptPrepared(prepared, sessionID, signal)),
            );
          });
        },
      });
      add({
        name: "ready",
        description: "Check current native Quality evidence: /ready fast | /ready verify | /ready full",
        execute: async ({ sessionID, prompt }) => {
          const level = String(prompt?.text ?? "").trim();
          if (level !== "fast" && level !== "verify" && level !== "full") {
            throw new Error("READY_USAGE: /ready fast | /ready verify | /ready full");
          }
          const project = await currentProject(ctx, sessionID);
          const store = await SqliteStore.open(project.id);
          try {
            const service = qualityService(project, store);
            const result =
              level === "fast"
                ? await service.readyFast()
                : level === "verify"
                  ? await service.readyVerify()
                  : await service.readyFull();
            await showResult(ctx, sessionID, renderQuality(result, true));
          } finally {
            store.close();
          }
        },
      });
    });
    return async () => {
      await registration.dispose();
      await Promise.all(outputHooks.map((hook) => hook.dispose()));
      await designIdle.dispose();
      await permissionRegistration.dispose();
      await disposeValidation();
      await disposeReview();
      await disposeRoles();
      await disposeImplementation();
      await disposeSessions();
    };
  },
});
