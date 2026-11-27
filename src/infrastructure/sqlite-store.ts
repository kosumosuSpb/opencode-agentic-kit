import type { SQLQueryBindings } from "bun:sqlite";
import type { ApprovalDraft, ApprovalRepository, ApprovalRevision } from "../core/approval.ts";
import type { DesignBinding } from "../core/design-validation.ts";
import type { TaskRecord, TaskRepository } from "../core/tasks.ts";
import type { ProcessExecution, TddOperation, TddRepository } from "../core/tdd.ts";
import { recoverPendingOperations } from "./operation-recovery.ts";
import { SqliteAcceptanceRepository } from "./sqlite-acceptance-repository.ts";
import { SqliteApprovalRepository } from "./sqlite-approval-repository.ts";
import { SqliteCurrentCheckRepository } from "./sqlite-current-check-repository.ts";
import { SqliteDatabase } from "./sqlite-database.ts";
import { SqliteDesignValidation } from "./sqlite-design-validation.ts";
import { SqliteQualityRepository } from "./sqlite-quality-repository.ts";
import { SqliteReviewRepository } from "./sqlite-review-repository.ts";
import { SqliteTaskRepository } from "./sqlite-task-repository.ts";
import { SqliteTddRepository } from "./sqlite-tdd-repository.ts";
import type { StatePathOptions } from "./state-path.ts";

/** Backward-compatible aggregate for callers that still consume all repositories together. */
export class SqliteStore implements TaskRepository, ApprovalRepository, TddRepository {
  readonly database: SqliteDatabase;
  readonly tasks: SqliteTaskRepository;
  readonly designValidations: SqliteDesignValidation;
  readonly approvals: SqliteApprovalRepository;
  readonly tdd: SqliteTddRepository;
  readonly quality: SqliteQualityRepository;
  readonly reviews: SqliteReviewRepository;
  readonly currentChecks: SqliteCurrentCheckRepository;
  readonly acceptance: SqliteAcceptanceRepository;

  private constructor(database: SqliteDatabase) {
    this.database = database;
    this.currentChecks = new SqliteCurrentCheckRepository(database);
    this.tasks = new SqliteTaskRepository(database);
    this.designValidations = new SqliteDesignValidation(database);
    this.approvals = new SqliteApprovalRepository(database, this.tasks, this.designValidations);
    this.tdd = new SqliteTddRepository(database, this.tasks, this.approvals);
    this.quality = new SqliteQualityRepository(database, this.tasks, this.approvals);
    this.reviews = new SqliteReviewRepository(database);
    this.acceptance = new SqliteAcceptanceRepository(database, this.tasks, this.reviews);
  }

  static async open(projectId: string, options: StatePathOptions = {}): Promise<SqliteStore> {
    const database = await SqliteDatabase.open(projectId, options);
    try {
      recoverPendingOperations(database);
      return new SqliteStore(database);
    } catch (error) {
      database.close();
      throw error;
    }
  }

  get path(): string {
    return this.database.path;
  }

  get projectId(): string {
    return this.database.projectId;
  }

  transaction<T>(callback: () => T): T {
    return this.database.transaction(callback);
  }

  execute(sql: string, ...parameters: SQLQueryBindings[]): unknown {
    return this.database.execute(sql, ...parameters);
  }

  pragmas(): Record<string, string | number> {
    return this.database.pragmas();
  }

  close(): void {
    this.database.close();
  }

  list(): TaskRecord[] {
    return this.tasks.list();
  }

  active(): TaskRecord | undefined {
    return this.tasks.active();
  }

  createAndActivate(task: TaskRecord): void {
    this.tasks.createAndActivate(task);
  }

  activate(id: string): TaskRecord {
    return this.tasks.activate(id);
  }

  hasDesignPass(binding: DesignBinding): boolean {
    return this.approvals.hasDesignPass(binding);
  }

  currentApproval(taskId: string): ApprovalRevision | undefined {
    return this.approvals.currentApproval(taskId);
  }

  pendingApproval(taskId: string): ApprovalRevision | undefined {
    return this.approvals.pendingApproval(taskId);
  }

  approvalRevision(taskId: string, revisionId: string): ApprovalRevision | undefined {
    return this.approvals.approvalRevision(taskId, revisionId);
  }

  beginApproval(
    draft: ApprovalDraft,
    preflight: (current: ApprovalRevision | undefined) => void,
  ): { kind: "existing" | "pending"; revision: ApprovalRevision } {
    return this.approvals.beginApproval(draft, preflight);
  }

  claimApprovalRecovery(
    taskId: string,
    revisionId: string,
    expectedOwnerId: string,
    expectedOwnerPid: number,
    ownerId: string,
    ownerPid: number,
  ): ApprovalRevision | undefined {
    return this.approvals.claimApprovalRecovery(
      taskId,
      revisionId,
      expectedOwnerId,
      expectedOwnerPid,
      ownerId,
      ownerPid,
    );
  }

  finalizeApproval(taskId: string, revisionId: string): ApprovalRevision {
    return this.approvals.finalizeApproval(taskId, revisionId);
  }

  abortApproval(taskId: string, revisionId: string): void {
    this.approvals.abortApproval(taskId, revisionId);
  }

  approvalHistory(taskId: string): ApprovalRevision[] {
    return this.approvals.approvalHistory(taskId);
  }

  reserve(operation: TddOperation, ownerAlive?: (pid: number, ownerId?: string) => boolean): void {
    this.tdd.reserve(operation, ownerAlive);
  }

  complete(id: string, result: ProcessExecution, fingerprintAfter: string, completedAt: string): void {
    this.tdd.complete(id, result, fingerprintAfter, completedAt);
  }

  abort(id: string, reason: string, completedAt: string, result?: ProcessExecution, fingerprintAfter?: string): void {
    this.tdd.abort(id, reason, completedAt, result, fingerprintAfter);
  }

  history(taskId: string, approvalRevisionId: string): TddOperation[] {
    return this.tdd.history(taskId, approvalRevisionId);
  }
}
