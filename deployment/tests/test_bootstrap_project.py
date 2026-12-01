"""First-project setup never imports live databases or uses real account credentials."""
from contextlib import closing
from copy import deepcopy
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import bootstrap_project as bootstrap
from deployment_identity import DeploymentIdentity
import project_service as manager
import repository_state as state
import switch_repository as switch


class FakeApi:
    def __init__(self, directory):
        self.directory = directory
        self.calls = []
        self.projects = []
        self.revisions = {"source:github": 0, "executor": 0, "policy": 0}
        self.lost_response = None
        self.value = {"paused": False, "sources": {"github": {"enabled": True, "config": {
            "repository": "", "cli": "gh", "observeIssues": False, "observePulls": False,
            "observeComments": False, "observeCi": False}}},
            "policy": {"rules": [{"id": "own-rule", "instruction": "Preserve this rule", "enabled": True, "name": "Own"}], "sources": {}},
            "eval": {"mode": "observe", "model": {"provider": "custom", "model": "chosen"}},
            "executor": {"directory": "", "prepare": "", "model": {"provider": "custom", "model": "chosen"},
                         "maxWorkers": 1, "blockedCommands": ["dangerous"]}}
        directory.mkdir(parents=True)
        with closing(sqlite3.connect(directory / state.DB)) as db:
            db.executescript("""CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT);
                CREATE TABLE ticket(id TEXT,value TEXT); CREATE TABLE trigger(id TEXT,value TEXT);
                CREATE TABLE thread(key TEXT,value TEXT); CREATE TABLE outbox(id TEXT,value TEXT);
                CREATE TABLE effect(key TEXT,value TEXT);""")
            db.execute("INSERT INTO kv VALUES ('schema','11')")
            db.execute("INSERT INTO kv VALUES ('settings-revision','1')")
            db.commit()
        self.persist()

    def persist(self):
        with closing(sqlite3.connect(self.directory / state.DB)) as db:
            db.execute("INSERT OR REPLACE INTO kv VALUES ('settings-version:1',?)",
                       (json.dumps({"revision": 1, "settings": self.value}),))
            db.commit()

    def settings(self):
        return {"blocks": {name: {"value": deepcopy(self.value[name]), "revision": self.revisions[name]}
                           for name in ("policy", "executor")}, "sources": [
            {"id": "github", "installed": True, "value": deepcopy(self.value["sources"]["github"]),
             "revision": self.revisions["source:github"]}]}

    def request(self, method, route, body=None):
        self.calls.append((method, route, deepcopy(body)))
        if (method, route) == ("GET", "state"):
            return {"setup": {"machine": {"stateDir": str(self.directory)}}}
        if (method, route) == ("GET", "projects"):
            return {"projects": self.projects}
        if (method, route) == ("POST", "projects/configure"):
            self.projects.append({"repository": body["repository"], "repositoryId": "42", "chatId": None})
            return {"project": self.projects[-1]}
        if (method, route) == ("POST", "executor/pause"):
            self.value["paused"] = body["paused"]
        elif method == "PUT":
            block = route.removeprefix("settings/")
            if body["revision"] != self.revisions[block]:
                raise ValueError("conflict")
            if block.startswith("source:"):
                self.value["sources"][block.removeprefix("source:")] = deepcopy(body["value"])
            else:
                self.value[block] = deepcopy(body["value"])
            self.revisions[block] += 1
        else:
            raise AssertionError((method, route))
        self.persist()
        if self.lost_response == route:
            self.lost_response = None
            raise ValueError("response lost after commit")
        return {"saved": True}


class FreshBootstrap(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.directory = self.home / ".dsh/state/github-42"
        self.clone = self.home / "src/github-42"
        self.workspace = self.home / "workspaces/github-42"
        self.profile = self.home / "profile.yml"
        self.api = FakeApi(self.directory)
        patches = [patch.object(switch, "HOME", self.home), patch.object(switch, "STATES", self.directory.parent),
                   patch.object(switch, "PROFILE", self.profile),
                   patch.object(switch, "identity", return_value=DeploymentIdentity("fixture-bot")),
                   patch.object(switch, "inspect_repository", return_value=("team/first", 42)),
                   patch.object(switch, "snapshot_config", return_value=(b"profile", self.directory)),
                   patch.object(bootstrap, "snapshot_config", return_value=(b"profile", self.directory)),
                   patch.object(switch, "check_clone")]
        for item in patches:
            item.start()
            self.addCleanup(item.stop)

    def test_configures_via_api_preserving_model_rules_and_explicit_pause(self):
        result = bootstrap.configure("team/first", ["alice"], self.api, read_only_rule=True)
        self.assertEqual(result["status"], "configured")
        self.assertTrue(result["paused"])
        mutations = [call for call in self.api.calls if call[0] != "GET"]
        self.assertEqual(mutations[0], ("POST", "executor/pause", {"paused": True}))
        self.assertEqual(len(mutations), 4)
        saved = state.project_settings(self.directory)
        self.assertEqual(saved["executor"]["model"], {"provider": "custom", "model": "chosen"})
        self.assertEqual(saved["executor"]["blockedCommands"], ["dangerous"])
        self.assertEqual(saved["executor"]["maxWorkers"], 1)
        self.assertEqual([rule["id"] for rule in saved["policy"]["rules"]], ["own-rule", "bootstrap-read-only"])
        self.assertEqual(saved["policy"]["sources"]["github"]["allowed"], [{"id": "alice"}])
        state.validate_target(self.directory, "team/first", self.clone, self.workspace)

    def test_repeated_configure_does_not_pause_or_rewrite_active_project(self):
        bootstrap.configure("team/first", ["alice"], self.api, read_only_rule=True)
        self.api.value["paused"] = False
        self.api.persist()
        self.api.calls.clear()
        revisions = dict(self.api.revisions)
        result = bootstrap.configure("team/first", ["alice"], self.api, read_only_rule=True)
        self.assertEqual(result["status"], "already-configured")
        self.assertFalse(result["paused"])
        self.assertEqual(self.api.revisions, revisions)
        self.assertTrue(all(call[0] == "GET" for call in self.api.calls))

    def test_lost_mutation_response_can_resume_without_overwriting_saved_step(self):
        self.api.lost_response = "settings/source:github"
        with self.assertRaisesRegex(ValueError, "response lost"):
            bootstrap.configure("team/first", ["alice"], self.api)
        self.assertEqual(self.api.revisions["source:github"], 1)
        bootstrap.configure("team/first", ["alice"], self.api)
        self.assertEqual(self.api.revisions, {"source:github": 1, "executor": 1, "policy": 1})

    def test_refuses_changed_repository_permissions_and_execution_before_mutation(self):
        for mutate in (lambda value: value["sources"]["github"]["config"].update(repository="foreign/repo"),
                       lambda value: value["executor"].update(prepare="run-something-else"),
                       lambda value: value["policy"]["sources"].update(github={"allowed": [{"id": "bob"}]})):
            before = deepcopy(self.api.value)
            mutate(self.api.value)
            with self.assertRaises(ValueError):
                bootstrap.configure("team/first", ["alice"], self.api)
            self.assertTrue(all(call[0] == "GET" for call in self.api.calls))
            self.api.value = before
            self.api.calls.clear()

    def test_pending_work_prevents_partial_initialization(self):
        with closing(sqlite3.connect(self.directory / state.DB)) as db:
            db.execute("INSERT INTO ticket VALUES ('running', '{}')")
            db.commit()
        with self.assertRaisesRegex(ValueError, "open tickets"):
            bootstrap.configure("team/first", ["alice"], self.api)
        self.assertTrue(all(call[0] == "GET" for call in self.api.calls))

    def test_active_service_prevents_preparation_before_any_clone(self):
        with patch.object(bootstrap.subprocess, "run", return_value=SimpleNamespace(returncode=0, stdout="active\n")), \
                patch.object(switch, "clone_repo") as clone:
            with self.assertRaisesRegex(ValueError, "Stop superagent.service"):
                bootstrap.prepare("team/first")
            clone.assert_not_called()

    def test_repeated_prepare_retains_primary_database_and_profile(self):
        before = (self.directory / state.DB).read_bytes()
        with patch.object(bootstrap, "require_stopped"), patch.object(switch, "clone_repo") as clone, \
                patch.object(bootstrap, "replace_state") as replace:
            bootstrap.prepare("team/first")
            clone.assert_called_once_with(self.clone, "team/first")
            replace.assert_not_called()
        self.assertEqual((self.directory / state.DB).read_bytes(), before)

    def test_register_is_api_only_and_repeat_retains_existing_chat_binding(self):
        bootstrap.configure("team/first", ["alice"], self.api)
        bootstrap.register("team/first", self.api)
        self.api.projects[0]["chatId"] = "oc_later"
        self.api.calls.clear()
        result = bootstrap.register("team/first", self.api)
        self.assertEqual(result["status"], "already-registered")
        self.assertEqual(self.api.projects[0]["chatId"], "oc_later")
        self.assertTrue(all(call[0] == "GET" for call in self.api.calls))

    def test_github_only_primary_registration_never_calls_feishu(self):
        bootstrap.configure("team/first", ["alice"], self.api)
        registry = manager.Registry(self.home / ".dsh/project-manager/registry.sqlite")
        controller = manager.Controller(registry, Mock())
        with patch.object(manager, "routing_manifest", return_value=None), \
                patch.object(manager, "snapshot_config", return_value=(b"", self.directory)), \
                patch.object(manager, "list_chats", side_effect=AssertionError("No Feishu credentials")), \
                patch.object(controller, "status", return_value={}):
            controller.configure("team/first", None, None, None)
        self.assertEqual(registry.project("team/first")["repositoryId"], "42")
        self.assertEqual(switch.template_state(), self.directory)
        with registry.db() as db:
            db.execute("UPDATE projects SET repository='other/identity' WHERE repositoryId='42'")
        with self.assertRaisesRegex(ValueError, "identity do not match"):
            switch.template_state()

    def test_github_only_mode_cannot_unbind_feishu_or_create_empty_satellite(self):
        bootstrap.configure("team/first", ["alice"], self.api)
        registry = manager.Registry(self.home / "registry.sqlite")
        controller = manager.Controller(registry, Mock())
        with patch.object(manager, "routing_manifest", return_value=None), \
                patch.object(manager, "snapshot_config", return_value=(b"", self.directory)), \
                patch.object(manager, "list_chats", side_effect=AssertionError("No Feishu request")):
            self.api.value["sources"]["feishu"] = {"enabled": True, "config": {"chats": []}}
            self.api.persist()
            with self.assertRaisesRegex(ValueError, "已有飞书"):
                controller.configure("team/first", None, None, None)
            with patch.object(switch, "locations", return_value=(self.home / "other", self.clone, self.workspace)):
                with self.assertRaisesRegex(ValueError, "附属项目"):
                    controller.configure("team/first", None, None, None)
        self.assertEqual(registry.projects(), [])


if __name__ == "__main__":
    unittest.main()
