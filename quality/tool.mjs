import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function createRunDirectory(parent) {
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(join(parent, "run-"));
}

export function readJsonReport(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`Missing or invalid report: ${path}`, { cause: error });
  }
}

export async function runTool(executor, command, { cwd, env, signal, timeoutMs = 180_000, exits = [0], log }) {
  const result = await executor.execute(command, { cwd, env, signal, timeoutMs });
  if (log) {
    writeFileSync(`${log}.stdout`, result.stdout);
    writeFileSync(`${log}.stderr`, result.stderr);
  }
  if (result.termination !== "exit" || !exits.includes(result.exitCode)) {
    const reason = result.termination === "exit" ? `exit ${result.exitCode}` : result.termination;
    const details = log ? `See ${log}.stdout and ${log}.stderr.` : result.outputExcerpt.trim();
    throw new Error(`${command[0]} failed (${reason}). ${details}`);
  }
  return result;
}

export function assertScope(label, actual, expected) {
  const duplicates = new Set(actual).size !== actual.length;
  const missing = expected.filter((path) => !actual.includes(path));
  const extra = actual.filter((path) => !expected.includes(path));
  if (expected.length === 0 || duplicates || missing.length || extra.length) {
    throw new Error(
      `${label} scope mismatch. Missing: ${missing.join(", ") || "none"}. Extra: ${extra.join(", ") || "none"}. Duplicates: ${duplicates}.`,
    );
  }
}
