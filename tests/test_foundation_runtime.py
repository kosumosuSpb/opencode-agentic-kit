from __future__ import annotations

import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import socket
import subprocess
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

    def test_orphan_active_task_fails_closed(self) -> None:
        self.server.rpc("storageInfo", self.request())
        self.server.rpc("corruptActiveTask", self.request())

        result = self.server.rpc("storageInfo", self.request(captureErrors=True))

        self.assertEqual(result["error"]["code"], "INVALID_STATE")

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

            command_state = production.state_home / "opencode-agentic-kit" / "v0.9"
            with sqlite3.connect(database_path(command_state, self.project)) as database:
                self.assertEqual(
                    database.execute("SELECT id FROM tasks ORDER BY id").fetchall(),
                    [("alpha",), ("beta",)],
                )
                self.assertEqual(
                    database.execute("SELECT task_id FROM active_task").fetchone(),
                    ("alpha",),
                )
        finally:
            production.close()


if __name__ == "__main__":
    unittest.main()
