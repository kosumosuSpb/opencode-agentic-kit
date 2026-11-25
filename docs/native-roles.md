# Native roles (v0.9)

Agentic Kit registers `architect`, `developer` and `reviewer` as primary agents
through the OpenCode 2.4.1 agent editor. No installer or copied agent Markdown
files are needed. The native agent configuration remains the source of model
selection; Kit does not hardcode a provider or model.

Example fragment of the user's `opencode.json` (replace each placeholder with
an available `provider/model`):

```json
{
  "agents": {
    "architect": { "model": "provider/architect-model" },
    "developer": { "model": "provider/developer-model" },
    "reviewer": { "model": "provider/reviewer-model" }
  }
}
```

Architect and Developer may use OpenCode's normal model selection when no role
model is configured. Independent Review requires an explicit Reviewer model,
as the Review adapter binds the session and transcript to that model.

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
