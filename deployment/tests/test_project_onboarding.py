from contextlib import closing, ExitStack
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import project_runtime as runtime
import project_service as manager
import repository_state as state
from test_repository_switch import IDENTITY, make_source


class PanelOnboarding(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(patch.object(manager.switch, "identity", return_value=IDENTITY))
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1])))
        self.template = self.root / "template"
        make_source(self.template)
        self.policy(self.template, ["ou_alice", "ou_bob"])
        self.reg = manager.Registry(self.root / "registry.sqlite")
        self.controller = manager.Controller(self.reg, Mock())
        self.dedicated = {"chatId": "oc_private", "chatName": "Private"}
        self.shared = {"chatId": "oc_multi", "description": "Show onboarding in the playground",
                       "signals": ["playground fixture"], "allowedUsers": ["ou_alice"]}
        self.manifest = {"chatId": "oc_multi", "chatName": "Multi", "since": "2020-01-01T00:00:00Z",
                         "intentSince": "2021-01-01T00:00:00Z", "projects": [
                             {"repository": "org/sdk", "allowedUsers": ["ou_alice"], "intent": {"description": "SDK", "signals": ["AgentArts"]}},
                             {"repository": "org/tft", "allowedUsers": ["ou_bob"], "intent": {"description": "Game", "signals": ["DataTFT"]}}]}
        self.manifest_file = self.root / "manifest.json"
        self.manifest_file.write_text(json.dumps(self.manifest))
        self.stack.enter_context(patch.object(manager, "ROUTING_CONFIG", str(self.manifest_file)))
        self.stack.enter_context(patch.object(manager.switch, "ORIGINAL", self.template))
        self.stack.enter_context(patch.object(manager.switch, "locations", side_effect=self.locations))
        self.stack.enter_context(patch.object(manager.switch, "inspect_repository", side_effect=lambda repo: (repo, {"org/sdk": 1, "org/tft": 2, "org/play": 3}[repo])))
        self.stack.enter_context(patch.object(manager, "list_chats", return_value=[
            self.dedicated, {"chatId": "oc_extra", "chatName": "Extra"}, {"chatId": "oc_multi", "chatName": "Multi"}]))
        self.stack.enter_context(patch.object(manager, "snapshot_config", return_value=(b"", self.locations("org/sdk", 1)[0])))
        self.stack.enter_context(patch.object(manager, "ready_view", return_value=None))
        self.stack.enter_context(patch.object(manager, "WORKER_POOL", None))

    def locations(self, repo, repo_id):
        return tuple(self.root / (prefix + str(repo_id)) for prefix in ("state", "clone", "work"))

    def policy(self, path, ids):
        with closing(sqlite3.connect(path / state.DB)) as db, db:
            settings = state._settings(db)
            settings["policy"]["sources"]["feishu"]["allowed"] = [{"id": value, "name": value[3:]} for value in ids]
            state._save_pair_revision(db, settings)

    def test_third_shared_only_project_uses_same_group_without_altering_previous_projects(self):
        self.reg.register("org/sdk", 1, self.dedicated)
        self.reg.register("org/tft", 2, {"chatId": "oc_extra", "chatName": "Extra"})
        before = self.controller.status()
        p = self.controller.configure("org/play", None, self.shared, None)
        self.assertEqual((p["chatId"], p["chatName"], p["shared"]["status"]), (None, None, "pending"))
        self.assertEqual(p["shared"]["effectiveUsers"], ["ou_alice"])
        self.assertTrue(p["routingRevision"])
        after = self.controller.status()
        self.assertEqual(after["sharedFeishu"]["repositories"], ["org/sdk", "org/tft", "org/play"])
        self.assertEqual([p for p in after["projects"] if p["repository"] != "org/play"], before["projects"])
        self.assertEqual(json.loads(self.manifest_file.read_text()), self.manifest)
        project = self.reg.project("org/play")
        with (patch.object(runtime.switch, "clone_repo"), patch.object(runtime.switch, "check_clone"),
              patch.object(runtime, "INSTANCES", self.root / "instances"), patch.object(runtime, "LEGACY_SESSIONS", self.root / "sessions")):
            dest = runtime.prepare(project, runtime.FIRST_PORT, self.template)
            self.assertEqual(runtime.prepare(project, runtime.FIRST_PORT, self.template), dest)
        settings = state.project_settings(dest)
        state.check_pair(settings, None, manager.switch.LARK)
        self.assertFalse(settings["paused"])
        self.assertEqual(settings["sources"]["feishu"]["config"]["chats"], [])
        self.assertEqual(set(settings["policy"]["sources"]["feishu"]["admission"]), set())
        self.reg.reserve_port("3")
        ack_path = self.root / "routing.sqlite"
        with (patch.object(manager, "ready_view", return_value={"paused": False, "health": {"feishu": {"state": "ready"}}}),
              patch.object(manager, "repo_of", return_value="org/sdk"), patch.object(state, "ROUTING_DB", str(ack_path))):
            self.assertEqual(self.controller.status("3", details=True)["shared"]["status"], "pending")
            with closing(sqlite3.connect(ack_path)) as db, db:
                db.execute("CREATE TABLE feishu_config_applied(chatId,repository,role,revision,appliedAt)")
                db.execute("INSERT INTO feishu_config_applied VALUES('oc_multi','org/play','ingress',?,'t')", (p["routingRevision"],))
            self.assertEqual(self.controller.status("3", details=True)["shared"]["status"], "pending")
            with closing(sqlite3.connect(ack_path)) as db, db:
                db.execute("INSERT INTO feishu_config_applied VALUES('oc_multi','org/play','target',?,'t')", (p["routingRevision"],))
            self.assertEqual(self.controller.status("3", details=True)["shared"]["status"], "active")
            self.policy(dest, ["ou_bob"])
            mismatch = self.controller.status("3", details=True)["shared"]
            self.assertEqual((mismatch["effectiveUsers"], mismatch["status"]), ([], "blocked"))
            self.assertIn("授权", mismatch["reason"])
            with self.assertRaisesRegex(ValueError, "缺少项目飞书授权"):
                self.controller.configure("org/play", None, self.shared, p["routingRevision"])

    def test_editing_preserves_historical_dedicated_and_original_cutoffs(self):
        self.reg.register("org/sdk", 1, self.dedicated)
        rev = self.controller.status("1", details=True)["routingRevision"]
        original_since = self.manifest["since"]
        both = self.controller.configure("org/sdk", "oc_private", {**self.shared, "allowedUsers": ["ou_alice", "ou_bob"]}, rev)
        override = self.reg.routing("1")["1"]
        self.assertEqual(override["sharedSince"], original_since)
        self.assertIsNone(override["dedicatedSince"])
        joined = json.loads(override["userSince"])
        self.assertEqual(joined["ou_alice"], original_since)
        self.assertGreater(joined["ou_bob"], original_since)
        group_only = self.controller.configure("org/sdk", None, self.shared, both["routingRevision"])
        self.assertEqual(group_only["reservedChat"], self.dedicated)
        self.assertIsNone(group_only["chatId"])
        self.assertEqual(json.loads(self.reg.routing()["1"]["userSince"]), {"ou_alice": original_since})
        with self.assertRaisesRegex(manager.Conflict, "归属另一个"):
            self.controller.configure("org/play", "oc_private", None, None)
        with self.assertRaisesRegex(manager.Conflict, "历史专属群"):
            self.controller.configure("org/sdk", "oc_extra", None, group_only["routingRevision"])
        dedicated_only = self.controller.configure("org/sdk", "oc_private", None, group_only["routingRevision"])
        self.assertIsNone(dedicated_only["shared"])
        self.assertEqual(self.controller.status()["sharedFeishu"]["repositories"], ["org/tft"])
        self.assertIsNotNone(self.reg.routing()["1"]["dedicatedSince"])
        self.controller.configure("org/sdk", "oc_private", self.shared, dedicated_only["routingRevision"])
        reopened = manager.Registry(self.reg.path).routing()["1"]
        self.assertGreater(reopened["sharedSince"], original_since)
        self.assertEqual(json.loads(reopened["userSince"]), {"ou_alice": reopened["sharedSince"]})

    def test_concurrent_edits_compare_revisions_and_new_projects_remain_atomic(self):
        first = self.controller.configure("org/play", None, self.shared, None)
        errors = []
        gate = threading.Barrier(2)
        def save(description):
            gate.wait()
            try:
                self.controller.configure("org/play", None, {**self.shared, "description": description}, first["routingRevision"])
            except manager.Conflict as exc:
                errors.append(exc)
        threads = [threading.Thread(target=save, args=(text,)) for text in ("A", "B")]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(len(errors), 1)
        self.assertIn(self.reg.routing()["3"]["description"], ("A", "B"))
        with self.assertRaises(manager.Conflict):
            self.controller.configure("org/play", None, self.shared, None)
        for chat_id, shared in [(None, None), ("oc_multi", None), (None, {**self.shared, "chatId": "oc_other"}),
                                ("oc_absent", None), (None, {**self.shared, "signals": []}),
                                (None, {**self.shared, "allowedUsers": ["ou_mallory"]})]:
            with self.subTest(chat_id=chat_id, shared=shared), self.assertRaises(ValueError):
                self.controller.configure("org/sdk", chat_id, shared, None)
        self.assertEqual([p["repository"] for p in self.reg.projects()], ["org/play"])

    def test_old_registry_migrates_once_without_losing_runtime_or_group_claim(self):
        path = self.root / "old.sqlite"
        with closing(sqlite3.connect(path)) as db, db:
            db.executescript("""CREATE TABLE projects(repositoryId TEXT PRIMARY KEY,repository TEXT COLLATE NOCASE NOT NULL UNIQUE,
                chatId TEXT NOT NULL UNIQUE, chatName TEXT NOT NULL);
                INSERT INTO projects VALUES('1','org/sdk','oc_private','Private');
                CREATE TABLE projectRuntime(repositoryId TEXT PRIMARY KEY REFERENCES projects(repositoryId), port INTEGER UNIQUE, wanted INTEGER);
                INSERT INTO projectRuntime VALUES('1',39199,1)""")
        registry = manager.Registry(path)
        for _ in range(2):
            self.assertEqual(registry.project("ORG/SDK")["chatId"], "oc_private")
            self.assertEqual(registry.reserve_port("1"), 39199)
            self.assertEqual(registry.runtimes()["1"]["wanted"], 1)
            registry = manager.Registry(path)
        registry.configure("org/play", 3, None, self.shared, None, self.manifest)
        with registry.db() as db:
            self.assertEqual(list(db.execute("PRAGMA foreign_key_check")), [])
            self.assertEqual(db.execute("SELECT COUNT(*) FROM projects WHERE chatId IS NULL").fetchone()[0], 1)


if __name__ == "__main__":
    unittest.main()
