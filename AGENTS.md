# Agentic Engineering project rules

- Approved specifications in `specs/` and plans in `plans/` are immutable until
  renewed human approval.
- Developer loads the original `ub-mode` skill and uses Red → Green → Refactor.
- Never weaken tests, quality rules or acceptance criteria to get green.
- Run deterministic checks automatically and report actual results and limits.
- No automatic git push, remote writes or deployment.
- Never expose API keys, `.env`, SSH materials or secrets.
- Architect only writes DRAFT documents for the active task under
  `.agentic/tasks/<id>/drafts/`.
- Reviewer is read-only and must see current VERIFY evidence.
- Use a separate Linux user or CI runner for hostile code. Workflow permissions
  do not provide OS sandbox isolation.

## Native OpenCode 2.4.2

- Register roles with `ctx.agent.transform(editor => editor.update(id, fn))`.
  The native AgentEditor update is an upsert. See [development](docs/development.md).
- Require explicit native `agents.<role>.model` before launching a workflow
  role. Missing configuration must produce an actionable hint without a model
  fallback or workflow state advance. Keep unrelated task/environment commands
  available. Do not write user configuration. See [native roles](docs/native-roles.md).
- Workflow hints reflect the current task and valid user actions.

## Project checks

- Use `npm run gate:fast` after a coherent change, `npm run gate:verify` before
  independent review, and `npm run gate:full` for release/finalization. See
  [TypeScript quality gates](docs/typescript-quality.md).
- Run Node tests with `npm test`, native OpenCode integrations with
  `npm run test:integration`, and the Kit gate tests with
  `node --test quality/tests/*.test.mjs`. Use Node 24 and a prepared Python
  test environment. Set `OPENCODE_BIN` to the absolute 2.4.2 executable if needed.
- Run `npm run typecheck`, `npm run lint` and `git diff --check`. Report
  unavailable tools as NOT RUN. Gate execution must not install dependencies.
- Run distribution tests with isolated temporary HOME and XDG directories.
  Keep package validation independent of the public release tag.
