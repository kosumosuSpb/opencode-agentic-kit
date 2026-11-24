import { createHash, randomUUID } from "node:crypto";
import type { ApprovalFiles } from "../infrastructure/approval-files.ts";
import { WorkflowError } from "./errors.ts";
import type { ActiveTaskContext, TaskService } from "./tasks.ts";

export const APPROVED_STATUS = "**Статус:** APPROVED — утверждено человеком";

const STATUS = /^\*\*Статус:\*\*[^\n]*$/imu;
const PENDING_APPROVAL = /\bDRAFT\b|требу\p{L}*\s+утверждени\p{L}*|не\s+(?:явля\p{L}+\s+)?утвержд\p{L}*/iu;
const CRITERION_DEFINITION =
  /^[ \t]*(?:(?:#{1,6}|[-+*]|\d+[.)]|\|)[ \t]+)?(?:\[[ xX]\][ \t]+)?(?:\*\*|__|`)?(?<id>AC(?:[-_]?\d+))(?:(?:\*\*|__|`)[ \t]*[:–—|]|[ \t]*[:–—|][ \t]*(?:\*\*|__|`)?)/iu;
const CANONICAL_CRITERION = /^AC[1-9][0-9]{0,3}$/u;
const FENCE_OPEN = /^[ ]{0,3}(?<fence>`{3,}|~{3,})(?<info>.*)$/u;
const FENCE_CLOSE = /^[ ]{0,3}(?<fence>`{3,}|~{3,})[ \t]*$/u;
const RUNTIME_OWNER = randomUUID();

export type ApprovalRevisionStatus = "pending" | "current" | "superseded" | "aborted";

export interface ApprovalDraft {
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

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function assertSnapshotIntegrity(snapshot: {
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

export function acceptanceCriterionIds(text: string, label: string): string[] {
  const ids = new Set<string>();
  let activeFence: string | undefined;
  const lines = text.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (activeFence !== undefined) {
      const closing = FENCE_CLOSE.exec(line)?.groups?.fence;
      if (closing?.[0] === activeFence[0] && closing.length >= activeFence.length) activeFence = undefined;
      continue;
    }
    const opening = FENCE_OPEN.exec(line);
    const fence = opening?.groups?.fence;
    const info = opening?.groups?.info ?? "";
    if (fence !== undefined && (fence[0] !== "`" || !info.includes("`"))) {
      activeFence = fence;
      continue;
    }
    const identifier = CRITERION_DEFINITION.exec(line)?.groups?.id;
    if (identifier !== undefined && !CANONICAL_CRITERION.test(identifier)) {
      throw new WorkflowError(
        "INVALID_ACCEPTANCE_CRITERION",
        `${label}:${index + 1}: ${identifier}; expected AC[1-9][0-9]{0,3}`,
      );
    }
    if (identifier !== undefined) ids.add(identifier);
  }
  return [...ids];
}

export function approvedDocument(source: Uint8Array, label: string): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(source);
  } catch (error) {
    throw new WorkflowError("APPROVAL_UTF8_REQUIRED", `${label} must be valid UTF-8`, { label }, error);
  }
  if (text.trim().length === 0) {
    throw new WorkflowError("APPROVAL_DOCUMENT_EMPTY", `${label} must not be empty`, { label });
  }
  acceptanceCriterionIds(text, label);
  if (STATUS.test(text)) {
    text = text.replace(STATUS, APPROVED_STATUS);
  } else {
    const lines = text.split(/(?<=\n)/u);
    const position = lines[0]?.startsWith("# ") ? 1 : 0;
    lines.splice(position, 0, `${position === 1 ? "\n" : ""}${APPROVED_STATUS}\n`);
    text = lines.join("");
  }
  const pending = PENDING_APPROVAL.exec(text);
  if (pending) {
    const line = text.slice(0, pending.index).split("\n").length;
    throw new WorkflowError("PENDING_APPROVAL_TEXT", `${label}:${line} still contains pending approval text`, {
      label,
      line,
    });
  }
  return text;
}

export class ApprovalService {
  readonly #tasks: TaskService;
  readonly #repository: ApprovalRepository;
  readonly #files: ApprovalFiles;
  readonly #now: () => string;
  readonly #revisionId: () => string;
  readonly #ownerId: string;
  readonly #ownerPid: number;
  readonly #ownerAlive: (pid: number) => boolean;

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
    const [spec, plan] = this.#files.readDrafts(target);
    const specContent = approvedDocument(spec, this.#files.relative(target.draftSpec));
    const planContent = approvedDocument(plan, this.#files.relative(target.draftPlan));
    return {
      id: this.#revisionId(),
      taskId: target.taskId,
      specContent,
      planContent,
      specSha256: sha256(specContent),
      planSha256: sha256(planContent),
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
    this.#assertConfirmedDrafts(target, draft);
    let current: ApprovalRevision | undefined;
    const operation = this.#repository.beginApproval(draft, (reservedCurrent) => {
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
    if (pending.ownerId === this.#ownerId || this.#ownerAlive(pending.ownerPid)) {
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

  #assertConfirmedDrafts(target: ActiveTaskContext, draft: ApprovalDraft): void {
    const [spec, plan] = this.#files.readDrafts(target);
    const specContent = approvedDocument(spec, this.#files.relative(target.draftSpec));
    const planContent = approvedDocument(plan, this.#files.relative(target.draftPlan));
    if (specContent !== draft.specContent || planContent !== draft.planContent) {
      throw new WorkflowError(
        "APPROVAL_DRAFT_CHANGED",
        "Spec or Plan changed after human confirmation; run /approve again",
        { taskId: draft.taskId, revisionId: draft.id },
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
