import {
  accessSync,
  constants,
  cpSync,
  globSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ProcessExecutor } from "../src/infrastructure/process-executor.ts";
import { developmentTestEnvironment } from "./development-tests.mjs";
import { prepareCoverage, writeCoverageReports } from "./kit-coverage.mjs";
import { validatePackage } from "./package-validation.mjs";
import {
  checkDuplication,
  checkMutationBaseline,
  cognitiveFindings,
  compareCoverage,
  compareFindings,
  compareRatio,
  crapFindings,
  dependencyFindings,
  duplicationResult,
  knipFindings,
  knipProjectFiles,
  mutationResult,
} from "./results.mjs";
import { auditLockedTree } from "./security-audit.mjs";
import { mutationSources, mutationTests } from "./stryker.config.mjs";
import { assertScope, createRunDirectory, readJsonReport, runTool } from "./tool.mjs";

const root = fileURLToPath(new URL("../", import.meta.url)).replace(/\/$/u, "");
const quality = join(root, "quality");
const targets = readJsonReport(join(quality, "targets.json"));
const packageManifest = readJsonReport(join(root, "package.json"));
const dependencyRules = createRequire(import.meta.url)("./depcruise/config.cjs").forbidden.map(({ name }) => name);
const knipTypes = ["files", "exports", "types", "unresolved"];
const levels = ["fast", "verify", "full"];
const [level, mode, ...extra] = process.argv.slice(2);
const threshold = levels.indexOf(level);
const measuring = mode === "--measure";

if (threshold < 0 || (mode !== undefined && !measuring) || extra.length) {
  console.error("Usage: node quality/gate.mjs fast|verify|full [--measure]");
  process.exit(2);
}

const started = performance.now();
const artifact = createRunDirectory(join(root, "target/typescript-quality"));
const testEnvironment = developmentTestEnvironment();
const executor = new ProcessExecutor({ outputLimitBytes: 8 * 1024 * 1024 });
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());

const metrics = { version: 1 };
const evidence = measuring ? "baseline-candidate.json" : "metrics.json";
const node = process.execPath;
const bin = (name) => join(root, "node_modules/.bin", name);
const jsonOutput = (result) => JSON.parse(result.stdout);
const show = (message) => console.log(message);
const count = (findings) => Object.values(findings).reduce((total, values) => total + values.length, 0);
const max = (findings) => Math.max(0, ...Object.values(findings).flat());

async function run(name, command, options = {}) {
  const result = await runTool(executor, command, {
    cwd: root,
    signal: controller.signal,
    log: join(artifact, name),
    ...options,
  });
  show(`${name}: ${(result.durationMs / 1000).toFixed(2)}s`);
  return result;
}

function sourceFiles(directory) {
  return readdirSync(join(root, directory), { withFileTypes: true, recursive: true })
    .map((entry) => {
      const name = relative(root, join(entry.parentPath, entry.name));
      if (entry.isSymbolicLink()) throw new Error(`Symbolic link in TypeScript source scope: ${name}`);
      if (entry.isFile() && /\.(?:cts|mts|tsx)$/u.test(name)) {
        throw new Error(`Unsupported TypeScript extension in analysis scope: ${name}`);
      }
      return entry.isFile() && name.endsWith(".ts") ? name : null;
    })
    .filter(Boolean)
    .sort();
}

function publishMetrics() {
  writeFileSync(join(artifact, evidence), `${JSON.stringify(metrics, null, 2)}\n`);
}

function openCodeEnvironment() {
  const home = join(artifact, "opencode-home");
  mkdirSync(home);
  return {
    ...testEnvironment,
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
  };
}

async function verifyOpenCode(env) {
  const configured = process.env.OPENCODE_BIN;
  if (configured && !isAbsolute(configured)) throw new Error("OPENCODE_BIN must be an absolute path");
  const executable = configured || join(process.env.HOME ?? "", ".opencode/bin/opencode");
  const command = configured || (isAbsolute(executable) && available(executable) ? executable : "opencode");
  const response = await run("opencode-version", [command, "--version"], { env });
  if (response.stdout.trim().replace(/^opencode v/u, "") !== packageManifest.engines.opencode) {
    throw new Error(`Expected OpenCode ${packageManifest.engines.opencode}`);
  }
  if (isAbsolute(command)) return command;
  const directory = (process.env.PATH ?? "").split(delimiter).find((path) => available(resolve(path, command)));
  if (!directory) throw new Error("Set OPENCODE_BIN to the absolute OpenCode executable path");
  return resolve(directory, command);
}

function available(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function fast(sources, baseline, prepared) {
  const tsDirectories = ["src/", "tests_ts/", "tests/fixtures/foundation-runtime/"];
  const tsFiles = [...sources, ...tsDirectories.slice(1).flatMap(sourceFiles)];
  const qualityFiles = globSync(["quality/**/*.mjs", "quality/**/*.cjs"], {
    cwd: root,
    exclude: ["**/node_modules"],
  });
  const lintFiles = [...tsFiles, ...qualityFiles];
  const [typecheck, lint] = await Promise.all([
    run("typecheck", [bin("tsc"), "-p", "tsconfig.json", "--pretty", "false", "--listFiles"]),
    run("biome", [bin("biome"), "check", "--reporter=json", ...lintFiles]),
  ]);
  const checkedFiles = typecheck.stdout.trim().split(/\r?\n/u);
  if (checkedFiles.some((path) => !isAbsolute(path))) throw new Error("Invalid TypeScript file inventory");
  assertScope(
    "TypeScript",
    checkedFiles
      .map((file) => relative(root, file))
      .filter((file) => tsDirectories.some((directory) => file.startsWith(directory))),
    tsFiles,
  );
  const lintSummary = jsonOutput(lint);
  if (
    lintSummary?.summary?.unchanged !== lintFiles.length ||
    lintSummary.summary.skipped !== 0 ||
    lintSummary.summary.errors !== 0 ||
    lintSummary.summary.diagnosticsNotPrinted !== 0 ||
    !Array.isArray(lintSummary.diagnostics)
  ) {
    throw new Error("Invalid or incomplete Biome check report");
  }

  const biomeConfig = join(artifact, "biome-complexity.json");
  writeFileSync(
    biomeConfig,
    JSON.stringify({
      linter: {
        rules: {
          preset: "none",
          complexity: {
            noExcessiveCognitiveComplexity: {
              level: "error",
              options: { maxAllowedComplexity: targets.cognitiveComplexity },
            },
          },
        },
      },
    }),
  );
  const cognitiveRaw = await run(
    "complexity",
    [bin("biome"), "lint", `--config-path=${biomeConfig}`, "--reporter=json", "--max-diagnostics=none", ...sources],
    { exits: [0, 1] },
  );
  metrics.cognitive = cognitiveFindings(
    jsonOutput(cognitiveRaw),
    sources,
    (file) => readFileSync(join(root, file), "utf8"),
    targets.cognitiveComplexity,
    cognitiveRaw.exitCode,
  );
  if (baseline) compareFindings("Cognitive complexity", metrics.cognitive, baseline.cognitive);
  show(
    `  ${count(metrics.cognitive)} cognitive complexity violations above ${targets.cognitiveComplexity}, maximum ${max(metrics.cognitive)}`,
  );

  const graph = jsonOutput(
    await run("dependencies", [
      join(quality, "depcruise/node_modules/.bin/depcruise"),
      "--config",
      "quality/depcruise/config.cjs",
      "--output-type",
      "json",
      "src",
    ]),
  );
  metrics.dependencies = dependencyFindings(graph, sources, "src/", dependencyRules);
  if (graph.summary.totalDependenciesCruised === 0) throw new Error("Dependency graph contains no edges");
  if (baseline) compareFindings("Dependency", metrics.dependencies, baseline.dependencies);
  metrics.graph = { sources: sources.length, edges: graph.summary.totalDependenciesCruised };
  show(
    `  ${metrics.graph.sources} production modules, ${metrics.graph.edges} edges, ${count(metrics.dependencies)} dependency findings`,
  );

  const duplicates = join(artifact, "duplication");
  const duplication = await run("duplication", [
    bin("jscpd"),
    "--min-lines",
    "5",
    "--min-tokens",
    "50",
    "--format",
    "typescript",
    "--mode",
    "mild",
    "--reporters",
    "json,console",
    "--summary",
    "--summary-top",
    String(sources.length),
    "--summary-by",
    "lines",
    "--absolute",
    "--no-colors",
    "--output",
    duplicates,
    "--fail-on-empty",
    ...sources,
  ]);
  const sourceLines = new Map(
    sources.map((source) => {
      const path = join(root, source);
      const content = readFileSync(path, "utf8");
      return [path, content.split("\n").length - Number(content.endsWith("\n") || content === "")];
    }),
  );
  metrics.duplication = duplicationResult(
    readJsonReport(join(duplicates, "jscpd-report.json")),
    sourceLines,
    duplication.stdout,
  );
  const duplicationBaseline = baseline ? baseline.duplication?.percentage : metrics.duplication.percentage;
  checkDuplication(metrics.duplication.percentage, targets.duplication, duplicationBaseline);
  show(`  ${metrics.duplication.clones} clones, ${metrics.duplication.percentage.toFixed(2)}% duplicated lines`);

  await run("gate-tests", [node, "--test", "quality/tests/*.test.mjs"], { env: testEnvironment });
  const loader = prepared ? ["--import", prepared.loader] : [];
  await run("unit", [node, ...loader, "--test", "--test-reporter=tap", "tests_ts/*.test.ts"], {
    env: { ...testEnvironment, ...prepared?.unitEnv },
  });
}

async function verify(sources, baseline, prepared, openCode, env) {
  await run(
    "integration",
    ["python3", "-m", "unittest", "discover", "-s", "tests_integration", "-p", "test_*.py", "-v"],
    {
      cwd: prepared.copy,
      env: {
        ...env,
        OPENCODE_BIN: openCode,
        PYTHONDONTWRITEBYTECODE: "1",
        KIT_COVERAGE_SNAPSHOTS: prepared.integration,
      },
      timeoutMs: 300_000,
    },
  );
  const { summary, combinedJson } = writeCoverageReports(prepared, root, artifact, sources);
  const keys = ["lines", "branches", "functions"];
  metrics.coverage = Object.fromEntries(
    keys.map((key) => [
      key,
      {
        covered: summary.total[key].covered,
        total: summary.total[key].total,
      },
    ]),
  );
  compareCoverage(metrics.coverage, baseline?.coverage ?? metrics.coverage);
  show(`  Combined coverage: ${keys.map((key) => `${key} ${summary.total[key].pct}%`).join(", ")}`);

  // The CLI consumes the canonical JSON from a project root and writes its result there.
  const crapRoot = join(artifact, "crap");
  mkdirSync(join(crapRoot, "coverage"), { recursive: true });
  for (const name of ["package.json", "src"]) cpSync(join(root, name), join(crapRoot, name), { recursive: true });
  cpSync(combinedJson, join(crapRoot, "coverage/coverage-final.json"));
  const crap = await run(
    "crap",
    [
      bin("crap-typescript"),
      "--format",
      "json",
      "--threshold",
      String(targets.crap),
      "--use-default-exclusions=false",
      "--output",
      "report.json",
      "src",
    ],
    { cwd: crapRoot, exits: [0, 2] },
  );
  metrics.crap = crapFindings(readJsonReport(join(crapRoot, "report.json")), sources, targets.crap, crap.exitCode);
  if (baseline) compareFindings("CRAP", metrics.crap, baseline.crap);
  show(`  ${count(metrics.crap)} CRAP violations above ${targets.crap}, maximum ${max(metrics.crap).toFixed(2)}`);

  const knipFile = join(artifact, "knip.json");
  const knip = await run(
    "knip",
    [
      bin("knip"),
      "--config",
      "quality/knip.json",
      "--tsConfig",
      "tsconfig.json",
      "--no-gitignore",
      "--include",
      knipTypes.join(","),
      "--debug",
      "--no-progress",
      "--reporter",
      "json",
      "--output-file",
      knipFile,
    ],
    { exits: [0, 1] },
  );
  assertScope(
    "Knip project",
    knipProjectFiles(knip.stdout, root).filter((file) => file.startsWith("src/")),
    sources,
  );
  metrics.knip = knipFindings(readJsonReport(knipFile), knipTypes, knip.exitCode);
  if (baseline) compareFindings("Knip", metrics.knip, baseline.knip);
  show(`  ${count(metrics.knip)} Knip findings requiring confirmation`);
}

async function full(baseline, openCode, env) {
  const staging = join(artifact, "mutation");
  mkdirSync(staging);
  for (const name of ["package.json", "src/core", ...mutationTests]) {
    cpSync(join(root, name), join(staging, name), { recursive: true });
  }
  symlinkSync(join(root, "node_modules"), join(staging, "node_modules"), "dir");
  show(`  Mutation scope (initial, limited): ${mutationSources.join(", ")}`);
  await run("mutation", [bin("stryker"), "run", join(quality, "stryker.config.mjs")], { cwd: staging });
  const mutation = mutationResult(readJsonReport(join(staging, "mutation.json")), mutationSources);
  metrics.mutation = { sources: mutationSources, tests: mutationTests, ...mutation };
  const { Killed, Timeout, Survived, NoCoverage } = mutation.counts;
  show(
    `  ${((100 * mutation.covered) / mutation.total).toFixed(2)}% mutation score, Killed ${Killed}, Timeout ${Timeout}, Survived ${Survived}, NoCoverage ${NoCoverage}`,
  );
  compareRatio("Mutation target", mutation, { covered: targets.mutation, total: 100 });
  if (baseline) {
    assertScope("Mutation source baseline", mutationSources, baseline.mutation.sources);
    assertScope("Mutation test baseline", mutationTests, baseline.mutation.tests);
    checkMutationBaseline(mutation, baseline.mutation);
  }
  publishMetrics();

  const exceptions = readJsonReport(join(quality, "security-exceptions.json"));
  const outcomes = await Promise.allSettled([
    auditLockedTree({ name: "dependency-audit", cwd: root, artifact, exceptions, run, show }),
    auditLockedTree({
      name: "depcruise-audit",
      cwd: join(quality, "depcruise"),
      artifact,
      exceptions,
      developmentOnly: true,
      run,
      show,
    }),
    validatePackage({ root, artifact, manifest: packageManifest, sources: metrics.sources, openCode, env, run }),
  ]);
  const errors = outcomes.filter((outcome) => outcome.status === "rejected").map(({ reason }) => reason.message);
  if (errors.length) throw new Error(errors.join("\n"));
}

show(`TypeScript ${level.toUpperCase()}${measuring ? " (baseline measurement only)" : ""}. Reports: ${artifact}`);
try {
  const sources = sourceFiles("src");
  const baseline = measuring ? null : readJsonReport(join(quality, "baseline.json"));
  if (baseline?.version !== 1 && !measuring) throw new Error("Unsupported baseline format");
  assertScope("Production baseline", sources, baseline?.sources ?? sources);
  metrics.sources = sources;

  const prepared = threshold >= 1 ? prepareCoverage(root, artifact, sources) : null;
  await fast(sources, baseline, prepared);
  publishMetrics();
  if (prepared) {
    const env = openCodeEnvironment();
    const openCode = await verifyOpenCode(env);
    await verify(sources, baseline, prepared, openCode, env);
    publishMetrics();
    if (threshold === 2) await full(baseline, openCode, env);
  }
  show(
    `${measuring ? "MEASURED" : "PASS"} ${level.toUpperCase()} in ${((performance.now() - started) / 1000).toFixed(2)}s`,
  );
} catch (error) {
  console.error(
    `FAIL ${level.toUpperCase()} after ${((performance.now() - started) / 1000).toFixed(2)}s: ${error.message}`,
  );
  process.exitCode = 1;
}
