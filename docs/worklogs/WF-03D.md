# WF-03D — TDD contract and completeness (AUD-03)

Status: **PARTIALLY VERIFIED**. Implementation and measured FULL are complete; ordinary gates await independent audit and approval of the production inventory baseline. No baseline approval is implied.

## Starting state and boundaries

Verified branch `refactor/ts-workflow-foundation-v0.9`, HEAD `57e45ba`, and a clean worktree. Read the original `/home/kosumosu/.agents/skills/ub-mode/SKILL.md` and the requested Python/TypeScript implementation and regression sources. The Python behavior is a migration reference, not a new workflow design. No commits, push, reset, deployment, remote writes, specification edits, baseline/target/security-exception changes, coverage-scope changes, mutation-scope changes, or new user workflow commands were performed.

AUD-04B is deferred in [technical-debt.md](../technical-debt.md). Workflow and roadmap link to it. The experiment and its results remain in the WF-03C.1 historical worklogs, with a superseding-decision notice. Ordinary checks still execute in the project; wheel and Mutation isolation are unchanged.

## Responsibilities and data boundaries

- `ApprovalService.tddPlan()` projects the existing machine contract and AC identifiers from the validated current Approval Revision.
- Pure TDD validators enforce project/task/revision identity, approved cycles/commands/expectations, operation integrity, chronological stage transitions, six required stage/scope runs per cycle, AC coverage, uniqueness, and absence of pending evidence. `TDDService.history()` provides a partial audit view; `evidence()` requires full Plan completeness.
- SQLite uses the same transition rule inside the existing reservation transaction. Prior completed operations are validated when advancing, preserving concurrency and recovery guarantees.
- `CurrentCheckService` owns refresh lifecycle independently of immutable TDD. Its SQLite repository stores a new append-ordered ledger (`current_checks`, schema 10), reserves before execution, guards terminal writes, recovers dead-owner reservations and protects Environment Revision. It reuses valid successful TDD/current proofs and groups identical approved argv by all required test IDs.
- Review validates historical completeness before Quality readiness, refreshes missing current checks on creation, and revalidates current reports at capture/publication/readiness/Acceptance. Its existing TDD digest now includes selected current proof and the environment state token. Task/Approval identity is checked across asynchronous refresh and capture. Reviewer remains independent and read-only.
- Native `/review` and `/finalize` preflight history and refresh tests before expensive VERIFY/FULL. Standalone `/gate` remains independent. Acceptance's transaction also rejects pending refresh operations.

Historical/current behavior and the non-TDD recorder concept were ported from Python (`AcceptanceCheckRecorder`, stale-evidence continuation). Newly implemented TypeScript contracts include approved-Plan-wide completeness, transactional two-scope transitions, structured current-proof deduplication, the SQLite refresh ledger, automatic refresh/preflight and native role guidance. No Python JSON storage or subprocess implementation was copied into Core.

## TDD and verification log

1. Added regression contracts for empty/partial/multicycle history, missing scopes, order, invalid/foreign/aborted operations and AC coverage. Ran RED: validators with no behavior produced three expected missing-exception failures. Implemented the minimum validator and shared transition rule; corrected a test whose pending fixture accidentally reused a completed ID.
2. Added current-state and Review regressions. Targeted GREEN initially passed 22 scenarios; later expanded to 30, including Acceptance, task/Environment changes and proof replacement during publication. Historical source changes and failed refresh preserve the original history. Identical commands must satisfy every required test ID before reuse.
3. Initial `npm test`: 221/221. Expanded runs: 224/224, then 228/228. Final measurement contains the final suite count.
4. Prepared `.venv-dev` with explicit `npm run setup:test`, using pinned pytest 9.2.0, pytest-cov 7.1.0, coverage 7.17.3. Missing prerequisites fail with setup/override instructions. Sandbox initially prevented subprocess execution/network; approved escalated local test execution and explicit setup succeeded. No automatic installation occurs during normal Gate/test runs. `AGENTIC_EVIDENCE_PYTHON` remains supported and validated.
5. Python regression: system `python3 -m unittest discover -s tests -v` ran 239 with four preexisting prerequisite skips. Reran with `.venv-dev/bin/python`: **239/239, no skips**. JavaScript plugin suite on Node 24 passed. Gate self-tests: 20/20.
6. Real OpenCode regression before the added continuation: 28/28. Added the Python-named `test_completed_tdd_survives_stale_evidence_and_fresh_review` with real pytest and SQLite: six runs, legal source change, successful and failed refresh, restart, Environment Revision, Approval replacement, v9-to-v10 migration, live-owner blocking and dead-owner recovery. It passed. A mistyped secondary unittest selector failed discovery and was corrected. Native sequence then exposed an expected-count mismatch after intentionally adding a second standalone FAST; updated it to require both passes, and the full native sequence passed (22.26 s).
7. First measured FAST (`run-RDMU70`): 17 unchanged clones, one new Cognitive 16 in reservation. Split pending-owner recovery out of reservation.
8. Measured VERIFY (`run-2vRqNS`): completed in 143.27 s. New CRAP findings were `CurrentCheckService.#find` 16.65, `#recoverPending` 52.95 and `assertOperationProvenance` 16. Split historical-proof selection and added malformed-provenance and recovery behavior coverage. Removed the unused external export of the internal `assertTestEvidence` validator reported by Knip. Final FULL will compare the corrected findings.
9. Ordinary TypeScript FAST correctly blocks on the unchanged approved inventory: added `src/core/current-checks.ts` and `src/infrastructure/sqlite-current-check-repository.ts` need independent baseline review. Measurement mode does not report Gate PASS.
10. Exact legacy Python Runner FAST/VERIFY commands both stop with `NO_ACTIVE_TASK`; no approved Runner task was fabricated to bypass this precondition. Ruff and Mypy are absent from the system interpreter; no dependencies were installed merely to enable those gates. TypeScript Biome, typecheck, coverage, CRAP, dependency, duplication, Knip and mutation are provided by the TypeScript gates.

## Final measurement

One final measured FULL completed in **157.77 s**, under `target/typescript-quality/run-kumVYf/`. Its `baseline-candidate.json` is a proposal, not an approved baseline or a normal Gate PASS. No production or test source changed after this run; only documentation/report updates followed.

- Biome (102 scoped files), TypeScript typecheck, gate self-tests (20), **229 unit tests**, **29 real OpenCode integrations**, package pack/extract/import and packaged Python bridge smoke all passed. The final exact `nvm exec 24 node tests/test_plugin.cjs` passed on Node 24.22.3.
- Both read-only dependency audits completed under unchanged approved security exceptions. The main tree reports 25 affected packages, with the same existing four production advisory/version matches; depcruise reports zero affected packages. These are not new exceptions or zero-vulnerability claims.
- Reference: `quality/baseline.json` and the last starting FULL `target/typescript-quality/run-DQNlZl/metrics.json` agree.

| Metric | Starting FULL | WF-03D final FULL |
| --- | ---: | ---: |
| Production modules / dependency edges | 50 / 273 | 52 / 285 |
| Cognitive findings >15 (maximum) | 17 (63) | 17 (63) |
| CRAP findings >10 (maximum) | 61 (60.51) | 61 (60.51) |
| Dependency findings | 4 | 4 |
| Knip findings | 15 | 15 |
| jscpd clones / duplicated lines | 17 / 1.8482% | 17 / 1.7801% |
| Line coverage | 3243/3504 (92.5514%) | 3434/3696 (92.9113%) |
| Branch coverage | 2661/3176 (83.7846%) | 2778/3302 (84.1308%) |
| Function coverage | 679/689 (98.5486%) | 722/732 (98.6339%) |
| Mutation | 59/65 (90.7692%) | 59/65 (90.7692%) |

Only changed findings and clones:

- CRAP `src/core/review.ts ReviewService.#context`: **19.106963 → 18.147474**. No added/removed Cognitive, Dependency or Knip findings; no new CRAP finding. New current-check functions have maximum CRAP **9**; owner recovery is **8.087791**, historical-proof selection **7.036814**, provenance validation **8**. The prior VERIFY's three new findings were removed before FULL.
- The same existing `/review`–`/finalize` setup clone expanded: old `src/index.ts:436–442` ↔ `465–471`, 7 lines / 59 tokens; current `src/index.ts:470–478` ↔ `501–509`, 9 lines / 85 tokens. It adds the same two explicit preflight calls at two independent command boundaries. This preserves visible ordering without introducing an Operation Coordinator or refactoring command ownership. The other 16 clone pairs/fragments are unchanged; no additional clone pair exists. Overall duplication decreased.

## Limitations and NOT RUN

- Ordinary TypeScript FAST: **BLOCKED**, unchanged production inventory baseline rejects the two new production files. Ordinary VERIFY/FULL: **NOT RUN**, the same mandatory inventory check prevents them from reaching their checks. The final measurement is not mislabeled PASS. Stop here for independent audit and baseline agreement.
- Exact legacy Python Runner FAST and VERIFY: **NOT RUN beyond preflight**, both return `NO_ACTIVE_TASK`. No legacy task, approved documents or external global installation was fabricated/modified. Legacy Runner FULL: **NOT RUN**, same precondition and not a Python release.
- Python Ruff/Mypy: **NOT RUN**, not installed in the available Python interpreters. No tools were installed just to make these checks available. Python Crapper/Dryer/Mutator analysis of production Python: **not applicable**, production Python did not change. Their TypeScript equivalents and the frozen mutation scope ran in FULL. Python regression rerun in `.venv-dev` had no skips.
- Existing repository-wide quality debt remains: 17 Cognitive and 61 CRAP findings, 4 dependency and 15 Knip findings; line/branch coverage still falls below aspirational targets. This task added no new finding and did not weaken thresholds. Mutation remains restricted to `src/core/tasks.ts`; it does not establish mutation coverage of the new TDD/current-check code.
- AUD-04B is explicitly deferred. Fingerprint covers inventoried files plus explicit Environment Revision, not the entire computing environment. No OS sandbox is claimed.
- Worktree changes remain uncommitted. No commit, push, reset, clean, deploy or remote write was performed.


## Changed files and Git state

Tracked diff stat (new files are listed separately by Git status):

```text
 .gitignore                                         |   2 +
 agents/developer.md                                |   4 +
 agents/reviewer.md                                 |   4 +
 docs/ROADMAP.md                                    |   4 +
 docs/development.md                                |   6 +
 docs/structured-test-evidence.md                   |   2 +-
 docs/typescript-quality.md                         |   6 +
 docs/workflow.md                                   |  26 +++--
 docs/worklogs/WF-03C.1-staging.md                  |   2 +
 docs/worklogs/WF-03C.1.md                          |   2 +
 package.json                                       |   8 +-
 quality/gate.mjs                                   |   8 +-
 src/core/approval.ts                               |  13 ++-
 src/core/review.ts                                 |  67 ++++++++---
 src/core/tdd.ts                                    | 107 +++++++++++++++++
 src/core/test-evidence.ts                          |   2 +-
 src/index.ts                                       |  38 ++++++
 src/infrastructure/environment-state.ts            |   1 +
 src/infrastructure/opencode-roles.ts               |   3 +
 src/infrastructure/sqlite-acceptance-repository.ts |   5 +-
 src/infrastructure/sqlite-database.ts              |  36 +++++-
 src/infrastructure/sqlite-store.ts                 |   3 +
 src/infrastructure/sqlite-tdd-repository.ts        |  28 +----
 tests/fixtures/foundation-runtime/index.ts         |  10 +-
 .../foundation-runtime/review-lifecycle.ts         |  28 ++++-
 tests_integration/test_foundation_runtime.py       | 128 ++++++++++++++++++---
 tests_ts/review.test.ts                            | 102 +++++++++++++++-
 tests_ts/tdd.test.ts                               |  12 +-
 28 files changed, 565 insertions(+), 92 deletions(-)
```

Complete changed/new file list (`git status --short`):

```text
 M .gitignore
 M agents/developer.md
 M agents/reviewer.md
 M docs/ROADMAP.md
 M docs/development.md
 M docs/structured-test-evidence.md
 M docs/typescript-quality.md
 M docs/workflow.md
 M docs/worklogs/WF-03C.1-staging.md
 M docs/worklogs/WF-03C.1.md
 M package.json
 M quality/gate.mjs
 M src/core/approval.ts
 M src/core/review.ts
 M src/core/tdd.ts
 M src/core/test-evidence.ts
 M src/index.ts
 M src/infrastructure/environment-state.ts
 M src/infrastructure/opencode-roles.ts
 M src/infrastructure/sqlite-acceptance-repository.ts
 M src/infrastructure/sqlite-database.ts
 M src/infrastructure/sqlite-store.ts
 M src/infrastructure/sqlite-tdd-repository.ts
 M tests/fixtures/foundation-runtime/index.ts
 M tests/fixtures/foundation-runtime/review-lifecycle.ts
 M tests_integration/test_foundation_runtime.py
 M tests_ts/review.test.ts
 M tests_ts/tdd.test.ts
?? docs/technical-debt.md
?? docs/worklogs/WF-03D.md
?? quality/development-tests.mjs
?? quality/tests/development-tests.test.mjs
?? requirements-dev-test.txt
?? src/core/current-checks.ts
?? src/infrastructure/sqlite-current-check-repository.ts
?? tests/fixtures/foundation-runtime/tdd-plan-fixture.ts
?? tests_ts/current-checks.test.ts
?? tests_ts/tdd-completeness.test.ts
```

HEAD remains `57e45ba` on `refactor/ts-workflow-foundation-v0.9`. There are 28 tracked modified files and 10 untracked new files. Baseline, targets, security exceptions, coverage scope and mutation scope match HEAD.

Final exact `npm test` rerun after the measurement: **229/229**, no skips, in 14.08 s, using the permanent `.venv-dev`. Final `git diff --check` passed. Audit findings JSON matches the starting FULL exactly.
