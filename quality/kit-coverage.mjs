import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import coverage from "istanbul-lib-coverage";
import instrument from "istanbul-lib-instrument";
import report from "istanbul-lib-report";
import reports from "istanbul-reports";
import { mergeCoverageSnapshots } from "./coverage-data.mjs";
import { assertScope, readJsonReport } from "./tool.mjs";

export function prepareCoverage(root, artifact, sources) {
  const copy = join(artifact, "instrumented");
  mkdirSync(copy);
  for (const name of [
    "package.json",
    "tests/fixtures/foundation-runtime",
    "tests/fixtures/python",
    "tests_integration",
    "adapters/python",
  ]) {
    cpSync(join(root, name), join(copy, name), {
      recursive: true,
      filter: (path) => !path.endsWith("__pycache__"),
    });
  }
  symlinkSync(join(root, "node_modules"), join(copy, "node_modules"), "dir");

  const flush = new URL("./coverage-flush.mjs", import.meta.url).href;
  const seed = {};
  for (const name of sources) {
    const instrumenter = instrument.createInstrumenter({ parserPlugins: ["typescript"], esModules: true });
    const code = instrumenter.instrumentSync(readFileSync(join(root, name), "utf8"), name);
    seed[name] = instrumenter.lastFileCoverage();
    const destination = join(copy, name);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, `import ${JSON.stringify(flush)};\n${code}\n`);
  }

  const unit = join(artifact, "unit-snapshots");
  const integration = join(artifact, "integration-snapshots");
  mkdirSync(unit);
  mkdirSync(integration);
  return {
    copy,
    seed,
    unit,
    integration,
    loader: fileURLToPath(new URL("./coverage-loader.mjs", import.meta.url)),
    unitEnv: { KIT_COVERAGE_ROOT: root, KIT_COVERAGE_COPY: copy, KIT_COVERAGE_SNAPSHOTS: unit },
  };
}

export function writeCoverageReports(prepared, root, artifact, sources) {
  const unit = mergeCoverageSnapshots(prepared.seed, prepared.unit);
  const integration = mergeCoverageSnapshots(prepared.seed, prepared.integration);
  const combined = coverage.createCoverageMap(JSON.parse(JSON.stringify(unit)));
  combined.merge(integration);
  for (const [name, coverageMap] of Object.entries({ unit, integration, combined })) {
    const directory = join(artifact, "coverage", name);
    assertScope(`${name} coverage`, coverageMap.files(), sources);
    const context = report.createContext({
      dir: directory,
      coverageMap,
      sourceFinder: (file) => readFileSync(join(root, file), "utf8"),
    });
    for (const type of ["json", "json-summary", "lcovonly", "text"]) {
      reports.create(type, type === "text" ? { file: "coverage.txt" } : {}).execute(context);
    }
    const json = readJsonReport(join(directory, "coverage-final.json"));
    assertScope(`${name} coverage JSON`, Object.keys(json), sources);
  }
  const summary = readJsonReport(join(artifact, "coverage/combined/coverage-summary.json"));
  assertScope(
    "Coverage summary",
    Object.keys(summary).filter((key) => key !== "total"),
    sources,
  );
  return { summary, combinedJson: join(artifact, "coverage/combined/coverage-final.json") };
}
