# Structured test evidence v1 (WF-03C.1)

The Python bridge only observes framework results. TypeScript validates the report,
checks inventory and process consistency, makes workflow decisions and persists evidence.
A private per-attempt directory (0700) contains a report bound to a fresh UUID. The
bridge writes it exclusively (0600); stdout is never a report channel. The directory
is removed on every exit. Reports are limited to 4 MiB, UTF-8 JSON, schema version 1.

RED uses the selected cycle in the validated current Approval Revision. Both feature
and regression commands must observe its expectedRed.testId. The sole failed test
must have exactly one failed call event whose exception is an AssertionError under
the framework's standard semantics. expectedRed.reason is a nonempty, case-sensitive,
literal substring of str(exception); no regex, whitespace normalization or natural
language interpretation applies. Developer cannot replace this expectation.

GREEN and REFACTOR require that ID to pass. All runs require nonempty collection,
complete execution of collected tests, no collection/discovery/runner errors, no
unexpected successes, and process/report agreement. Nonmandatory skipped and expected
failure tests are permitted alongside real passing tests; they cannot satisfy a
required ID or a required Quality test file. Parametrized IDs retain the full nodeid;
unittest subtests retain their parent ID and individual subtest event IDs. Duplicate
custom IDs are rejected because they cannot be bound unambiguously.

Provenance binds project, task, approval, operation/run, cycle/stage (TDD), original
and resolved command, actual bridge argv, fingerprint and process result. Historical
TDD records retain their own before/after fingerprint; later worktree changes do not
invalidate that history. Legacy evidence without a structured report is rejected.

This provides integrity and accidental-mixup detection, not cryptographic attestation
against arbitrary Python code in the same process, and is not an OS sandbox.

## Wire schema

The report object has exactly `version: 1`, `runId` (fresh attempt UUID),
`framework` (`pytest` or `unittest`), `collected`, `tests`, `errors`,
`completed` (boolean), and `exitCode` (nonnegative integer or null).
`collected` contains unique `{id, file}` objects; `file` is the canonical absolute
source filename (null is retained for diagnostic discovery failures and cannot pass).
`tests` contains the same identities exactly once, with `status` in
`passed|failed|error|skipped|xfailed|xpassed` and a nonempty `events` array.
Each event has `phase: setup|call|teardown`, `outcome: passed|failed|skipped`,
`exception: null|{type, message, assertion}`, and `subtestId: null|string`.
Exception type is a qualified Python type, message is `str(exception)`, and
`assertion` records `issubclass(exception_type, AssertionError)`.
Session errors contain `{phase, type, message, assertion}`; phase is
`collection|discovery|runner|setup|teardown`. Duplicate JSON keys and unknown
fields are rejected. There are no stdout-derived counters; statuses and events
are validated together. Failed setup/teardown and unexpected success always reject RED.
A skipped unittest subtest conservatively marks its parent skipped.

The receipt envelope stores `report`, `binding`, `root`, `files` (Git inventory),
`originalCommand`, `command` (resolved approved argv), `executedCommand` (bridge argv),
`process` (`exitCode`, `signal`, `termination`, `outputSha256`) and `sha256` over
canonical envelope content excluding `sha256`. The digest detects corruption; it is
not a signature. The binding contains project/task/Approval/run/fingerprint, plus
cycle/stage for TDD. Wheel smoke uses the copied inventory as its source root while
preserving the existing isolated import environment.

The TypeScript gate copies the bridge into its instrumented runtime and verifies
execution from the extracted npm package. Framework integration tests use an already
prepared interpreter selected with `AGENTIC_EVIDENCE_PYTHON` (default the local `.venv-dev/bin/python`, prepared with `npm run setup:test`);
it must already provide pytest. The adapters themselves install nothing.

Contracts checked against CPython unittest 3.13.5 and pytest 9.2.0. Public APIs:
[pytest hooks](https://docs.pytest.org/en/stable/reference/reference.html#hooks),
[unittest TestResult and TestProgram](https://docs.python.org/3.13/library/unittest.html).
