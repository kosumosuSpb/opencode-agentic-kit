import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  type ApprovalDraft,
  type ApprovalRepository,
  type ApprovalRevision,
  ApprovalService,
} from "../src/core/approval.ts";
import { WorkflowError } from "../src/core/errors.ts";
import { type TaskRecord, type TaskRepository, TaskService } from "../src/core/tasks.ts";
import { ApprovalFiles } from "../src/infrastructure/approval-files.ts";

const CLOCK = "2026-11-22T10:15:00.000Z";

class MemoryStore implements TaskRepository, ApprovalRepository {
  readonly tasks = new Map<string, TaskRecord>();
  readonly revisions = new Map<string, ApprovalRevision>();
  activeId: string | null = null;
  finalizeFailure: "before" | "after" | null = null;

  list(): TaskRecord[] {
    return [...this.tasks.values()].sort((left, right) => left.id.localeCompare(right.id));
  }

  active(): TaskRecord | undefined {
    return this.activeId === null ? undefined : this.tasks.get(this.activeId);
  }

  createAndActivate(task: TaskRecord): void {
    if (this.tasks.has(task.id)) throw new WorkflowError("TASK_EXISTS", "duplicate");
    this.tasks.set(task.id, task);
    this.activeId = task.id;
  }

  activate(id: string): TaskRecord {
    const task = this.tasks.get(id);
    if (!task) throw new WorkflowError("UNKNOWN_TASK", "unknown");
    this.activeId = id;
    return task;
  }

  currentApproval(taskId: string): ApprovalRevision | undefined {
    return [...this.revisions.values()].find((revision) => revision.taskId === taskId && revision.status === "current");
  }

  pendingApproval(taskId: string): ApprovalRevision | undefined {
    return [...this.revisions.values()].find((revision) => revision.taskId === taskId && revision.status === "pending");
  }

  approvalRevision(taskId: string, revisionId: string): ApprovalRevision | undefined {
    const revision = this.revisions.get(revisionId);
    return revision?.taskId === taskId ? revision : undefined;
  }

  beginApproval(draft: ApprovalDraft): { kind: "existing" | "pending"; revision: ApprovalRevision } {
    const active = this.active();
    if (!active || active.id !== draft.taskId) throw new WorkflowError("APPROVAL_TASK_CHANGED", "changed");
    if (this.pendingApproval(draft.taskId)) throw new WorkflowError("APPROVAL_IN_PROGRESS", "pending");
    const current = this.currentApproval(draft.taskId);
    if (current?.specSha256 === draft.specSha256 && current.planSha256 === draft.planSha256) {
      return { kind: "existing", revision: current };
    }
    if (current && !draft.replace) throw new WorkflowError("APPROVAL_REPLACE_REQUIRED", "replace required");
    if (!current && draft.replace) throw new WorkflowError("NO_APPROVAL_TO_REPLACE", "missing");
    const sequence =
      Math.max(
        0,
        ...[...this.revisions.values()]
          .filter((revision) => revision.taskId === draft.taskId)
          .map((revision) => revision.sequence),
      ) + 1;
    const revision: ApprovalRevision = {
      id: draft.id,
      taskId: draft.taskId,
      specContent: draft.specContent,
      planContent: draft.planContent,
      specSha256: draft.specSha256,
      planSha256: draft.planSha256,
      approvedAt: draft.approvedAt,
      ownerId: draft.ownerId,
      ownerPid: draft.ownerPid,
      sequence,
      previousRevisionId: current?.id ?? null,
      status: "pending",
    };
    this.revisions.set(revision.id, revision);
    return { kind: "pending", revision };
  }

  finalizeApproval(taskId: string, revisionId: string): ApprovalRevision {
    if (this.finalizeFailure === "before") throw new Error("finalize failed before commit");
    if (this.activeId !== taskId) throw new WorkflowError("APPROVAL_TASK_CHANGED", "changed");
    const revision = this.revisions.get(revisionId);
    if (revision?.status !== "pending") throw new WorkflowError("APPROVAL_OPERATION_LOST", "lost");
    const current = this.currentApproval(taskId);
    if (current) this.revisions.set(current.id, { ...current, status: "superseded" });
    const finalized = { ...revision, status: "current" as const };
    this.revisions.set(revision.id, finalized);
    if (this.finalizeFailure === "after") throw new Error("finalize failed after commit");
    return finalized;
  }

  abortApproval(taskId: string, revisionId: string): void {
    const revision = this.revisions.get(revisionId);
    if (!revision || revision.taskId !== taskId || revision.status !== "pending") return;
    this.revisions.set(revisionId, { ...revision, status: "aborted" });
  }

  approvalHistory(taskId: string): ApprovalRevision[] {
    return [...this.revisions.values()]
      .filter((revision) => revision.taskId === taskId && revision.status !== "aborted")
      .sort((left, right) => left.sequence - right.sequence);
  }
}

class ThrowingVerificationFiles extends ApprovalFiles {
  #remainingFailures: number;

  constructor(root: string, failures = 1) {
    super(root);
    this.#remainingFailures = failures;
  }

  override verifyPublished(target: Parameters<ApprovalFiles["verifyPublished"]>[0], revision: ApprovalRevision): void {
    super.verifyPublished(target, revision);
    if (this.#remainingFailures > 0) {
      this.#remainingFailures -= 1;
      throw new Error("forced post-commit verification failure");
    }
  }
}

interface Fixture {
  root: string;
  store: MemoryStore;
  tasks: TaskService;
  files: ApprovalFiles;
  approval: ApprovalService;
  cleanup(): void;
}

function fixture(afterPublish?: (index: number) => void): Fixture {
  const root = mkdtempSync(join(tmpdir(), "agentic-approval-test-"));
  const store = new MemoryStore();
  const tasks = new TaskService({ id: "0123456789abcdef0123", root }, store, () => CLOCK);
  tasks.create("task-a");
  const files = new ApprovalFiles(root, { afterPublish });
  let revision = 0;
  const approval = new ApprovalService(tasks, store, files, {
    now: () => CLOCK,
    revisionId: () => `revision-${++revision}`,
  });
  return { root, store, tasks, files, approval, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function writeDrafts(f: Fixture, spec: string, plan: string): void {
  const context = f.tasks.getActiveContext();
  mkdirSync(join(f.root, ".agentic", "tasks", context.taskId, "drafts"), { recursive: true });
  writeFileSync(context.draftSpec, spec);
  writeFileSync(context.draftPlan, plan);
}

test("validates and normalizes spec and plan before creating state", async (context) => {
  const f = fixture();
  context.after(f.cleanup);
  writeDrafts(f, "# Spec\n\n**Статус:** DRAFT\n\n- AC1: works\n", "# Plan\n\n1. AC1: test it\n");

  const outcome = await f.approval.approve();

  assert.equal(outcome.kind, "created");
  assert.equal(outcome.revision.id, "revision-1");
  assert.match(readFileSync(f.tasks.getActiveContext().approvedSpec, "utf8"), /APPROVED — утверждено человеком/);
  assert.equal(f.approval.validateCurrent().revisionId, "revision-1");
});

test("rejects missing, empty, non-UTF8, pending prose, and malformed acceptance criteria", async (context) => {
  const f = fixture();
  context.after(f.cleanup);
  const cases: Array<[string, string, string]> = [
    ["", "# Plan\n", "APPROVAL_DOCUMENT_EMPTY"],
    ["# Spec\n\nРешение требует утверждения человеком.\n", "# Plan\n", "PENDING_APPROVAL_TEXT"],
    ["# Spec\n\n- AC-1: invalid\n", "# Plan\n", "INVALID_ACCEPTANCE_CRITERION"],
  ];
  for (const [spec, plan, code] of cases) {
    writeDrafts(f, spec, plan);
    await assert.rejects(
      f.approval.approve(),
      (error: unknown) => error instanceof WorkflowError && error.code === code,
    );
    assert.equal(f.store.revisions.size, 0);
  }
  const draft = f.tasks.getActiveContext().draftSpec;
  writeFileSync(draft, Buffer.from([0xff, 0xfe]));
  await assert.rejects(
    f.approval.approve(),
    (error: unknown) => error instanceof WorkflowError && error.code === "APPROVAL_UTF8_REQUIRED",
  );
});

test("detects baseline tampering and refuses unsafe draft paths", async (context) => {
  const f = fixture();
  context.after(f.cleanup);
  writeDrafts(f, "# Spec\n", "# Plan\n");
  await f.approval.approve();
  writeFileSync(f.tasks.getActiveContext().approvedSpec, "changed");
  assert.throws(
    () => f.approval.validateCurrent(),
    (error: unknown) => error instanceof WorkflowError && error.code === "APPROVAL_BASELINE_CHANGED",
  );

  f.tasks.create("task-b");
  const draftRoot = join(f.root, ".agentic", "tasks", "task-b", "drafts");
  mkdirSync(join(f.root, ".agentic", "tasks", "task-b"), { recursive: true });
  symlinkSync(tmpdir(), draftRoot, "dir");
  await assert.rejects(
    f.approval.approve(),
    (error: unknown) => error instanceof WorkflowError && error.code === "UNSAFE_APPROVAL_PATH",
  );

  f.tasks.create("task-c");
  writeDrafts(f, "# Spec C\n", "# Plan C\n");
  mkdirSync(join(f.root, "specs", "tasks"), { recursive: true });
  symlinkSync(join(f.root, "missing-target"), join(f.root, "specs", "tasks", "task-c"), "dir");
  await assert.rejects(
    f.approval.approve(),
    (error: unknown) => error instanceof WorkflowError && error.code === "UNSAFE_APPROVAL_PATH",
  );
});

test("identical approval is idempotent while meaningful replacement preserves history", async (context) => {
  const f = fixture();
  context.after(f.cleanup);
  writeDrafts(f, "# Spec A\n", "# Plan A\n");
  const first = await f.approval.approve();
  writeDrafts(f, "# Spec A\n", "# Plan A\n");
  const same = await f.approval.approve();
  assert.equal(same.kind, "existing");
  assert.equal(same.revision.id, first.revision.id);
  assert.equal(f.approval.history().length, 1);

  writeDrafts(f, "# Spec B\n", "# Plan B\n");
  await assert.rejects(
    f.approval.approve(),
    (error: unknown) => error instanceof WorkflowError && error.code === "APPROVAL_REPLACE_REQUIRED",
  );
  const replaced = await f.approval.approve({ replace: true });
  assert.equal(replaced.kind, "replaced");
  assert.notEqual(replaced.revision.id, first.revision.id);
  assert.deepEqual(
    f.approval.history().map(({ id, status }) => [id, status]),
    [
      [first.revision.id, "superseded"],
      [replaced.revision.id, "current"],
    ],
  );
});

test("approval is isolated by task and project repository", async (context) => {
  const first = fixture();
  const second = fixture();
  context.after(first.cleanup);
  context.after(second.cleanup);
  writeDrafts(first, "# First\n", "# Plan\n");
  writeDrafts(second, "# Second\n", "# Plan\n");
  await first.approval.approve();
  await second.approval.approve();
  first.tasks.create("task-b");
  writeDrafts(first, "# Task B\n", "# Plan B\n");
  await first.approval.approve();

  assert.equal(first.store.approvalHistory("task-a").length, 1);
  assert.equal(first.store.approvalHistory("task-b").length, 1);
  assert.equal(second.store.approvalHistory("task-a").length, 1);
});

test("interrupted first publication is rolled back before a retry", async (context) => {
  let interrupted = false;
  const f = fixture((index) => {
    if (index === 0 && !interrupted) {
      interrupted = true;
      throw new Error("simulated crash");
    }
  });
  context.after(f.cleanup);
  writeDrafts(f, "# Spec\n", "# Plan\n");

  await assert.rejects(f.approval.approve(), /simulated crash/);
  assert.equal(f.store.pendingApproval("task-a"), undefined);
  assert.equal(f.store.currentApproval("task-a"), undefined);
  assert.equal(readFileSync(f.tasks.getActiveContext().draftSpec, "utf8"), "# Spec\n");

  const retry = new ApprovalService(f.tasks, f.store, new ApprovalFiles(f.root), {
    now: () => CLOCK,
    revisionId: () => "revision-retry",
  });
  assert.equal((await retry.approve()).kind, "created");
});

test("interrupted replacement restores the previous revision and leaves unexpected edits untouched", async (context) => {
  const f = fixture();
  context.after(f.cleanup);
  writeDrafts(f, "# Spec A\n", "# Plan A\n");
  const original = await f.approval.approve();
  writeDrafts(f, "# Spec B\n", "# Plan B\n");
  let interrupted = false;
  const crashing = new ApprovalService(
    f.tasks,
    f.store,
    new ApprovalFiles(f.root, {
      afterPublish(index) {
        if (index === 0 && !interrupted) {
          interrupted = true;
          throw new Error("replacement crash");
        }
      },
    }),
    { now: () => CLOCK, revisionId: () => "revision-b" },
  );

  await assert.rejects(crashing.approve({ replace: true }), /replacement crash/);
  assert.equal(f.store.currentApproval("task-a")?.id, original.revision.id);
  assert.match(readFileSync(f.tasks.getActiveContext().approvedSpec, "utf8"), /Spec A/);
  assert.match(readFileSync(f.tasks.getActiveContext().approvedPlan, "utf8"), /Plan A/);

  const pending: ApprovalRevision = {
    ...original.revision,
    id: "orphan",
    sequence: 2,
    status: "pending",
    previousRevisionId: original.revision.id,
    ownerId: "dead-runtime",
    ownerPid: 999_999,
    specContent: "# Spec orphan\n",
    specSha256: createHash("sha256").update("# Spec orphan\n").digest("hex"),
  };
  f.store.revisions.set(pending.id, pending);
  writeFileSync(f.tasks.getActiveContext().approvedSpec, "user edit");
  await assert.rejects(
    new ApprovalService(f.tasks, f.store, new ApprovalFiles(f.root), {
      ownerId: "recovery-runtime",
      ownerAlive: () => false,
    }).recover(),
    (error: unknown) => error instanceof WorkflowError && error.code === "APPROVAL_RECOVERY_CONFLICT",
  );
  assert.equal(readFileSync(f.tasks.getActiveContext().approvedSpec, "utf8"), "user edit");
  assert.equal(f.store.pendingApproval("task-a")?.id, "orphan");
});

test("a concurrent approval cannot create a second pending revision", async (context) => {
  const f = fixture();
  context.after(f.cleanup);
  writeDrafts(f, "# Spec\n", "# Plan\n");
  const draft = await f.approval.prepare();
  const first = f.store.beginApproval(draft);
  assert.equal(first.kind, "pending");

  await assert.rejects(
    f.approval.approve(),
    (error: unknown) => error instanceof WorkflowError && error.code === "APPROVAL_IN_PROGRESS",
  );
  assert.equal([...f.store.revisions.values()].filter(({ status }) => status === "pending").length, 1);
});

test("human confirmation snapshot cannot approve a task selected later", async (context) => {
  const f = fixture();
  context.after(f.cleanup);
  writeDrafts(f, "# Task A\n", "# Plan A\n");
  const confirmed = await f.approval.prepare();
  f.tasks.create("task-b");
  writeDrafts(f, "# Task B\n", "# Plan B\n");

  await assert.rejects(
    f.approval.approvePrepared(confirmed),
    (error: unknown) => error instanceof WorkflowError && error.code === "APPROVAL_TASK_CHANGED",
  );
  assert.equal(f.store.revisions.size, 0);
});

test("confirmed drafts cannot become stale before initial, identical, or replacement approval", async (context) => {
  const f = fixture();
  context.after(f.cleanup);
  writeDrafts(f, "# Spec A\n", "# Plan A\n");
  const initial = await f.approval.prepare();
  writeFileSync(f.tasks.getActiveContext().draftPlan, "# Plan changed\n");
  await assert.rejects(
    f.approval.approvePrepared(initial),
    (error: unknown) => error instanceof WorkflowError && error.code === "APPROVAL_DRAFT_CHANGED",
  );
  assert.equal(f.store.revisions.size, 0);

  writeDrafts(f, "# Spec A\n", "# Plan A\n");
  const approved = await f.approval.approve();
  const identical = await f.approval.prepare();
  writeFileSync(f.tasks.getActiveContext().draftSpec, "# Spec changed\n");
  await assert.rejects(
    f.approval.approvePrepared(identical),
    (error: unknown) => error instanceof WorkflowError && error.code === "APPROVAL_DRAFT_CHANGED",
  );

  writeDrafts(f, "# Spec B\n", "# Plan B\n");
  const replacement = await f.approval.prepare({ replace: true });
  writeFileSync(f.tasks.getActiveContext().draftPlan, "# Plan changed again\n");
  await assert.rejects(
    f.approval.approvePrepared(replacement),
    (error: unknown) => error instanceof WorkflowError && error.code === "APPROVAL_DRAFT_CHANGED",
  );
  assert.deepEqual(
    f.approval.history().map(({ id, status }) => [id, status]),
    [[approved.revision.id, "current"]],
  );
  assert.match(readFileSync(f.tasks.getActiveContext().approvedSpec, "utf8"), /Spec A/);
});

test("errors before commit roll back, while post-commit verification never removes current files", async (context) => {
  const before = fixture();
  context.after(before.cleanup);
  writeDrafts(before, "# Spec original\n", "# Plan original\n");
  const original = await before.approval.approve();
  writeDrafts(before, "# Spec before\n", "# Plan before\n");
  before.store.finalizeFailure = "before";
  await assert.rejects(before.approval.approve({ replace: true }), /finalize failed before commit/);
  assert.equal(before.store.currentApproval("task-a")?.id, original.revision.id);
  assert.equal(before.store.pendingApproval("task-a"), undefined);
  assert.match(readFileSync(before.tasks.getActiveContext().approvedSpec, "utf8"), /Spec original/);
  assert.match(readFileSync(before.tasks.getActiveContext().approvedPlan, "utf8"), /Plan original/);

  const after = fixture();
  context.after(after.cleanup);
  writeDrafts(after, "# Spec after\n", "# Plan after\n");
  const approval = new ApprovalService(after.tasks, after.store, new ThrowingVerificationFiles(after.root), {
    now: () => CLOCK,
    revisionId: () => "post-commit",
  });
  await assert.rejects(
    approval.approve(),
    (error: unknown) => error instanceof WorkflowError && error.code === "APPROVAL_COMMIT_INTEGRITY_FAILED",
  );
  assert.equal(after.store.currentApproval("task-a")?.id, "post-commit");
  assert.match(readFileSync(after.tasks.getActiveContext().approvedSpec, "utf8"), /Spec after/);
  assert.match(readFileSync(after.tasks.getActiveContext().approvedPlan, "utf8"), /Plan after/);
});

test("an ambiguous finalize result follows persisted state instead of rolling back", async (context) => {
  const f = fixture();
  context.after(f.cleanup);
  writeDrafts(f, "# Spec committed\n", "# Plan committed\n");
  f.store.finalizeFailure = "after";

  const outcome = await f.approval.approve();

  assert.equal(outcome.kind, "created");
  assert.equal(outcome.revision.status, "current");
  assert.equal(f.store.pendingApproval("task-a"), undefined);
  assert.match(readFileSync(f.tasks.getActiveContext().approvedSpec, "utf8"), /Spec committed/);
});

test("public recovery refuses a live owner but concurrent dead-owner recovery is idempotent", async (context) => {
  const live = fixture();
  context.after(live.cleanup);
  writeDrafts(live, "# Live spec\n", "# Live plan\n");
  const liveDraft = await live.approval.prepare();
  live.store.beginApproval({ ...liveDraft, ownerId: "other-runtime", ownerPid: 4242 });
  const guarded = new ApprovalService(live.tasks, live.store, live.files, {
    ownerId: "local-runtime",
    ownerPid: 4343,
    ownerAlive: () => true,
  });
  await assert.rejects(
    guarded.recover(),
    (error: unknown) => error instanceof WorkflowError && error.code === "APPROVAL_IN_PROGRESS",
  );
  assert.equal(live.store.pendingApproval("task-a")?.id, liveDraft.id);

  const dead = fixture();
  context.after(dead.cleanup);
  writeDrafts(dead, "# Dead spec\n", "# Dead plan\n");
  const deadDraft = await dead.approval.prepare();
  const operation = dead.store.beginApproval({ ...deadDraft, ownerId: "dead-runtime", ownerPid: 4444 });
  assert.equal(operation.kind, "pending");
  dead.files.publish(dead.tasks.getActiveContext(), operation.revision);
  const first = new ApprovalService(dead.tasks, dead.store, dead.files, {
    ownerId: "recover-one",
    ownerAlive: () => false,
  });
  const second = new ApprovalService(dead.tasks, dead.store, dead.files, {
    ownerId: "recover-two",
    ownerAlive: () => false,
  });
  await Promise.all([first.recover(), second.recover()]);
  assert.equal(dead.store.pendingApproval("task-a"), undefined);
  dead.files.assertVacant(dead.tasks.getActiveContext());
});

test("revision hashes are verified against stored snapshots", async (context) => {
  const f = fixture();
  context.after(f.cleanup);
  writeDrafts(f, "# Integrity spec\n", "# Integrity plan\n");
  const outcome = await f.approval.approve();
  f.store.revisions.set(outcome.revision.id, { ...outcome.revision, specSha256: "0".repeat(64) });

  assert.throws(
    () => f.approval.validateCurrent(),
    (error: unknown) => error instanceof WorkflowError && error.code === "APPROVAL_REVISION_CORRUPT",
  );
  assert.throws(
    () => f.approval.history(),
    (error: unknown) => error instanceof WorkflowError && error.code === "APPROVAL_REVISION_CORRUPT",
  );
});
