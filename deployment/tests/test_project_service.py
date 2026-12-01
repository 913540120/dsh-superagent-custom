from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import project_service as projects
import repository_state as state
from test_repository_switch import IDENTITY, make_source


class ProjectRegistration(unittest.TestCase):
    def setUp(self):
        identity = mock.patch.object(projects.switch, "identity", return_value=IDENTITY)
        identity.start()
        self.addCleanup(identity.stop)
        tmp = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1])
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.registry = projects.Registry(self.base / "registry.sqlite")
        self.a = {"chatId": "oc_a", "chatName": "同名群"}
        self.b = {"chatId": "oc_b", "chatName": "同名群"}

    def test_idempotence_unique_stable_ids_and_persistence(self):
        self.registry.register("user/a", 10, self.a)
        self.registry.register("user/b", 20, self.b)
        renamed = self.registry.register("user/a", 10, {**self.a, "chatName": "新群名"})
        self.assertEqual(projects.Registry(self.registry.path).project("USER/A"), renamed)
        for repo, repo_id, chat in [("user/a", 10, self.b), ("user/z", 30, self.a),
                                   ("user/a", 11, self.a)]:
            with self.assertRaises(projects.Conflict):
                self.registry.register(repo, repo_id, chat)
        self.assertEqual(len(self.registry.projects()), 2)

    def test_concurrent_registration_cannot_bind_group_twice(self):
        errors = []
        barrier = threading.Barrier(2)
        def register(index):
            barrier.wait()
            try:
                self.registry.register(f"user/project{index}", index, self.a)
            except projects.Conflict:
                errors.append(index)
        workers = [threading.Thread(target=register, args=(i,)) for i in [10, 20]]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join()
        self.assertEqual(len(errors), 1)
        self.assertEqual(len(self.registry.projects()), 1)

    def test_jobs_are_durable_and_retries_dont_launch_twice(self):
        a = self.registry.register("user/a", 10, self.a)
        b = self.registry.register("user/b", 20, self.b)
        first, created = self.registry.begin(a, "/srv/b")
        self.assertTrue(created)
        self.assertEqual(self.registry.begin(a, "/srv/b"), (first, False))
        with self.assertRaises(projects.Conflict):
            self.registry.begin(b, "/srv/b")
        self.registry.finish(first["id"], "busy")
        self.assertEqual(self.registry.operation()["error"], "busy")
        self.assertNotIn("previousState", self.registry.operation())
        next_op, created = self.registry.begin(b, "/srv/b")
        self.registry.finish(first["id"])
        self.assertTrue(created)
        self.assertEqual(self.registry.operation(), next_op)

    def test_first_managed_state_has_only_the_new_group_and_no_original_history(self):
        old = self.base / "old"
        make_source(old)
        fresh = self.base / "fresh"
        state.prepare_state(old, fresh, "user/b", Path("/src/b"), Path("/work/b"),
                            pair=("oc_b", "新群", projects.switch.LARK))
        settings = state.project_settings(fresh)
        state.check_pair(settings, "oc_b", projects.switch.LARK)
        self.assertFalse(settings["paused"])
        policy = settings["policy"]["sources"]["feishu"]
        self.assertEqual(list(policy["admission"]), ["oc_b"])
        self.assertEqual(policy["allowed"], [{"id": "alice-fs"}])
        with self.assertRaises(ValueError):
            state.check_pair(settings, "oc_a", projects.switch.LARK)
        settings["sources"]["feishu"]["config"]["directMessages"] = True
        with self.assertRaises(ValueError):
            state.check_pair(settings, "oc_b", projects.switch.LARK)
        with closing(sqlite3.connect(fresh / state.DB)) as db:
            self.assertIsNone(db.execute("SELECT value FROM kv WHERE key='master-id'").fetchone())

    def test_cli_chat_pages_use_ids_even_with_duplicate_names(self):
        response = '{}\n{"items":[{"chat_id":"oc_a","name":"同名群"}]}\n{"items":[{"chat_id":"oc_b","name":"同名群"}]}'
        identity = json.dumps({"bot": {"open_id": IDENTITY.feishu_bot_id}})
        with mock.patch.object(projects.switch, "command", side_effect=[identity, response]):
            self.assertEqual(projects.list_chats(), [self.a, self.b])
        with mock.patch.object(projects.switch, "command", return_value='{"bot":{"open_id":"another"}}'):
            with self.assertRaisesRegex(ValueError, "身份不符"):
                projects.list_chats()

    def test_adopt_and_undo_a_legacy_project_preserves_older_settings_and_pause(self):
        template, legacy = self.base / "template", self.base / "legacy"
        make_source(template)
        state.prepare_state(template, legacy, "user/b", Path("/src/b"), Path("/work/b"))
        original = state.project_settings(legacy)
        self.assertTrue(state.never_bound(original))
        previous = state.adopt_unused_source(legacy, template, ("oc_b", "群", projects.switch.LARK))
        settings = state.project_settings(legacy)
        state.check_pair(settings, "oc_b", projects.switch.LARK)
        self.assertTrue(settings["paused"])
        state.undo_adoption(legacy, previous)
        self.assertEqual(state.project_settings(legacy), original)
        with closing(sqlite3.connect(legacy / state.DB)) as db:
            self.assertEqual(state._read(db, f"settings-version:{previous}")["settings"], original)
            self.assertEqual(state._read(db, "settings-block-revision:policy"), 2)

    def test_existing_foreign_trigger_prevents_adoption_without_deleting_history(self):
        legacy = self.base / "legacy"
        make_source(legacy)
        with closing(sqlite3.connect(legacy / state.DB)) as db, db:
            db.execute("INSERT INTO trigger VALUES ('message', ?, '')",
                       (json.dumps({"source": "feishu", "meta": {"chatId": "oc_a"}}),))
        with self.assertRaisesRegex(ValueError, "其他飞书群"):
            state.check_group_history(legacy, "oc_b")
        state.check_group_history(legacy, "oc_a")

    def test_shared_history_requires_a_durable_receipt_for_the_same_project_and_topic(self):
        project = self.base / "sdk"
        make_source(project)
        trigger = {"source": "feishu", "meta": {"chatId": "oc_group", "messageId": "om_reply",
                                                 "sharedFeishuRoot": "om_root"}}
        pool = self.base / "routing.sqlite"
        with closing(sqlite3.connect(project / state.DB)) as db, db:
            db.execute("INSERT INTO trigger VALUES ('mid', ?, '')", (json.dumps(trigger),))
        with closing(sqlite3.connect(pool)) as db, db:
            db.execute("CREATE TABLE feishu_topic(chatId,rootId,repository)")
            db.execute("CREATE TABLE feishu_message(chatId,messageId,rootId,triggerId)")
            db.execute("INSERT INTO feishu_topic VALUES ('oc_group','om_root','owner/sdk')")
            db.execute("INSERT INTO feishu_message VALUES ('oc_group','om_reply','om_root','mid')")
        with mock.patch.object(state, "ROUTING_DB", str(pool)):
            state.check_group_history(project, "oc_dedicated", "owner/sdk")
            with self.assertRaisesRegex(ValueError, "其他飞书群"):
                state.check_group_history(project, "oc_dedicated", "owner/tft")
            trigger["meta"]["sharedFeishuRoot"] = "om_other"
            with closing(sqlite3.connect(project / state.DB)) as db, db:
                db.execute("UPDATE trigger SET value=? WHERE id='mid'", (json.dumps(trigger),))
            with self.assertRaisesRegex(ValueError, "其他飞书群"):
                state.check_group_history(project, "oc_dedicated", "owner/sdk")


if __name__ == "__main__":
    unittest.main()
