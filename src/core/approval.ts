import { randomUUID } from "node:crypto";
import type { ApprovalFiles } from "../infrastructure/approval-files.ts";
import { operationOwnerId, processIsAlive } from "../process-owner.ts";
import { acceptanceCriterionIds, approvedPlanCycles } from "./design-contract.ts";
import {
  type DesignBinding,
  type DesignHashes,
  designBinding,
  designSnapshot,
  draftsChanged,
  sha256,
} from "./design-validation.ts";
import { WorkflowError } from "./errors.ts";
import type { ActiveTaskContext, TaskService } from "./tasks.ts";

const RUNTIME_OWNER = operationOwnerId();

export type ApprovalRevisionStatus = "pending" | "current" | "superseded" | "aborted";

export interface ApprovalDraft extends DesignHashes {
  id: string;
  taskId: string;
  specContent: string;
  planContent: string;
  specSha256: string;
  planSha256: string;
  approvedAt: string;
  ownerId: string;
  ownerPid: number;
  replace: boolean;
  previousRevisionId: string | null;
}

export interface ApprovalRevision {
  id: string;
  taskId: string;
  sequence: number;
  specContent: string;
  planContent: string;
  specSha256: string;
  planSha256: string;
  approvedAt: string;
  ownerId: string;
  ownerPid: number;
  previousRevisionId: string | null;
  status: ApprovalRevisionStatus;
}

export interface ApprovalRepository {
  hasDesignPass(binding: DesignBinding): boolean;
  currentApproval(taskId: string): ApprovalRevision | undefined;
  pendingApproval(taskId: string): ApprovalRevision | undefined;
  approvalRevision(taskId: string, revisionId: string): ApprovalRevision | undefined;
  beginApproval(
    draft: ApprovalDraft,
    preflight: (current: ApprovalRevision | undefined) => void,
  ): { kind: "existing" | "pending"; revision: ApprovalRevision };
  claimApprovalRecovery(
    taskId: string,
    revisionId: string,
    expectedOwnerId: string,
    expectedOwnerPid: number,
    ownerId: string,
    ownerPid: number,
  ): ApprovalRevision | undefined;
  finalizeApproval(taskId: string, revisionId: string): ApprovalRevision;
  abortApproval(taskId: string, revisionId: string): void;
  approvalHistory(taskId: string): ApprovalRevision[];
}

export interface ApprovalOutcome {
  kind: "created" | "existing" | "replaced";
  revision: ApprovalRevision;
}

export interface ApprovalBaseline {
  taskId: string;
  revisionId: string;
  specSha256: string;
  planSha256: string;
}

export interface ApprovalServiceOptions {
  now?: () => string;
  revisionId?: () => string;
  ownerId?: string;
  ownerPid?: number;
  ownerAlive?: (pid: number, ownerId?: string) => boolean;
}

export function assertSnapshotIntegrity(snapshot: {
  id: string;
  specContent: string;
  planContent: string;
  specSha256: string;
  planSha256: string;
}): void {
  const specSha256 = sha256(snapshot.specContent);
  const planSha256 = sha256(snapshot.planContent);
  if (snapshot.specSha256 !== specSha256 || snapshot.planSha256 !== planSha256) {
    throw new WorkflowError("APPROVAL_REVISION_CORRUPT", "Approval snapshot hashes do not match stored content", {
      revisionId: snapshot.id,
      specMatches: snapshot.specSha256 === specSha256,
      planMatches: snapshot.planSha256 === planSha256,
    });
  }
}

export class ApprovalService {
  readonly #tasks: TaskService;
  readonly #repository: ApprovalRepository;
  readonly #files: ApprovalFiles;
  readonly #now: () => string;
  readonly #revisionId: () => string;
  readonly #ownerId: string;
  readonly #ownerPid: number;
  readonly #ownerAlive: (pid: number, ownerId?: string) => boolean;

  constructor(
    tasks: TaskService,
    repository: ApprovalRepository,
    files: ApprovalFiles,
    options: ApprovalServiceOptions = {},
  ) {
    this.#tasks = tasks;
    this.#repository = repository;
    this.#files = files;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#revisionId = options.revisionId ?? randomUUID;
    this.#ownerId = options.ownerId ?? RUNTIME_OWNER;
    this.#ownerPid = options.ownerPid ?? process.pid;
    this.#ownerAlive = options.ownerAlive ?? processIsAlive;
  }

  async prepare(options: { replace?: boolean } = {}): Promise<ApprovalDraft> {
    const target = this.#tasks.getActiveContext();
    const { spec, plan, ...snapshot } = designSnapshot(this.#files, target);
    return {
      id: this.#revisionId(),
      taskId: target.taskId,
      ...snapshot,
      previousRevisionId: this.#repository.currentApproval(target.taskId)?.id ?? null,
      approvedAt: this.#now(),
      ownerId: this.#ownerId,
      ownerPid: this.#ownerPid,
      replace: options.replace === true,
    };
  }

  async approve(options: { replace?: boolean } = {}): Promise<ApprovalOutcome> {
    return await this.approvePrepared(await this.prepare(options));
  }

  async approvePrepared(draft: ApprovalDraft): Promise<ApprovalOutcome> {
    const target = this.#tasks.getActiveContext();
    if (target.taskId !== draft.taskId) {
      throw new WorkflowError("APPROVAL_TASK_CHANGED", "The active task changed during human confirmation", {
        expected: draft.taskId,
        actual: target.taskId,
      });
    }
    assertSnapshotIntegrity(draft);
    const interrupted = this.#repository.pendingApproval(target.taskId);
    if (interrupted) {
      assertSnapshotIntegrity(interrupted);
      await this.#recoverRevision(target, this.#claimRecovery(interrupted));
    }
    let current: ApprovalRevision | undefined;
    const operation = this.#repository.beginApproval(draft, (reservedCurrent) => {
      this.#assertConfirmedDrafts(target, draft, reservedCurrent);
      current = reservedCurrent;
      if (current) {
        assertSnapshotIntegrity(current);
        this.#files.verifyPublished(target, current);
      } else this.#files.assertVacant(target);
    });
    assertSnapshotIntegrity(operation.revision);
    if (operation.kind === "existing") {
      return { kind: "existing", revision: operation.revision };
    }
    try {
      this.#files.publish(target, operation.revision, current);
    } catch (error) {
      return await this.#rollbackOwnOperation(target, operation.revision, error);
    }
    let revision: ApprovalRevision;
    try {
      revision = this.#repository.finalizeApproval(target.taskId, operation.revision.id);
    } catch (error) {
      return await this.#resolveFinalization(target, operation.revision, current, error);
    }
    assertSnapshotIntegrity(revision);
    try {
      this.#files.verifyPublished(target, revision);
    } catch (error) {
      throw new WorkflowError(
        "APPROVAL_COMMIT_INTEGRITY_FAILED",
        "Approval was committed but its published files could not be verified",
        { taskId: target.taskId, revisionId: revision.id },
        error,
      );
    }
    return this.#outcome(current, revision);
  }

  tddPlan() {
    const baseline = this.validateCurrent();
    const revision = this.#repository.currentApproval(baseline.taskId);
    if (!revision || revision.id !== baseline.revisionId)
      throw new WorkflowError("TDD_APPROVAL_CHANGED", "Approval Revision changed");
    return {
      cycles: approvedPlanCycles(revision.planContent),
      criteria: acceptanceCriterionIds(revision.specContent, "Spec"),
    };
  }

  tddCycle(cycleId: string) {
    const baseline = this.validateCurrent();
    const revision = this.#repository.currentApproval(baseline.taskId);
    if (!revision || revision.id !== baseline.revisionId)
      throw new WorkflowError("TDD_APPROVAL_CHANGED", "Approval Revision changed");
    const cycle = approvedPlanCycles(revision.planContent).find((item) => item.id === cycleId);
    if (!cycle) throw new WorkflowError("TDD_CYCLE_NOT_APPROVED", "Select a cycle from the approved Plan", { cycleId });
    return cycle;
  }

  validateCurrent(): ApprovalBaseline {
    const target = this.#tasks.getActiveContext();
    const pending = this.#repository.pendingApproval(target.taskId);
    if (pending) {
      throw new WorkflowError("APPROVAL_RECOVERY_REQUIRED", "An interrupted approval must be recovered first", {
        taskId: target.taskId,
        revisionId: pending.id,
      });
    }
    const revision = this.#repository.currentApproval(target.taskId);
    if (!revision) throw new WorkflowError("NO_APPROVAL", "The active task has no approved baseline");
    assertSnapshotIntegrity(revision);
    this.#files.verifyPublished(target, revision);
    return {
      taskId: target.taskId,
      revisionId: revision.id,
      specSha256: revision.specSha256,
      planSha256: revision.planSha256,
    };
  }

  history(): ApprovalRevision[] {
    const revisions = this.#repository.approvalHistory(this.#tasks.getActiveContext().taskId);
    for (const revision of revisions) assertSnapshotIntegrity(revision);
    return revisions;
  }

  async recover(): Promise<void> {
    const target = this.#tasks.getActiveContext();
    const pending = this.#repository.pendingApproval(target.taskId);
    if (!pending) return;
    assertSnapshotIntegrity(pending);
    await this.#recoverRevision(target, this.#claimRecovery(pending));
  }

  #claimRecovery(pending: ApprovalRevision): ApprovalRevision {
    if (pending.ownerId === this.#ownerId || this.#ownerAlive(pending.ownerPid, pending.ownerId)) {
      throw new WorkflowError("APPROVAL_IN_PROGRESS", "The pending approval owner is still active", {
        taskId: pending.taskId,
        revisionId: pending.id,
      });
    }
    const claimed = this.#repository.claimApprovalRecovery(
      pending.taskId,
      pending.id,
      pending.ownerId,
      pending.ownerPid,
      this.#ownerId,
      this.#ownerPid,
    );
    if (!claimed) {
      throw new WorkflowError("APPROVAL_IN_PROGRESS", "Another process claimed approval recovery", {
        taskId: pending.taskId,
        revisionId: pending.id,
      });
    }
    assertSnapshotIntegrity(claimed);
    return claimed;
  }

  async #recoverRevision(target: ActiveTaskContext, pending: ApprovalRevision): Promise<void> {
    assertSnapshotIntegrity(pending);
    const previous = pending.previousRevisionId === null ? undefined : this.#repository.currentApproval(pending.taskId);
    if (pending.previousRevisionId !== null && previous?.id !== pending.previousRevisionId) {
      throw new WorkflowError("APPROVAL_RECOVERY_CONFLICT", "Previous approval revision is unavailable", {
        taskId: pending.taskId,
        revisionId: pending.id,
      });
    }
    if (previous) assertSnapshotIntegrity(previous);
    this.#files.rollback(target, pending, previous);
    if (previous) this.#files.verifyPublished(target, previous);
    else this.#files.assertVacant(target);
    this.#repository.abortApproval(pending.taskId, pending.id);
  }

  #assertConfirmedDrafts(target: ActiveTaskContext, draft: ApprovalDraft, current?: ApprovalRevision): void {
    const snapshot = designSnapshot(this.#files, target);
    if (
      draftsChanged(snapshot, draft) ||
      snapshot.specContent !== draft.specContent ||
      snapshot.planContent !== draft.planContent
    ) {
      throw new WorkflowError(
        "APPROVAL_DRAFT_CHANGED",
        "Spec or Plan changed after human confirmation; run /approve again",
        { taskId: draft.taskId, revisionId: draft.id },
      );
    }
    if (current?.specSha256 === draft.specSha256 && current.planSha256 === draft.planSha256) return;
    this.#assertDesignPass(designBinding(target, current?.id ?? null, snapshot), draft.previousRevisionId);
  }

  #assertDesignPass(binding: DesignBinding, expectedRevision: string | null): void {
    if (binding.approvalRevisionId !== expectedRevision) {
      throw new WorkflowError("APPROVAL_REVISION_CHANGED", "Approval Revision changed; run /approve again");
    }
    if (!this.#repository.hasDesignPass(binding)) {
      throw new WorkflowError(
        "DESIGN_VALIDATION_REQUIRED",
        "The current drafts need a passing independent Design Validation. Continue /design.",
      );
    }
  }

  #outcome(current: ApprovalRevision | undefined, revision: ApprovalRevision): ApprovalOutcome {
    return { kind: current === undefined ? "created" : "replaced", revision };
  }

  async #resolveFinalization(
    target: ActiveTaskContext,
    operation: ApprovalRevision,
    previous: ApprovalRevision | undefined,
    finalizeError: unknown,
  ): Promise<ApprovalOutcome> {
    let persisted: ApprovalRevision | undefined;
    try {
      persisted = this.#repository.approvalRevision(target.taskId, operation.id);
    } catch (inspectionError) {
      throw new WorkflowError(
        "APPROVAL_FINALIZATION_AMBIGUOUS",
        "Approval finalization failed and persisted state could not be inspected",
        { taskId: target.taskId, revisionId: operation.id },
        { finalizeError, inspectionError },
      );
    }
    if (persisted?.status === "current") {
      assertSnapshotIntegrity(persisted);
      try {
        this.#files.verifyPublished(target, persisted);
      } catch (error) {
        throw new WorkflowError(
          "APPROVAL_COMMIT_INTEGRITY_FAILED",
          "Approval committed during finalization failure, but its files do not match",
          { taskId: target.taskId, revisionId: persisted.id },
          { finalizeError, error },
        );
      }
      return this.#outcome(previous, persisted);
    }
    if (persisted?.status === "pending") {
      return await this.#rollbackOwnOperation(target, persisted, finalizeError);
    }
    throw new WorkflowError(
      "APPROVAL_FINALIZATION_AMBIGUOUS",
      "Approval finalization failed with an unexpected persisted state",
      { taskId: target.taskId, revisionId: operation.id, status: persisted?.status ?? null },
      finalizeError,
    );
  }

  async #rollbackOwnOperation(
    target: ActiveTaskContext,
    operation: ApprovalRevision,
    operationError: unknown,
  ): Promise<never> {
    try {
      await this.#recoverRevision(target, operation);
    } catch (recoveryError) {
      if (recoveryError instanceof WorkflowError) throw recoveryError;
      throw new WorkflowError(
        "APPROVAL_RECOVERY_FAILED",
        "Approval failed and rollback could not complete",
        undefined,
        { operationError, recoveryError },
      );
    }
    throw operationError;
  }
}
