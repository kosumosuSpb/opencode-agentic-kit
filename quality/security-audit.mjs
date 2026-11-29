import { writeFileSync } from "node:fs";
import { join } from "node:path";
import semver from "semver";
import { readJsonReport } from "./tool.mjs";

const levels = ["info", "low", "moderate", "high", "critical"];
const advisoryKey = /^(GHSA-(?:[a-z0-9]{4}-){2}[a-z0-9]{4}|npm:[1-9]\d*)$/u;
const githubAdvisory = /^https:\/\/github\.com\/advisories\/(GHSA-(?:[a-z0-9]{4}-){2}[a-z0-9]{4})$/u;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function counter(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function key({ advisory, package: name, version, scope }) {
  return `${advisory} ${name}@${version} (${scope})`;
}

export function securityAuditResult(report, { packages, exitCode, developmentOnly = false }) {
  const { metadata, vulnerabilities } = report ?? {};
  const counts = metadata?.vulnerabilities;
  if (
    report?.auditReportVersion !== 2 ||
    Object.hasOwn(report, "error") ||
    !isObject(vulnerabilities) ||
    !isObject(packages) ||
    !counts ||
    [...levels, "total"].some((name) => !counter(counts[name])) ||
    levels.reduce((sum, name) => sum + counts[name], 0) !== counts.total ||
    Object.keys(vulnerabilities).length !== counts.total
  ) {
    throw new Error("Invalid npm audit report");
  }
  if (exitCode !== (counts.total === 0 ? 0 : 1)) throw new Error("Inconsistent npm audit exit code");

  const observed = Object.fromEntries(levels.map((level) => [level, 0]));
  const findings = new Map();
  const traceable = new Set();
  const affectedByScope = { production: [], development: [] };
  for (const [name, vulnerability] of Object.entries(vulnerabilities)) {
    const { nodes, via, severity } = vulnerability ?? {};
    if (
      name !== vulnerability?.name ||
      !levels.includes(severity) ||
      !Array.isArray(nodes) ||
      !nodes.length ||
      new Set(nodes).size !== nodes.length ||
      !Array.isArray(via) ||
      !via.length
    ) {
      throw new Error(`Invalid npm audit entry: ${name}`);
    }
    observed[severity]++;
    const versions = nodes.map((path) => {
      const instance = Object.hasOwn(packages, path) && packages[path];
      if (
        typeof path !== "string" ||
        (path !== `node_modules/${name}` && !path.endsWith(`/node_modules/${name}`)) ||
        !instance ||
        !semver.valid(instance.version)
      ) {
        throw new Error(`Invalid npm audit package inventory: ${name}`);
      }
      return { version: instance.version, scope: developmentOnly || instance.dev ? "development" : "production" };
    });

    for (const scope of new Set(versions.map((instance) => instance.scope))) affectedByScope[scope].push(name);

    for (const cause of via) {
      if (typeof cause === "string") {
        if (!Object.hasOwn(vulnerabilities, cause)) throw new Error(`Unknown npm audit reference: ${cause}`);
        continue;
      }
      if (
        cause?.name !== name ||
        cause.dependency !== name ||
        !levels.includes(cause.severity) ||
        typeof cause.range !== "string" ||
        !semver.validRange(cause.range) ||
        !Number.isSafeInteger(cause.source) ||
        cause.source <= 0
      ) {
        throw new Error(`Invalid advisory for ${name}`);
      }
      const advisory = githubAdvisory.exec(cause.url)?.[1] ?? `npm:${cause.source}`;
      const affected = versions.filter(({ version }) => semver.satisfies(version, cause.range));
      if (!affected.length) throw new Error(`Advisory does not match npm audit package inventory: ${name}`);
      for (const instance of affected) {
        const finding = { advisory, package: name, ...instance, severity: cause.severity };
        const existing = findings.get(key(finding));
        if (existing && existing.severity !== finding.severity)
          throw new Error(`Conflicting advisory severity: ${advisory}`);
        findings.set(key(finding), finding);
      }
      traceable.add(name);
    }
  }
  if (levels.some((level) => observed[level] !== counts[level]))
    throw new Error("Inconsistent npm audit severity counts");
  // Indirect entries must lead to a direct advisory, even if a reference chain contains a cycle.
  let changed = true;
  while (changed) {
    const before = traceable.size;
    for (const [name, entry] of Object.entries(vulnerabilities)) {
      if (entry.via.some((cause) => typeof cause === "string" && traceable.has(cause))) traceable.add(name);
    }
    changed = traceable.size !== before;
  }
  if (traceable.size !== counts.total) throw new Error("npm audit entry without a traceable advisory");
  return { affectedPackages: counts.total, counts, affectedByScope, findings: [...findings.values()] };
}

export function enforceSecurityPolicy(findings, exceptions, today) {
  if (!Array.isArray(exceptions)) throw new Error("Invalid security exception list");
  const approved = new Set();
  for (const exception of exceptions) {
    const { advisory, package: name, version, scope, justification, expiresOn } = exception ?? {};
    const date = typeof expiresOn === "string" && new Date(expiresOn);
    if (
      !advisoryKey.test(advisory) ||
      typeof name !== "string" ||
      !name.trim() ||
      !semver.valid(version) ||
      !["production", "development"].includes(scope) ||
      typeof justification !== "string" ||
      !justification.trim() ||
      !date ||
      !Number.isFinite(date.valueOf()) ||
      date.toISOString().slice(0, 10) !== expiresOn ||
      approved.has(key(exception))
    ) {
      throw new Error("Invalid security exception");
    }
    if (expiresOn <= today) throw new Error(`Expired security exception: ${key(exception)}`);
    approved.add(key(exception));
  }

  const blocking = findings
    .filter((finding) => ["high", "critical"].includes(finding.severity) || !approved.has(key(finding)))
    .map((finding) => `${finding.severity}: ${key(finding)}`);
  if (blocking.length) throw new Error(`Unapproved or non-exemptable npm advisory: ${blocking.join(", ")}`);
}

export async function auditLockedTree({ name, cwd, artifact, exceptions, run, show, developmentOnly = false }) {
  const command = ["npm", "audit", "--audit-level=info", "--include=dev", "--json"];
  const result = await run(name, command, { cwd, exits: [0, 1] });
  const packages = readJsonReport(join(cwd, "package-lock.json")).packages;
  const { affectedPackages, counts, affectedByScope, findings } = securityAuditResult(JSON.parse(result.stdout), {
    packages,
    exitCode: result.exitCode,
    developmentOnly,
  });
  const production = findings.filter(({ scope }) => scope === "production");
  const development = findings.filter(({ scope }) => scope === "development");
  const report = { affectedPackages, counts, affectedByScope, production, development };
  writeFileSync(join(artifact, `${name}.findings.json`), `${JSON.stringify(report, null, 2)}\n`);
  show(
    `  ${name}: ${affectedPackages} affected packages (${affectedByScope.production.length} production, ${affectedByScope.development.length} development), ${production.length} production and ${development.length} development advisory/version matches`,
  );
  if (counts.high || counts.critical) throw new Error(`${name} reported High/Critical vulnerabilities`);
  enforceSecurityPolicy(findings, exceptions, new Date().toISOString().slice(0, 10));
}
