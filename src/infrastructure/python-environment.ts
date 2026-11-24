import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { hasErrorCode, WorkflowError } from "../core/errors.ts";
import { fingerprint } from "../core/fingerprint.ts";
import type { ProcessExecutorContract } from "../core/tdd.ts";
import type { PythonQualityProfile } from "./python-quality-profile.ts";

const QUALITY_PACKAGES = ["ruff", "mypy", "pytest", "pytest-cov", "coverage", "packaging"] as const;
const COMPANIONS = ["crapper", "dryer", "mutator"] as const;
const MANIFESTS = ["uv.lock", "pyproject.toml", "requirements.txt", "requirements-dev.txt", "setup.py", "setup.cfg"];
const PROBE = `
import configparser, importlib.metadata as md, json, os, pathlib, sys, tomllib
root = pathlib.Path(sys.argv[1])
names = json.loads(sys.argv[2])
packages = {}
for name in names:
    try: packages[name] = md.version(name)
    except md.PackageNotFoundError: packages[name] = None
metadata = tomllib.loads((root / 'pyproject.toml').read_text(encoding='utf-8')) if (root / 'pyproject.toml').is_file() else {}
packaged = 'project' in metadata or 'build-system' in metadata or (root / 'setup.py').is_file()
if not packaged and (root / 'setup.cfg').is_file():
    cfg = configparser.ConfigParser(interpolation=None)
    cfg.read(root / 'setup.cfg', encoding='utf-8')
    packaged = cfg.has_option('metadata', 'name')
requirements = metadata.get('build-system', {}).get('requires', ['setuptools', 'wheel'] if packaged else [])
project = metadata.get('project', {})
missing = []
unverified = bool(project.get('dynamic') or (root / 'requirements.txt').is_file() or (root / 'requirements-dev.txt').is_file() or (root / 'setup.py').is_file() or (root / 'setup.cfg').is_file())
try:
    from packaging.requirements import Requirement
    for raw in [*requirements, *project.get('dependencies', [])]:
        req = Requirement(raw)
        if req.marker and not req.marker.evaluate(): continue
        if req.url or req.extras: unverified = True
        try:
            if req.specifier and not req.specifier.contains(md.version(req.name), prereleases=True): missing.append(req.name)
            elif not req.specifier: md.version(req.name)
        except md.PackageNotFoundError: missing.append(req.name)
except ImportError:
    unverified = True
print(json.dumps({'declaredMissing': sorted(set(missing)), 'declaredUnverified': unverified, 'version': sys.version.split()[0], 'prefix': os.path.realpath(sys.prefix), 'packages': packages, 'packaged': packaged, 'buildRequirements': requirements}))
`;

interface Probe {
  version: string;
  prefix: string;
  packages: Record<string, string | null>;
  packaged: boolean;
  buildRequirements: string[];
  declaredMissing: string[];
  declaredUnverified: boolean;
}
export interface EnvironmentInspection {
  backend: "uv" | "venv" | "system";
  manifests: Record<string, string>;
  python: string | null;
  probe: Probe | null;
  uv: string | null;
  companions: Record<string, string | null>;
  missing: string[];
  dependencyCheck: "passed" | "failed" | "not_run";
}
export interface EnvironmentPlan {
  inspection: EnvironmentInspection;
  worktree: string;
  commands: string[][];
}

async function manifests(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const name of MANIFESTS) {
    const path = join(root, name);
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32 * 1024 * 1024)
        throw new WorkflowError("UNSAFE_ENVIRONMENT_MANIFEST", `Expected a regular manifest: ${name}`);
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== stat.size)
          throw new WorkflowError("ENVIRONMENT_CHANGED", `Manifest changed: ${name}`);
        result[name] = createHash("sha256")
          .update(await handle.readFile())
          .digest("hex");
        const after = await handle.stat();
        if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs)
          throw new WorkflowError("ENVIRONMENT_CHANGED", `Manifest changed: ${name}`);
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) throw error;
    }
  }
  return result;
}

function environment(root: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of [
    "PYTHONPATH",
    "PYTHONHOME",
    "VIRTUAL_ENV",
    "CONDA_PREFIX",
    "UV_PROJECT_ENVIRONMENT",
    "UV_NO_SYNC",
    "UV_ACTIVE",
    "PIP_TARGET",
    "PIP_PREFIX",
    "PIP_USER",
    "PIP_ROOT",
    "PIP_DRY_RUN",
    "UV_FROZEN",
    "UV_NO_PROJECT",
  ])
    delete env[key];
  return {
    ...env,
    PYTHONDONTWRITEBYTECODE: "1",
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    PIP_CONFIG_FILE: "/dev/null",
    UV_PROJECT_ENVIRONMENT: join(root, ".venv"),
  };
}

export class PythonEnvironment {
  readonly root: string;
  readonly profile: PythonQualityProfile;
  readonly executor: ProcessExecutorContract;

  constructor(root: string, profile: PythonQualityProfile, executor: ProcessExecutorContract) {
    this.root = root;
    this.profile = profile;
    this.executor = executor;
  }

  async inspect(signal?: AbortSignal): Promise<EnvironmentInspection> {
    signal?.throwIfAborted();
    const files = await manifests(this.root);
    const projectPython = await this.profile.projectPython();
    const backend = files["uv.lock"] ? "uv" : projectPython ? "venv" : "system";
    const missing: string[] = [];
    const optional = async (resolve: () => Promise<string>, code: string): Promise<string | null> => {
      try {
        return await resolve();
      } catch (error) {
        if (!hasErrorCode(error, code)) throw error;
        return null;
      }
    };
    const uv = backend === "uv" ? await optional(() => this.profile.uvExecutable(), "MISSING_QUALITY_TOOL") : null;
    if (backend === "uv" && !uv) missing.push("uv");
    const python = projectPython ?? (await optional(() => this.profile.systemPython(), "MISSING_PYTHON_ENVIRONMENT"));
    if (!projectPython) missing.push("project .venv");
    if (!python) missing.push("Python interpreter");
    let probe: Probe | null = null;
    let dependencyCheck: EnvironmentInspection["dependencyCheck"] = "not_run";
    if (python) {
      const names = [...QUALITY_PACKAGES, "pip", "setuptools", "wheel"];
      const result = await this.executor.execute([python, "-I", "-B", "-c", PROBE, this.root, JSON.stringify(names)], {
        cwd: this.root,
        env: environment(this.root),
        timeoutMs: 15_000,
        signal,
      });
      signal?.throwIfAborted();
      try {
        if (result.exitCode !== 0 || result.termination !== "exit") throw new Error("probe failed");
        probe = JSON.parse(result.stdout) as Probe;
        if (
          !/^\d+\.\d+\.\d+/u.test(probe.version) ||
          typeof probe.prefix !== "string" ||
          !probe.prefix.startsWith("/") ||
          (projectPython && probe.prefix !== join(this.root, ".venv")) ||
          typeof probe.packaged !== "boolean" ||
          !Array.isArray(probe.declaredMissing) ||
          !probe.declaredMissing.every((item) => typeof item === "string") ||
          typeof probe.declaredUnverified !== "boolean" ||
          !Array.isArray(probe.buildRequirements) ||
          !probe.buildRequirements.every(
            (item) => typeof item === "string" && item.trim() === item && !!item && !item.startsWith("-"),
          ) ||
          !names.every(
            (name) =>
              probe?.packages[name] === null || (typeof probe?.packages[name] === "string" && !!probe.packages[name]),
          )
        )
          throw new Error("invalid probe");
      } catch (error) {
        throw new WorkflowError(
          "ENVIRONMENT_PROBE_FAILED",
          "Python or project metadata could not be verified",
          undefined,
          error,
        );
      }
      for (const name of QUALITY_PACKAGES) if (!probe.packages[name]) missing.push(name);
      for (const name of probe.declaredMissing) missing.push(`declared dependency: ${name}`);
      if (backend !== "uv" && !probe.packages.pip) missing.push("pip");
      if (probe.packages.pip) {
        const check = await this.executor.execute([python, "-I", "-B", "-m", "pip", "check"], {
          cwd: this.root,
          env: environment(this.root),
          timeoutMs: 15_000,
          signal,
        });
        signal?.throwIfAborted();
        dependencyCheck = check.termination === "exit" && check.exitCode === 0 ? "passed" : "failed";
        if (dependencyCheck === "failed") missing.push("installed dependency consistency (pip check)");
      }
    }
    const companions: Record<string, string | null> = {};
    for (const name of COMPANIONS) {
      companions[name] = await optional(() => this.profile.companionExecutable(name), "MISSING_QUALITY_TOOL");
      if (!companions[name]) missing.push(name);
    }
    signal?.throwIfAborted();
    if (!isDeepStrictEqual(files, await manifests(this.root)))
      throw new WorkflowError("ENVIRONMENT_CHANGED", "Project manifests changed during inspection");
    return { backend, manifests: files, python, probe, uv, companions, missing, dependencyCheck };
  }

  async plan(signal?: AbortSignal): Promise<EnvironmentPlan> {
    const worktree = await fingerprint(this.root);
    const inspection = await this.inspect(signal);
    const commands: string[][] = [];
    const python = join(this.root, ".venv", "bin", "python");
    if (inspection.backend === "uv") {
      if (!inspection.uv || !inspection.manifests["pyproject.toml"])
        throw new WorkflowError(
          "ENVIRONMENT_PREPARE_BLOCKED",
          "Locked uv preparation needs trusted uv and pyproject.toml",
        );
      commands.push([inspection.uv, "sync", "--project", this.root, "--locked", "--no-python-downloads"]);
    } else {
      if (!inspection.python || !inspection.probe)
        throw new WorkflowError(
          "ENVIRONMENT_PREPARE_BLOCKED",
          "Install a trusted system Python with venv support first",
        );
      if (inspection.backend === "system")
        commands.push([inspection.python, "-I", "-m", "venv", join(this.root, ".venv")]);
      else if (!inspection.probe.packages.pip)
        throw new WorkflowError("ENVIRONMENT_PREPARE_BLOCKED", "Existing .venv has no pip; repair it explicitly");
      const requirements = ["requirements.txt", "requirements-dev.txt"].filter((name) => inspection.manifests[name]);
      const dependencies = [...new Set([...QUALITY_PACKAGES, ...inspection.probe.buildRequirements])];
      commands.push([
        python,
        "-I",
        "-m",
        "pip",
        "--require-virtualenv",
        "install",
        ...requirements.flatMap((name) => ["-r", join(this.root, name)]),
        "--",
        ...dependencies,
        ...(inspection.probe.packaged ? [this.root] : []),
      ]);
    }
    signal?.throwIfAborted();
    if (worktree !== (await fingerprint(this.root)))
      throw new WorkflowError("ENVIRONMENT_CHANGED", "Worktree changed while preparing the plan");
    return { inspection, worktree, commands };
  }

  /** Recompute after confirmation, then acquire the durable reservation before any mutating command. */
  async prepare(
    plan: EnvironmentPlan,
    reserve: () => () => void,
    signal?: AbortSignal,
  ): Promise<EnvironmentInspection> {
    if (!isDeepStrictEqual(plan, await this.plan(signal)))
      throw new WorkflowError(
        "ENVIRONMENT_CHANGED",
        "Environment or dependency inputs changed; confirm /env prepare again",
      );
    signal?.throwIfAborted();
    const release = reserve();
    let safeToRelease = true;
    try {
      for (const command of plan.commands) {
        signal?.throwIfAborted();
        if (!isDeepStrictEqual(plan.inspection.manifests, await manifests(this.root)))
          throw new WorkflowError("ENVIRONMENT_CHANGED", "Dependency manifests changed during preparation");
        // Never fall back to system pip; revalidate the newly created project interpreter.
        if (command[0] === join(this.root, ".venv", "bin", "python")) {
          const current = await this.inspect(signal);
          if (current.backend !== "venv" || current.python !== command[0] || !current.probe?.packages.pip)
            throw new WorkflowError("ENVIRONMENT_PREPARE_BLOCKED", "Project virtual environment or pip is unavailable");
        } else if (plan.inspection.backend === "uv") {
          if ((await this.profile.uvExecutable()) !== command[0])
            throw new WorkflowError("ENVIRONMENT_CHANGED", "uv executable changed");
          await this.profile.projectPython();
        } else if (
          (await this.profile.systemPython()) !== command[0] ||
          (await this.profile.projectPython()) !== undefined
        ) {
          throw new WorkflowError("ENVIRONMENT_CHANGED", "Python or project environment changed");
        }
        // A rejected executor may mean termination of its process group could not be proven.
        safeToRelease = false;
        const result = await this.executor.execute(command, {
          cwd: this.root,
          env: environment(this.root),
          timeoutMs: 10 * 60_000,
          signal,
        });
        safeToRelease = true;
        signal?.throwIfAborted();
        if (result.termination !== "exit" || result.exitCode !== 0)
          throw new WorkflowError(
            "ENVIRONMENT_PREPARE_FAILED",
            `Preparation failed: ${command[0]} (${result.termination}, exit ${result.exitCode}); environment may be partially changed`,
          );
      }
      const inspection = await this.inspect(signal);
      if (!isDeepStrictEqual(plan.inspection.manifests, inspection.manifests))
        throw new WorkflowError("ENVIRONMENT_CHANGED", "Dependency manifests changed during preparation");
      return inspection;
    } finally {
      if (safeToRelease) release();
    }
  }
}

export function renderEnvironment(result: EnvironmentInspection, prepared = false): string {
  return [
    prepared
      ? result.missing.length
        ? "ENVIRONMENT PREPARATION INCOMPLETE"
        : "ENVIRONMENT PREPARATION FINISHED"
      : "ENVIRONMENT INSPECTION",
    `backend: ${result.backend}`,
    `python: ${result.python ?? "missing"}`,
    `uv: ${result.uv ?? "not selected or missing"}`,
    `version: ${result.probe?.version ?? "unknown"}`,
    `dependency manifests: ${Object.keys(result.manifests).join(", ") || "none"}`,
    `packages: ${JSON.stringify(result.probe?.packages ?? {})}`,
    `declared dependency verification: ${result.probe?.declaredUnverified === false ? "checked static metadata" : "partial; requirements files, dynamic metadata or unavailable packaging"}`,
    `installed dependency check: ${result.dependencyCheck}`,
    `companions (executable paths): ${JSON.stringify(result.companions)}`,
    `missing or unverified: ${result.missing.join(", ") || "none detected"}`,
    `ENVIRONMENT: ${result.missing.length === 0 ? "OK" : "NOT OK"}`,
    "Inspection is not Quality readiness; companion behavior, complete project dependency resolution, and build/test checks are verified separately.",
  ].join("\n");
}
