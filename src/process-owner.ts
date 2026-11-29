import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { hasErrorCode } from "./core/errors.ts";

export const OPERATION_OWNER_ENV = "AGENTIC_OPERATION_OWNER";

export interface LinuxProcessIdentity {
  pid: number;
  processGroup: number;
  startTime: string;
  state: string;
}

export function linuxProcessIdentity(pid: number): LinuxProcessIdentity | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const commandEnd = stat.lastIndexOf(")");
    const fields = stat
      .slice(commandEnd + 2)
      .trim()
      .split(/\s+/u);
    const processGroup = Number(fields[2]);
    const startTime = fields[19];
    if (commandEnd < 0 || !Number.isSafeInteger(processGroup) || !startTime || !/^\d+$/u.test(startTime))
      throw new Error("PROCESS_IDENTITY_UNAVAILABLE");
    return { pid, processGroup, startTime, state: fields[0] ?? "" };
  } catch (error) {
    if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ESRCH")) return undefined;
    throw error;
  }
}

function bootId(): string {
  return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
}

/** Store identity in the existing owner_id journal field; the UUID still identifies the operation owner. */
export function operationOwnerId(): string {
  let identity = "unknown";
  try {
    const current = linuxProcessIdentity(process.pid);
    if (current) identity = `${bootId()}:${current.startTime}`;
  } catch {
    // Lack of process information must prevent automatic recovery, not prevent ordinary work.
  }
  return `${randomUUID()}:${identity}`;
}

function ownerIdentity(ownerId?: string): { boot: string; start: string } | undefined {
  if (!ownerId || !/^[0-9a-f-]{36}:[0-9a-f-]{36}:\d+$/u.test(ownerId)) return undefined;
  const [, boot, start] = ownerId.split(":");
  return boot && start ? { boot, start } : undefined;
}

export function processIsAlive(pid: number, ownerId?: string): boolean {
  try {
    const identity = ownerIdentity(ownerId);
    if (identity && identity.boot !== bootId()) return false;
    process.kill(pid, 0);
    if (!identity) return true;
    const current = linuxProcessIdentity(pid);
    // An absent /proc entry alone may mean /proc is unavailable; kill(0) succeeded.
    return !current || (current.startTime === identity.start && current.state !== "Z");
  } catch (error) {
    return !hasErrorCode(error, "ESRCH");
  }
}

/** A same-boot dead owner may have markerless descendants; only a different boot proves absence. */
export function operationMayExecute(pid: number, ownerId?: string): boolean {
  if (processIsAlive(pid, ownerId)) return true;
  const identity = ownerIdentity(ownerId);
  if (!identity) return true;
  try {
    return identity.boot === bootId();
  } catch {
    return true;
  }
}
