import { randomUUID } from "node:crypto";
import { operationMayExecute, operationOwnerId } from "../process-owner.ts";
import { isProcessCleanupUnconfirmed, WorkflowError } from "./errors.ts";
import type { ProjectIdentity } from "./project.ts";
import { assertTestResult, type ExpectedRed, type TestEvidence, type TestRunBinding } from "./test-evidence.ts";

const CYCLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const STAGES = ["red", "green", "refactor"] as const;

export type TddStage = (typeof STAGES)[number];
export type TddScope = "feature" | "regression";
export type TddOperationStatus = "pending" | "completed" | "aborted";
export type ProcessTermination = "exit" | "timeout" | "cancelled" | "signal" | "spawn-error";

export interface ProcessExecution {
  command: string[];
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  outputSha256: string;
  outputExcerpt: string;
  termination: ProcessTermination;
  durationMs: number;
  testEvidence?: TestEvidence;
  testEvidenceFailure?: string;
}

export interface ProcessExecutionOptions {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  env?: NodeJS.ProcessEnv;
  ownerId?: string;
  testRun?: TestRunBinding;
  originalCommand?: string[];
  testInventory?: { root: string; files: string[] };
}

export interface ProcessExecutorContract {
  execute(command: readonly string[], options: ProcessExecutionOptions): Promise<ProcessExecution>;
}

export interface TddOperation {
  id: string;
  projectId: string;
  taskId: string;
  approvalRevisionId: string;
  cycleId: string;
  stage: TddStage;
  scope: TddScope;
  expectedFailure: string | null;
  expectedTestId?: string;
  command: string[];
  ownerId: string;
  ownerPid: number;
  status: TddOperationStatus;
  fingerprintBefore: string;
  fingerprintAfter: string | null;
  startedAt: string;
  completedAt: string | null;
  result?: ProcessExecution;
  failure?: string;
}

export interface TddRepository {
  reserve(operation: TddOperation, ownerAlive?: (pid: number, ownerId?: string) => boolean): void;
  complete(id: string, result: ProcessExecution, fingerprintAfter: string, completedAt: string): void;
  abort(id: string, reason: string, completedAt: string, result?: ProcessExecution, fingerprintAfter?: string): void;
  history(taskId: string, approvalRevisionId: string): TddOperation[];
}

export interface TddEvidenceView {
  completed: TddOperation[];
  audit: TddOperation[];
}

export interface TddRequest {
  cycleId: string;
  stage: TddStage;
  scope: TddScope;
  command: string[];
  expectedFailure?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface TDDServiceOptions {
  project: ProjectIdentity;
  repository: TddRepository;
  executor: ProcessExecutorContract;
  resolveCommand: (command: readonly string[]) => Promise<string[]>;
  activeContext: () => { taskId: string; approvalRevisionId: string | null };
  fingerprint: () => Promise<string>;
  approvedPlan: () => Pick<TddPlanContract, "cycles" | "criteria">;
  approvedCycle: (cycleId: string) => { feature: string[]; regression: string[]; expectedRed: ExpectedRed };
  operationId?: () => string;
  now?: () => string;
  ownerId?: string;
  ownerPid?: number;
  ownerAlive?: (pid: number, ownerId?: string) => boolean;
}

function validateRequest(request: TddRequest): void {
  if (!CYCLE_ID.test(request.cycleId)) {
    throw new WorkflowError("INVALID_TDD_CYCLE", "Cycle ID must be 1-64 safe ASCII characters");
  }
  if (!STAGES.includes(request.stage)) {
    throw new WorkflowError("INVALID_TDD_STAGE", "Stage must be red, green, or refactor");
  }
  if (request.scope !== "feature" && request.scope !== "regression") {
    throw new WorkflowError("INVALID_TDD_SCOPE", "Scope must be feature or regression");
  }
  if (request.command.length === 0) throw new WorkflowError("EMPTY_TDD_COMMAND", "A test command is required");
  if (request.expectedFailure !== undefined) {
    throw new WorkflowError(
      "TDD_EXPECTATION_OVERRIDE",
      "Use expectedRed from the approved Plan; --expect is not allowed",
    );
  }
}

export function assertTddOperationIntegrity(operation: TddOperation): void {
  assertOperationProvenance(operation);
  if (operation.status === "pending") {
    if (operation.completedAt !== null)
      throw new WorkflowError("INVALID_TDD_EVIDENCE", "Pending TDD operation has a completion time", {
        operationId: operation.id,
      });
    return;
  }
  if (operation.completedAt === null)
    throw new WorkflowError("INVALID_TDD_EVIDENCE", "Finished TDD operation has no completion time", {
      operationId: operation.id,
    });
  if (operation.status === "completed") assertCompletedOperation(operation);
}

function assertOperationProvenance(operation: TddOperation): void {
  if (
    !STAGES.includes(operation.stage) ||
    !["feature", "regression"].includes(operation.scope) ||
    !["pending", "completed", "aborted"].includes(operation.status) ||
    !Array.isArray(operation.command) ||
    !operation.command.length ||
    typeof operation.fingerprintBefore !== "string" ||
    !operation.fingerprintBefore.length
  ) {
    throw new WorkflowError("INVALID_TDD_EVIDENCE", "TDD operation is missing required provenance", {
      operationId: operation.id,
    });
  }
}

function assertCompletedOperation(operation: TddOperation): void {
  try {
    if (
      operation.failure !== undefined ||
      !operation.result ||
      operation.fingerprintAfter !== operation.fingerprintBefore ||
      JSON.stringify(operation.command) !== JSON.stringify(operation.result.command) ||
      !operation.expectedTestId ||
      !operation.expectedFailure ||
      !/^[0-9a-f]{64}$/u.test(operation.result.outputSha256)
    )
      throw new Error("Missing or changed provenance");
    assertTestResult(
      operation.result,
      tddBinding(operation),
      { testId: operation.expectedTestId, reason: operation.expectedFailure },
      operation.stage,
    );
  } catch (error) {
    throw new WorkflowError(
      "INVALID_TDD_EVIDENCE",
      "Stored structured test evidence is invalid",
      { operationId: operation.id },
      error,
    );
  }
}

export function assertTddApproval(
  operation: TddOperation,
  cycle: { feature: string[]; regression: string[]; expectedRed: ExpectedRed } | undefined,
): void {
  if (operation.status !== "completed") return;
  if (
    !cycle ||
    operation.expectedTestId !== cycle.expectedRed.testId ||
    operation.expectedFailure !== cycle.expectedRed.reason ||
    JSON.stringify(operation.result?.testEvidence?.originalCommand) !== JSON.stringify(cycle[operation.scope])
  ) {
    throw new WorkflowError("INVALID_TDD_EVIDENCE", "Stored TDD expectation differs from the approved Plan");
  }
}

function tddBinding(operation: TddOperation): TestRunBinding {
  return {
    projectId: operation.projectId,
    taskId: operation.taskId,
    approvalRevisionId: operation.approvalRevisionId,
    runId: operation.id,
    fingerprint: operation.fingerprintBefore,
    cycleId: operation.cycleId,
    stage: operation.stage,
  };
}

export class TDDService {
  readonly #options: Required<Omit<TDDServiceOptions, "operationId" | "now" | "ownerId" | "ownerPid" | "ownerAlive">> &
    Pick<Required<TDDServiceOptions>, "operationId" | "now" | "ownerId" | "ownerPid" | "ownerAlive">;

  constructor(options: TDDServiceOptions) {
    this.#options = {
      ...options,
      operationId: options.operationId ?? randomUUID,
      now: options.now ?? (() => new Date().toISOString()),
      ownerId: options.ownerId ?? operationOwnerId(),
      ownerPid: options.ownerPid ?? process.pid,
      ownerAlive: options.ownerAlive ?? operationMayExecute,
    };
  }

  async record(request: TddRequest, onRun?: () => Promise<void>): Promise<TddOperation> {
    validateRequest(request);
    this.#assertNotCancelled(request);
    const context = this.#options.activeContext();
    if (context.approvalRevisionId === null) {
      throw new WorkflowError("NO_APPROVAL", "The active task has no approved baseline");
    }
    const command = await this.#options.resolveCommand(request.command);
    const cycle = this.#options.approvedCycle(request.cycleId);
    if (JSON.stringify(cycle[request.scope]) !== JSON.stringify(request.command)) {
      throw new WorkflowError("TDD_COMMAND_MISMATCH", "Use the approved cycle command for this scope");
    }
    const operation: TddOperation = {
      id: this.#options.operationId(),
      projectId: this.#options.project.id,
      taskId: context.taskId,
      approvalRevisionId: context.approvalRevisionId,
      cycleId: request.cycleId,
      stage: request.stage,
      scope: request.scope,
      expectedFailure: cycle.expectedRed.reason,
      expectedTestId: cycle.expectedRed.testId,
      command,
      ownerId: this.#options.ownerId,
      ownerPid: this.#options.ownerPid,
      status: "pending",
      fingerprintBefore: await this.#options.fingerprint(),
      fingerprintAfter: null,
      startedAt: this.#options.now(),
      completedAt: null,
    };
    this.#assertNotCancelled(request);
    this.#options.repository.reserve(operation, this.#options.ownerAlive);
    let result: ProcessExecution | undefined;
    let fingerprintAfter: string | undefined;
    try {
      await onRun?.();
      this.#assertNotCancelled(request);
      result = await this.#options.executor.execute(command, {
        cwd: this.#options.project.root,
        timeoutMs: request.timeoutMs ?? 120_000,
        signal: request.signal,
        ownerId: operation.ownerId,
        testRun: tddBinding(operation),
        originalCommand: request.command,
      });
      fingerprintAfter = await this.#options.fingerprint();
      this.#assertRun(operation, result, fingerprintAfter, cycle.expectedRed);
      const completedAt = this.#options.now();
      this.#assertNotCancelled(request);
      this.#options.repository.complete(operation.id, result, fingerprintAfter, completedAt);
      return { ...operation, status: "completed", result, fingerprintAfter, completedAt };
    } catch (error) {
      if (isProcessCleanupUnconfirmed(error)) throw error;
      const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      this.#options.repository.abort(
        operation.id,
        reason.slice(0, 1000),
        this.#options.now(),
        result,
        fingerprintAfter,
      );
      throw error;
    }
  }

  #assertNotCancelled(request: TddRequest): void {
    if (request.signal?.aborted)
      throw new WorkflowError(
        `TDD_${request.stage.toUpperCase()}_UNTRUSTWORTHY_RESULT`,
        "Test execution was cancelled",
        { termination: "cancelled" },
      );
  }

  #assertRun(operation: TddOperation, result: ProcessExecution, fingerprintAfter: string, expected: ExpectedRed): void {
    if (result.termination !== "exit")
      throw new WorkflowError(
        `TDD_${operation.stage.toUpperCase()}_UNTRUSTWORTHY_RESULT`,
        `Test execution ended by ${result.termination}`,
        { termination: result.termination },
      );
    const current = this.#options.activeContext();
    if (current.taskId !== operation.taskId) {
      throw new WorkflowError("TDD_TASK_CHANGED", "The active task changed while tests were running");
    }
    if (current.approvalRevisionId !== operation.approvalRevisionId) {
      throw new WorkflowError("TDD_APPROVAL_CHANGED", "The Approval Revision changed while tests were running");
    }
    if (fingerprintAfter !== operation.fingerprintBefore) {
      throw new WorkflowError("TDD_FINGERPRINT_CHANGED", "The worktree changed while tests were running");
    }
    assertTestResult(result, tddBinding(operation), expected, operation.stage);
  }

  evidence(): TddEvidenceView {
    const view = this.history();
    const context = this.#options.activeContext();
    if (context.approvalRevisionId === null) throw new WorkflowError("NO_APPROVAL", "Approve the active task first");
    assertTddPlanEvidence(view, {
      ...this.#options.approvedPlan(),
      projectId: this.#options.project.id,
      taskId: context.taskId,
      approvalRevisionId: context.approvalRevisionId,
    });
    return view;
  }

  history(): TddEvidenceView {
    const context = this.#options.activeContext();
    if (context.approvalRevisionId === null)
      throw new WorkflowError("NO_APPROVAL", "The active task has no approved baseline");
    const operations = this.#options.repository.history(context.taskId, context.approvalRevisionId);
    for (const operation of operations) {
      assertTddOperationIntegrity(operation);
      if (operation.status !== "completed") continue;
      assertTddApproval(operation, this.#options.approvedCycle(operation.cycleId));
    }
    return {
      completed: operations.filter((operation) => operation.status === "completed"),
      audit: operations.filter((operation) => operation.status !== "completed"),
    };
  }
}

export interface TddPlanContract {
  projectId: string;
  taskId: string;
  approvalRevisionId: string;
  cycles: { id: string; criteria: string[]; feature: string[]; regression: string[]; expectedRed: ExpectedRed }[];
  criteria: string[];
}

export function assertTddTransition(
  completed: Pick<TddOperation, "stage" | "scope">[],
  target: Pick<TddOperation, "stage" | "scope">,
): void {
  if (completed.some((item) => item.stage === target.stage && item.scope === target.scope))
    throw new WorkflowError("TDD_SCOPE_DUPLICATE", `${target.stage}/${target.scope} is already recorded`);
  const current = completed.at(-1)?.stage ?? "red";
  const currentIndex = STAGES.indexOf(current);
  const targetIndex = STAGES.indexOf(target.stage);
  if (targetIndex === currentIndex) return;
  const scopes = new Set(completed.filter((item) => item.stage === current).map((item) => item.scope));
  if (targetIndex === currentIndex + 1 && scopes.has("feature") && scopes.has("regression")) return;
  throw new WorkflowError(
    "TDD_ORDER",
    `Cannot record ${target.stage}/${target.scope}; complete ${current}/feature and ${current}/regression first`,
  );
}

function assertPlanOperation(operation: TddOperation, contract: TddPlanContract): void {
  if (
    operation.projectId !== contract.projectId ||
    operation.taskId !== contract.taskId ||
    operation.approvalRevisionId !== contract.approvalRevisionId
  )
    throw new WorkflowError(
      "INVALID_TDD_EVIDENCE",
      "TDD evidence belongs to another project, task or Approval Revision",
    );
  const cycle = contract.cycles.find((item) => item.id === operation.cycleId);
  if (!cycle) throw new WorkflowError("INVALID_TDD_EVIDENCE", `Unapproved TDD cycle: ${operation.cycleId}`);
  assertTddOperationIntegrity(operation);
  assertTddApproval(operation, cycle);
}

/** Historical proof is revision-bound, and deliberately does not require today's fingerprint. */
export function assertTddPlanEvidence(view: TddEvidenceView, contract: TddPlanContract): void {
  const ids = new Set<string>();
  const cycles = new Map<string, TddOperation[]>();
  for (const operation of [...view.completed, ...view.audit]) {
    assertPlanOperation(operation, contract);
    if (ids.has(operation.id) || view.completed.includes(operation) !== (operation.status === "completed"))
      throw new WorkflowError("INVALID_TDD_EVIDENCE", "Duplicate or contradictory TDD history");
    ids.add(operation.id);
    if (operation.status === "pending")
      throw new WorkflowError(
        "REVIEW_TDD_PENDING",
        `Finish or recover pending ${operation.cycleId}/${operation.stage}/${operation.scope}`,
      );
    if (operation.status !== "completed") continue;
    const completed = cycles.get(operation.cycleId) ?? [];
    assertTddTransition(completed, operation);
    completed.push(operation);
    cycles.set(operation.cycleId, completed);
  }
  assertPlanCompleteness(cycles, contract);
}

function assertPlanCompleteness(cycles: Map<string, TddOperation[]>, contract: TddPlanContract): void {
  const missing: string[] = [];
  if (!contract.cycles.length) missing.push("approved cycles");
  if (!contract.criteria.length) missing.push("approved acceptance criteria");
  for (const cycle of contract.cycles) {
    const completed = cycles.get(cycle.id) ?? [];
    for (const stage of STAGES) {
      for (const scope of ["feature", "regression"] as const) {
        if (!completed.some((operation) => operation.stage === stage && operation.scope === scope))
          missing.push(`${cycle.id}/${stage}/${scope}`);
      }
    }
  }
  const covered = new Set(contract.cycles.flatMap((cycle) => cycle.criteria));
  missing.push(...contract.criteria.filter((id) => !covered.has(id)));
  if (missing.length)
    throw new WorkflowError(
      "TDD_INCOMPLETE",
      `Missing approved TDD evidence: ${missing.join(", ")}. Complete these runs using the approved Plan commands before /review or /finalize.`,
      { missing },
    );
}
