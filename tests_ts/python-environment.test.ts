import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProcessExecution, ProcessExecutorContract } from "../src/core/tdd.ts";
import { PythonEnvironment, renderEnvironment } from "../src/infrastructure/python-environment.ts";
import { PythonQualityProfile } from "../src/infrastructure/python-quality-profile.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ak-environment-"));
  execFileSync("git", ["init", "-q", root]);
  const python = join(root, "system-python");
  const uv = join(root, "trusted-uv");
  writeFileSync(python, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(uv, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const profile = new PythonQualityProfile(root, {
    trustedPythonExecutable: python,
    trustedUvExecutable: uv,
    trustedCrapperExecutable: join(root, "crapper"),
    trustedDryerExecutable: join(root, "dryer"),
    trustedMutatorExecutable: join(root, "mutator"),
  });
  const commands: string[][] = [];
  let failInstall = false;
  const createVenv = () => {
    mkdirSync(join(root, ".venv", "bin"), { recursive: true });
    symlinkSync(python, join(root, ".venv", "bin", "python"));
  };
  const executor: ProcessExecutorContract = {
    async execute(command) {
      commands.push([...command]);
      let stdout = "";
      let exitCode = 0;
      if (command.includes("-c")) {
        const names = JSON.parse(command.at(-1) ?? "[]") as string[];
        stdout = JSON.stringify({
          version: "3.13.5",
          prefix: command[0] === python ? "/usr" : join(root, ".venv"),
          packages: Object.fromEntries(names.map((name) => [name, name === "pip" ? "25.0" : null])),
          packaged: false,
          buildRequirements: [],
          declaredMissing: [],
          declaredUnverified: false,
        });
      } else if (command.includes("venv") || command.includes("sync")) createVenv();
      else if (command.includes("install") && failInstall) exitCode = 1;
      return {
        command: [...command],
        exitCode,
        signal: null,
        stdout,
        stderr: "",
        outputSha256: "f".repeat(64),
        outputExcerpt: "",
        termination: "exit",
        durationMs: 1,
      } satisfies ProcessExecution;
    },
  };
  return {
    root,
    python,
    uv,
    commands,
    service: new PythonEnvironment(root, profile, executor),
    createVenv,
    fail: () => {
      failInstall = true;
    },
  };
}

test("inspect reports missing tools without installing or synchronizing an environment", async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.root, "uv.lock"), "version = 1\n");
  writeFileSync(join(f.root, "pyproject.toml"), "[project]\nname = 'fixture'\n");
  const result = await f.service.inspect();
  assert.equal(result.backend, "uv");
  assert.ok(result.missing.includes("project .venv"));
  assert.ok(result.missing.includes("ruff"));
  assert.ok(result.missing.includes("mutator"));
  assert.ok(
    f.commands.every(
      (command) => !command.includes("sync") && !command.includes("install") && !command.includes("venv"),
    ),
  );
  assert.deepEqual((await f.service.plan()).commands, [
    [f.uv, "sync", "--project", f.root, "--locked", "--no-python-downloads"],
  ]);
});

test("non-uv preparation creates a local venv and installs only after reservation, then reports missing tools", async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.root, "requirements.txt"), "example==1\n");
  const plan = await f.service.plan();
  assert.deepEqual(plan.commands[0], [f.python, "-I", "-m", "venv", join(f.root, ".venv")]);
  assert.deepEqual(plan.commands[1].slice(0, 8), [
    join(f.root, ".venv", "bin", "python"),
    "-I",
    "-m",
    "pip",
    "--require-virtualenv",
    "install",
    "-r",
    join(f.root, "requirements.txt"),
  ]);
  let reserved = false;
  let released = false;
  const result = await f.service.prepare(plan, () => {
    assert.ok(f.commands.every((command) => !command.includes("install") && !command.includes("venv")));
    reserved = true;
    return () => {
      released = true;
    };
  });
  assert.ok(reserved && released);
  assert.equal(result.backend, "venv");
  assert.match(renderEnvironment(result, true), /INCOMPLETE/u);
});

test("changed dependency manifests and symlinked environments fail before mutation", async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const plan = await f.service.plan();
  writeFileSync(join(f.root, "requirements.txt"), "new==2\n");
  await assert.rejects(
    f.service.prepare(plan, () => assert.fail("unexpected reservation")),
    /changed/u,
  );
  symlinkSync(f.root, join(f.root, ".venv"));
  await assert.rejects(f.service.inspect(), /real directory/u);
  assert.ok(f.commands.every((command) => !command.includes("install") && !command.includes("venv")));
});

test("failed installation is not readiness and releases the owned reservation", async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  f.createVenv();
  f.fail();
  let released = false;
  await assert.rejects(
    f.service.prepare(await f.service.plan(), () => () => {
      released = true;
    }),
    /partially changed/u,
  );
  assert.ok(released);
});
