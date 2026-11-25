import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

import type {
  ProcessExecution,
  ProcessExecutionOptions,
  ProcessExecutorContract,
  ProcessTermination,
} from "../core/tdd.ts";

export interface ProcessExecutorOptions {
  outputLimitBytes?: number;
  excerptLimitBytes?: number;
  killGraceMs?: number;
}

class BoundedCapture {
  readonly #limit: number;
  readonly #hash = createHash("sha256");
  #buffer = Buffer.alloc(0);

  constructor(limit: number) {
    this.#limit = limit;
  }

  add(chunk: Buffer): void {
    this.#hash.update(chunk);
    if (this.#limit === 0) return;
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    if (this.#buffer.length > this.#limit) this.#buffer = this.#buffer.subarray(this.#buffer.length - this.#limit);
  }

  text(): string {
    return this.#buffer.toString("utf8");
  }

  digest(): Buffer {
    return this.#hash.digest();
  }
}

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "linux") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch (error: unknown) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
  }
}

interface LinuxProcessIdentity {
  pid: number;
  processGroup: number;
  startTime: string;
  state: string;
}

function linuxProcessIdentity(pid: number): LinuxProcessIdentity | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const commandEnd = stat.lastIndexOf(")");
    if (commandEnd < 0) return undefined;
    const fields = stat
      .slice(commandEnd + 2)
      .trim()
      .split(/\s+/u);
    const processGroup = Number(fields[2]);
    const startTime = fields[19];
    if (!Number.isSafeInteger(processGroup) || startTime === undefined) return undefined;
    return { pid, processGroup, startTime, state: fields[0] ?? "" };
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH"))
      return undefined;
    throw error;
  }
}

function linuxProcessGroup(processGroup: number): LinuxProcessIdentity[] {
  return readdirSync("/proc", { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory() || !/^[1-9][0-9]*$/u.test(entry.name)) return [];
    const identity = linuxProcessIdentity(Number(entry.name));
    return identity?.processGroup === processGroup ? [identity] : [];
  });
}

function sameLiveProcess(identity: LinuxProcessIdentity): boolean {
  const current = linuxProcessIdentity(identity.pid);
  return (
    current !== undefined &&
    current.processGroup === identity.processGroup &&
    current.startTime === identity.startTime &&
    current.state !== "Z"
  );
}

async function terminateLinuxProcessGroup(processGroup: number, graceMs: number): Promise<void> {
  const originalMembers = linuxProcessGroup(processGroup);
  process.kill(-processGroup, "SIGTERM");
  await delay(graceMs);
  const survivors = originalMembers.filter(sameLiveProcess);
  if (survivors.length === 0) return;
  process.kill(-processGroup, "SIGKILL");
  const deadline = performance.now() + Math.max(graceMs, 1_000);
  while (survivors.some(sameLiveProcess)) {
    if (performance.now() >= deadline) throw new Error("PROCESS_GROUP_TERMINATION_FAILED");
    await delay(10);
  }
}

function spawnCommand(command: readonly string[], { cwd, env }: ProcessExecutionOptions): ChildProcess {
  const [file, ...args] = command;
  if (file === undefined) {
    throw new TypeError('The "file" argument must be of type string. Received undefined');
  }
  return spawn(file, args, {
    cwd,
    env,
    shell: false,
    detached: process.platform === "linux",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

export class ProcessExecutor implements ProcessExecutorContract {
  readonly #outputLimitBytes: number;
  readonly #excerptLimitBytes: number;
  readonly #killGraceMs: number;

  constructor(options: ProcessExecutorOptions = {}) {
    this.#outputLimitBytes = options.outputLimitBytes ?? 256 * 1024;
    this.#excerptLimitBytes = options.excerptLimitBytes ?? 4_000;
    this.#killGraceMs = options.killGraceMs ?? 500;
  }

  async execute(command: readonly string[], options: ProcessExecutionOptions): Promise<ProcessExecution> {
    const started = performance.now();
    const stdout = new BoundedCapture(this.#outputLimitBytes);
    const stderr = new BoundedCapture(this.#outputLimitBytes);
    let termination: ProcessTermination = "exit";
    let forced = false;
    let settled = false;
    let terminationTask: Promise<void> | undefined;
    let child: ChildProcess;
    try {
      child = spawnCommand(command, options);
    } catch (error) {
      return this.#spawnError(command, started, error);
    }
    child.stdout?.on("data", (chunk: Buffer) => stdout.add(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.add(chunk));

    const stop = (reason: "timeout" | "cancelled") => {
      if (forced || settled) return;
      forced = true;
      termination = reason;
      if (process.platform === "linux" && child.pid !== undefined) {
        terminationTask = terminateLinuxProcessGroup(child.pid, this.#killGraceMs);
      } else {
        killTree(child, "SIGTERM");
        terminationTask = delay(this.#killGraceMs).then(() => {
          if (!settled) killTree(child, "SIGKILL");
        });
      }
    };
    const abort = () => stop("cancelled");
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const timeout = setTimeout(() => stop("timeout"), options.timeoutMs);

    const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: unknown }>(
      (resolve) => {
        child.once("error", (error) => {
          settled = true;
          resolve({ code: null, signal: null, error });
        });
        child.once("close", (code, signal) => {
          settled = true;
          resolve({ code, signal });
        });
      },
    );
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abort);
    await terminationTask;
    if (outcome.error !== undefined && !forced) termination = "spawn-error";
    else if (!forced && outcome.signal !== null) termination = "signal";
    const stdoutText = stdout.text();
    const stderrText = stderr.text();
    const digest = createHash("sha256").update(stdout.digest()).update(stderr.digest()).digest("hex");
    const excerpt = `${stdoutText}${stderrText}`.slice(-this.#excerptLimitBytes);
    return {
      command: [...command],
      exitCode: forced || termination === "signal" || termination === "spawn-error" ? null : outcome.code,
      signal: outcome.signal,
      stdout: stdoutText,
      stderr: stderrText,
      outputSha256: digest,
      outputExcerpt: excerpt,
      termination,
      durationMs: Math.max(0, Math.round(performance.now() - started)),
    };
  }

  #spawnError(command: readonly string[], started: number, error: unknown): ProcessExecution {
    const message = error instanceof Error ? error.message : String(error);
    return {
      command: [...command],
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: message,
      outputSha256: createHash("sha256").update(message).digest("hex"),
      outputExcerpt: message.slice(-this.#excerptLimitBytes),
      termination: "spawn-error",
      durationMs: Math.max(0, Math.round(performance.now() - started)),
    };
  }
}
