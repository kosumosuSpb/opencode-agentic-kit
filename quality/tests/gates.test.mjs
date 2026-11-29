import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProcessExecutor } from "../../src/infrastructure/process-executor.ts";
import { mergeCoverageSnapshots } from "../coverage-data.mjs";
import { writeCoverageReports } from "../kit-coverage.mjs";
import { validatePackage } from "../package-validation.mjs";
import { compareCoverage, compareFindings, dependencyFindings } from "../results.mjs";
import { createRunDirectory, readJsonReport, runTool } from "../tool.mjs";

function temporary(t) {
  const path = mkdtempSync(join(tmpdir(), "kit-gate-test-"));
  t.after(() => rmSync(path, { force: true, recursive: true }));
  return path;
}

test("a new gate has no access to the previous gate's reports", (t) => {
  const parent = temporary(t);
  const oldRun = createRunDirectory(parent);
  writeFileSync(join(oldRun, "coverage.json"), "{}");
  const currentRun = createRunDirectory(parent);
  assert.notEqual(currentRun, oldRun);
  assert.throws(() => readJsonReport(join(currentRun, "coverage.json")), /Missing or invalid report/);
  assert.deepEqual(readJsonReport(join(oldRun, "coverage.json")), {});
});

test("corrupted JSON and external process failures cannot succeed", async (t) => {
  const cwd = temporary(t);
  const report = join(cwd, "tool.json");
  writeFileSync(report, '{"broken":');
  assert.throws(() => readJsonReport(report), /Missing or invalid report/);
  const executor = new ProcessExecutor();
  await assert.rejects(runTool(executor, [process.execPath, "-e", "process.exit(7)"], { cwd }), /exit 7/);
  await assert.rejects(runTool(executor, [join(cwd, "missing")], { cwd }), /spawn-error/);
});

function graph(modules, violations = []) {
  return {
    modules,
    summary: {
      violations,
      totalCruised: modules.length,
      totalDependenciesCruised: modules.reduce((count, module) => count + module.dependencies.length, 0),
    },
  };
}

test("a successful exit with a missing production module or empty graph is rejected", () => {
  assert.throws(() => dependencyFindings(graph([]), ["src/main.ts"]), /scope|graph/i);
  assert.throws(
    () => dependencyFindings(graph([{ source: "src/a.ts", dependencies: [] }]), ["src/a.ts", "src/b.ts"]),
    /scope|graph/i,
  );
});

test("a new forbidden import cannot be offset by removing a previously known one", () => {
  const source = "src/core/a.ts";
  const to = "src/infra/new.ts";
  const report = graph(
    [{ source, dependencies: [{ module: "../infra/new.ts", resolved: to }] }],
    [{ rule: { name: "boundary" }, from: source, to }],
  );
  const findings = dependencyFindings(report, [source]);
  assert.throws(
    () => compareFindings("Dependency", findings, { "boundary: src/core/a.ts -> src/infra/old.ts": [1] }),
    /new violation/i,
  );
});

test("complexity and CRAP compare individual findings and their multiplicity", () => {
  assert.throws(
    () => compareFindings("Complexity", { "new function": [16] }, { "old function": [20] }),
    /new violation/i,
  );
  assert.throws(() => compareFindings("CRAP", { method: [17, 15] }, { method: [17] }), /new violation/i);
  assert.throws(() => compareFindings("Complexity", { method: [21] }, { method: [20] }), /worsened/i);
  assert.doesNotThrow(() => compareFindings("CRAP", { method: [16] }, { method: [17, 15] }));
});

test("coverage is compared by exact ratios, including drops hidden by rounded percentages", () => {
  const metrics = (covered, total) =>
    Object.fromEntries(["lines", "branches", "functions"].map((key) => [key, { covered, total }]));
  assert.throws(() => compareCoverage(metrics(90000, 100000), metrics(90001, 100000)), /regressed/);
  assert.doesNotThrow(() => compareCoverage(metrics(91, 100), metrics(9, 10)));
});

function counters(source, line = 1, hits = 0) {
  const point = { line, column: 0 };
  return {
    path: source,
    statementMap: { 0: { start: point, end: point } },
    fnMap: {},
    branchMap: {},
    s: { 0: hits },
    f: {},
    b: {},
  };
}

test("coverage requires a report from each run and matching maps and counter IDs", (t) => {
  const directory = temporary(t);
  const missed = "src/b.ts";
  const source = "src/a.ts";
  const seed = { [source]: counters(source), [missed]: counters(missed) };
  const snapshots = join(directory, "current");
  mkdirSync(snapshots);
  assert.throws(() => mergeCoverageSnapshots(seed, snapshots), /missing coverage snapshots/i);
  const file = join(snapshots, "test.json");
  writeFileSync(file, JSON.stringify({ [source]: counters(source, 2, 1) }));
  assert.throws(() => mergeCoverageSnapshots(seed, snapshots), /counter map mismatch/i);
  writeFileSync(file, JSON.stringify({ [source]: { ...counters(source), s: { 1: 1 } } }));
  assert.throws(() => mergeCoverageSnapshots(seed, snapshots), /invalid coverage counters/i);

  writeFileSync(file, JSON.stringify({ [source]: counters(source, 1, 1) }));
  const merged = mergeCoverageSnapshots(seed, snapshots);
  assert.deepEqual(merged.files().sort(), [source, missed]);
  assert.equal(merged.fileCoverageFor(missed).s[0], 0);
  assert.equal(merged.getCoverageSummary().lines.covered, 1);
});

test("coverage maps compare their serialized coordinates, including omitted optional fields", (t) => {
  const directory = temporary(t);
  const source = "src/main.ts";
  const seed = counters(source);
  seed.branchMap[0] = { type: "if", line: undefined, locations: [seed.statementMap[0]] };
  seed.b[0] = [0];
  writeFileSync(
    join(directory, "node.json"),
    JSON.stringify({
      [source]: { ...seed, s: { 0: 1 } },
    }),
  );
  assert.equal(mergeCoverageSnapshots({ [source]: seed }, directory).fileCoverageFor(source).s[0], 1);
});

test("an absent baseline cannot pass when a tool reports zero findings", () => {
  assert.throws(() => compareFindings("CRAP", {}, undefined), /Invalid CRAP baseline/);
});

test("combined coverage is the union of independent unit and integration reports", (t) => {
  const root = temporary(t);
  const [first, second] = ["src/a.ts", "src/b.ts"];
  const seed = { [first]: counters(first), [second]: counters(second) };
  const unit = join(root, "unit");
  const integration = join(root, "integration");
  for (const [directory, source] of [
    [unit, first],
    [integration, second],
  ]) {
    mkdirSync(directory);
    writeFileSync(join(directory, "snapshot.json"), JSON.stringify({ [source]: counters(source, 1, 1) }));
  }

  const { summary } = writeCoverageReports({ seed, unit, integration }, root, root, [first, second]);
  const unitReport = readJsonReport(join(root, "coverage/unit/coverage-summary.json"));
  const integrationReport = readJsonReport(join(root, "coverage/integration/coverage-summary.json"));
  assert.equal(unitReport[second].lines.covered, 0);
  assert.equal(integrationReport[first].lines.covered, 0);
  assert.equal(summary.total.lines.covered, 2);
});
test("package validation rejects files outside the runtime and release metadata", async () => {
  await assert.rejects(
    validatePackage({
      artifact: "/unused",
      manifest: { name: "kit", version: "0.9.0" },
      sources: ["src/index.ts"],
      run: async (command) => {
        assert.equal(command, "package-pack");
        return {
          stdout: JSON.stringify([
            {
              name: "kit",
              version: "0.9.0",
              filename: "kit-0.9.0.tgz",
              files: [
                "src/index.ts",
                "adapters/python/agentic_test.py",
                "package.json",
                "README.md",
                "LICENSE",
                "tests/fixture.py",
              ].map((path) => ({ path })),
            },
          ]),
        };
      },
    }),
    /Packed distribution.*tests\/fixture\.py/,
  );
});
