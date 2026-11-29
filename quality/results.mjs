import { assertScope } from "./tool.mjs";

export function addFinding(findings, key, value) {
  findings[key] ??= [];
  findings[key].push(value);
}

export function compareFindings(label, current, baseline) {
  if (
    !baseline ||
    typeof baseline !== "object" ||
    Array.isArray(baseline) ||
    Object.values(baseline).some(
      (scores) =>
        !Array.isArray(scores) || !scores.length || scores.some((score) => !Number.isFinite(score) || score < 0),
    )
  ) {
    throw new Error(`Invalid ${label} baseline`);
  }
  for (const [key, actual] of Object.entries(current)) {
    const previous = Object.hasOwn(baseline, key) ? baseline[key] : [];
    const sorted = [...previous].sort((a, b) => b - a);
    const scores = [...actual].sort((a, b) => b - a);
    if (scores.length > sorted.length) throw new Error(`${label} new violation: ${key}`);
    for (const [index, value] of scores.entries()) {
      if (value > sorted[index]) {
        throw new Error(`${label} worsened: ${key} (${sorted[index]} -> ${value})`);
      }
    }
  }
}

function validateRatio(metric) {
  if (
    !Number.isSafeInteger(metric?.total) ||
    metric.total <= 0 ||
    !Number.isSafeInteger(metric.covered) ||
    metric.covered < 0 ||
    metric.covered > metric.total
  ) {
    throw new Error("Invalid metric counters");
  }
}

export function compareRatio(label, current, baseline) {
  validateRatio(current);
  validateRatio(baseline);
  if (BigInt(current.covered) * BigInt(baseline.total) < BigInt(baseline.covered) * BigInt(current.total)) {
    throw new Error(`${label} regressed: ${baseline.covered}/${baseline.total} -> ${current.covered}/${current.total}`);
  }
}

export function compareCoverage(current, baseline) {
  for (const metric of ["lines", "branches", "functions"]) {
    compareRatio(`Coverage ${metric}`, current[metric], baseline[metric]);
  }
}

export function dependencyFindings(report, expected, sourcePrefix = "", requiredRules = []) {
  const { modules, summary } = report ?? {};
  if (
    !Array.isArray(modules) ||
    !Array.isArray(summary?.violations) ||
    modules.length !== summary.totalCruised ||
    modules.some(
      (entry) =>
        typeof entry?.source !== "string" ||
        !Array.isArray(entry.dependencies) ||
        entry.dependencies.some((edge) => typeof edge?.resolved !== "string" || typeof edge.module !== "string"),
    )
  ) {
    throw new Error("Invalid dependency graph");
  }
  const inScope = modules.map(({ source }) => source).filter((name) => name.startsWith(sourcePrefix));
  assertScope("Dependency graph", inScope, expected);
  if (summary.totalDependenciesCruised !== modules.reduce((sum, entry) => sum + entry.dependencies.length, 0)) {
    throw new Error("Inconsistent dependency graph edges");
  }
  const rules = summary.ruleSetUsed?.forbidden?.map(({ name }) => name) ?? [];
  for (const name of requiredRules) {
    if (!rules.includes(name)) throw new Error(`Dependency graph omitted rule: ${name}`);
  }
  const findings = Object.create(null);
  for (const entry of summary.violations) {
    const rule = entry?.rule?.name;
    if (
      typeof rule !== "string" ||
      typeof entry.from !== "string" ||
      typeof entry.to !== "string" ||
      (requiredRules.length && !requiredRules.includes(rule))
    ) {
      throw new Error("Invalid dependency violation");
    }
    // A complete cycle is relevant even when its first and last edges are unchanged.
    const cycle = entry.cycle?.map(({ name }) => name).join(" -> ");
    addFinding(findings, `${rule}: ${entry.from} -> ${entry.to}${cycle ? ` (${cycle})` : ""}`, 1);
  }
  return findings;
}

export function cognitiveFindings(report, expected, readSource, threshold, exitCode) {
  const category = "lint/complexity/noExcessiveCognitiveComplexity";
  const { summary, diagnostics } = report ?? {};
  if (
    !Array.isArray(diagnostics) ||
    summary?.unchanged !== expected.length ||
    summary.changed !== 0 ||
    summary.skipped !== 0 ||
    summary.diagnosticsNotPrinted !== 0 ||
    summary.errors !== diagnostics.length ||
    exitCode !== (diagnostics.length === 0 ? 0 : 1)
  ) {
    throw new Error("Invalid or incomplete cognitive complexity report");
  }
  const findings = Object.create(null);
  for (const entry of diagnostics) {
    const { path, start } = entry?.location ?? {};
    const match = /^Excessive complexity of (\d+) detected \(max: (\d+)\)\.$/u.exec(entry?.message ?? "");
    if (
      !expected.includes(path) ||
      !Number.isSafeInteger(start?.line) ||
      entry.category !== category ||
      !match ||
      Number(match[1]) <= threshold ||
      Number(match[2]) !== threshold
    ) {
      throw new Error("Invalid cognitive complexity diagnostic");
    }
    const lines = readSource(path).split(/\r?\n/u);
    const anchor = lines[start.line - 1]?.trim();
    if (!anchor) throw new Error(`Invalid cognitive complexity location: ${path}:${start.line}`);
    const context = anchor.includes("=>")
      ? lines
          .slice(0, start.line - 1)
          .findLast((line) => line.trim())
          ?.trim()
      : "";
    addFinding(findings, `${path} ${context ? `${context} / ` : ""}${anchor}`, Number(match[1]));
  }
  return findings;
}

function matchingPercentage(value, hits, total) {
  return Number.isFinite(value) && value >= 0 && value <= 100 && Math.abs(value - (hits / total) * 100) < 1e-9;
}

function duplicationInventory(consoleReport, expected, tokenCount) {
  const section = /^Top files:\r?\n([\s\S]*?)^Top folders:/mu.exec(consoleReport)?.[1];
  const rows = [...(section ?? "").matchAll(/^ +([1-9]\d*) +([1-9]\d*) +\S+ +\d+ +[\d.]+ +(.+)$/gmu)];
  assertScope(
    "Duplication source",
    rows.map((match) => match[3]),
    [...expected.keys()],
  );
  if (
    rows.some(([, , lines, name]) => Number(lines) !== expected.get(name)) ||
    rows.reduce((tokens, [, count]) => tokens + Number(count), 0) !== tokenCount
  ) {
    throw new Error("Inconsistent duplication source inventory");
  }
}

export function duplicationResult(report, expected, consoleReport) {
  const total = report?.statistics?.total;
  const format = report?.statistics?.formats?.typescript;
  const fields = ["sources", "clones", "lines", "tokens", "duplicatedLines", "duplicatedTokens"];
  if (
    !total ||
    !Array.isArray(report.duplicates) ||
    Object.keys(report.statistics.formats ?? {}).length !== 1 ||
    fields.some((key) => !Number.isSafeInteger(total[key]) || total[key] < 0 || format?.[key] !== total[key]) ||
    total.sources !== expected.size ||
    total.clones !== report.duplicates.length ||
    total.lines !== [...expected.values()].reduce((sum, lines) => sum + lines, 0) ||
    total.duplicatedLines > total.lines ||
    total.duplicatedTokens > total.tokens ||
    !matchingPercentage(total.percentage, total.duplicatedLines, total.lines) ||
    !matchingPercentage(total.percentageTokens, total.duplicatedTokens, total.tokens) ||
    format.percentage !== total.percentage ||
    format.percentageTokens !== total.percentageTokens
  ) {
    throw new Error("Invalid or incomplete duplication report");
  }
  let duplicatedLines = 0;
  let duplicatedTokens = 0;
  for (const clone of report.duplicates) {
    if (
      clone?.format !== "typescript" ||
      !Number.isSafeInteger(clone.lines) ||
      clone.lines <= 0 ||
      !Number.isSafeInteger(clone.tokens) ||
      clone.tokens <= 0
    ) {
      throw new Error("Invalid duplication clone");
    }
    for (const endpoint of [clone.firstFile, clone.secondFile]) {
      if (
        !expected.has(endpoint?.name) ||
        !Number.isSafeInteger(endpoint.start) ||
        !Number.isSafeInteger(endpoint.end) ||
        endpoint.start <= 0 ||
        endpoint.end < endpoint.start ||
        endpoint.end > expected.get(endpoint.name)
      ) {
        throw new Error("Invalid duplication clone source");
      }
    }
    duplicatedLines += clone.lines;
    duplicatedTokens += clone.tokens;
  }
  if (duplicatedLines !== total.duplicatedLines || duplicatedTokens !== total.duplicatedTokens) {
    throw new Error("Inconsistent duplication report totals");
  }
  duplicationInventory(consoleReport, expected, total.tokens);
  return { percentage: total.percentage, clones: total.clones };
}

export function checkDuplication(percentage, maximum, baseline) {
  if (!Number.isFinite(baseline) || baseline < 0 || baseline > 100) throw new Error("Invalid duplication baseline");
  if (percentage > maximum) throw new Error(`Duplication exceeds ${maximum}%`);
  if (percentage > baseline) throw new Error(`Duplication regressed: ${baseline}% -> ${percentage}%`);
}

export function crapFindings(report, expected, threshold, exitCode) {
  const methods = report?.methods;
  if (
    !Array.isArray(methods) ||
    report.threshold !== threshold ||
    !["passed", "failed"].includes(report.status) ||
    exitCode !== (report.status === "failed" ? 2 : 0)
  ) {
    throw new Error("Invalid CRAP report");
  }
  assertScope("CRAP report", [...new Set(methods.map((entry) => entry?.src))], expected);
  const findings = Object.create(null);
  for (const entry of methods) {
    if (
      !Number.isFinite(entry.crap) ||
      entry.crap < 0 ||
      typeof entry.method !== "string" ||
      entry.status !== (entry.crap > threshold ? "failed" : "passed")
    ) {
      throw new Error("Invalid CRAP method metrics");
    }
    if (entry.status === "failed") addFinding(findings, `${entry.src} ${entry.method}`, entry.crap);
  }
  if (Object.keys(findings).length > 0 !== (exitCode === 2)) throw new Error("Inconsistent CRAP report status");
  return findings;
}

export function knipFindings(report, allowedTypes, exitCode) {
  if (!Array.isArray(report?.issues)) throw new Error("Invalid Knip report");
  const findings = Object.create(null);
  for (const entry of report.issues) {
    if (typeof entry.file !== "string" || allowedTypes.some((kind) => !Array.isArray(entry[kind]))) {
      throw new Error("Invalid Knip issue");
    }
    for (const kind of allowedTypes) {
      for (const item of entry[kind]) {
        if (typeof item?.name !== "string") throw new Error("Invalid Knip issue name");
        addFinding(findings, `${kind}: ${entry.file} ${item.name}`, 1);
      }
    }
  }
  if (Object.keys(findings).length > 0 !== (exitCode === 1)) throw new Error("Inconsistent Knip report status");
  return findings;
}

export function mutationResult(report, expected) {
  if (report?.schemaVersion !== "1.0" || !report.files || typeof report.files !== "object") {
    throw new Error("Invalid mutation report");
  }
  assertScope("Mutation report", Object.keys(report.files), expected);
  const counts = { Killed: 0, Timeout: 0, Survived: 0, NoCoverage: 0 };
  for (const entry of Object.values(report.files)) {
    if (!Array.isArray(entry.mutants) || entry.mutants.length === 0)
      throw new Error("Missing mutants in mutation report");
    for (const mutant of entry.mutants) {
      if (!Object.hasOwn(counts, mutant?.status)) throw new Error(`Unexpected mutation status: ${mutant?.status}`);
      counts[mutant.status]++;
    }
  }
  return {
    covered: counts.Killed + counts.Timeout,
    total: Object.values(counts).reduce((sum, value) => sum + value, 0),
    counts,
  };
}

export function checkMutationBaseline(mutation, baseline) {
  const limit = baseline?.counts?.Timeout;
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid mutation timeout baseline");
  if (mutation.counts.Timeout > limit) {
    throw new Error(`Mutation timeout count regressed: ${limit} -> ${mutation.counts.Timeout}`);
  }
  compareRatio("Mutation score", mutation, baseline);
}

export function knipProjectFiles(debug, root) {
  const section = /^\[\.\] Finding project paths\r?\n([\s\S]*?)(?=^\[|$(?![\s\S]))/mu.exec(debug)?.[1];
  const paths = section && /\bpaths: \[([\s\S]*?)\]/u.exec(section)?.[1];
  if (!paths) throw new Error("Missing Knip project file inventory");
  const prefix = `${root}/`;
  return [...paths.matchAll(/['"]([^'"]+)['"]/gu)]
    .map((match) => match[1])
    .filter((path) => path.startsWith(prefix))
    .map((path) => path.slice(prefix.length));
}

export { enforceSecurityPolicy, securityAuditResult } from "./security-audit.mjs";
