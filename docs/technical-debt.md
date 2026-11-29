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
