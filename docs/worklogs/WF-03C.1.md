# WF-03C.1 work log

> Historical record: the former WF-03C.2 recommendation is superseded. [AUD-04B is deferred](../technical-debt.md#aud-04b--ignored-imports-outside-the-fingerprint) and does not block v0.9.0. Experimental results below are retained unchanged.

- Verified clean branch refactor/ts-workflow-foundation-v0.9 at d86b41c.
- Read original ub-mode and existing TDD, approval, quality, Python and SQLite boundaries.
- Chose one shared versioned report and TypeScript validator, with a Python framework bridge.
- Defined reason as a literal case-sensitive assertion-message substring; approval is authoritative.
- Existing baseline and quality scopes remain unchanged. New source scope requires measurement.
- Added real pytest/unittest contract tests and verified assertion identity/message checks.
- Wired current Approval snapshot expectations into both approved TDD command scopes.
- Added private report files, per-attempt UUIDs, size/schema/consistency checks and cleanup.
- Reused ProcessExecutor termination handling, Git inventory and transactional SQLite audit records.
- Migrated SQLite to schema 9; completed records require structured evidence, while old records remain stored.
- Reused the report contract for FAST, VERIFY, FULL and isolated wheel smoke.
- Updated simulated service/tool fixtures to exercise hooks and actual test callables; retained their original regression scenarios.
- Added real pytest/pytest-cov/Coverage FAST/VERIFY/FULL receipt/readiness coverage alongside the controlled companion fixtures.
- RED -> GREEN reproduced and fixed skipped unittest subtests satisfying a mandatory parent.
- RED -> GREEN reproduced and fixed ignored symlink test origins being hidden by realpath resolution.
- Verified persisted evidence corruption/legacy rejection, Approval binding and historical fingerprint retention.
- Measured staged execution on flat/src projects, actual editable installs, .pth leakage, uv and companion tools; see the staging report.
- Ran TypeScript and Python regressions, plugin checks and fresh Python bridge coverage/CRAP/Dryer checks.
- Refactored new Cognitive/CRAP findings after measurement; retained all baseline/target/security/scope configuration.
- Full measurements that preceded the final implementation are exploratory artifacts only. One interrupted-by-edit analysis had invalid CRAP mappings and is not accepted as a quality receipt.
- No commit, push, reset, deployment, remote write or dependency installation performed.

## Final verification

- Status: PARTIALLY VERIFIED pending independent audit and human baseline approval.
- Final measured FULL: `target/typescript-quality/run-AOypTv`, 162.07 seconds, completed.
- TypeScript: Biome, typecheck, 204 unit tests, 28 OpenCode integration tests, gate self-tests, dependency audits, mutation, package import and packaged adapter execution completed.
- Legacy Python regression: 239 tests passed without skips using the existing prepared interpreter. Node 24 plugin suite passed.
- Python bridge: Ruff check/format, Mypy, fresh coverage (175 statements, 3 missed; 42 branches, 2 partial; combined 98%), Crapper (maximum CRAP 8), Dryer (no duplicates) passed.
- Normal FAST: BLOCKED by unchanged production baseline scope (three added modules). It is not a PASS receipt.
- NOT RUN: normal repository VERIFY/FULL; their shared baseline scope preflight rejects the same added modules. The complete measured FULL ran instead.
- NOT RUN: legacy Python Runner gates; native TypeScript workflow is the requested gate implementation; the bridge was checked separately with Python tools.
- NOT RUN: mutation outside the existing `src/core/tasks.ts` scope. Mutation scope was not expanded.
- NOT RUN: Biome for the exploratory staged-execution script; it is outside the existing Biome include scope. No configuration was changed.

## Metrics against approved baseline

| Metric | Before | After |
| --- | --- | --- |
| cognitive findings | 17 | 17 |
| dependencies findings | 4 | 4 |
| crap findings | 66 | 61 |
| knip findings | 15 | 15 |
| Coverage lines | 3016/3273 (92.1479%) | 3229/3493 (92.4420%) |
| Coverage branches | 2454/2950 (83.1864%) | 2641/3161 (83.5495%) |
| Coverage functions | 600/611 (98.1997%) | 676/686 (98.5423%) |
| jscpd | 17 clones / 1.9702% | 17 clones / 1.8506% |
| Mutation | 59/65 (90.7692%) | 59/65 (90.7692%); 59 killed, 6 survived, 0 timeout/uncovered |
| Production graph | 47 modules / 250 edges | 50 modules / 271 edges |

## Changed findings only

- Cognitive: `parseTddCommand` improved 25 -> 24. No new findings.
- CRAP removed: `assertTddOperationIntegrity`, obsolete `testRunner`, `validateRequest`, `SqliteApprovalRepository.approvalRevision`, `SqliteTddRepository.#map`.
- CRAP improved: `parseTddCommand` 27.8876953125 -> 27.703703703703717; `ReviewService.#context` 19.13155976676385 -> 19.106962962962964.
- No new or worsened CRAP, Dependency or Knip findings.
- Clone comparison against `run-gOBpAF/duplication/jscpd-report.json`: zero added/removed clone pairs or fragments; line offsets changed only. All 17 clones are retained.

## Existing limits

- AUD-04B remains open; staged execution is an experiment, not production isolation. See [the experiment](WF-03C.1-staging.md).
- FULL is a measurement, not an approved baseline update or READY FOR REVIEW declaration.
- Existing Cognitive, Dependency, CRAP, Knip and frozen-scope mutation findings remain. No exceptions or targets changed.
- Same-process hostile Python code can forge observations; the private artifact/digest are integrity mechanisms, not cryptographic attestation.
- Full TDD completeness, historical/current semantics and the other deferred workflow services remain outside this increment.

## Changed files

- `adapters/python/agentic_test.py` (new)
- `agents/architect.md`
- `agents/developer.md`
- `docs/native-roles.md`
- `docs/structured-test-evidence.md` (new)
- `docs/worklogs/WF-03C.1-staging.md` (new)
- `docs/worklogs/WF-03C.1.md` (new)
- `experiments/wf-03c/staged-execution.mjs` (new)
- `quality/kit-coverage.mjs`
- `quality/package-validation.mjs`
- `src/core/approval.ts`
- `src/core/design-contract.ts`
- `src/core/design-plan.ts`
- `src/core/json.ts` (new)
- `src/core/quality.ts`
- `src/core/review.ts`
- `src/core/tdd-command.ts`
- `src/core/tdd.ts`
- `src/core/test-evidence.ts` (new)
- `src/index.ts`
- `src/infrastructure/python-test-evidence.ts` (new)
- `src/infrastructure/python-toolchain.ts`
- `src/infrastructure/python-verify-runner.ts`
- `src/infrastructure/sqlite-database.ts`
- `src/infrastructure/sqlite-tdd-repository.ts`
- `tests/fixtures/foundation-runtime/index.ts`
- `tests/fixtures/foundation-runtime/review-lifecycle.ts`
- `tests/fixtures/foundation-runtime/test-evidence-fixture.ts` (new)
- `tests/fixtures/python/pytest.py` (new)
- `tests_integration/test_foundation_runtime.py`
- `tests_ts/python-full-profile.test.ts`
- `tests_ts/python-toolchain-validation.test.ts`
- `tests_ts/python-verify-profile.test.ts`
- `tests_ts/quality-full.test.ts`
- `tests_ts/quality-verify.test.ts`
- `tests_ts/quality.test.ts`
- `tests_ts/review.test.ts`
- `tests_ts/tdd.test.ts`
- `tests_ts/test-evidence.test.ts` (new)

## Git state

- Branch: `refactor/ts-workflow-foundation-v0.9`; HEAD remains `d86b41cdb574ca5dc03015caf0b44dc3f70609f8`.
- Working tree contains the implementation changes and new files listed above; nothing committed, pushed or reset.

Tracked diff stat (new files are separately listed above):

```text
agents/architect.md                                |  10 +
 agents/developer.md                                |  10 +
 docs/native-roles.md                               |   6 +-
 quality/kit-coverage.mjs                           |   8 +-
 quality/package-validation.mjs                     |  27 +++
 src/core/approval.ts                               |  14 +-
 src/core/design-contract.ts                        |   8 +
 src/core/design-plan.ts                            |  25 +--
 src/core/quality.ts                                |  74 ++++++--
 src/core/review.ts                                 |   7 +-
 src/core/tdd-command.ts                            |   7 +-
 src/core/tdd.ts                                    | 201 ++++++++++++---------
 src/index.ts                                       |   1 +
 src/infrastructure/python-toolchain.ts             |   5 +-
 src/infrastructure/python-verify-runner.ts         |  13 +-
 src/infrastructure/sqlite-database.ts              |  25 ++-
 src/infrastructure/sqlite-tdd-repository.ts        |  68 +++++--
 tests/fixtures/foundation-runtime/index.ts         |  26 ++-
 .../foundation-runtime/review-lifecycle.ts         |   1 +
 tests_integration/test_foundation_runtime.py       | 119 +++++++-----
 tests_ts/python-full-profile.test.ts               | 169 ++++++++++++++---
 tests_ts/python-toolchain-validation.test.ts       |   8 +-
 tests_ts/python-verify-profile.test.ts             | 148 ++++++++++-----
 tests_ts/quality-full.test.ts                      |   7 +-
 tests_ts/quality-verify.test.ts                    |   7 +-
 tests_ts/quality.test.ts                           |   7 +-
 tests_ts/review.test.ts                            |   9 +-
 tests_ts/tdd.test.ts                               | 131 ++++++++++++--
 28 files changed, 824 insertions(+), 317 deletions(-)
```

Fresh Python proof artifacts are retained under `target/typescript-quality/run-AOypTv/python-adapter/` (coverage JSON/LCOV, test output and companion metrics). Exact Python bridge coverage: lines 172/175 (98.2857%), branches 40/42 (95.2381%), combined 97.6959%. Staging observations are retained in `target/typescript-quality/run-AOypTv/staged-experiment.json`.

## External audit corrections

- Reproduced SE-01 with real standalone pytest, SE-02 by adding a skipped subtest to a passing unittest report and recomputing its digest, and SE-03 with same-name user helpers under unittest and pytest.
- SE-01 recognizes the runner after the fixed uv prefix or at the start of argv. Wheel smoke is recognized at the Python script argument. Tests cover pytest and py.test markers, Python module invocations, uv, coverage and wheel smoke.
- SE-02 requires passing cases to have only passing events, failed cases to have assertion failures, and expected failures to have a nonpassing event with an exception. Optional skipped and expected failures can coexist with a mandatory pass.
- SE-03 checks the originating stdlib unittest module before interpreting a frame as a fixture wrapper. Subtest callbacks can inspect the still-active stdlib wrapper. Native pytest uses its own phase. Unclassified unittest failures cannot confirm RED.
- Biome, TypeScript typecheck, Ruff, Mypy, 214 npm tests and 3 targeted OpenCode integration tests passed. Python bridge coverage instrumentation exercised 29 scenarios. The two executable-routing scenarios ran with their normal interpreters in npm test.
- Python bridge line coverage was 189/193 (97.93%) and branch coverage was 47/52 (90.38%). Maximum CRAP was 9 and Dryer reported no duplicate candidates.
- Final measured FULL completed in 139.56 s under `target/typescript-quality/run-0Ek8LO` with 214 unit tests, 28 integrations, gate self-tests, mutation, package smoke and audits.
- TypeScript coverage baseline → run-AOypTv → audit FULL: lines 92.15% → 92.44% → 92.55%, branches 83.19% → 83.55% → 83.78%, functions 98.20% → 98.54% → 98.54%. All 17 clone pairs and fragments match both reference runs. Mutation remains 59/65.
- Exact Cognitive, Dependency, CRAP and Knip findings match run-AOypTv. Against the approved baseline, the only changes are the Cognitive and CRAP improvements already listed above.
- Git HEAD is d86b41c. Tracked diff is 30 files, +828/−336, with 11 additional untracked files. The ordinary gates still require the separately approved production inventory update. The measurement did not change baseline, targets, security exceptions or scopes.
