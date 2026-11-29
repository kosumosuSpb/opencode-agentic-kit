import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { describeError, hasErrorCode, isProcessCleanupUnconfirmed, WorkflowError } from "../core/errors.ts";
import type {
  ProcessExecution,
  ProcessExecutionOptions,
  ProcessExecutorContract,
  ProcessTermination,
} from "../core/tdd.ts";
import { type LinuxProcessIdentity, linuxProcessIdentity, OPERATION_OWNER_ENV } from "../process-owner.ts";

const EXECUTION_ENV = "AGENTIC_PROCESS_EXECUTION";

function cleanupError(code: string, reason: string, pid: number | undefined, cause?: unknown): WorkflowError {
  return new WorkflowError(
    code,
    `${reason}. Process cleanup could not be confirmed. Inspect the owning operation and its subprocesses before retrying. See docs/worklogs/WF-04.md#manual-recovery`,
    pid === undefined ? undefined : { pid },
    cause,
  );
}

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

function linuxProcessGroup(processGroup: number): LinuxProcessIdentity[] {
  return readdirSync("/proc").flatMap((entry) => {
    if (!/^[1-9][0-9]*$/u.test(entry)) return [];
    const identity = linuxProcessIdentity(Number(entry));
    return identity?.processGroup === processGroup ? [identity] : [];
  });
}

function sameProcess(identity: LinuxProcessIdentity): boolean {
  const current = linuxProcessIdentity(identity.pid);
  return (
    current !== undefined && current.processGroup === identity.processGroup && current.startTime === identity.startTime
  );
}

function belongsToExecution(member: LinuxProcessIdentity, executionId: string): boolean {
  try {
    const marked = readFileSync(`/proc/${member.pid}/environ`, "utf8")
      .split("\0")
      .includes(`${EXECUTION_ENV}=${executionId}`);
    return marked && sameProcess(member);
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH")) return false;
    throw error;
  }
}

function spawnCommand(
  command: readonly string[],
  { cwd, env, ownerId }: ProcessExecutionOptions,
  executionId: string,
): ChildProcess {
  const [file, ...args] = command;
  if (file === undefined) {
    throw new TypeError('The "file" argument must be of type string. Received undefined');
  }
  return spawn(file, args, {
    cwd,
    env: {
      ...(env ?? process.env),
      ...(ownerId === undefined ? {} : { [OPERATION_OWNER_ENV]: ownerId }),
      [EXECUTION_ENV]: executionId,
    },
    shell: false,
    detached: process.platform === "linux",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

interface ProcessOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: unknown;
}

/** Owns one child's cancellation, deadline and process-group cleanup until settlement. */
class ProcessLifetime {
  readonly #child: ChildProcess;
  readonly #graceMs: number;
  readonly #executionId: string;
  #knownMembers: LinuxProcessIdentity[] = [];
  readonly #leader: LinuxProcessIdentity | undefined;
  #terminationFailed: ((error: unknown) => void) | undefined;
  #settled = false;
  #termination: ProcessTermination = "exit";
  #terminationTask: Promise<void> | undefined;

  constructor(child: ChildProcess, graceMs: number, executionId: string) {
    this.#child = child;
    this.#graceMs = graceMs;
    this.#executionId = executionId;
    this.#leader =
      child.pid === undefined || process.platform !== "linux" ? undefined : linuxProcessIdentity(child.pid);
    if (this.#leader) this.#knownMembers = [this.#leader];
  }

  async wait(options: ProcessExecutionOptions): Promise<ProcessOutcome & { termination: ProcessTermination }> {
    const outcome = new Promise<ProcessOutcome>((resolve) => {
      this.#child.once("error", (error) => {
        this.#settled = true;
        resolve({ code: null, signal: null, error });
      });
      this.#child.once("close", (code, signal) => {
        this.#settled = true;
        resolve({ code, signal });
      });
    });
    if (process.platform === "linux") this.#members();
    const failure = new Promise<never>((_resolve, reject) => {
      this.#terminationFailed = reject;
    });
    const abort = () => this.#stop("cancelled");
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const timeout = setTimeout(() => this.#stop("timeout"), options.timeoutMs);
    try {
      const result = await Promise.race([outcome, failure]);
      await this.#terminationTask;
      if (this.#termination === "exit") await this.#finish(result);
      return { ...result, termination: this.#termination };
    } finally {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", abort);
    }
  }

  #stop(reason: "cancelled" | "timeout"): void {
    if (this.#settled || this.#termination !== "exit") return;
    this.#termination = reason;
    this.#terminationTask = this.#terminate();
    // Reject promptly on cleanup failure, even when the child keeps its pipes open.
    void this.#terminationTask.catch((error: unknown) => this.#terminationFailed?.(error));
  }

  async #terminate(): Promise<void> {
    if (process.platform === "linux" && this.#child.pid !== undefined) {
      await this.#terminateLinuxGroup();
    } else {
      killTree(this.#child, "SIGTERM");
      await delay(this.#graceMs);
      if (!this.#settled) killTree(this.#child, "SIGKILL");
    }
  }

  async #terminateLinuxGroup(): Promise<void> {
    if (!this.#signalGroup("SIGTERM")) return;
    await delay(this.#graceMs);
    if (!this.#signalGroup("SIGKILL")) return;
    const deadline = performance.now() + Math.max(this.#graceMs, 1_000);
    while (this.#members().length > 0) {
      if (performance.now() >= deadline)
        throw cleanupError("PROCESS_GROUP_TERMINATION_FAILED", "Process group is still running", this.#child.pid);
      await delay(10);
    }
  }

  /** A live verified witness binds the census to this group incarnation, even without an environment. */
  #members(): LinuxProcessIdentity[] {
    const pid = this.#child.pid;
    if (pid === undefined) return [];
    const currentLeader = linuxProcessIdentity(pid);
    if (currentLeader && (!this.#leader || !sameProcess(this.#leader)))
      throw cleanupError("PROCESS_GROUP_OWNERSHIP_UNCERTAIN", "Process group leader identity changed", pid);
    const members = linuxProcessGroup(pid).filter((member) => member.state !== "Z");
    if (members.length === 0) return [];
    const witnessed =
      this.#knownMembers.some(sameProcess) || members.some((member) => belongsToExecution(member, this.#executionId));
    if (!witnessed) throw cleanupError("PROCESS_GROUP_OWNERSHIP_UNCERTAIN", "No verified process group witness", pid);
    this.#knownMembers = members;
    return members;
  }

  #signalGroup(signal: NodeJS.Signals): boolean {
    const members = this.#members();
    const witness = members.find(sameProcess);
    if (!witness) return false;
    try {
      process.kill(-witness.processGroup, signal);
    } catch (error) {
      if (!hasErrorCode(error, "ESRCH")) throw error;
    }
    return true;
  }

  async #finish(result: ProcessOutcome): Promise<void> {
    if (result.error !== undefined) this.#termination = "spawn-error";
    else if (result.signal !== null) this.#termination = "signal";
    if (process.platform === "linux" && this.#members().length > 0) {
      await this.#terminate();
      this.#termination = "signal";
    }
  }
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
    if (options.signal?.aborted)
      return {
        command: [...command],
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        outputSha256: createHash("sha256").update("").digest("hex"),
        outputExcerpt: "",
        termination: "cancelled",
        durationMs: 0,
      };
    const stdout = new BoundedCapture(this.#outputLimitBytes);
    const stderr = new BoundedCapture(this.#outputLimitBytes);
    const executionId = randomUUID();
    let child: ChildProcess;
    try {
      child = spawnCommand(command, options, executionId);
    } catch (error) {
      return this.#spawnError(command, started, error);
    }
    child.stdout?.on("data", (chunk: Buffer) => stdout.add(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.add(chunk));

    let outcome: ProcessOutcome & { termination: ProcessTermination };
    try {
      outcome = await new ProcessLifetime(child, this.#killGraceMs, executionId).wait(options);
    } catch (error) {
      if (isProcessCleanupUnconfirmed(error)) throw error;
      throw cleanupError("PROCESS_GROUP_CLEANUP_FAILED", describeError(error), child.pid, error);
    }
    const stdoutText = stdout.text();
    const stderrText = stderr.text();
    const digest = createHash("sha256").update(stdout.digest()).update(stderr.digest()).digest("hex");
    const excerpt = `${stdoutText}${stderrText}`.slice(-this.#excerptLimitBytes);
    return {
      command: [...command],
      exitCode: outcome.termination === "exit" ? outcome.code : null,
      signal: outcome.signal,
      stdout: stdoutText,
      stderr: stderrText,
      outputSha256: digest,
      outputExcerpt: excerpt,
      termination: outcome.termination,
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
