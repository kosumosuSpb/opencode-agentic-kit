# Native roles (v0.9)

Agentic Kit registers `architect`, `developer` and `reviewer` as primary agents
through the OpenCode 2.4.1 agent editor. No installer or copied agent Markdown
files are needed. The native agent configuration remains the source of model
selection; Kit does not hardcode a provider or model.

## Required model setup before the first workflow task

Explicitly assign a model to each of `architect`, `developer` and `reviewer`.
Kit has no default role models. A model displayed in the TUI (for example, the
host's default model) does not by itself mean that a role has a configured model.

1. Connect the providers you intend to use with `/connect` in OpenCode.
2. Use `/models` to find the available models and their exact `provider/model`
   identifiers.
3. Merge the following fragment into your OpenCode configuration, replacing all
   three placeholders with available model IDs. For a global configuration on
   Linux, edit `${XDG_CONFIG_HOME:-$HOME/.config}/opencode/opencode.json`; for a
   project-specific configuration, use `opencode.json` in the project root.
   Preserve any existing configuration, including `plugins` and other agents.

```json
{
  "agents": {
    "architect": { "model": "provider/architect-model" },
    "developer": { "model": "provider/developer-model" },
    "reviewer": { "model": "provider/reviewer-model" }
  }
}
```

4. Restart OpenCode after editing the configuration. Check that all three roles
   are available. Independent Review runs in a separate session and may use
   the same provider and model as another role.

The current role registration preserves native model settings. Independent
Review already requires an explicit Reviewer model because the Review adapter
binds the session and transcript to that model. The native `/design` command
also requires the configured Architect model. `/implement` requires the configured Developer model, including its variant.
Manual role selection in the TUI still follows OpenCode's normal model fallback.
An explicit native role model is required even when the TUI already displays a model.

The workflow contract requires a configured model for the role about to be invoked. A missing model must produce a clear, actionable
message naming the role and the `agents.<role>.model` setting, without invoking
a model or advancing workflow state. Do not block task management or environment
inspection merely because another role has no configured model. Kit must not
write model settings to user configuration or choose a provider automatically.

The role registration replaces inherited permissions. Kit also checks tool use
and permission requests against the session and the executing role, including
requests allowed by a broader session rule. Manual selection lets Architect and
Developer inspect safe files and discuss the project. Architect can edit only
the two drafts in an active Design binding. Developer is read-only without a valid `/implement` binding and a successful native load of the original ub-mode skill. All three workflow roles are denied shell access. Commit,
push, publication and deployment are human operations. Reviewer retains its
separate session and dedicated source and submission tools.

### Design Validator model

The hidden `agentic-design-validator` agent runs in a separate root session
with its own checklist and submission-only permissions. Its history starts
with the current draft snapshots and available requirements context. Kit
enforces its system instructions, permissions and structured submission.

By default, Validator inherits the Developer model and variant. For example,
merge this fragment into the configuration above and keep your existing Kit
plugin entry without the `agentic-design-validator` option. Both roles then
use GPT-6.2 Sol with the `low` variant.

```json
{
  "agents": {
    "developer": { "model": "opencode/gpt-6.2-sol#low" }
  }
}
```

Set `agentic-design-validator` in the Kit entry's `plugins[].options` to
select a model that supports the restricted validation session independently
of the model used for development. Replace your existing Kit plugin entry
with the object form below, using the same package or local path and keeping
any other plugin entries and options. The native `provider/model#variant`
syntax keeps the Validator variant independent too.

```json
{
  "agents": {
    "developer": { "model": "opencode/deepseek-v4.1-flash-free" }
  },
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-agentic-kit",
      "options": {
        "agentic-design-validator": "opencode/gpt-6.2-sol#low"
      }
    }
  ]
}
```

Check the model IDs and variants available to your connected providers in
`/models` and restart OpenCode after editing the configuration. The second
example explicitly opts into a paid Validator model. There is no automatic
fallback. A malformed model option or a failure with the selected model is
reported during validation. Reserve the `agents.agentic-design-validator`
entry for Kit's internal registration. OpenCode 2.4.1 applies native agent
overrides after plugin registration, so the model-only plugin option keeps
Validator's instructions, permissions and visibility under Kit's control.

OpenCode Zen has rejected requests using DeepSeek V4.1 Flash Free from
agents with restricted permissions. This has also been reproduced with the
built-in `build` agent under deny-all permissions. If you encounter the issue,
explicitly configure a different Validator model or provider. See the
[upstream report](https://github.com/anomalyco/opencode/issues/59387#issuecomment-7226058156)
and the [related OpenCode issue](https://github.com/anomalyco/opencode/issues/49723).

### Architect draft tools on OpenCode 2.4.1

The selected model determines whether OpenCode offers native `patch` or
`write` and `edit`. Architect can add and update both bound drafts in a single
patch. Use plain local paths with forward slashes. Every hunk must target one of
the two drafts in the current Design binding. Existing drafts must be regular,
single-link files. File deletion, moves, home and machine paths, and targets
outside the two drafts are denied.

OpenCode 2.4.1 reads the update or deletion source to prepare the diff before
it checks `edit` permissions. Kit uses the same native patch parser to check
all targets in `execute.before`. A denied hunk rejects the entire call before
native patch starts. The native `edit` permission check still covers every
target before application. This permission boundary uses filesystem metadata
at check time. As with the other role tools, use OS isolation to protect
against concurrent filesystem changes by hostile processes.

`/approve` and `/approve --replace` are direct human commands. Acceptance and
environment preparation still require separate confirmation. New and revised
Approval Revisions require a current independent PASS for both draft
snapshots. Continue `/design` after a rejection, exception, or stale receipt.
A new user turn may start a validation. The same turn can retry once after
REJECT when a draft has changed. Existing identical Approvals are idempotent.

## File inspection

Architect and Developer can use native `read` on individual regular project
files and native `glob` and `grep` within the worktree. Directory reads are
disabled. On SDK 2.4.1, Kit checks the search scope in `execute.before` and
rebuilds the model-facing result in `execute.after` from structured matches
with verified worktree paths. It discards native rendered text and metadata
and replaces raw search errors with a bounded message. A search can return
fewer hits when the native limit is reached before filtering. Reviewer uses
the same sensitive-name policy for its dedicated source tools.

The policy checks the project boundary and rejects symlinks and hard links.
It protects Git internals, managed state, environment secrets, credential
files, private keys and sensitive certificate containers. A regular
`.env.example` is readable. The bound Architect may also read its two drafts.
Names cannot identify arbitrary secrets embedded in otherwise safe source text.
These checks run in OpenCode and cannot isolate hostile code or other processes.
Use a separate OS account or CI runner when isolation is required.

## Starting design

Use `/design <requirements>` or `/design` to continue the active open task in
its current session. If no open task is active, Kit creates the first unused
`task-N` ID; use `/task new <id>` first to choose an ID yourself. The command
selects Architect and the configured model (including variant). It writes no
approved documents. A missing model is reported before task creation.

The Architect prepares `.agentic/tasks/<id>/drafts/spec.md` and `plan.md`.
Before submitting the drafts, Architect critically reviews them against the
requirements and available clarifications, fixes blocking findings and asks
the user for any decisions needed to finish the design. Architect discloses
remaining advisory findings and material uncertainties. This self-review is
part of the Architect's methodology. The deterministic Design Contract,
independent semantic validation and human approval are still required.
The native prompt applies Contract First and asks the Architect to design
small, verifiable changes using the project's existing practices and
components. The Plan must tell the Developer to load and follow the
original ub-mode skill before implementation. The Architect has no skill
permission.

When the current draft validation succeeds, Kit suggests `/approve` (or
`/approve --replace` for changed drafts of an already approved task) and
shows the Validator summary in the readiness hint. A current PASS also
returns the same summary when the Architect submits again, without a new
Validator request.

## Requirements context and advisory observations

A live `/design` binding keeps the initial command text and the ID Kit assigns
to its starting prompt. At submission, Kit finds that ID in the native
committed user messages and sends subsequent user text in transcript order
alongside the Spec and Plan snapshots. The initial command text is sent
separately. Kit excludes the generated starting prompt, earlier messages,
attachment data, and assistant, tool, system and synthetic messages.

Clarifications are a suffix of whole messages within a combined budget of
8,192 UTF-16 code units. The payload marks omissions caused by the budget.
If the starting message is unavailable, Kit omits the clarifications.
A binding restored with `/task use` can validate the two drafts without any
requirements history. Queued turns become eligible when OpenCode commits them.
The Validator treats the supplied history as potentially incomplete and gives
later explicit clarifications precedence over the initial request.

Potential discrepancies with user requirements are advisory observations in
the summary. A PASS can carry these observations and still allow human
approval. Internal contract failures lead to REJECT with concrete findings.
The human decides whether the documents satisfy the intended requirements.
The two snapshots continue to govern approval and implementation. Advisory
context does not affect PASS reuse or the per-turn attempt limit.

## Deterministic Design contract

Both Markdown drafts must contain exactly one real metadata line
`**Статус:** DRAFT` outside code fences. The Spec must declare at least one
canonical, unique acceptance criterion with a description, for example
`- AC1: Return the expected result.`. The Plan may contain ordinary design
prose and must include exactly one machine-readable block:

```agentic-plan
{
  "version": 1,
  "environment": "inspect",
  "qualityGates": ["FAST", "VERIFY", "FULL"],
  "stages": {
    "red": {"feature": 1, "regression": 1},
    "green": {"feature": 0, "regression": 0},
    "refactor": {"feature": 0, "regression": 0}
  },
  "cycles": [
    {
      "id": "feature",
      "criteria": ["AC1"],
      "feature": ["python", "-m", "pytest", "tests/test_feature.py"],
      "regression": ["python", "-m", "pytest"],
      "expectedRed": {
        "testId": "tests/test_feature.py::test_behavior",
        "reason": "Expected behavior is missing"
      }
    }
  ]
}
```

The `stages` matrix applies to every cycle; the same two argv arrays are
used at each stage. JSON object keys must be unique. Cycle IDs must be unique and follow the existing TDD ID
format. Every Spec AC must be mapped by at least one cycle, and no cycle may
refer to an undeclared AC. A criterion can be covered by multiple cycles.
Use `environment: "inspect"` for an existing environment or `"prepare"`
when human-confirmed environment preparation is required. Neither value
runs a command or prepares the environment during Design.

Commands use portable Python runner names (`python`, `python3`, `pytest`,
`py.test`, or `uv run --locked` with the supported pytest/unittest forms).
The Kit expands portable uv commands with the explicit project path,
`--no-sync`, `--no-python-downloads`, `--no-active` and `--no-env-file`.
Workflow subprocesses receive an explicit project environment rather than
an inherited uv environment override. A prepared project `.venv` is
required; use `/env prepare` to prepare it explicitly.
They are argument arrays, not shell scripts. The RED test ID and reason are
required. The validation checks the structure and supported command shapes;
it does not run tests, prove the intended regression scope, verify the RED
failure, or judge the meaning of requirements. TDD validates structured test evidence against
the approved expectation: reason is a case-sensitive literal assertion-message substring,
and both approved commands must execute the exact test ID. See [the evidence contract](structured-test-evidence.md).
Independent Semantic Design Validation follows the deterministic preflight.

The same validator gates readiness hints and `/approve` (including
`--replace`), and runs again before publication. Errors identify the missing
or invalid contract element. Fenced examples are not interpreted as status
metadata or acceptance criteria. Approval replaces only the actual metadata
line, preserving the remaining document. HTML comments outside fences are not
allowed in drafts because they can conceal contract text. No separate manifest, user command,
or database schema is required.

## Task management and resuming a session

- `/task list` lists open tasks in the current project. `/task list --all` also
  includes completed tasks. The list marks the active task and reports recorded
  approval state and available commands without running gates or a model.
- `/task status` reports persisted task state and recomputes the next Design
  hint from the drafts and Approval. For an approved task it also derives the implementation continuation hint from current TDD, FAST and approved current-check evidence. It does not run checks or a model.
- `/task use <id>` selects a task and restores Design for an open task when the
  Architect model is explicitly configured and any current Approval passes
  its integrity checks. This also works in a new session after a restart.
  It switches the role and model without a model call. A completed task
  can be selected for inspection.

The Design binding is held in memory and scoped to the project, active task,
OpenCode session, Architect role, exact model including variant, and the
applicable Approval revision. Re-selecting an incompatible role or model,
changing tasks or replacing Approval invalidates the binding. To restore it,
use `/task use <id>`. Selection and restoration do not approve documents,
rerun TDD, start implementation, or accept the task. If configuration or state
prevents restoration, the task can still be selected and the command explains
the blocker.

The binding is a role permission check within a single OpenCode process and
does not coordinate independent OpenCode processes.


## Starting and continuing implementation

After human Approval, use `/implement [additional context]`. Kit validates the
active open task, exact Approval Revision and published Spec/Plan integrity,
requires `agents.developer.model`, looks up native skill ID `ub-mode`, inspects
the existing Python environment, and supplies compact verified evidence.
It selects Developer and the configured model/variant, binds that session to
the task and Approval, and starts the model through the native Session SDK.
Additional context is quoted data and cannot change the approved requirements,
permissions or mandatory checks. Missing or corrupt Approval, a completed task,
a missing model/skill, or an environment blocker prevents binding and launch.
No Approval is created automatically.

The original ub-mode must already be installed in a location discovered by
OpenCode, for example `~/.agents/skills/ub-mode/SKILL.md`. Kit neither copies nor
summarizes it and does not install or download skills. The native registry must
expose the original as ID `ub-mode`; the human controls the authenticity of that
local installation. Developer must call native `skill` with `{"id":"ub-mode"}`
before editing source or tests. A textual claim, another skill, and a skill
loaded before the current binding cannot unlock writes.

Kit pairs native `execute.before` and successful `execute.after` by session,
message and tool-call ID and records success only on the exact process-local
implementation binding. The native registry path and content digest must still
match that binding. Failed loading revokes the initiating binding; a late
result cannot grant or revoke a newer binding. Restarting OpenCode or running
`/implement` again requires loading the original skill again. There is no new
SQLite skill ledger.

If the environment inspection reports missing tools, dependencies or the
project `.venv`, use `/env inspect`, then explicitly confirm `/env prepare`.
Preparation may install dependencies and remains a separate human-confirmed
action. Retry `/implement` afterward. Kit does not install silently, select an
arbitrary alternative Python or rewrite environment configuration.

### Developer tools

| Tool | Input | Behavior |
| --- | --- | --- |
| `agentic_implementation_evidence` | `{}` | Current Approval-bound cycles, legal next stage/scope, environment-independent evidence freshness, recent failures and next action. |
| `agentic_tdd` | `cycleId`, `stage`, `scope` | Execute one approved cycle through TDDService. Stages: `red`, `green`, `refactor`; scopes: `feature`, `regression`. Approved argv/framework/test ID/assertion reason are resolved from the Plan; overrides are rejected. |
| `agentic_fast` | `{}` | Run FAST through QualityService and return actual results and current evidence. |
| `agentic_current_checks` | `{}` | Refresh approved commands through CurrentCheckService after historical TDD is complete, preserving every historical stage. |

The tools and human `/tdd` and `/gate fast` use the same service factories,
command profiles, ProcessExecutor and durable repositories. Tool results contain
bounded process excerpts and concrete technical failures, not full logs.
Known inherited credential values, common credential assignments and bearer tokens are redacted; arbitrary secrets
embedded in project output cannot be identified by name alone. Native tool
cancellation, binding revocation and Core operation ownership remain in force.
Interrupted runs never become completed TDD or passing Quality evidence.

Each approved cycle requires all six stage/scope runs. Developer writes the
test before implementation, records both RED scopes for the precise expected
assertion failure, implements minimally, then records both GREEN and both
REFACTOR scopes. Continue an unfinished cycle at a legal missing scope/stage.
A completed cycle does not prove the whole task complete. Replaced Approval
uses only its own revision's evidence.

After completed TDD or Review REJECT, preserve historical runs and make the
required fixes without manufacturing RED. Refresh approved current checks and
FAST. `/review` and `/finalize` still refresh missing mandatory current checks
automatically. The readiness hint suggests `/review` only when historical TDD,
applicable FAST and approved current checks are verified current. An assistant
completion message alone never completes implementation or accepts a task.
Use `/implement` to resume an approved task after restart. `/task status` and
`/task list` do not start a model.

### Implementation permissions and guarantees

Immediately before protected operations Kit revalidates project, active open
task, exact Approval Revision and published document hashes, session, Developer
role, configured and selected model/variant, and original-skill binding.
Changing the task, Approval, role, model or session location invalidates an
incompatible binding. Re-selecting the old role/model does not restore it.

A valid grant allows native `write`, `edit` and `patch` for ordinary project
files. Every patch source and destination is checked before native patch can
read a source to prepare its later edit permission request. The entire call is
denied when any target is unsafe. Approved Spec/Plan for all tasks, drafts and
other Kit artifacts, external state, Git internals, sensitive files, symlinks,
hardlinks, traversal, evidence/receipts and configuration controlling gates or
the workflow remain protected. Manifest/environment and ignore configuration
changes require human action; a denied edit is a blocker, not permission to
use another tool. Arbitrary shell, SQLite writes, network writes and tools of
other workflow roles remain denied.

Core deterministically validates revision binding, approved commands, stage
ordering, all six required operations, structured exact-test assertion evidence,
current checks, fingerprints and Quality receipts. It rejects discovery, import,
fixture, setup and runner failures as RED. It does not prove that the Developer
actually wrote the test before implementation or that the test expresses the
intended requirement. Those remain Developer obligations under original
ub-mode, reviewed independently by a human and Reviewer.

Permissions check filesystem metadata at operation boundaries. They do not
isolate concurrent processes of the same OS user or code executed by project
tests. Use a separate OS account or CI runner for hostile code. Existing
fingerprint/input limitations, including AUD-04B, remain unchanged.
