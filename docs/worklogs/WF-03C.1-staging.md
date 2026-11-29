# AUD-04B staged execution experiment

> Historical record: the former WF-03C.2 recommendation is superseded. [AUD-04B is deferred](../technical-debt.md#aud-04b--ignored-imports-outside-the-fingerprint) and does not block v0.9.0. Experimental results below are retained unchanged.

Run `AGENTIC_EVIDENCE_PYTHON=<prepared Python with pytest/pytest-cov/coverage/mypy> node experiments/wf-03c/staged-execution.mjs`.
The script creates temporary Git projects and calls the production `copyProjectFiles()`.
It changes only temporary projects/environments; the prepared interpreter and installed
companion environments are reused without synchronization or dependency installation.
Temporary editable installs use the already available system setuptools backend.

Observed toolchain: CPython 3.13.5, pytest 9.2.0, pytest-cov 7.1.0,
Coverage 7.17.3, Mypy 2.4.1, Ruff 0.17.6; existing Crapper, Dryer and Mutator launchers.

| Experiment (both flat and src) | Observed result |
| --- | --- |
| Original checkout, pytest/unittest | Passes, importing an ignored transitive dependency |
| Git-inventory copy, clean paths | Pytest exits 2 (collection import error); unittest exits 1 (discovery/import error) |
| Staged copy with original checkout in PYTHONPATH | Passes again: copying alone does not close AUD-04B |
| Fixed sample, pytest-cov with subprocess patch | Two tests pass, including a Python child process |
| LCOV | Relative `SF:sample/__init__.py` (flat), `SF:src/sample/__init__.py` (src), plus test source |
| Mypy in staged copy | Rejects the missing ignored dependency (exit 1) |
| Mypy with original checkout in MYPYPATH | Passes (exit 0): implicit imports remain relevant |
| Crapper and Dryer | Exit 0; Dryer finds no duplicates; Crapper reports coverage 0% and CRAP 2 for the simple function |
| Mutator using staged LCOV | Exit 0, two uncovered sites, zero executed mutations; this does **not** satisfy native FULL |
| Actual editable install in a temporary venv | Succeeds without downloads; src import resolves to original checkout; flat import initially favors staged cwd |
| Explicit checkout .pth, staged source removed | Both layouts import original checkout |
| uv run --locked --no-sync with prepared temporary environment | Resolves Python successfully and still imports original checkout through .pth |
| Cleanup | All experiment workspaces/environments removed in finally |

The initial editable-install attempt could not import setuptools from the prepared
application environment. Repeating with the already installed system backend exposed
through the temporary environment succeeded; no dependency was installed into the
prepared environment. The first tiny mutation sample had no sites; adding arithmetic
produced two sites, both reported uncovered. This is a compatibility limitation to
resolve, not a successful mutation verification.

## Recommended minimum for WF-03C.2

1. Stage TDD and Quality test/coverage execution with the existing inventory copier,
   shared report adapter, `testInventory` root mapping and per-run cleanup. Reuse the
   wheel bootstrap's isolated-import approach. Keep current receipt and LCOV bindings.
2. Start a controlled Python bootstrap without evaluating project/user site startup
   files, .pth or editable finders; construct explicit staged flat/src and prepared
   dependency paths. Clear PYTHONPATH/MYPYPATH and validate module origins. A project
   editable mapping must resolve to staged sources or fail with an actionable hint.
3. Keep uv pinned to the prepared environment with the existing no-sync/no-download
   flags. The experiment proves these flags alone do not constrain imports.
4. Make Coverage subprocess startup explicit in that bootstrap. The experiment proves
   ordinary subprocess coverage works; it does not yet prove an isolated `-I -S`
   bootstrap works. Normalize staged LCOV paths to inventory-relative paths and reject
   foreign/ambiguous records. Resolve the observed companion coverage mismatch before
   claiming staged FULL support.
5. Treat Mypy implicit imports and companion execution as separate compatibility
   checks. Retain the existing private mutation workspace; do not broaden this change
   into isolation of every Quality tool.

A staged workspace reduces accidental checkout inputs. It is not an OS sandbox and
cannot protect against arbitrary hostile Python code with the same user privileges.
AUD-04B is reproduced and remains open for implementation in WF-03C.2.
