import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import {
  linuxProcessIdentity,
  OPERATION_OWNER_ENV,
  operationMayExecute,
  operationOwnerId,
  processIsAlive,
} from "../src/process-owner.ts";

const absentPid = 2147483647;

test("operation owners distinguish live, dead, reused PID, and unavailable identities", () => {
  const owner = operationOwnerId();
  assert.equal(processIsAlive(process.pid, owner), true);
  assert.equal(processIsAlive(absentPid, owner), false);
  assert.equal(operationMayExecute(absentPid, owner), true);
  assert(linuxProcessIdentity(process.pid));
  assert.equal(linuxProcessIdentity(absentPid), undefined);
  const reused = owner.replace(/:\d+$/u, ":0");
  assert.notEqual(reused, owner);
  assert.equal(processIsAlive(process.pid, reused), false);
  assert.equal(processIsAlive(process.pid, "legacy-owner"), true);
  assert.equal(operationMayExecute(absentPid, "legacy-owner"), true);
  assert.equal(operationMayExecute(absentPid, "owner:unknown"), true);
});

test("a surviving marked subprocess prevents recovery despite the dead owner PID", async () => {
  const owner = operationOwnerId();
  const child = spawn(process.execPath, ["-e", 'process.stdout.write("ready"); setInterval(() => {}, 1000)'], {
    env: { ...process.env, [OPERATION_OWNER_ENV]: owner },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  try {
    await once(child.stdout, "data");
    assert.equal(processIsAlive(absentPid, owner), false);
    assert.equal(operationMayExecute(absentPid, owner), true);
  } finally {
    child.kill("SIGKILL");
    await closed;
  }
  assert.equal(operationMayExecute(absentPid, owner), true);
});

test("subprocess execution carries the exact owner marker", async () => {
  const { ProcessExecutor } = await import("../src/infrastructure/process-executor.ts");
  const owner = operationOwnerId();
  const result = await new ProcessExecutor().execute(
    [process.execPath, "-e", `process.stdout.write(process.env.${OPERATION_OWNER_ENV})`],
    {
      cwd: process.cwd(),
      timeoutMs: 5000,
      ownerId: owner,
    },
  );
  assert.equal(result.stdout, owner);
});

test("unavailable process information never proves owner death", async (t) => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const owner = operationOwnerId();
  t.mock.method(fs, "readFileSync", () => {
    throw Object.assign(new Error("permission denied"), { code: "EACCES" });
  });
  syncBuiltinESMExports();
  try {
    assert.equal(processIsAlive(process.pid, owner), true);
    assert.equal(operationMayExecute(absentPid, owner), true);
    assert.match(operationOwnerId(), /:unknown$/u);
    assert.throws(() => linuxProcessIdentity(process.pid), { code: "EACCES" });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
