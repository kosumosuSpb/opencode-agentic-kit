from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest

from test_foundation_runtime import (
    ROOT, OpenCodeServer, ReviewModelServer, database_path, design_plan, design_spec,
    prepared_quality_tools, sqlite_connection,
)


class NativeImplementationTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="ak-native-implementation-")
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name)
        self.project = self.base / "project"
        self.project.mkdir()
        subprocess.run(["git", "init", "-q", self.project], check=True)
        self.state = self.base / "state"
        self.fixture = OpenCodeServer(self.project)
        self.addCleanup(self.fixture.close)
        self.model = ReviewModelServer()
        self.addCleanup(self.model.close)
        self.config = self.model.config()
        self.config["agents"]["developer"] = {"model": "review-fixture/review-fixture#budget"}
        self.config["providers"]["review-fixture"]["models"]["review-fixture"]["variants"] = [
            {"id": "budget", "body": {"temperature": 0.123}},
        ]
        self.servers = []
        self.tools = prepared_quality_tools(self.base)

    def approved(self, custom_config=False):
        self.fixture.rpc("createTask", self.data(taskId="implementation"))
        drafts = self.project / ".agentic/tasks/implementation/drafts"
        drafts.mkdir(parents=True)
        (drafts / "spec.md").write_text(design_spec("# Native Developer"))
        plan = design_plan("# Native plan")
        if custom_config:
            (self.project / "checks.ini").write_text("[pytest]\n")
            plan = plan.replace(
                '["python", "-m", "pytest", "tests/test_feature.py"]',
                '["python", "-m", "pytest", "-c", "checks.ini", "tests/test_feature.py"]',
            )
        (drafts / "plan.md").write_text(plan)
        self.fixture.rpc("approve", self.data())

    def data(self, **extra):
        return {"projectRoot": str(self.project), "stateRoot": str(self.state), **extra}

    def skill(self):
        directory = self.project / ".opencode/skills/ub-mode"
        directory.mkdir(parents=True, exist_ok=True)
        # Explicit native skill test double, never shipped or used as the production skill.
        (directory / "SKILL.md").write_text(
            "---\nname: ub-mode\ndescription: Native skill lifecycle fixture\n---\nORIGINAL_SKILL_FIXTURE\n"
        )
        return directory / "SKILL.md"

    def environment(self):
        prepared = os.environ.get("AGENTIC_EVIDENCE_PYTHON", str(ROOT / ".venv-dev/bin/python"))
        subprocess.run([prepared, "-m", "venv", "--without-pip", str(self.project / ".venv")], check=True)
        python = self.project / ".venv/bin/python"
        site = Path(subprocess.check_output([str(python), "-c", "import site; print(site.getsitepackages()[0])"], text=True).strip())
        prepared_site = subprocess.check_output([prepared, "-c", "import site; print(site.getsitepackages()[0])"], text=True).strip()
        (site / "prepared-tools.pth").write_text(prepared_site + "\n")
        # Controlled lint doubles; TDD below uses the real prepared pytest and structured adapter.
        for name in ("ruff", "mypy"):
            metadata = site / f"{name}-1.0.0.dist-info"
            metadata.mkdir()
            (metadata / "METADATA").write_text(f"Metadata-Version: 2.1\nName: {name}\nVersion: 1.0.0\n")
            (site / f"{name}.py").write_text(f"import sys\nif '--version' in sys.argv: print('{name} 1.0.0')\n")
        (self.project / "tests").mkdir(exist_ok=True)
        (self.project / "app.py").write_text("VALUE = 0\n")
        (self.project / "tests/test_feature.py").write_text(
            "import app\ndef test_behavior():\n    assert app.VALUE == 1, 'Missing behavior'\n"
        )

    def open(self):
        server = OpenCodeServer(
            self.project, plugins=[ROOT], expected_plugin="agentic-kit.workflow.v0.9", extra_config=self.config,
            extra_environment={
                "AGENTIC_STATE_ROOT": str(self.state), "AGENTIC_TEST_MODEL_KEY": "local-fixture-not-a-real-key",
                "AGENTIC_CRAPPER_EXECUTABLE": str(self.tools[0]), "AGENTIC_DRYER_EXECUTABLE": str(self.tools[1]),
                "AGENTIC_MUTATOR_EXECUTABLE": str(self.tools[2]),
            },
        )
        self.addCleanup(server.close)
        created = server.request("session.create", "--data", json.dumps({
            "location": {"directory": str(self.project)}, "agent": "build",
            "permissions": [{"action": "*", "resource": "*", "effect": "allow"}],
        }))
        self.server = server
        self.session_id = created["data"]["id"]
        return server

    def request(self, operation, data=None):
        return self.server.request(operation, "--param", f"sessionID={self.session_id}",
                                   *(("--data", json.dumps(data)) if data is not None else ()), timeout=60)

    def command(self, name, text=""):
        return self.request("session.command", {"name": name, "text": text})

    def probe(self, name, arguments):
        self.model.mode = "probe"
        self.model.probe_requests.clear()
        self.model.probe = (name, arguments)
        self.request("session.prompt", {"text": "Perform the next approved operation."})
        self.request("experimental.session.wait")
        self.assertTrue(self.model.probe_requests, self.server._server_output()[-3000:])
        outputs = []
        for body in self.model.probe_requests:
            messages = body["messages"]
            last_user = max(index for index, message in enumerate(messages) if message["role"] == "user")
            outputs.extend(message["content"] for message in messages[last_user:] if message["role"] == "tool")
        return json.dumps(outputs)

    def start(self, skill=True):
        self.model.mode = "probe"
        self.model.probe_requests.clear()
        self.model.probe = ("skill", {"id": "ub-mode"}) if skill else ("write", {"path": "app.py", "content": "VALUE = 1\n"})
        self.command("implement", "Extra context cannot waive any approved requirement")
        self.request("experimental.session.wait")

    def test_preflight_blocks_without_approval_model_skill_environment_or_with_corruption(self):
        self.open()
        self.command("task", "new implementation")
        with self.assertRaises(subprocess.CalledProcessError) as failure:
            self.command("implement")
        self.assertIn("NO_APPROVAL", failure.exception.stderr)
        self.assertFalse(self.model.probe_requests)
        drafts = self.project / ".agentic/tasks/implementation/drafts"
        drafts.mkdir(parents=True)
        (drafts / "spec.md").write_text(design_spec("# Native Developer"))
        (drafts / "plan.md").write_text(design_plan("# Native plan"))
        self.fixture.rpc("approve", self.data())
        with self.assertRaises(subprocess.CalledProcessError) as failure:
            self.command("implement")
        self.assertIn("IMPLEMENTATION_SKILL_MISSING", failure.exception.stderr)
        self.skill()
        self.server.close()
        self.open()
        with self.assertRaises(subprocess.CalledProcessError) as failure:
            self.command("implement")
        self.assertIn("IMPLEMENTATION_ENVIRONMENT_BLOCKED", failure.exception.stderr)
        self.assertIn("/env prepare", failure.exception.stderr)
        self.environment()
        approved = self.project / "specs/tasks/implementation/approved.md"
        saved = approved.read_text()
        approved.write_text("corrupt")
        with self.assertRaises(subprocess.CalledProcessError):
            self.command("implement")
        self.assertEqual(self.request("session.get")["data"]["agent"], "build")
        approved.write_text(saved)
        self.server.close()
        self.config["agents"].pop("developer")
        self.open()
        with self.assertRaises(subprocess.CalledProcessError) as failure:
            self.command("implement")
        self.assertIn("agents.developer.model", failure.exception.stderr)
        self.assertFalse(self.model.probe_requests)
        self.server.close()
        self.config["agents"]["developer"] = {"model": "review-fixture/review-fixture#budget"}
        with sqlite_connection(database_path(self.state, self.project)) as db:
            db.execute("UPDATE tasks SET completed_at = '2026-11-28T00:00:00Z'")
        self.open()
        with self.assertRaises(subprocess.CalledProcessError) as failure:
            self.command("implement")
        self.assertIn("TASK_COMPLETED", failure.exception.stderr)
        self.assertFalse(self.model.probe_requests)

    def test_native_skill_edits_tdd_continuation_fast_and_restart(self):
        self.approved()
        self.skill()
        self.environment()
        self.open()
        self.request("session.switchAgent", {"agent": "developer"})
        self.assertIn("not permitted", self.probe("write", {"path": "app.py", "content": "VALUE = 1\n"}))
        self.start(skill=False)
        self.assertEqual((self.project / "app.py").read_text(), "VALUE = 0\n")
        self.assertIn("ORIGINAL_SKILL_FIXTURE", self.probe("skill", {"id": "ub-mode"}))
        selected = self.request("session.get")["data"]
        self.assertEqual(selected["agent"], "developer")
        self.assertEqual(selected["model"], {"providerID": "review-fixture", "id": "review-fixture", "variant": "budget"})
        self.assertEqual(self.model.probe_requests[0]["temperature"], 0.123)
        context = self.probe("agentic_implementation_evidence", {})
        self.assertIn("red/feature", context)
        for scope in ("feature", "regression"):
            output = self.probe("agentic_tdd", {"cycleId": "native-command", "stage": "red", "scope": scope})
            self.assertIn('completed', output)
        before = self.rows()
        self.assertEqual(len(before), 2)
        self.server.close()
        self.open()
        self.start()
        self.assertIn("green/feature", self.probe("agentic_implementation_evidence", {}))
        self.probe("write", {"path": "app.py", "content": "VALUE = 1\n"})
        self.assertEqual((self.project / "app.py").read_text(), "VALUE = 1\n")
        for stage in ("green", "refactor"):
            for scope in ("feature", "regression"):
                output = self.probe("agentic_tdd", {"cycleId": "native-command", "stage": stage, "scope": scope})
                self.assertIn('completed', output)
        self.assertEqual(len(self.rows()), 6)
        self.assertIn("passed", self.probe("agentic_fast", {}))
        self.assertEqual(len(self.model.probe_requests), 2, "FAST tool and one final Developer response")
        self.assertIn("Use the user's language for natural-language messages",
                      json.dumps(self.model.probe_requests[0]["messages"]))
        for _ in range(10):
            inbox = self.request("session.inbox.list")["data"]
            if any("IMPLEMENTATION EVIDENCE READY" in item["payload"].get("description", "") for item in inbox):
                break
            time.sleep(0.1)
        else:
            self.fail("Implementation readiness must be visible after the Developer finishes")
        self.request("experimental.session.wait")
        self.assertEqual(len(self.model.probe_requests), 2, "The published hint must not wake the Developer")
        self.assertIn("use /review", self.probe("agentic_implementation_evidence", {}))
        self.probe("write", {"path": "app.py", "content": "VALUE = 1  # reviewed fix\n"})
        output = self.probe("agentic_current_checks", {})
        self.assertIn("completed", output)
        self.assertEqual(len(self.rows()), 6)
        self.assertEqual(self.rows()[:2], before)
        # Exact command and RED expectation cannot enter the native tool contract.
        output = self.probe("agentic_tdd", {"cycleId": "native-command", "stage": "red", "scope": "feature", "command": ["false"], "expectedFailure": "fake"})
        self.assertNotIn('"status": "completed"', output[-1000:])
        self.assertEqual(len(self.rows()), 6)
        self.request("session.switchModel", {"model": {"providerID": "review-fixture", "id": "review-fixture"}})
        self.assertIn("not permitted", self.probe("write", {"path": "app.py", "content": "wrong"}))
        self.assertIn("reviewed fix", (self.project / "app.py").read_text())

    def rows(self):
        with sqlite_connection(database_path(self.state, self.project)) as db:
            return db.execute("SELECT id, stage, scope, status FROM tdd_operations WHERE status = 'completed' ORDER BY sequence").fetchall()

    def test_native_patch_and_binding_revocation_for_task_approval_role_and_location(self):
        self.approved(custom_config=True)
        self.skill()
        self.environment()
        model_info = self.config["providers"]["review-fixture"]["models"].pop("review-fixture")
        self.config["providers"]["review-fixture"]["models"]["gpt-6.2-sol"] = model_info
        self.config["agents"]["developer"]["model"] = "review-fixture/gpt-6.2-sol#budget"
        self.config["agents"]["reviewer"]["model"] = "review-fixture/gpt-6.2-sol"
        self.config["model"] = "review-fixture/gpt-6.2-sol"
        self.open()
        self.start()
        patch = {"patchText": "*** Begin Patch\n*** Update File: app.py\n@@\n-VALUE = 0\n+VALUE = 1\n*** Add File: tests/new_fixture.txt\n+fixture\n*** End Patch"}
        self.probe("patch", patch)
        self.assertEqual((self.project / "app.py").read_text(), "VALUE = 1\n")
        self.assertEqual((self.project / "tests/new_fixture.txt").read_text().strip(), "fixture")
        self.assertIn("not permitted", self.probe("write", {
            "path": "checks.ini", "content": "[pytest]\naddopts = --ignore=tests\n",
        }))
        self.assertEqual((self.project / "checks.ini").read_text(), "[pytest]\n")
        (self.project / ".env").write_text("PATCH_SECRET_MUST_NOT_BE_READ")
        for path in (".env", "specs/tasks/implementation/approved.md", ".agentic/tasks/other/drafts/spec.md", "../outside.py"):
            output = self.probe("patch", {"patchText": f"*** Begin Patch\n*** Update File: {path}\n@@\n-old\n+new\n*** Add File: illegal.py\n+bad\n*** End Patch"})
            self.assertIn("not permitted", output)
            self.assertNotIn("PATCH_SECRET_MUST_NOT_BE_READ", output)
            self.assertFalse((self.project / "illegal.py").exists())
        self.assertIn("not permitted", self.probe("agentic_design_submit", {}))
        self.fixture.rpc("createTask", self.data(taskId="other"))
        self.assertIn("not permitted", self.probe("write", {"path": "app.py", "content": "wrong"}))
        self.fixture.rpc("useTask", self.data(taskId="implementation"))
        self.assertIn("not permitted", self.probe("write", {"path": "app.py", "content": "wrong"}))
        self.start()
        draft = self.project / ".agentic/tasks/implementation/drafts/spec.md"
        draft.write_text(design_spec("# Approved revision two"))
        self.fixture.rpc("approve", self.data(replace=True))
        self.assertIn("not permitted", self.probe("write", {"path": "app.py", "content": "wrong"}))
        self.start()
        self.request("session.switchAgent", {"agent": "build"})
        self.request("session.switchAgent", {"agent": "developer"})
        self.assertIn("not permitted", self.probe("write", {"path": "app.py", "content": "wrong"}))
        self.start()
        directory = self.project / "subdir"
        directory.mkdir()
        self.request("session.move", {"directory": str(directory)})
        self.assertIn("not permitted", self.probe("write", {"path": "app.py", "content": "wrong"}))
        self.assertEqual((self.project / "app.py").read_text(), "VALUE = 1\n")

    def test_native_tdd_cancellation_never_publishes_a_completed_run(self):
        import time
        self.approved()
        self.skill()
        self.environment()
        self.open()
        self.start()
        marker = self.project / ".agentic/started"
        (self.project / "tests/test_feature.py").write_text(
            f"import time\nfrom pathlib import Path\ndef test_behavior():\n    Path({str(marker)!r}).touch()\n    time.sleep(20)\n    assert False, 'Missing behavior'\n"
        )
        self.model.mode = "probe"
        self.model.probe_requests.clear()
        self.model.probe = ("agentic_tdd", {"cycleId": "native-command", "stage": "red", "scope": "feature"})
        self.request("session.prompt", {"text": "Run the approved RED feature."})
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline and not marker.exists():
            time.sleep(0.05)
        self.assertTrue(marker.exists(), self.server._server_output()[-3000:])
        self.request("session.interrupt")
        self.request("experimental.session.wait")
        self.assertEqual(self.rows(), [])
        with sqlite_connection(database_path(self.state, self.project)) as db:
            self.assertEqual(db.execute("SELECT status FROM tdd_operations").fetchall(), [("aborted",)])
