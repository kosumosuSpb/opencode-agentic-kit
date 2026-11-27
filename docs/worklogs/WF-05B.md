# WF-05B Architect Prompt Migration and Design Validation UX

## Contract

- The native Architect prompt owns design methodology and the existing Spec,
  Plan and TDD authoring instructions. Role permissions stay in the existing
  policy. The Plan requires the Developer to load and follow the original
  ub-mode skill. The Architect does not load it.
- A live /design binding records the initial requirement and the ID Kit assigns
  to its generated starting prompt. The Validator reuses the ordered native
  Session context already read for the turn budget. Only user text after the
  confirmed starting message is eligible. The starting prompt and attachments
  stay out of the clarification payload.
- Requirements context is advisory and may be incomplete. Missing boundaries
  and restored bindings do not prevent validation of both draft snapshots.
  Additional text has a deterministic size limit.
- Internal violations keep the existing structured rejection. User requirement
  discrepancies go in the existing summary and can accompany PASS. Current
  PASS results return their original summary, including on reuse. Approval,
  attempt accounting and receipt identity remain governed by their existing
  contracts.

## Development log

- Confirmed the requested clean starting revision and read the original
  ub-mode skill, legacy prompts, native Design implementation and SDK types.
- RED reproduced a missing Contract First instruction in the native provider
  request and a readiness hint without the persisted summary. After migrating
  the Architect prompt, a separate native RED reproduced the missing
  clarification fields in the Validator request.
- GREEN passed 19 targeted unit tests and both native Design scenarios.
  The fixture checked order, truncation, task isolation and cached summaries.
- REFACTOR kept the clarification budget in one place and confined Design
  input to the Architect binding. An existing role
  registration test caught the loss of the explicit instruction to ask again
  about unanswered material questions. The instruction was restored.
- The legacy suite passed all 239 Python tests with a temporary HOME/XDG and
  an explicit path to the existing Kit quality tools. The legacy JavaScript
  plugin suite passed under Node 24.22.3.

## Verification

- Confirmed Node 24.22.3, OpenCode and Plugin SDK 2.4.1, TypeScript 7.0.2,
  schema 11 and the prepared development interpreter.
- Diagnostic run `run-bwR9Sj` measured the final code in 193.07 seconds,
  passing 277 unit tests, 20 gate tests and 36 native integration tests.
- Coverage moved from 3,744/4,021 to 3,758/4,035 lines, from 2,995/3,540
  to 3,002/3,548 branches, and from 816/824 to 818/826 functions.
  Cognitive complexity, dependency, CRAP and Knip findings matched the
  frozen baseline by identity and score. The dependency graph added one
  edge for the existing Node crypto API. All eight clone pairs and the
  source fragments on both sides matched the WF-05A report. Duplication
  moved from 0.7466% to 0.7426%.
- The final `npm run gate:verify` run `run-FvqMv5` passed in 202.07
  seconds. FULL and mutation were outside this stage. Independent audit is
  pending.
