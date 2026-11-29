# Developing Agentic Kit

Use the repository root, Node.js 24.11+ in the Node 24 line, OpenCode 2.4.2,
Git, and Python 3. Run the pinned setup from the repository root.

```sh
npm ci --ignore-scripts
npm --prefix quality/depcruise ci --ignore-scripts
npm run setup:test
npm run test:prerequisites
```

## Development test prerequisites

`npm run setup:test` explicitly creates the gitignored `.venv-dev` and installs
the pinned pytest, pytest-cov and Coverage versions in `requirements-dev-test.txt`.
Set `AGENTIC_EVIDENCE_PYTHON` to an absolute, prepared interpreter to use a
separate environment. Tests and gates validate these prerequisites without
installing anything. Set `OPENCODE_BIN` to the absolute 2.4.2 executable path
for the isolated integration harnesses if OpenCode is unavailable on PATH.

```sh
npm test
npm run test:integration
node --test quality/tests/*.test.mjs
npm run typecheck
npm run lint
git diff --check
```

The Python integration suite runs real OpenCode with temporary HOME and XDG
directories, synthetic or local model fixtures, and no production credentials.
Native test fixtures under `tests/fixtures` support the TypeScript and Python
harnesses. The structured adapter is shipped as a runtime resource and exercised
through the production executor by both suites.

Use [Kit Quality Gates](typescript-quality.md) for the complete check profiles.
FAST is the development gate, VERIFY is required before independent review,
and FULL is reserved for release/finalization. Record failures and missing
checks. Keep the package smoke separate from a clean release installation.

## Native OpenCode agent registration

`ctx.agent.transform(editor => editor.update(id, callback))` creates a missing
agent or updates an existing one. The native `agent.list` exposes the registered
IDs. User model configuration applies through the native agent settings.
Role registration supplies the permissions and prompts in code, and preserves
configured models. [OpenCode 2.4.2 AgentEditor source](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/core/src/agent.ts)

See the [distribution contract](distribution.md) for testing the packaged
plugin in a clean OpenCode environment.
