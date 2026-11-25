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

The role registration replaces inherited permission rules with explicit rules.
OpenCode may append rules from later transforms, including native agent
configuration and browser restrictions. The agent list is therefore not an
exclusive representation of Kit policy. The permission hook also rejects
prohibited requests when more permissive agent or session rules would otherwise
allow them. Architect can directly edit only
Spec/Plan drafts of the current open task; Developer cannot directly edit
managed state, Git internals or approved documents. Architect has no shell
access; Developer's shell requires human confirmation and explicitly denies
common commit/push/publish commands. Reviewer keeps the existing independent
session and dedicated source/submission tools. Unassigned Review sessions do
not receive those tools. The native `/approve` or `/approve --replace` command
is itself the human approval; it does not prompt again and is not an agent tool.
The former `agentic.approve` permission is no longer consulted by that command.
Acceptance and environment preparation still require separate confirmation.

These restrictions are not OS-level sandbox isolation. A user-approved shell
command may run arbitrary project code, and filesystem checks cannot prevent
races against external processes.

## Starting design

Use `/design <requirements>` or `/design` to continue the active open task in
its current session. If no open task is active, Kit creates the first unused
`task-N` ID; use `/task new <id>` first to choose an ID yourself. The command
selects Architect and the configured model (including variant). It writes no
approved documents. A missing model is reported before task creation.

The Architect prepares `.agentic/tasks/<id>/drafts/spec.md` and `plan.md`.
When the current draft validation succeeds, Kit suggests `/approve` (or
`/approve --replace` for changed drafts of an already approved task).
`/task status` recomputes design hints from persisted task state and the files,
including after a restart. A hint is not approval or proof of full AC coverage.
If the task changes while an Architect session is bound to another task, run
`/design` again to bind that session to the new task. Do not run overlapping
workflow turns across sessions; this is not a cross-process execution lock.
The `/implement` command and Developer's native TDD and Quality tools remain
separate increments.
