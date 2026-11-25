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
binds the session and transcript to that model. Until `/design` and `/implement`
are implemented, Architect and Developer can still be selected manually with
OpenCode's normal model fallback.

The workflow contract for the upcoming commands requires a configured model for
the role about to be invoked. A missing model must produce a clear, actionable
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
not receive those tools. Human approval and acceptance still require separate
confirmation.

These restrictions are not OS-level sandbox isolation. A user-approved shell
command may run arbitrary project code, and filesystem checks cannot prevent
races against external processes. The role registration alone is not the
`/design` or `/implement` workflow: those commands and Developer's native TDD
and Quality tools are separate increments.
