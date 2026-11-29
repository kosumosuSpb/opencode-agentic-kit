# Native Environment Setup (v0.9)

Run from an OpenCode session inside a Git worktree. No task or approval is
required for environment setup.

```text
/env inspect
/env prepare
```

`/env` without arguments defaults to `/env inspect`. The report includes
`ENVIRONMENT: OK` when no missing prerequisites are detected, or
`ENVIRONMENT: NOT OK` otherwise. This status is limited to the inspection checks.

`inspect` reports the selected Python backend, interpreter and version, project
virtual environment, recognized dependency manifests, installed quality-tool
versions, static dependency checks, and paths of trusted Crapper, Dryer and
Mutator executables. It does not install, create a virtual environment, run uv
sync, execute a Quality Gate, or open the workflow database. A successful
inspection is not a Quality receipt. Python 3.11+ is required for inspecting
TOML metadata (the existing wheel profile also uses `tomllib`).

`prepare` presents the exact proposed argv and asks for human permission even
when a session has a saved allow rule. After permission the plan, worktree and
recognized manifest hashes are checked again. No shell interpretation is used.

- With a regular root `uv.lock`: use the configured trusted uv to run
  `uv sync --project <root> --locked --no-python-downloads`, targeting `.venv`.
  The lock is not updated. Missing quality dependencies must be added to the
  project's dependency configuration and lock explicitly; prepare does not
  silently add them or install untracked packages into a locked environment.
- Without `uv.lock`: create `.venv` with the trusted system Python if needed.
  Install Ruff, Mypy, Pytest, pytest-cov, Coverage, packaging, declared build
  requirements, recognized `requirements.txt` / `requirements-dev.txt`, and
  the project itself when packaging metadata applies, using only project pip.
  There is no system pip fallback. Existing pip user configuration is not used
  by this command; set the required index via the usual environment variables.
  The dependency solver may access the network. Arbitrary requirement-file
  formats, optional groups/extras and external build dependencies require
  explicit project configuration.

Trusted executable lookup is shared with `PythonQualityProfile`. The existing
`AGENTIC_*_EXECUTABLE` overrides are supported. Crapper, Dryer and Mutator are installed by confirmed `prepare` into a separate
project-local `.agentic/tools/.venv`. They do not enter the project's dependency
solver or uv lock. The temporary v0.9 source is pip VCS requirements pinned to
verified upstream commits, with pinned Tree-sitter dependencies. Git and access
to GitHub/PyPI are required for the first installation. The Python grammar is
preloaded in the Tree-sitter user cache during preparation. Inspection checks
managed package provenance, pinned dependency versions, cached grammar and CLI
paths. Existing complete managed installations are reused. Explicit executable
overrides remain supported; if all three are set, managed installation is skipped.
The old v0.8 global tool installation is not used implicitly. Add
`.agentic/tools/` to the project's `.gitignore`; never commit virtual environments.
If the managed environment is structurally damaged, remove its `.venv` after
checking no workflow operations are running, then repeat confirmed preparation.
Upstream tools can still download a grammar if their cache is removed externally.
Re-run inspection and preparation before gates in that case. A supported upstream
package source is a post-release follow-up.

During confirmed preparation, the session receives a numbered progress message
before each command and a verification message before the final inspection.
Failed subprocesses report the step, termination/exit code and a bounded output
excerpt. Missing or rejected companion executables include the lookup reason.
Managed pip installs run with a subprocess-local umask that prevents group/world
writable CLI files; an existing rejected installation can be repaired by prepare.

A second inspection reports remaining missing tools/dependencies after the
commands. `INCOMPLETE` is not success readiness; run Quality Gates independently.
The checks cover distribution metadata and static declared dependencies where
possible; a requirements file or dynamic metadata is not a proof of resolution.
Companion behavior is established by the Quality Gates, not mere path presence.

An environment revision changes **before** the first mutating command, so old
Quality and Review receipts cannot become current after preparation, even if it
fails and the tracked source fingerprint is unchanged. Historical records are
preserved. A durable per-project reservation prevents another native prepare or
new TDD, Quality and Review reservations from running concurrently. A pending
workflow operation blocks preparation. No database transaction is held during
installation.

Installation is not transactional: a failed or cancelled install can leave a
partially prepared environment. Fix it and repeat preparation. If the OpenCode
process died while preparing, verify that its installer subprocesses have
stopped and restart OpenCode if necessary, then explicitly confirm:

```text
/env prepare --recover
```

Recovery refuses a still-live owner. It creates a new environment revision.
The reservation is retained when termination cannot be proved. Do not edit the
SQLite metadata manually.

These are trusted-project operations, not an OS sandbox. Python startup hooks,
build backends and package installers can execute project/dependency code; do
not prepare an untrusted checkout. The plan binds the worktree and recognized
root manifests, not external or ignored transitive requirement files, mutable
remote indexes, or changes to the environment made outside Kit. External manual
environment modifications still require fresh gates and review.
