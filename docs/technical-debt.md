# Technical debt

## AUD-04B — ignored imports outside the fingerprint

- Status: **deferred**; does not block v0.9.0. WF-03C.2 is removed from the current roadmap by the project owner.
- Problem: ignored untracked project files can affect tests and static analyzers without changing the workflow fingerprint.
- Reproduction: an allowed test imports an ignored Python module; changing that module changes the result while the fingerprint remains unchanged.
- Reason for deferral: complete isolation is disproportionately complex relative to the practical significance of this defect.
- Revisit when there is confirmed practical need or a simple, reliable solution becomes available.
- Boundary: the fingerprint confirms the state of inventoried project files, not the entire execution environment. Environment Revision records explicit environment preparation; it does not fingerprint every installed package or external input.

Ordinary TDD and Quality commands continue running in the project. No ordinary-check staging, copying, temporary Git repositories, Python import isolation bootstrap, or OS sandbox is introduced. Existing isolated Mutation and wheel workspaces remain unchanged.

The [staging experiment](worklogs/WF-03C.1-staging.md) and [WF-03C.1 worklog](worklogs/WF-03C.1.md) are retained as historical evidence; their former WF-03C.2 recommendation is superseded by this decision.

## UX-05 — native presentation of independent workflow results

- Status: **deferred**; does not block v0.9.0.
- Problem: independent Review and Design Validation reports use the same muted
  synthetic notice style as intermediate workflow progress.
- Cause: OpenCode 2.4.2 does not expose a presentation style or severity field
  for `session.synthetic`, or a supported API for publishing an existing
  assistant response in another session.
- Desired behavior: visually distinguish final workflow results from
  intermediate progress using native OpenCode presentation capabilities.
- Alternative: investigate native navigation to the original independent
  Reviewer or Design Validator session.
- Reason for deferral: cosmetic limitations do not justify weakening
  independent review guarantees or introducing custom TUI infrastructure.
- Revisit when OpenCode provides suitable native capabilities.
- Boundary: preserve independent sessions, verified structured conclusions,
  evidence integrity, and model-context filtering. Do not introduce additional
  LLM requests solely for presentation, fabricate assistant messages, or
  restore the custom TUI.

See [native command feedback](workflow.md#native-command-feedback-and-review-evidence-v09).

## Architecture and code quality

- Status: **deferred until after v0.9.0**.
- The release baseline records measured quality debt without changing
  the quality targets.
- CRAP: 60 violations above 10, maximum 60.51.
- Cognitive complexity: 14 violations above 15, maximum 63.
- Dependency graph: one circular dependency and three Core-to-Infrastructure
  dependencies.
- Coverage: 94.02% lines, 85.96% branches, 99.20% functions.
- Duplication: 9 clones, 0.72% duplicated lines.
- Knip: 14 findings requiring confirmation.
- Mutation testing remains limited to src/core/tasks.ts.
- Integration tests took 237.70 seconds in the final release measurement.

Post-release priorities:

- Audit responsibility boundaries, SOLID compliance and object-oriented design.
- Prefer encapsulation, composition and dependency inversion over procedural
  orchestration where justified.
- Eliminate circular and Core-to-Infrastructure dependencies.
- Review large services for Single Responsibility Principle violations.
- Reduce CRAP and cognitive complexity without weakening behavioral contracts.
- Improve coverage and expand mutation testing.
- Optimize integration test execution without reducing verification guarantees.
- Resolve existing dependency security exceptions before their expiration.

Do not introduce classes solely to wrap stateless functions or refactor
solely to improve metric scores. Preserve deterministic workflow contracts,
evidence integrity and independent review guarantees.
