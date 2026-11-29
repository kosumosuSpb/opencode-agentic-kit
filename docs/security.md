# Workflow permissions

Kit relies on the OpenCode permission and tool lifecycle. Use a separate OS
account or CI runner for untrusted worktrees and dependencies.

## Role boundaries

- Architect inspects allowed project files and edits only the active task's
  draft Spec and Plan while a valid Design binding exists.
- Developer needs the exact active Approval binding and a successful native
  load of the original `ub-mode` skill before ordinary project file edits.
  Approved documents, workflow state and evidence, tool configuration,
  sensitive files and unsafe filesystem targets remain protected.
- Reviewer runs read-only in a separate session with dedicated inspection and
  submission tools. Design Validator has its own isolated session and can only
  submit its result through its restricted workflow tool.

All three workflow roles are denied arbitrary shell access. Native TDD and
Quality tools execute bounded, supported argv through Kit. Subprocess output
shown as evidence is bounded and redacts known inherited credential values
and recognized credential assignments. [Native role permissions](native-roles.md)

## Human operations

Run Approval, Approval replacement, environment setup and Acceptance with
native permission prompts enabled. Kit binds each confirmation to its prepared
action. OpenCode clients with permission reply access and TUI autoaccept can
answer those prompts. Human control depends on the host configuration and
client access. [Confirmation contract](workflow.md#confirmation)

The environment preparation command can resolve and install project dependencies
after confirmation. Git commits, remote writes, releases and deployment belong
to the human operator. [Environment setup and limits](environment.md)
