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
   are available. The same model may be assigned to several roles; independent
   Review requires a separate session, not a different provider or model.

The current role registration preserves native model settings. Independent
Review already requires an explicit Reviewer model because the Review adapter
binds the session and transcript to that model. The native `/design` command
also requires the configured Architect model.
Manual role selection in the TUI still follows OpenCode's normal model fallback.
The same explicit model requirement will apply to `/implement`.

The workflow contract requires a configured model for the role about to be invoked. A missing model must produce a clear, actionable
message naming the role and the `agents.<role>.model` setting, without invoking
a model or advancing workflow state. Do not block task management or environment
inspection merely because another role has no configured model. Kit must not
write model settings to user configuration or choose a provider automatically.

The role registration replaces inherited permissions. Kit also checks tool use
and permission requests against the session and the executing role, including
requests allowed by a broader session rule. Manual selection lets Architect and
Developer inspect safe files and discuss the project. Architect can edit only
the two drafts in an active Design binding. Developer is read-only until
`/implement` exists. All three workflow roles are denied shell access. Commit,
push, publication and deployment are human operations. Reviewer retains its
separate session and dedicated source and submission tools.

`/approve` and `/approve --replace` are direct human commands. Acceptance and
environment preparation still require separate confirmation.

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
When the current draft validation succeeds, Kit suggests `/approve` (or
`/approve --replace` for changed drafts of an already approved task).
## Task management and resuming a session

- `/task list` lists open tasks in the current project. `/task list --all` also
  includes completed tasks. The list marks the active task and reports recorded
  approval state and available commands without running gates or a model.
- `/task status` reports persisted task state and recomputes the next Design
  hint from the drafts and Approval. Evidence freshness is checked by the
  existing `/ready` and Review commands.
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

The `/implement` command and Developer's native TDD and Quality tools remain
separate increments. The binding is a role permission check within a single
OpenCode process and does not coordinate independent OpenCode processes.
