import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { WorkflowError } from "../core/errors.ts";
import { fingerprintPaths } from "../core/fingerprint.ts";

function denied(): never {
  throw new WorkflowError("REVIEW_SOURCE_DENIED", "Only regular, non-secret Git worktree files are reviewable");
}

function sensitive(path: string): boolean {
  return path
    .split("/")
    .some(
      (part) =>
        /^(?:\.env(?:\.|$)|\.git$|\.ssh$|\.gnupg$|\.aws$|\.npmrc$|\.pypirc$|\.netrc$|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.|$)|credentials(?:\.|$)|secrets?(?:\.|$))/i.test(
          part,
        ) || /\.(?:env|pem|key|p12|pfx|jks)$/i.test(part),
    );
}

/** A bounded read-only view of exactly the worktree inspected by Core, not a filesystem sandbox. */
export class ReviewSource {
  readonly #root: string;
  readonly #paths: Set<string>;

  private constructor(root: string, paths: string[]) {
    this.#root = root;
    this.#paths = new Set(paths.filter((path) => !sensitive(path)));
  }

  static async open(root: string): Promise<ReviewSource> {
    return new ReviewSource(root, await fingerprintPaths(root));
  }

  list(offset: number): { paths: string[]; nextOffset: number | null } {
    if (!Number.isSafeInteger(offset) || offset < 0) denied();
    const paths = [...this.#paths];
    return { paths: paths.slice(offset, offset + 200), nextOffset: offset + 200 < paths.length ? offset + 200 : null };
  }

  async read(path: string, offset: number): Promise<{ text: string; nextOffset: number | null }> {
    if (!this.#paths.has(path) || !Number.isSafeInteger(offset) || offset < 0) denied();
    const absolute = join(this.#root, path);
    if ((await realpath(absolute)) !== absolute) denied();
    const before = await lstat(absolute);
    if (!before.isFile() || before.nlink !== 1) denied();
    const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== before.ino || opened.dev !== before.dev) denied();
      const buffer = Buffer.alloc(16 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      if (buffer.subarray(0, bytesRead).includes(0)) denied();
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      const more = offset + bytesRead < opened.size;
      for (let length = bytesRead; length >= Math.max(0, bytesRead - (more ? 3 : 0)); length--) {
        try {
          const text = decoder.decode(buffer.subarray(0, length));
          if (length === 0 && more) denied();
          return { text, nextOffset: more ? offset + length : null };
        } catch {
          // A bounded read can end in the middle of a multibyte code point.
        }
      }
      return denied();
    } finally {
      await handle.close();
    }
  }
}
