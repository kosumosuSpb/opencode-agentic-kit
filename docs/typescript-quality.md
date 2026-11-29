# TypeScript quality gates for Kit development

Use Linux with Node.js 24.11 or later in the Node 24 line, npm, Python 3, Git,
and OpenCode 2.4.2. VERIFY and FULL run the real OpenCode integration suite.
Set `OPENCODE_BIN` to the absolute executable path if OpenCode is unavailable
on PATH or at `~/.opencode/bin/opencode`. FULL also uses `tar` and requires
registry access for both dependency audits.

Install both locked dependency trees from the repository root:

```sh
npm ci --ignore-scripts
npm --prefix quality/depcruise ci --ignore-scripts
npm run setup:test
```

The explicit `setup:test` command prepares the permanent, gitignored `.venv-dev`
with the pinned development test dependencies. Normal tests and Gates check
prerequisites without installing anything; `AGENTIC_EVIDENCE_PYTHON` can select
an absolute prepared interpreter instead. See [development prerequisites](development.md#development-test-prerequisites).

The second tree isolates dependency-cruiser's TypeScript 6 compiler. The
project still typechecks with TypeScript 7.0.2. The shared `tsconfig.json`
enables `strict`, `noImplicitReturns`, `noFallthroughCasesInSwitch`,
`noImplicitOverride`, `noUncheckedIndexedAccess`, and `exactOptionalPropertyTypes`
for production code, unit tests, and the OpenCode runtime fixtures.

| Command | Checks |
| --- | --- |
| `npm run gate:fast` | TypeScript typecheck, Biome lint and formatting, cognitive complexity, dependency graph, jscpd, gate tests, and Node unit tests |
| `npm run gate:verify` | FAST with Istanbul-enabled unit tests, OpenCode integration, combined coverage, CRAP Index, and Knip |
| `npm run gate:full` | VERIFY, mutation testing, both lockfile audits, and validation of the packed ESM plugin in Bun |

The initial mutation scope is `src/core/tasks.ts` with `tests_ts/tasks.test.ts`.
The command runner runs the entire selected test file for each mutant. Per-test
mutation coverage and coverage of the rest of the repository are outside this
initial FULL scope. The package smoke test packs locally, verifies the exact
production and release file inventory, and loads the extracted plugin using
Bun with runtime dependencies from the installed checkout. It also executes
the packaged Python adapter.
The separate [clean installation smoke](distribution.md#release-verification)
exercises OpenCode package resolution and plugin lifecycle.

## Dependency audit policy

FULL audits both lockfiles. Findings identify each underlying advisory and the
affected locked versions, split by production and development. A dependency
shared by both scopes is reported as production. The dependency-cruiser tree
is development-only. The original npm audit output and the normalized
`*.findings.json` reports are kept in the run directory.

Malformed reports, npm audit errors, and any High or Critical findings fail
FULL. Other findings require a maintainer-approved entry in
`quality/security-exceptions.json` matching the advisory (GHSA or `npm:<id>`),
package, exact version, and scope. Each entry also requires a justification
and an `expiresOn` date in `YYYY-MM-DD` format. Approval expires at the start
of that UTC date. New advisories and changed versions require separate review.
The four QG-01 acceptance exceptions expire on 2026-12-25. Review each
exception before public release and remove it when a compatible fix is
available. Exceptions never renew automatically.

Stryker 10.1.1 permits typed-rest-client 2.3.x. The scoped override selects
2.3.0 because its published implementation matches 2.3.1 and its declared
qs range accepts the security update. The root lockfile resolves qs 6.17.1.
Re-evaluate the override when upgrading Stryker.

## Baseline and targets

`quality/baseline.json` records the starting production file inventory,
coverage and mutation counts, and findings keyed by their source identity.
Coverage ratios and the mutation score must meet or exceed that baseline.
Duplication must stay at or below both the measured baseline and the target.
Stryker's score counts killed mutants and timeouts as detected. The timeout
count itself must not exceed the baseline.
Existing complexity and CRAP violations may stay at the recorded score or
improve. A new violation fails independently of removed violations. Dependency
rules cover cycles (including type-only edges), unresolved imports, core
imports of infrastructure, and production imports of tests. Knip reports
candidates for investigation and rejects newly reported candidates.

`quality/targets.json` contains the long-term goals: 95% line coverage, 90%
branch coverage, 95% function coverage, at most 3% duplication, CRAP at most
10, cognitive complexity at most 15, at least 90% mutation score, and zero
cycles, forbidden imports, confirmed unused production symbols, or type
errors. Duplication and the initial mutation scope already meet their targets.
For metrics with known debt, the gate checks the reviewed baseline instead.

The original calibration coverage floor is 2,650/2,920 lines (90.75%), 2,104/2,626 branches
(80.12%), and 479/492 functions (97.35%). Two calibration runs differed by
one line and one branch in the competing approval integration scenario.
The baseline records the lower observed counts and compares exact ratios
without a tolerance. Other starting measurements are 2.27% duplication,
21 cognitive complexity violations (maximum 63), 73 CRAP violations
(maximum 79.90), 35 production modules and 187 dependency edges, one type-only
cycle, three violations of the core-to-infrastructure rule, 17 Knip
candidates, and 59/65 killed mutants (90.77%).

### v0.9.0 release measurements

The final strict FULL gate passed against the reviewed release baseline.

| Metric | Result |
| --- | ---: |
| Production modules | 64 |
| Dependency edges | 418 |
| Line coverage | 94.02% |
| Branch coverage | 85.96% |
| Function coverage | 99.20% |
| Duplicated lines | 0.72% |
| Duplication clones | 9 |
| Cognitive complexity violations | 14 |
| Maximum cognitive complexity | 63 |
| CRAP violations | 60 |
| Maximum CRAP | 60.51 |
| Dependency findings | 4 |
| Knip findings | 14 |
| Mutation score (limited scope) | 90.77% |
| Strict FULL execution time | 294.50 s |

The release baseline records existing quality debt without relaxing
the long-term targets. A strict FULL pass does not imply that all
long-term quality targets have been reached.

See [technical debt](technical-debt.md) for post-release priorities.

Every invocation creates a separate directory under
`target/typescript-quality/run-*`. It holds command output, discovered
findings and metrics, and, at VERIFY and FULL, unit, integration, and combined
coverage in `coverage/`. Each coverage report includes Istanbul JSON, a summary,
LCOV, and a text report. OpenCode's instrumentation writes periodic snapshots.
A deliberately killed test process can lose hits after its most recent snapshot.

To propose a baseline update, run `node quality/gate.mjs full --measure`. This
writes a candidate to the run directory and never changes the checked-in
baseline. Compare the candidate with the previous baseline and separately
review changed source or mutation scope, score differences, and individual
findings before replacing the baseline by hand. Measurement mode never reports
a gate PASS. Run the regular gates with the reviewed baseline.
