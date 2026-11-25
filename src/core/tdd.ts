import { randomUUID } from "node:crypto";
import { basename } from "node:path";

import { WorkflowError } from "./errors.ts";
import type { ProjectIdentity } from "./project.ts";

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
}

export interface ProcessExecutionOptions {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  env?: NodeJS.ProcessEnv;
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
  reserve(operation: TddOperation, ownerAlive?: (pid: number) => boolean): void;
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
  operationId?: () => string;
  now?: () => string;
  ownerId?: string;
  ownerPid?: number;
  ownerAlive?: (pid: number) => boolean;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

function validateRequest(request: TddRequest): string | null {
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
  const expectedFailure = request.expectedFailure?.trim() || null;
  if (request.stage === "red" && (expectedFailure === null || expectedFailure.length > 500)) {
    throw new WorkflowError("RED_EXPECTATION_REQUIRED", "RED requires an expected failure in 1-500 characters");
  }
  return expectedFailure;
}

function testRunner(command: readonly string[]): "pytest" | "unittest" | undefined {
  const executable = basename(command[0] ?? "");
  if (executable === "pytest" || executable === "py.test") return "pytest";
  if (executable === "python" || executable === "python3") {
    return command[1] === "-m" && (command[2] === "pytest" || command[2] === "unittest") ? command[2] : undefined;
  }
  if (command[1] !== "run" || command[2] !== "--locked") return undefined;
  if (command[3] === "pytest") return "pytest";
  return command[3] === "python" && command[4] === "-m" && (command[5] === "pytest" || command[5] === "unittest")
    ? command[5]
    : undefined;
}

function unittestHasOnlyTestFailures(result: ProcessExecution): boolean {
  const summaries = [...`${result.stdout}\n${result.stderr}`.matchAll(/FAILED\s*\(([^)]*)\)/gu)];
  const summary = summaries.at(-1)?.[1];
  if (summary === undefined) return false;
  const failures = Number(/(?:^|,\s*)failures=(\d+)/u.exec(summary)?.[1] ?? 0);
  const errors = Number(/(?:^|,\s*)errors=(\d+)/u.exec(summary)?.[1] ?? 0);
  return failures > 0 && errors === 0;
}

function assertExpectedResult(stage: TddStage, command: readonly string[], result: ProcessExecution): void {
  if (result.termination !== "exit") {
    throw new WorkflowError(
      `TDD_${stage.toUpperCase()}_UNTRUSTWORTHY_RESULT`,
      `Test execution ended by ${result.termination}`,
      {
        termination: result.termination,
        exitCode: result.exitCode,
        signal: result.signal,
      },
    );
  }
  const expected = stage === "red" ? 1 : 0;
  if (result.exitCode !== expected) {
    throw new WorkflowError(
      `TDD_${stage.toUpperCase()}_UNEXPECTED_EXIT`,
      `Expected exit ${expected}, got ${result.exitCode}`,
      {
        expected,
        actual: result.exitCode,
      },
    );
  }
  if (stage === "red" && testRunner(command) === "unittest" && !unittestHasOnlyTestFailures(result)) {
    throw new WorkflowError(
      "TDD_RED_RUNNER_ERROR",
      "unittest RED requires assertion failures without discovery, import, or runner errors",
      { exitCode: result.exitCode },
    );
  }
}

export function assertTddOperationIntegrity(operation: TddOperation): void {
  if (operation.command.length === 0 || operation.fingerprintBefore.length === 0) {
    throw new WorkflowError("INVALID_TDD_EVIDENCE", "TDD operation is missing required provenance", {
      operationId: operation.id,
    });
  }
  if (operation.status === "pending") {
    if (operation.completedAt !== null) {
      throw new WorkflowError("INVALID_TDD_EVIDENCE", "Pending TDD operation has a completion time", {
        operationId: operation.id,
      });
    }
    return;
  }
  if (operation.completedAt === null) {
    throw new WorkflowError("INVALID_TDD_EVIDENCE", "Finished TDD operation has no completion time", {
      operationId: operation.id,
    });
  }
  if (operation.status === "aborted") return;
  const expectedExit = operation.stage === "red" ? 1 : 0;
  if (
    operation.result === undefined ||
    operation.result.termination !== "exit" ||
    operation.result.exitCode !== expectedExit ||
    operation.fingerprintAfter === null ||
    !/^[0-9a-f]{64}$/u.test(operation.result.outputSha256) ||
    (operation.stage === "red" && operation.expectedFailure === null)
  ) {
    throw new WorkflowError("INVALID_TDD_EVIDENCE", "Completed TDD evidence fields are inconsistent", {
      operationId: operation.id,
      stage: operation.stage,
    });
  }
}

export class TDDService {
  readonly #options: Required<Omit<TDDServiceOptions, "operationId" | "now" | "ownerId" | "ownerPid" | "ownerAlive">> &
    Pick<Required<TDDServiceOptions>, "operationId" | "now" | "ownerId" | "ownerPid" | "ownerAlive">;

  constructor(options: TDDServiceOptions) {
    this.#options = {
      ...options,
      operationId: options.operationId ?? randomUUID,
      now: options.now ?? (() => new Date().toISOString()),
      ownerId: options.ownerId ?? randomUUID(),
      ownerPid: options.ownerPid ?? process.pid,
      ownerAlive: options.ownerAlive ?? processIsAlive,
    };
  }

  async record(request: TddRequest): Promise<TddOperation> {
    const expectedFailure = validateRequest(request);
    const context = this.#options.activeContext();
    if (context.approvalRevisionId === null) {
      throw new WorkflowError("NO_APPROVAL", "The active task has no approved baseline");
    }
    const command = await this.#options.resolveCommand(request.command);
    const operation: TddOperation = {
      id: this.#options.operationId(),
      projectId: this.#options.project.id,
      taskId: context.taskId,
      approvalRevisionId: context.approvalRevisionId,
      cycleId: request.cycleId,
      stage: request.stage,
      scope: request.scope,
      expectedFailure,
      command,
      ownerId: this.#options.ownerId,
      ownerPid: this.#options.ownerPid,
      status: "pending",
      fingerprintBefore: await this.#options.fingerprint(),
      fingerprintAfter: null,
      startedAt: this.#options.now(),
      completedAt: null,
    };
    this.#options.repository.reserve(operation, this.#options.ownerAlive);
    let result: ProcessExecution | undefined;
    let fingerprintAfter: string | undefined;
    try {
      result = await this.#options.executor.execute(command, {
        cwd: this.#options.project.root,
        timeoutMs: request.timeoutMs ?? 120_000,
        signal: request.signal,
      });
      fingerprintAfter = await this.#options.fingerprint();
      assertExpectedResult(request.stage, request.command, result);
      const current = this.#options.activeContext();
      if (current.taskId !== context.taskId) {
        throw new WorkflowError("TDD_TASK_CHANGED", "The active task changed while tests were running");
      }
      if (current.approvalRevisionId !== context.approvalRevisionId) {
        throw new WorkflowError("TDD_APPROVAL_CHANGED", "The Approval Revision changed while tests were running");
      }
      const completedAt = this.#options.now();
      this.#options.repository.complete(operation.id, result, fingerprintAfter, completedAt);
      return { ...operation, status: "completed", result, fingerprintAfter, completedAt };
    } catch (error) {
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

  evidence(): TddEvidenceView {
    const context = this.#options.activeContext();
    if (context.approvalRevisionId === null)
      throw new WorkflowError("NO_APPROVAL", "The active task has no approved baseline");
    const operations = this.#options.repository.history(context.taskId, context.approvalRevisionId);
    for (const operation of operations) assertTddOperationIntegrity(operation);
    return {
      completed: operations.filter((operation) => operation.status === "completed"),
      audit: operations.filter((operation) => operation.status !== "completed"),
    };
  }
}
