import assert from "node:assert/strict";
import test from "node:test";
import * as results from "../results.mjs";

const sources = new Map([
  ["/repo/src/a.ts", 20],
  ["/repo/src/b.ts", 20],
]);
const cleanDuplication = {
  lines: 40,
  duplicatedLines: 0,
  sources: 2,
  clones: 0,
  tokens: 60,
  duplicatedTokens: 0,
  percentage: 0,
  percentageTokens: 0,
};

function duplicationReport(stats, duplicates = []) {
  return { statistics: { total: stats, formats: { typescript: stats } }, duplicates };
}

test("duplication must stay below both the baseline and the hard target", () => {
  assert.throws(() => results.checkDuplication(2.5, 3, 2.27), /regressed/);
  assert.throws(() => results.checkDuplication(3.1, 3, 4), /exceeds/);
  assert.doesNotThrow(() => results.checkDuplication(2, 3, 2.27));
});

test("duplication rejects an incomplete line count even when every source is claimed", () => {
  const files = new Map(Array.from({ length: 35 }, (_, index) => [`/repo/src/${index}.ts`, 12]));
  assert.throws(
    () => results.duplicationResult(duplicationReport({ ...cleanDuplication, lines: 1, sources: 35 }), files),
    /duplication report/i,
  );
  const summary =
    "Top files:\n  TOKENS  LINES   SIZE   CX  DUP%  PATH\n    30  20  1K  0  0.0  /repo/src/a.ts\n    30  20  1K  0  0.0  /repo/src/b.ts\nTop folders:\n";
  assert.deepEqual(results.duplicationResult(duplicationReport(cleanDuplication), sources, summary), {
    percentage: 0,
    clones: 0,
  });
  assert.throws(
    () => results.duplicationResult(duplicationReport(cleanDuplication), sources, summary.replace("b.ts", "other.ts")),
    /duplication source scope/i,
  );
});

test("duplication rejects inconsistent counters and clone paths outside the source inventory", () => {
  assert.throws(
    () => results.duplicationResult(duplicationReport({ ...cleanDuplication, percentage: 1 }), sources),
    /duplication report/i,
  );
  const endpoint = { name: "/repo/src/a.ts", start: 1, end: 5 };
  const clone = {
    firstFile: endpoint,
    secondFile: { ...endpoint, name: "/repo/src/other.ts" },
    format: "typescript",
    lines: 5,
    tokens: 5,
  };
  const stats = {
    ...cleanDuplication,
    clones: 1,
    duplicatedLines: 5,
    duplicatedTokens: 5,
    percentage: 12.5,
    percentageTokens: (100 * 5) / 60,
  };
  assert.throws(() => results.duplicationResult(duplicationReport(stats, [clone]), sources), /duplication.*source/i);
});

test("a new mutation timeout blocks even when the standard mutation score improves", () => {
  const mutation = results.mutationResult(
    {
      schemaVersion: "1.0",
      files: {
        "src/tasks.ts": {
          mutants: [
            ...Array.from({ length: 9 }, () => ({ status: "Killed" })),
            { status: "Timeout" },
            { status: "Survived" },
            { status: "NoCoverage" },
          ],
        },
      },
    },
    ["src/tasks.ts"],
  );
  assert.deepEqual(mutation, { covered: 10, total: 12, counts: { Killed: 9, Timeout: 1, Survived: 1, NoCoverage: 1 } });
  assert.throws(
    () => results.checkMutationBaseline(mutation, { covered: 9, total: 12, counts: { Timeout: 0 } }),
    /timeout.*regressed/i,
  );
});

const severityCounts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 };
const policyDate = "2026-11-25";
const exception = {
  advisory: "GHSA-xxxx-yyyy-zzzz",
  package: "glob",
  version: "10.0.0",
  scope: "production",
  justification: "Awaiting a supported upstream release",
  expiresOn: "2026-12-25",
};

function auditFixture(severity = "moderate") {
  const via = {
    source: 123,
    name: "glob",
    dependency: "glob",
    severity,
    range: "<11",
    url: "https://github.com/advisories/GHSA-xxxx-yyyy-zzzz",
  };
  return {
    auditReportVersion: 2,
    metadata: { vulnerabilities: { ...severityCounts, [severity]: 2, total: 2 } },
    vulnerabilities: {
      glob: { name: "glob", severity, nodes: ["node_modules/glob", "node_modules/tool/node_modules/glob"], via: [via] },
      tool: { name: "tool", severity, nodes: ["node_modules/tool"], via: ["glob"] },
    },
  };
}

const packageInventory = {
  "node_modules/glob": { version: "10.0.0" },
  "node_modules/tool/node_modules/glob": { version: "10.1.0", dev: true },
  "node_modules/tool": { version: "1.0.0", dev: true },
};

test("audit rejects contradictory counts, incomplete inventory, npm errors and inconsistent exit codes", () => {
  const options = { packages: packageInventory, exitCode: 0 };
  assert.throws(
    () =>
      results.securityAuditResult(
        {
          auditReportVersion: 2,
          metadata: { vulnerabilities: { ...severityCounts, high: 5 } },
          vulnerabilities: {},
        },
        options,
      ),
    /invalid npm audit report/i,
  );
  assert.throws(
    () => results.securityAuditResult({ ...auditFixture(), error: { code: "E503" } }, options),
    /invalid npm audit report/i,
  );
  assert.throws(() => results.securityAuditResult(auditFixture(), options), /exit code/i);
  assert.throws(() => results.securityAuditResult(auditFixture(), { packages: {}, exitCode: 1 }), /inventory/i);
  const inconsistent = auditFixture();
  inconsistent.metadata.vulnerabilities = { ...severityCounts, high: 2, total: 2 };
  assert.throws(() => results.securityAuditResult(inconsistent, { ...options, exitCode: 1 }), /counts/i);
});

test("audit separates locked production and development versions and counts underlying advisories", () => {
  const { findings, affectedPackages, affectedByScope } = results.securityAuditResult(auditFixture(), {
    packages: packageInventory,
    exitCode: 1,
  });
  assert.equal(affectedPackages, 2);
  assert.deepEqual(affectedByScope, { production: ["glob"], development: ["glob", "tool"] });
  assert.deepEqual(
    findings.map(({ package: name, version, scope }) => [name, version, scope]),
    [
      ["glob", "10.0.0", "production"],
      ["glob", "10.1.0", "development"],
    ],
  );
});

test("exceptions require an exact approved identity, scope, version, justification and current expiry", () => {
  const finding = { ...exception, severity: "moderate" };
  assert.doesNotThrow(() => results.enforceSecurityPolicy([finding], [exception], policyDate));
  for (const change of [{ advisory: "GHSA-xxxx-yyyy-1111" }, { scope: "development" }, { version: "10.1.0" }]) {
    assert.throws(
      () => results.enforceSecurityPolicy([{ ...finding, ...change }], [exception], policyDate),
      /unapproved/i,
    );
  }
  assert.throws(
    () => results.enforceSecurityPolicy([finding], [{ ...exception, expiresOn: policyDate }], policyDate),
    /expired/i,
  );
  assert.throws(
    () => results.enforceSecurityPolicy([finding], [{ ...exception, justification: " " }], policyDate),
    /invalid/i,
  );
  for (const severity of ["high", "critical"]) {
    assert.throws(
      () => results.enforceSecurityPolicy([{ ...finding, severity }], [exception], policyDate),
      /high|critical/i,
    );
  }
});

test("audit rejects meta-vulnerability records without a traceable advisory", () => {
  const report = auditFixture();
  report.vulnerabilities.glob.via = ["tool"];
  assert.throws(
    () => results.securityAuditResult(report, { packages: packageInventory, exitCode: 1 }),
    /traceable advisory/i,
  );
});
