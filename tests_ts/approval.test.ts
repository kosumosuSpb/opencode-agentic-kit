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
  designPass = true;

  hasDesignPass(): boolean {
    return this.designPass;
  }

  finalizeFailure: "before" | "after" | null = null;
  afterAbort?: (revision: ApprovalRevision) => void;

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

  beginApproval(
    draft: ApprovalDraft,
    preflight: (current: ApprovalRevision | undefined) => void,
  ): { kind: "existing" | "pending"; revision: ApprovalRevision } {
    const active = this.active();
    if (!active || active.id !== draft.taskId) throw new WorkflowError("APPROVAL_TASK_CHANGED", "changed");
    if (this.pendingApproval(draft.taskId)) throw new WorkflowError("APPROVAL_IN_PROGRESS", "pending");
    const current = this.currentApproval(draft.taskId);
    if (current?.specSha256 === draft.specSha256 && current.planSha256 === draft.planSha256) {
      preflight(current);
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
    preflight(current);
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
    const aborted = { ...revision, status: "aborted" as const };
    this.revisions.set(revisionId, aborted);
    this.afterAbort?.(aborted);
  }

  claimApprovalRecovery(
    taskId: string,
    revisionId: string,
    expectedOwnerId: string,
    expectedOwnerPid: number,
    ownerId: string,
    ownerPid: number,
  ): ApprovalRevision | undefined {
    const revision = this.revisions.get(revisionId);
    if (
      !revision ||
      revision.taskId !== taskId ||
      revision.status !== "pending" ||
      revision.ownerId !== expectedOwnerId ||
      revision.ownerPid !== expectedOwnerPid
    ) {
      return undefined;
    }
    const claimed = { ...revision, ownerId, ownerPid };
    this.revisions.set(revisionId, claimed);
    return claimed;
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
  const files = new ApprovalFiles(root, afterPublish === undefined ? {} : { afterPublish });
  let revision = 0;
  const approval = new ApprovalService(tasks, store, files, {
    now: () => CLOCK,
    revisionId: () => `revision-${++revision}`,
  });
  return { root, store, tasks, files, approval, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function writeRawDrafts(f: Fixture, spec: string, plan: string): void {
  const context = f.tasks.getActiveContext();
  mkdirSync(join(f.root, ".agentic", "tasks", context.taskId, "drafts"), { recursive: true });
  writeFileSync(context.draftSpec, spec);
  writeFileSync(context.draftPlan, plan);
}

function validSpec(title: string): string {
  return `${title.trimEnd()}\n\n**Статус:** DRAFT\n\n- AC1: Fixture behavior\n`;
}

function validPlan(title: string): string {
  const contract = {
    version: 1,
    environment: "inspect",
    qualityGates: ["FAST", "VERIFY", "FULL"],
    stages: {
      red: { feature: 1, regression: 1 },
      green: { feature: 0, regression: 0 },
      refactor: { feature: 0, regression: 0 },
    },
    cycles: [
      {
        id: "fixture",
        criteria: ["AC1"],
        feature: ["python", "-m", "pytest", "tests/test_feature.py"],
        regression: ["python", "-m", "pytest"],
        expectedRed: { testId: "tests/test_feature.py::test_behavior", reason: "Missing behavior" },
      },
    ],
  };
  return `${title.trimEnd()}\n\n**Статус:** DRAFT\n\n\`\`\`agentic-plan\n${JSON.stringify(contract)}\n\`\`\`\n`;
}

function writeDrafts(f: Fixture, spec: string, plan: string): void {
  writeRawDrafts(f, validSpec(spec), validPlan(plan));
}

test("validates and normalizes spec and plan before creating state", async (context) => {
  const f = fixture();
  context.after(f.cleanup);
  writeDrafts(f, "# Spec\n", "# Plan\n");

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
    writeRawDrafts(f, spec, plan);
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

test("rejects incomplete plan before reservation and preserves an existing revision on invalid replacement", async (context) => {
  const f = fixture();
  context.after(f.cleanup);
  writeRawDrafts(f, validSpec("# Spec"), "# Plan\n\n**Статус:** DRAFT\n");
  const invalid = (error: unknown) => error instanceof WorkflowError && error.code === "DESIGN_PLAN_BLOCK";
  await assert.rejects(f.approval.prepare(), invalid);
  await assert.rejects(f.approval.approve(), invalid);
  assert.equal(f.store.revisions.size, 0);
  writeDrafts(f, "# Spec", "# Plan");
  const approved = await f.approval.approve();
  writeRawDrafts(f, validSpec("# Revised Spec"), "# Plan\n\n**Статус:** DRAFT\n");
  await assert.rejects(f.approval.approve({ replace: true }), invalid);
  assert.equal(f.store.revisions.size, 1);
  assert.equal(f.approval.validateCurrent().revisionId, approved.revision.id);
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
  assert.equal(readFileSync(f.tasks.getActiveContext().draftSpec, "utf8"), validSpec("# Spec\n"));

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
  const first = f.store.beginApproval(draft, () => undefined);
  assert.equal(first.kind, "pending");

  await assert.rejects(
    f.approval.approve(),
    (error: unknown) => error instanceof WorkflowError && error.code === "APPROVAL_IN_PROGRESS",
  );
  assert.equal([...f.store.revisions.values()].filter(({ status }) => status === "pending").length, 1);
});

test("filesystem preflight runs atomically before the pending revision is persisted", async (context) => {
  const f = fixture();
  context.after(f.cleanup);
  writeDrafts(f, "# Spec\n", "# Plan\n");
  class ReservationAwareFiles extends ApprovalFiles {
    override assertVacant(target: Parameters<ApprovalFiles["assertVacant"]>[0]): void {
      assert.equal(f.store.pendingApproval(target.taskId), undefined);
      super.assertVacant(target);
    }
  }
  const approval = new ApprovalService(f.tasks, f.store, new ReservationAwareFiles(f.root), {
    now: () => CLOCK,
    revisionId: () => "reserved-before-preflight",
  });

  assert.equal((await approval.approve()).kind, "created");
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
  writeFileSync(f.tasks.getActiveContext().draftPlan, validPlan("# Plan changed\n"));
  await assert.rejects(
    f.approval.approvePrepared(initial),
    (error: unknown) => error instanceof WorkflowError && error.code === "APPROVAL_DRAFT_CHANGED",
  );
  assert.equal(f.store.revisions.size, 0);

  writeDrafts(f, "# Spec A\n", "# Plan A\n");
  const approved = await f.approval.approve();
  const identical = await f.approval.prepare();
  writeFileSync(f.tasks.getActiveContext().draftSpec, validSpec("# Spec changed\n"));
  await assert.rejects(
    f.approval.approvePrepared(identical),
    (error: unknown) => error instanceof WorkflowError && error.code === "APPROVAL_DRAFT_CHANGED",
  );

  writeDrafts(f, "# Spec B\n", "# Plan B\n");
  const replacement = await f.approval.prepare({ replace: true });
  writeFileSync(f.tasks.getActiveContext().draftPlan, validPlan("# Plan changed again\n"));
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
  live.store.beginApproval({ ...liveDraft, ownerId: "other-runtime", ownerPid: 4242 }, () => undefined);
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
  const operation = dead.store.beginApproval(
    { ...deadDraft, ownerId: "dead-runtime", ownerPid: 4444 },
    () => undefined,
  );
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

test("stale recovery cannot cross an ownership handoff and remove a later publication", async (context) => {
  const f = fixture();
  context.after(f.cleanup);
  writeDrafts(f, "# Stable spec\n", "# Stable plan\n");
  const draft = await f.approval.prepare();
  const crashed = f.store.beginApproval({ ...draft, ownerId: "dead-runtime", ownerPid: 4444 }, () => undefined);
  assert.equal(crashed.kind, "pending");
  f.files.publish(f.tasks.getActiveContext(), crashed.revision);

  let competingRecovery: Promise<void> | undefined;
  const plainFiles = new ApprovalFiles(f.root);
  class InterleavingRecoveryFiles extends ApprovalFiles {
    #interleaved = false;

    override rollback(
      target: Parameters<ApprovalFiles["rollback"]>[0],
      pending: ApprovalRevision,
      previous?: ApprovalRevision,
    ): void {
      if (!this.#interleaved) {
        this.#interleaved = true;
        const competitor = new ApprovalService(f.tasks, f.store, plainFiles, {
          ownerId: "recover-two",
          ownerPid: 202,
          ownerAlive: (pid) => pid === 101,
        });
        competingRecovery = competitor.recover();
        if (!f.store.pendingApproval(target.taskId)) {
          const later = f.store.beginApproval(
            {
              ...draft,
              id: "later-publication",
              ownerId: "later-runtime",
              ownerPid: 303,
            },
            () => undefined,
          );
          assert.equal(later.kind, "pending");
          plainFiles.publish(target, later.revision);
          f.store.finalizeApproval(target.taskId, later.revision.id);
        }
      }
      super.rollback(target, pending, previous);
    }
  }
  const recovery = new ApprovalService(f.tasks, f.store, new InterleavingRecoveryFiles(f.root), {
    ownerId: "recover-one",
    ownerPid: 101,
    ownerAlive: () => false,
  });

  await recovery.recover();
  assert.ok(competingRecovery);
  await assert.rejects(
    competingRecovery,
    (error: unknown) => error instanceof WorkflowError && error.code === "APPROVAL_IN_PROGRESS",
  );
  if (!f.store.currentApproval("task-a")) {
    const retry = new ApprovalService(f.tasks, f.store, plainFiles, {
      now: () => CLOCK,
      revisionId: () => "later-publication",
    });
    assert.equal((await retry.approve()).kind, "created");
  }
  assert.equal(recovery.validateCurrent().revisionId, "later-publication");
});

test("recovery verifies initial and replacement rollback before releasing its reservation", async (context) => {
  for (const replacement of [false, true]) {
    const f = fixture();
    context.after(f.cleanup);
    let previous: ApprovalRevision | undefined;
    if (replacement) {
      writeDrafts(f, "# Original spec\n", "# Original plan\n");
      previous = (await f.approval.approve()).revision;
    }
    writeDrafts(f, "# Recovered spec\n", "# Recovered plan\n");
    const draft = await f.approval.prepare({ replace: replacement });
    const crashed = f.store.beginApproval({ ...draft, ownerId: "dead-runtime", ownerPid: 404 }, () => undefined);
    assert.equal(crashed.kind, "pending");
    const target = f.tasks.getActiveContext();
    const files = new ApprovalFiles(f.root);
    files.publish(target, crashed.revision, previous);
    f.store.afterAbort = () => {
      delete f.store.afterAbort;
      const later = f.store.beginApproval(
        {
          ...draft,
          id: `later-${replacement ? "replacement" : "initial"}`,
          ownerId: "later-runtime",
          ownerPid: 505,
        },
        () => undefined,
      );
      assert.equal(later.kind, "pending");
      files.publish(target, later.revision, previous);
      f.store.finalizeApproval(target.taskId, later.revision.id);
    };
    const recovery = new ApprovalService(f.tasks, f.store, files, {
      ownerId: "recovery-runtime",
      ownerPid: 606,
      ownerAlive: () => false,
    });

    await recovery.recover();

    assert.equal(recovery.validateCurrent().revisionId, `later-${replacement ? "replacement" : "initial"}`);
  }
});

test("a reservation rejected by preflight cannot make recovery delete a matching user file", async (context) => {
  const f = fixture();
  context.after(f.cleanup);
  writeDrafts(f, "# User spec\n", "# User plan\n");
  const draft = await f.approval.prepare();
  const target = f.tasks.getActiveContext();
  mkdirSync(join(f.root, "specs", "tasks", target.taskId), { recursive: true });
  writeFileSync(target.approvedSpec, draft.specContent);
  let reservationError: unknown;
  try {
    f.store.beginApproval({ ...draft, ownerId: "dead-runtime", ownerPid: 707 }, () => f.files.assertVacant(target));
  } catch (error) {
    reservationError = error;
  }
  if (f.store.pendingApproval(target.taskId)) {
    await new ApprovalService(f.tasks, f.store, f.files, {
      ownerId: "recovery-runtime",
      ownerPid: 808,
      ownerAlive: () => false,
    }).recover();
  }

  assert.equal(readFileSync(target.approvedSpec, "utf8"), draft.specContent);
  assert.ok(reservationError instanceof WorkflowError && reservationError.code === "EXISTING_APPROVED_PATH");
  assert.equal(f.store.pendingApproval(target.taskId), undefined);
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

test("approvePrepared requires independent validation for a new Approval", async () => {
  const f = fixture();
  f.store.designPass = false;
  try {
    writeRawDrafts(f, validSpec("# Spec"), validPlan("# Plan"));
    await assert.rejects(f.approval.approvePrepared(await f.approval.prepare()), {
      code: "DESIGN_VALIDATION_REQUIRED",
    });
    assert.equal(f.store.revisions.size, 0);
  } finally {
    f.cleanup();
  }
});
