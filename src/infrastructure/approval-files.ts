import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import type { ApprovalRevision } from "../core/approval.ts";
import { hasErrorCode, WorkflowError } from "../core/errors.ts";
import type { ActiveTaskContext } from "../core/tasks.ts";

export interface ApprovalFileHooks {
  afterPublish?: (index: number) => void;
}

interface Publication {
  path: string;
  content: string;
  previous: string | undefined;
  temporary: string;
  backup: string;
}

export class ApprovalFiles {
  readonly #root: string;
  readonly #hooks: ApprovalFileHooks;

  constructor(projectRoot: string, hooks: ApprovalFileHooks = {}) {
    if (!isAbsolute(projectRoot)) throw new WorkflowError("UNSAFE_APPROVAL_PATH", "Project root must be absolute");
    this.#root = resolve(projectRoot);
    this.#hooks = hooks;
  }

  relative(path: string): string {
    this.#assertManaged(path);
    return relative(this.#root, path);
  }

  readDrafts(target: ActiveTaskContext): [Buffer, Buffer] {
    return [this.#readRegular(target.draftSpec, "DRAFT_MISSING"), this.#readRegular(target.draftPlan, "DRAFT_MISSING")];
  }

  readOptionalDraft(path: string): Buffer | undefined {
    try {
      return this.#readRegular(path, "DRAFT_MISSING");
    } catch (error) {
      if (error instanceof WorkflowError && error.code === "DRAFT_MISSING" && hasErrorCode(error.cause, "ENOENT"))
        return undefined;
      throw error;
    }
  }

  assertVacant(target: ActiveTaskContext): void {
    for (const path of this.#targets(target)) {
      this.#assertSafeAncestors(path, false);
      if (existsSync(path) || this.#isSymlink(path)) {
        throw new WorkflowError("EXISTING_APPROVED_PATH", "Approved document path already exists", {
          path: this.relative(path),
        });
      }
    }
  }

  verifyPublished(target: ActiveTaskContext, revision: ApprovalRevision): void {
    for (const publication of this.#publications(target, revision)) {
      let content: Buffer;
      try {
        content = this.#readRegular(publication.path, "APPROVED_DOCUMENT_MISSING");
      } catch (error) {
        if (error instanceof WorkflowError && error.code === "DRAFT_MISSING") {
          throw new WorkflowError("APPROVED_DOCUMENT_MISSING", "Approved document is missing", {
            path: this.relative(publication.path),
          });
        }
        throw error;
      }
      if (!content.equals(Buffer.from(publication.content))) {
        throw new WorkflowError("APPROVAL_BASELINE_CHANGED", "Approved documents differ from the SQLite baseline", {
          path: this.relative(publication.path),
          revisionId: revision.id,
        });
      }
    }
  }

  publish(target: ActiveTaskContext, revision: ApprovalRevision, previous?: ApprovalRevision): void {
    const publications = this.#publications(target, revision, previous);
    for (const publication of publications) this.#assertExpected(publication.path, publication.previous);
    for (const [index, publication] of publications.entries()) {
      this.#writeTemporary(publication);
      this.#assertExpected(publication.path, publication.previous);
      if (publication.previous === undefined) {
        linkSync(publication.temporary, publication.path);
      } else {
        this.#movePreviousAside(publication);
        try {
          linkSync(publication.temporary, publication.path);
        } catch (error) {
          if (!this.#pathExists(publication.path) && this.#matches(publication.backup, publication.previous)) {
            renameSync(publication.backup, publication.path);
          }
          throw error;
        }
      }
      unlinkSync(publication.temporary);
      if (this.#pathExists(publication.backup)) unlinkSync(publication.backup);
      const parent = dirname(publication.path);
      if (this.#pathExists(parent)) this.#syncDirectory(parent);
      this.#hooks.afterPublish?.(index);
    }
  }

  rollback(target: ActiveTaskContext, pending: ApprovalRevision, previous?: ApprovalRevision): void {
    const publications = this.#publications(target, pending, previous);
    for (const publication of publications) this.#assertRecoverable(publication);
    for (const publication of publications) {
      if (publication.previous === undefined) {
        if (this.#matches(publication.path, publication.content)) unlinkSync(publication.path);
      } else if (this.#pathExists(publication.backup)) {
        if (this.#matches(publication.path, publication.content)) unlinkSync(publication.path);
        if (!this.#pathExists(publication.path)) renameSync(publication.backup, publication.path);
        else if (this.#matches(publication.path, publication.previous)) unlinkSync(publication.backup);
      } else if (this.#matches(publication.path, publication.content)) {
        this.#writeReplacement(publication.path, publication.previous, `${publication.temporary}.rollback`);
      }
      if (this.#pathExists(publication.temporary)) unlinkSync(publication.temporary);
      const rollback = `${publication.temporary}.rollback`;
      if (this.#pathExists(rollback)) unlinkSync(rollback);
      const parent = dirname(publication.path);
      if (this.#pathExists(parent)) this.#syncDirectory(parent);
    }
  }

  #targets(target: ActiveTaskContext): [string, string] {
    return [target.approvedSpec, target.approvedPlan];
  }

  #publications(
    target: ActiveTaskContext,
    revision: ApprovalRevision,
    previous?: ApprovalRevision,
  ): [Publication, Publication] {
    return [
      {
        path: target.approvedSpec,
        content: revision.specContent,
        previous: previous?.specContent,
        temporary: `${target.approvedSpec}.approval-${revision.id}.tmp`,
        backup: `${target.approvedSpec}.approval-${revision.id}.previous`,
      },
      {
        path: target.approvedPlan,
        content: revision.planContent,
        previous: previous?.planContent,
        temporary: `${target.approvedPlan}.approval-${revision.id}.tmp`,
        backup: `${target.approvedPlan}.approval-${revision.id}.previous`,
      },
    ];
  }

  #writeTemporary(publication: Publication): void {
    this.#ensureSafeParent(publication.path);
    this.#writeExclusive(publication.temporary, publication.content);
  }

  #writeReplacement(path: string, content: string, temporary: string): void {
    this.#writeExclusive(temporary, content);
    renameSync(temporary, path);
  }

  #movePreviousAside(publication: Publication): void {
    const previous = publication.previous;
    if (previous === undefined) {
      throw new WorkflowError("APPROVAL_OPERATION_LOST", "Replacement has no previous snapshot");
    }
    if (this.#pathExists(publication.backup)) {
      throw new WorkflowError("APPROVAL_TEMP_CONFLICT", "Approval backup path already exists", {
        path: this.relative(publication.backup),
      });
    }
    renameSync(publication.path, publication.backup);
    if (!this.#matches(publication.backup, previous)) {
      if (!this.#pathExists(publication.path)) renameSync(publication.backup, publication.path);
      throw new WorkflowError("APPROVAL_BASELINE_CHANGED", "Approved document changed during publication", {
        path: this.relative(publication.path),
      });
    }
  }

  #writeExclusive(path: string, content: string): void {
    let descriptor: number | undefined;
    try {
      descriptor = openSync(
        path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      writeFileSync(descriptor, content, "utf8");
      fsyncSync(descriptor);
    } catch (error) {
      throw new WorkflowError(
        "APPROVAL_TEMP_CONFLICT",
        "Approval temporary file could not be created safely",
        {
          path: this.relative(path),
        },
        error,
      );
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
    }
  }

  #syncDirectory(path: string): void {
    const descriptor = openSync(path, constants.O_RDONLY);
    try {
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
  }

  #assertRecoverable(publication: Publication): void {
    const allowed = [publication.content, publication.previous].filter((value): value is string => value !== undefined);
    if (this.#pathExists(publication.path) && !allowed.some((content) => this.#matches(publication.path, content))) {
      throw new WorkflowError("APPROVAL_RECOVERY_CONFLICT", "Approved file contains data outside known snapshots", {
        path: this.relative(publication.path),
      });
    }
    if (publication.previous !== undefined && !this.#pathExists(publication.path)) {
      if (!this.#matches(publication.backup, publication.previous)) {
        throw new WorkflowError("APPROVAL_RECOVERY_CONFLICT", "A previous approved file disappeared during recovery", {
          path: this.relative(publication.path),
        });
      }
    }
    if (this.#pathExists(publication.temporary)) {
      const stat = lstatSync(publication.temporary);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new WorkflowError("APPROVAL_RECOVERY_CONFLICT", "Approval temporary path is unsafe", {
          path: this.relative(publication.temporary),
        });
      }
    }
    if (
      this.#pathExists(publication.backup) &&
      (publication.previous === undefined || !this.#matches(publication.backup, publication.previous))
    ) {
      throw new WorkflowError("APPROVAL_RECOVERY_CONFLICT", "Approval backup differs from the previous snapshot", {
        path: this.relative(publication.backup),
      });
    }
  }

  #assertExpected(path: string, expected?: string): void {
    if (expected === undefined) {
      if (existsSync(path) || this.#isSymlink(path)) {
        throw new WorkflowError("EXISTING_APPROVED_PATH", "Approved document path already exists", {
          path: this.relative(path),
        });
      }
      return;
    }
    if (!this.#matches(path, expected)) {
      throw new WorkflowError("APPROVAL_BASELINE_CHANGED", "Approved document changed during publication", {
        path: this.relative(path),
      });
    }
  }

  #matches(path: string, content: string): boolean {
    try {
      return this.#readRegular(path, "APPROVED_DOCUMENT_MISSING").equals(Buffer.from(content));
    } catch {
      return false;
    }
  }

  #readRegular(path: string, missingCode: string): Buffer {
    this.#assertManaged(path);
    this.#assertSafeAncestors(path, false);
    let descriptor: number | undefined;
    try {
      descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const before = fstatSync(descriptor, { bigint: true });
      if (!before.isFile()) throw new Error("not a regular file");
      const content = readFileSync(descriptor);
      const after = fstatSync(descriptor, { bigint: true });
      if (
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs
      ) {
        throw new WorkflowError("APPROVAL_FILE_UNSTABLE", "Approval document changed while it was read", {
          path: this.relative(path),
        });
      }
      return content;
    } catch (error) {
      if (error instanceof WorkflowError) throw error;
      throw new WorkflowError(
        missingCode,
        "Approval document must be a regular file",
        {
          path: this.relative(path),
        },
        error,
      );
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
    }
  }

  #ensureSafeParent(path: string): void {
    this.#assertManaged(path);
    const parent = dirname(path);
    const parts = relative(this.#root, parent).split(sep).filter(Boolean);
    let current = this.#root;
    for (const part of parts) {
      current = resolve(current, part);
      if (!this.#pathExists(current)) mkdirSync(current, { mode: 0o700 });
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new WorkflowError("UNSAFE_APPROVAL_PATH", "Approval path ancestor must be a real directory", {
          path: this.relative(current),
        });
      }
    }
  }

  #assertSafeAncestors(path: string, includeLeaf: boolean): void {
    this.#assertManaged(path);
    const endpoint = includeLeaf ? path : dirname(path);
    const parts = relative(this.#root, endpoint).split(sep).filter(Boolean);
    let current = this.#root;
    for (const part of parts) {
      current = resolve(current, part);
      if (!this.#pathExists(current)) return;
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new WorkflowError("UNSAFE_APPROVAL_PATH", "Approval path ancestor must be a real directory", {
          path: this.relative(current),
        });
      }
    }
  }

  #assertManaged(path: string): void {
    const absolute = resolve(path);
    if (absolute === this.#root || !absolute.startsWith(`${this.#root}${sep}`)) {
      throw new WorkflowError("UNSAFE_APPROVAL_PATH", "Approval path is outside the project", { path });
    }
  }

  #isSymlink(path: string): boolean {
    try {
      return lstatSync(path).isSymbolicLink();
    } catch {
      return false;
    }
  }

  #pathExists(path: string): boolean {
    try {
      lstatSync(path);
      return true;
    } catch (error: unknown) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
      throw error;
    }
  }
}
