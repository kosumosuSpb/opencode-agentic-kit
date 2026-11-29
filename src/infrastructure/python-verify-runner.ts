import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { isProcessCleanupUnconfirmed, WorkflowError } from "../core/errors.ts";
import type {
  CommandJournal,
  QualityCommand,
  QualityCommandRecord,
  QualityCoverageEvidence,
  QualityFullEvidence,
  QualityMetricEvidence,
  QualityMutationEvidence,
  QualityPendingEvidence,
  QualityRun,
  QualityVerifyBinding,
  QualityVerifyEvidence,
  QualityVerifyPlan,
  QualityWheelResult,
} from "../core/quality.ts";
import { copyProjectFiles } from "./project-file-copy.ts";

const COVERAGE_MARKER = "AGENTIC_COVERAGE_EVIDENCE=";
const WHEEL_MARKER = "AGENTIC_WHEEL_EVIDENCE=";
const APPLICABILITY_MARKER = "AGENTIC_WHEEL_APPLICABILITY=";
const TOOLCHAIN_MARKER = "AGENTIC_PYTEST_TOOLCHAIN=";
export const PYTHON_PROBE_MARKER = "AGENTIC_PYTHON_PROBE=";
export const VERSION_PATTERNS = [
  /^ruff\s+\d+\.\d+(?:\.\d+)?(?:\s|$)/imu,
  /^mypy\s+\d+\.\d+(?:\.\d+)?(?:\s|$)/imu,
  /^pytest\s+\d+\.\d+(?:\.\d+)?(?:\s|$)/imu,
] as const;
const COVERAGE_VALIDATOR = `
import ast, hashlib, json, pathlib, re, sys
project = pathlib.Path(sys.argv[1]).resolve()
report = pathlib.Path(sys.argv[2])
expected = json.loads(sys.argv[3])
if not report.is_file() or report.stat().st_size == 0:
    raise RuntimeError('MISSING_COVERAGE_ARTIFACT')
allowed = {}
for item in expected:
    relative = pathlib.PurePosixPath(item)
    if relative.is_absolute() or '..' in relative.parts:
        raise RuntimeError('INVALID_COVERAGE_SOURCE: unsafe relative path')
    source = (project / pathlib.Path(*relative.parts)).resolve()
    if source != project and project not in source.parents:
        raise RuntimeError('INVALID_COVERAGE_SOURCE: source escaped project')
    if not source.is_file() or source.is_symlink():
        raise RuntimeError('INVALID_COVERAGE_SOURCE: missing or symlink source')
    allowed[source] = item
records = {}
current = None
for raw in report.read_text(encoding='utf-8').splitlines():
    if raw.startswith('SF:'):
        if current is not None or len(raw) == 3:
            raise RuntimeError('INVALID_COVERAGE_ARTIFACT: contradictory SF record')
        candidate = pathlib.Path(raw[3:])
        current = (candidate if candidate.is_absolute() else project / candidate).resolve()
        if current != project and project not in current.parents:
            raise RuntimeError('INVALID_COVERAGE_ARTIFACT: source escaped project')
        if current not in allowed or current in records:
            raise RuntimeError(f'INVALID_COVERAGE_ARTIFACT: unexpected or duplicate source {current}')
        records[current] = {}
    elif raw.startswith('DA:'):
        if current is None or re.fullmatch(r'DA:[1-9][0-9]*,[0-9]+(?:,.*)?', raw) is None:
            raise RuntimeError('INVALID_COVERAGE_ARTIFACT: malformed DA record')
        line, hits = raw[3:].split(',', 2)[:2]
        if line in records[current] and records[current][line] != hits:
            raise RuntimeError('INVALID_COVERAGE_ARTIFACT: contradictory DA record')
        records[current][line] = hits
    elif raw == 'end_of_record':
        if current is None:
            raise RuntimeError('INVALID_COVERAGE_ARTIFACT: orphan end_of_record')
        current = None
if current is not None:
    raise RuntimeError('INVALID_COVERAGE_ARTIFACT: unterminated record')
if set(records) != set(allowed):
    raise RuntimeError('INVALID_COVERAGE_ARTIFACT: required sources are missing')
for source, lines in records.items():
    module = ast.parse(source.read_text(encoding='utf-8'), filename=str(source))
    body = module.body
    if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) and isinstance(body[0].value.value, str):
        body = body[1:]
    if body and not lines:
        raise RuntimeError('INVALID_COVERAGE_ARTIFACT: executable source has no DA records')
payload = {
    'schema': 1,
    'sha256': hashlib.sha256(report.read_bytes()).hexdigest(),
    'sources': [allowed[path] for path in sorted(records, key=lambda item: allowed[item])],
    'source_records': len(records),
    'line_records': sum(len(lines) for lines in records.values()),
}
print(${JSON.stringify(COVERAGE_MARKER)} + json.dumps(payload, sort_keys=True))
`.trim();

const APPLICABILITY_PROBE = `
import configparser, json, pathlib, sys, tomllib
project = pathlib.Path(sys.argv[1])
try:
    pyproject = project / 'pyproject.toml'
    result = None
    if pyproject.exists():
        if not pyproject.is_file() or pyproject.is_symlink():
            raise ValueError('pyproject.toml must be a regular file')
        metadata = tomllib.loads(pyproject.read_text(encoding='utf-8'))
        if isinstance(metadata.get('build-system'), dict):
            result = {'applicable': True, 'reason': 'pyproject.toml declares build-system'}
        elif isinstance(metadata.get('project'), dict):
            result = {'applicable': True, 'reason': 'pyproject.toml declares project metadata'}
        else:
            result = {'applicable': False, 'reason': 'pyproject.toml contains tool configuration only'}
    setup_py = project / 'setup.py'
    if result is None or result['applicable'] is False:
        if setup_py.exists():
            if not setup_py.is_file() or setup_py.is_symlink():
                raise ValueError('setup.py must be a regular file')
            result = {'applicable': True, 'reason': 'legacy setup.py packaging metadata'}
    setup_cfg = project / 'setup.cfg'
    if (result is None or result['applicable'] is False) and setup_cfg.exists():
        if not setup_cfg.is_file() or setup_cfg.is_symlink():
            raise ValueError('setup.cfg must be a regular file')
        parser = configparser.ConfigParser(interpolation=None)
        parser.read_string(setup_cfg.read_text(encoding='utf-8'))
        if parser.has_section('metadata') and parser.has_option('metadata', 'name'):
            result = {'applicable': True, 'reason': 'legacy setup.cfg packaging metadata'}
    if result is None:
        result = {'applicable': False, 'reason': 'no supported Python packaging metadata'}
    payload = {'schema': 1, 'status': 'valid', **result}
except Exception as error:
    payload = {'schema': 1, 'status': 'invalid', 'reason': f'{type(error).__name__}: {error}'}
print(${JSON.stringify(APPLICABILITY_MARKER)} + json.dumps(payload, sort_keys=True))
`.trim();

const WHEEL_INSPECTOR = `
import hashlib, json, pathlib, sys, zipfile
wheel = pathlib.Path(sys.argv[1])
with zipfile.ZipFile(wheel) as archive:
    names = archive.namelist()
    declared = [name for name in names if name.endswith('.dist-info/top_level.txt')]
    imports = {line.strip() for name in declared for line in archive.read(name).decode('utf-8').splitlines()}
    if not imports:
        imports = {name.split('/')[0].removesuffix('.py') for name in names if name and not name.split('/')[0].endswith(('.dist-info', '.data'))}
imports = sorted(name for name in imports if name.isidentifier())
if not imports:
    raise RuntimeError('WHEEL_NO_IMPORTABLE_MODULES')
payload = {'schema': 1, 'artifact': wheel.name, 'sha256': hashlib.sha256(wheel.read_bytes()).hexdigest(), 'imports': imports}
print(${JSON.stringify(WHEEL_MARKER)} + json.dumps(payload, sort_keys=True))
`.trim();

const WHEEL_PROVENANCE = `
import importlib, json, pathlib, sys
site = pathlib.Path(sys.argv[1]).resolve()
source = pathlib.Path(sys.argv[2]).resolve()
names = json.loads(sys.argv[3])
kept = []
for entry in sys.path:
    if not entry:
        continue
    resolved = pathlib.Path(entry).resolve()
    if resolved == source or source in resolved.parents:
        continue
    kept.append(entry)
sys.path[:] = [str(site), *kept]
result = {}
for name in names:
    module = importlib.import_module(name)
    origins = []
    filename = getattr(module, '__file__', None)
    if filename:
        origins.append(pathlib.Path(filename).resolve())
    module_path = getattr(module, '__path__', None)
    if module_path:
        origins.extend(pathlib.Path(item).resolve() for item in module_path)
    if not origins or any(origin != site and site not in origin.parents for origin in origins):
        raise RuntimeError(f'{name} imported outside wheel target: {origins}')
    result[name] = [str(origin) for origin in origins]
print(json.dumps({'imports': result, 'source_root_excluded': True}, sort_keys=True))
`.trim();

const PYTEST_TOOLCHAIN = `
import importlib.metadata as metadata, json, pathlib, re, sysconfig
from packaging.requirements import Requirement
purelib = pathlib.Path(sysconfig.get_paths()['purelib']).resolve()
queue = ['pytest']
seen = set()
files = set()
while queue:
    name = queue.pop()
    key = re.sub(r'[-_.]+', '-', name).lower()
    if key in seen:
        continue
    seen.add(key)
    distribution = metadata.distribution(name)
    for item in distribution.files or ():
        source = pathlib.Path(distribution.locate_file(item)).resolve()
        if source.is_file() and (source == purelib or purelib in source.parents):
            files.add(str(source.relative_to(purelib)))
    for raw_requirement in distribution.requires or ():
        requirement = Requirement(raw_requirement)
        if requirement.marker and not requirement.marker.evaluate({'extra': ''}):
            continue
        queue.append(requirement.name)
print(${JSON.stringify(TOOLCHAIN_MARKER)} + json.dumps({'schema': 1, 'purelib': str(purelib), 'files': sorted(files)}, sort_keys=True))
`.trim();

const WHEEL_SMOKE = `
# AGENTIC_WHEEL_TEST_BRIDGE_V1
import os, pathlib, runpy, sys
site = pathlib.Path(sys.argv[1]).resolve()
tests = pathlib.Path(sys.argv[2]).resolve()
source = pathlib.Path(sys.argv[3]).resolve()
toolsite = pathlib.Path(sys.argv[4]).resolve()
kept = []
for entry in sys.path:
    if not entry:
        continue
    resolved = pathlib.Path(entry).resolve()
    if resolved == source or source in resolved.parents:
        continue
    kept.append(entry)
sys.path[:] = [str(site), *kept, str(toolsite)]
if any((resolved := pathlib.Path(entry).resolve()) == source or source in resolved.parents for entry in sys.path if entry):
    raise RuntimeError('source project leaked into isolated sys.path')
os.chdir(tests)
bridge = runpy.run_path(sys.argv[5])
report = bridge['Report']('pytest', sys.argv[7])
code = bridge['run_pytest'](report, ['-q', str(tests), '-c', '/dev/null'])
bridge['write_report'](report, sys.argv[6], code)
raise SystemExit(code)
`.trim();

interface PythonVerifyRunnerOptions {
  root: string;
  python: [string, ...string[]];
  crapper: string;
  dryer: string;
  mutator?: string;
  sources: string[];
  tests: string[];
  lint: string[];
  inventory: string[];
  binding: QualityVerifyBinding;
  pythonProbe: string;
}

interface CoverageWorkspace {
  root: string;
  lcov: string;
  artifact: string;
  sha256: string;
  sourceSha256: Record<string, string>;
}

interface MutationTotals {
  killed: number;
  survived: number;
  uncovered: number;
  sites: number;
  score: number | null;
}

function command(kind: QualityCommand["kind"], tool: string, value: string[]): QualityCommand {
  return { kind, tool, command: value };
}

function parseMarker(output: string, marker: string, errorCode: string): Record<string, unknown> {
  const line = output.split(/\r?\n/u).find((item) => item.startsWith(marker));
  try {
    const parsed: unknown = line === undefined ? undefined : JSON.parse(line.slice(marker.length));
    if (typeof parsed !== "object" || parsed === null) throw new Error("invalid marker");
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new WorkflowError(errorCode, `${marker.slice(0, -1)} output is missing or invalid`, undefined, error);
  }
}

function validHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=,@%+-]+$/u.test(value)) return value;
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function mutationTotalLine(output: string): string {
  const lines = output.split(/\r?\n/u).filter((line) => /^Total\s+/u.test(line));
  const [total, duplicate] = lines;
  if (total === undefined || duplicate !== undefined) {
    throw new WorkflowError("INVALID_MUTATION_OUTPUT", "Mutator returned no unique Total evidence");
  }
  return total;
}

function mutationTotals(output: string): MutationTotals {
  const match = mutationTotalLine(output).match(/\s(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(n\/a|\d+(?:\.\d+)?)%?\s*$/u);
  if (match === null) throw new WorkflowError("INVALID_MUTATION_OUTPUT", "Mutator Total evidence is malformed");
  const [, killedRaw, survivedRaw, uncoveredRaw, sitesRaw, scoreRaw] = match;
  const killed = Number(killedRaw);
  const survived = Number(survivedRaw);
  const uncovered = Number(uncoveredRaw);
  const sites = Number(sitesRaw);
  const processed = killed + survived;
  const score = scoreRaw === "n/a" ? null : Number(scoreRaw) / 100;
  const expected = processed === 0 ? null : killed / processed;
  if (
    ![killed, survived, uncovered, sites].every(Number.isSafeInteger) ||
    killed < 0 ||
    survived < 0 ||
    uncovered < 0 ||
    sites < 0 ||
    sites !== processed + uncovered ||
    (expected === null ? score !== null : score === null || Math.abs(score - expected) > 0.0005)
  ) {
    throw new WorkflowError("INVALID_MUTATION_OUTPUT", "Mutator counts or score are contradictory");
  }
  return { killed, survived, uncovered, sites, score };
}

/** Finalize artifacts only once subprocess execution is known to have stopped. */
async function finalizeProcessWork(finalize: () => Promise<void>, failure: unknown): Promise<void> {
  if (!isProcessCleanupUnconfirmed(failure)) await finalize();
}

export class PythonVerifyRunner implements QualityVerifyPlan {
  readonly sources: string[];
  readonly tests: string[];
  readonly #options: PythonVerifyRunnerOptions;
  #coverage: QualityCoverageEvidence | null = null;
  #crapper: QualityMetricEvidence | null = null;
  #dryer: QualityMetricEvidence | null = null;
  #mutation: QualityMutationEvidence | null = null;
  #wheel: QualityWheelResult = {
    applicable: null,
    status: "not_run",
    reason: "VERIFY has not evaluated wheel applicability",
  };

  constructor(options: PythonVerifyRunnerOptions) {
    this.#options = options;
    this.sources = [...options.sources];
    this.tests = [...options.tests];
  }

  get expectedPythonPrefix(): string | null {
    const executable = this.#options.python[0];
    return executable === join(this.#options.root, ".venv", "bin", "python") ||
      this.#options.python.includes("--no-sync")
      ? join(this.#options.root, ".venv")
      : null;
  }

  get supportsFull(): boolean {
    return this.#options.mutator !== undefined;
  }

  async assertEvidence(run: QualityRun): Promise<void> {
    const code = run.level === "full" ? "INVALID_FULL_RECEIPT" : "INVALID_VERIFY_RECEIPT";
    const probes = this.#toolProbes(run.level === "full");
    for (const [index, { evidencePattern }] of probes.entries()) {
      if (!evidencePattern.test(run.commands[index]?.outputExcerpt ?? "")) {
        throw new WorkflowError(code, `${run.level.toUpperCase()} tool probe is invalid at step ${index}`);
      }
    }
    this.#assertCommandJournal(run, probes);
    const runKey = createHash("sha256").update(run.id).digest("hex");
    const expectedArtifact = `target/coverage/python/runs/${runKey}/lcov.info`;
    if (run.coverage?.artifact !== expectedArtifact) {
      throw new WorkflowError(code, `${run.level.toUpperCase()} coverage artifact is not bound to its run`);
    }
    const artifact = join(this.#options.root, ...expectedArtifact.split("/"));
    try {
      const metadata = await lstat(artifact);
      if (!metadata.isFile() || metadata.isSymbolicLink() || (await realpath(artifact)) !== artifact)
        throw new Error("unsafe");
    } catch (error) {
      throw new WorkflowError(code, `Published ${run.level.toUpperCase()} LCOV is missing or unsafe`, undefined, error);
    }
    const sha256 = createHash("sha256")
      .update(await readFile(artifact))
      .digest("hex");
    if (sha256 !== run.coverage.sha256) {
      throw new WorkflowError(code, `Published ${run.level.toUpperCase()} LCOV does not match its receipt`);
    }
    if (run.level === "full") this.#assertMutationReceipt(run);
  }

  #assertMutationReceipt(run: QualityRun): void {
    const record = run.commands.find(({ kind, tool }) => kind === "check" && tool === "mutator");
    if (
      record === undefined ||
      run.mutation?.status !== "verified" ||
      record.outputSha256 !== run.mutation.outputSha256
    ) {
      throw new WorkflowError("INVALID_FULL_RECEIPT", "FULL Mutator command is not bound to Mutation Evidence");
    }
    const totals = mutationTotals(record.outputExcerpt);
    const processed = totals.killed + totals.survived;
    if (
      totals.score === null ||
      run.mutation.processed !== processed ||
      run.mutation.killed !== totals.killed ||
      run.mutation.survived !== totals.survived ||
      run.mutation.uncovered !== totals.uncovered ||
      Math.abs(run.mutation.score - totals.score) > 0.0005
    ) {
      throw new WorkflowError("INVALID_FULL_RECEIPT", "FULL Mutation Evidence differs from Mutator output");
    }
  }

  snapshot(): QualityPendingEvidence {
    return {
      coverage: this.#coverage === null ? null : structuredClone(this.#coverage),
      crapper: this.#crapper === null ? null : { ...this.#crapper },
      dryer: this.#dryer === null ? null : { ...this.#dryer },
      mutation: this.#mutation === null ? null : { ...this.#mutation },
      wheel: structuredClone(this.#wheel),
    };
  }

  #assertCommandJournal(run: QualityRun, probes: readonly QualityCommand[]): void {
    const commands = run.commands;
    const full = run.level === "full";
    const coverageIndex = full ? 11 : 10;
    const configArgument = commands[coverageIndex]?.command.find((value) => value.startsWith("--cov-config="));
    if (configArgument === undefined) this.#invalidCommand(coverageIndex + 1, run.level);
    const config = configArgument.slice("--cov-config=".length);
    const scratch = dirname(config);
    const runKey = createHash("sha256").update(run.id).digest("hex");
    const target = join(this.#options.root, "target", "coverage", "python");
    if (dirname(scratch) !== target || !basename(scratch).startsWith(`.verify-${runKey}-`)) {
      this.#invalidCommand(coverageIndex + 1, run.level);
    }
    const data = join(scratch, ".coverage");
    const lcov = join(scratch, "target", "coverage", "python", "lcov.info");
    const module = (name: string, ...args: string[]) => [...this.#options.python, "-m", name, ...args];
    const expected: QualityCommand[] = [
      ...probes,
      command("check", "ruff-check", module("ruff", "check", "--", ...this.#options.lint)),
      command("check", "ruff-format", module("ruff", "format", "--check", "--", ...this.#options.lint)),
      command("check", "mypy", module("mypy", "--", ...this.sources)),
      command(
        "check",
        "pytest-coverage",
        module("pytest", "-q", "--cov=.", "--cov-report=", `--cov-config=${config}`, "--", ...this.tests),
      ),
      command(
        "check",
        "coverage-lcov",
        module("coverage", "lcov", `--data-file=${data}`, `--include=${this.sources.join(",")}`, "-o", lcov),
      ),
      command("check", "coverage-validate", [
        ...this.#options.python,
        "-I",
        "-c",
        COVERAGE_VALIDATOR,
        this.#options.root,
        lcov,
        JSON.stringify(this.sources),
      ]),
      command("check", "crapper", [
        this.#options.crapper,
        "--use-existing-coverage",
        "--threshold",
        "10",
        ...this.sources,
      ]),
      command("check", "dryer", [this.#options.dryer, "--threshold", "0.8", ...this.sources]),
      ...(full && this.#options.mutator !== undefined
        ? [
            command("check", "mutator", [
              this.#options.mutator,
              "--root",
              scratch,
              "--use-existing-coverage",
              "--mutate-all",
              "--test-command",
              this.#mutationTestCommand(),
              "--max-workers",
              "2",
              ...this.sources,
            ]),
          ]
        : []),
      command("check", "wheel-applicability", [
        ...this.#options.python,
        "-I",
        "-c",
        APPLICABILITY_PROBE,
        this.#options.root,
      ]),
    ];
    for (const [index, step] of expected.entries()) this.#assertCommand(commands[index], step, index, run.level);
    if (run.wheel.status === "verified") this.#assertWheelCommands(run, expected.length);
  }

  #assertWheelCommands(run: QualityRun, offset: number): void {
    if (run.wheel.status !== "verified" || run.wheel.artifact === undefined || run.wheel.imports === undefined) return;
    const build = run.commands[offset]?.command;
    if (build === undefined) this.#invalidCommand(offset + 1, run.level);
    const uv = basename(this.#options.python[0]) === "uv";
    const distIndex = build.indexOf(uv ? "--out-dir" : "--wheel-dir");
    const dist = build[distIndex + 1];
    if (distIndex < 0 || dist === undefined) this.#invalidCommand(offset + 1, run.level);
    const scratch = dirname(dist);
    if (dirname(scratch) !== tmpdir() || !basename(scratch).startsWith("agentic-wheel-"))
      this.#invalidCommand(offset + 1, run.level);
    const site = join(scratch, "site");
    const source = join(scratch, "source");
    const wheel = join(dist, run.wheel.artifact);
    const expectedBuild = uv
      ? [
          this.#options.python[0],
          "build",
          "--wheel",
          "--no-build-isolation",
          "--offline",
          "--no-python-downloads",
          "--out-dir",
          dist,
          source,
        ]
      : [
          ...this.#options.python,
          "-m",
          "pip",
          "wheel",
          "--no-deps",
          "--no-build-isolation",
          "--wheel-dir",
          dist,
          source,
        ];
    const install = uv
      ? [this.#options.python[0], "pip", "install", "--offline", "--target", site, "--no-deps", wheel]
      : [...this.#options.python, "-m", "pip", "install", "--no-deps", "--target", site, wheel];
    const expected = [
      command("check", "wheel-build", expectedBuild),
      command("check", "wheel-inspect", [...this.#options.python, "-I", "-c", WHEEL_INSPECTOR, wheel]),
      command("check", "wheel-install", install),
      command("check", "wheel-import-provenance", [
        ...this.#options.python,
        "-I",
        "-S",
        "-c",
        WHEEL_PROVENANCE,
        site,
        this.#options.root,
        JSON.stringify(run.wheel.imports),
      ]),
      command("check", "wheel-test-toolchain", [...this.#options.python, "-I", "-c", PYTEST_TOOLCHAIN]),
      command("check", "wheel-smoke", [
        ...this.#options.python,
        "-I",
        "-c",
        WHEEL_SMOKE,
        site,
        join(scratch, "tests"),
        this.#options.root,
        join(scratch, "test-tools"),
      ]),
    ];
    for (const [index, step] of expected.entries()) {
      this.#assertCommand(run.commands[offset + index], step, offset + index, run.level);
    }
  }

  #assertCommand(
    actual: QualityCommandRecord | undefined,
    expected: QualityCommand,
    index: number,
    level: QualityRun["level"],
  ): void {
    if (
      actual === undefined ||
      actual.kind !== expected.kind ||
      actual.tool !== expected.tool ||
      actual.command.length !== expected.command.length ||
      actual.command.some((value, part) => value !== expected.command[part])
    ) {
      this.#invalidCommand(index + 1, level);
    }
  }

  #invalidCommand(step: number, level: QualityRun["level"] = "verify"): never {
    throw new WorkflowError(
      level === "full" ? "INVALID_FULL_RECEIPT" : "INVALID_VERIFY_RECEIPT",
      `${level.toUpperCase()} command argv differs at step ${step}`,
    );
  }

  async execute(journal: CommandJournal): Promise<QualityVerifyEvidence> {
    return await this.#execute(journal, false);
  }

  async executeFull(journal: CommandJournal): Promise<QualityFullEvidence> {
    if (this.#options.mutator === undefined) {
      throw new WorkflowError("FULL_NOT_SUPPORTED", "Mutator is not configured for this Python profile");
    }
    return (await this.#execute(journal, true)) as QualityFullEvidence;
  }

  async #execute(journal: CommandJournal, full: boolean): Promise<QualityVerifyEvidence | QualityFullEvidence> {
    journal.bindTests(this.#options.binding, this.tests);
    await this.#probeTools(journal, full);
    await this.#staticChecks(journal);
    const coverage = await this.#coverageChecks(journal);
    let failure: unknown;
    try {
      await this.#metricChecks(journal, coverage);
      if (full) await this.#mutationCheck(journal, coverage);
      const publishCoverage = () => this.#publishCoverage(coverage);
      await this.#wheelChecks(journal).then(publishCoverage, async (error: unknown) => {
        await finalizeProcessWork(publishCoverage, error);
        throw error;
      });
      if (this.#coverage === null || this.#crapper === null || this.#dryer === null) {
        throw new WorkflowError(
          full ? "INCOMPLETE_FULL_EVIDENCE" : "INCOMPLETE_VERIFY_EVIDENCE",
          `${full ? "FULL" : "VERIFY"} did not produce all mandatory evidence`,
        );
      }
      const common: QualityVerifyEvidence = {
        coverage: this.#coverage,
        crapper: this.#crapper,
        dryer: this.#dryer,
        wheel: this.#wheel,
      };
      if (!full) return common;
      if (this.#mutation?.status !== "verified") {
        throw new WorkflowError("INCOMPLETE_FULL_EVIDENCE", "FULL did not produce all mandatory evidence");
      }
      return { ...common, mutation: this.#mutation };
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await finalizeProcessWork(() => rm(coverage.root, { recursive: true, force: true }), failure);
    }
  }

  #module(name: string, ...args: string[]): string[] {
    return [...this.#options.python, "-m", name, ...args];
  }

  #toolProbes(full: boolean): Array<QualityCommand & { evidencePattern: RegExp }> {
    const [ruff, mypy, pytest] = VERSION_PATTERNS;
    const probe = (tool: string, value: string[], evidencePattern: RegExp) => ({
      ...command("tool", tool, value),
      evidencePattern,
    });
    const probes = [
      probe(
        "python",
        [...this.#options.python, "-c", this.#options.pythonProbe],
        new RegExp(`^${PYTHON_PROBE_MARKER}[^\\r\\n]*`, "mu"),
      ),
      probe("ruff", this.#module("ruff", "--version"), ruff),
      probe("mypy", this.#module("mypy", "--version"), mypy),
      probe("pytest", this.#module("pytest", "--version"), pytest),
      probe("coverage", this.#module("coverage", "--version"), /^Coverage\.py, version\s+\d+/imu),
      probe("crapper", [this.#options.crapper, "--help"], /Usage:\s+crapper/iu),
      probe("dryer", [this.#options.dryer, "--help"], /Usage:\s+dryer/iu),
    ];
    if (full && this.#options.mutator !== undefined) {
      probes.push(probe("mutator", [this.#options.mutator, "--help"], /Usage:\s+mutator/iu));
    }
    return probes;
  }

  async #probeTools(journal: CommandJournal, full: boolean): Promise<void> {
    for (const { evidencePattern, ...step } of this.#toolProbes(full)) {
      await journal.run(step, { evidencePattern });
    }
  }

  async #staticChecks(journal: CommandJournal): Promise<void> {
    await journal.run(command("check", "ruff-check", this.#module("ruff", "check", "--", ...this.#options.lint)));
    await journal.run(
      command("check", "ruff-format", this.#module("ruff", "format", "--check", "--", ...this.#options.lint)),
    );
    await journal.run(command("check", "mypy", this.#module("mypy", "--", ...this.sources)));
  }

  async #coverageChecks(journal: CommandJournal): Promise<CoverageWorkspace> {
    const target = join(this.#options.root, "target", "coverage", "python");
    await mkdir(target, { recursive: true });
    const runKey = createHash("sha256").update(this.#options.binding.runId).digest("hex");
    const scratch = await mkdtemp(join(target, `.verify-${runKey}-`));
    try {
      const data = join(scratch, ".coverage");
      const candidate = join(scratch, "target", "coverage", "python", "lcov.info");
      const config = join(scratch, `.${runKey}.coverage.ini`);
      const sourceSha256: Record<string, string> = {};
      await mkdir(dirname(candidate), { recursive: true });
      await copyProjectFiles(this.#options.root, this.sources, scratch);
      for (const source of this.sources) {
        const destination = join(scratch, source);
        sourceSha256[source] = createHash("sha256")
          .update(await readFile(destination))
          .digest("hex");
      }
      await writeFile(config, "[run]\npatch =\n    subprocess\n", { encoding: "utf8", mode: 0o600 });
      const env = {
        ...process.env,
        COVERAGE_FILE: data,
        COVERAGE_PROCESS_START: config,
        PYTHONNOUSERSITE: "1",
      };
      await journal.run(
        command(
          "check",
          "pytest-coverage",
          this.#module("pytest", "-q", "--cov=.", "--cov-report=", `--cov-config=${config}`, "--", ...this.tests),
        ),
        { env },
      );
      await journal.run(
        command(
          "check",
          "coverage-lcov",
          this.#module(
            "coverage",
            "lcov",
            `--data-file=${data}`,
            `--include=${this.sources.join(",")}`,
            "-o",
            candidate,
          ),
        ),
        { env },
      );
      const validation = await journal.run(
        command("check", "coverage-validate", [
          ...this.#options.python,
          "-I",
          "-c",
          COVERAGE_VALIDATOR,
          this.#options.root,
          candidate,
          JSON.stringify(this.sources),
        ]),
        { allowFailure: true },
      );
      if (validation.termination !== "exit" || validation.exitCode !== 0) {
        throw new WorkflowError(
          "INVALID_COVERAGE_ARTIFACT",
          `Strict LCOV validation failed: ${validation.outputExcerpt}`.slice(0, 1000),
        );
      }
      const facts = journal.validateLast(() => {
        const facts = parseMarker(validation.stdout, COVERAGE_MARKER, "INVALID_COVERAGE_ARTIFACT");
        if (
          facts.schema !== 1 ||
          !validHash(facts.sha256) ||
          !Array.isArray(facts.sources) ||
          facts.sources.join("\0") !== this.sources.join("\0") ||
          facts.source_records !== this.sources.length ||
          !Number.isSafeInteger(facts.line_records) ||
          Number(facts.line_records) <= 0
        ) {
          throw new WorkflowError("INVALID_COVERAGE_ARTIFACT", "Coverage validation returned contradictory evidence");
        }
        return {
          sha256: facts.sha256,
          sourceRecords: Number(facts.source_records),
          lineRecords: Number(facts.line_records),
        };
      });
      this.#coverage = {
        status: "verified",
        runId: this.#options.binding.runId,
        fingerprint: this.#options.binding.fingerprint,
        artifact: `target/coverage/python/runs/${runKey}/lcov.info`,
        sha256: facts.sha256,
        sources: [...this.sources],
        sourceRecords: facts.sourceRecords,
        lineRecords: facts.lineRecords,
      };
      return {
        root: scratch,
        lcov: candidate,
        artifact: this.#coverage.artifact,
        sha256: facts.sha256,
        sourceSha256,
      };
    } catch (error) {
      await finalizeProcessWork(() => rm(scratch, { recursive: true, force: true }), error);
      throw error;
    }
  }

  async #metricChecks(journal: CommandJournal, coverage: CoverageWorkspace): Promise<void> {
    const crapper = await journal.run(
      command("check", "crapper", [
        this.#options.crapper,
        "--use-existing-coverage",
        "--threshold",
        "10",
        ...this.sources,
      ]),
      { cwd: coverage.root },
    );
    journal.validateLast(() => {
      if (!/CRAP Report/iu.test(`${crapper.stdout}\n${crapper.stderr}`)) {
        throw new WorkflowError("INVALID_CRAPPER_OUTPUT", "Crapper returned no recognizable report");
      }
      this.#crapper = { status: "passed", threshold: 10, outputSha256: crapper.outputSha256 };
    });

    const dryer = await journal.run(
      command("check", "dryer", [this.#options.dryer, "--threshold", "0.8", ...this.sources]),
    );
    journal.validateLast(() => {
      const output = `${dryer.stdout}\n${dryer.stderr}`;
      if (/^DUPLICATE\s+score=/imu.test(output)) {
        throw new WorkflowError("DRYER_DUPLICATES", "Dryer found duplication at or above 0.8");
      }
      if (!/No duplicate candidates found\./u.test(output)) {
        throw new WorkflowError("INVALID_DRYER_OUTPUT", "Dryer returned no recognizable result");
      }
      this.#dryer = { status: "passed", threshold: 0.8, outputSha256: dryer.outputSha256 };
    });
  }

  #mutationTestCommand(): string {
    return [...this.#options.python, "-m", "pytest", "-q", "--", ...this.tests].map(shellQuote).join(" ");
  }

  async #mutationCheck(journal: CommandJournal, coverage: CoverageWorkspace): Promise<void> {
    const mutator = this.#options.mutator;
    const coverageEvidence = this.#coverage;
    if (mutator === undefined || coverageEvidence === null) {
      throw new WorkflowError("INCOMPLETE_FULL_EVIDENCE", "Mutator or Coverage Evidence is unavailable");
    }
    await this.#assertMutationSources(coverage);
    const sources = new Set(this.sources);
    const inputs = this.#options.inventory.filter((path) => !sources.has(path));
    await copyProjectFiles(this.#options.root, inputs, coverage.root);
    const mutatorCommand = command("check", "mutator", [
      mutator,
      "--root",
      coverage.root,
      "--use-existing-coverage",
      "--mutate-all",
      "--test-command",
      this.#mutationTestCommand(),
      "--max-workers",
      "2",
      ...this.sources,
    ]);
    try {
      const result = await journal.run(mutatorCommand, { cwd: coverage.root, allowFailure: true });
      journal.validateLast(() => {
        if (result.termination !== "exit" || (result.exitCode !== 0 && result.exitCode !== 3)) {
          throw new WorkflowError("MUTATION_RUN_FAILED", `Mutator failed with exit ${result.exitCode}`);
        }
        const totals = mutationTotals(`${result.stdout}\n${result.stderr}`);
        const processed = totals.killed + totals.survived;
        if (processed === 0 || totals.score === null) {
          throw new WorkflowError("NO_EXECUTED_MUTATIONS", "FULL requires at least one executed mutation");
        }
        if (result.exitCode === 3 || totals.survived > 0) {
          throw new WorkflowError("SURVIVING_MUTANTS", `Mutator reported ${totals.survived} surviving mutants`);
        }
        if (result.exitCode !== 0 || totals.survived !== 0 || totals.killed !== processed || totals.score !== 1) {
          throw new WorkflowError("INVALID_MUTATION_OUTPUT", "Mutator exit status and totals are contradictory");
        }
        this.#mutation = {
          status: "verified",
          runId: this.#options.binding.runId,
          coverageRunId: coverageEvidence.runId,
          coverageSha256: coverageEvidence.sha256,
          command: [...result.command],
          exitCode: 0,
          termination: "exit",
          outputSha256: result.outputSha256,
          processed,
          killed: totals.killed,
          survived: totals.survived,
          uncovered: totals.uncovered,
          score: totals.score,
          policy: "all_executed_killed",
        };
      });
    } catch (error) {
      // CommandJournal records exit, timeout and cancellation before throwing.
      // Preserve those observations as audit evidence; they can never confirm FULL.
      const record = journal.snapshot().findLast(({ kind, tool }) => kind === "check" && tool === "mutator");
      if (record !== undefined) {
        let totals: MutationTotals | null = null;
        try {
          totals = mutationTotals(record.outputExcerpt);
        } catch {
          // Malformed or truncated output has no trustworthy mutation counts.
        }
        this.#mutation = {
          status: "failed",
          runId: this.#options.binding.runId,
          coverageRunId: coverageEvidence.runId,
          coverageSha256: coverageEvidence.sha256,
          command: [...record.command],
          exitCode: record.exitCode,
          termination: record.termination,
          outputSha256: record.outputSha256,
          processed: totals === null ? null : totals.killed + totals.survived,
          killed: totals?.killed ?? null,
          survived: totals?.survived ?? null,
          uncovered: totals?.uncovered ?? null,
          score: totals?.score ?? null,
          policy: "all_executed_killed",
          reason: error instanceof WorkflowError ? error.code : "MUTATION_RUN_FAILED",
        };
      }
      throw error;
    }
  }

  async #assertMutationSources(coverage: CoverageWorkspace): Promise<void> {
    for (const source of this.sources) {
      const expected = coverage.sourceSha256[source];
      const live = createHash("sha256")
        .update(await readFile(join(this.#options.root, source)))
        .digest("hex");
      const snapshot = createHash("sha256")
        .update(await readFile(join(coverage.root, source)))
        .digest("hex");
      if (expected === undefined || live !== expected || snapshot !== expected) {
        throw new WorkflowError("MUTATION_SOURCE_CHANGED", `Python source changed after the FULL snapshot: ${source}`);
      }
    }
  }

  async #publishCoverage(coverage: CoverageWorkspace): Promise<void> {
    const current = createHash("sha256")
      .update(await readFile(coverage.lcov))
      .digest("hex");
    if (current !== coverage.sha256) {
      throw new WorkflowError("COVERAGE_CHANGED_DURING_VERIFY", "LCOV changed between validation and Crapper");
    }
    const destination = join(this.#options.root, ...coverage.artifact.split("/"));
    await mkdir(dirname(dirname(destination)), { recursive: true });
    await mkdir(dirname(destination));
    await rename(coverage.lcov, destination);
  }

  async #wheelChecks(journal: CommandJournal): Promise<void> {
    const result = await journal.run(
      command("check", "wheel-applicability", [
        ...this.#options.python,
        "-I",
        "-c",
        APPLICABILITY_PROBE,
        this.#options.root,
      ]),
    );
    const applicability = journal.validateLast(() => {
      const facts = parseMarker(result.stdout, APPLICABILITY_MARKER, "INVALID_PACKAGING_METADATA");
      if (facts.schema !== 1 || facts.status !== "valid" || typeof facts.reason !== "string") {
        throw new WorkflowError(
          "INVALID_PACKAGING_METADATA",
          typeof facts.reason === "string" ? facts.reason : "Packaging applicability is invalid",
        );
      }
      if (typeof facts.applicable !== "boolean") {
        throw new WorkflowError("INVALID_PACKAGING_METADATA", "Packaging applicability is contradictory");
      }
      return { applicable: facts.applicable, reason: facts.reason };
    });
    if (!applicability.applicable) {
      this.#wheel = { applicable: false, status: "not_applicable", reason: applicability.reason };
      return;
    }
    await this.#verifyWheel(journal);
  }

  async #verifyWheel(journal: CommandJournal): Promise<void> {
    const scratch = await mkdtemp(join(tmpdir(), "agentic-wheel-"));
    let failure: unknown;
    try {
      const dist = join(scratch, "dist");
      const site = join(scratch, "site");
      const buildSource = join(scratch, "source");
      await mkdir(dist);
      await mkdir(site);
      await copyProjectFiles(this.#options.root, this.#options.inventory, buildSource);
      const uv = basename(this.#options.python[0]) === "uv";
      const build = uv
        ? [
            this.#options.python[0],
            "build",
            "--wheel",
            "--no-build-isolation",
            "--offline",
            "--no-python-downloads",
            "--out-dir",
            dist,
            buildSource,
          ]
        : [
            this.#options.python[0],
            "-m",
            "pip",
            "wheel",
            "--no-deps",
            "--no-build-isolation",
            "--wheel-dir",
            dist,
            buildSource,
          ];
      await journal.run(command("check", "wheel-build", build), { cwd: scratch });
      const wheels = (await readdir(dist)).filter((name) => name.endsWith(".whl"));
      const wheelName = journal.validateLast(() => {
        const [name, extra] = wheels;
        if (name === undefined || extra !== undefined) {
          throw new WorkflowError("WHEEL_COUNT", `Expected exactly one wheel, got ${wheels.length}`);
        }
        return name;
      });
      const wheel = join(dist, wheelName);
      const inspection = await journal.run(
        command("check", "wheel-inspect", [...this.#options.python, "-I", "-c", WHEEL_INSPECTOR, wheel]),
        { cwd: scratch },
      );
      const artifact = journal.validateLast(() => {
        const facts = parseMarker(inspection.stdout, WHEEL_MARKER, "INVALID_WHEEL");
        if (
          facts.schema !== 1 ||
          typeof facts.artifact !== "string" ||
          !validHash(facts.sha256) ||
          !Array.isArray(facts.imports) ||
          facts.imports.length === 0 ||
          !facts.imports.every((name) => typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name))
        ) {
          throw new WorkflowError("INVALID_WHEEL", "Wheel inspection returned invalid evidence");
        }
        return facts;
      });
      const install = uv
        ? [this.#options.python[0], "pip", "install", "--offline", "--target", site, "--no-deps", wheel]
        : [this.#options.python[0], "-m", "pip", "install", "--no-deps", "--target", site, wheel];
      await journal.run(command("check", "wheel-install", install), { cwd: scratch });
      const provenance = await journal.run(
        command("check", "wheel-import-provenance", [
          ...this.#options.python,
          "-I",
          "-S",
          "-c",
          WHEEL_PROVENANCE,
          site,
          this.#options.root,
          JSON.stringify(artifact.imports),
        ]),
        { cwd: scratch, env: this.#isolatedEnvironment() },
      );
      const copiedTests = await this.#copyTests(scratch);
      const toolsite = await this.#copyTestToolchain(journal, scratch);
      const smoke = await journal.run(
        command("check", "wheel-smoke", [
          ...this.#options.python,
          "-I",
          "-c",
          WHEEL_SMOKE,
          site,
          copiedTests,
          this.#options.root,
          toolsite,
        ]),
        { cwd: scratch, env: this.#isolatedEnvironment(), testInventory: { root: copiedTests, files: this.tests } },
      );
      this.#wheel = {
        applicable: true,
        status: "verified",
        reason: "wheel build, install and isolated smoke passed",
        artifact: String(artifact.artifact),
        sha256: String(artifact.sha256),
        imports: artifact.imports as string[],
        provenanceSha256: provenance.outputSha256,
        smokeSha256: smoke.outputSha256,
      };
    } catch (error) {
      failure = error;
      this.#wheel = {
        applicable: true,
        status: "failed",
        reason: error instanceof Error ? error.message : String(error),
      };
      throw error;
    } finally {
      await finalizeProcessWork(() => rm(scratch, { recursive: true, force: true }), failure);
    }
  }

  #isolatedEnvironment(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    delete env.PYTHONPATH;
    delete env.PYTHONHOME;
    delete env.PYTHONSTARTUP;
    env.PYTHONNOUSERSITE = "1";
    return env;
  }

  async #copyTestToolchain(journal: CommandJournal, scratch: string): Promise<string> {
    const probe = await journal.run(
      command("check", "wheel-test-toolchain", [...this.#options.python, "-I", "-c", PYTEST_TOOLCHAIN]),
      { cwd: scratch, env: this.#isolatedEnvironment() },
    );
    const evidence = journal.validateLast(() => {
      const facts = parseMarker(probe.stdout, TOOLCHAIN_MARKER, "PYTHON_TOOL_PATHS_UNRESOLVED");
      if (
        facts.schema !== 1 ||
        typeof facts.purelib !== "string" ||
        !Array.isArray(facts.files) ||
        facts.files.length === 0 ||
        !facts.files.every((item) => typeof item === "string")
      ) {
        throw new WorkflowError("PYTHON_TOOL_PATHS_UNRESOLVED", "Cannot locate isolated pytest toolchain");
      }
      const files = facts.files as string[];
      for (const item of files) {
        if (item.startsWith("/") || item.split(/[\\/]/u).includes("..")) {
          throw new WorkflowError("PYTHON_TOOL_PATH_ESCAPE", `Unsafe pytest tool path: ${item}`);
        }
      }
      return { purelib: facts.purelib, files };
    });
    const purelib = await realpath(evidence.purelib);
    const toolsite = join(scratch, "test-tools");
    await mkdir(toolsite);
    for (const item of evidence.files) {
      if (item.startsWith("/") || item.split(/[\\/]/u).includes("..")) {
        throw new WorkflowError("PYTHON_TOOL_PATH_ESCAPE", `Unsafe pytest tool path: ${item}`);
      }
      const source = await realpath(join(purelib, item));
      if (source !== purelib && !source.startsWith(`${purelib}/`)) {
        throw new WorkflowError("PYTHON_TOOL_PATH_ESCAPE", `Pytest tool path escaped environment: ${item}`);
      }
      const target = join(toolsite, item);
      await mkdir(dirname(target), { recursive: true });
      await cp(source, target, { force: false, errorOnExist: true });
    }
    return toolsite;
  }

  async #copyTests(scratch: string): Promise<string> {
    const destination = join(scratch, "tests");
    const testDirectories = [...new Set(this.tests.map((test) => dirname(test)))].filter((path) => path !== ".");
    const tests = new Set(this.tests);
    const inputs = this.#options.inventory.filter((path) => {
      const directories = path.split("/").slice(0, -1);
      return (
        tests.has(path) ||
        basename(path) === "conftest.py" ||
        directories.some((directory) => directory === "test" || directory === "tests") ||
        testDirectories.some((directory) => path.startsWith(`${directory}/`))
      );
    });
    await copyProjectFiles(this.#options.root, inputs, destination);
    return destination;
  }
}

export async function trustedExecutable(path: string, label: string): Promise<string> {
  try {
    const canonical = await realpath(path);
    const metadata = await lstat(canonical);
    if (!metadata.isFile()) throw new Error("not a regular file");
    if ((metadata.mode & 0o022) !== 0)
      throw new Error(`group/world writable (mode ${(metadata.mode & 0o777).toString(8)})`);
    await access(canonical, constants.X_OK);
    return canonical;
  } catch (error) {
    throw new WorkflowError(
      "MISSING_QUALITY_TOOL",
      `Trusted ${label} executable is unavailable: ${path} (${error instanceof Error ? error.message : String(error)})`,
      { path },
      error,
    );
  }
}
