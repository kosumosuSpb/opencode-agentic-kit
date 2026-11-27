# WF-05A Independent Design Validation

## Contract

- A bound Architect explicitly submits the current task drafts. The deterministic
  Design Contract runs first. Idle only reports readiness.
- A new isolated OpenCode session uses the configured Developer model and
  variant with its own semantic checklist and one structured result tool.
  The session must finish successfully and confirm the submission in its transcript.
- SQLite owns reservation ordering and receipts. A receipt binds the project,
  task, previous Approval Revision, raw draft hashes, normalized Approval
  hashes, Validator session and model, structured verdict, and completion time.
- At most two validations may start per native user turn. The second requires
  a changed snapshot after REJECT. An exception, interruption, or incomplete
  result closes the turn to further attempts. A current PASS is reused.
- Approval checks the current PASS in its reservation transaction after
  verifying the confirmed snapshots. Existing identical Approval and recovery
  retain their existing transaction semantics.

## Implementation notes

- The original ub-mode skill was loaded before edits. The first regression
  test observed that approvePrepared published a new revision without a PASS.
  The Approval suite went green after enforcing the receipt in its reservation
  preflight.
- The native Validator uses a hidden internal agent and an independent root
  session. Its context hook replaces host instructions, and the request,
  permission, tool, and prompt hooks verify the session capability. Review
  shares submission staging, deadlines and transcript checks while retaining
  its own prompts, tools, and result contract.
- OpenCode exposes committed user messages through the Session context API.
  Queued and steered messages become part of the active turn only after
  promotion at a loop boundary. Assistant messages and synthetic notices
  never advance the validation budget.
- Explicit /design requirements are passed while available in the live task
  binding. Resumed tasks without this context are evaluated from their drafts
  and the fixed Kit checklist.

## Native lifecycle boundaries

- The Semantic Design Validation deadline is 120 seconds. Cancellation,
  timeout and transcript failures release submission capability. An attempt
  without a confirmed result records no receipt and closes that user turn.
- The SQLite task-selection version changes on an actual task switch, even
  when another process switches away and back. Completion also checks the
  live Architect binding, current revision, input hashes and attempt order.
- OpenCode 2.4.1 calls the fork hook after copying a session. A native copy of
  a Validator session inherits its restrictions and gets no live submission
  capability. The native tests verify prompt admission on the original and
  the copy.
- The exact module-list comparison in the official VERIFY gate stops before
  analysis of the five added modules. The baseline is frozen for this stage.
  Diagnostic measurements use the same analyzers and report their results
  separately.

## Verification

- Node 24.22.3 development prerequisites passed with the prepared interpreter.
- RED showed that a new Approval could be created without independent evidence.
  GREEN passed all 20 Approval tests. Refactoring shared the independent
  session and transcript checks. The final regression run passed 277 unit
  tests, 20 quality-runner tests and 36 native OpenCode 2.4.1 integration tests.
- The legacy regression passed 239 Python tests in a temporary HOME/XDG with
  the prepared interpreter and existing tools. The legacy JS plugin suite
  passed under Node 24.
- The official VERIFY run `run-CdU4pW` stopped after 0.05 seconds on the
  frozen production source list. The five new modules caused the mismatch.
- Diagnostic run `run-BRLqzU` completed in 179.75 seconds. The earlier CRAP
  report whose coverage and source lines came from different snapshots was
  discarded. The final measurement and the repository comparison functions
  confirmed 93.11% line, 84.60% branch and 99.02% function coverage.
- Cognitive complexity and dependency findings matched the baseline.
  The eight clone pairs and their fragments matched the historical report.
  Duplication changed from 0.802% to 0.747%. CRAP findings went from 55 to 54,
  removing `OpenCodeReview.verify`. Knip findings went from 15 to 14, removing
  the unused exported `ReviewSubmission` type. Both analyzers reported no new
  or worsened findings.
- FULL and mutation were outside this stage. Work is partially verified
  pending the official source-list check and the independent audit.

## Worktree

The tracked diff excludes the new files listed as untracked below.

```text
 docs/native-roles.md                             |  13 +-
 src/core/approval.ts                             |  59 +++--
 src/index.ts                                     |  26 +-
 src/infrastructure/opencode-design.ts            |  92 +++++--
 src/infrastructure/opencode-review.ts            |  51 +---
 src/infrastructure/opencode-roles.ts             |   4 +-
 src/infrastructure/opencode-tasks.ts             |  10 +-
 src/infrastructure/review-session.ts             | 113 ++------
 src/infrastructure/role-permission-policy.ts     |   6 +-
 src/infrastructure/sqlite-approval-repository.ts |  11 +-
 src/infrastructure/sqlite-database.ts            |  47 +++-
 src/infrastructure/sqlite-store.ts               |  10 +-
 src/infrastructure/workflow-sessions.ts          |   7 +-
 tests/fixtures/foundation-runtime/index.ts       |  30 +++
 tests_integration/test_foundation_runtime.py     | 321 ++++++++++++++++++++++-
 tests_ts/approval.test.ts                        |  20 ++
 tests_ts/design-contract.test.ts                 |  18 ++
 tests_ts/opencode-design.test.ts                 |  42 ++-
 tests_ts/review-session.test.ts                  |   1 +
 tests_ts/sqlite-structure.test.ts                |   3 +-
 20 files changed, 662 insertions(+), 222 deletions(-)
```

```text
 M docs/native-roles.md
 M src/core/approval.ts
 M src/index.ts
 M src/infrastructure/opencode-design.ts
 M src/infrastructure/opencode-review.ts
 M src/infrastructure/opencode-roles.ts
 M src/infrastructure/opencode-tasks.ts
 M src/infrastructure/review-session.ts
 M src/infrastructure/role-permission-policy.ts
 M src/infrastructure/sqlite-approval-repository.ts
 M src/infrastructure/sqlite-database.ts
 M src/infrastructure/sqlite-store.ts
 M src/infrastructure/workflow-sessions.ts
 M tests/fixtures/foundation-runtime/index.ts
 M tests_integration/test_foundation_runtime.py
 M tests_ts/approval.test.ts
 M tests_ts/design-contract.test.ts
 M tests_ts/opencode-design.test.ts
 M tests_ts/review-session.test.ts
 M tests_ts/sqlite-structure.test.ts
?? docs/worklogs/WF-05A.md
?? src/core/design-validation.ts
?? src/infrastructure/independent-sessions.ts
?? src/infrastructure/opencode-design-validation.ts
?? src/infrastructure/opencode-independent-session.ts
?? src/infrastructure/sqlite-design-validation.ts
```
