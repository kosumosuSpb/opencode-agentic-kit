import { randomUUID } from "node:crypto";
import { operationMayExecute, operationOwnerId } from "../process-owner.ts";
import { isProcessCleanupUnconfirmed, WorkflowError } from "./errors.ts";
import type { ProjectIdentity } from "./project.ts";
import type { ProcessExecution, ProcessExecutionOptions, ProcessExecutorContract } from "./tdd.ts";
import { assertTestResult, type TestEvidence, type TestRunBinding } from "./test-evidence.ts";

export type QualityLevel = "fast" | "verify" | "full";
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

export interface QualityCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  allowFailure?: boolean;
  evidencePattern?: RegExp;
  testInventory?: { root: string; files: string[] };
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
  prepareVerify?(binding: QualityVerifyBinding): Promise<QualityVerifyPlan>;
  assertVerifyEvidence?(plan: QualityVerifyPlan, run: QualityRun): void | Promise<void>;
  prepareFull?(binding: QualityVerifyBinding): Promise<QualityFullPlan>;
  assertFullEvidence?(plan: QualityFullPlan, run: QualityRun): void | Promise<void>;
}

export interface QualityVerifyBinding extends TestRunBinding {}

export interface QualityVerifyPlan {
  sources: string[];
  tests: string[];
  execute(journal: CommandJournal): Promise<QualityVerifyEvidence>;
  snapshot(): QualityPendingEvidence;
}

export interface QualityFullPlan {
  sources: string[];
  tests: string[];
  executeFull(journal: CommandJournal): Promise<QualityFullEvidence>;
  snapshot(): QualityPendingEvidence;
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
  testEvidence?: TestEvidence;
}

export interface QualityCoverageEvidence {
  status: "verified";
  runId: string;
  fingerprint: string;
  artifact: string;
  sha256: string;
  sources: string[];
  sourceRecords: number;
  lineRecords: number;
}

export interface QualityMetricEvidence {
  status: "passed";
  threshold: number;
  outputSha256: string;
}

interface QualityMutationCommandEvidence {
  runId: string;
  coverageRunId: string;
  coverageSha256: string;
  command: string[];
  exitCode: number | null;
  termination: ProcessExecution["termination"];
  outputSha256: string;
  policy: "all_executed_killed";
}

export interface QualityVerifiedMutationEvidence extends QualityMutationCommandEvidence {
  status: "verified";
  exitCode: 0;
  termination: "exit";
  processed: number;
  killed: number;
  survived: number;
  uncovered: number;
  score: number;
}

export interface QualityFailedMutationEvidence extends QualityMutationCommandEvidence {
  status: "failed";
  processed: number | null;
  killed: number | null;
  survived: number | null;
  uncovered: number | null;
  score: number | null;
  reason: string;
}

export type QualityMutationEvidence = QualityVerifiedMutationEvidence | QualityFailedMutationEvidence;

export type QualityWheelResult =
  | {
      applicable: null;
      status: "not_run";
      reason: string;
    }
  | {
      applicable: false;
      status: "not_applicable";
      reason: string;
    }
  | {
      applicable: true;
      status: "verified";
      reason: string;
      artifact?: string;
      sha256?: string;
      imports?: string[];
      provenanceSha256?: string;
      smokeSha256?: string;
    }
  | {
      applicable: true;
      status: "failed";
      reason: string;
    };

export interface QualityVerifyEvidence {
  coverage: QualityCoverageEvidence;
  crapper: QualityMetricEvidence;
  dryer: QualityMetricEvidence;
  wheel: QualityWheelResult;
}

export interface QualityFullEvidence extends QualityVerifyEvidence {
  mutation: QualityVerifiedMutationEvidence;
}

export interface QualityPendingEvidence {
  coverage: QualityCoverageEvidence | null;
  crapper: QualityMetricEvidence | null;
  dryer: QualityMetricEvidence | null;
  mutation: QualityMutationEvidence | null;
  wheel: QualityWheelResult;
}

export interface QualityWheelNotRun {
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
  coverage: QualityCoverageEvidence | null;
  crapper: QualityMetricEvidence | null;
  dryer: QualityMetricEvidence | null;
  mutation: QualityMutationEvidence | null;
  wheel: QualityWheelResult;
  failure?: string;
}

export interface QualityRepository {
  reserve(run: QualityRun, ownerAlive?: (pid: number, ownerId?: string) => boolean): void;
  finish(run: QualityRun): void;
  latest(projectId: string, level: QualityLevel, taskId?: string): QualityRun | undefined;
}

export interface QualityFailureReport {
  error: unknown;
  rejectedCommandIndex: number | undefined;
  lastOutput: string | undefined;
}

export interface QualityServiceOptions {
  project: ProjectIdentity;
  repository: QualityRepository;
  profile: QualityProfile;
  executor: ProcessExecutorContract;
  activeContext: () => QualityContext;
  fingerprint: () => Promise<string>;
  runId?: () => string;
  onFailed?: (run: QualityRun, failure: QualityFailureReport) => Promise<void>;
  now?: () => string;
  ownerId?: string;
  ownerPid?: number;
  ownerAlive?: (pid: number, ownerId?: string) => boolean;
  timeoutMs?: number;
}

const VERIFY_STEPS: ReadonlyArray<Pick<QualityCommand, "kind" | "tool">> = [
  { kind: "tool", tool: "python" },
  { kind: "tool", tool: "ruff" },
  { kind: "tool", tool: "mypy" },
  { kind: "tool", tool: "pytest" },
  { kind: "tool", tool: "coverage" },
  { kind: "tool", tool: "crapper" },
  { kind: "tool", tool: "dryer" },
  { kind: "check", tool: "ruff-check" },
  { kind: "check", tool: "ruff-format" },
  { kind: "check", tool: "mypy" },
  { kind: "check", tool: "pytest-coverage" },
  { kind: "check", tool: "coverage-lcov" },
  { kind: "check", tool: "coverage-validate" },
  { kind: "check", tool: "crapper" },
  { kind: "check", tool: "dryer" },
  { kind: "check", tool: "wheel-applicability" },
];

const FULL_STEPS: ReadonlyArray<Pick<QualityCommand, "kind" | "tool">> = [
  ...VERIFY_STEPS.slice(0, 7),
  { kind: "tool", tool: "mutator" },
  ...VERIFY_STEPS.slice(7, 15),
  { kind: "check", tool: "mutator" },
  ...VERIFY_STEPS.slice(15),
];

function invalidQuality(
  code: "INVALID_QUALITY_PLAN" | "INVALID_FAST_RECEIPT" | "INVALID_VERIFY_RECEIPT" | "INVALID_FULL_RECEIPT",
  message: string,
): never {
  throw new WorkflowError(code, message);
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function assertSuccessfulCommand(record: QualityCommandRecord, level: QualityLevel): void {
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
    invalidQuality(
      level === "fast" ? "INVALID_FAST_RECEIPT" : level === "full" ? "INVALID_FULL_RECEIPT" : "INVALID_VERIFY_RECEIPT",
      `${level.toUpperCase()} command evidence is invalid: ${record.tool}`,
    );
  }
}

function validHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function assertVerifySteps(
  commands: readonly QualityCommandRecord[],
  wheel: QualityWheelResult,
  level: "verify" | "full",
): void {
  const expected = [
    ...(level === "full" ? FULL_STEPS : VERIFY_STEPS),
    ...(wheel.applicable === true && wheel.status === "verified"
      ? [
          { kind: "check" as const, tool: "wheel-build" },
          { kind: "check" as const, tool: "wheel-inspect" },
          { kind: "check" as const, tool: "wheel-install" },
          { kind: "check" as const, tool: "wheel-import-provenance" },
          { kind: "check" as const, tool: "wheel-test-toolchain" },
          { kind: "check" as const, tool: "wheel-smoke" },
        ]
      : []),
  ];
  if (
    commands.length !== expected.length ||
    expected.some(({ kind, tool }, index) => commands[index]?.kind !== kind || commands[index]?.tool !== tool)
  ) {
    invalidQuality(
      level === "full" ? "INVALID_FULL_RECEIPT" : "INVALID_VERIFY_RECEIPT",
      `${level.toUpperCase()} command journal is incomplete or reordered`,
    );
  }
}

function assertVerifyEvidence(run: QualityRun): void {
  const code = run.level === "full" ? "INVALID_FULL_RECEIPT" : "INVALID_VERIFY_RECEIPT";
  const label = run.level.toUpperCase();
  const coverage = run.coverage;
  if (
    coverage?.status !== "verified" ||
    coverage.runId !== run.id ||
    coverage.fingerprint !== run.fingerprint ||
    coverage.artifact.length === 0 ||
    coverage.artifact.startsWith("/") ||
    coverage.artifact.split("/").includes("..") ||
    !validHash(coverage.sha256) ||
    coverage.sources.length === 0 ||
    !coverage.sources.every((source) => run.sources.includes(source)) ||
    !Number.isSafeInteger(coverage.sourceRecords) ||
    coverage.sourceRecords !== coverage.sources.length ||
    !Number.isSafeInteger(coverage.lineRecords) ||
    coverage.lineRecords <= 0 ||
    run.crapper?.status !== "passed" ||
    run.crapper.threshold !== 10 ||
    !validHash(run.crapper.outputSha256) ||
    run.dryer?.status !== "passed" ||
    run.dryer.threshold !== 0.8 ||
    !validHash(run.dryer.outputSha256)
  ) {
    invalidQuality(code, `Successful ${label} receipt has invalid quality evidence`);
  }
  if (run.wheel.status === "not_applicable") {
    if (run.wheel.applicable !== false || run.wheel.reason.length === 0) {
      invalidQuality(code, `${label} wheel applicability evidence is invalid`);
    }
  } else if (run.wheel.status === "verified") {
    if (
      run.wheel.applicable !== true ||
      run.wheel.reason.length === 0 ||
      typeof run.wheel.artifact !== "string" ||
      run.wheel.artifact.length === 0 ||
      !validHash(run.wheel.sha256) ||
      !Array.isArray(run.wheel.imports) ||
      run.wheel.imports.length === 0 ||
      !run.wheel.imports.every((name) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) ||
      !validHash(run.wheel.provenanceSha256) ||
      !validHash(run.wheel.smokeSha256)
    ) {
      invalidQuality(code, `${label} wheel verification evidence is invalid`);
    }
  } else {
    invalidQuality(code, `Successful ${label} receipt has no valid wheel outcome`);
  }
  if (run.level === "full") assertMutationEvidence(run);
  else if (run.mutation !== null) invalidQuality("INVALID_VERIFY_RECEIPT", "VERIFY receipt has mutation evidence");
  assertVerifySteps(run.commands, run.wheel, run.level as "verify" | "full");
}

function assertMutationEvidence(run: QualityRun): void {
  const mutation = run.mutation;
  const coverage = run.coverage;
  const command = run.commands.find(({ kind, tool }) => kind === "check" && tool === "mutator");
  if (
    mutation?.status !== "verified" ||
    mutation.runId !== run.id ||
    mutation.coverageRunId !== run.id ||
    mutation.coverageSha256 !== coverage?.sha256 ||
    command === undefined ||
    !sameStrings(mutation.command, command.command) ||
    mutation.exitCode !== 0 ||
    mutation.exitCode !== command.exitCode ||
    mutation.termination !== "exit" ||
    mutation.termination !== command.termination ||
    mutation.outputSha256 !== command.outputSha256 ||
    !validHash(mutation.outputSha256) ||
    !Number.isSafeInteger(mutation.processed) ||
    mutation.processed <= 0 ||
    !Number.isSafeInteger(mutation.killed) ||
    !Number.isSafeInteger(mutation.survived) ||
    !Number.isSafeInteger(mutation.uncovered) ||
    mutation.killed < 0 ||
    mutation.survived !== 0 ||
    mutation.uncovered < 0 ||
    mutation.processed !== mutation.killed + mutation.survived ||
    mutation.score !== mutation.killed / mutation.processed ||
    mutation.policy !== "all_executed_killed"
  ) {
    invalidQuality("INVALID_FULL_RECEIPT", "Successful FULL receipt has invalid Mutation Evidence");
  }
}

export function assertQualityRunIntegrity(run: QualityRun): void {
  if (run.status !== "passed") return;
  if (
    run.completedAt === null ||
    run.failure !== undefined ||
    run.sources.length === 0 ||
    run.tests.length === 0 ||
    run.commands.length === 0
  ) {
    invalidQuality(
      run.level === "fast"
        ? "INVALID_FAST_RECEIPT"
        : run.level === "full"
          ? "INVALID_FULL_RECEIPT"
          : "INVALID_VERIFY_RECEIPT",
      `Successful ${run.level.toUpperCase()} receipt is incomplete`,
    );
  }
  if (run.level === "fast") {
    if (
      run.coverage !== null ||
      run.crapper !== null ||
      run.dryer !== null ||
      run.mutation !== null ||
      run.wheel.applicable !== null ||
      run.wheel.status !== "not_run"
    ) {
      invalidQuality("INVALID_FAST_RECEIPT", "Successful FAST receipt has unexpected VERIFY evidence");
    }
  } else {
    assertVerifyEvidence(run);
  }
  for (const command of run.commands) {
    assertSuccessfulCommand(command, run.level);
    assertQualityTests(command, run);
  }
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

function matchesCommand(expected: QualityCommand, actual: QualityCommandRecord | undefined): boolean {
  return (
    expected.kind === actual?.kind && expected.tool === actual.tool && sameStrings(expected.command, actual.command)
  );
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
  for (const [index, expected] of plan.commands.entries()) {
    if (!matchesCommand(expected, run.commands[index])) {
      invalidQuality("INVALID_FAST_RECEIPT", `FAST command journal differs at step ${index + 1}`);
    }
  }
}

function sameContext(left: QualityContext, right: QualityContext, level: QualityLevel): void {
  if (left.taskId !== right.taskId)
    throw new WorkflowError("QUALITY_TASK_CHANGED", `The active task changed during ${level.toUpperCase()}`);
  if (
    left.approvalRevisionId !== right.approvalRevisionId ||
    left.specSha256 !== right.specSha256 ||
    left.planSha256 !== right.planSha256
  ) {
    throw new WorkflowError("QUALITY_APPROVAL_CHANGED", `The Approval Revision changed during ${level.toUpperCase()}`);
  }
}

function testCheck(command: Pick<QualityCommand, "kind" | "tool">): boolean {
  return command.kind === "check" && ["pytest", "pytest-coverage", "wheel-smoke"].includes(command.tool);
}

function assertQualityTests(command: QualityCommandRecord, run: QualityRun): void {
  if (testCheck(command)) assertTestResult(command, qualityTestBinding(run), undefined, "green", run.tests);
}

function qualityTestBinding(run: QualityRun): TestRunBinding {
  return {
    projectId: run.projectId,
    taskId: run.taskId,
    approvalRevisionId: run.approvalRevisionId,
    runId: run.id,
    fingerprint: run.fingerprint,
  };
}

function matchedOutput(result: ProcessExecution, pattern: RegExp): string | undefined {
  for (const stream of [result.stdout, result.stderr]) {
    const match = stream.match(pattern)?.[0];
    if (match && Buffer.byteLength(match) <= 4_000) return match;
  }
  return undefined;
}

type QualityProgress = (step: Pick<QualityCommand, "kind" | "tool">) => Promise<void>;

export class CommandJournal {
  readonly #executor: ProcessExecutorContract;
  readonly #cwd: string;
  readonly #timeoutMs: number;
  readonly #signal: AbortSignal | undefined;
  readonly #entries: QualityCommandRecord[] = [];
  readonly #onStep: QualityProgress | undefined;
  #rejectedCommandIndex: number | undefined;
  #lastExecution: ProcessExecution | undefined;
  #ownerId: string | undefined;
  #testRun: TestRunBinding | undefined;
  #requiredTests: readonly string[] = [];

  constructor(
    executor: ProcessExecutorContract,
    cwd: string,
    timeoutMs: number,
    signal?: AbortSignal,
    onStep?: QualityProgress,
  ) {
    this.#executor = executor;
    this.#cwd = cwd;
    this.#timeoutMs = timeoutMs;
    this.#signal = signal;
    this.#onStep = onStep;
  }

  bindTests(binding: TestRunBinding, tests: readonly string[], ownerId?: string): void {
    this.#ownerId = ownerId;
    this.#testRun = binding;
    this.#requiredTests = tests;
  }

  snapshot(): QualityCommandRecord[] {
    return this.#entries.map((entry) => ({ ...entry, command: [...entry.command] }));
  }

  failureReport(error: unknown): QualityFailureReport {
    const result = this.#lastExecution;
    const lastOutput = result && ([result.stdout, result.stderr].filter(Boolean).join("\n") || result.outputExcerpt);
    return { error, rejectedCommandIndex: this.#rejectedCommandIndex, lastOutput };
  }

  /** Attribute a semantic validation failure to the command that produced its input. */
  validateLast<T>(validate: () => T): T {
    try {
      return validate();
    } catch (error) {
      this.#rejectedCommandIndex = this.#entries.length - 1;
      throw error;
    }
  }

  assertActive(): void {
    this.#signal?.throwIfAborted();
  }

  async run(command: QualityCommand, options: QualityCommandOptions = {}): Promise<ProcessExecution> {
    this.assertActive();
    await this.#onStep?.({ kind: command.kind, tool: command.tool });
    this.assertActive();
    const result = await this.#executor.execute(command.command, this.#executionOptions(command, options));
    this.#lastExecution = result;
    const evidence = options.evidencePattern && matchedOutput(result, options.evidencePattern);
    this.#entries.push({
      kind: command.kind,
      tool: command.tool,
      command: [...result.command],
      exitCode: result.exitCode,
      signal: result.signal,
      termination: result.termination,
      outputSha256: result.outputSha256,
      outputExcerpt: evidence ?? result.outputExcerpt,
      durationMs: result.durationMs,
      ...(result.testEvidence === undefined ? {} : { testEvidence: result.testEvidence }),
    });
    if (result.termination === "timeout") {
      throw new WorkflowError("QUALITY_COMMAND_TIMEOUT", `Quality command timed out: ${command.tool}`);
    }
    if (result.termination === "cancelled") {
      throw new WorkflowError("QUALITY_COMMAND_CANCELLED", `Quality command was cancelled: ${command.tool}`);
    }
    if (!options.allowFailure && (result.termination !== "exit" || result.exitCode !== 0)) {
      const code = command.kind === "tool" ? "MISSING_QUALITY_TOOL" : "QUALITY_CHECK_FAILED";
      throw new WorkflowError(code, `${command.tool} failed`, {
        termination: result.termination,
        exitCode: result.exitCode,
      });
    }
    this.assertActive();
    this.validateLast(() => {
      if (options.evidencePattern && evidence === undefined) {
        throw new WorkflowError("INVALID_QUALITY_TOOL_OUTPUT", `${command.tool} returned no bounded output evidence`);
      }
      this.#assertTests(command, result);
    });
    return result;
  }
  #executionOptions(command: QualityCommand, options: QualityCommandOptions): ProcessExecutionOptions {
    return {
      cwd: options.cwd ?? this.#cwd,
      timeoutMs: this.#timeoutMs,
      ...(this.#testRun === undefined ? {} : { testRun: this.#testRun }),
      originalCommand: command.command,
      ...(this.#ownerId === undefined ? {} : { ownerId: this.#ownerId }),
      ...(options.testInventory === undefined ? {} : { testInventory: options.testInventory }),
      ...(this.#signal === undefined ? {} : { signal: this.#signal }),
      ...(options.env === undefined ? {} : { env: options.env }),
    };
  }

  #assertTests(command: QualityCommand, result: ProcessExecution): void {
    if (!testCheck(command)) return;
    if (!this.#testRun) throw new WorkflowError("INVALID_TEST_EVIDENCE", "Quality test binding is required");
    assertTestResult(result, this.#testRun, undefined, "green", this.#requiredTests);
  }
}

export class QualityService {
  readonly #options: Required<
    Omit<QualityServiceOptions, "runId" | "now" | "ownerId" | "ownerPid" | "ownerAlive" | "timeoutMs" | "onFailed">
  > &
    Pick<Required<QualityServiceOptions>, "runId" | "now" | "ownerId" | "ownerPid" | "ownerAlive" | "timeoutMs"> &
    Pick<QualityServiceOptions, "onFailed">;

  constructor(options: QualityServiceOptions) {
    this.#options = {
      ...options,
      runId: options.runId ?? randomUUID,
      now: options.now ?? (() => new Date().toISOString()),
      ownerId: options.ownerId ?? operationOwnerId(),
      ownerPid: options.ownerPid ?? process.pid,
      ownerAlive: options.ownerAlive ?? operationMayExecute,
      timeoutMs: options.timeoutMs ?? 120_000,
    };
  }

  async runFast(signal?: AbortSignal, onStep?: QualityProgress): Promise<QualityRun> {
    const journal = new CommandJournal(
      this.#options.executor,
      this.#options.project.root,
      this.#options.timeoutMs,
      signal,
      onStep,
    );
    journal.assertActive();
    const context = this.#options.activeContext();
    const before = await this.#options.fingerprint();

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
      coverage: null,
      crapper: null,
      dryer: null,
      mutation: null,
      wheel: { applicable: null, status: "not_run", reason: "FAST does not run wheel verification" },
    };
    journal.assertActive();
    this.#options.repository.reserve(run, this.#options.ownerAlive);
    try {
      const plan = await this.#options.profile.prepareFast();
      assertFastPlan(plan);
      this.#options.profile.assertFastPlan(plan);
      run = { ...run, sources: [...plan.sources], tests: [...plan.tests] };
      journal.bindTests(qualityTestBinding(run), plan.tests, run.ownerId);
      for (const command of plan.commands) {
        await journal.run(command);
        journal.validateLast(() => this.#options.profile.assertFastEvidence(plan, journal.snapshot()));
      }
      const afterContext = this.#options.activeContext();
      sameContext(context, afterContext, "fast");
      const after = await this.#options.fingerprint();
      if (before !== after) throw new WorkflowError("QUALITY_FINGERPRINT_CHANGED", "The worktree changed during FAST");
      run = {
        ...run,
        status: "passed",
        completedAt: this.#options.now(),
        commands: journal.snapshot(),
      };
      assertFastReceipt(plan, run);
      journal.assertActive();
      this.#options.repository.finish(run);
      return run;
    } catch (error) {
      return await this.#fail(run, journal, error);
    }
  }

  async validatePrevious(run: QualityRun): Promise<void> {
    if (run.projectId !== this.#options.project.id)
      throw new WorkflowError("QUALITY_PROJECT_CHANGED", "Previous Quality evidence belongs to another project");
    if (run.level === "fast") await this.#readyFast(run);
    else if (run.level === "verify") await this.#readyExtended("verify", run);
    else throw new WorkflowError("INVALID_QUALITY_LEVEL", "Previous Review evidence must be FAST or VERIFY");
  }

  async readyFast(): Promise<QualityRun> {
    return await this.#readyFast();
  }

  async #readyFast(receipt?: QualityRun): Promise<QualityRun> {
    const context = this.#options.activeContext();
    const latest = receipt ?? this.#options.repository.latest(this.#options.project.id, "fast");
    if (latest === undefined) throw new WorkflowError("NO_FAST_RECEIPT", "Run /gate fast first");
    if (latest.status !== "passed") throw new WorkflowError("FAILED_FAST_RECEIPT", "The latest FAST gate did not pass");
    assertQualityRunIntegrity(latest);
    try {
      sameContext(
        context,
        {
          taskId: latest.taskId,
          approvalRevisionId: latest.approvalRevisionId,
          specSha256: latest.specSha256,
          planSha256: latest.planSha256,
        },
        "fast",
      );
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

  async runVerify(signal?: AbortSignal, onStep?: QualityProgress): Promise<QualityRun> {
    return await this.#runExtended("verify", signal, onStep);
  }

  async runFull(signal?: AbortSignal, onStep?: QualityProgress): Promise<QualityRun> {
    return await this.#runExtended("full", signal, onStep);
  }

  async #runExtended(level: "verify" | "full", signal?: AbortSignal, onStep?: QualityProgress): Promise<QualityRun> {
    const journal = new CommandJournal(
      this.#options.executor,
      this.#options.project.root,
      this.#options.timeoutMs,
      signal,
      onStep,
    );
    journal.assertActive();
    const { preparePlan, validateEvidence } = this.#extendedProfile(level);
    const context = this.#options.activeContext();
    const before = await this.#options.fingerprint();

    let run: QualityRun = {
      id: this.#options.runId(),
      projectId: this.#options.project.id,
      taskId: context.taskId,
      approvalRevisionId: context.approvalRevisionId,
      specSha256: context.specSha256,
      planSha256: context.planSha256,
      level,
      ownerId: this.#options.ownerId,
      ownerPid: this.#options.ownerPid,
      status: "pending",
      fingerprint: before,
      startedAt: this.#options.now(),
      completedAt: null,
      commands: [],
      sources: [],
      tests: [],
      coverage: null,
      crapper: null,
      dryer: null,
      mutation: null,
      wheel: {
        applicable: null,
        status: "not_run",
        reason: `${level.toUpperCase()} has not evaluated wheel applicability`,
      },
    };
    journal.assertActive();
    this.#options.repository.reserve(run, this.#options.ownerAlive);
    let plan: QualityVerifyPlan | QualityFullPlan | undefined;
    try {
      plan = await preparePlan.call(this.#options.profile, qualityTestBinding(run));
      if (plan.sources.length === 0 || plan.tests.length === 0) {
        invalidQuality(
          "INVALID_QUALITY_PLAN",
          `${level.toUpperCase()} profile returned incomplete source or test targets`,
        );
      }
      run = { ...run, sources: [...plan.sources], tests: [...plan.tests] };
      journal.bindTests(qualityTestBinding(run), plan.tests, run.ownerId);
      const result =
        level === "full"
          ? await (plan as unknown as QualityFullPlan).executeFull(journal)
          : await (plan as QualityVerifyPlan).execute(journal);
      run = {
        ...run,
        commands: journal.snapshot(),
        coverage: result.coverage,
        crapper: result.crapper,
        dryer: result.dryer,
        mutation: "mutation" in result ? (result as QualityFullEvidence).mutation : null,
        wheel: result.wheel,
      };
      sameContext(context, this.#options.activeContext(), level);
      if (before !== (await this.#options.fingerprint())) {
        throw new WorkflowError("QUALITY_FINGERPRINT_CHANGED", `The worktree changed during ${level.toUpperCase()}`);
      }
      run = { ...run, status: "passed", completedAt: this.#options.now() };
      assertQualityRunIntegrity(run);
      await validateEvidence.call(this.#options.profile, plan, run);
      journal.assertActive();
      this.#options.repository.finish(run);
      return run;
    } catch (error) {
      return await this.#fail(run, journal, error, plan);
    }
  }

  #extendedProfile(level: "verify" | "full") {
    const prepare = level === "verify" ? this.#options.profile.prepareVerify : this.#options.profile.prepareFull;
    const assertEvidence =
      level === "verify" ? this.#options.profile.assertVerifyEvidence : this.#options.profile.assertFullEvidence;
    if (prepare === undefined || assertEvidence === undefined) {
      throw new WorkflowError(
        `${level.toUpperCase()}_NOT_SUPPORTED`,
        `The selected Quality profile does not implement ${level.toUpperCase()}`,
      );
    }
    const preparePlan = prepare as (
      this: QualityProfile,
      binding: QualityVerifyBinding,
    ) => Promise<QualityVerifyPlan | QualityFullPlan>;
    const validateEvidence = assertEvidence as (
      this: QualityProfile,
      plan: QualityVerifyPlan | QualityFullPlan,
      run: QualityRun,
    ) => void | Promise<void>;
    return { preparePlan, validateEvidence };
  }

  async #fail(
    run: QualityRun,
    journal: CommandJournal,
    error: unknown,
    plan?: QualityVerifyPlan | QualityFullPlan,
  ): Promise<never> {
    if (isProcessCleanupUnconfirmed(error)) throw error;
    const failed: QualityRun = {
      ...run,
      ...plan?.snapshot(),
      status: "failed",
      completedAt: this.#options.now(),
      commands: journal.snapshot(),
      failure: (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 1000),
    };
    try {
      this.#options.repository.finish(failed);
    } catch (finishError) {
      if (!(error instanceof WorkflowError && error.code === "QUALITY_RUN_SUPERSEDED")) throw finishError;
      throw error;
    }
    try {
      await this.#options.onFailed?.(failed, journal.failureReport(error));
    } catch {
      // Failure reporting cannot replace the operation error or alter the receipt.
    }
    throw error;
  }

  async readyVerify(): Promise<QualityRun> {
    return await this.#readyExtended("verify");
  }

  async readyFull(): Promise<QualityRun> {
    return await this.#readyExtended("full");
  }

  async #readyExtended(level: "verify" | "full", receipt?: QualityRun): Promise<QualityRun> {
    const prepare = level === "verify" ? this.#options.profile.prepareVerify : this.#options.profile.prepareFull;
    const assertEvidence =
      level === "verify" ? this.#options.profile.assertVerifyEvidence : this.#options.profile.assertFullEvidence;
    if (prepare === undefined || assertEvidence === undefined) {
      throw new WorkflowError(
        `${level.toUpperCase()}_NOT_SUPPORTED`,
        `The selected Quality profile does not implement ${level.toUpperCase()}`,
      );
    }
    const preparePlan = prepare as (
      this: QualityProfile,
      binding: QualityVerifyBinding,
    ) => Promise<QualityVerifyPlan | QualityFullPlan>;
    const validateEvidence = assertEvidence as (
      this: QualityProfile,
      plan: QualityVerifyPlan | QualityFullPlan,
      run: QualityRun,
    ) => void | Promise<void>;
    const context = this.#options.activeContext();
    const latest = receipt ?? this.#options.repository.latest(this.#options.project.id, level);
    if (latest === undefined) {
      throw new WorkflowError(`NO_${level.toUpperCase()}_RECEIPT`, `Run /gate ${level} first`);
    }
    if (latest.status !== "passed") {
      throw new WorkflowError(
        `FAILED_${level.toUpperCase()}_RECEIPT`,
        `The latest ${level.toUpperCase()} gate did not pass`,
      );
    }
    assertQualityRunIntegrity(latest);
    try {
      sameContext(
        context,
        {
          taskId: latest.taskId,
          approvalRevisionId: latest.approvalRevisionId,
          specSha256: latest.specSha256,
          planSha256: latest.planSha256,
        },
        level,
      );
    } catch (error) {
      throw new WorkflowError(
        `STALE_${level.toUpperCase()}_RECEIPT`,
        `Task or Approval changed after ${level.toUpperCase()}`,
        undefined,
        error,
      );
    }
    if (latest.fingerprint !== (await this.#options.fingerprint())) {
      throw new WorkflowError(
        `STALE_${level.toUpperCase()}_RECEIPT`,
        `The worktree changed after ${level.toUpperCase()}`,
      );
    }
    const plan = await preparePlan.call(this.#options.profile, {
      ...qualityTestBinding(latest),
    });
    if (!sameStrings(plan.sources, latest.sources) || !sameStrings(plan.tests, latest.tests)) {
      invalidQuality(
        level === "full" ? "INVALID_FULL_RECEIPT" : "INVALID_VERIFY_RECEIPT",
        `${level.toUpperCase()} receipt targets differ from the current profile`,
      );
    }
    await validateEvidence.call(this.#options.profile, plan, latest);
    return latest;
  }
}
