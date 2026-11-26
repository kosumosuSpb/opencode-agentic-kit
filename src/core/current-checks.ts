import { randomUUID } from "node:crypto";
import { operationOwnerId } from "../process-owner.ts";
import { isProcessCleanupUnconfirmed, WorkflowError } from "./errors.ts";
import type { ProjectIdentity } from "./project.ts";
import {
  assertTddPlanEvidence,
  type ProcessExecution,
  type ProcessExecutorContract,
  type TddEvidenceView,
  type TddPlanContract,
} from "./tdd.ts";
import { assertTestResult, type TestRunBinding } from "./test-evidence.ts";

type CheckResult = Omit<ProcessExecution, "stdout" | "stderr">;

export function currentCheckResult(
  result: CheckResult & Partial<Pick<ProcessExecution, "stdout" | "stderr">>,
): CheckResult {
  const { stdout: _stdout, stderr: _stderr, ...evidence } = result;
  return { ...evidence, outputExcerpt: evidence.outputExcerpt.slice(-4000) };
}

export interface CurrentCheck {
  binding: TestRunBinding;
  ownerPid: number;
  ownerId?: string;
  originalCommand: string[];
  status: "pending" | "passed" | "failed";
  result: CheckResult | null;
  failure: string | null;
}

export interface CurrentCheckRepository {
  history(taskId: string, approvalRevisionId: string): CurrentCheck[];
  reserve(check: CurrentCheck, guard: () => void): void;
  finish(check: CurrentCheck, guard: () => void): void;
}

export interface CurrentProof {
  binding: TestRunBinding;
  result: CheckResult;
}

interface Options {
  project: ProjectIdentity;
  repository: CurrentCheckRepository;
  executor: ProcessExecutorContract;
  resolveCommand: (command: readonly string[]) => Promise<string[]>;
  contract: () => TddPlanContract;
  /** Must validate historical completeness on every call. */
  tddEvidence: () => TddEvidenceView;
  fingerprint: () => Promise<string>;
}

type Requirement = { command: string[]; testIds: string[] };

function requirements(contract: TddPlanContract): Requirement[] {
  const commands = new Map<string, Requirement>();
  for (const cycle of contract.cycles) {
    for (const command of [cycle.feature, cycle.regression]) {
      const key = JSON.stringify(command);
      const requirement = commands.get(key) ?? { command, testIds: [] };
      if (!requirement.testIds.includes(cycle.expectedRed.testId)) requirement.testIds.push(cycle.expectedRed.testId);
      commands.set(key, requirement);
    }
  }
  return [...commands.values()];
}

function assertProof(proof: CurrentProof, requirement: Requirement): void {
  if (JSON.stringify(proof.result.testEvidence?.originalCommand) !== JSON.stringify(requirement.command))
    throw new WorkflowError("INVALID_CURRENT_CHECK", "Current evidence command differs from the approved command");
  for (const testId of requirement.testIds)
    assertTestResult(proof.result, proof.binding, { testId, reason: "current approved test" }, "green");
}

export function assertCurrentProofs(proofs: CurrentProof[], contract: TddPlanContract, fingerprint: string): void {
  for (const proof of proofs) {
    const binding = proof.binding;
    if (
      binding.projectId !== contract.projectId ||
      binding.taskId !== contract.taskId ||
      binding.approvalRevisionId !== contract.approvalRevisionId ||
      binding.fingerprint !== fingerprint
    )
      throw new WorkflowError("INVALID_CURRENT_CHECK", "Current evidence binding changed");
  }
  for (const requirement of requirements(contract)) {
    const proof = proofs.find(
      (item) => JSON.stringify(item.result.testEvidence?.originalCommand) === JSON.stringify(requirement.command),
    );
    if (!proof)
      throw new WorkflowError(
        "CURRENT_CHECK_REQUIRED",
        `Missing current approved command: ${JSON.stringify(requirement.command)}; run /review or /finalize`,
      );
    assertProof(proof, requirement);
  }
}

/** Owns current-state checks; immutable TDD operations remain historical development proof. */
export class CurrentCheckService {
  readonly #options: Options;
  constructor(options: Options) {
    this.#options = options;
  }

  ready(fingerprint: string): CurrentProof[] {
    const contract = this.#options.contract();
    const tdd = this.#history();
    return requirements(contract).map((requirement) => {
      const proof = this.#find(requirement, contract, tdd, fingerprint);
      if (!proof)
        throw new WorkflowError(
          "CURRENT_CHECK_REQUIRED",
          `Run /review or /finalize to refresh approved tests: ${JSON.stringify(requirement.command)}`,
        );
      return proof;
    });
  }

  async ensure(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const contract = this.#options.contract();
    const tdd = this.#history();
    const fingerprint = await this.#options.fingerprint();
    for (const requirement of requirements(contract)) {
      signal?.throwIfAborted();
      if (!this.#find(requirement, contract, tdd, fingerprint))
        await this.#record(requirement, contract, fingerprint, signal);
    }
    await this.#assertCurrent(contract, fingerprint);
    signal?.throwIfAborted();
    this.ready(fingerprint);
  }

  #find(
    requirement: Requirement,
    contract: TddPlanContract,
    tdd: TddEvidenceView,
    fingerprint: string,
  ): CurrentProof | undefined {
    const checks = this.#options.repository.history(contract.taskId, contract.approvalRevisionId);
    const latest = checks.findLast(
      (check) =>
        check.binding.fingerprint === fingerprint &&
        JSON.stringify(check.originalCommand) === JSON.stringify(requirement.command),
    );
    if (latest) {
      this.#assertCheckBinding(latest, contract);
      if (latest.status !== "passed" || !latest.result || latest.failure !== null) return undefined;
      const proof = { binding: latest.binding, result: latest.result };
      assertProof(proof, requirement);
      return proof;
    }
    return tdd.completed
      .toReversed()
      .map((operation) => this.#historicalProof(operation, requirement, fingerprint))
      .find((proof) => proof !== undefined);
  }

  #historicalProof(
    operation: TddEvidenceView["completed"][number],
    requirement: Requirement,
    fingerprint: string,
  ): CurrentProof | undefined {
    if (operation.stage === "red" || operation.fingerprintAfter !== fingerprint || !operation.result) return undefined;
    const evidence = operation.result.testEvidence;
    if (!evidence || JSON.stringify(evidence.originalCommand) !== JSON.stringify(requirement.command)) return undefined;
    const passed = new Set(evidence.report.tests.filter((test) => test.status === "passed").map((test) => test.id));
    if (!requirement.testIds.every((id) => passed.has(id))) return undefined;
    const proof = { binding: evidence.binding, result: operation.result };
    assertProof(proof, requirement);
    return proof;
  }

  #history(): TddEvidenceView {
    const view = this.#options.tddEvidence();
    assertTddPlanEvidence(view, this.#options.contract());
    return view;
  }

  #assertCheckBinding(check: CurrentCheck, contract: TddPlanContract): void {
    if (
      check.binding.projectId !== contract.projectId ||
      check.binding.taskId !== contract.taskId ||
      check.binding.approvalRevisionId !== contract.approvalRevisionId
    )
      throw new WorkflowError(
        "INVALID_CURRENT_CHECK",
        "Current check belongs to another project, task or Approval Revision",
      );
  }

  #assertContract(contract: TddPlanContract): void {
    if (JSON.stringify(this.#options.contract()) !== JSON.stringify(contract))
      throw new WorkflowError("STALE_CURRENT_CHECK", "Task or Approval changed during current checks");
    this.#history();
  }

  async #assertCurrent(contract: TddPlanContract, fingerprint: string): Promise<void> {
    if ((await this.#options.fingerprint()) !== fingerprint)
      throw new WorkflowError("STALE_CURRENT_CHECK", "Workflow fingerprint changed during current checks");
    this.#assertContract(contract);
  }

  async #record(
    requirement: Requirement,
    contract: TddPlanContract,
    fingerprint: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const command = await this.#options.resolveCommand(requirement.command);
    await this.#assertCurrent(contract, fingerprint);
    const ownerId = operationOwnerId();
    const check: CurrentCheck = {
      binding: {
        projectId: contract.projectId,
        taskId: contract.taskId,
        approvalRevisionId: contract.approvalRevisionId,
        runId: randomUUID(),
        fingerprint,
      },
      ownerPid: process.pid,
      ownerId,
      originalCommand: requirement.command,
      status: "pending",
      result: null,
      failure: null,
    };
    signal?.throwIfAborted();
    this.#options.repository.reserve(check, () => this.#assertContract(contract));
    try {
      const result = await this.#options.executor.execute(command, {
        cwd: this.#options.project.root,
        timeoutMs: 120_000,
        signal,
        ownerId,
        testRun: check.binding,
        originalCommand: requirement.command,
      });
      check.result = currentCheckResult(result);
      signal?.throwIfAborted();
      assertProof({ binding: check.binding, result }, requirement);
      await this.#assertCurrent(contract, fingerprint);
      check.status = "passed";
      this.#options.repository.finish(check, () => {
        this.#assertContract(contract);
        signal?.throwIfAborted();
      });
    } catch (error) {
      if (isProcessCleanupUnconfirmed(error)) throw error;
      check.status = "failed";
      check.failure = error instanceof Error ? error.message : String(error);
      this.#options.repository.finish(check, () => {});
      throw error;
    }
  }
}
