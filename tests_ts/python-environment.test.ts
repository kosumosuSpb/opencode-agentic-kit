import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProcessExecution, ProcessExecutorContract } from "../src/core/tdd.ts";
import { PythonEnvironment, renderEnvironment } from "../src/infrastructure/python-environment.ts";
import { PythonQualityProfile } from "../src/infrastructure/python-quality-profile.ts";

function fixture(managed = false) {
  const root = mkdtempSync(join(tmpdir(), "ak-environment-"));
  execFileSync("git", ["init", "-q", root]);
  const python = join(root, "system-python");
  const uv = join(root, "trusted-uv");
  writeFileSync(python, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(uv, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const profile = new PythonQualityProfile(root, {
    trustedPythonExecutable: python,
    trustedUvExecutable: uv,
    ...(managed
      ? {}
      : {
          trustedCrapperExecutable: join(root, "crapper"),
          trustedDryerExecutable: join(root, "dryer"),
          trustedMutatorExecutable: join(root, "mutator"),
        }),
  });
  const commands: string[][] = [];
  let failInstall = false;
  let companionsReady = false;
  let permissiveUmask = false;
  const tools = join(root, ".agentic", "tools", ".venv");
  const createVenv = (target = join(root, ".venv")) => {
    mkdirSync(join(target, "bin"), { recursive: true });
    symlinkSync(python, join(target, "bin", "python"));
  };
  const executor: ProcessExecutorContract = {
    async execute(command) {
      commands.push([...command]);
      let stdout = "";
      let exitCode = 0;
      if (command[0] === join(tools, "bin", "python")) {
        if (command.some((arg) => arg.includes("direct_url.json"))) stdout = JSON.stringify({ ready: companionsReady });
        else if (command.includes("install")) {
          if (failInstall) exitCode = 1;
          else
            for (const name of ["crapper", "dryer", "mutator"]) {
              const path = join(tools, "bin", name);
              writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
              chmodSync(path, permissiveUmask && !command.some((arg) => arg.includes("os.umask")) ? 0o775 : 0o755);
            }
        } else if (command.some((arg) => arg.includes("download(["))) companionsReady = true;
      } else if (command.includes("venv")) createVenv(command.at(-1));
      else if (command.includes("-c")) {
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
      } else if (command.includes("sync")) createVenv();
      else if (command.includes("install") && failInstall) exitCode = 1;
      return {
        command: [...command],
        exitCode,
        signal: null,
        stdout,
        stderr: exitCode === 0 ? "" : "fixture: pip download failed",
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
    permissive: () => {
      permissiveUmask = true;
    },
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
  const install = plan.commands[1];
  assert.ok(install);
  assert.deepEqual(install.slice(0, 8), [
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

test("prepare plans pinned companion packages in a separate project-local environment", async (t) => {
  const f = fixture(true);
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const plan = await f.service.plan();
  const tools = join(f.root, ".agentic", "tools", ".venv");
  assert.ok(plan.commands.some((argv) => argv.includes("venv") && argv.includes(tools)));
  const install = plan.commands.find((argv) => argv[0] === join(tools, "bin", "python") && argv.includes("install"));
  assert.ok(install);
  for (const name of ["crapper", "dryer", "mutator"]) {
    assert.ok(
      install.some((arg) =>
        new RegExp(`^${name} @ git\\+https://github.com/unclebob/${name}.git@[a-f0-9]{40}$`, "u").test(arg),
      ),
    );
  }
  assert.ok(install.includes("tree-sitter==0.26.1"));
  assert.ok(install.includes("tree-sitter-language-pack==1.25.0"));
  assert.ok(
    plan.commands.some(
      (argv) => argv[0] === join(tools, "bin", "python") && argv.some((arg) => arg.includes("download([")),
    ),
  );
  assert.ok(f.commands.every((argv) => !argv.includes("install") && !argv.includes("venv")));
});

test("managed tools are prepared only after reservation and reused on repeat prepare", async (t) => {
  const f = fixture(true);
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.root, "uv.lock"), "version = 1\n");
  writeFileSync(join(f.root, "pyproject.toml"), "[project]\nname = 'fixture'\n");
  const plan = await f.service.plan();
  const result = await f.service.prepare(plan, () => {
    assert.ok(f.commands.every((argv) => !argv.includes("install") && !argv.includes("venv")));
    return () => {};
  });
  assert.equal(result.managedCompanionsReady, true);
  for (const name of ["crapper", "dryer", "mutator"])
    assert.equal(result.companions[name], join(f.root, ".agentic", "tools", ".venv", "bin", name));
  assert.deepEqual((await f.service.plan()).commands, [
    [f.uv, "sync", "--project", f.root, "--locked", "--no-python-downloads"],
  ]);
});

test("managed tools reject symlinked parent directories and do not install outside project", async (t) => {
  const f = fixture(true);
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  symlinkSync(f.root, join(f.root, ".agentic"));
  await assert.rejects(f.service.plan(), /real directory/u);
  assert.ok(f.commands.every((argv) => !argv.includes("install") && !argv.includes("venv")));
});

test("managed installation remains trusted with a group-writable parent umask", async (t) => {
  const f = fixture(true);
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  f.permissive();
  const result = await f.service.prepare(await f.service.plan(), () => () => {});
  assert.equal(result.managedCompanionsReady, true);
  for (const name of ["crapper", "dryer", "mutator"]) assert.ok(result.companions[name]);
  const path = result.companions.crapper;
  assert.ok(path);
  chmodSync(path, 0o775);
  const rejected = await f.service.inspect();
  assert.equal(rejected.companions.crapper, null);
  assert.match(renderEnvironment(rejected), /group\/world writable/u);
  const repaired = await f.service.prepare(await f.service.plan(), () => () => {});
  assert.equal(repaired.companions.crapper, path);
});

test("prepare reports each step before execution and identifies subprocess failures", async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  f.createVenv();
  f.fail();
  const plan = await f.service.plan();
  const progress: string[] = [];
  await assert.rejects(
    f.service.prepare(
      plan,
      () => () => {},
      undefined,
      async (message) => {
        assert.equal(
          f.commands.some((command) => command.includes("install")),
          false,
        );
        progress.push(message);
      },
    ),
    /fixture: pip download failed/u,
  );
  assert.equal(progress.length, 1);
  const [message] = progress;
  assert.ok(message);
  assert.match(message, /1\/1.*install/u);
});
