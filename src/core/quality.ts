import { randomUUID } from "node:crypto";

import { WorkflowError } from "./errors.ts";
import type { ProjectIdentity } from "./project.ts";
import type { ProcessExecution, ProcessExecutorContract } from "./tdd.ts";

export type QualityLevel = "fast";
export type QualityRunStatus = "pending" | "passed" | "failed" | "aborted";

export interface QualityContext {
  taskId: string;
  approvalRevisionId: string;
  specSha256: string;
  planSha256: string;
}

export interface QualityCommand {
  kind: "tool" | "check";
  tool: string;
  command: string[];
}

export interface QualityPlan {
  sources: string[];
  tests: string[];
  commands: QualityCommand[];
}

export interface QualityProfile {
  prepareFast(): Promise<QualityPlan>;
  assertFastPlan(plan: QualityPlan): void;
  assertFastEvidence(plan: QualityPlan, commands: readonly QualityCommandRecord[]): void;
}

export interface QualityCommandRecord {
  kind: QualityCommand["kind"];
  tool: string;
  command: string[];
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  termination: ProcessExecution["termination"];
  outputSha256: string;
  outputExcerpt: string;
  durationMs: number;
}

export interface QualityWheelResult {
  applicable: null;
  status: "not_run";
  reason: string;
}

export interface QualityRun {
  id: string;
  projectId: string;
  taskId: string;
  approvalRevisionId: string;
  specSha256: string;
  planSha256: string;
  level: QualityLevel;
  ownerId: string;
  ownerPid: number;
  status: QualityRunStatus;
  fingerprint: string;
  startedAt: string;
  completedAt: string | null;
  commands: QualityCommandRecord[];
  sources: string[];
  tests: string[];
  wheel: QualityWheelResult;
  failure?: string;
}

export interface QualityRepository {
  reserve(run: QualityRun, ownerAlive?: (pid: number) => boolean): void;
  finish(run: QualityRun): void;
  latest(projectId: string, level: QualityLevel): QualityRun | undefined;
}

export interface QualityServiceOptions {
  project: ProjectIdentity;
  repository: QualityRepository;
  profile: QualityProfile;
  executor: ProcessExecutorContract;
  activeContext: () => QualityContext;
  fingerprint: () => Promise<string>;
  runId?: () => string;
  now?: () => string;
  ownerId?: string;
  ownerPid?: number;
  ownerAlive?: (pid: number) => boolean;
  timeoutMs?: number;
}

function invalidQuality(code: "INVALID_QUALITY_PLAN" | "INVALID_FAST_RECEIPT", message: string): never {
  throw new WorkflowError(code, message);
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function assertSuccessfulCommand(record: QualityCommandRecord): void {
  if (
    (record.kind !== "tool" && record.kind !== "check") ||
    typeof record.tool !== "string" ||
    record.tool.length === 0 ||
    record.command.length === 0 ||
    !record.command.every((part) => typeof part === "string" && part.length > 0) ||
    record.termination !== "exit" ||
    record.exitCode !== 0 ||
    record.signal !== null ||
    typeof record.outputSha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(record.outputSha256) ||
    typeof record.outputExcerpt !== "string" ||
    !Number.isSafeInteger(record.durationMs) ||
    record.durationMs < 0
  ) {
    invalidQuality("INVALID_FAST_RECEIPT", `FAST command evidence is invalid: ${record.tool}`);
  }
}

export function assertQualityRunIntegrity(run: QualityRun): void {
  if (run.status !== "passed") return;
  if (
    run.completedAt === null ||
    run.failure !== undefined ||
    run.sources.length === 0 ||
    run.tests.length === 0 ||
    run.commands.length === 0 ||
    run.wheel.applicable !== null ||
    run.wheel.status !== "not_run"
  ) {
    invalidQuality("INVALID_FAST_RECEIPT", "Successful FAST receipt is incomplete");
  }
  for (const command of run.commands) assertSuccessfulCommand(command);
}

function assertFastPlan(plan: QualityPlan): void {
  if (
    plan.sources.length === 0 ||
    plan.tests.length === 0 ||
    plan.commands.length === 0 ||
    plan.commands.some(
      ({ kind, tool, command }) =>
        (kind !== "tool" && kind !== "check") ||
        tool.length === 0 ||
        command.length === 0 ||
        command.some((part) => part.length === 0),
    )
  ) {
    invalidQuality("INVALID_QUALITY_PLAN", "FAST profile returned an incomplete execution plan");
  }
}

function assertFastReceipt(plan: QualityPlan, run: QualityRun): void {
  assertQualityRunIntegrity(run);
  if (
    !sameStrings(plan.sources, run.sources) ||
    !sameStrings(plan.tests, run.tests) ||
    plan.commands.length !== run.commands.length
  ) {
    invalidQuality("INVALID_FAST_RECEIPT", "FAST receipt does not match the current profile plan");
  }
  for (let index = 0; index < plan.commands.length; index += 1) {
    const expected = plan.commands[index];
    const actual = run.commands[index];
    if (
      expected.kind !== actual.kind ||
      expected.tool !== actual.tool ||
      !sameStrings(expected.command, actual.command)
    ) {
      invalidQuality("INVALID_FAST_RECEIPT", `FAST command journal differs at step ${index + 1}`);
    }
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

function sameContext(left: QualityContext, right: QualityContext): void {
  if (left.taskId !== right.taskId)
    throw new WorkflowError("QUALITY_TASK_CHANGED", "The active task changed during FAST");
  if (
    left.approvalRevisionId !== right.approvalRevisionId ||
    left.specSha256 !== right.specSha256 ||
    left.planSha256 !== right.planSha256
  ) {
    throw new WorkflowError("QUALITY_APPROVAL_CHANGED", "The Approval Revision changed during FAST");
  }
}

export class CommandJournal {
  readonly #executor: ProcessExecutorContract;
  readonly #cwd: string;
  readonly #timeoutMs: number;
  readonly #signal?: AbortSignal;
  readonly #entries: QualityCommandRecord[] = [];

  constructor(executor: ProcessExecutorContract, cwd: string, timeoutMs: number, signal?: AbortSignal) {
    this.#executor = executor;
    this.#cwd = cwd;
    this.#timeoutMs = timeoutMs;
    this.#signal = signal;
  }

  snapshot(): QualityCommandRecord[] {
    return this.#entries.map((entry) => ({ ...entry, command: [...entry.command] }));
  }

  async run(command: QualityCommand): Promise<void> {
    const result = await this.#executor.execute(command.command, {
      cwd: this.#cwd,
      timeoutMs: this.#timeoutMs,
      ...(this.#signal === undefined ? {} : { signal: this.#signal }),
    });
    this.#entries.push({
      kind: command.kind,
      tool: command.tool,
      command: [...result.command],
      exitCode: result.exitCode,
      signal: result.signal,
      termination: result.termination,
      outputSha256: result.outputSha256,
      outputExcerpt: result.outputExcerpt,
      durationMs: result.durationMs,
    });
    if (result.termination === "timeout") {
      throw new WorkflowError("QUALITY_COMMAND_TIMEOUT", `Quality command timed out: ${command.tool}`);
    }
    if (result.termination === "cancelled") {
      throw new WorkflowError("QUALITY_COMMAND_CANCELLED", `Quality command was cancelled: ${command.tool}`);
    }
    if (result.termination !== "exit" || result.exitCode !== 0) {
      const code = command.kind === "tool" ? "MISSING_QUALITY_TOOL" : "QUALITY_CHECK_FAILED";
      throw new WorkflowError(code, `${command.tool} failed`, {
        termination: result.termination,
        exitCode: result.exitCode,
      });
    }
  }
}

export class QualityService {
  readonly #options: Required<
    Omit<QualityServiceOptions, "runId" | "now" | "ownerId" | "ownerPid" | "ownerAlive" | "timeoutMs">
  > &
    Pick<Required<QualityServiceOptions>, "runId" | "now" | "ownerId" | "ownerPid" | "ownerAlive" | "timeoutMs">;

  constructor(options: QualityServiceOptions) {
    this.#options = {
      ...options,
      runId: options.runId ?? randomUUID,
      now: options.now ?? (() => new Date().toISOString()),
      ownerId: options.ownerId ?? randomUUID(),
      ownerPid: options.ownerPid ?? process.pid,
      ownerAlive: options.ownerAlive ?? processIsAlive,
      timeoutMs: options.timeoutMs ?? 120_000,
    };
  }

  async runFast(signal?: AbortSignal): Promise<QualityRun> {
    const context = this.#options.activeContext();
    const before = await this.#options.fingerprint();
    const journal = new CommandJournal(
      this.#options.executor,
      this.#options.project.root,
      this.#options.timeoutMs,
      signal,
    );
    let run: QualityRun = {
      id: this.#options.runId(),
      projectId: this.#options.project.id,
      taskId: context.taskId,
      approvalRevisionId: context.approvalRevisionId,
      specSha256: context.specSha256,
      planSha256: context.planSha256,
      level: "fast",
      ownerId: this.#options.ownerId,
      ownerPid: this.#options.ownerPid,
      status: "pending",
      fingerprint: before,
      startedAt: this.#options.now(),
      completedAt: null,
      commands: [],
      sources: [],
      tests: [],
      wheel: { applicable: null, status: "not_run", reason: "FAST does not run wheel verification" },
    };
    this.#options.repository.reserve(run, this.#options.ownerAlive);
    try {
      const plan = await this.#options.profile.prepareFast();
      assertFastPlan(plan);
      this.#options.profile.assertFastPlan(plan);
      run = { ...run, sources: [...plan.sources], tests: [...plan.tests] };
      for (const command of plan.commands) {
        await journal.run(command);
        this.#options.profile.assertFastEvidence(plan, journal.snapshot());
      }
      const afterContext = this.#options.activeContext();
      sameContext(context, afterContext);
      const after = await this.#options.fingerprint();
      if (before !== after) throw new WorkflowError("QUALITY_FINGERPRINT_CHANGED", "The worktree changed during FAST");
      run = {
        ...run,
        status: "passed",
        completedAt: this.#options.now(),
        commands: journal.snapshot(),
      };
      assertFastReceipt(plan, run);
      this.#options.repository.finish(run);
      return run;
    } catch (error) {
      const failed: QualityRun = {
        ...run,
        status: "failed",
        completedAt: this.#options.now(),
        commands: journal.snapshot(),
        failure: (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 1000),
      };
      try {
        this.#options.repository.finish(failed);
      } catch (finishError) {
        if (!(error instanceof WorkflowError && error.code === "QUALITY_RUN_SUPERSEDED")) throw finishError;
      }
      throw error;
    }
  }

  async readyFast(): Promise<QualityRun> {
    const context = this.#options.activeContext();
    const latest = this.#options.repository.latest(this.#options.project.id, "fast");
    if (latest === undefined) throw new WorkflowError("NO_FAST_RECEIPT", "Run /gate fast first");
    if (latest.status !== "passed") throw new WorkflowError("FAILED_FAST_RECEIPT", "The latest FAST gate did not pass");
    assertQualityRunIntegrity(latest);
    try {
      sameContext(context, {
        taskId: latest.taskId,
        approvalRevisionId: latest.approvalRevisionId,
        specSha256: latest.specSha256,
        planSha256: latest.planSha256,
      });
    } catch (error) {
      throw new WorkflowError("STALE_FAST_RECEIPT", "Task or Approval changed after FAST", undefined, error);
    }
    if (latest.fingerprint !== (await this.#options.fingerprint())) {
      throw new WorkflowError("STALE_FAST_RECEIPT", "The worktree changed after FAST");
    }
    const plan = await this.#options.profile.prepareFast();
    assertFastPlan(plan);
    this.#options.profile.assertFastPlan(plan);
    assertFastReceipt(plan, latest);
    this.#options.profile.assertFastEvidence(plan, latest.commands);
    return latest;
  }
}
