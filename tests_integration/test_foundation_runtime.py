from __future__ import annotations

import base64
import concurrent.futures
from contextlib import contextmanager
import hashlib
import http.server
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
import threading
import time
import unittest
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen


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


@contextmanager
def sqlite_connection(path: Path):
    connection = sqlite3.connect(path)
    try:
        with connection:
            yield connection
    finally:
        connection.close()


def workflow_progress(event, session_id):
    payload = event.get("data", {})
    if event.get("type") != "session.inbox.enqueued" or payload.get("sessionID") != session_id:
        return None
    notice = payload["item"]["payload"]
    if (notice.get("metadata") or {}).get("agenticKitProgress") is not True:
        return None
    if notice["text"]:
        raise AssertionError("Workflow progress must use the display description")
    return notice["description"]


def prepared_quality_tools(root: Path) -> tuple[Path, Path, Path]:
    tools = root / "quality-tools"
    tools.mkdir()
    crapper = tools / "crapper"
    crapper.write_text(
        "#!/usr/bin/python3\n"
        "import pathlib, sys\n"
        "if '--help' in sys.argv: print('Usage: crapper')\n"
        "elif pathlib.Path('target/coverage/python/lcov.info').is_file(): "
        "print('CRAP Report')\n"
        "else: raise SystemExit('missing run coverage')\n",
        encoding="utf-8",
    )
    dryer = tools / "dryer"
    dryer.write_text(
        "#!/usr/bin/python3\n"
        "import sys\n"
        "print('Usage: dryer' if '--help' in sys.argv "
        "else 'No duplicate candidates found.')\n",
        encoding="utf-8",
    )
    mutator = tools / "mutator"
    mutator.write_text(
        "#!/usr/bin/python3\n"
        "import pathlib, sys\n"
        "if '--help' in sys.argv:\n"
        "    print('Usage: mutator')\n"
        "elif pathlib.Path('target/coverage/python/lcov.info').is_file():\n"
        "    print('Total sample 2 0 1 3 100.0%')\n"
        "else:\n"
        "    raise SystemExit('missing run coverage')\n",
        encoding="utf-8",
    )
    crapper.chmod(0o755)
    dryer.chmod(0o755)
    mutator.chmod(0o755)
    return crapper, dryer, mutator


def design_spec(title: str) -> str:
    return f"{title.rstrip()}\n\n**Статус:** DRAFT\n\n- AC1: Demonstrate behavior.\n"


def design_plan(title: str) -> str:
    contract = {
        "version": 1,
        "environment": "inspect",
        "qualityGates": ["FAST", "VERIFY", "FULL"],
        "stages": {
            "red": {"feature": 1, "regression": 1},
            "green": {"feature": 0, "regression": 0},
            "refactor": {"feature": 0, "regression": 0},
        },
        "cycles": [{
            "id": "fixture", "criteria": ["AC1"],
            "feature": ["python", "-m", "pytest", "tests/test_feature.py"],
            "regression": ["python", "-m", "pytest"],
            "expectedRed": {
                "testId": "tests/test_feature.py::test_behavior", "reason": "Missing behavior",
            },
        }],
    }
    template = contract["cycles"][0]
    ids = ["duplicate", "cycle-a", "cycle-b", "recovered", "approval-switch", "timeout", "cancelled",
           "pre-cancelled", "task-switch", "ignored-tool-module", "import-error", "assertion-failure", "fake-uv", "native-command"]
    contract["cycles"] += [{**template, "id": cycle} for cycle in ids]
    if "TDD plan" in title:
        for cycle in contract["cycles"]:
            cycle["feature"] = ["python", "-m", "unittest", "discover"]
            cycle["regression"] = cycle["feature"]
            cycle["expectedRed"] = {"testId": "test_feature.Feature.test_behavior", "reason": "Missing behavior"}
            if cycle["id"] in {"ignored-tool-module", "import-error", "assertion-failure"}:
                cycle["feature"] = ["python", "-m", "unittest", "discover", "-s", ".", "-p", "test_broken.py"]
                cycle["regression"] = cycle["feature"]
                cycle["expectedRed"] = {"testId": "test_broken.ExpectedFailure.test_value", "reason": "1 != 2"}
    if "Native plan" in title:
        contract["cycles"] = [cycle for cycle in contract["cycles"] if cycle["id"] == "native-command"]
    for cycle in contract["cycles"]:
        if cycle["id"] == "native-command":
            cycle["feature"] = ["python", "-m", "pytest", "tests/test_feature.py"]
            cycle["regression"] = cycle["feature"]
    return f"{title.rstrip()}\n\n**Статус:** DRAFT\n\n```agentic-plan\n{json.dumps(contract)}\n```\n"


class ReviewModelServer:
    """Local Chat Completions fixture; OpenCode still owns all actual model/tool/session execution."""

    def __init__(self) -> None:
        self.mode = "pass"
        self.hold_review = False
        self.hold_started = threading.Event()
        self.hold_release = threading.Event()
        self.review_requests: list[dict] = []
        self.design_requests: list[dict] = []
        self.validation_requests: list[dict] = []
        self.validation_verdict = "pass"
        self.validation_summary = "Design fixture conclusion"
        self.architect_submissions = 1
        self.before_submit = lambda _: None
        self.probe_requests: list[dict] = []
        self.requests: list[dict] = []
        self.probe: tuple[str, dict] = ("read", {})
        self.tool_names = {
            "agentic_review_files", "agentic_review_read", "agentic_review_submit",
        }
        fixture = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args) -> None:
                pass

            def do_POST(self) -> None:
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                fixture.requests.append(body)
                if fixture.mode == "hold":
                    fixture.hold_started.set()
                    fixture.hold_release.wait(15)
                    return
                messages = body.get("messages", [])
                tools = {tool.get("function", {}).get("name") for tool in body.get("tools", [])}
                calls = [
                    call["function"]["name"]
                    for message in messages if message.get("role") == "assistant"
                    for call in message.get("tool_calls", [])
                ]
                name = None
                arguments = {}
                if fixture.tool_names & tools:
                    fixture.review_requests.append(body)
                    if fixture.hold_review and not calls:
                        fixture.hold_started.set()
                        fixture.hold_release.wait(15)
                    if fixture.mode in {"pass", "reject", "exception"}:
                        if "agentic_review_files" not in calls:
                            name, arguments = "agentic_review_files", {"offset": 0}
                        elif "agentic_review_read" not in calls:
                            name, arguments = "agentic_review_read", {"path": "quality_sample.py", "offset": 0}
                        elif "agentic_review_submit" not in calls:
                            name = "agentic_review_submit"
                            arguments = {
                                "verdict": "pass", "summary": "Runtime fixture conclusion", "findings": [],
                                "criteria": [{"id": "AC1", "status": "satisfied", "evidence": ["quality_sample.py and VERIFY"]}],
                            }
                            if fixture.mode == "reject":
                                arguments = {
                                    "verdict": "reject", "summary": "A behavior is missing",
                                    "findings": [{
                                        "severity": "major", "criterionId": "AC1",
                                        "path": "quality_sample.py", "line": 1,
                                        "description": "Cover empty input before retrying.",
                                    }],
                                    "criteria": [{
                                        "id": "AC1", "status": "violated", "evidence": ["The empty-input case is absent."],
                                    }],
                                }
                            if fixture.mode == "exception":
                                arguments = {
                                    "verdict": "exception",
                                    "summary": 'Reviewer diagnostic: {"token":"fixture review token"}',
                                    "criteria": [],
                                    "findings": [{
                                        "severity": "major",
                                        "description": "Could not verify the result.",
                                    }],
                                }
                call_id = f"call_{name}"
                if fixture.mode == "design" and "write" in tools and "Active task: task-1." in json.dumps(messages):
                    fixture.design_requests.append(body)
                    writes = calls.count("write")
                    if writes < 2:
                        document = ("spec", "plan")[writes]
                        name = "write"
                        call_id = f"call_design_{document}"
                        arguments = {
                            "path": f".agentic/tasks/task-1/drafts/{document}.md",
                            "content": (design_spec if document == "spec" else design_plan)(f"# Fixture {document}"),
                        }
                if "agentic_design_result" in tools:
                    fixture.validation_requests.append(body)
                    verdict = fixture.validation_verdict
                    if verdict == "provider_error":
                        fixture.validation_verdict = "pass"
                        failure = b'{"error":{"message":"Fixture temporarily unavailable","type":"server_error"}}'
                        self.send_response(503)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(failure)))
                        self.end_headers()
                        self.wfile.write(failure)
                        return
                    if verdict == "hold_pass":
                        fixture.hold_started.set()
                        fixture.hold_release.wait(15)
                        verdict = "pass"
                    if "agentic_design_result" not in calls and verdict != "plain":
                        name = "agentic_design_result"
                        call_id = "call_design_result"
                        arguments = {"verdict": verdict, "summary": fixture.validation_summary, "findings": []}
                        if verdict == "reject":
                            arguments["findings"] = [{
                                "reference": "AC1", "description": "The required behavior is missing from the plan",
                                "correction": "Add the required behavior to the plan",
                            }]
                if fixture.mode == "submit" and "agentic_design_submit" in tools:
                    user_turn = next(i for i in range(len(messages) - 1, -1, -1) if messages[i]["role"] == "user")
                    previous = sum(
                        call["function"]["name"] == "agentic_design_submit"
                        for message in messages[user_turn:] if message["role"] == "assistant"
                        for call in message.get("tool_calls", [])
                    )
                    if previous < fixture.architect_submissions:
                        fixture.before_submit(previous)
                        name, arguments = "agentic_design_submit", {}
                        call_id = f"call_design_submit_{user_turn}_{previous}"
                if fixture.mode == "probe" and tools:
                    fixture.probe_requests.append(body)
                    probe_name, probe_arguments = fixture.probe
                    if len(fixture.probe_requests) == 1:
                        name, arguments = probe_name, probe_arguments
                        call_id = "call_security_probe"
                if name:
                    delta = {"role": "assistant", "tool_calls": [{
                        "index": 0, "id": call_id, "type": "function",
                        "function": {"name": name, "arguments": json.dumps(arguments)},
                    }]}
                    finish = "tool_calls"
                else:
                    delta = {"role": "assistant", "content": "Review finished."}
                    finish = "stop"
                chunks = [
                    {"choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
                    {"choices": [{"index": 0, "delta": {}, "finish_reason": finish}]},
                    {"choices": [], "usage": {"prompt_tokens": 10, "completion_tokens": 10, "total_tokens": 20}},
                ]
                payload = "".join(
                    "data: " + json.dumps({
                        "id": "fixture", "object": "chat.completion.chunk", "created": 1,
                        "model": body.get("model", "review-fixture"), **chunk,
                    }) + "\n\n" for chunk in chunks
                ) + "data: [DONE]\n\n"
                data = payload.encode()
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(data)))
                try:
                    self.end_headers()
                    self.wfile.write(data)
                except ConnectionError:
                    # Native interruption can close the fixture stream before the response.
                    pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def config(self, model_id: str = "review-fixture") -> dict:
        model = f"review-fixture/{model_id}"
        return {
            "model": model,
            "agents": {"reviewer": {"mode": "primary", "model": model}},
            "providers": {"review-fixture": {
                "name": "Local Review fixture",
                "package": "@ai-sdk/openai-compatible",
                "env": ["AGENTIC_TEST_MODEL_KEY"],
                "settings": {"baseURL": f"http://127.0.0.1:{self.server.server_port}/v1"},
                "models": {model_id: {
                    "name": "Review fixture", "capabilities": {"tools": True, "input": ["text"], "output": ["text"]},
                    "limit": {"context": 128000, "output": 4096},
                }},
            }},
        }

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)


class OpenCodeServer:
    def __init__(
        self,
        project: Path,
        plugins: list[Path] | None = None,
        expected_plugin: str = "agentic-kit-foundation-test-wrapper",
        extra_environment: dict[str, str] | None = None,
        extra_config: dict | None = None,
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
            **(extra_environment or {}),
        }
        self.state_home = base / "state"
        for name in ("home", "data", "cache", "state", "bin"):
            (base / name).mkdir()
        (base / "bin" / "git").symlink_to(shutil.which("git") or "/usr/bin/git")
        config = base / "config" / "opencode"
        config.mkdir(parents=True)
        (config / "opencode.json").write_text(
            json.dumps({"plugins": [str(path) for path in (plugins or [PLUGIN])], **(extra_config or {})}),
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

    def confirm_approval(self, session_id, text="", *, decision="once", before_reply=None):
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            command = pool.submit(
                self.request, "session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"name": "approve", "text": text}), timeout=15,
            )
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                pending = self.request("session.permission.list", "--param", f"sessionID={session_id}")
                permission = next((entry for entry in pending.get("data", pending)
                                   if entry["action"] == "agentic.approve"), None)
                if permission is not None:
                    if before_reply is not None:
                        before_reply()
                    self.request("session.permission.reply", "--param", f"sessionID={session_id}",
                                 "--param", f"requestID={permission['id']}",
                                 "--data", json.dumps({"decision": decision}))
                    return command.result(timeout=5)
                if command.done():
                    command.result()
                    raise AssertionError("Approval completed without an explicit reply")
                time.sleep(0.05)
            raise AssertionError("Approval did not request permission")

    def events(self):
        registration = json.loads((self.state_home / "opencode/service.json").read_text())
        auth = base64.b64encode(f'opencode:{registration["password"]}'.encode()).decode()
        request = Request(f"http://127.0.0.1:{self.port}/api/event", headers={"Authorization": f"Basic {auth}"})
        return urlopen(request, timeout=3)

    def rpc(self, method: str, data: dict[str, object]) -> object:
        result = self.request(
            "POST", f"/api/rpc/agentic-kit-foundation-test/{method}",
            "--data", json.dumps({"input": data}),
        )
        return result["output"]

    def close(self) -> None:
        try:
            if self.process.poll() is None:
                self.process.terminate()
                try:
                    self.process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self.process.kill()
                    self.process.wait(timeout=5)
        finally:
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
        (drafts / "spec.md").write_text(design_spec(spec), encoding="utf-8")
        (drafts / "plan.md").write_text(design_plan(plan), encoding="utf-8")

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
        with sqlite_connection(database_path(self.state, self.project)) as database:
            self.assertEqual(database.execute("PRAGMA user_version").fetchone(), (11,))

    def test_storage_retries_wal_after_real_sqlite_busy(self) -> None:
        result = self.server.rpc("storageWalRetry", self.request())
        self.assertEqual(result, {
            "initialMode": {"journal_mode": "delete"},
            "journalMode": "wal",
            "busyErrors": ["SQLITE_BUSY"],
            "walAttempts": 2,
        })
        self.assertEqual(self.server.rpc("storageInfo", self.request())["status"], {
            "activeTask": None, "tasks": [],
        })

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
        self.write_drafts("approval-a", "# Spec A\n", "# Plan A\n")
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
            design_spec("# Spec B").replace("**Статус:** DRAFT", "**Статус:** APPROVED — утверждено человеком"),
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
        (other_drafts / "spec.md").write_text(design_spec("# Other project spec"), encoding="utf-8")
        (other_drafts / "plan.md").write_text(design_plan("# Other project plan"), encoding="utf-8")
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
                        with sqlite_connection(database) as connection:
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
        with sqlite_connection(database_path(self.state, self.project)) as database:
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

    def _previous_boot_pending(self, table: str) -> None:
        # Only isolated fixture journals are edited, to model a proven host reboot.
        self.assertIn(table, ("tdd_operations", "quality_runs"))
        with sqlite_connection(database_path(self.state, self.project)) as database:
            rows = database.execute(f"SELECT id, owner_id FROM {table} WHERE status = 'pending'").fetchall()
            self.assertTrue(rows)
            for record_id, owner in rows:
                fields = owner.split(":")
                self.assertEqual(len(fields), 3)
                fields[1] = "00000000-0000-0000-0000-000000000000"
                database.execute(f"UPDATE {table} SET owner_id = ? WHERE id = ? AND owner_id = ? AND status = 'pending'", (":".join(fields), record_id, owner))

    def test_surviving_subprocess_keeps_dead_owner_reservation_until_cleanup(self) -> None:
        self._assert_orphan_recovery(markerless=False)

    def test_markerless_subprocess_keeps_dead_owner_reservation_pending(self) -> None:
        self._assert_orphan_recovery(markerless=True)

    def _assert_orphan_recovery(self, *, markerless: bool) -> None:
        self._prepare_tdd("orphan-recovery")
        marker = self.base / "orphan.pid"
        crashing = OpenCodeServer(self.project)
        try:
            with self.assertRaises((subprocess.CalledProcessError, subprocess.TimeoutExpired)):
                crashing.rpc("crashTddReservation", self.request(cycleId="recovered", mode="orphan-unmarked" if markerless else "orphan", taskId=str(marker)))
        finally:
            crashing.close()
        pid = int(marker.read_text())
        stat = Path(f"/proc/{pid}/stat")
        original_start = stat.read_text().rsplit(")", 1)[1].split()[19]
        try:
            self.server.rpc("activeContext", self.request())
            with sqlite_connection(database_path(self.state, self.project)) as database:
                self.assertEqual(database.execute("SELECT status FROM tdd_operations").fetchone()[0], "pending")
                owner = database.execute("SELECT owner_id FROM tdd_operations").fetchone()[0]
            environment = Path(f"/proc/{pid}/environ").read_text().split("\0")
            self.assertEqual(f"AGENTIC_OPERATION_OWNER={owner}" in environment, not markerless)
            blocked = self.server.rpc("recordTdd", self.request(cycleId="recovered", stage="red", scope="feature", captureErrors=True))
            self.assertEqual(blocked["error"]["code"], "TDD_IN_PROGRESS")
            self.assertIn("manual-recovery", blocked["error"]["message"])
        finally:
            if stat.exists() and stat.read_text().rsplit(")", 1)[1].split()[19] == original_start:
                os.kill(pid, signal.SIGKILL)
            deadline = time.monotonic() + 3
            while stat.exists() and stat.read_text().rsplit(")", 1)[1].split()[0] != "Z" and time.monotonic() < deadline:
                time.sleep(0.01)
        self.server.rpc("activeContext", self.request())
        with sqlite_connection(database_path(self.state, self.project)) as database:
            self.assertEqual(database.execute("SELECT status FROM tdd_operations").fetchone()[0], "pending")
        self._previous_boot_pending("tdd_operations")
        self.server.rpc("activeContext", self.request())
        with sqlite_connection(database_path(self.state, self.project)) as database:
            self.assertEqual(database.execute("SELECT status FROM tdd_operations").fetchone()[0], "aborted")

    def test_unconfirmed_cleanup_preserves_real_tdd_reservation(self) -> None:
        self._prepare_tdd("uncertain-cleanup")
        marker = self.base / "markerless.pid"
        temporary_marker = marker.with_suffix(".tmp")
        (self.project / "test_feature.py").write_text(
            "from pathlib import Path\nimport subprocess, time, unittest\n"
            "class Feature(unittest.TestCase):\n"
            " def test_behavior(self):\n"
            "  time.sleep(0.15)\n"
            "  child = subprocess.Popen(['/bin/sleep', '15'], env={}, stdin=subprocess.DEVNULL, "
            "stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n"
            "  start = Path(f'/proc/{child.pid}/stat').read_text().rsplit(')', 1)[1].split()[19]\n"
            f"  Path({str(temporary_marker)!r}).write_text(f'{{child.pid}} {{start}}')\n"
            f"  Path({str(temporary_marker)!r}).rename({str(marker)!r})\n"
            "  self.fail('Missing behavior')\n",
            encoding="utf-8",
        )
        request = self.request(cycleId="duplicate", stage="red", captureErrors=True)
        try:
            outcome = self.server.rpc("recordTdd", request)
            pid, start = marker.read_text().split()
            proc = Path("/proc") / pid
            fields = (proc / "stat").read_text().rsplit(")", 1)[1].split()
            self.assertEqual(fields[19], start)
            self.assertNotEqual(fields[0], "Z")
            self.assertEqual((proc / "environ").read_bytes(), b"")
            path = database_path(self.state, self.project)
            with sqlite_connection(path) as database:
                row = database.execute(
                    "SELECT status, completed_at, test_evidence_json FROM tdd_operations"
                ).fetchone()
            self.assertEqual(row, ("pending", None, None))
            self.assertEqual(outcome["error"]["code"], "PROCESS_GROUP_OWNERSHIP_UNCERTAIN")
            self.assertIn("manual-recovery", outcome["error"]["message"])
            self.assertEqual(outcome["error"]["details"]["pid"], int(fields[2]))
            retry = self.server.rpc("recordTdd", request)
            self.assertEqual(retry["error"]["code"], "TDD_IN_PROGRESS")
        finally:
            try:
                pid, start = marker.read_text().split()
                stat = Path("/proc") / pid / "stat"
                fields = stat.read_text().rsplit(")", 1)[1].split()
                if fields[19] == start and fields[0] != "Z":
                    os.kill(int(pid), signal.SIGKILL)
                    deadline = time.monotonic() + 3
                    while time.monotonic() < deadline:
                        fields = stat.read_text().rsplit(")", 1)[1].split()
                        if fields[19] != start or fields[0] == "Z":
                            break
                        time.sleep(0.01)
                    else:
                        self.fail("The fixture subprocess survived test cleanup")
            except (FileNotFoundError, ProcessLookupError):
                pass

        self.server.rpc("activeContext", self.request())
        with sqlite_connection(path) as database:
            self.assertEqual(database.execute("SELECT status FROM tdd_operations").fetchall(), [("pending",)])
        self._previous_boot_pending("tdd_operations")
        self.server.rpc("activeContext", self.request())
        with sqlite_connection(path) as database:
            self.assertEqual(database.execute("SELECT status FROM tdd_operations").fetchall(), [("aborted",)])

    def test_stale_tdd_is_recovered_by_another_command_and_concurrent_connections(self) -> None:
        self._prepare_tdd("cross-recovery")
        crashing = OpenCodeServer(self.project)
        try:
            with self.assertRaises((subprocess.CalledProcessError, subprocess.TimeoutExpired)):
                crashing.rpc("crashTddReservation", self.request(cycleId="recovered"))
        finally:
            crashing.close()
        self.server.rpc("activeContext", self.request())
        with sqlite_connection(database_path(self.state, self.project)) as database:
            self.assertEqual(database.execute("SELECT status FROM tdd_operations").fetchone()[0], "pending")
        self._previous_boot_pending("tdd_operations")
        other = OpenCodeServer(self.project)
        self.addCleanup(other.close)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda server: server.rpc("activeContext", self.request()), [self.server, other]))
        self.assertEqual([result["taskId"] for result in results], ["cross-recovery"] * 2)
        with sqlite_connection(database_path(self.state, self.project)) as database:
            self.assertEqual(database.execute("SELECT status FROM tdd_operations WHERE cycle_id = 'recovered'").fetchall(), [("aborted",)])
        self.server.rpc("activeContext", self.request())
        with sqlite_connection(database_path(self.state, self.project)) as database:
            self.assertEqual(database.execute("SELECT count(*) FROM tdd_operations").fetchone()[0], 1)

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
        self._previous_boot_pending("quality_runs")

        recovered = self.server.rpc("recoverQualityReservation", self.request())
        self.assertEqual(recovered["status"], "passed")
        crashing = OpenCodeServer(self.project)
        try:
            with self.assertRaises((subprocess.CalledProcessError, subprocess.TimeoutExpired)):
                crashing.rpc("crashQualityReservation", self.request(mode="verify"))
        finally:
            crashing.close()
        self._previous_boot_pending("quality_runs")
        recovered_verify = self.server.rpc(
            "recoverQualityReservation", self.request(mode="verify")
        )
        self.assertEqual(recovered_verify["status"], "passed")
        self.assertEqual(recovered_verify["level"], "verify")
        crashing = OpenCodeServer(self.project)
        try:
            with self.assertRaises((subprocess.CalledProcessError, subprocess.TimeoutExpired)):
                crashing.rpc("crashQualityReservation", self.request(mode="full"))
        finally:
            crashing.close()
        self._previous_boot_pending("quality_runs")
        recovered_full = self.server.rpc(
            "recoverQualityReservation", self.request(mode="full")
        )
        self.assertEqual(recovered_full["status"], "passed")
        self.assertEqual(recovered_full["level"], "full")
        with sqlite_connection(database_path(self.state, self.project)) as database:
            self.assertEqual(
                database.execute(
                    "SELECT status, failure FROM quality_runs WHERE id = 'crashed-quality-run'"
                ).fetchone(),
                ("aborted", "QUALITY_OWNER_EXITED: recovered stale run"),
            )
            self.assertEqual(
                database.execute(
                    "SELECT status, failure FROM quality_runs "
                    "WHERE id = 'crashed-quality-run-full'"
                ).fetchone(),
                ("aborted", "QUALITY_OWNER_EXITED: recovered stale run"),
            )
            self.assertEqual(
                database.execute(
                    "SELECT status, failure FROM quality_runs "
                    "WHERE id = 'crashed-quality-run-verify'"
                ).fetchone(),
                ("aborted", "QUALITY_OWNER_EXITED: recovered stale run"),
            )

    def test_review_reservation_lifecycle_and_dead_owner_recovery(self) -> None:
        self.server.rpc("createTask", self.request(taskId="review-task"))
        self.write_drafts("review-task", "# Spec\n", "# Plan\n")
        self.server.rpc("approve", self.request())
        self.server.rpc("recoverQualityReservation", self.request(mode="verify"))
        self.server.rpc("recoverQualityReservation", self.request(mode="full"))

        def review(action: str, review_id: str, **values: object) -> object:
            return self.server.rpc("reviewReservation", self.request(
                taskId=review_id, action=action, captureErrors=True, **values
            ))

        self.assertEqual(review("reserve", "first")["status"], "pending")
        other = OpenCodeServer(self.project)
        try:
            blocked = other.rpc("reviewReservation", self.request(
                taskId="blocked", action="reserve", captureErrors=True
            ))
            self.assertEqual(blocked["error"]["code"], "REVIEW_ALREADY_PENDING")
            self.assertEqual(review("reserve", "full", mode="full")["status"], "pending")
            self.assertEqual(review("guard-fail", "first")["error"]["code"], "TEST_GUARD")
            self.assertIsNone(review("get", "first")["sessionId"])
            self.assertEqual(review("assign", "first")["sessionId"], "session-first")
            self.assertEqual(review("pass", "first")["status"], "passed")
            self.assertEqual(review("abort", "first")["error"]["code"], "REVIEW_RESERVATION_CHANGED")
            self.assertEqual(review("abort", "full")["status"], "aborted")
            with self.assertRaises((subprocess.CalledProcessError, subprocess.TimeoutExpired)):
                other.rpc("reviewReservation", self.request(taskId="crashed", action="crash"))
        finally:
            other.close()
        self.assertEqual(review("reserve", "retry")["status"], "pending")
        self.assertEqual(review("get", "crashed")["status"], "aborted")
        self.assertEqual(review("latest", "unused")["id"], "retry")
        self.assertEqual(review("pass", "crashed")["error"]["code"], "REVIEW_RESERVATION_CHANGED")
        self.assertEqual(review("assign", "retry")["status"], "pending")
        self.server.rpc("recoverQualityReservation", self.request(mode="verify"))
        self.assertEqual(review("pass", "retry")["error"]["code"], "STALE_REVIEW")
        self.assertEqual(review("abort", "retry")["status"], "aborted")
        self.assertEqual(review("get", "first")["status"], "passed")

    def test_schema_v6_to_v8_preserves_existing_records(self) -> None:
        self.server.rpc("createTask", self.request(taskId="v6-task"))
        self.write_drafts("v6-task", "# Spec\n", "# Plan\n")
        self.server.rpc("approve", self.request())
        self.server.rpc("recoverQualityReservation", self.request(mode="verify"))
        path = database_path(self.state, self.project)
        tables = ("metadata", "tasks", "active_task", "approval_revisions", "tdd_operations", "quality_runs")
        with sqlite_connection(path) as database:
            before = {table: database.execute(f"SELECT * FROM {table}").fetchall() for table in tables}
            database.execute("DROP TABLE acceptance_receipts")
            database.execute("DROP TABLE review_runs")
            database.execute("PRAGMA user_version = 6")
        self.server.rpc("storageInfo", self.request())
        with sqlite_connection(path) as database:
            self.assertEqual(database.execute("PRAGMA user_version").fetchone(), (11,))
            self.assertEqual(database.execute("SELECT count(*) FROM review_runs").fetchone(), (0,))
            self.assertEqual(before, {table: database.execute(f"SELECT * FROM {table}").fetchall() for table in tables})
            self.assertEqual(database.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_schema_v7_to_v8_preserves_review_history(self) -> None:
        self.server.rpc("createTask", self.request(taskId="v7-task"))
        self.write_drafts("v7-task", "# Spec\n", "# Plan\n")
        self.server.rpc("approve", self.request())
        self.server.rpc("recoverQualityReservation", self.request(mode="verify"))
        for action in ("reserve", "assign", "pass"):
            self.server.rpc("reviewReservation", self.request(taskId="v7-review", action=action))
        path = database_path(self.state, self.project)
        tables = ("metadata", "tasks", "active_task", "approval_revisions", "tdd_operations", "quality_runs", "review_runs")
        with sqlite_connection(path) as database:
            before = {table: database.execute(f"SELECT * FROM {table}").fetchall() for table in tables}
            database.execute("DROP TABLE acceptance_receipts")
            database.execute("PRAGMA user_version = 7")
        self.server.rpc("storageInfo", self.request())
        with sqlite_connection(path) as database:
            self.assertEqual(database.execute("PRAGMA user_version").fetchone(), (11,))
            self.assertEqual(database.execute("SELECT count(*) FROM acceptance_receipts").fetchone(), (0,))
            self.assertEqual(before, {table: database.execute(f"SELECT * FROM {table}").fetchall() for table in tables})
            self.assertEqual(database.execute("PRAGMA foreign_key_check").fetchall(), [])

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
        with sqlite_connection(foundation_a_db) as database:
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
        with sqlite_connection(foundation_a_db) as database:
            self.assertEqual(database.execute("PRAGMA user_version").fetchone(), (11,))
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
        with sqlite_connection(foundation_b_db) as database:
            database.execute("DROP TABLE acceptance_receipts")
            database.execute("DROP TABLE review_runs")
            database.execute("DROP TABLE tdd_operations")
            database.execute("DROP TABLE quality_runs")
            database.execute("PRAGMA user_version = 2")
        self.server.rpc(
            "storageInfo", self.request(stateRoot=str(foundation_b_state))
        )
        with sqlite_connection(foundation_b_db) as database:
            self.assertEqual(database.execute("PRAGMA user_version").fetchone(), (11,))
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
        with sqlite_connection(quality_db) as database:
            database.execute("DROP TABLE acceptance_receipts")
            database.execute("DROP TABLE review_runs")
            database.execute("DROP TABLE quality_runs")
            database.execute("PRAGMA user_version = 3")
        self.server.rpc("storageInfo", self.request(stateRoot=str(quality_state)))
        with sqlite_connection(quality_db) as database:
            self.assertEqual(database.execute("PRAGMA user_version").fetchone(), (11,))
            self.assertEqual(
                database.execute(
                    "SELECT name FROM sqlite_master WHERE type = 'table' "
                    "AND name = 'quality_runs'"
                ).fetchone(),
                ("quality_runs",),
            )
            self.assertEqual(
                {
                    row[1]
                    for row in database.execute("PRAGMA table_info(quality_runs)").fetchall()
                }
                & {"coverage_json", "crapper_json", "dryer_json", "mutation_json"},
                {"coverage_json", "crapper_json", "dryer_json", "mutation_json"},
            )

    def test_orphan_active_task_fails_closed(self) -> None:
        self.server.rpc("storageInfo", self.request())
        self.server.rpc("corruptActiveTask", self.request())

        result = self.server.rpc("storageInfo", self.request(captureErrors=True))

        self.assertEqual(result["error"]["code"], "INVALID_STATE")

    def test_schema_v4_to_v8_preserves_fast_quality_history(self) -> None:
        state = self.base / "schema-v4-state"
        self.server.rpc("storageInfo", self.request(stateRoot=str(state)))
        path = database_path(state, self.project)
        command = json.dumps([{
            "kind": "check", "tool": "probe", "command": ["probe"],
            "exitCode": 0, "signal": None, "termination": "exit",
            "outputSha256": "0" * 64, "outputExcerpt": "", "durationMs": 0,
        }])
        wheel = json.dumps({
            "applicable": None, "status": "not_run",
            "reason": "FAST does not run wheel verification",
        })
        with sqlite_connection(path) as database:
            database.executescript(
                """
                DROP TABLE acceptance_receipts;
                DROP TABLE review_runs;
                DROP INDEX quality_runs_history;
                DROP INDEX quality_runs_binding;
                DROP TABLE quality_runs;
                CREATE TABLE quality_runs (
                  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
                  id TEXT NOT NULL UNIQUE,
                  project_id TEXT NOT NULL,
                  task_id TEXT NOT NULL REFERENCES tasks(id),
                  approval_revision_id TEXT NOT NULL REFERENCES approval_revisions(id),
                  spec_sha256 TEXT NOT NULL CHECK (length(spec_sha256) = 64),
                  plan_sha256 TEXT NOT NULL CHECK (length(plan_sha256) = 64),
                  level TEXT NOT NULL CHECK (level = 'fast'),
                  owner_id TEXT NOT NULL,
                  owner_pid INTEGER NOT NULL CHECK (owner_pid > 0),
                  status TEXT NOT NULL CHECK (status IN ('pending', 'passed', 'failed', 'aborted')),
                  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
                  started_at TEXT NOT NULL,
                  completed_at TEXT,
                  commands_json TEXT NOT NULL,
                  sources_json TEXT NOT NULL,
                  tests_json TEXT NOT NULL,
                  wheel_json TEXT NOT NULL,
                  failure TEXT
                );
                CREATE INDEX quality_runs_history ON quality_runs(project_id, level, sequence);
                CREATE INDEX quality_runs_binding
                  ON quality_runs(project_id, task_id, approval_revision_id, level, fingerprint, sequence);
                INSERT INTO tasks(id, created_at, completed_at)
                  VALUES ('v4-task', '2026-11-23T00:00:00.000Z', NULL);
                INSERT INTO active_task(singleton, task_id) VALUES (1, 'v4-task');
                INSERT INTO approval_revisions(
                  id, task_id, sequence, spec_content, plan_content, spec_sha256, plan_sha256,
                  approved_at, owner_id, owner_pid, previous_revision_id, status
                ) VALUES (
                  'v4-approval', 'v4-task', 1, '# Spec', '# Plan',
                  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                  'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
                  '2026-11-23T00:00:00.000Z', 'owner', 1, NULL, 'current'
                );
                PRAGMA user_version = 4;
                """
            )
            database.execute(
                """INSERT INTO quality_runs(
                  id, project_id, task_id, approval_revision_id, spec_sha256, plan_sha256,
                  level, owner_id, owner_pid, status, fingerprint, started_at, completed_at,
                  commands_json, sources_json, tests_json, wheel_json, failure
                ) VALUES (?, ?, 'v4-task', 'v4-approval', ?, ?, 'fast', 'owner', 1,
                  'passed', ?, ?, ?, ?, ?, ?, ?, NULL)""",
                (
                    "v4-fast", project_id(self.project), "a" * 64, "b" * 64,
                    "f" * 64, "2026-11-23T00:00:00.000Z", "2026-11-23T00:00:01.000Z",
                    command, json.dumps(["sample.py"]), json.dumps(["tests/test_sample.py"]), wheel,
                ),
            )

        self.server.rpc("storageInfo", self.request(stateRoot=str(state)))

        with sqlite_connection(path) as database:
            self.assertEqual(database.execute("PRAGMA user_version").fetchone(), (11,))
            self.assertEqual(
                database.execute(
                    "SELECT id, level, status, coverage_json, crapper_json, dryer_json, mutation_json "
                    "FROM quality_runs"
                ).fetchone(),
                ("v4-fast", "fast", "passed", "null", "null", "null", "null"),
            )

    def test_schema_v5_to_v8_preserves_quality_history_and_adds_full(self) -> None:
        state = self.base / "schema-v5-state"
        request = self.request(stateRoot=str(state))
        self.server.rpc("createTask", {**request, "taskId": "v5-task"})
        self.write_drafts("v5-task", "# Spec\n", "# Plan\n")
        self.server.rpc("approve", request)
        recovered = self.server.rpc("recoverQualityReservation", request)
        path = database_path(state, self.project)
        with sqlite_connection(path) as database:
            database.execute("DROP TABLE acceptance_receipts")
            database.execute("DROP TABLE review_runs")
            database.execute("ALTER TABLE quality_runs DROP COLUMN mutation_json")
            database.execute("PRAGMA user_version = 5")

        self.server.rpc("storageInfo", request)

        with sqlite_connection(path) as database:
            self.assertEqual(database.execute("PRAGMA user_version").fetchone(), (11,))
            self.assertEqual(
                database.execute(
                    "SELECT id, level, status, mutation_json FROM quality_runs"
                ).fetchone(),
                (recovered["id"], "fast", "passed", "null"),
            )
            schema = database.execute(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'quality_runs'"
            ).fetchone()[0]
            self.assertIn("'full'", schema)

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
        (self.project / "test_feature.py").write_text(
            "import unittest\nclass Feature(unittest.TestCase):\n def test_behavior(self):\n"
            f"  self.assertTrue({exit_code == 0!r}, 'Missing behavior')\n", encoding="utf-8",
        )
        lines.append('exec /usr/bin/python3 "$@"')
        python.write_text("\n".join(lines) + "\n", encoding="utf-8")
        python.chmod(0o700)

    def test_completed_tdd_survives_stale_evidence_and_fresh_review(self) -> None:
        self.server.rpc("createTask", self.request(taskId="continuation"))
        self.write_drafts("continuation", "# Continuation spec", "# Native plan continuation")
        self.server.rpc("approve", self.request())
        prepared = os.environ.get("AGENTIC_EVIDENCE_PYTHON", str(ROOT / ".venv-dev/bin/python"))
        subprocess.run([prepared, "-m", "venv", "--without-pip", str(self.project / ".venv")], check=True)
        python = self.project / ".venv/bin/python"
        site = subprocess.check_output([str(python), "-c", "import site; print(site.getsitepackages()[0])"], text=True).strip()
        prepared_site = subprocess.check_output([prepared, "-c", "import site; print(site.getsitepackages()[0])"], text=True).strip()
        Path(site, "development-tools.pth").write_text(prepared_site + "\n")
        (self.project / "tests").mkdir()
        (self.project / "pytest.ini").write_text("[pytest]\naddopts = -s\n")
        source = self.project / "app.py"
        refresh_output = (
            "import sys\n"
            "print('FULL_REFRESH_STDOUT')\n"
            "print('FULL_REFRESH_STDERR' + 'x' * 6000, file=sys.stderr)\n"
        )
        source.write_text("VALUE = 0\n")
        (self.project / "tests/test_feature.py").write_text("import app\ndef test_behavior():\n assert app.VALUE == 1, 'Missing behavior'\n")
        command = ["python", "-m", "pytest", "tests/test_feature.py"]
        for stage in ("red", "green", "refactor"):
            if stage == "green":
                source.write_text("VALUE = 1  # implemented\n")
            for scope in ("regression", "feature"):
                self.server.rpc("recordTdd", self.request(cycleId="native-command", stage=stage, scope=scope, command=command))
        path = database_path(self.state, self.project)
        with sqlite_connection(path) as database:
            before = database.execute("SELECT * FROM tdd_operations ORDER BY sequence").fetchall()
        def lifecycle(action: str, **extra):
            return self.server.rpc("reviewLifecycle", self.request(action=action, **extra))
        def assert_minimal_refresh(database, status):
            raw = database.execute("SELECT document FROM current_checks ORDER BY sequence DESC LIMIT 1").fetchone()[0]
            self.assertNotIn("FULL_REFRESH_STDOUT", raw)
            self.assertNotIn("FULL_REFRESH_STDERR", raw)
            check = json.loads(raw)
            self.assertEqual(check["status"], status)
            result = check["result"]
            self.assertNotIn("stdout", result)
            self.assertNotIn("stderr", result)
            self.assertRegex(result["outputSha256"], r"^[0-9a-f]{64}$")
            self.assertIn("x" * 100, result["outputExcerpt"])
            self.assertLessEqual(len(result["outputExcerpt"]), 4000)
            self.assertEqual(result["testEvidence"]["binding"], check["binding"])

        self.assertEqual(len(lifecycle("current-ready")), 1)
        with sqlite_connection(path) as database:
            database.execute("DROP TABLE current_checks")
            database.execute("PRAGMA user_version = 9")
        self.assertEqual(len(lifecycle("current-ready")), 1)
        with sqlite_connection(path) as database:
            self.assertEqual(database.execute("PRAGMA user_version").fetchone(), (11,))
            self.assertEqual(database.execute("SELECT * FROM tdd_operations ORDER BY sequence").fetchall(), before)
        source.write_text(refresh_output + "VALUE = 1  # lint/review fix\n")
        self.assertEqual(lifecycle("current-ready", captureErrors=True)["error"]["code"], "CURRENT_CHECK_REQUIRED")
        self.assertEqual(len(lifecycle("refresh")), 1)
        with sqlite_connection(path) as database:
            self.assertEqual(database.execute("SELECT * FROM tdd_operations ORDER BY sequence").fetchall(), before)
            self.assertEqual(database.execute("SELECT count(*) FROM current_checks").fetchone(), (1,))
            assert_minimal_refresh(database, "passed")
        # Live and uncertain same-boot owners block; previous-boot owners recover transactionally.
        with sqlite_connection(path) as database:
            document = json.loads(database.execute("SELECT document FROM current_checks").fetchone()[0])
            document.update(status="pending", result=None, failure=None)
            document["binding"]["runId"] = "interrupted-refresh"
            database.execute("INSERT INTO current_checks(id, task_id, approval_revision_id, document, environment_state) SELECT ?, task_id, approval_revision_id, ?, environment_state FROM current_checks LIMIT 1", ("interrupted-refresh", json.dumps(document)))
        self.assertEqual(lifecycle("refresh", captureErrors=True)["error"]["code"], "CURRENT_CHECK_PENDING")
        document["ownerPid"] = 2147483647
        with sqlite_connection(path) as database:
            database.execute("UPDATE current_checks SET document = ? WHERE id = ?", (json.dumps(document), "interrupted-refresh"))
        self.assertEqual(lifecycle("refresh", captureErrors=True)["error"]["code"], "CURRENT_CHECK_PENDING")
        fields = document["ownerId"].split(":")
        fields[1] = "00000000-0000-0000-0000-000000000000"
        document["ownerId"] = ":".join(fields)
        with sqlite_connection(path) as database:
            database.execute("UPDATE current_checks SET document = ? WHERE id = ?", (json.dumps(document), "interrupted-refresh"))
        lifecycle("refresh")
        with sqlite_connection(path) as database:
            self.assertEqual(json.loads(database.execute("SELECT document FROM current_checks WHERE id = ?", ("interrupted-refresh",)).fetchone()[0])["status"], "failed")
        # Fresh OpenCode process consumes persisted history and current proof without rerunning tests.
        self.server.close()
        self.server = OpenCodeServer(self.project)
        self.assertEqual(len(lifecycle("current-ready")), 1)
        lifecycle("refresh")
        with sqlite_connection(path) as database:
            self.assertEqual(database.execute("SELECT count(*) FROM current_checks").fetchone(), (3,))
            # Explicit Environment Revision invalidates current proof, not historical TDD.
            database.execute("INSERT INTO metadata(key, value) VALUES ('environment_revision', ?)", ("11111111-1111-4111-8111-111111111111",))
        self.assertEqual(lifecycle("current-ready", captureErrors=True)["error"]["code"], "CURRENT_CHECK_REQUIRED")
        lifecycle("refresh")
        source.write_text(refresh_output + "VALUE = 0  # refresh must fail\n")
        self.assertIn("error", lifecycle("refresh", captureErrors=True))
        self.assertEqual(lifecycle("current-ready", captureErrors=True)["error"]["code"], "CURRENT_CHECK_REQUIRED")
        with sqlite_connection(path) as database:
            self.assertEqual(database.execute("SELECT * FROM tdd_operations ORDER BY sequence").fetchall(), before)
            assert_minimal_refresh(database, "failed")
        self.write_drafts("continuation", "# Replacement spec", "# Native plan replacement")
        self.server.rpc("approve", self.request(replace=True))
        self.assertEqual(lifecycle("historical", captureErrors=True)["error"]["code"], "TDD_INCOMPLETE")

    def test_tdd_concurrency_recovery_and_approval_revision_binding(self) -> None:
        self._prepare_tdd()
        self._write_test_backend(1, delay=0.4)
        second = OpenCodeServer(self.project)
        try:
            request = self.request(
                cycleId="duplicate", stage="red", scope="feature", captureErrors=True,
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
        blocked = self.server.rpc("recordTdd", self.request(cycleId="recovered", stage="red", scope="feature", captureErrors=True))
        self.assertEqual(blocked["error"]["code"], "TDD_IN_PROGRESS")
        self._previous_boot_pending("tdd_operations")
        recovered = self.server.rpc(
            "recordTdd",
            self.request(
                cycleId="recovered", stage="red", scope="feature",
            ),
        )
        self.assertEqual(recovered["status"], "completed")
        with sqlite_connection(database_path(self.state, self.project)) as database:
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
        self.assertEqual(json.loads(evidence[3])[-2:], ["unittest", "discover"])
        self.assertEqual(evidence[4], 1)
        self.assertRegex(evidence[5], r"^[0-9a-f]{64}$")
        self.assertIn("Missing behavior", evidence[6])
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
                    cycleId="approval-switch", stage="red", scope="feature", captureErrors=True,
                ),
            )
            self._wait_for_tdd_reservation("approval-switch")
            replacement = self.server.rpc("approve", self.request(replace=True))
            switched = recording.result()
        self.assertEqual(switched["error"]["code"], "TDD_APPROVAL_CHANGED")
        self.assertNotEqual(replacement["revisionId"], old_revision)
        with sqlite_connection(database_path(self.state, self.project)) as database:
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

    def test_structured_tdd_persistence_and_legacy_rejection(self) -> None:
        self._prepare_tdd()
        recorded = self.server.rpc("recordTdd", self.request(cycleId="duplicate", stage="red"))
        path = database_path(self.state, self.project)
        with sqlite_connection(path) as database:
            row = database.execute("SELECT test_evidence_json, expected_test_id FROM tdd_operations WHERE id = ?", (recorded["id"],)).fetchone()
        evidence = json.loads(row[0])
        self.assertEqual(evidence["report"]["version"], 1)
        self.assertEqual(row[1], "test_feature.Feature.test_behavior")
        self.assertEqual(evidence["binding"]["runId"], recorded["id"])
        self.assertIn("agentic_test.py", " ".join(evidence["executedCommand"]))
        (self.project / "later.py").write_text("VALUE = 2\n", encoding="utf-8")
        history = self.server.rpc("tddHistory", self.request())
        self.assertEqual(history[0]["status"], "completed")
        for corrupted in (None, "{}", row[0].replace('Missing behavior', 'wrong message')):
            with sqlite_connection(path) as database:
                database.execute("UPDATE tdd_operations SET test_evidence_json = ? WHERE id = ?", (corrupted, recorded["id"]))
            rejected = self.server.rpc("tddHistory", self.request(captureErrors=True))
            self.assertEqual(rejected["error"]["code"], "INVALID_TDD_EVIDENCE")
        with sqlite_connection(path) as database:
            database.execute("UPDATE tdd_operations SET test_evidence_json = ? WHERE id = ?", (row[0], recorded["id"]))

    def test_tdd_timeout_cancellation_task_switch_and_process_tree_cleanup(self) -> None:
        self._prepare_tdd("interruptions")
        child_pid = self.base / "tdd-child.pid"
        self._write_test_backend(0, child_pid=child_pid)
        timed_out = self.server.rpc(
            "recordTdd",
            self.request(
                cycleId="timeout", stage="red", scope="feature", timeoutMs=80, captureErrors=True,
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
                cycleId="cancelled", stage="red", scope="feature", mode="cancel", captureErrors=True,
            ),
        )
        self.assertEqual(cancelled["error"]["code"], "TDD_RED_UNTRUSTWORTHY_RESULT")
        with sqlite_connection(database_path(self.state, self.project)) as database:
            self.assertEqual(
                database.execute(
                    "SELECT cycle_id, status FROM tdd_operations "
                    "WHERE cycle_id IN ('timeout', 'cancelled') ORDER BY cycle_id"
                ).fetchall(),
                [("cancelled", "aborted"), ("timeout", "aborted")],
            )

        pre_cancelled = self.server.rpc(
            "recordTdd",
            self.request(
                cycleId="pre-cancelled", stage="red", scope="feature", mode="pre-cancel",
                timeoutMs=500, captureErrors=True,
            ),
        )
        self.assertEqual(pre_cancelled["error"]["code"], "TDD_RED_UNTRUSTWORTHY_RESULT")
        self.assertEqual(pre_cancelled["error"]["details"]["termination"], "cancelled")

        self._write_test_backend(1, delay=0.3)
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            recording = pool.submit(
                self.server.rpc,
                "recordTdd",
                self.request(
                    cycleId="task-switch", stage="red", scope="feature", captureErrors=True,
                ),
            )
            self._wait_for_tdd_reservation("task-switch")
            self.server.rpc("createTask", self.request(taskId="other-task"))
            switched = recording.result()
        self.assertEqual(switched["error"]["code"], "TDD_TASK_CHANGED")
        with sqlite_connection(database_path(self.state, self.project)) as database:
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
        (self.project / ".gitignore").write_text("unittest.py\n", encoding="utf-8")
        shadow = self.project / "unittest.py"
        shadow.write_text("raise AssertionError('ignored unittest module')\n", encoding="utf-8")
        ignored = self.server.rpc(
            "recordTdd",
            self.request(
                cycleId="ignored-tool-module", stage="red", scope="feature", command=command,
                captureErrors=True,
            ),
        )
        self.assertEqual(ignored["error"]["code"], "PYTHON_INPUT_OUTSIDE_INVENTORY")
        shadow.unlink()
        rejected = self.server.rpc(
            "recordTdd",
            self.request(
                cycleId="import-error", stage="red", scope="feature", command=command,
                captureErrors=True,
            ),
        )
        self.assertEqual(rejected["error"]["code"], "INVALID_TEST_EVIDENCE")
        with sqlite_connection(database_path(self.state, self.project)) as database:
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
                cycleId="assertion-failure", stage="red", scope="feature", command=command,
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
                command=[str(fake_uv), "run", "--locked", "pytest"],
                captureErrors=True,
            ),
        )
        self.assertEqual(denied["error"]["code"], "TDD_COMMAND_DENIED")
        with sqlite_connection(database_path(self.state, self.project)) as database:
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
                with sqlite_connection(database_path_value) as database:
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

    def test_native_design_requires_model_and_creates_only_drafts(self) -> None:
        model = ReviewModelServer()
        self.addCleanup(model.close)
        model.mode = "design"
        for configured in (False, True):
            with self.subTest(configured=configured):
                config = model.config()
                if configured:
                    config["agents"]["architect"] = {"model": "review-fixture/review-fixture"}
                    config["agents"]["developer"] = {"model": "review-fixture/design-fixture#budget"}
                    config["providers"]["review-fixture"]["models"]["design-fixture"] = {
                        **config["providers"]["review-fixture"]["models"]["review-fixture"],
                        "name": "Design Validator fixture",
                        "variants": [{"id": "budget", "body": {"temperature": 0.123}}],
                    }
                production = OpenCodeServer(
                    self.project, plugins=[ROOT], expected_plugin="agentic-kit.workflow.v0.9",
                    extra_config=config,
                    extra_environment={"AGENTIC_TEST_MODEL_KEY": "local-fixture-not-a-real-key"},
                )
                try:
                    created = production.request("session.create", "--data", json.dumps({
                        "location": {"directory": str(self.project)}, "agent": "build",
                    }))
                    session_id = created.get("data", created)["id"]

                    def command(name, text=""):
                        if name == "approve":
                            return production.confirm_approval(session_id, text)
                        return production.request("session.command", "--param", f"sessionID={session_id}",
                                                  "--data", json.dumps({"name": name, "text": text}))

                    def session():
                        result = production.request("session.get", "--param", f"sessionID={session_id}")
                        return result.get("data", result)

                    def messages():
                        result = production.request("session.inbox.list", "--param", f"sessionID={session_id}")
                        return json.dumps(result, ensure_ascii=False)

                    command("task", "status")
                    db = database_path(production.state_home / "opencode-agentic-kit" / "v0.9", self.project)
                    if not configured:
                        with self.assertRaises(subprocess.CalledProcessError) as error:
                            command("design", "Add a feature")
                        self.assertIn("MODEL_NOT_CONFIGURED", str(error.exception.stderr))
                        self.assertIn("agents.architect.model", str(error.exception.stderr))
                        with sqlite_connection(db) as database:
                            self.assertEqual(database.execute("SELECT COUNT(*) FROM tasks").fetchone(), (0,))
                        self.assertEqual(session()["agent"], "build")
                        command("task", "new manual")
                        command("task", "use manual")
                        self.assertIn("DESIGN CONTEXT UNAVAILABLE", messages())
                        self.assertIn("agents.architect.model", messages())
                        self.assertEqual(session()["agent"], "build")
                        self.assertFalse(model.design_requests)
                        continue

                    command("design", "Add a feature")
                    production.request("experimental.session.wait", "--param", f"sessionID={session_id}", timeout=45)
                    selected = session()
                    self.assertEqual(selected["agent"], "architect")
                    self.assertEqual(selected["model"]["id"], "review-fixture")
                    self.assertEqual(selected["model"]["providerID"], "review-fixture")
                    self.assertEqual(selected["outcome"], "succeeded")
                    self.assertTrue(model.design_requests)
                    self.assertIn("Add a feature", json.dumps(model.design_requests[0]))
                    # Verify instructions actually reach the provider, not just agent.list.
                    for body in model.design_requests:
                        instructions = "\n".join(
                            message["content"] for message in body["messages"]
                            if message.get("role") in ("system", "developer")
                        )
                        for requirement in (
                            "require assertion failures and no test errors",
                            "Never plan an unhandled import",
                            "human-confirmed /env prepare before TDD",
                            "mandatory FAST, VERIFY and FULL Quality Gates",
                            "Distinguish runtime dependencies from development tools",
                            "Resolve material unanswered questions",
                            "Contract First",
                            "SOLID, DRY, KISS, YAGNI",
                            "Prefer cohesive object-oriented designs",
                            "AC[1-9][0-9]{0,3}",
                            "case-sensitive literal substring",
                            "call-phase AssertionError",
                            "load and follow the original ub-mode skill",
                            "Do not load ub-mode yourself",
                            "Mandatory Architect self-review",
                            "After a second REJECT",
                            "advisory observations",
                        ):
                            self.assertIn(requirement, instructions)
                        example = json.loads(instructions.split("```agentic-plan\n", 1)[1].split("\n```", 1)[0])
                        self.assertEqual(example["qualityGates"], ["FAST", "VERIFY", "FULL"])
                        self.assertEqual(example["stages"], {
                            "red": {"feature": 1, "regression": 1},
                            "green": {"feature": 0, "regression": 0},
                            "refactor": {"feature": 0, "regression": 0},
                        })
                        cycle, = example["cycles"]
                        self.assertEqual(cycle["criteria"], ["AC1"])
                        self.assertEqual(cycle["expectedRed"], {
                            "testId": "tests/test_feature.py::test_behavior",
                            "reason": "Expected behavior is missing",
                        })
                        tools = {tool["function"]["name"] for tool in body["tools"]}
                        self.assertNotIn("skill", tools)
                        self.assertNotIn("bash", tools)
                        self.assertNotIn("task", tools)
                    for document in ("spec", "plan"):
                        draft = self.project / ".agentic" / "tasks" / "task-1" / "drafts" / f"{document}.md"
                        self.assertTrue(draft.exists(), [
                            message for body in model.design_requests for message in body["messages"]
                            if message["role"] == "tool"
                        ])
                        self.assertIn("**Статус:** DRAFT", draft.read_text(encoding="utf-8"))
                    self.assertFalse((self.project / "specs/tasks/task-1/approved.md").exists())
                    self.assertFalse((self.project / "plans/tasks/task-1/approved.md").exists())
                    command("task", "status")
                    self.assertIn("DRAFTS AWAIT DESIGN VALIDATION", messages())
                    command("task", "list")
                    self.assertIn("TASKS\\n- task-1 (active) — OPEN · unapproved", messages())
                    self.assertIn("DRAFTS AWAIT DESIGN VALIDATION", messages())
                    command("task", "new another")
                    self.assertIn("DESIGN INCOMPLETE", messages())
                    command("task", "use task-1")
                    command("task", "status")
                    self.assertIn("DRAFTS AWAIT DESIGN VALIDATION", messages())
                    with sqlite_connection(db) as database:
                        self.assertEqual(database.execute("SELECT COUNT(*) FROM tasks").fetchone(), (2,))
                        self.assertEqual(database.execute("SELECT COUNT(*) FROM approval_revisions").fetchone(), (0,))
                    # The same deterministic validator must block both the readiness hint and approval.
                    plan_path = self.project / ".agentic/tasks/task-1/drafts/plan.md"
                    valid_plan = plan_path.read_text(encoding="utf-8")
                    plan_path.write_text("# Incomplete plan\n\n**Статус:** DRAFT\n", encoding="utf-8")
                    command("task", "status")
                    self.assertIn("DESIGN_PLAN_BLOCK", messages())
                    with self.assertRaises(subprocess.CalledProcessError) as error:
                        command("approve")
                    self.assertIn("DESIGN_PLAN_BLOCK", str(error.exception.stderr))
                    with sqlite_connection(db) as database:
                        self.assertEqual(database.execute("SELECT COUNT(*) FROM approval_revisions").fetchone(), (0,))
                    self.assertFalse((self.project / "specs/tasks/task-1/approved.md").exists())
                    plan_path.write_text(valid_plan, encoding="utf-8")
                    self.assertFalse(model.validation_requests)
                    with self.assertRaises(subprocess.CalledProcessError) as error:
                        command("approve")
                    self.assertIn("DESIGN_VALIDATION_REQUIRED", str(error.exception.stderr))
                    def speak(text, **options):
                        production.request("session.prompt", "--param", f"sessionID={session_id}",
                                           "--data", json.dumps({"text": text, **options}))
                        production.request("experimental.session.wait", "--param", f"sessionID={session_id}", timeout=45)

                    model.mode = "idle"
                    command("task", "use another")
                    speak("Previous task user text")
                    command("task", "use task-1")
                    command("design", "This fixture requires a visible behavior")
                    production.request("experimental.session.wait", "--param", f"sessionID={session_id}", timeout=45)
                    speak("x" * 9000)
                    speak("First clarification", files=[{
                        "uri": "data:text/plain;base64,QXR0YWNobWVudCBzZW50aW5lbA==", "name": "requirements.txt",
                    }])
                    production.request("session.synthetic", "--param", f"sessionID={session_id}",
                                       "--data", json.dumps({"text": "Synthetic text", "resume": False}))
                    model.mode = "submit"
                    model.validation_summary = "Advisory: The visible behavior may need a human decision."
                    speak("Later clarification takes precedence")
                    self.assertTrue(model.validation_requests, production._server_output()[-4000:])
                    for body in model.requests:
                        messages_sent = json.dumps(body.get("messages", []))
                        self.assertNotIn("DESIGN: command accepted", messages_sent)
                        self.assertNotIn("DESIGN: starting independent Design Validator", messages_sent)
                    for body in model.validation_requests:
                        self.assertEqual(body["model"], "design-fixture")
                        self.assertEqual(body["temperature"], 0.123)
                        payload, = [json.loads(message["content"]) for message in body["messages"]
                                    if message["role"] == "user"]
                        self.assertEqual(payload, {
                            "spec": (plan_path.parent / "spec.md").read_text(encoding="utf-8"),
                            "plan": valid_plan,
                            "requirements": "This fixture requires a visible behavior",
                            "clarifications": ["First clarification", "Later clarification takes precedence"],
                            "clarificationsTruncated": True,
                        })
                        self.assertEqual({tool["function"]["name"] for tool in body["tools"]}, {"agentic_design_result"})
                        instructions = " ".join(str(message.get("content", "")) for message in body["messages"]
                                                if message["role"] in ("system", "developer"))
                        self.assertIn("independent Semantic Design Validator", instructions)
                        self.assertIn("Later explicit user clarifications take precedence", instructions)
                        self.assertIn("Do not reject an otherwise valid and internally consistent design", instructions)
                        self.assertNotIn("You are the Developer", instructions)
                        self.assertNotIn("You are the independent Reviewer", instructions)
                    with sqlite_connection(db) as database:
                        self.assertEqual(database.execute("SELECT COUNT(*) FROM approval_revisions").fetchone(), (0,))
                        receipt = database.execute("SELECT result, model, validator_session_id, binding FROM design_validations").fetchone()
                        self.assertIsNotNone(receipt, production._server_output()[-4000:])
                        self.assertIsNotNone(receipt[0], production._server_output()[-4000:])
                        self.assertEqual(json.loads(receipt[0])["verdict"], "pass")
                        self.assertEqual(json.loads(receipt[0])["summary"], model.validation_summary)
                        self.assertEqual(json.loads(receipt[1])["variant"], "budget")
                        self.assertNotEqual(receipt[2], session_id)
                        binding = json.loads(receipt[3])
                        self.assertNotEqual(binding["draftSpecSha256"], binding["specSha256"])
                    validator = production.request("session.get", "--param", f"sessionID={receipt[2]}")
                    validator = validator.get("data", validator)
                    self.assertEqual(validator["permissions"], [
                        {"action": "*", "resource": "*", "effect": "deny"},
                        {"action": "agentic_design_result", "resource": "*", "effect": "allow"},
                    ])
                    self.assertNotIn("parentID", validator)
                    fork = production.request("session.fork", "--param", f"sessionID={receipt[2]}",
                                              "--data", "{}")
                    fork_id = fork.get("data", fork)["id"]
                    for target in (receipt[2], fork_id):
                        with self.assertRaises(subprocess.CalledProcessError) as denied:
                            production.request("session.prompt", "--param", f"sessionID={target}",
                                               "--data", json.dumps({"text": "Untrusted input"}))
                        self.assertIn("Design Validator session", denied.exception.stderr)
                    for name in ("design", "task", "approve"):
                        with self.assertRaises(subprocess.CalledProcessError) as denied:
                            production.request("session.command", "--param", f"sessionID={receipt[2]}",
                                               "--data", json.dumps({"name": name, "text": ""}))
                        self.assertIn("Workflow commands are unavailable", denied.exception.stderr)
                    command("task", "status")
                    self.assertIn(model.validation_summary, messages())
                    validation_count = len(model.validation_requests)
                    speak("Reuse the current validation")
                    self.assertEqual(len(model.validation_requests), validation_count)
                    transcript = production.request("session.context", "--param", f"sessionID={session_id}")
                    assistant = [message for message in transcript.get("data", transcript) if message["type"] == "assistant"]
                    self.assertIn(model.validation_summary, json.dumps(assistant[-2:]))
                    # A native permission reply is required even while Architect is selected.
                    command("approve")
                    self.assertEqual(session()["agent"], "architect")
                    for directory in ("specs", "plans"):
                        published = self.project / directory / "tasks/task-1/approved.md"
                        self.assertIn("**Статус:** APPROVED", published.read_text(encoding="utf-8"))
                    with sqlite_connection(db) as database:
                        self.assertEqual(database.execute("SELECT COUNT(*) FROM approval_revisions").fetchone(), (1,))
                    pending = production.request("session.permission.list", "--param", f"sessionID={session_id}")
                    self.assertFalse(any(entry.get("action") == "agentic.approve" for entry in pending.get("data", pending)))
                    command("approve")
                    with sqlite_connection(db) as database:
                        self.assertEqual(database.execute("SELECT COUNT(*) FROM approval_revisions").fetchone(), (1,))
                    plan_path.write_text(valid_plan + "\nRevised Design Plan.\n", encoding="utf-8")
                    with self.assertRaises(subprocess.CalledProcessError) as error:
                        command("approve", "--replace")
                    self.assertIn("DESIGN_VALIDATION_REQUIRED", error.exception.stderr)
                    command("design", "Validate the revised plan")
                    production.request("experimental.session.wait", "--param", f"sessionID={session_id}", timeout=45)
                    command("approve", "--replace")
                    with sqlite_connection(db) as database:
                        self.assertEqual(
                            database.execute("SELECT status FROM approval_revisions ORDER BY sequence").fetchall(),
                            [("superseded",), ("current",)],
                        )
                finally:
                    production.close()

    def test_native_gpt_patch_checks_all_hunks_before_preparation(self) -> None:
        model = ReviewModelServer()
        self.addCleanup(model.close)
        gpt = "gpt-6.2-sol"
        config = model.config(gpt)
        for role in ("architect", "developer"):
            config["agents"][role] = {"model": f"review-fixture/{gpt}"}
        production = OpenCodeServer(
            self.project, plugins=[ROOT], expected_plugin="agentic-kit.workflow.v0.9",
            extra_config=config, extra_environment={"AGENTIC_TEST_MODEL_KEY": "local-fixture-not-a-real-key"},
        )
        self.addCleanup(production.close)

        def create(agent):
            result = production.request("session.create", "--data", json.dumps({
                "location": {"directory": str(self.project)}, "agent": agent,
                "permissions": [{"action": "*", "resource": "*", "effect": "allow"}],
            }))
            return result.get("data", result)["id"]

        def request(operation, data=None, *, session=None):
            args = ("--data", json.dumps(data)) if data is not None else ()
            return production.request(operation, "--param", f"sessionID={session or session_id}", *args, timeout=45)

        def probe(*hunks, session=None):
            model.mode = "probe"
            model.probe_requests.clear()
            model.probe = ("patch", {"patchText": "\n".join(("*** Begin Patch", *hunks, "*** End Patch"))})
            request("session.prompt", {"text": "Prepare the Design drafts."}, session=session)
            request("experimental.session.wait", session=session)
            self.assertTrue(model.probe_requests, production._server_output()[-4000:])
            offered = {tool["function"]["name"] for tool in model.probe_requests[0]["tools"]}
            outputs = [message["content"] for body in model.probe_requests for message in body["messages"]
                       if message["role"] == "tool"]
            return offered, json.dumps(outputs)

        def add(path, content):
            return "\n".join((f"*** Add File: {path}", *("+" + line for line in content.splitlines())))

        def update(path, old, new, *, destination=None):
            header = f"*** Update File: {path}"
            if destination is not None:
                header += f"\n*** Move to: {destination}"
            return f"{header}\n@@\n-{old}\n+{new}"

        session_id = create("build")
        model.mode = "idle"
        request("session.command", {"name": "design", "text": "Design a visible feature."})
        request("experimental.session.wait")
        drafts = Path(".agentic/tasks/task-1/drafts")
        spec, plan = drafts / "spec.md", drafts / "plan.md"
        spec_path, plan_path = self.project / spec, self.project / plan
        original_spec = design_spec("# Initial spec")
        original_plan = design_plan("# Initial plan")
        offered, output = probe(add(spec, original_spec), add(plan_path, original_plan))
        self.assertEqual(model.probe_requests[0]["model"], gpt)
        self.assertIn("patch", offered)
        self.assertFalse({"write", "edit"} & offered, offered)
        self.assertIn("Success. Updated the following files", output)
        self.assertEqual(spec_path.read_text(), original_spec)
        self.assertEqual(plan_path.read_text(), original_plan)

        _, output = probe(update(spec, "# Initial spec", "# Updated spec"),
                          update(plan, "# Initial plan", "# Updated plan"))
        self.assertIn("Success. Updated the following files", output)
        updated_spec = original_spec.replace("# Initial spec", "# Updated spec")
        updated_plan = original_plan.replace("# Initial plan", "# Updated plan")
        self.assertEqual(spec_path.read_text(), updated_spec)
        self.assertEqual(plan_path.read_text(), updated_plan)

        request("session.command", {"name": "task", "text": "new other"})
        forbidden_paths = [
            Path("src/app.ts"), Path("tests/test_app.py"), Path(".env.local"),
            Path("specs/tasks/task-1/approved.md"), Path("plans/tasks/task-1/approved.md"),
            Path(".agentic/tasks/other/drafts/spec.md"), self.base / "outside.md",
        ]
        for target in forbidden_paths:
            path = self.project / target
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("Fixture original\n")
        allowed = update(spec, "# Updated spec", "# Unexpected change")
        forbidden = [
            update(".env.local", "Missing context", "Unexpected change"),
            "*** Delete File: .env.local",
            *(add(target, "Unexpected change") for target in forbidden_paths),
            "*** Delete File: " + str(plan),
            update(plan, "# Updated plan", "# Moved plan", destination="src/app.ts"),
            update(plan, "# Updated plan", "# Moved plan", destination=spec),
            update("src/app.ts", "Fixture original", "Moved source", destination=plan),
        ]
        for hunk in forbidden:
            with self.subTest(hunk=hunk):
                _, output = probe(allowed, hunk)
                self.assertIn("Patch is not permitted in this Design session", output)
                self.assertEqual(spec_path.read_text(), updated_spec)
                self.assertEqual(plan_path.read_text(), updated_plan)
                for target in forbidden_paths:
                    self.assertEqual((self.project / target).read_text(), "Fixture original\n")

        # Probe both link types at an otherwise authorized path.
        source = self.project / ".env.local"
        for make_link in (plan_path.symlink_to, plan_path.hardlink_to):
            plan_path.unlink()
            make_link(source)
            _, output = probe(allowed, update(plan, "Missing context", "Unexpected change"))
            self.assertIn("Patch is not permitted in this Design session", output)
            self.assertEqual(spec_path.read_text(), updated_spec)
            self.assertEqual(source.read_text(), "Fixture original\n")
        plan_path.unlink()
        plan_path.write_text(updated_plan)

        for role in ("architect", "developer"):
            with self.subTest(role=role):
                offered, output = probe(allowed, session=create(role))
                if role == "architect":
                    self.assertIn("Patch is not permitted in this Design session", output)
                else:
                    self.assertNotIn("patch", offered)
                    self.assertNotIn("Success. Updated the following files", output)
                self.assertEqual(spec_path.read_text(), updated_spec)

        request("session.command", {"name": "task", "text": "use task-1"})
        model.mode = "submit"
        request("session.prompt", {"text": "Submit the prepared drafts for validation."})
        request("experimental.session.wait")
        self.assertTrue(model.validation_requests, production._server_output()[-4000:])
        for body in model.validation_requests:
            self.assertEqual(body["model"], gpt)
            self.assertEqual({tool["function"]["name"] for tool in body["tools"]}, {"agentic_design_result"})
            self.assertIn("# Updated spec", json.dumps(body["messages"]))
            self.assertIn("# Updated plan", json.dumps(body["messages"]))
        db = database_path(production.state_home / "opencode-agentic-kit" / "v0.9", self.project)
        with sqlite_connection(db) as database:
            results = [json.loads(result) for result, in database.execute("SELECT result FROM design_validations")]
        self.assertEqual(results, [{"verdict": "pass", "summary": model.validation_summary, "findings": []}])

        request("session.command", {"name": "task", "text": "use other"})
        _, output = probe(allowed)
        self.assertIn("Patch is not permitted in this Design session", output)
        self.assertEqual(spec_path.read_text(), updated_spec)

    def test_native_design_validation_verdicts_turn_limits_and_restart(self) -> None:
        model = ReviewModelServer()
        self.addCleanup(model.close)
        config = model.config()
        config["agents"]["architect"] = {"model": "review-fixture/review-fixture"}
        config["agents"]["developer"] = {"model": "review-fixture/review-fixture#developer"}
        validator_options = {"agentic-design-validator": "review-fixture/validator-fixture#validator"}
        models = config["providers"]["review-fixture"]["models"]
        models["review-fixture"]["variants"] = [{"id": "developer", "body": {"temperature": 0.234}}]
        models["validator-fixture"] = {
            **models["review-fixture"],
            "variants": [{"id": "validator", "body": {"temperature": 0.456}}],
        }
        validator_model = {"providerID": "review-fixture", "id": "validator-fixture", "variant": "validator"}
        env = {"AGENTIC_TEST_MODEL_KEY": "local-fixture-not-a-real-key", "AGENTIC_STATE_ROOT": str(self.state)}
        db = database_path(self.state, self.project)
        (self.project / "AGENTS.md").write_text("WORKTREE_INSTRUCTIONS_SENTINEL", encoding="utf-8")

        def open_server(options=None):
            server = OpenCodeServer(self.project, expected_plugin="agentic-kit.workflow.v0.9",
                extra_config={
                    **config,
                    "plugins": [{"package": str(ROOT), "options": options or {}}, str(PLUGIN)],
                }, extra_environment=env)
            self.addCleanup(server.close)
            return server

        def create(agent="build"):
            result = production.request("session.create", "--data", json.dumps({
                "location": {"directory": str(self.project)}, "agent": agent,
            }))
            return result.get("data", result)["id"]

        def session(operation, data=None, target=None):
            arguments = ("--data", json.dumps(data)) if data is not None else ()
            return production.request(operation, "--param", f"sessionID={target or session_id}", *arguments, timeout=45)

        def command(name, text="", target=None):
            if name == "approve":
                return production.confirm_approval(target or session_id, text)
            return session("session.command", {"name": name, "text": text}, target)

        def submit(text):
            session("session.prompt", {"text": text})
            session("experimental.session.wait")

        def results():
            with sqlite_connection(db) as database:
                return [json.loads(result)["verdict"] if result else None
                        for (result,) in database.execute("SELECT result FROM design_validations ORDER BY sequence")]

        def blocked(text=""):
            with self.assertRaises(subprocess.CalledProcessError) as error:
                command("approve", text)
            self.assertIn("DESIGN_VALIDATION_REQUIRED", error.exception.stderr)

        production = open_server(validator_options)
        session_id = create()
        command("task", "new design-check")
        command("task", "use design-check")
        draft = self.project / ".agentic/tasks/design-check/drafts/spec.md"
        plan = draft.with_name("plan.md")
        self.write_drafts("design-check", "# Spec", "# Plan")
        model.mode = "submit"
        model.architect_submissions = 3
        for actor in ("developer", "reviewer", "architect", "build"):
            other = create(actor)
            for action in ("agentic_design_submit", "agentic_design_result"):
                outcome = production.rpc("rolePermission", self.request(
                    sessionID=other, action=action, resources=["*"], captureErrors=True,
                ))
                self.assertIn("error", outcome)

        full_plan = plan.read_text()
        plan.write_text("# Incomplete plan\n\n**Статус:** DRAFT\n", encoding="utf-8")
        submit("Check an invalid draft")
        self.assertFalse(model.validation_requests)
        self.assertEqual(results(), [])
        plan.write_text(full_plan)

        model.validation_verdict = "reject"
        submit("Reject unchanged submissions")
        self.assertEqual(results(), ["reject"])
        messages = session("session.context")["data"]
        self.assertTrue(any(
            "DESIGN VALIDATION: REJECT\nDesign Validator model: review-fixture/validator-fixture · Effort: validator"
            in item.get("description", "") for item in messages
        ), messages)
        for body in model.validation_requests:
            self.assertEqual(body["model"], "validator-fixture")
            self.assertEqual(body["temperature"], 0.456)
            self.assertIn("Use the user's language for natural-language messages", json.dumps(body["messages"]))
            self.assertIn("draft Spec and Plan", json.dumps(body["messages"]))
            self.assertEqual({tool["function"]["name"] for tool in body["tools"]}, {"agentic_design_result"})
        query = urlencode({"location[directory]": str(self.project)})
        agent_list = production.request("GET", f"/api/agent?{query}")
        agents = {entry["id"]: entry for entry in agent_list["data"]}
        validator = agents["agentic-design-validator"]
        self.assertEqual(validator["model"], validator_model)
        self.assertTrue(validator["hidden"])
        self.assertEqual(validator["mode"], "primary")
        self.assertIn("independent Semantic Design Validator", validator["system"])
        self.assertEqual([rule for rule in validator["permissions"] if rule["effect"] == "allow"], [
            {"action": "agentic_design_result", "resource": "*", "effect": "allow"},
        ])
        self.assertEqual(agents["developer"]["model"], {
            "providerID": "review-fixture", "id": "review-fixture", "variant": "developer",
        })
        with sqlite_connection(db) as database:
            stored_model, validator_id = database.execute(
                "SELECT model, validator_session_id FROM design_validations"
            ).fetchone()
        self.assertEqual(json.loads(stored_model), validator_model)
        isolated = session("session.get", target=validator_id)["data"]
        self.assertEqual(isolated["model"], validator_model)
        self.assertNotIn("parentID", isolated)
        self.assertNotIn("fork", isolated)
        self.assertEqual(isolated["permissions"], [
            {"action": "*", "resource": "*", "effect": "deny"},
            {"action": "agentic_design_result", "resource": "*", "effect": "allow"},
        ])
        payload, = [json.loads(message["content"]) for message in model.validation_requests[0]["messages"]
                    if message["role"] == "user"]
        self.assertEqual(payload, {"spec": draft.read_text(), "plan": full_plan})
        blocked()
        model.before_submit = lambda index: draft.write_text(design_spec(f"# Spec attempt {index}"))
        submit("Try three changed submissions")
        self.assertEqual(results(), ["reject", "reject", "reject"])
        blocked()

        model.validation_verdict = "exception"
        submit("The exception closes this turn")
        self.assertEqual(results(), ["reject", "reject", "reject", "exception"])
        blocked()

        for verdict in ("plain", "invalid"):
            model.validation_verdict = verdict
            submit(f"Check {verdict} submission")
            self.assertIsNone(results()[-1])
            blocked()
        self.assertEqual(len(results()), 6)
        model.validation_verdict = "provider_error"
        request_count = len(model.validation_requests)
        submit("A provider error must end validation")
        self.assertEqual(len(model.validation_requests), request_count + 1)
        self.assertEqual(model.validation_requests[-1]["model"], "validator-fixture")
        self.assertIsNone(results()[-1])
        self.assertEqual(len(results()), 7)
        transcript = session("session.context")
        rendered = json.dumps(transcript)
        self.assertIn("DESIGN_VALIDATION_PROVIDER_ERROR", rendered)
        self.assertIn("HTTP 503", rendered)
        self.assertNotIn("did not submit exactly one valid result", rendered)
        blocked()

        model.before_submit = lambda _: None
        model.architect_submissions = 1

        def start_delayed_validation(text):
            model.hold_started.clear()
            model.hold_release.clear()
            model.validation_verdict = "hold_pass"
            session("session.prompt", {"text": text})
            self.assertTrue(model.hold_started.wait(10))
            model.validation_verdict = "pass"

        start_delayed_validation("Cancel a live validation")
        try:
            session("session.interrupt", {})
        finally:
            model.hold_release.set()
        session("experimental.session.wait")
        self.assertIsNone(results()[-1])
        blocked()

        start_delayed_validation("Change task during validation")
        try:
            # Exercise the SQLite task generation, independently of local binding revocation.
            self.server.rpc("createTask", self.request(taskId="different"))
            self.server.rpc("useTask", self.request(taskId="design-check"))
        finally:
            model.hold_release.set()
        session("experimental.session.wait")
        self.assertIsNone(results()[-1])
        blocked()

        start_delayed_validation("Attempt a result that will be superseded")
        try:
            replacement = create()
            command("task", "use design-check", replacement)
            session("session.prompt", {"text": "Validate from a newer Architect session"}, replacement)
            session("experimental.session.wait", target=replacement)
            self.assertEqual(results()[-1], "pass")
        finally:
            model.hold_release.set()
        session("experimental.session.wait")
        self.assertEqual(results()[-2:], [None, "pass"])
        count_before_cache = len(results())
        model.before_submit = lambda _: None
        model.validation_verdict = "pass"
        submit("Pass the new user turn, then reuse its result")
        self.assertEqual(len(results()), count_before_cache)
        self.assertTrue(all("WORKTREE_INSTRUCTIONS_SENTINEL" not in json.dumps(body)
                            for body in model.validation_requests))
        with sqlite_connection(db) as database:
            self.assertEqual(database.execute("SELECT COUNT(*) FROM approval_revisions").fetchone(), (0,))
        production.process.terminate()
        production.process.wait(timeout=5)

        developer_config = config["agents"].pop("developer")
        production = open_server()
        session_id = create()
        command("task", "use design-check")
        submit("Reuse the persistent PASS after restart")
        self.assertEqual(len(results()), count_before_cache)
        command("approve")
        command("approve")
        draft.write_text(design_spec("# Changed raw snapshot"))
        blocked("--replace")
        command("task", "use design-check")
        submit("Request validation without a Developer model")
        self.assertEqual(len(results()), count_before_cache)
        context = session("session.context")
        self.assertIn("agents.developer.model", json.dumps(context))
        production.process.terminate()
        production.process.wait(timeout=5)

        config["agents"]["developer"] = developer_config
        for setting, diagnostic in (
            ("invalid-model-ref", "INVALID_VALIDATOR_MODEL"),
            ({"model": validator_options["agentic-design-validator"]}, "INVALID_VALIDATOR_MODEL"),
            ("review-fixture/missing-model", "DESIGN_VALIDATION_PROVIDER_ERROR: Design Validator failed: provider.no-route"),
        ):
            with self.subTest(validator_setting=setting):
                production = open_server({"agentic-design-validator": setting})
                session_id = create()
                command("task", "use design-check")
                validation_count = len(model.validation_requests)
                submit("Validate without falling back to Developer")
                self.assertEqual(len(model.validation_requests), validation_count)
                self.assertIn(diagnostic, json.dumps(session("session.context")))
                blocked("--replace")
                production.process.terminate()
                production.process.wait(timeout=5)
        self.assertFalse(model.review_requests)

    def test_schema_v10_adds_design_validation_storage(self) -> None:
        self.server.rpc("createTask", self.request(taskId="old"))
        db = database_path(self.state, self.project)
        with sqlite_connection(db) as database:
            database.execute("DROP TABLE design_validations")
            database.execute("PRAGMA user_version = 10")
        self.assertEqual(self.server.rpc("storageInfo", self.request())["status"]["activeTask"], "old")
        with sqlite_connection(db) as database:
            self.assertEqual(database.execute("PRAGMA user_version").fetchone(), (11,))
            self.assertEqual(database.execute("SELECT COUNT(*) FROM design_validations").fetchone(), (0,))

    def test_native_roles_registered_without_installer_and_preserve_models(self) -> None:
        roles = {"architect", "developer", "reviewer"}
        model = ReviewModelServer()
        self.addCleanup(model.close)
        configured = model.config()
        configured["agents"] = {
            role: {
                "model": "review-fixture/review-fixture",
                "permissions": [{"action": "*", "resource": "*", "effect": "allow"}],
            }
            for role in roles
        }
        for extra_config in ({}, configured):
            with self.subTest(configured=bool(extra_config)):
                production = OpenCodeServer(
                    self.project, plugins=[ROOT, PLUGIN] if extra_config else [ROOT],
                    expected_plugin="agentic-kit.workflow.v0.9",
                    extra_config=extra_config,
                    extra_environment={"AGENTIC_TEST_MODEL_KEY": "local-fixture-not-a-real-key"},
                )
                try:
                    response = production.request("agent.list")
                    agents = {item["id"]: item for item in response.get("data", response)}
                    self.assertTrue(roles <= agents.keys(), agents.keys())
                    blanket_allow = {"action": "*", "resource": "*", "effect": "allow"}
                    for role in roles:
                        agent = agents[role]
                        self.assertEqual(agent["mode"], "primary")
                        self.assertFalse(agent["hidden"])
                        self.assertTrue(agent["system"])
                        self.assertEqual(agent["permissions"][0], {
                            "action": "*", "resource": "*", "effect": "deny",
                        })
                        if extra_config:
                            self.assertEqual(agent["model"]["providerID"], "review-fixture")
                            self.assertEqual(agent["model"]["id"], "review-fixture")
                        else:
                            self.assertNotIn(blanket_allow, agent["permissions"])
                    # Other OpenCode transforms append rules (e.g. browser denies).
                    # Check Kit's own Reviewer allowlist, not the complete host ruleset.
                    reviewer_rules = agents["reviewer"]["permissions"]
                    self.assertEqual(
                        {item["action"] for item in reviewer_rules[1:4]
                         if item["effect"] == "allow" and item["resource"] == "*"},
                        {"agentic_review_files", "agentic_review_read", "agentic_review_submit"},
                    )
                    if not extra_config:
                        self.assertTrue(all(item["effect"] == "deny" for item in reviewer_rules[4:]),
                                        reviewer_rules)
                    if extra_config:
                        sessions = {}
                        for role in roles:
                            created = production.request("session.create", "--data", json.dumps({
                                "location": {"directory": str(self.project)},
                                "agent": role,
                            }))
                            session = created.get("data", created)
                            self.assertEqual(session["agent"], role)
                            sessions[role] = session["id"]

                        def permission(role, action, resource):
                            return production.rpc("rolePermission", self.request(
                                sessionID=sessions[role], action=action, resources=[resource], captureErrors=True,
                            ))

                        def check_permissions(active, inactive):
                            self.assertIn("error", permission("architect", "edit", f".agentic/tasks/{active}/drafts/spec.md"))
                            self.assertIn("error", permission("architect", "edit", f".agentic/tasks/{inactive}/drafts/spec.md"))
                            self.assertIn("error", permission("architect", "edit", "app.py"))
                            self.assertIn("error", permission("architect", "shell", "pwd"))
                            for role in roles:
                                self.assertIn("error", permission(role, "agentic.approve", "*"))
                            self.assertIn("error", permission("developer", "edit", "app.py"))
                            self.assertIn("error", permission("developer", "edit", "tests/test_app.py"))
                            for command in ("git commit", "git push", "npm publish", "kubectl apply -f release.yaml"):
                                self.assertIn("error", permission("developer", "shell", command))
                            self.assertIn("error", permission("developer", "edit", f"specs/tasks/{active}/approved.md"))
                            self.assertIn("error", permission("developer", "edit", f".agentic/tasks/{active}/drafts/spec.md"))
                            self.assertIn("error", permission("reviewer", "shell", "pwd"))
                            self.assertIn("error", permission("reviewer", "edit", "app.py"))
                            self.assertIn("error", permission("reviewer", "agentic_review_read", "*"))

                        production.request("session.command", "--param", f"sessionID={sessions['architect']}",
                                           "--data", json.dumps({"name": "task", "text": "new one"}))
                        # First exercise the role-level user config, without a session override.
                        check_permissions("one", "two")
                        for role in roles:
                            production.request(
                                "session.update", "--param", f"sessionID={sessions[role]}",
                                "--data", json.dumps({"permissions": [blanket_allow]}),
                            )
                            updated = production.request("session.get", "--param", f"sessionID={sessions[role]}")
                            session = updated.get("data", updated)
                            self.assertEqual(session["permissions"], [blanket_allow])
                        # Then exercise session overrides and a changed active task.
                        production.request("session.command", "--param", f"sessionID={sessions['architect']}",
                                           "--data", json.dumps({"name": "task", "text": "new two"}))
                        check_permissions("two", "one")
                finally:
                    production.close()

    def test_native_draft_binding_resume_and_revocation(self) -> None:
        model = ReviewModelServer()
        self.addCleanup(model.close)
        config = model.config()
        config["agents"]["architect"] = {"model": "review-fixture/review-fixture"}
        environment = {
            "AGENTIC_TEST_MODEL_KEY": "local-fixture-not-a-real-key",
            "AGENTIC_STATE_ROOT": str(self.state),
        }
        draft = ".agentic/tasks/task-1/drafts/spec.md"
        fixture_model = {"providerID": "review-fixture", "id": "review-fixture"}

        def open_server():
            return OpenCodeServer(
                self.project, plugins=[ROOT, PLUGIN], expected_plugin="agentic-kit.workflow.v0.9",
                extra_config=config, extra_environment=environment,
            )

        def create(agent):
            created = production.request("session.create", "--data", json.dumps({
                "location": {"directory": str(self.project)}, "agent": agent,
            }))
            return created.get("data", created)["id"]

        def request(session_id, operation, data=None):
            args = ("--data", json.dumps(data)) if data is not None else ()
            return production.request(operation, "--param", f"sessionID={session_id}", *args, timeout=45)

        def command(session_id, name, text=""):
            if name == "approve":
                return production.confirm_approval(session_id, text)
            return request(session_id, "session.command", {"name": name, "text": text})

        def permission(session_id, path=draft):
            return production.rpc("rolePermission", self.request(
                sessionID=session_id, action="edit", resources=[path], captureErrors=True,
            ))

        def messages(session_id):
            return json.dumps(request(session_id, "session.inbox.list"), ensure_ascii=False)

        model.mode = "design"
        production = open_server()
        try:
            first = create("build")
            command(first, "task", "list")
            self.assertIn("NO OPEN TASKS", messages(first))
            command(first, "design", "Persisted draft fixture")
            request(first, "experimental.session.wait")
            self.assertEqual(permission(first), {"allowed": True})
        finally:
            production.close()

        requests = len(model.design_requests)
        production = open_server()
        try:
            first, second = create("build"), create("architect")
            command(first, "task", "use task-1")
            self.assertIn("DESIGN CONTEXT RESTORED", messages(first))
            self.assertEqual(len(model.design_requests), requests)
            self.assertEqual(permission(first), {"allowed": True})
            self.assertIn("error", permission(second))
            self.assertIn("error", permission(first, "specs/tasks/task-1/approved.md"))
            self.assertIn("error", permission(first, ".agentic/tasks/task-1/state.json"))
            self.assertIn("error", permission(first, "../outside"))

            draft_path = self.project / draft
            resumed_text = draft_path.read_text(encoding="utf-8") + "\nResumed after restart.\n"
            model.mode = "probe"
            model.probe = ("write", {"path": draft, "content": resumed_text})
            request(first, "session.prompt", {"text": "Continue editing the selected draft."})
            request(first, "experimental.session.wait")
            self.assertEqual(draft_path.read_text(encoding="utf-8"), resumed_text)
            model.probe_requests.clear()
            model.probe = ("edit", {"path": draft,
                "oldString": "Resumed after restart.", "newString": "Edited after restart.",
            })
            request(first, "session.prompt", {"text": "Edit the resumed draft."})
            request(first, "experimental.session.wait")
            resumed_text = resumed_text.replace("Resumed after restart.", "Edited after restart.")
            self.assertEqual(draft_path.read_text(encoding="utf-8"), resumed_text, model.probe_requests[-1]["messages"][-1:])
            model.mode = "design"

            with sqlite_connection(database_path(self.state, self.project)) as database:
                for table in ("approval_revisions", "tdd_operations", "quality_runs", "review_runs"):
                    self.assertEqual(database.execute(f"SELECT COUNT(*) FROM {table}").fetchone(), (0,))

            command(second, "task", "new another")
            command(second, "task", "use task-1")
            self.assertIn("error", permission(first))
            self.assertEqual(permission(second), {"allowed": True})

            request(second, "session.switchAgent", {"agent": "developer"})
            request(second, "session.switchAgent", {"agent": "architect"})
            self.assertIn("error", permission(second))
            command(second, "task", "use task-1")
            self.assertEqual(permission(second), {"allowed": True})

            request(second, "session.switchModel", {"model": {**fixture_model, "variant": "other"}})
            request(second, "session.switchModel", {"model": fixture_model})
            self.assertIn("error", permission(second))
            command(second, "task", "use task-1")
            self.assertEqual(permission(second), {"allowed": True})

            production.rpc("seedDesignPass", self.request())
            command(second, "approve")
            self.assertIn("error", permission(second))
            command(second, "task", "use task-1")
            self.assertEqual(permission(second), {"allowed": True})
            draft_path.write_text(resumed_text + "\nRevised design.\n", encoding="utf-8")
            production.rpc("seedDesignPass", self.request())
            command(second, "approve", "--replace")
            self.assertIn("error", permission(second))
            command(second, "task", "use task-1")
            self.assertEqual(permission(second), {"allowed": True})

            # Verify list rendering using a completed row; acceptance is exercised end-to-end separately.
            with sqlite_connection(database_path(self.state, self.project)) as database:
                database.execute("UPDATE tasks SET completed_at = '2026-11-25T00:00:00.000Z' WHERE id = 'task-1'")
                database.commit()
            third = create("build")
            command(third, "task", "list")
            listing = messages(third)
            self.assertIn("another", listing)
            self.assertNotIn("task-1", listing)
            command(third, "task", "list --all")
            self.assertIn("task-1 (active) — COMPLETED", messages(third))
            command(third, "task", "status")
            status = request(third, "session.inbox.list")
            self.assertIn("completed 2026-11-25 00:00:00 UTC", status["data"][-1]["payload"]["text"])
            command(third, "task", "use task-1")
            self.assertIn("available for inspection", messages(third))
            self.assertIn("error", permission(second))
            selected = request(third, "session.get")
            self.assertEqual(selected.get("data", selected)["agent"], "build")
            self.assertEqual(len(model.design_requests), requests)
        finally:
            production.close()

    def test_native_search_and_read_protect_fixture_secrets(self) -> None:
        model = ReviewModelServer()
        self.addCleanup(model.close)
        model.mode = "probe"
        config = model.config()
        for role in ("architect", "developer"):
            config["agents"][role] = {"model": "review-fixture/review-fixture"}
        secrets = (".env.local", ".aws/config", ".npmrc", "credentials.json", "ssl/private.p12")
        for path in secrets:
            secret = self.project / path
            secret.parent.mkdir(parents=True, exist_ok=True)
            secret.write_text("WF01_FAKE_PRIVATE_VALUE", encoding="utf-8")
        (self.base / "outside.txt").write_text("WF01_FAKE_PRIVATE_VALUE", encoding="utf-8")
        (self.project / "alias.txt").symlink_to(self.project / secrets[0])
        (self.project / "outside-link.txt").symlink_to(self.base / "outside.txt")
        (self.project / ".env.example").write_text("WF01_PUBLIC_EXAMPLE", encoding="utf-8")
        (self.project / "app.py").write_text("WF01_PUBLIC_SOURCE", encoding="utf-8")
        nested = self.project / "nested"
        nested.mkdir()
        (nested / "public.txt").write_text("WF01_NESTED_PUBLIC_SOURCE", encoding="utf-8")
        (nested / "my-secret.txt").write_text("WF01_FAKE_PRIVATE_VALUE", encoding="utf-8")
        production = OpenCodeServer(
            self.project, plugins=[ROOT], expected_plugin="agentic-kit.workflow.v0.9",
            extra_config=config, extra_environment={
                "AGENTIC_TEST_MODEL_KEY": "local-fixture-not-a-real-key",
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            },
        )
        try:
            probes = [
                ("glob", {"pattern": "**/*", "hidden": True}, "app.py"),
                ("grep", {"pattern": "WF01_"}, "WF01_PUBLIC_SOURCE"),
                ("grep", {"path": "nested", "pattern": "WF01_"}, "WF01_NESTED_PUBLIC_SOURCE"),
                ("grep", {"path": "../outside.txt", "pattern": "WF01_"}, None),
                ("grep", {"pattern": "["}, None),
                ("read", {"path": "."}, None),
                ("read", {"path": "alias.txt"}, None),
                ("read", {"path": "../outside.txt"}, None),
                ("read", {"path": ".env.local"}, None),
                ("read", {"path": ".env.example"}, "WF01_PUBLIC_EXAMPLE"),
                ("read", {"path": "app.py"}, "WF01_PUBLIC_SOURCE"),
            ]
            cases = [(tool, arguments, expected, self.project) for tool, arguments, expected in probes]
            cases.append(("grep", {"pattern": "WF01_", "path": "."}, "WF01_NESTED_PUBLIC_SOURCE", nested))
            for role in ("architect", "developer"):
                for tool, arguments, expected, directory in cases:
                    with self.subTest(role=role, tool=tool, arguments=arguments, directory=directory.name):
                        model.probe = (tool, arguments)
                        model.probe_requests.clear()
                        result = production.request("session.create", "--data", json.dumps({
                            "location": {"directory": str(directory)}, "agent": role,
                            "permissions": [{"action": "*", "resource": "*", "effect": "allow"}],
                        }))
                        session_id = result.get("data", result)["id"]
                        production.request("session.prompt", "--param", f"sessionID={session_id}",
                                           "--data", json.dumps({"text": "Inspect the worktree."}))
                        production.request("experimental.session.wait", "--param", f"sessionID={session_id}",
                                           timeout=30)
                        offered = {t["function"]["name"] for t in model.probe_requests[0].get("tools", [])}
                        self.assertTrue({"read", "glob", "grep"} <= offered, offered)
                        self.assertFalse({"shell", "bash", "execute"} & offered)
                        transcript = json.dumps(model.probe_requests)
                        tool_content = [
                            message["content"] for body in model.probe_requests for message in body["messages"]
                            if message["role"] == "tool"
                        ]
                        self.assertTrue(tool_content, "The requested tool did not return a result")
                        self.assertFalse("WF01_FAKE_PRIVATE_VALUE" in transcript, tool_content)
                        if expected:
                            self.assertIn(expected, json.dumps(tool_content))
                        if tool in ("glob", "grep"):
                            for path in (*secrets, "alias.txt", "outside-link.txt", "my-secret.txt"):
                                self.assertFalse(path in transcript, tool_content)
        finally:
            production.close()

    def test_environment_inspection_and_confirmed_preparation(self) -> None:
        # Real OpenCode, permissions, Python probe, and subprocess execution; no package downloads.
        (self.project / "pyproject.toml").write_text("[project]\nname = 'fixture'\nversion = '0.1'\n", encoding="utf-8")
        (self.project / "uv.lock").write_text("version = 1\n", encoding="utf-8")
        uv = self.base / "uv-fixture"
        started = self.base / "uv-started"
        release = self.base / "uv-release"
        uv.write_text(
            '#!/bin/sh\nset -eu\n'
            'test "$1" = sync\n'
            'test "$4" = --locked\n'
            'test "$UV_PROJECT_ENVIRONMENT" = "$3/.venv"\n'
            f'touch "{started}"\n'
            f'for i in $(seq 1 200); do test ! -f "{release}" || break; sleep 0.05; done\n'
            f'test -f "{release}"\n'
            '/usr/bin/python3 -m venv --without-pip "$3/.venv"\n'
            'touch "$3/.venv/prepared"\n',
            encoding="utf-8",
        )
        uv.chmod(0o755)
        crapper, dryer, mutator = prepared_quality_tools(self.base)
        production = OpenCodeServer(
            self.project, plugins=[ROOT], expected_plugin="agentic-kit.workflow.v0.9",
            extra_environment={
                "PATH": "/usr/bin:/bin", "AGENTIC_UV_EXECUTABLE": str(uv),
                "AGENTIC_PYTHON_EXECUTABLE": "/usr/bin/python3",
                "AGENTIC_CRAPPER_EXECUTABLE": str(crapper),
                "AGENTIC_DRYER_EXECUTABLE": str(dryer), "AGENTIC_MUTATOR_EXECUTABLE": str(mutator),
            },
        )
        self.addCleanup(production.close)
        created = production.request("session.create", "--data", json.dumps({"location": {"directory": str(self.project)}}))
        session_id = created.get("data", created)["id"]
        state = production.state_home / "opencode-agentic-kit" / "v0.9"
        db = database_path(state, self.project)

        def command(text: str):
            return production.request("session.command", "--param", f"sessionID={session_id}", "--data", json.dumps({"name": "env", "text": text}), timeout=45)

        command("")  # /env defaults to inspect.
        self.assertFalse((self.project / ".venv").exists())
        self.assertFalse(db.exists())
        inbox = production.request("session.inbox.list", "--param", f"sessionID={session_id}")
        self.assertIn("ENVIRONMENT INSPECTION", json.dumps(inbox))
        self.assertIn("ENVIRONMENT: NOT OK", json.dumps(inbox))
        self.assertIn("project .venv", json.dumps(inbox))
        production.request("session.update", "--param", f"sessionID={session_id}", "--data", json.dumps({"permissions": [{"action": "agentic.environment.prepare", "resource": "*", "effect": "allow"}]}))

        def confirmed(decision: str, *, change=False, fail=False, text="prepare"):
            with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                future = pool.submit(command, text)
                deadline = time.monotonic() + 15
                permission = None
                while time.monotonic() < deadline:
                    pending = production.request("session.permission.list", "--param", f"sessionID={session_id}")
                    permission = next((entry for entry in pending.get("data", pending) if entry.get("action") == "agentic.environment.prepare"), None)
                    if permission is not None:
                        break
                    if future.done():
                        future.result()
                        self.fail("prepare did not request permission")
                    time.sleep(0.05)
                self.assertIsNotNone(permission)
                report = production.request("session.inbox.list", "--param", f"sessionID={session_id}")
                self.assertEqual(sum("ENVIRONMENT INSPECTION" in row.get("payload", {}).get("description", "") for row in report["data"]), 1)
                self.assertIn("PROPOSED COMMANDS (argv)", json.dumps(permission))
                self.assertIn(str(uv), json.dumps(permission))
                self.assertFalse((self.project / ".venv" / "prepared").exists())
                if change:
                    (self.project / "uv.lock").write_text("version = 2\n", encoding="utf-8")
                started.unlink(missing_ok=True)
                release.unlink(missing_ok=True)
                production.request("session.permission.reply", "--param", f"sessionID={session_id}", "--param", f"requestID={permission['id']}", "--data", json.dumps({"decision": decision}))
                if fail:
                    with self.assertRaises(subprocess.CalledProcessError):
                        future.result()
                else:
                    try:
                        deadline = time.monotonic() + 5
                        while not started.exists() and time.monotonic() < deadline:
                            time.sleep(0.05)
                        self.assertTrue(started.exists())
                        self.assertFalse(future.done())
                        inbox = production.request("session.inbox.list", "--param", f"sessionID={session_id}")
                        self.assertIn("ENVIRONMENT PREPARATION 1/1: RUNNING", json.dumps(inbox))
                    finally:
                        release.touch()
                    future.result()

        confirmed("reject", fail=True)
        confirmed("once", change=True, fail=True)
        self.assertFalse((self.project / ".venv").exists())
        with sqlite_connection(db) as connection:
            self.assertIsNone(connection.execute("SELECT value FROM metadata WHERE key='environment_revision'").fetchone())
        fp_request = self.request(stateRoot=str(state), captureErrors=True)
        before = self.server.rpc("environmentFingerprint", fp_request)
        self.assertEqual(before["worktree"], before["workflow"])
        confirmed("once")
        self.assertTrue((self.project / ".venv" / "prepared").is_file())
        after = self.server.rpc("environmentFingerprint", fp_request)
        self.assertEqual(before["worktree"], after["worktree"])
        self.assertNotEqual(before["workflow"], after["workflow"])
        inbox = production.request("session.inbox.list", "--param", f"sessionID={session_id}")
        self.assertIn("ENVIRONMENT PREPARATION INCOMPLETE", json.dumps(inbox))
        with sqlite_connection(db) as connection:
            revision = connection.execute("SELECT value FROM metadata WHERE key='environment_revision'").fetchone()[0]
            self.assertIsNone(connection.execute("SELECT value FROM metadata WHERE key='environment_prepare'").fetchone())
            connection.execute("INSERT INTO metadata(key,value) VALUES ('environment_prepare',?)", (json.dumps({"id": revision, "pid": 2147483647}),))
        blocked = self.server.rpc("environmentFingerprint", fp_request)
        self.assertEqual(blocked["error"]["code"], "ENVIRONMENT_PREPARING")
        (self.project / ".venv" / "prepared").unlink()
        with self.assertRaises(subprocess.CalledProcessError):
            command("prepare")
        confirmed("once", text="prepare --recover")
        self.assertTrue((self.project / ".venv" / "prepared").is_file())
        with sqlite_connection(db) as connection:
            self.assertNotEqual(connection.execute("SELECT value FROM metadata WHERE key='environment_revision'").fetchone()[0], revision)
            self.assertIsNone(connection.execute("SELECT value FROM metadata WHERE key='environment_prepare'").fetchone())

    def test_managed_companion_plan_requires_confirmation(self) -> None:
        # Real plugin registration and permission flow; do not contact remote package indexes.
        production = OpenCodeServer(
            self.project, plugins=[ROOT], expected_plugin="agentic-kit.workflow.v0.9",
            extra_environment={
                "PATH": "/usr/bin:/bin", "AGENTIC_PYTHON_EXECUTABLE": "/usr/bin/python3",
                "AGENTIC_CRAPPER_EXECUTABLE": "", "AGENTIC_DRYER_EXECUTABLE": "", "AGENTIC_MUTATOR_EXECUTABLE": "",
            },
        )
        self.addCleanup(production.close)
        created = production.request("session.create", "--data", json.dumps({"location": {"directory": str(self.project)}}))
        session_id = created.get("data", created)["id"]

        def command(text: str):
            return production.request("session.command", "--param", f"sessionID={session_id}", "--data", json.dumps({"name": "env", "text": text}), timeout=45)

        command("inspect")
        inbox = production.request("session.inbox.list", "--param", f"sessionID={session_id}")
        self.assertIn("managed Quality Tools and Python grammar: missing or unverified", json.dumps(inbox))
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(command, "prepare")
            deadline = time.monotonic() + 15
            permission = None
            while time.monotonic() < deadline:
                pending = production.request("session.permission.list", "--param", f"sessionID={session_id}")
                permission = next((entry for entry in pending.get("data", pending) if entry.get("action") == "agentic.environment.prepare"), None)
                if permission is not None:
                    break
                if future.done():
                    future.result()
                    self.fail("prepare did not request permission")
                time.sleep(0.05)
            self.assertIsNotNone(permission)
            try:
                commands = permission["metadata"]["commands"]
                self.assertTrue(all(isinstance(argv, list) and argv for argv in commands), commands)
                arguments = [argument for argv in commands for argument in argv]
                for name in ("crapper", "dryer", "mutator"):
                    self.assertRegex(
                        "\n".join(arguments),
                        rf"(?m)^{name} @ git\+https://github\.com/unclebob/{name}\.git@[0-9a-f]{{40}}$",
                    )
                self.assertIn(str(self.project / ".agentic" / "tools" / ".venv"), arguments)
                self.assertFalse((self.project / ".agentic" / "tools").exists())
            finally:
                production.request("session.permission.reply", "--param", f"sessionID={session_id}", "--param", f"requestID={permission['id']}", "--data", json.dumps({"decision": "reject"}))
            with self.assertRaises(subprocess.CalledProcessError):
                future.result()
        self.assertFalse((self.project / ".venv").exists())
        self.assertFalse((self.project / ".agentic" / "tools").exists())

    def test_native_task_status_after_approved_drafts_are_removed(self) -> None:
        production = OpenCodeServer(self.project, plugins=[ROOT], expected_plugin="agentic-kit.workflow.v0.9")
        self.addCleanup(production.close)
        created = production.request("session.create", "--data", json.dumps({"location": {"directory": str(self.project)}}))
        session_id = created.get("data", created)["id"]

        def command(name, text=""):
            if name == "approve":
                return production.confirm_approval(session_id, text)
            return production.request("session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"name": name, "text": text}))

        def status():
            command("task", "status")
            inbox = production.request("session.inbox.list", "--param", f"sessionID={session_id}")
            return inbox.get("data", inbox)[-1]["payload"]["text"]

        command("task", "new restored")
        self.assertIn("DRAFT_MISSING", status())
        self.write_drafts("restored", "# Restored Spec", "# Restored Plan")
        state = production.state_home / "opencode-agentic-kit/v0.9"
        self.server.rpc("seedDesignPass", self.request(stateRoot=str(state)))
        command("approve")
        drafts = self.project / ".agentic/tasks/restored/drafts"
        spec = drafts / "spec.md"
        original = spec.read_text(encoding="utf-8")
        (drafts / "plan.md").unlink()
        self.assertNotIn("DESIGN INCOMPLETE", status())
        spec.unlink()
        self.assertIn("APPROVED.", status())
        self.assertNotIn("DESIGN INCOMPLETE", status())
        spec.write_text(original + "\nNew Design requirements.\n", encoding="utf-8")
        self.assertIn("DESIGN INCOMPLETE", status())
        self.write_drafts("restored", "# Replacement", "# Replacement Plan")
        self.assertIn("STALE DESIGN VALIDATION", status())
        approved = self.project / "specs/tasks/restored/approved.md"
        approved.write_text("Changed published baseline", encoding="utf-8")
        current = status()
        self.assertIn("APPROVAL_BASELINE_CHANGED", current)
        self.assertNotIn("APPROVED.", current)
        approved.unlink()
        self.assertIn("APPROVED_DOCUMENT_MISSING", status())

    def test_native_interrupt_cancels_tdd_and_every_quality_level(self) -> None:
        model = ReviewModelServer()
        self.addCleanup(model.close)
        model.mode = "hold"
        crapper, dryer, mutator = prepared_quality_tools(self.base)
        production = OpenCodeServer(self.project, plugins=[ROOT], expected_plugin="agentic-kit.workflow.v0.9", extra_config=model.config(),
            extra_environment={"AGENTIC_TEST_MODEL_KEY": "local-fixture-not-a-real-key", "PATH": "/usr/bin:/bin", "AGENTIC_CRAPPER_EXECUTABLE": str(crapper),
                "AGENTIC_DRYER_EXECUTABLE": str(dryer), "AGENTIC_MUTATOR_EXECUTABLE": str(mutator)})
        self.addCleanup(production.close)
        created = production.request("session.create", "--data", json.dumps({"location": {"directory": str(self.project)}}))
        session_id = created.get("data", created)["id"]

        def command(name, text):
            if name == "approve":
                return production.confirm_approval(session_id, text)
            return production.request("session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"name": name, "text": text}), timeout=15)

        command("task", "new interrupt")
        self.write_drafts("interrupt", "# Native interrupt spec", "# Native plan")
        command_state = production.state_home / "opencode-agentic-kit" / "v0.9"
        self.server.rpc("seedDesignPass", self.request(stateRoot=str(command_state)))
        command("approve", "")
        backend = self.project / ".venv/bin"
        backend.mkdir(parents=True)
        marker = self.project / ".agentic/interrupt-started"
        fifo = self.project / ".agentic/interrupt-block"
        os.mkfifo(fifo)
        python = backend / "python"
        python.write_text(f"#!/bin/sh\ncat '{fifo}' >/dev/null &\nprintf '%s %s' $$ $! > '{marker}'\nwait\nexec /usr/bin/python3 \"$@\"\n", encoding="utf-8")
        python.chmod(0o700)
        (self.project / "tests").mkdir(exist_ok=True)
        (self.project / "tests/test_feature.py").write_text("def test_behavior(): assert False\n", encoding="utf-8")
        (self.project / "quality_sample.py").write_text("VALUE = 1\n", encoding="utf-8")
        state = production.state_home / "opencode-agentic-kit/v0.9"
        for name, text in [("tdd", "--cycle native-command --stage red --scope feature -- python -m pytest tests/test_feature.py"),
                ("gate", "fast"), ("gate", "verify"), ("gate", "full")]:
            with self.subTest(name=name, level=text):
                marker.unlink(missing_ok=True)
                model.hold_started.clear()
                model.hold_release.clear()
                production.request("session.prompt", "--param", f"sessionID={session_id}", "--data", json.dumps({"text": "Wait at the test barrier", "resume": True}))
                self.assertTrue(model.hold_started.wait(5), "host execution did not start")
                with (production.events() as events,
                      concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool):
                    running = pool.submit(command, name, text)
                    deadline = time.monotonic() + 8
                    while not marker.exists() and time.monotonic() < deadline:
                        if running.done(): running.result()
                        time.sleep(0.01)
                    self.assertTrue(marker.exists(), "native subprocess did not reach the controlled barrier")
                    label = "TDD" if name == "tdd" else text.upper()
                    seen = []
                    pids = [int(value) for value in marker.read_text().split()]
                    try:
                        for line in events:
                            if not line.startswith(b"data:"):
                                continue
                            event = json.loads(line[5:])
                            notice = workflow_progress(event, session_id)
                            if notice is not None:
                                seen.append(notice)
                                if notice.startswith(f"{label}: running"):
                                    break
                        self.assertFalse(running.done(), "progress must arrive before the command ends")
                    except TimeoutError:
                        self.fail(f"No live {label} progress before the operation finished")
                    finally:
                        interrupted = production.request("session.interrupt", "--param", f"sessionID={session_id}")
                        self.assertTrue(interrupted.get("data", interrupted))
                        model.hold_release.set()
                        with self.assertRaises(subprocess.CalledProcessError): running.result(timeout=5)
                    self.assertGreaterEqual(len(seen), 2)
                    self.assertTrue(seen[0].startswith(f"{label}: command accepted"))
                    inbox = production.request("session.inbox.list", "--param", f"sessionID={session_id}")
                    transcript = production.request("session.context", "--param", f"sessionID={session_id}")
                    history = json.dumps([inbox, transcript])
                    self.assertIn(seen[0], history)
                    self.assertIn(seen[-1], history)
                with sqlite_connection(database_path(state, self.project)) as database:
                    table = "tdd_operations" if name == "tdd" else "quality_runs"
                    self.assertEqual(database.execute(f"SELECT status FROM {table} ORDER BY sequence DESC LIMIT 1").fetchone()[0],
                        "aborted" if name == "tdd" else "failed")
                    self.assertEqual(database.execute(f"SELECT count(*) FROM {table} WHERE status = 'pending'").fetchone()[0], 0)
                for pid in pids:
                    stat = Path(f"/proc/{pid}/stat")
                    self.assertTrue(not stat.exists() or stat.read_text().rsplit(")", 1)[1].split()[0] == "Z", f"owned subprocess {pid} survived interrupt")
                command("task", "status")

    def test_command_error_redaction_in_api_history_model_context_and_server_logs(self) -> None:
        model = ReviewModelServer()
        self.addCleanup(model.close)
        production = OpenCodeServer(
            self.project, plugins=[ROOT], expected_plugin="agentic-kit.workflow.v0.9",
            extra_config=model.config(),
            extra_environment={"AGENTIC_TEST_MODEL_KEY": "fixture-local-model-key"},
        )
        self.addCleanup(production.close)

        def session_call(method, payload=None):
            args = () if payload is None else ("--data", json.dumps(payload))
            return production.request(method, "--param", f"sessionID={session_id}", *args)
        created = production.request(
            "session.create", "--data", json.dumps({"location": {"directory": str(self.project)}}),
        )
        session_id = created["data"]["id"]
        expected = "TDD_USAGE: Unknown or invalid /tdd option: Authorization: [REDACTED]"
        registration = json.loads((production.state_home / "opencode/service.json").read_text())
        auth = base64.b64encode(f'opencode:{registration["password"]}'.encode()).decode()
        schemes = ("Bearer", "Basic")
        for scheme in schemes:
            marker = f"WF08_FIXTURE_{scheme.upper()}_CREDENTIAL"
            diagnostic = f"Authorization: {scheme} {marker}"
            request = Request(
                f"http://127.0.0.1:{production.port}/api/session/{session_id}/command",
                data=json.dumps({"name": "tdd", "text": f'"{diagnostic}" value -- unused'}).encode(),
                headers={"Authorization": f"Basic {auth}", "Content-Type": "application/json"},
            )
            with self.assertRaises(HTTPError) as error:
                urlopen(request, timeout=10)
            with error.exception as reply:
                self.assertEqual(reply.code, 500)
                response = json.load(reply)
            logs = production._server_output()
            inbox = session_call("session.inbox.list")["data"]
            notice = next(
                row["payload"] for row in reversed(inbox) if "/tdd: FAILED" in row["payload"].get("description", "")
            )
            with self.subTest(scheme=scheme, surface="HTTP error and history"):
                self.assertEqual(response.get("_tag"), "CommandExecutionError")
                self.assertEqual(response.get("command"), "tdd")
                self.assertNotIn("cause", response)
                self.assertEqual(response.get("message"), expected)
                self.assertEqual(notice["description"], f"/tdd: FAILED\n{expected}")
                self.assertEqual(notice["text"], "")
            with self.subTest(scheme=scheme, surface="server logs"):
                self.assertIn("command execution failed", logs)
                self.assertIn(expected, logs)
                self.assertFalse(marker in logs, "The original error reached the OpenCode server log")

        session_call("session.command", {"name": "task", "text": "status"})
        session_call("session.prompt", {"text": "Inspect session results.", "resume": True})
        session_call("experimental.session.wait")
        self.assertTrue(model.requests)
        self.assertIn("NO ACTIVE TASK", json.dumps(model.requests))
        self.assertNotIn("/tdd: FAILED", json.dumps(model.requests))
        history = json.dumps(session_call("session.context"))
        self.assertIn(expected, history)
        for scheme in schemes:
            marker = f"WF08_FIXTURE_{scheme.upper()}_CREDENTIAL"
            self.assertNotIn(marker, json.dumps(model.requests))
            self.assertNotIn(marker, history)

    def test_reviewer_process_evidence_is_redacted_in_provider_and_history(self) -> None:
        canary = "fixture-local-FRA01-secret"
        crapper, dryer, _ = prepared_quality_tools(self.base)
        model = ReviewModelServer()
        self.addCleanup(model.close)
        production = OpenCodeServer(
            self.project, plugins=[ROOT], expected_plugin="agentic-kit.workflow.v0.9",
            extra_config=model.config(),
            extra_environment={
                "AGENTIC_TEST_MODEL_KEY": "fixture-local-model-key",
                "AGENTIC_FRA01_TOKEN": canary,
                "PATH": "/usr/bin:/bin",
                "AGENTIC_CRAPPER_EXECUTABLE": str(crapper),
                "AGENTIC_DRYER_EXECUTABLE": str(dryer),
            },
        )
        self.addCleanup(production.close)
        session_id = production.request(
            "session.create", "--data", json.dumps({"location": {"directory": str(self.project)}}),
        )["data"]["id"]

        def command(name, text=""):
            return production.request(
                "session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"name": name, "text": text}), timeout=60,
            )

        command("task", "new projection")
        self.write_drafts("projection", "# Projection spec", "# Native plan projection")
        state = production.state_home / "opencode-agentic-kit" / "v0.9"
        self.server.rpc("seedDesignPass", self.request(stateRoot=str(state)))
        production.confirm_approval(session_id)
        prepared = os.environ.get("AGENTIC_EVIDENCE_PYTHON", str(ROOT / ".venv-dev/bin/python"))
        subprocess.run([prepared, "-m", "venv", "--without-pip", str(self.project / ".venv")], check=True)
        python = self.project / ".venv/bin/python"
        site = subprocess.check_output([str(python), "-c", "import site; print(site.getsitepackages()[0])"], text=True).strip()
        prepared_site = subprocess.check_output([prepared, "-c", "import site; print(site.getsitepackages()[0])"], text=True).strip()
        Path(site, "development-tools.pth").write_text(prepared_site + "\n")
        (self.project / "pytest.ini").write_text("[pytest]\naddopts = -s\n")
        for module in ("ruff", "mypy"):
            (self.project / f"{module}.py").write_text(
                f"import os, sys\n"
                f"if '--version' in sys.argv: print('{module} 1.0.0')\n"
                "else: print('journal:', os.environ['AGENTIC_FRA01_TOKEN'])\n",
            )
        source = self.project / "quality_sample.py"
        source.write_text("VALUE = 0\n")
        tests = self.project / "tests"
        tests.mkdir()
        (tests / "test_feature.py").write_text(
            "import os, quality_sample\n"
            "import pytest\n"
            "def test_behavior():\n"
            "    diagnostic = os.environ['AGENTIC_FRA01_TOKEN']\n"
            "    print('check:', diagnostic)\n"
            "    assert quality_sample.VALUE == 1, 'Missing behavior ' + diagnostic\n"
            "\n@pytest.mark.parametrize('value', [os.environ['AGENTIC_FRA01_TOKEN'], 'token=fixture-label'])\n"
            "def test_config(value):\n"
            "    assert value\n",
            encoding="utf-8",
        )
        for stage in ("red", "green", "refactor"):
            if stage == "green":
                source.write_text("VALUE = 1\n")
            for scope in ("feature", "regression"):
                command("tdd", f"--cycle native-command --stage {stage} --scope {scope} -- python -m pytest tests/test_feature.py")
        source.write_text("VALUE = 1  # refresh current proof\n")
        command("gate", "fast")
        path = database_path(state, self.project)
        with sqlite_connection(path) as database:
            before = database.execute("SELECT * FROM tdd_operations ORDER BY sequence").fetchall()
            raw_report = json.loads(database.execute(
                "SELECT test_evidence_json FROM tdd_operations ORDER BY sequence LIMIT 1"
            ).fetchone()[0])["report"]
        id_prefix = "tests/test_feature.py::test_config"
        raw_id = f"{id_prefix}[{canary}]"
        for entries in (raw_report["collected"], raw_report["tests"]):
            self.assertTrue(any(item["id"] == raw_id for item in entries), "pytest must generate the raw credential ID")
        command("review")
        with sqlite_connection(path) as database:
            self.assertEqual(database.execute("SELECT * FROM tdd_operations ORDER BY sequence").fetchall(), before)
            review_id, status = database.execute("SELECT session_id, status FROM review_runs").fetchone()
            receipt = database.execute("SELECT commands_json FROM quality_runs WHERE level = 'verify'").fetchone()[0]
            check = database.execute("SELECT document FROM current_checks").fetchone()[0]
        self.assertEqual(status, "passed")
        self.assertTrue(canary in receipt and canary in check, "durable diagnostics must retain the fixture credential")
        history = production.request("session.context", "--param", f"sessionID={review_id}")
        self.assertTrue(model.review_requests)
        for surface, data in (("provider", model.review_requests), ("history", history)):
            with self.subTest(surface=surface):
                serialized = json.dumps(data)
                self.assertFalse(canary in serialized, f"fixture credential reached Reviewer {surface}")
                self.assertIn("journal: [REDACTED]", serialized)
                self.assertIn("check: [REDACTED]", serialized)
                self.assertIn("Missing behavior [REDACTED]", serialized)
                self.assertIn(f"{id_prefix}[[REDACTED]]", serialized)
                self.assertIn(f"{id_prefix}[token=fixture-label]", serialized)
                self.assertIn("tests/test_feature.py::test_behavior", serialized)
        with self.assertRaises(subprocess.CalledProcessError) as blocked:
            command("accept")
        self.assertTrue("REVIEW_NOT_PASSED" in blocked.exception.stderr, "Acceptance must require a passed FULL Review")

    def test_task_isolation_errors_context_and_real_command_sequence(self) -> None:
        version = subprocess.run(
            [str(OPENCODE), "--version"], capture_output=True, text=True, check=True
        ).stdout.strip()
        expected_version = json.loads(
            (ROOT / "package.json").read_text()
        )["engines"]["opencode"]
        self.assertEqual(version, f"opencode v{expected_version}")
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

        crapper, dryer, mutator = prepared_quality_tools(self.base)
        model = ReviewModelServer()
        self.addCleanup(model.close)
        production = OpenCodeServer(
            self.project,
            plugins=[ROOT],
            expected_plugin="agentic-kit.workflow.v0.9",
            extra_config=model.config("gpt-6.2-sol"),
            extra_environment={
                "AGENTIC_TEST_MODEL_KEY": "local-fixture-not-a-real-key",
                "AGENTIC_REVIEWER_AGENT": "reviewer",
                "PATH": "/usr/bin:/bin",
                "AGENTIC_CRAPPER_EXECUTABLE": str(crapper),
                "AGENTIC_DRYER_EXECUTABLE": str(dryer),
                "AGENTIC_MUTATOR_EXECUTABLE": str(mutator),
            },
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
            self.assertNotIn('"activeTask"', serialized)
            self.assertRegex(serialized, r"ACTIVE TASK: alpha — OPEN.*?created \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC")

            drafts = self.project / ".agentic" / "tasks" / "alpha" / "drafts"
            drafts.mkdir(parents=True, exist_ok=True)

            def accept_with_human_reply(
                text: str,
                decision: str = "once",
                before_reply=None,
                expect_failure: bool = False,
                name: str = "accept",
            ) -> None:
                with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                    command = pool.submit(
                        production.request,
                        "session.command",
                        "--param",
                        f"sessionID={session_id}",
                        "--data",
                        json.dumps({"name": name, "text": text}),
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
                            (entry for entry in entries if entry.get("action") == f"agentic.{name}"),
                            None,
                        )
                        if permission is not None:
                            break
                        if command.done():
                            command.result()
                            self.fail(f"/{name} completed without explicit human permission")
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
                        if expect_failure or decision == "reject":
                            self.fail(f"/{name} unexpectedly succeeded")

            (drafts / "spec.md").write_text(design_spec("# Native spec A"), encoding="utf-8")
            (drafts / "plan.md").write_text(design_plan("# Native plan A"), encoding="utf-8")
            command_state = production.state_home / "opencode-agentic-kit" / "v0.9"
            with sqlite_connection(database_path(command_state, self.project)) as database:
                self.assertEqual(
                    database.execute("SELECT COUNT(*) FROM approval_revisions").fetchone(),
                    (0,),
                )
            self.assertFalse((self.project / "specs/tasks/alpha/approved.md").exists())
            self.assertFalse((self.project / "plans/tasks/alpha/approved.md").exists())

            self.server.rpc("seedDesignPass", self.request(stateRoot=str(command_state)))
            published_spec = self.project / "specs/tasks/alpha/approved.md"
            production.request("session.update", "--param", f"sessionID={session_id}", "--data", json.dumps({
                "permissions": [{"action": "agentic.approve", "resource": "*", "effect": "allow"}],
            }))
            with self.assertRaises(subprocess.CalledProcessError):
                production.confirm_approval(session_id, decision="reject")
            self.assertFalse(published_spec.exists())
            denied = production.request("session.inbox.list", "--param", f"sessionID={session_id}")
            self.assertIn("OpenCode permission was declined.", json.dumps(denied))
            draft_spec = drafts / "spec.md"
            snapshot = draft_spec.read_text(encoding="utf-8")
            with self.assertRaises(subprocess.CalledProcessError) as changed:
                production.confirm_approval(
                    session_id, before_reply=lambda: draft_spec.write_text(snapshot + "\nNew behavior.\n", encoding="utf-8"),
                )
            self.assertIn("APPROVAL_DRAFT_CHANGED", changed.exception.stderr)
            self.assertFalse(published_spec.exists())
            draft_spec.write_text(snapshot, encoding="utf-8")
            production.confirm_approval(session_id, before_reply=lambda: self.assertFalse(published_spec.exists()))
            (drafts / "spec.md").write_text(design_spec("# Native spec B"), encoding="utf-8")
            (drafts / "plan.md").write_text(design_plan("# Native plan B"), encoding="utf-8")
            with self.assertRaises(subprocess.CalledProcessError):
                production.confirm_approval(session_id)
            self.server.rpc("seedDesignPass", self.request(stateRoot=str(command_state)))
            production.confirm_approval(session_id, "--replace")

            backend = self.project / ".venv" / "bin"
            backend.mkdir(parents=True)
            python = backend / "python"
            python.write_text('#!/bin/sh\nexec /usr/bin/python3 "$@"\n', encoding="utf-8")
            (self.project / "tests").mkdir(exist_ok=True)
            (self.project / "tests/test_feature.py").write_text("def test_behavior():\n assert False, 'Missing behavior'\n", encoding="utf-8")
            (self.project / "pytest.py").write_text((ROOT / "tests/fixtures/python/pytest.py").read_text(), encoding="utf-8")
            python.chmod(0o700)
            production.request(
                "session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({
                    "name": "tdd",
                    "text": "--cycle native-command --stage red --scope feature "
                            "-- python -m pytest tests/test_feature.py",
                }),
            )

            production.request(
                "session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"name": "tdd", "text": "--cycle native-command --stage red --scope regression -- python -m pytest tests/test_feature.py"}),
            )
            # Historical completeness blocks expensive Review/Finalization before any Quality run.
            for name in ("review", "finalize"):
                with self.assertRaises(subprocess.CalledProcessError) as blocked:
                    production.request("session.command", "--param", f"sessionID={session_id}", "--data", json.dumps({"name": name, "text": ""}))
                self.assertIn("TDD_INCOMPLETE", blocked.exception.stderr)
            with sqlite_connection(database_path(command_state, self.project)) as database:
                self.assertEqual(database.execute("SELECT count(*) FROM quality_runs").fetchone(), (0,))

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
            (self.project / "pytest.py").write_text((ROOT / "tests/fixtures/python/pytest.py").read_text(), encoding="utf-8")
            (self.project / "tests/test_feature.py").write_text("def test_behavior():\n assert True\n", encoding="utf-8")
            quality_source = self.project / "quality_sample.py"
            quality_tests = self.project / "tests" / "test_quality_sample.py"
            quality_tests.parent.mkdir(exist_ok=True)
            quality_source.write_text("VALUE = 1\n", encoding="utf-8")
            quality_tests.write_text("def test_value():\n    assert True\n", encoding="utf-8")
            (self.project / ".gitignore").write_text("local_only.py\ntest_local_only.py\n", encoding="utf-8")
            (self.project / "local_only.py").write_text("VALUE = 1\n", encoding="utf-8")
            (quality_tests.parent / "test_local_only.py").write_text(
                "def test_local():\n    raise AssertionError\n", encoding="utf-8"
            )
            production.request(
                "session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"name": "gate", "text": "fast"}),
            )
            for stage in ("green", "refactor"):
                for scope in ("regression", "feature"):
                    production.request(
                        "session.command", "--param", f"sessionID={session_id}",
                        "--data", json.dumps({
                            "name": "tdd",
                            "text": f"--cycle native-command --stage {stage} --scope {scope} -- python -m pytest tests/test_feature.py",
                        }),
                    )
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

            with sqlite_connection(database_path(command_state, self.project)) as database:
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
                    "SELECT status, commands_json, wheel_json, sources_json, tests_json FROM quality_runs ORDER BY sequence"
                ).fetchall()
                self.assertEqual(len(quality), 2)
                self.assertEqual([row[0] for row in quality], ["passed", "passed"])
                self.assertEqual(len(json.loads(quality[0][1])), 8)
                self.assertEqual(json.loads(quality[0][2])["status"], "not_run")
                self.assertIn("quality_sample.py", json.loads(quality[0][3]))
                self.assertIn("tests/test_quality_sample.py", json.loads(quality[0][4]))
                self.assertNotIn("local_only.py", json.loads(quality[0][3]))
                self.assertNotIn("tests/test_local_only.py", json.loads(quality[0][4]))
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

            with sqlite_connection(database_path(command_state, self.project)) as database:
                self.assertEqual(
                    database.execute(
                        "SELECT status FROM quality_runs ORDER BY sequence DESC LIMIT 2"
                    ).fetchall(),
                    [("passed",), ("aborted",)],
                )

            (self.project / "pytest.py").write_text((ROOT / "tests/fixtures/python/pytest.py").read_text(), encoding="utf-8")
            (self.project / "coverage.py").write_text(
                "import pathlib\n"
                "import sys\n"
                "root = pathlib.Path.cwd().resolve()\n"
                "if '--version' in sys.argv:\n"
                "    print('Coverage.py, version 7.0.0')\n"
                "elif 'lcov' in sys.argv:\n"
                "    output = pathlib.Path(sys.argv[sys.argv.index('-o') + 1])\n"
                "    includes = next(arg for arg in sys.argv if arg.startswith('--include='))\n"
                "    sources = [root / name for name in includes.split('=', 1)[1].split(',')]\n"
                "    output.write_text(''.join(\n"
                "        f'SF:{path}\\nDA:1,1\\nend_of_record\\n' for path in sorted(sources)\n"
                "    ))\n",
                encoding="utf-8",
            )
            try:
                production.request(
                    "session.command", "--param", f"sessionID={session_id}",
                    "--data", json.dumps({"name": "gate", "text": "verify"}),
                    timeout=20,
                )
            except subprocess.CalledProcessError as error:
                self.fail(error.stderr)
            production.request(
                "session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"name": "ready", "text": "verify"}),
            )
            messages = production.request(
                "session.inbox.list", "--param", f"sessionID={session_id}"
            )
            serialized = json.dumps(messages, ensure_ascii=False)
            self.assertIn("QUALITY GATE VERIFY: PASS", serialized)
            self.assertIn("dryer — PASS", serialized)
            self.assertIn("VERIFY READY: CURRENT", serialized)
            review_request = self.request(
                stateRoot=str(command_state),
                crapperPath=str(crapper),
                dryerPath=str(dryer),
            )
            completed_review = self.server.rpc(
                "reviewLifecycle", {**review_request, "action": "complete"}
            )
            review_record = completed_review["record"]
            self.assertEqual(review_record["status"], "passed")
            self.assertEqual(completed_review["criteria"], ["AC1"])
            self.assertEqual(completed_review["tddStages"], ["red", "red", "green", "green", "refactor", "refactor"])
            self.assertEqual(review_record["qualityRunId"], completed_review["qualityRunId"])
            self.assertEqual([(row["level"], row["status"]) for row in completed_review["previousQuality"]],
                             [("fast", "historical")])
            self.server.close()
            self.server = OpenCodeServer(self.project)
            self.assertEqual(
                self.server.rpc("reviewLifecycle", {**review_request, "action": "ready"}),
                review_record,
            )
            def status():
                production.request(
                    "session.command", "--param", f"sessionID={session_id}",
                    "--data", json.dumps({"name": "task", "text": "status"}),
                )
                return production.request(
                    "session.inbox.list", "--param", f"sessionID={session_id}"
                )["data"][-1]["payload"]["description"]

            with self.subTest(audit="AUD-03", state="VERIFY PASS"):
                self.assertIn("use /finalize", status())
            sample = self.project / "quality_sample.py"
            original_sample = sample.read_bytes()
            try:
                sample.write_bytes(original_sample + b"\n# Changed after Review\n")
                stale_status = status()
                self.assertIn("/implement", stale_status)
                self.assertNotIn("use /finalize", stale_status)
            finally:
                sample.write_bytes(original_sample)
            with self.subTest(audit="AUD-01", state="Dryer rejected an exit-zero result"):
                passing_dryer = dryer.read_bytes()
                try:
                    dryer.write_bytes(passing_dryer.replace(b"No duplicate candidates found.", b"DUPLICATE score=0.95"))
                    with self.assertRaises(subprocess.CalledProcessError) as failure:
                        production.request(
                            "session.command", "--param", f"sessionID={session_id}",
                            "--data", json.dumps({"name": "gate", "text": "verify"}), timeout=30,
                        )
                    self.assertIn("DRYER_DUPLICATES", failure.exception.stderr)
                    inbox = production.request("session.inbox.list", "--param", f"sessionID={session_id}")["data"]
                    report = next(
                        row["payload"] for row in reversed(inbox)
                        if "QUALITY GATE VERIFY: FAILED" in row.get("payload", {}).get("description", "")
                    )
                    self.assertIn("dryer — FAILED", report["description"])
                    self.assertIn("DUPLICATE score=0.95", report["description"])
                    self.assertNotIn("dryer — PASS", report["description"])
                    self.assertIn("crapper — PASS", report["description"])
                    self.assertEqual(report["text"], "")
                finally:
                    dryer.write_bytes(passing_dryer)
            ruff = self.project / "ruff.py"
            passing_ruff = ruff.read_text(encoding="utf-8")
            try:
                for name, argument, level in (("gate", "fast", "FAST"), ("review", "", "VERIFY"), ("finalize", "", "FULL")):
                    diagnostic = f"Fixture lint diagnostic for {name}"
                    ruff.write_text(
                        passing_ruff + f"else:\n    print({diagnostic!r} + ' token=fixture-only')\n    sys.exit(1)\n",
                        encoding="utf-8",
                    )
                    with self.assertRaises(subprocess.CalledProcessError) as failure:
                        production.request(
                            "session.command", "--param", f"sessionID={session_id}",
                            "--data", json.dumps({"name": name, "text": argument}), timeout=30,
                        )
                    self.assertIn("QUALITY_CHECK_FAILED", failure.exception.stderr)
                    inbox = production.request("session.inbox.list", "--param", f"sessionID={session_id}")["data"]
                    reports = [row["payload"] for row in inbox if f"QUALITY GATE {level}: FAILED" in row.get("payload", {}).get("description", "")]
                    self.assertTrue(reports, inbox[-3:])
                    self.assertIn(diagnostic + " token=[REDACTED]", reports[-1]["description"])
                    self.assertNotIn("fixture-only", json.dumps(reports[-1]))
            finally:
                ruff.write_text(passing_ruff, encoding="utf-8")

            def command_with_held_reviewer(name, started):
                def command(target):
                    return production.request(
                        "session.command", "--param", f"sessionID={target}",
                        "--data", json.dumps({"name": name, "text": ""}), timeout=90,
                    )

                model.hold_review = True
                model.hold_started.clear()
                model.hold_release.clear()
                with (production.events() as events, concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool):
                    running = pool.submit(command, session_id)
                    try:
                        self.assertTrue(model.hold_started.wait(20), "independent Reviewer did not reach its barrier")
                        messages = []
                        for line in events:
                            if not line.startswith(b"data:"):
                                continue
                            event = json.loads(line[5:])
                            notice = workflow_progress(event, session_id)
                            if notice is not None:
                                messages.append(notice)
                                if messages[-1] == started:
                                    break
                        self.assertEqual(messages[0], f"{name.upper()}: command accepted")
                        self.assertEqual(messages[-1], started)
                        self.assertFalse(running.done(), "Review was complete when progress arrived")
                        if name == "finalize":
                            self.assertIn("FINALIZE: FULL running mutator", messages)
                        else:
                            with self.assertRaises(subprocess.CalledProcessError) as duplicate:
                                command(second_session)
                            self.assertIn("already running", duplicate.exception.stderr)
                    finally:
                        model.hold_review = False
                        model.hold_release.set()
                    running.result()

            # Native command: real session, real tool dispatch, real Core publication.
            production.request(
                "session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"name": "gate", "text": "fast"}),
            )
            model.mode = "reject"
            production.request(
                "session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"name": "review", "text": ""}), timeout=60,
            )
            rejected = production.request("session.inbox.list", "--param", f"sessionID={session_id}")
            output = rejected["data"][-1]["payload"]["description"]
            self.assertIn("REVIEW VERIFY: REJECT", output)
            self.assertIn("Reviewer model: review-fixture/gpt-6.2-sol · Effort: default", output)
            self.assertIn("MAJOR · AC1 · quality_sample.py:1", output)
            self.assertIn("Cover empty input before retrying.", output)
            self.assertIn("Previous FAST: CURRENT", output)
            self.assertIn("Continue /implement to resolve", status())
            model.mode = "exception"
            production.request(
                "session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"name": "review", "text": ""}), timeout=60,
            )
            inbox = production.request("session.inbox.list", "--param", f"sessionID={session_id}")["data"]
            exception = next(
                row["payload"] for row in reversed(inbox)
                if "REVIEW VERIFY: EXCEPTION" in row.get("payload", {}).get("description", "")
            )
            self.assertIn('"token":"[REDACTED]"', exception["description"])
            self.assertNotIn("fixture review token", json.dumps(exception))
            self.assertIn("retry /review", status())
            model.mode = "pass"
            command_with_held_reviewer("review", "REVIEW: starting independent Reviewer")
            first_review = " ".join(str(item.get("content", "")) for item in model.review_requests[0]["messages"])
            self.assertIn('"previousQuality":[{"level":"fast","status":"current"', first_review)
            self.assertNotIn("command accepted", first_review)
            with sqlite_connection(database_path(command_state, self.project)) as database:
                native_review = database.execute(
                    "SELECT id, session_id, status, result_json, quality_run_id FROM review_runs "
                    "ORDER BY sequence DESC LIMIT 1"
                ).fetchone()
            self.assertEqual(native_review[2], "passed")
            self.assertNotEqual(native_review[1], session_id)
            self.assertNotEqual(native_review[4], review_record["qualityRunId"])
            self.assertEqual(json.loads(native_review[3])["summary"], "Runtime fixture conclusion")
            self.assertGreaterEqual(len(model.review_requests), 4)
            for body in model.review_requests:
                self.assertEqual(body["model"], "gpt-6.2-sol")
                names = {tool.get("function", {}).get("name") for tool in body.get("tools", [])}
                self.assertEqual(names, model.tool_names)
            reviewer = production.request("session.get", "--param", f"sessionID={native_review[1]}")
            reviewer = reviewer.get("data", reviewer)
            self.assertIsNone(reviewer.get("parentID"))
            self.assertTrue(reviewer["metadata"]["agenticKitReviewer"])
            for name, text in [("task", "new forbidden"), ("gate", "verify"), ("approve", ""), ("review", ""), ("finalize", ""), ("accept", "")]:
                with self.assertRaises(subprocess.CalledProcessError):
                    production.request(
                        "session.command", "--param", f"sessionID={native_review[1]}",
                        "--data", json.dumps({"name": name, "text": text}),
                    )
            messages = production.request("session.inbox.list", "--param", f"sessionID={session_id}")
            self.assertIn("REVIEW VERIFY: PASS", json.dumps(messages))
            production.request(
                "session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"name": "gate", "text": "full"}),
                timeout=20,
            )
            production.request(
                "session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"name": "ready", "text": "full"}),
            )
            messages = production.request(
                "session.inbox.list", "--param", f"sessionID={session_id}"
            )
            serialized = json.dumps(messages, ensure_ascii=False)
            self.assertIn("QUALITY GATE FULL: PASS", serialized)
            self.assertIn("FULL READY: CURRENT", serialized)
            with sqlite_connection(database_path(command_state, self.project)) as database:
                full = database.execute(
                    "SELECT commands_json, mutation_json FROM quality_runs "
                    "WHERE level = 'full' ORDER BY sequence DESC LIMIT 1"
                ).fetchone()
                self.assertEqual(len(json.loads(full[0])), 18)
                mutation = json.loads(full[1])
                self.assertEqual(mutation["status"], "verified")
                self.assertEqual(mutation["processed"], 2)
                mutation["score"] = 0.5
                database.execute(
                    "UPDATE quality_runs SET mutation_json = ? WHERE level = 'full'",
                    (json.dumps(mutation),),
                )
                database.commit()
            with self.assertRaises(subprocess.CalledProcessError):
                production.request(
                    "session.command", "--param", f"sessionID={session_id}",
                    "--data", json.dumps({"name": "ready", "text": "full"}),
                )
            production.request(
                "session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"name": "gate", "text": "full"}),
                timeout=20,
            )
            with sqlite_connection(database_path(command_state, self.project)) as database:
                verify = database.execute(
                    "SELECT status, commands_json, coverage_json, crapper_json, dryer_json, wheel_json "
                    "FROM quality_runs WHERE level = 'verify' ORDER BY sequence DESC LIMIT 1"
                ).fetchone()
                self.assertEqual(verify[0], "passed")
                self.assertEqual(len(json.loads(verify[1])), 16)
                self.assertEqual(json.loads(verify[2])["status"], "verified")
                self.assertEqual(json.loads(verify[3])["threshold"], 10)
                self.assertEqual(json.loads(verify[4])["threshold"], 0.8)
                self.assertEqual(json.loads(verify[5])["status"], "not_applicable")
                commands = json.loads(verify[1])
                original_commands = verify[1]
                commands[7]["command"] = ["/bin/true"]
                database.execute(
                    "UPDATE quality_runs SET commands_json = ? WHERE level = 'verify'",
                    (json.dumps(commands),),
                )
                database.commit()
            with self.assertRaises(subprocess.CalledProcessError):
                production.request(
                    "session.command", "--param", f"sessionID={session_id}",
                    "--data", json.dumps({"name": "ready", "text": "verify"}),
                )
            with sqlite_connection(database_path(command_state, self.project)) as database:
                database.execute(
                    "UPDATE quality_runs SET commands_json = ? WHERE level = 'verify'",
                    (original_commands,),
                )
                database.commit()
            coverage = json.loads(verify[2])
            coverage_artifact = self.project.joinpath(*coverage["artifact"].split("/"))
            coverage_artifact.write_text("tampered\n", encoding="utf-8")
            self.assertNotIn("use /finalize", status())
            with self.assertRaises(subprocess.CalledProcessError):
                production.request(
                    "session.command", "--param", f"sessionID={session_id}",
                    "--data", json.dumps({"name": "ready", "text": "verify"}),
                )
            production.request(
                "session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"name": "gate", "text": "verify"}),
                timeout=20,
            )
            # A newer successful VERIFY cannot silently revive the old Review.
            stale_review = self.server.rpc("reviewLifecycle", {
                **review_request, "action": "ready", "captureErrors": True,
            })
            self.assertEqual(stale_review["error"]["code"], "STALE_REVIEW")
            self.assertIn("use /review", status())
            model.mode = "missing"
            with self.assertRaises(subprocess.CalledProcessError):
                production.request(
                    "session.command", "--param", f"sessionID={session_id}",
                    "--data", json.dumps({"name": "review", "text": ""}), timeout=90,
                )
            with sqlite_connection(database_path(command_state, self.project)) as database:
                failed_review = database.execute(
                    "SELECT status, result_json FROM review_runs ORDER BY sequence DESC LIMIT 1"
                ).fetchone()
            self.assertEqual(failed_review, ("aborted", None))

            with sqlite_connection(database_path(command_state, self.project)) as database:
                latest = database.execute(
                    "SELECT coverage_json FROM quality_runs WHERE level = 'verify' "
                    "ORDER BY sequence DESC LIMIT 1"
                ).fetchone()
            latest_coverage = json.loads(latest[0])
            self.project.joinpath(*latest_coverage["artifact"].split("/")).unlink()
            with self.assertRaises(subprocess.CalledProcessError):
                production.request(
                    "session.command", "--param", f"sessionID={session_id}",
                    "--data", json.dumps({"name": "ready", "text": "verify"}),
                )
            production.request(
                "session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"name": "gate", "text": "verify"}),
                timeout=20,
            )
            with sqlite_connection(database_path(command_state, self.project)) as database:
                database.execute(
                    "UPDATE quality_runs SET wheel_json = ? WHERE id = "
                    "(SELECT id FROM quality_runs WHERE level = 'verify' "
                    "ORDER BY sequence DESC LIMIT 1)",
                    (json.dumps({
                        "applicable": True, "status": "verified", "reason": "forged",
                    }),),
                )
                database.commit()
            with self.assertRaises(subprocess.CalledProcessError):
                production.request(
                    "session.command", "--param", f"sessionID={session_id}",
                    "--data", json.dumps({"name": "ready", "text": "verify"}),
                )
            production.request(
                "session.command", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"name": "gate", "text": "verify"}),
                timeout=20,
            )
            verify_race = self.project / ".agentic" / "verify-race-started"
            (self.project / "ruff.py").write_text(
                "import os\n"
                "import sys\n"
                "import time\n"
                f"marker = {str(verify_race)!r}\n"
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
            with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                older_verify = pool.submit(
                    production.request,
                    "session.command", "--param", f"sessionID={session_id}",
                    "--data", json.dumps({"name": "gate", "text": "verify"}),
                    timeout=20,
                )
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline and not verify_race.exists():
                    time.sleep(0.02)
                self.assertTrue(verify_race.exists(), "older VERIFY run did not start")
                production.request(
                    "session.command", "--param", f"sessionID={second_session}",
                    "--data", json.dumps({"name": "gate", "text": "verify"}),
                    timeout=20,
                )
                with self.assertRaises(subprocess.CalledProcessError):
                    older_verify.result(timeout=20)
            with sqlite_connection(database_path(command_state, self.project)) as database:
                self.assertEqual(
                    database.execute(
                        "SELECT status FROM quality_runs WHERE level = 'verify' "
                        "ORDER BY sequence DESC LIMIT 2"
                    ).fetchall(),
                    [("passed",), ("aborted",)],
                )
            # Mutation failures must preserve structured audit evidence in SQLite.
            good_mutator = mutator.read_bytes()
            good_coverage = (self.project / "coverage.py").read_bytes()
            mutator.write_text(
                "#!/usr/bin/python3\n"
                "import pathlib, sys\n"
                "if '--help' in sys.argv:\n"
                "    print('Usage: mutator')\n"
                "elif pathlib.Path('target/coverage/python/lcov.info').is_file():\n"
                "    print('Total sample 1 1 0 2 50.0%')\n"
                "    raise SystemExit(3)\n"
                "else:\n"
                "    raise SystemExit('missing run coverage')\n",
                encoding="utf-8",
            )
            with self.assertRaises(subprocess.CalledProcessError):
                production.request(
                    "session.command", "--param", f"sessionID={session_id}",
                    "--data", json.dumps({"name": "gate", "text": "full"}),
                    timeout=20,
                )
            with sqlite_connection(database_path(command_state, self.project)) as database:
                failed_full = database.execute(
                    "SELECT status, mutation_json FROM quality_runs WHERE level = 'full' "
                    "ORDER BY sequence DESC LIMIT 1"
                ).fetchone()
            self.assertEqual(failed_full[0], "failed")
            failed_mutation = json.loads(failed_full[1])
            self.assertEqual(failed_mutation["status"], "failed")
            self.assertEqual(failed_mutation["reason"], "SURVIVING_MUTANTS")
            self.assertEqual(failed_mutation["processed"], 2)
            self.assertEqual(failed_mutation["survived"], 1)
            self.assertEqual(failed_mutation["exitCode"], 3)
            with self.assertRaises(subprocess.CalledProcessError):
                production.request(
                    "session.command", "--param", f"sessionID={session_id}",
                    "--data", json.dumps({"name": "ready", "text": "full"}),
                )
            (self.project / "coverage.py").write_text(
                "import pathlib, sys\n"
                "if '--version' in sys.argv: print('Coverage.py, version 7.0.0')\n"
                "elif 'lcov' in sys.argv: pathlib.Path(sys.argv[sys.argv.index('-o') + 1]).write_text('')\n",
                encoding="utf-8",
            )
            with self.assertRaises(subprocess.CalledProcessError):
                production.request(
                    "session.command", "--param", f"sessionID={session_id}",
                    "--data", json.dumps({"name": "gate", "text": "verify"}),
                    timeout=20,
                )
            with self.assertRaises(subprocess.CalledProcessError):
                production.request(
                    "session.command", "--param", f"sessionID={session_id}",
                    "--data", json.dumps({"name": "ready", "text": "verify"}),
                )
            # Restore valid deterministic tools before finalization.
            mutator.write_bytes(good_mutator)
            (self.project / "coverage.py").write_bytes(good_coverage)

            def workflow(name, text="", timeout=90):
                return production.request(
                    "session.command", "--param", f"sessionID={session_id}",
                    "--data", json.dumps({"name": name, "text": text}), timeout=timeout,
                )

            def completion():
                with sqlite_connection(database_path(command_state, self.project)) as database:
                    return (
                        database.execute("SELECT completed_at FROM tasks WHERE id = 'alpha'").fetchone()[0],
                        database.execute("SELECT count(*) FROM acceptance_receipts").fetchone()[0],
                    )

            with self.assertRaises(subprocess.CalledProcessError):
                workflow("accept")
            self.assertEqual(completion(), (None, 0))
            model.mode = "missing"
            with self.assertRaises(subprocess.CalledProcessError):
                workflow("finalize")
            with self.assertRaises(subprocess.CalledProcessError):
                workflow("accept")
            self.assertEqual(completion(), (None, 0))
            model.mode = "pass"
            workflow("gate", "fast")
            workflow("gate", "verify")
            model.mode = "exception"
            workflow("finalize")
            self.assertIn("retry /finalize", status())
            model.mode = "pass"
            start = len(model.review_requests)
            command_with_held_reviewer("finalize", "FINALIZE: starting independent final Reviewer")
            inbox = production.request("session.inbox.list", "--param", f"sessionID={session_id}")["data"]
            final_output = inbox[-1]["payload"]["description"]
            self.assertIn("REVIEW FULL: PASS", final_output)
            self.assertIn("Reviewer model: review-fixture/gpt-6.2-sol · Effort: default", final_output)
            final_prompt = " ".join(str(item.get("content", "")) for item in model.review_requests[start]["messages"])
            self.assertIn('"previousQuality":[{"level":"fast","status":"current"', final_prompt)
            self.assertIn('{"level":"verify","status":"current"', final_prompt)
            self.assertEqual(completion(), (None, 0))
            with sqlite_connection(database_path(command_state, self.project)) as database:
                final_review = database.execute(
                    "SELECT id, quality_run_id, status FROM review_runs WHERE level = 'full' ORDER BY sequence DESC LIMIT 1"
                ).fetchone()
                self.assertEqual(final_review[2], "passed")
            self.assertIn("use /accept", status())
            # Even a session permission that normally allows this action must ask a human.
            production.request(
                "session.update", "--param", f"sessionID={session_id}",
                "--data", json.dumps({"permissions": [
                    {"action": "agentic.accept", "resource": "*", "effect": "allow"},
                ]}),
            )
            accept_with_human_reply("", "reject", name="accept")
            self.assertEqual(completion(), (None, 0))
            with self.assertRaises(subprocess.CalledProcessError):
                workflow("accept", "wrong-review-id")
            # A pending independent VERIFY Review must also block task completion.
            pending_request = self.request(stateRoot=str(command_state), taskId="pending-accept")
            self.server.rpc("reviewReservation", {**pending_request, "action": "reserve"})
            accept_with_human_reply("", expect_failure=True, name="accept")
            self.assertEqual(completion(), (None, 0))
            # Restarting the owner must not leave this other-level Review blocking Acceptance forever.
            self.server.close()
            self.server = OpenCodeServer(self.project)
            accept_with_human_reply("", before_reply=lambda: workflow("gate", "full"), expect_failure=True, name="accept")
            self.assertEqual(completion(), (None, 0))
            self.assertNotIn("use /accept", status())
            with self.assertRaises(subprocess.CalledProcessError):
                workflow("accept")
            workflow("finalize")
            self.assertEqual(completion(), (None, 0))
            with sqlite_connection(database_path(command_state, self.project)) as database:
                final_review = database.execute(
                    "SELECT id, quality_run_id, status FROM review_runs WHERE level = 'full' ORDER BY sequence DESC LIMIT 1"
                ).fetchone()
            accept_with_human_reply(final_review[0], name="accept")
            accepted_at, count = completion()
            self.assertIsNotNone(accepted_at)
            self.assertEqual(count, 1)
            with sqlite_connection(database_path(command_state, self.project)) as database:
                self.assertEqual(database.execute(
                    "SELECT task_id, review_id, quality_run_id, accepted_at, session_id FROM acceptance_receipts"
                ).fetchone(), ("alpha", final_review[0], final_review[1], accepted_at, session_id))
            workflow("accept", timeout=10)
            self.assertEqual(completion(), (accepted_at, 1))
            completed_status = status()
            self.assertIn("COMPLETED", completed_status)
            self.assertIn("/task new <id>", completed_status)
            with self.assertRaises(subprocess.CalledProcessError):
                workflow("finalize")
        finally:
            production.close()


if __name__ == "__main__":
    unittest.main()
