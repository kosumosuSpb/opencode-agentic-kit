import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WorkflowError } from "../src/core/errors.ts";
import { ProcessExecutor } from "../src/infrastructure/process-executor.ts";
import { linuxProcessIdentity, operationMayExecute, operationOwnerId } from "../src/process-owner.ts";

async function recordedPid(path: string): Promise<number> {
  const deadline = performance.now() + 2000;
  while (performance.now() < deadline) {
    try {
      const pid = Number(readFileSync(path, "utf8").trim());
      if (pid > 0) return pid;
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
    await delay(5);
  }
  throw new Error("PROCESS_READINESS_TIMEOUT");
}

function stopped(pid: number): boolean {
  const identity = linuxProcessIdentity(pid);
  return !identity || identity.state === "Z";
}

function cleanup(pid: number, start: string): void {
  const current = linuxProcessIdentity(pid);
  if (current?.startTime === start && current.state !== "Z") process.kill(pid, "SIGKILL");
}

test("WF-04-01 AC1: timeout terminates env -i sleep before natural exit", async (t) => {
  const result = await new ProcessExecutor({ killGraceMs: 20 }).execute(["/usr/bin/env", "-i", "/bin/sleep", "1.5"], {
    cwd: process.cwd(),
    timeoutMs: 50,
  });
  t.diagnostic(`env -i timeout duration: ${result.durationMs} ms`);
  assert.equal(result.termination, "timeout");
  assert.equal(result.exitCode, null);
  assert(result.durationMs < 1000, `timeout waited ${result.durationMs} ms for natural exit`);
});

for (const reason of ["timeout", "cancelled"] as const) {
  test(`WF-04-01 AC1/AC2: ${reason} stops a verified markerless process`, async () => {
    const root = mkdtempSync(join(tmpdir(), "agentic-markerless-"));
    const file = join(root, "pid");
    const controller = new AbortController();
    const execution = new ProcessExecutor({ killGraceMs: 20 }).execute(
      ["/bin/sh", "-c", `echo $$ > '${file}'; exec env -i /bin/sleep 1.5`],
      { cwd: root, timeoutMs: reason === "timeout" ? 150 : 5000, signal: controller.signal },
    );
    let pid: number | undefined;
    let start: string | undefined;
    try {
      pid = await recordedPid(file);
      start = linuxProcessIdentity(pid)?.startTime;
      assert(start);
      const deadline = performance.now() + 1000;
      while (readFileSync(`/proc/${pid}/environ`).length !== 0 && performance.now() < deadline) await delay(5);
      assert.equal(readFileSync(`/proc/${pid}/environ`).length, 0);
      if (reason === "cancelled") controller.abort();
      const result = await execution;
      assert.equal(result.termination, reason);
      assert.equal(result.exitCode, null);
      assert(result.durationMs < 1000, `termination waited ${result.durationMs} ms`);
      assert(stopped(pid), "markerless process still executes after termination");
    } finally {
      if (pid && start) cleanup(pid, start);
      await execution.catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("WF-04-01 AC3: an exited leader cannot certify a markerless background child", async () => {
  const root = mkdtempSync(join(tmpdir(), "agentic-markerless-background-"));
  const file = join(root, "pid");
  const ready = join(root, "ready");
  let pid: number | undefined;
  let start: string | undefined;
  try {
    const outcome = await new ProcessExecutor({ killGraceMs: 20 })
      .execute(
        [
          "/bin/sh",
          "-c",
          `env -i /bin/sh -c 'echo $$ > "${ready}"; exec /bin/sleep 10' </dev/null >/dev/null 2>&1 & echo $! > '${file}'; while [ ! -f '${ready}' ]; do :; done`,
        ],
        {
          cwd: root,
          timeoutMs: 1000,
        },
      )
      .then(
        (result) => ({ result, error: undefined }),
        (error: unknown) => ({ result: undefined, error }),
      );
    pid = await recordedPid(file);
    start = linuxProcessIdentity(pid)?.startTime;
    if (outcome.result) {
      assert.equal(outcome.result.exitCode, null, "live background work received successful evidence");
      assert(stopped(pid), "proven background child must be cleaned before return");
    } else {
      assert(outcome.error instanceof WorkflowError);
      assert.equal(outcome.error.code, "PROCESS_GROUP_OWNERSHIP_UNCERTAIN");
    }
  } finally {
    if (pid && start) cleanup(pid, start);
    rmSync(root, { recursive: true, force: true });
  }
});

test("WF-04-01 AC4: a dead real owner with a markerless subprocess blocks recovery", async () => {
  const script = `
    const { operationOwnerId } = await import(${JSON.stringify(new URL("../src/process-owner.ts", import.meta.url).href)});
    const { spawn } = await import('node:child_process');
    const child = spawn('/usr/bin/env', ['-i', '/bin/sleep', '10'], { detached: true, stdio: 'ignore' });
    console.log(JSON.stringify({ owner: operationOwnerId(), pid: child.pid }));
    setInterval(() => {}, 1000);
  `;
  const owner = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "ignore"] });
  const closed = once(owner, "close");
  let child: { pid: number; start: string } | undefined;
  try {
    const [data] = await once(owner.stdout, "data");
    const record = JSON.parse(String(data)) as { owner: string; pid: number };
    const identity = linuxProcessIdentity(record.pid);
    assert(identity);
    child = { pid: record.pid, start: identity.startTime };
    assert(owner.pid);
    owner.kill("SIGKILL");
    await closed;
    assert.equal(stopped(child.pid), false);
    assert.equal(operationMayExecute(owner.pid, record.owner), true);
  } finally {
    owner.kill("SIGKILL");
    if (child) cleanup(child.pid, child.start);
    await closed;
  }
});

test("WF-04-01 AC6/AC10: same-boot absence is uncertain, previous boot proves execution ended", () => {
  const owner = operationOwnerId();
  assert.equal(operationMayExecute(2147483647, owner), true);
  const previousBoot = owner.replace(/^([^:]+):[^:]+:/u, "$1:00000000-0000-0000-0000-000000000000:");
  assert.notEqual(previousBoot, owner);
  assert.equal(operationMayExecute(2147483647, previousBoot), false);
});

test("WF-04-01 AC5: changed leader start time never authorizes a group signal", async (t) => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const read = fs.readFileSync;
  let changed = false;
  let original: { pid: number; start: string } | undefined;
  t.mock.method(fs, "readFileSync", (path: unknown, ...options: unknown[]) => {
    const value = Reflect.apply(read, fs, [path, ...options]);
    if (typeof path === "string" && /^\/proc\/\d+\/stat$/u.test(path) && typeof value === "string") {
      const fields = value
        .slice(value.lastIndexOf(")") + 2)
        .trim()
        .split(/\s+/u);
      const pid = Number(path.split("/")[2]);
      if (fields[2] === String(pid) && pid !== process.pid) {
        if (!original) original = { pid, start: fields[19] ?? "" };
        if (changed && pid === original.pid) {
          fields[19] = String(BigInt(original.start) + 1n);
          return `${value.slice(0, value.lastIndexOf(")") + 2)}${fields.join(" ")}`;
        }
      }
    }
    return value;
  });
  const signals: number[] = [];
  t.mock.method(process, "kill", (pid: number) => {
    signals.push(pid);
    return true;
  });
  syncBuiltinESMExports();
  const timer = setTimeout(() => {
    changed = true;
  }, 20);
  const started = performance.now();
  try {
    await assert.rejects(
      new ProcessExecutor({ killGraceMs: 20 }).execute(["/bin/sleep", "2"], {
        cwd: process.cwd(),
        timeoutMs: 80,
      }),
      { code: "PROCESS_GROUP_OWNERSHIP_UNCERTAIN" },
    );
    assert(performance.now() - started < 1000, "cleanup failure waited for natural child exit");
    assert.deepEqual(signals, [], "a reused identity received a signal");
  } finally {
    clearTimeout(timer);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (original) cleanup(original.pid, original.start);
  }
});

test("WF-04-01 AC3/AC8: a verified markerless child is killed after its leader exits on TERM", async () => {
  const root = mkdtempSync(join(tmpdir(), "agentic-markerless-kill-"));
  const file = join(root, "child.pid");
  const ready = join(root, "ready");
  const controller = new AbortController();
  const execution = new ProcessExecutor({ killGraceMs: 40 }).execute(
    [
      "/bin/sh",
      "-c",
      `env -i /bin/sh -c 'trap "" TERM; echo $$ > "${file}"; echo $$ > "${ready}"; exec /bin/sleep 10' & trap 'exit 0' TERM; wait`,
    ],
    { cwd: root, timeoutMs: 5000, signal: controller.signal },
  );
  let pid: number | undefined;
  let start: string | undefined;
  try {
    pid = await recordedPid(file);
    start = linuxProcessIdentity(pid)?.startTime;
    assert(start);
    await recordedPid(ready);
    assert(!readFileSync(`/proc/${pid}/environ`, "utf8").includes("AGENTIC_PROCESS_EXECUTION="));
    controller.abort();
    const result = await execution;
    assert.equal(result.termination, "cancelled");
    assert.equal(result.exitCode, null);
    assert(stopped(pid), "verified markerless survivor was not killed after its leader exited");
  } finally {
    if (pid && start) cleanup(pid, start);
    await execution.catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

for (const mode of ["known", "reused", "unknown", "marked", "denied"] as const) {
  test(`WF-04-01 AC3/AC5/AC6: group incarnation after leader exit (${mode})`, async (t) => {
    const { default: fs } = await import("node:fs");
    const { default: childProcess, ChildProcess } = await import("node:child_process");
    const { syncBuiltinESMExports } = await import("node:module");
    const leader = 700001;
    const member = 700002;
    const child = Object.assign(new ChildProcess(), { pid: leader });
    let phase: "running" | "orphan" | "term" | "killed" = "running";
    let executionId = "";
    const read = fs.readFileSync;
    const stat = (pid: number, start: number) => {
      const fields = ["S", "1", String(leader), ...Array<string>(16).fill("0"), String(start)];
      return `${pid} (fixture) ${fields.join(" ")}`;
    };
    const missing = () => {
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    };
    t.mock.method(childProcess, "spawn", (_file: unknown, _args: unknown, options: { env: NodeJS.ProcessEnv }) => {
      executionId = options.env.AGENTIC_PROCESS_EXECUTION ?? "";
      setImmediate(() => {
        phase = "orphan";
        child.emit("close", 0, null);
      });
      return child;
    });
    t.mock.method(fs, "readdirSync", () => [String(leader), String(member)]);
    t.mock.method(fs, "readFileSync", (path: unknown, ...options: unknown[]) => {
      if (path === `/proc/${leader}/stat`) return phase === "running" ? stat(leader, 100) : missing();
      if (path === `/proc/${member}/stat`) {
        if (phase === "killed" || (phase === "running" && ["unknown", "marked", "denied"].includes(mode)))
          return missing();
        return stat(member, mode === "reused" && phase === "term" ? 300 : 200);
      }
      if (path === `/proc/${member}/environ`) {
        if (mode === "denied") throw Object.assign(new Error("unreadable witness"), { code: "EACCES" });
        return mode === "marked" ? `AGENTIC_PROCESS_EXECUTION=${executionId}\0` : "";
      }
      return Reflect.apply(read, fs, [path, ...options]);
    });
    const signals: [number, NodeJS.Signals][] = [];
    t.mock.method(process, "kill", (pid: number, signal: NodeJS.Signals) => {
      signals.push([pid, signal]);
      phase = signal === "SIGKILL" ? "killed" : "term";
      return true;
    });
    syncBuiltinESMExports();
    try {
      const execution = new ProcessExecutor({ killGraceMs: 1 }).execute(["fixture"], {
        cwd: process.cwd(),
        timeoutMs: 1000,
      });
      if (mode === "reused" || mode === "unknown")
        await assert.rejects(execution, { code: "PROCESS_GROUP_OWNERSHIP_UNCERTAIN" });
      else if (mode === "denied")
        await assert.rejects(execution, (error: unknown) => {
          assert(error instanceof WorkflowError);
          assert.equal(error.code, "PROCESS_GROUP_CLEANUP_FAILED");
          assert.match(error.message, /manual-recovery/u);
          assert.deepEqual(error.cause, Object.assign(new Error("unreadable witness"), { code: "EACCES" }));
          return true;
        });
      else {
        assert.equal((await execution).termination, "signal");
        assert.equal(phase, "killed");
      }
      const expected: [number, NodeJS.Signals][] =
        mode === "unknown" || mode === "denied"
          ? []
          : mode === "reused"
            ? [[-leader, "SIGTERM"]]
            : [
                [-leader, "SIGTERM"],
                [-leader, "SIGKILL"],
              ];
      assert.deepEqual(signals, expected);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}
