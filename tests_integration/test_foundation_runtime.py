from __future__ import annotations

import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import sqlite3
import socket
import subprocess
import sys
import tempfile
import time
import unittest


ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "tests" / "fixtures" / "foundation-runtime"


def resolve_opencode_bin() -> Path:
    configured = os.environ.get("OPENCODE_BIN")
    candidates = [
        Path(configured).expanduser() if configured else None,
        Path(detected) if (detected := shutil.which("opencode")) else None,
        Path.home() / ".opencode" / "bin" / "opencode",
    ]
    for candidate in candidates:
        if candidate is not None and candidate.is_file() and os.access(candidate, os.X_OK):
            return candidate.resolve()
    raise RuntimeError("OpenCode executable not found; set OPENCODE_BIN or add opencode to PATH")


OPENCODE = resolve_opencode_bin()


def unused_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def project_id(root: Path) -> str:
    return hashlib.sha256(str(root.resolve()).encode()).hexdigest()[:20]


def database_path(state_root: Path, project: Path) -> Path:
    return state_root / "projects" / project_id(project) / "workflow.sqlite3"


class OpenCodeServer:
    def __init__(
        self,
        project: Path,
        plugins: list[Path] | None = None,
        expected_plugin: str = "agentic-kit-foundation-test-wrapper",
    ):
        self._temporary = tempfile.TemporaryDirectory(prefix="ak-foundation-opencode-")
        base = Path(self._temporary.name)
        self._stdout_path = base / "server.stdout.log"
        self._stderr_path = base / "server.stderr.log"
        self._stdout = self._stdout_path.open("w", encoding="utf-8")
        self._stderr = self._stderr_path.open("w", encoding="utf-8")
        self.port = unused_port()
        self.environment = {
            **os.environ,
            "HOME": str(base / "home"),
            "XDG_CONFIG_HOME": str(base / "config"),
            "XDG_DATA_HOME": str(base / "data"),
            "XDG_CACHE_HOME": str(base / "cache"),
            "XDG_STATE_HOME": str(base / "state"),
            "PATH": str(base / "bin"),
        }
        self.state_home = base / "state"
        for name in ("home", "data", "cache", "state", "bin"):
            (base / name).mkdir()
        (base / "bin" / "git").symlink_to(shutil.which("git") or "/usr/bin/git")
        config = base / "config" / "opencode"
        config.mkdir(parents=True)
        (config / "opencode.json").write_text(
            json.dumps({"plugins": [str(path) for path in (plugins or [PLUGIN])]}),
            encoding="utf-8",
        )
        self.process = subprocess.Popen(
            [
                str(OPENCODE), "serve", "--service", "--hostname", "127.0.0.1",
                "--port", str(self.port), "--log-level", "debug", "--print-logs",
            ],
            cwd=project,
            env=self.environment,
            stdout=self._stdout,
            stderr=self._stderr,
            text=True,
        )
        registration = base / "state" / "opencode" / "service.json"
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                output = self._server_output()
                self._close_logs()
                self._temporary.cleanup()
                raise AssertionError(f"OpenCode service failed\n{output}")
            try:
                if not registration.exists():
                    time.sleep(0.05)
                    continue
                self.request("server.info")
                plugins = self.request("plugin.list")
                if any(item.get("id") == expected_plugin
                       for item in plugins.get("data", [])):
                    return
            except subprocess.CalledProcessError:
                time.sleep(0.05)
            else:
                time.sleep(0.05)
        self.process.terminate()
        self.process.wait(timeout=5)
        output = self._server_output()
        self._close_logs()
        self._temporary.cleanup()
        raise AssertionError(f"OpenCode service was not ready\n{output}")

    def _server_output(self) -> str:
        self._stdout.flush()
        self._stderr.flush()
        stdout = self._stdout_path.read_text(encoding="utf-8", errors="replace")
        stderr = self._stderr_path.read_text(encoding="utf-8", errors="replace")
        return f"STDOUT:\n{stdout}\nSTDERR:\n{stderr}"

    def _close_logs(self) -> None:
        self._stdout.close()
        self._stderr.close()

    def request(self, *arguments: str, timeout: float = 10) -> object:
        result = subprocess.run(
            [str(OPENCODE), "api", *arguments],
            cwd=ROOT,
            env=self.environment,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        if result.returncode != 0:
            raise subprocess.CalledProcessError(
                result.returncode,
                result.args,
                result.stdout,
                f"{result.stderr}\nSERVER LOGS:\n{self._server_output()}",
            )
        return json.loads(result.stdout) if result.stdout else None

    def rpc(self, method: str, data: dict[str, object]) -> object:
        result = self.request(
            "POST", f"/api/rpc/agentic-kit-foundation-test/{method}",
            "--data", json.dumps({"input": data}),
        )
        return result["output"]

    def close(self) -> None:
        subprocess.run(
            [str(OPENCODE), "service", "stop"],
            cwd=ROOT,
            env=self.environment,
            capture_output=True,
            text=True,
            timeout=20,
        )
        if self.process.poll() is None:
            self.process.terminate()
            self.process.wait(timeout=5)
        self._close_logs()
        self._temporary.cleanup()


class FoundationRuntimeTests(unittest.TestCase):
    def setUp(self) -> None:
        self._temporary = tempfile.TemporaryDirectory(prefix="ak-foundation-test-")
        self.base = Path(self._temporary.name)
        self.project = self.base / "project"
        self.project.mkdir()
        subprocess.run(["git", "init", "-q", self.project], check=True)
        self.state = self.base / "state-v0.9"
        self.server = OpenCodeServer(self.project)

    def tearDown(self) -> None:
        self.server.close()
        self._temporary.cleanup()

    def request(self, **values: object) -> dict[str, object]:
        return {
            "projectRoot": str(self.project),
            "stateRoot": str(self.state),
            **values,
        }

    def write_drafts(self, task_id: str, spec: str, plan: str) -> None:
        drafts = self.project / ".agentic" / "tasks" / task_id / "drafts"
        drafts.mkdir(parents=True, exist_ok=True)
        (drafts / "spec.md").write_text(spec, encoding="utf-8")
        (drafts / "plan.md").write_text(plan, encoding="utf-8")

    def test_storage_pragmas_persistence_atomicity_and_async_rejection(self) -> None:
        info = self.server.rpc("storageInfo", self.request())
        self.assertEqual(info["pragmas"], {
            "journalMode": "wal", "synchronous": 2, "foreignKeys": 1,
            "busyTimeout": 5000,
        })
        self.server.rpc("transaction", self.request(action="commit", taskId="committed"))
        self.server.rpc("transaction", self.request(action="rollback", taskId="rolled-back"))
        reopened = self.server.rpc("storageInfo", self.request())
        self.assertEqual([task["id"] for task in reopened["status"]["tasks"]], ["committed"])
        rejected = self.server.rpc(
            "transaction", self.request(action="async", taskId="async", captureErrors=True)
        )
        self.assertEqual(rejected["error"]["code"], "ASYNC_TRANSACTION_UNSUPPORTED")
        with sqlite3.connect(database_path(self.state, self.project)) as database:
            self.assertEqual(database.execute("PRAGMA user_version").fetchone(), (4,))

    def test_two_processes_can_initialize_the_same_new_database(self) -> None:
        second = OpenCodeServer(self.project)
        try:
            for index in range(12):
                state = self.base / f"concurrent-init-{index}"
                request = self.request(stateRoot=str(state), captureErrors=True)
                with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                    results = list(pool.map(
                        lambda server: server.rpc("storageInfo", request),
                        (self.server, second),
                    ))
                self.assertTrue(all("error" not in result for result in results), results)
                self.assertTrue(all(result["status"] == {
                    "activeTask": None, "tasks": [],
                } for result in results))
                self.assertTrue(database_path(state, self.project).is_file())
        finally:
            second.close()

    def test_two_processes_preserve_concurrent_updates_and_reject_duplicate(self) -> None:
        second = OpenCodeServer(self.project)
        try:
            calls = [(self.server if index % 2 else second, f"task-{index}") for index in range(20)]
            with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
                list(pool.map(lambda pair: pair[0].rpc(
                    "createTask", self.request(taskId=pair[1])
                ), calls))
            info = self.server.rpc("storageInfo", self.request())
            self.assertEqual(len(info["status"]["tasks"]), 20)

            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                futures = [pool.submit(
                    server.rpc, "createTask",
                    self.request(taskId="same", captureErrors=True),
                )
                           for server in (self.server, second)]
            outcomes = [future.result() for future in futures]
            self.assertEqual(sum(isinstance(value, dict)
                                 and value.get("error", {}).get("code") == "TASK_EXISTS"
                                 for value in outcomes), 1)
        finally:
            second.close()

    def test_crash_rolls_back_uncommitted_and_preserves_committed_transaction(self) -> None:
        for mode, expected in (("uncommitted", False), ("committed", True)):
            crashing = OpenCodeServer(self.project)
            task_id = f"crash-{mode}"
            try:
                with self.assertRaises((subprocess.CalledProcessError, subprocess.TimeoutExpired)):
                    crashing.rpc("crash", self.request(mode=mode, taskId=task_id))
            finally:
                crashing.close()
            restarted = OpenCodeServer(self.project)
            try:
                tasks = restarted.rpc("storageInfo", self.request())["status"]["tasks"]
                self.assertEqual(any(task["id"] == task_id for task in tasks), expected)
            finally:
                restarted.close()

    def test_approval_revisions_integrity_replacement_and_task_isolation(self) -> None:
        self.server.rpc("createTask", self.request(taskId="approval-a"))
        self.write_drafts("approval-a", "# Spec A\n\n- AC1: works\n", "# Plan A\n")
        first = self.server.rpc("approve", self.request())
        same = self.server.rpc("approve", self.request())
        self.assertEqual(first["kind"], "created")
        self.assertEqual(same, {**first, "kind": "existing"})

        self.write_drafts("approval-a", "# Spec B\n", "# Plan B\n")
        required = self.server.rpc("approve", self.request(captureErrors=True))
        self.assertEqual(required["error"]["code"], "APPROVAL_REPLACE_REQUIRED")
        replaced = self.server.rpc("approve", self.request(replace=True))
        self.assertEqual(replaced["kind"], "replaced")
        status = self.server.rpc("approvalStatus", self.request())
        self.assertEqual(status["baseline"]["revisionId"], replaced["revisionId"])
        self.assertEqual(
            [entry["status"] for entry in status["history"]],
            ["superseded", "current"],
        )

        approved_spec = self.project / "specs" / "tasks" / "approval-a" / "approved.md"
        approved_spec.write_text("external edit", encoding="utf-8")
        changed = self.server.rpc("approvalStatus", self.request(captureErrors=True))
        self.assertEqual(changed["error"]["code"], "APPROVAL_BASELINE_CHANGED")
        approved_spec.write_text(
            "# Spec B\n\n**Статус:** APPROVED — утверждено человеком\n",
            encoding="utf-8",
        )

        self.server.rpc("createTask", self.request(taskId="approval-b"))
        self.write_drafts("approval-b", "# Spec task B\n", "# Plan task B\n")
        task_b = self.server.rpc("approve", self.request())
        self.assertEqual(task_b["kind"], "created")
        self.server.rpc("useTask", self.request(taskId="approval-a"))
        self.assertEqual(
            self.server.rpc("approvalStatus", self.request())["baseline"]["revisionId"],
            replaced["revisionId"],
        )

        other = self.base / "approval-other-project"
        other.mkdir()
        subprocess.run(["git", "init", "-q", other], check=True)
        other_request = {"projectRoot": str(other), "stateRoot": str(self.state)}
        self.server.rpc("createTask", {**other_request, "taskId": "approval-a"})
        other_drafts = other / ".agentic/tasks/approval-a/drafts"
        other_drafts.mkdir(parents=True)
        (other_drafts / "spec.md").write_text("# Other project spec\n", encoding="utf-8")
        (other_drafts / "plan.md").write_text("# Other project plan\n", encoding="utf-8")
        other_approval = self.server.rpc("approve", other_request)
        self.assertEqual(other_approval["kind"], "created")
        self.assertNotEqual(other_approval["revisionId"], replaced["revisionId"])
        self.assertEqual(
            self.server.rpc("approvalStatus", self.request())["baseline"]["revisionId"],
            replaced["revisionId"],
        )
        self.server.rpc("corruptApprovalHash", self.request())
        corrupted = self.server.rpc("approvalStatus", self.request(captureErrors=True))
        self.assertEqual(corrupted["error"]["code"], "APPROVAL_REVISION_CORRUPT")

    def test_concurrent_approval_has_one_writer_and_one_revision(self) -> None:
        self.server.rpc("createTask", self.request(taskId="concurrent-approval"))
        self.write_drafts("concurrent-approval", "# Concurrent spec\n", "# Concurrent plan\n")
        second = OpenCodeServer(self.project)
        try:
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                first = pool.submit(
                    self.server.rpc,
                    "approve",
                    self.request(delayMs=800),
                )
                deadline = time.monotonic() + 5
                database = database_path(self.state, self.project)
                while time.monotonic() < deadline:
                    try:
                        with sqlite3.connect(database) as connection:
                            pending = connection.execute(
                                "SELECT COUNT(*) FROM approval_revisions WHERE status = 'pending'"
                            ).fetchone()[0]
                        if pending:
                            break
                    except sqlite3.OperationalError:
                        pass
                    time.sleep(0.02)
                else:
                    self.fail("pending approval was not observed")
                competing = pool.submit(
                    second.rpc,
                    "approve",
                    self.request(captureErrors=True),
                )
                self.assertEqual(first.result()["kind"], "created")
                self.assertEqual(competing.result()["error"]["code"], "APPROVAL_IN_PROGRESS")
            self.assertEqual(len(self.server.rpc("approvalStatus", self.request())["history"]), 1)
        finally:
            second.close()

    def test_crashed_publication_is_detected_and_recovered_for_create_and_replace(self) -> None:
        self.server.rpc("createTask", self.request(taskId="crash-approval"))
        self.write_drafts("crash-approval", "# Spec A\n", "# Plan A\n")
        crashing = OpenCodeServer(self.project)
        try:
            with self.assertRaises((subprocess.CalledProcessError, subprocess.TimeoutExpired)):
                crashing.rpc("crashApproval", self.request())
        finally:
            crashing.close()
        second = OpenCodeServer(self.project)
        try:
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                recoveries = [
                    pool.submit(server.rpc, "approve", self.request(captureErrors=True))
                    for server in (self.server, second)
                ]
            outcomes = [future.result() for future in recoveries]
            self.assertEqual(sum(result.get("kind") == "created" for result in outcomes), 1)
            self.assertTrue(all(
                result.get("kind") in {"created", "existing"}
                or result.get("error", {}).get("code") == "APPROVAL_IN_PROGRESS"
                for result in outcomes
            ), outcomes)
        finally:
            second.close()
        status = self.server.rpc("approvalStatus", self.request())
        self.assertEqual(len(status["history"]), 1)
        with sqlite3.connect(database_path(self.state, self.project)) as database:
            self.assertEqual(
                database.execute(
                    "SELECT COUNT(*) FROM approval_revisions WHERE status = 'pending'"
                ).fetchone(),
                (0,),
            )

        self.write_drafts("crash-approval", "# Spec B\n", "# Plan B\n")
        crashing = OpenCodeServer(self.project)
        try:
            with self.assertRaises((subprocess.CalledProcessError, subprocess.TimeoutExpired)):
                crashing.rpc("crashApproval", self.request(replace=True))
        finally:
            crashing.close()
        replaced = self.server.rpc("approve", self.request(replace=True))
        self.assertEqual(replaced["kind"], "replaced")
        status = self.server.rpc("approvalStatus", self.request())
        self.assertEqual(len(status["history"]), 2)
        self.assertEqual(status["baseline"]["revisionId"], replaced["revisionId"])

    def test_crashed_quality_owner_is_recovered_before_retry(self) -> None:
        self.server.rpc("createTask", self.request(taskId="crash-quality"))
        self.write_drafts("crash-quality", "# Quality spec\n", "# Quality plan\n")
        self.server.rpc("approve", self.request())
        crashing = OpenCodeServer(self.project)
        try:
            with self.assertRaises((subprocess.CalledProcessError, subprocess.TimeoutExpired)):
                crashing.rpc("crashQualityReservation", self.request())
        finally:
            crashing.close()

        recovered = self.server.rpc("recoverQualityReservation", self.request())
        self.assertEqual(recovered["status"], "passed")
        with sqlite3.connect(database_path(self.state, self.project)) as database:
            self.assertEqual(
                database.execute(
                    "SELECT status, failure FROM quality_runs WHERE id = 'crashed-quality-run'"
                ).fetchone(),
                ("aborted", "QUALITY_OWNER_EXITED: recovered stale run"),
            )

    def test_unknown_schema_corruption_project_mismatch_and_legacy_are_explicit(self) -> None:
        self.server.rpc("storageInfo", self.request())
        self.server.rpc("setSchemaVersion", self.request(version=99))
        unknown = self.server.rpc("storageInfo", self.request(captureErrors=True))
        self.assertEqual(unknown["error"]["code"], "UNKNOWN_SCHEMA_VERSION")

        corrupt_state = self.base / "corrupt-state"
        corrupt_db = database_path(corrupt_state, self.project)
        corrupt_db.parent.mkdir(parents=True)
        corrupt_db.write_bytes(b"not a sqlite database")
        corrupt = self.server.rpc(
            "storageInfo", self.request(stateRoot=str(corrupt_state), captureErrors=True)
        )
        self.assertEqual(corrupt["error"]["code"], "INVALID_STATE")

        first = self.base / "first"
        second = self.base / "second"
        for project in (first, second):
            project.mkdir()
            subprocess.run(["git", "init", "-q", project], check=True)
        mismatch_state = self.base / "mismatch-state"
        self.server.rpc("storageInfo", {
            "projectRoot": str(first), "stateRoot": str(mismatch_state)
        })
        source = database_path(mismatch_state, first)
        target = database_path(mismatch_state, second)
        target.parent.mkdir(parents=True)
        shutil.copy2(source, target)
        mismatch = self.server.rpc("storageInfo", {
            "projectRoot": str(second), "stateRoot": str(mismatch_state),
            "captureErrors": True,
        })
        self.assertEqual(mismatch["error"]["code"], "PROJECT_STATE_MISMATCH")

        legacy_state = self.base / "legacy-state"
        legacy_dir = legacy_state / "projects" / project_id(self.project)
        legacy_dir.mkdir(parents=True)
        legacy = legacy_dir / "tasks.json"
        legacy.write_text('{"version":2,"active_task":"legacy"}', encoding="utf-8")
        status = self.server.rpc("storageInfo", self.request(stateRoot=str(legacy_state)))["status"]
        self.assertEqual(status, {"activeTask": None, "tasks": []})
        self.assertTrue(legacy.exists())

        foundation_a_state = self.base / "foundation-a-state"
        foundation_a_db = database_path(foundation_a_state, self.project)
        foundation_a_db.parent.mkdir(parents=True)
        with sqlite3.connect(foundation_a_db) as database:
            database.executescript(
                """
                CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE tasks (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, completed_at TEXT);
                CREATE TABLE active_task (
                  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                  task_id TEXT NOT NULL REFERENCES tasks(id)
                );
                PRAGMA user_version = 1;
                """
            )
            database.execute(
                "INSERT INTO metadata(key, value) VALUES ('format', ?)",
                ("opencode-agentic-kit.workflow.v0.9",),
            )
            database.execute(
                "INSERT INTO metadata(key, value) VALUES ('project_id', ?)",
                (project_id(self.project),),
            )
            database.execute(
                "INSERT INTO tasks(id, created_at, completed_at) VALUES (?, ?, NULL)",
                ("foundation-a", "2026-11-22T00:00:00.000Z"),
            )
            database.execute(
                "INSERT INTO active_task(singleton, task_id) VALUES (1, 'foundation-a')"
            )
        migrated = self.server.rpc(
            "storageInfo", self.request(stateRoot=str(foundation_a_state))
        )
        self.assertEqual(migrated["status"]["activeTask"], "foundation-a")
        with sqlite3.connect(foundation_a_db) as database:
            self.assertEqual(database.execute("PRAGMA user_version").fetchone(), (4,))
            self.assertEqual(
                database.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table' "
                    "AND name = 'approval_revisions'"
                ).fetchone(),
                ("approval_revisions",),
            )
            self.assertEqual(
                database.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table' "
                    "AND name = 'tdd_operations'"
                ).fetchone(),
                ("tdd_operations",),
            )
            self.assertEqual(
                database.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table' "
                    "AND name = 'quality_runs'"
                ).fetchone(),
                ("quality_runs",),
            )

        foundation_b_state = self.base / "foundation-b-state"
        self.server.rpc(
            "storageInfo", self.request(stateRoot=str(foundation_b_state))
        )
        foundation_b_db = database_path(foundation_b_state, self.project)
        with sqlite3.connect(foundation_b_db) as database:
            database.execute("DROP TABLE tdd_operations")
            database.execute("DROP TABLE quality_runs")
            database.execute("PRAGMA user_version = 2")
        self.server.rpc(
            "storageInfo", self.request(stateRoot=str(foundation_b_state))
        )
        with sqlite3.connect(foundation_b_db) as database:
            self.assertEqual(database.execute("PRAGMA user_version").fetchone(), (4,))
            self.assertEqual(
                database.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table' "
                    "AND name = 'tdd_operations'"
                ).fetchone(),
                ("tdd_operations",),
            )

        quality_state = self.base / "quality-migration-state"
        self.server.rpc("storageInfo", self.request(stateRoot=str(quality_state)))
        quality_db = database_path(quality_state, self.project)
        with sqlite3.connect(quality_db) as database:
            database.execute("DROP TABLE quality_runs")
            database.execute("PRAGMA user_version = 3")
        self.server.rpc("storageInfo", self.request(stateRoot=str(quality_state)))
        with sqlite3.connect(quality_db) as database:
            self.assertEqual(database.execute("PRAGMA user_version").fetchone(), (4,))
            self.assertEqual(
                database.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table' "
                    "AND name = 'quality_runs'"
                ).fetchone(),
                ("quality_runs",),
            )

    def test_orphan_active_task_fails_closed(self) -> None:
        self.server.rpc("storageInfo", self.request())
        self.server.rpc("corruptActiveTask", self.request())

        result = self.server.rpc("storageInfo", self.request(captureErrors=True))

        self.assertEqual(result["error"]["code"], "INVALID_STATE")

    def _prepare_tdd(self, task_id: str = "native-tdd") -> None:
        self.server.rpc("createTask", self.request(taskId=task_id))
        self.write_drafts(task_id, "# TDD spec\n", "# TDD plan\n")
        self.server.rpc("approve", self.request())
        backend = self.project / ".venv" / "bin"
        backend.mkdir(parents=True)
        self._write_test_backend(1)

    def _write_test_backend(
        self, exit_code: int, *, delay: float = 0, child_pid: Path | None = None
    ) -> None:
        python = self.project / ".venv" / "bin" / "python"
        lines = ["#!/bin/sh"]
        if child_pid is not None:
            stubborn = python.with_name("stubborn-child")
            stubborn.write_text(
                "#!/bin/sh\ntrap '' TERM\nexec 1>&- 2>&-\n"
                "while :; do /bin/sleep 1; done\n",
                encoding="utf-8",
            )
            stubborn.chmod(0o700)
            lines.extend([f"'{stubborn}' &", f"echo $! > '{child_pid}'", "trap 'exit 0' TERM", "wait"])
        elif delay:
            lines.append(f"/bin/sleep {delay}")
        lines.extend([f"echo test-exit-{exit_code}", f"exit {exit_code}"])
        python.write_text("\n".join(lines) + "\n", encoding="utf-8")
        python.chmod(0o700)

    def test_tdd_concurrency_recovery_and_approval_revision_binding(self) -> None:
        self._prepare_tdd()
        self._write_test_backend(1, delay=0.4)
        second = OpenCodeServer(self.project)
        try:
            request = self.request(
                cycleId="duplicate", stage="red", scope="feature",
                expectedFailure="expected assertion failure", captureErrors=True,
            )
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                results = [
                    future.result() for future in (
                        pool.submit(self.server.rpc, "recordTdd", request),
                        pool.submit(second.rpc, "recordTdd", request),
                    )
                ]
            self.assertEqual(sum(item.get("status") == "completed" for item in results), 1)
            self.assertEqual(
                sum(item.get("error", {}).get("code") in {
                    "TDD_IN_PROGRESS", "TDD_SCOPE_DUPLICATE"
                } for item in results),
                1,
                results,
            )

            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                independent = [
                    pool.submit(
                        server.rpc,
                        "recordTdd",
                        self.request(
                            cycleId=cycle, stage="red", scope="feature",
                            expectedFailure="independent failure",
                        ),
                    )
                    for server, cycle in ((self.server, "cycle-a"), (second, "cycle-b"))
                ]
            self.assertTrue(all(future.result()["status"] == "completed" for future in independent))
        finally:
            second.close()

        self._write_test_backend(1)
        self.server.rpc(
            "recordTdd",
            self.request(
                cycleId="duplicate", stage="red", scope="regression",
                expectedFailure="regression suite contains expected failure",
            ),
        )
        self._write_test_backend(0)
        for stage, scope in (
            ("green", "feature"),
            ("green", "regression"),
            ("refactor", "feature"),
        ):
            self.server.rpc(
                "recordTdd",
                self.request(cycleId="duplicate", stage=stage, scope=scope),
            )
        invalid_transition = self.server.rpc(
            "recordTdd",
            self.request(
                cycleId="duplicate", stage="green", scope="feature",
                captureErrors=True,
            ),
        )
        self.assertEqual(invalid_transition["error"]["code"], "TDD_SCOPE_DUPLICATE")

        self._write_test_backend(1)
        crashing = OpenCodeServer(self.project)
        try:
            with self.assertRaises((subprocess.CalledProcessError, subprocess.TimeoutExpired)):
                crashing.rpc(
                    "crashTddReservation",
                    self.request(cycleId="recovered", stage="red", scope="feature"),
                )
        finally:
            crashing.close()
        recovered = self.server.rpc(
            "recordTdd",
            self.request(
                cycleId="recovered", stage="red", scope="feature",
                expectedFailure="failure after owner crash",
            ),
        )
        self.assertEqual(recovered["status"], "completed")
        with sqlite3.connect(database_path(self.state, self.project)) as database:
            recovered_rows = database.execute(
                "SELECT status FROM tdd_operations WHERE cycle_id = 'recovered' ORDER BY sequence"
            ).fetchall()
            old_revision = database.execute(
                "SELECT approval_revision_id FROM tdd_operations ORDER BY sequence LIMIT 1"
            ).fetchone()[0]
            evidence = database.execute(
                "SELECT project_id, task_id, approval_revision_id, command_json, exit_code, "
                "output_sha256, output_excerpt, fingerprint_before, fingerprint_after, completed_at "
                "FROM tdd_operations WHERE status = 'completed' ORDER BY sequence LIMIT 1"
            ).fetchone()
        self.assertEqual(recovered_rows, [("aborted",), ("completed",)])
        self.assertEqual(evidence[0], project_id(self.project))
        self.assertEqual(evidence[1], "native-tdd")
        self.assertEqual(evidence[2], old_revision)
        self.assertEqual(json.loads(evidence[3])[-2:], ["-m", "pytest"])
        self.assertEqual(evidence[4], 1)
        self.assertRegex(evidence[5], r"^[0-9a-f]{64}$")
        self.assertIn("test-exit-1", evidence[6])
        self.assertRegex(evidence[7], r"^[0-9a-f]{64}$")
        self.assertRegex(evidence[8], r"^[0-9a-f]{64}$")
        self.assertIsNotNone(evidence[9])

        self._write_test_backend(1, delay=0.3)
        self.write_drafts("native-tdd", "# TDD spec v2\n", "# TDD plan v2\n")
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            recording = pool.submit(
                self.server.rpc,
                "recordTdd",
                self.request(
                    cycleId="approval-switch", stage="red", scope="feature",
                    expectedFailure="expected failure", captureErrors=True,
                ),
            )
            self._wait_for_tdd_reservation("approval-switch")
            replacement = self.server.rpc("approve", self.request(replace=True))
            switched = recording.result()
        self.assertEqual(switched["error"]["code"], "TDD_APPROVAL_CHANGED")
        self.assertNotEqual(replacement["revisionId"], old_revision)
        with sqlite3.connect(database_path(self.state, self.project)) as database:
            self.assertEqual(
                database.execute(
                    "SELECT COUNT(*) FROM tdd_operations WHERE approval_revision_id = ?",
                    (replacement["revisionId"],),
                ).fetchone(),
                (0,),
            )
            self.assertGreater(
                database.execute(
                    "SELECT COUNT(*) FROM tdd_operations WHERE approval_revision_id = ?",
                    (old_revision,),
                ).fetchone()[0],
                0,
            )

    def test_tdd_timeout_cancellation_task_switch_and_process_tree_cleanup(self) -> None:
        self._prepare_tdd("interruptions")
        child_pid = self.base / "tdd-child.pid"
        self._write_test_backend(0, child_pid=child_pid)
        timed_out = self.server.rpc(
            "recordTdd",
            self.request(
                cycleId="timeout", stage="red", scope="feature",
                expectedFailure="test should fail", timeoutMs=80, captureErrors=True,
            ),
        )
        self.assertEqual(timed_out["error"]["code"], "TDD_RED_UNTRUSTWORTHY_RESULT")
        pid = int(child_pid.read_text(encoding="utf-8"))
        survived = True
        try:
            deadline = time.monotonic() + 2
            while time.monotonic() < deadline:
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    survived = False
                    break
                time.sleep(0.02)
        finally:
            if survived:
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    survived = False
        if survived:
            self.fail("timed out SIGTERM-resistant child survived process-group escalation")

        child_pid.unlink()
        cancelled = self.server.rpc(
            "recordTdd",
            self.request(
                cycleId="cancelled", stage="red", scope="feature",
                expectedFailure="test should fail", mode="cancel", captureErrors=True,
            ),
        )
        self.assertEqual(cancelled["error"]["code"], "TDD_RED_UNTRUSTWORTHY_RESULT")

        self._write_test_backend(1, delay=0.3)
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            recording = pool.submit(
                self.server.rpc,
                "recordTdd",
                self.request(
                    cycleId="task-switch", stage="red", scope="feature",
                    expectedFailure="expected failure", captureErrors=True,
                ),
            )
            self._wait_for_tdd_reservation("task-switch")
            self.server.rpc("createTask", self.request(taskId="other-task"))
            switched = recording.result()
        self.assertEqual(switched["error"]["code"], "TDD_TASK_CHANGED")
        with sqlite3.connect(database_path(self.state, self.project)) as database:
            self.assertEqual(
                database.execute(
                    "SELECT status FROM tdd_operations WHERE cycle_id = 'task-switch'"
                ).fetchone(),
                ("aborted",),
            )

    def test_tdd_rejects_real_unittest_runner_errors_and_fake_uv(self) -> None:
        self._prepare_tdd("runner-errors")
        python = self.project / ".venv" / "bin" / "python"
        python.unlink()
        python.symlink_to(Path(sys.executable).resolve())
        test_file = self.project / "test_broken.py"
        test_file.write_text(
            "import module_that_does_not_exist_for_agentic_test\n",
            encoding="utf-8",
        )
        command = [
            "python", "-m", "unittest", "discover", "-s", ".", "-p", "test_broken.py"
        ]
        rejected = self.server.rpc(
            "recordTdd",
            self.request(
                cycleId="import-error", stage="red", scope="feature",
                expectedFailure="assertion mismatch", command=command,
                captureErrors=True,
            ),
        )
        self.assertEqual(rejected["error"]["code"], "TDD_RED_RUNNER_ERROR")
        with sqlite3.connect(database_path(self.state, self.project)) as database:
            aborted = database.execute(
                "SELECT status, exit_code, termination, output_excerpt "
                "FROM tdd_operations WHERE cycle_id = 'import-error'"
            ).fetchone()
        self.assertEqual(aborted[:3], ("aborted", 1, "exit"))
        self.assertIn("ModuleNotFoundError", aborted[3])

        test_file.write_text(
            "import unittest\n\n"
            "class ExpectedFailure(unittest.TestCase):\n"
            "    def test_value(self):\n"
            "        self.assertEqual(1, 2)\n",
            encoding="utf-8",
        )
        confirmed = self.server.rpc(
            "recordTdd",
            self.request(
                cycleId="assertion-failure", stage="red", scope="feature",
                expectedFailure="1 differs from 2", command=command,
            ),
        )
        self.assertEqual(confirmed["status"], "completed")

        fake_uv = self.project / "tools" / "uv"
        fake_uv.parent.mkdir()
        fake_uv.write_text("#!/bin/sh\nexit 1\n", encoding="utf-8")
        fake_uv.chmod(0o700)
        denied = self.server.rpc(
            "recordTdd",
            self.request(
                cycleId="fake-uv", stage="red", scope="feature",
                expectedFailure="must never execute",
                command=[str(fake_uv), "run", "--locked", "pytest"],
                captureErrors=True,
            ),
        )
        self.assertEqual(denied["error"]["code"], "TDD_COMMAND_DENIED")
        with sqlite3.connect(database_path(self.state, self.project)) as database:
            self.assertEqual(
                database.execute(
                    "SELECT COUNT(*) FROM tdd_operations WHERE cycle_id = 'fake-uv'"
                ).fetchone(),
                (0,),
            )
            database.execute(
                "UPDATE tdd_operations SET termination = 'timeout' "
                "WHERE cycle_id = 'assertion-failure' AND status = 'completed'"
            )
        corrupt = self.server.rpc(
            "tddHistory", self.request(captureErrors=True)
        )
        self.assertEqual(corrupt["error"]["code"], "INVALID_TDD_EVIDENCE")

    def _wait_for_tdd_reservation(self, cycle_id: str) -> None:
        deadline = time.monotonic() + 5
        database_path_value = database_path(self.state, self.project)
        while time.monotonic() < deadline:
            try:
                with sqlite3.connect(database_path_value) as database:
                    status = database.execute(
                        "SELECT status FROM tdd_operations WHERE cycle_id = ? ORDER BY sequence DESC",
                        (cycle_id,),
                    ).fetchone()
                if status == ("pending",):
                    return
            except sqlite3.OperationalError:
                pass
            time.sleep(0.02)
        self.fail(f"pending TDD reservation was not observed for {cycle_id}")

    def test_state_path_rejects_symlinks_and_unexpected_file_types(self) -> None:
        traversal = self.server.rpc(
            "storageInfo",
            self.request(
                stateRoot=str(self.base / "segment" / ".." / "escaped"),
                captureErrors=True,
            ),
        )
        self.assertEqual(traversal["error"]["code"], "UNSAFE_STATE_PATH")

        real = self.base / "real-state"
        real.mkdir()
        linked = self.base / "linked-state"
        linked.symlink_to(real, target_is_directory=True)
        linked_error = self.server.rpc(
            "storageInfo", self.request(stateRoot=str(linked), captureErrors=True)
        )
        self.assertEqual(linked_error["error"]["code"], "UNSAFE_STATE_PATH")

        bad_state = self.base / "bad-state"
        db = database_path(bad_state, self.project)
        db.parent.mkdir(parents=True)
        db.mkdir()
        type_error = self.server.rpc(
            "storageInfo", self.request(stateRoot=str(bad_state), captureErrors=True)
        )
        self.assertEqual(type_error["error"]["code"], "INVALID_STATE_FILE")

        linked_file_state = self.base / "linked-file-state"
        linked_db = database_path(linked_file_state, self.project)
        linked_db.parent.mkdir(parents=True)
        outside = self.base / "outside.sqlite3"
        outside.write_text("unchanged", encoding="utf-8")
        linked_db.symlink_to(outside)
        linked_file_error = self.server.rpc(
            "storageInfo", self.request(
                stateRoot=str(linked_file_state), captureErrors=True,
            )
        )
        self.assertEqual(linked_file_error["error"]["code"], "INVALID_STATE_FILE")
        self.assertEqual(outside.read_text(encoding="utf-8"), "unchanged")

    def test_task_isolation_errors_context_and_real_command_sequence(self) -> None:
        version = subprocess.run(
            [str(OPENCODE), "--version"], capture_output=True, text=True, check=True
        ).stdout.strip()
        self.assertEqual(version, "opencode v2.3.2")
        self.assertEqual(
            self.server.rpc("storageInfo", self.request())["status"],
            {"activeTask": None, "tasks": []},
        )
        missing = self.server.rpc("activeContext", self.request(captureErrors=True))
        self.assertEqual(missing["error"]["code"], "NO_ACTIVE_TASK")
        invalid = self.server.rpc(
            "createTask", self.request(taskId="bad id", captureErrors=True)
        )
        self.assertEqual(invalid["error"]["code"], "INVALID_TASK_ID")
        self.server.rpc("createTask", self.request(taskId="one"))
        duplicate = self.server.rpc(
            "createTask", self.request(taskId="one", captureErrors=True)
        )
        self.assertEqual(duplicate["error"]["code"], "TASK_EXISTS")
        unknown = self.server.rpc(
            "useTask", self.request(taskId="missing", captureErrors=True)
        )
        self.assertEqual(unknown["error"]["code"], "UNKNOWN_TASK")
        context = self.server.rpc("activeContext", self.request())
        self.assertEqual(context["draftSpec"], str(
            self.project / ".agentic" / "tasks" / "one" / "drafts" / "spec.md"
        ))

        other = self.base / "other-project"
        other.mkdir()
        subprocess.run(["git", "init", "-q", other], check=True)
        other_status = self.server.rpc("storageInfo", {
            "projectRoot": str(other), "stateRoot": str(self.state)
        })["status"]
        self.assertEqual(other_status, {"activeTask": None, "tasks": []})

        production = OpenCodeServer(
            self.project,
            plugins=[ROOT],
            expected_plugin="agentic-kit.workflow.v0.9",
        )
        try:
            created = production.request(
                "session.create", "--data",
                json.dumps({"location": {"directory": str(self.project)}}),
            )
            session = created.get("data", created)
            session_id = session["id"]
            for text in ("status", "new alpha", "status", "new beta", "use alpha"):
                production.request(
                    "session.command", "--param", f"sessionID={session_id}",
                    "--data", json.dumps({"name": "task", "text": text}),
                )

            messages = production.request(
                "session.inbox.list", "--param", f"sessionID={session_id}"
            )
            serialized = json.dumps(messages, ensure_ascii=False)
            self.assertIn("NO ACTIVE TASK", serialized)
            self.assertIn("ACTIVE TASK: alpha", serialized)
            self.assertIn("activeTask", serialized)

            drafts = self.project / ".agentic" / "tasks" / "alpha" / "drafts"
            drafts.mkdir(parents=True, exist_ok=True)

            def approve_with_human_reply(
                text: str,
                decision: str = "once",
                before_reply=None,
                expect_failure: bool = False,
            ) -> None:
                with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                    command = pool.submit(
                        production.request,
                        "session.command",
                        "--param",
                        f"sessionID={session_id}",
                        "--data",
                        json.dumps({"name": "approve", "text": text}),
                    )
                    deadline = time.monotonic() + 10
                    permission = None
                    while time.monotonic() < deadline:
                        pending = production.request(
                            "session.permission.list",
                            "--param",
                            f"sessionID={session_id}",
                        )
                        entries = pending.get("data", pending)
                        permission = next(
                            (entry for entry in entries if entry.get("action") == "agentic.approve"),
                            None,
                        )
                        if permission is not None:
                            break
                        if command.done():
                            command.result()
                            self.fail("/approve completed without explicit human permission")
                        time.sleep(0.05)
                    self.assertIsNotNone(permission, "approval permission was not requested")
                    if before_reply is not None:
                        before_reply()
                    production.request(
                        "session.permission.reply",
                        "--param",
                        f"sessionID={session_id}",
                        "--param",
                        f"requestID={permission['id']}",
                        "--data",
                        json.dumps({"decision": decision}),
                    )
                    try:
                        command.result(timeout=10)
                    except subprocess.CalledProcessError:
                        if decision != "reject" and not expect_failure:
                            raise
                    else:
                        if expect_failure:
                            self.fail("/approve unexpectedly succeeded")

            def assert_denied_without_prompt() -> None:
                created = production.request(
                    "session.create", "--data",
                    json.dumps({"location": {"directory": str(self.project)}}),
                )
                denied_session = created.get("data", created)
                denied_id = denied_session["id"]
                production.request(
                    "session.update",
                    "--param",
                    f"sessionID={denied_id}",
                    "--data",
                    json.dumps({
                        "permissions": [
                            {"action": "agentic.approve", "resource": "*", "effect": "deny"}
                        ]
                    }),
                )
                with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                    command = pool.submit(
                        production.request,
                        "session.command",
                        "--param",
                        f"sessionID={denied_id}",
                        "--data",
                        json.dumps({"name": "approve", "text": ""}),
                    )
                    deadline = time.monotonic() + 10
                    while time.monotonic() < deadline and not command.done():
                        pending = production.request(
                            "session.permission.list", "--param", f"sessionID={denied_id}"
                        )
                        entries = pending.get("data", pending)
                        self.assertFalse(any(
                            entry.get("action") == "agentic.approve" for entry in entries
                        ), "explicit deny must not become ask")
                        time.sleep(0.05)
                    self.assertTrue(command.done(), "explicit deny did not terminate /approve")
                    with self.assertRaises(subprocess.CalledProcessError):
                        command.result()

            (drafts / "spec.md").write_text("# Native spec A\n", encoding="utf-8")
            (drafts / "plan.md").write_text("# Native plan A\n", encoding="utf-8")
            approve_with_human_reply("", "reject")
            command_state = production.state_home / "opencode-agentic-kit" / "v0.9"
            with sqlite3.connect(database_path(command_state, self.project)) as database:
                self.assertEqual(
                    database.execute("SELECT COUNT(*) FROM approval_revisions").fetchone(),
                    (0,),
                )
            self.assertFalse((self.project / "specs/tasks/alpha/approved.md").exists())
            self.assertFalse((self.project / "plans/tasks/alpha/approved.md").exists())
            assert_denied_without_prompt()
            approve_with_human_reply(
                "",
                before_reply=lambda: (drafts / "plan.md").write_text(
                    "# Native plan changed after confirmation\n", encoding="utf-8"
                ),
                expect_failure=True,
            )
            with sqlite3.connect(database_path(command_state, self.project)) as database:
                self.assertEqual(
                    database.execute("SELECT COUNT(*) FROM approval_revisions").fetchone(),
                    (0,),
                )
            (drafts / "plan.md").write_text("# Native plan A\n", encoding="utf-8")
            approve_with_human_reply("")
            (drafts / "spec.md").write_text("# Native spec B\n", encoding="utf-8")
            (drafts / "plan.md").write_text("# Native plan B\n", encoding="utf-8")
            approve_with_human_reply("--replace")

            backend = self.project / ".venv" / "bin"
            backend.mkdir(parents=True)
            python = backend / "python"
            python.write_text("#!/bin/sh\necho expected-native-red\nexit 1\n", encoding="utf-8")
            python.chmod(0o700)
            production.request(
                "session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({
                    "name": "tdd",
                    "text": "--cycle native-command --stage red --scope feature "
                            "--expect 'missing implementation' -- python -m pytest",
                }),
            )

            shutil.rmtree(self.project / ".venv")
            subprocess.run(
                [sys.executable, "-m", "venv", str(self.project / ".venv")],
                check=True,
                capture_output=True,
                text=True,
            )
            for module, version in (
                ("ruff", "ruff 1.0.0"),
                ("mypy", "mypy 1.0.0"),
                ("pytest", "pytest 1.0.0"),
            ):
                (self.project / f"{module}.py").write_text(
                    "import sys\n"
                    f"if '--version' in sys.argv: print({version!r})\n",
                    encoding="utf-8",
                )
            quality_source = self.project / "quality_sample.py"
            quality_tests = self.project / "tests" / "test_quality_sample.py"
            quality_tests.parent.mkdir(exist_ok=True)
            quality_source.write_text("VALUE = 1\n", encoding="utf-8")
            quality_tests.write_text("def test_value():\n    assert True\n", encoding="utf-8")
            production.request(
                "session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"name": "gate", "text": "fast"}),
            )
            production.request(
                "session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"name": "ready", "text": "fast"}),
            )

            messages = production.request(
                "session.inbox.list", "--param", f"sessionID={session_id}"
            )
            serialized = json.dumps(messages, ensure_ascii=False)
            self.assertIn("APPROVAL CREATED", serialized)
            self.assertIn("APPROVAL REPLACED", serialized)
            self.assertIn("TDD EVIDENCE RECORDED: native-command RED FEATURE", serialized)
            self.assertIn("QUALITY GATE FAST: PASS", serialized)
            self.assertIn("FAST READY: CURRENT", serialized)
            self.assertTrue((self.project / "specs/tasks/alpha/approved.md").is_file())

            with sqlite3.connect(database_path(command_state, self.project)) as database:
                self.assertEqual(
                    database.execute("SELECT id FROM tasks ORDER BY id").fetchall(),
                    [("alpha",), ("beta",)],
                )
                self.assertEqual(
                    database.execute("SELECT task_id FROM active_task").fetchone(),
                    ("alpha",),
                )
                self.assertEqual(
                    database.execute(
                        "SELECT status FROM approval_revisions WHERE task_id = 'alpha' "
                        "ORDER BY sequence"
                    ).fetchall(),
                    [("superseded",), ("current",)],
                )
                quality = database.execute(
                    "SELECT status, commands_json, wheel_json FROM quality_runs ORDER BY sequence"
                ).fetchall()
                self.assertEqual(len(quality), 1)
                self.assertEqual(quality[0][0], "passed")
                self.assertEqual(len(json.loads(quality[0][1])), 8)
                self.assertEqual(json.loads(quality[0][2])["status"], "not_run")
                database.execute(
                    "UPDATE quality_runs SET commands_json = '[]' "
                    "WHERE sequence = (SELECT MAX(sequence) FROM quality_runs)"
                )
                database.commit()

            with self.assertRaises(subprocess.CalledProcessError):
                production.request(
                    "session.command", "--param", f"sessionID={session_id}",
                    "--data", json.dumps({"name": "ready", "text": "fast"}),
                )
            production.request(
                "session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"name": "gate", "text": "fast"}),
            )

            quality_source.write_text("VALUE = 2\n", encoding="utf-8")
            with self.assertRaises(subprocess.CalledProcessError):
                production.request(
                    "session.command", "--param", f"sessionID={session_id}",
                    "--data", json.dumps({"name": "ready", "text": "fast"}),
                )

            race_marker = self.project / ".agentic" / "quality-race-started"
            (self.project / "ruff.py").write_text(
                "import os\n"
                "import sys\n"
                "import time\n"
                f"marker = {str(race_marker)!r}\n"
                "if '--version' in sys.argv:\n"
                "    try:\n"
                "        os.mkdir(marker)\n"
                "    except FileExistsError:\n"
                "        pass\n"
                "    else:\n"
                "        time.sleep(2)\n"
                "    print('ruff 1.0.0')\n",
                encoding="utf-8",
            )
            second_created = production.request(
                "session.create", "--data",
                json.dumps({"location": {"directory": str(self.project)}}),
            )
            second_session = second_created.get("data", second_created)["id"]
            with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                older = pool.submit(
                    production.request,
                    "session.command", "--param", f"sessionID={session_id}",
                    "--data", json.dumps({"name": "gate", "text": "fast"}),
                    timeout=15,
                )
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline and not race_marker.exists():
                    time.sleep(0.02)
                self.assertTrue(race_marker.exists(), "older FAST run did not start")
                production.request(
                    "session.command", "--param", f"sessionID={second_session}",
                    "--data", json.dumps({"name": "gate", "text": "fast"}),
                )
                with self.assertRaises(subprocess.CalledProcessError):
                    older.result(timeout=15)

            with sqlite3.connect(database_path(command_state, self.project)) as database:
                self.assertEqual(
                    database.execute(
                        "SELECT status FROM quality_runs ORDER BY sequence DESC LIMIT 2"
                    ).fetchall(),
                    [("passed",), ("aborted",)],
                )
        finally:
            production.close()


if __name__ == "__main__":
    unittest.main()
