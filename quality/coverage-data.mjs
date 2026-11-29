import { readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import coverage from "istanbul-lib-coverage";
import { readJsonReport } from "./tool.mjs";

const maps = { s: "statementMap", f: "fnMap", b: "branchMap" };

function isCounter(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validateCounters(path, actual, expected) {
  if (actual?.path !== path || expected === undefined) {
    throw new Error(`Unexpected coverage source: ${path}`);
  }
  for (const [kind, field] of Object.entries(maps)) {
    if (!isDeepStrictEqual(actual[field], expected[field])) {
      throw new Error(`Coverage counter map mismatch: ${path} ${field}`);
    }
    const counters = actual[kind];
    if (!counters || !isDeepStrictEqual(Object.keys(counters).sort(), Object.keys(expected[kind]).sort())) {
      throw new Error(`Invalid coverage counters: ${path} ${kind}`);
    }
    for (const [id, value] of Object.entries(counters)) {
      const branches = kind === "b";
      const valid = branches
        ? Array.isArray(value) && value.length === expected[kind][id].length && value.every(isCounter)
        : isCounter(value);
      if (!valid) throw new Error(`Invalid coverage counters: ${path} ${kind}[${id}]`);
    }
  }
}

export function mergeCoverageSnapshots(seed, directory) {
  const snapshots = readdirSync(directory, { withFileTypes: true }).filter(
    (file) => file.isFile() && file.name.endsWith(".json"),
  );
  if (snapshots.length === 0) throw new Error(`Missing coverage snapshots: ${directory}`);

  // The persisted snapshots omit undefined properties in Istanbul locations.
  const expected = JSON.parse(JSON.stringify(seed));
  const result = coverage.createCoverageMap(structuredClone(expected));
  for (const snapshot of snapshots) {
    const data = readJsonReport(join(directory, snapshot.name));
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length === 0) {
      throw new Error(`Invalid coverage snapshot: ${snapshot.name}`);
    }
    for (const [path, counters] of Object.entries(data)) {
      validateCounters(path, counters, Object.hasOwn(expected, path) ? expected[path] : undefined);
    }
    result.merge(data);
  }
  if (result.getCoverageSummary().statements.covered === 0) {
    throw new Error(`Coverage did not record any production hits: ${directory}`);
  }
  return result;
}
