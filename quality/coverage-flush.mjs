import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { threadId } from "node:worker_threads";

const directory = process.env.KIT_COVERAGE_SNAPSHOTS;
if (!directory) throw new Error("Missing KIT_COVERAGE_SNAPSHOTS");
mkdirSync(directory, { recursive: true });

const output = join(directory, `${process.pid}-${threadId}.json`);
function save() {
  if (!globalThis.__coverage__) return;
  writeFileSync(`${output}.tmp`, JSON.stringify(globalThis.__coverage__));
  renameSync(`${output}.tmp`, output);
}

process.on("exit", save);
if (process.versions.bun) setInterval(save, 50).unref();
