import { Plugin } from "@opencode/plugin";
import { type AcceptanceReceipt, AcceptanceService } from "./core/acceptance.ts";
import { type ApprovalOutcome, ApprovalService } from "./core/approval.ts";
import { CurrentCheckService } from "./core/current-checks.ts";
import { describeError, WorkflowError } from "./core/errors.ts";
import { discoverProject, type ProjectIdentity } from "./core/project.ts";
import { type QualityRun, QualityService } from "./core/quality.ts";
import { ReviewService } from "./core/review.ts";
import { TaskService } from "./core/tasks.ts";
import { TDDService } from "./core/tdd.ts";
import { parseTddCommand } from "./core/tdd-command.ts";
import { ApprovalFiles } from "./infrastructure/approval-files.ts";
import {
  environmentRevision,
  environmentStateToken,
  reserveEnvironment,
  workflowFingerprint,
} from "./infrastructure/environment-state.ts";
import { designRevision, OpenCodeDesign } from "./infrastructure/opencode-design.ts";
import { OpenCodeDesignValidation } from "./infrastructure/opencode-design-validation.ts";
import { OpenCodeReview, renderReview } from "./infrastructure/opencode-review.ts";
import { OpenCodeRoles } from "./infrastructure/opencode-roles.ts";
import { currentDesignHint, executeTaskCommand } from "./infrastructure/opencode-tasks.ts";
import { ProcessExecutor } from "./infrastructure/process-executor.ts";
import { PythonEnvironment, renderEnvironment } from "./infrastructure/python-environment.ts";
import { PythonQualityProfile } from "./infrastructure/python-quality-profile.ts";
import { PythonTestCommandProfile } from "./infrastructure/python-test-command.ts";
import { pythonWorkflowExecutor } from "./infrastructure/python-toolchain.ts";
import { SqliteStore } from "./infrastructure/sqlite-store.ts";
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
    `task: ${outcome.revision.taskId}`,
    `revision: ${outcome.revision.id}`,
    `spec_sha256: ${outcome.revision.specSha256}`,
    `plan_sha256: ${outcome.revision.planSha256}`,
  ].join("\n");
}

function renderQuality(run: QualityRun, ready = false): string {
  const level = run.level.toUpperCase();
  const wheel =
    run.wheel.status === "not_run"
      ? "not_run"
      : run.wheel.status === "verified"
        ? `verified (${run.wheel.artifact}, sha256=${run.wheel.sha256})`
        : `${run.wheel.status} (${run.wheel.reason})`;
  const coverage =
    run.coverage === null
      ? "not_run"
      : `${run.coverage.sourceRecords} sources, ${run.coverage.lineRecords} lines, sha256=${run.coverage.sha256}`;
  const mutation =
    run.mutation === null
      ? "not_run"
      : run.mutation.status === "failed"
        ? `failed (${run.mutation.reason}, killed=${run.mutation.killed ?? "unknown"}, survived=${run.mutation.survived ?? "unknown"})`
        : `${(run.mutation.score * 100).toFixed(1)}% (killed=${run.mutation.killed}, survived=${run.mutation.survived}, uncovered=${run.mutation.uncovered})`;
  return [
    ready ? `${level} READY: CURRENT` : `QUALITY GATE ${level}: PASS`,
    `run: ${run.id}`,
    `task: ${run.taskId}`,
    `approval_revision: ${run.approvalRevisionId}`,
    `fingerprint: ${run.fingerprint}`,
    `commands: ${run.commands.length}`,
    `coverage: ${coverage}`,
    `wheel: ${wheel}`,
    `mutation: ${mutation}`,
  ].join("\n");
}

function pythonProfile(project: ProjectIdentity): PythonQualityProfile {
  const {
    AGENTIC_UV_EXECUTABLE: uv,
    AGENTIC_PYTHON_EXECUTABLE: python,
    AGENTIC_CRAPPER_EXECUTABLE: crapper,
    AGENTIC_DRYER_EXECUTABLE: dryer,
    AGENTIC_MUTATOR_EXECUTABLE: mutator,
  } = process.env;
  return new PythonQualityProfile(project.root, {
    ...(uv === undefined ? {} : { trustedUvExecutable: uv }),
    ...(python === undefined ? {} : { trustedPythonExecutable: python }),
    ...(crapper ? { trustedCrapperExecutable: crapper } : {}),
    ...(dryer ? { trustedDryerExecutable: dryer } : {}),
    ...(mutator ? { trustedMutatorExecutable: mutator } : {}),
  });
}

function qualityService(project: ProjectIdentity, store: SqliteStore): QualityService {
  const tasks = new TaskService(project, store.tasks);
  const approval = new ApprovalService(tasks, store.approvals, new ApprovalFiles(project.root));
  return new QualityService({
    project,
    repository: store.quality,
    profile: pythonProfile(project),
    executor: pythonWorkflowExecutor(project.root, new ProcessExecutor()),
    activeContext: () => {
      const task = tasks.getActiveContext();
      const baseline = approval.validateCurrent();
      return {
        taskId: task.taskId,
        approvalRevisionId: baseline.revisionId,
        specSha256: baseline.specSha256,
        planSha256: baseline.planSha256,
      };
    },
    fingerprint: async () => await workflowFingerprint(project.root, store.database),
  });
}

function tddService(project: ProjectIdentity, store: SqliteStore): TDDService {
  const tasks = new TaskService(project, store);
  const approval = new ApprovalService(tasks, store, new ApprovalFiles(project.root));
  const uv = process.env.AGENTIC_UV_EXECUTABLE;
  const profile = new PythonTestCommandProfile(project.root, uv === undefined ? {} : { trustedUvExecutable: uv });
  return new TDDService({
    project,
    repository: store.tdd,
    executor: pythonWorkflowExecutor(project.root, new ProcessExecutor()),
    resolveCommand: (command) => profile.resolve(command),
    approvedPlan: () => approval.tddPlan(),
    approvedCycle: (id) => approval.tddCycle(id),
    activeContext: () => {
      const taskId = tasks.getActiveContext().taskId;
      if (!store.currentApproval(taskId)) return { taskId, approvalRevisionId: null };
      const baseline = approval.validateCurrent();
      return { taskId, approvalRevisionId: baseline.revisionId };
    },
    fingerprint: () => workflowFingerprint(project.root, store.database),
  });
}

function currentCheckService(project: ProjectIdentity, store: SqliteStore): CurrentCheckService {
  const approval = new ApprovalService(
    new TaskService(project, store.tasks),
    store.approvals,
    new ApprovalFiles(project.root),
  );
  const tdd = tddService(project, store);
  const uv = process.env.AGENTIC_UV_EXECUTABLE;
  const profile = new PythonTestCommandProfile(project.root, uv === undefined ? {} : { trustedUvExecutable: uv });
  return new CurrentCheckService({
    project,
    repository: store.currentChecks,
    executor: pythonWorkflowExecutor(project.root, new ProcessExecutor()),
    resolveCommand: (command) => profile.resolve(command),
    contract: () => {
      const baseline = approval.validateCurrent();
      return {
        ...approval.tddPlan(),
        projectId: project.id,
        taskId: baseline.taskId,
        approvalRevisionId: baseline.revisionId,
      };
    },
    tddEvidence: () => tdd.evidence(),
    fingerprint: () => workflowFingerprint(project.root, store.database),
  });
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
    `task: ${receipt.taskId}`,
    `review: ${receipt.reviewId}`,
    `full_run: ${receipt.qualityRunId}`,
    `accepted_at: ${receipt.acceptedAt}`,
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

// OpenCode can independently load the module for multiple location scopes in one process.
const bindingKey = Symbol.for("agentic-kit.workflow.v0.9.sessions");
const host = globalThis as typeof globalThis & { [bindingKey]?: WorkflowSessions };
host[bindingKey] ??= new WorkflowSessions();
const workflowSessions = host[bindingKey];

export default Plugin.define({
  id: "agentic-kit.workflow.v0.9",
  async setup(ctx) {
    const sessions = workflowSessions;
    const disposeSessions = await sessions.watch(ctx);
    const design = new OpenCodeDesign(ctx, sessions);
    const roles = new OpenCodeRoles(ctx, (sessionID) => design.drafts(sessionID, (id) => SqliteStore.open(id)));
    const disposeRoles = await roles.register();
    const review = new OpenCodeReview(ctx);
    const disposeReview = await review.register();
    const validation = new OpenCodeDesignValidation(ctx, design);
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
      run: (project: ProjectIdentity, store: SqliteStore, signal: AbortSignal) => Promise<T>,
    ): Promise<T> {
      const cancellation = review.watchCancellation(sessionID);
      let store: SqliteStore | undefined;
      try {
        await assertCommandAllowed(sessionID);
        const project = await currentProject(ctx, sessionID);
        cancellation.signal.throwIfAborted();
        store = await SqliteStore.open(project.id);
        cancellation.signal.throwIfAborted();
        return await run(project, store, cancellation.signal);
      } catch (error) {
        throw new Error(describeError(error), { cause: error });
      } finally {
        try {
          store?.close();
        } finally {
          cancellation.close();
        }
      }
    }

    async function runReview(
      project: ProjectIdentity,
      store: SqliteStore,
      signal: AbortSignal,
      level: "verify" | "full",
    ) {
      const approval = new ApprovalService(
        new TaskService(project, store.tasks),
        store.approvals,
        new ApprovalFiles(project.root),
      );
      const baseline = approval.validateCurrent();
      tddService(project, store).evidence();
      await currentCheckService(project, store).ensure(signal);
      const runtime = await review.runtime(project);
      signal.throwIfAborted();
      if (JSON.stringify(baseline) !== JSON.stringify(approval.validateCurrent()))
        throw new WorkflowError("STALE_REVIEW", "Task or Approval changed during command preparation");
      const quality = qualityService(project, store);
      const receipt = level === "verify" ? await quality.runVerify(signal) : await quality.runFull(signal);
      const result = await review.sessions.run(
        reviewService(project, store, quality, receipt.id),
        level,
        runtime,
        20 * 60_000,
        signal,
      );
      return { receipt, result };
    }

    const permissionRegistration = await ctx.permission.hook("evaluate", (evaluation) => {
      if (evaluation.action === "agentic.environment.prepare") {
        if (evaluation.effect !== "deny") evaluation.effect = "ask";
        evaluation.message = `Prepare Python environment? These commands may install or remove dependencies:\n${JSON.stringify(evaluation.metadata?.commands)}${evaluation.metadata?.recover ? "\nRecovery: confirm the previous installer and its subprocesses are no longer running." : ""}`;
        return;
      }
      if (evaluation.action === "agentic.accept") {
        if (evaluation.effect !== "deny") evaluation.effect = "ask";
        evaluation.message = `Accept and complete task ${String(evaluation.metadata?.taskId)} after FULL Review ${String(evaluation.metadata?.reviewId)}?`;
      }
    });
    const designIdle = await ctx.session.hook("experimental.idle", async ({ sessionID, background }) => {
      if (background.length !== 0) return;
      const boundTask = design.taskForSession(sessionID);
      if (boundTask === undefined) return;
      try {
        const session = await ctx.session.get({ sessionID });
        if (session.agent !== "architect" || (await review.isReviewer(sessionID))) return;
        const project = await currentProject(ctx, sessionID);
        const store = await SqliteStore.open(project.id);
        try {
          const hint =
            store.tasks.active()?.id === boundTask
              ? await currentDesignHint(project, store)
              : "DESIGN TASK CHANGED: use /task use <id> for the currently selected task";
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
      editor.add({
        name: "design",
        description: "Start or continue task design with the configured Architect: /design [requirements]",
        execute: async (invocation) => {
          await assertCommandAllowed(invocation.sessionID);
          const project = await currentProject(ctx, invocation.sessionID);
          try {
            await design.start(invocation, project, async () => {
              const store = await SqliteStore.open(project.id);
              try {
                return store.transaction(() => {
                  const tasks = new TaskService(project, store.tasks);
                  const target = tasks.ensureDesignTask();
                  sessions.taskSelected(project.id, target.taskId, invocation.sessionID);
                  return { target, approvalRevisionId: designRevision(project, store, tasks) };
                });
              } finally {
                store.close();
              }
            });
          } catch (error) {
            throw new Error(describeError(error), { cause: error });
          }
        },
      });
      editor.add({
        name: "env",
        description: "Inspect or explicitly prepare the Python environment: /env inspect | /env prepare",
        execute: async ({ sessionID, prompt }) => {
          await assertCommandAllowed(sessionID);
          const operation = String(prompt?.text ?? "").trim() || "inspect";
          if (operation !== "inspect" && operation !== "prepare" && operation !== "prepare --recover")
            throw new Error("ENV_USAGE: /env inspect | /env prepare [--recover]");
          const project = await currentProject(ctx, sessionID);
          const service = new PythonEnvironment(project.root, pythonProfile(project), new ProcessExecutor());
          const cancellation = review.watchCancellation(sessionID);
          try {
            if (operation === "inspect") {
              await showResult(ctx, sessionID, renderEnvironment(await service.inspect(cancellation.signal)));
              return;
            }
            const store = await SqliteStore.open(project.id);
            try {
              const recover = operation === "prepare --recover";
              const state = environmentStateToken(store.database);
              if (!recover) environmentRevision(store.database);
              const plan = await service.plan(cancellation.signal);
              await showResult(
                ctx,
                sessionID,
                `${renderEnvironment(plan.inspection)}\nPROPOSED COMMANDS (argv):\n${JSON.stringify(plan.commands)}`,
              );
              await review.confirmPermission(
                {
                  sessionID,
                  action: "agentic.environment.prepare",
                  resources: [project.root],
                  save: [],
                  metadata: { projectId: project.id, worktree: plan.worktree, commands: plan.commands, recover },
                },
                cancellation.signal,
              );
              if ((await currentProject(ctx, sessionID)).root !== project.root)
                throw new WorkflowError("ENVIRONMENT_CHANGED", "Session project changed after confirmation");
              try {
                const result = await service.prepare(
                  plan,
                  () => reserveEnvironment(store.database, state, recover),
                  cancellation.signal,
                  (message) => showResult(ctx, sessionID, message),
                );
                await showResult(ctx, sessionID, renderEnvironment(result, true));
              } catch (error) {
                if (!cancellation.signal.aborted)
                  await showResult(ctx, sessionID, `ENVIRONMENT PREPARATION FAILED\n${describeError(error)}`);
                throw error;
              }
            } finally {
              store.close();
            }
          } catch (error) {
            throw new Error(describeError(error), { cause: error });
          } finally {
            cancellation.close();
          }
        },
      });
      editor.add({
        name: "task",
        description: "Task management: status, list [--all], new <id>, use <id>",
        execute: async ({ sessionID, prompt }) => {
          await assertCommandAllowed(sessionID);
          const project = await currentProject(ctx, sessionID);
          const words = String(prompt?.text ?? "status")
            .trim()
            .split(/\s+/)
            .filter(Boolean);
          const store = await SqliteStore.open(project.id);
          try {
            await showResult(
              ctx,
              sessionID,
              await executeTaskCommand(project, store, sessions, design, sessionID, words),
            );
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
          await assertCommandAllowed(sessionID);
          const argument = String(prompt?.text ?? "").trim();
          if (argument !== "" && argument !== "--replace") {
            throw new Error("APPROVE_USAGE: /approve | /approve --replace");
          }
          const project = await currentProject(ctx, sessionID);
          const store = await SqliteStore.open(project.id);
          try {
            const tasks = new TaskService(project, store);
            const approval = new ApprovalService(tasks, store, new ApprovalFiles(project.root));
            // The explicit native command is the human approval, not an agent tool call.
            // ApprovalService still validates the task, draft hashes and publication transaction.
            try {
              await showResult(
                ctx,
                sessionID,
                renderApproval(await approval.approve({ replace: argument === "--replace" })),
              );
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
          return await withOperation(sessionID, async (project, store, signal) => {
            const evidence = await tddService(project, store).record({
              ...parseTddCommand(String(prompt?.text ?? "")),
              signal,
            });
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
          });
        },
      });
      editor.add({
        name: "gate",
        description: "Run a native Quality Gate: /gate fast | /gate verify | /gate full",
        execute: async ({ sessionID, prompt }) => {
          const level = String(prompt?.text ?? "").trim();
          if (level !== "fast" && level !== "verify" && level !== "full")
            throw new Error("GATE_USAGE: /gate fast | /gate verify | /gate full");
          return await withOperation(sessionID, async (project, store, signal) => {
            const service = qualityService(project, store);
            const result =
              level === "fast"
                ? await service.runFast(signal)
                : level === "verify"
                  ? await service.runVerify(signal)
                  : await service.runFull(signal);
            await showResult(ctx, sessionID, renderQuality(result));
          });
        },
      });
      editor.add({
        name: "review",
        description: "Run fresh VERIFY and independent read-only Review",
        execute: async ({ sessionID, prompt }) => {
          if (String(prompt?.text ?? "").trim() !== "") throw new Error("REVIEW_USAGE: /review");
          return await withOperation(sessionID, async (project, store, signal) => {
            const { result } = await runReview(project, store, signal, "verify");
            await showResult(ctx, sessionID, renderReview(result));
          });
        },
      });
      editor.add({
        name: "finalize",
        description: "Run fresh FULL and independent final Review; does not complete the task",
        execute: async ({ sessionID, prompt }) => {
          if (String(prompt?.text ?? "").trim() !== "") throw new Error("FINALIZE_USAGE: /finalize");
          return await withOperation(sessionID, async (project, store, signal) => {
            const { receipt, result } = await runReview(project, store, signal, "full");
            await showResult(
              ctx,
              sessionID,
              [
                renderQuality(receipt),
                renderReview(result),
                result.status === "passed"
                  ? "FINAL REVIEW PASSED: use /accept to complete the task"
                  : "FINAL REVIEW NOT PASSED",
              ].join("\n"),
            );
          });
        },
      });
      editor.add({
        name: "accept",
        description: "Human acceptance: /accept [review-id]",
        execute: async ({ sessionID, prompt }) => {
          const argument = String(prompt?.text ?? "").trim();
          if (/\s/u.test(argument)) throw new Error("ACCEPT_USAGE: /accept [review-id]");
          return await withOperation(sessionID, async (project, store, signal) => {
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
            const prepared = await acceptance.prepare(argument || undefined);
            if (prepared.kind === "accepted") {
              await showResult(ctx, sessionID, renderAcceptance(prepared.receipt, true));
              return;
            }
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
      editor.add({
        name: "ready",
        description: "Check current native Quality evidence: /ready fast | /ready verify | /ready full",
        execute: async ({ sessionID, prompt }) => {
          await assertCommandAllowed(sessionID);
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
      await designIdle.dispose();
      await permissionRegistration.dispose();
      await disposeValidation();
      await disposeReview();
      await disposeRoles();
      await disposeSessions();
    };
  },
});
