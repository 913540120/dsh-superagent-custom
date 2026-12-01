"""Identity pinning and explicit legacy adoption, without platform credentials."""
import json
from pathlib import Path
import stat
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import deployment_identity as config
import project_runtime as runtime
import project_service as manager
import switch_repository as switch
from test_repository_switch import IDENTITY, ORIGINAL, make_source


class DeploymentIdentity(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.path = self.root / "identity.json"
        self.path.write_text(json.dumps({"version": 1, "githubAgent": "another-team-bot"}), encoding="utf-8")
        switch.identity.cache_clear()
        self.addCleanup(switch.identity.cache_clear)

    def test_minimal_identity_has_no_implicit_feishu_or_legacy_identity(self):
        chosen = config.parse_identity({"version": 1, "githubAgent": "another-team-bot"})
        self.assertEqual(chosen.github_agent, "another-team-bot")
        self.assertIsNone(chosen.feishu_bot_id)
        self.assertIsNone(chosen.original_project)
        with patch.object(switch, "identity", return_value=chosen), patch.object(switch, "repo_of") as read:
            state, clone, work = switch.locations("different/initial", 42)
            self.assertEqual(state, switch.STATES / "github-42")
            self.assertEqual(clone, switch.HOME / "src/github-42")
            self.assertEqual(work, switch.HOME / "workspaces/github-42")
            with self.assertRaisesRegex(ValueError, "originalProject explicitly"):
                switch.original_state()
            read.assert_not_called()

    def test_rejects_ambiguous_or_malformed_administrator_configuration(self):
        bad_values = [None, [], {}, {"version": True, "githubAgent": "bot"},
                      {"version": 1, "githubAgent": ""}, {"version": 1, "githubAgent": "--any"},
                      {"version": 1, "githubAgent": "bot", "acceptAnyAccount": True},
                      {"version": 1, "githubAgent": "bot", "feishuBotId": None},
                      {"version": 1, "githubAgent": "bot", "feishuBotId": "*"}]
        for value in bad_values:
            with self.subTest(value=value), self.assertRaises(ValueError):
                config.parse_identity(value)
        for directory in ("/tmp/repo", "/home/superagent/src/../other", "/home/superagent/src/./repo",
                          "/home/superagent/src//repo", "/home/superagent/src/", "/home/superagent/src/repo\n"):
            value = {"version": 1, "githubAgent": "bot", "originalProject": {
                "repository": "team/repo", "cloneDirectory": directory}}
            with self.subTest(directory=directory), self.assertRaises(ValueError):
                config.parse_identity(value)

    def test_reads_one_root_owned_regular_file_and_caches_identity_until_restart(self):
        trusted = SimpleNamespace(st_mode=stat.S_IFREG | 0o644, st_uid=0)
        with patch.object(config.os, "fstat", return_value=trusted):
            self.assertEqual(config.load_identity(self.path).github_agent, "another-team-bot")
        with patch.object(switch, "load_identity", return_value=IDENTITY) as read:
            self.assertIs(switch.identity(), IDENTITY)
            self.assertIs(switch.identity(), IDENTITY)
            read.assert_called_once_with()

    @unittest.skipUnless(sys.platform.startswith("linux"), "POSIX root ownership is enforced on the supported Linux deployment")
    def test_refuses_non_root_owned_or_writable_or_special_files(self):
        for mode, uid in ((stat.S_IFREG | 0o644, 1000), (stat.S_IFREG | 0o664, 0),
                          (stat.S_IFREG | 0o646, 0), (stat.S_IFIFO | 0o600, 0)):
            with self.subTest(mode=mode, uid=uid), patch.object(config.os, "fstat",
                    return_value=SimpleNamespace(st_mode=mode, st_uid=uid)):
                with self.assertRaisesRegex(ValueError, "root-owned"):
                    config.load_identity(self.path)
        symlink = self.root / "link.json"
        symlink.symlink_to(self.path)
        with self.assertRaisesRegex(ValueError, "Cannot read deployment identity"):
            config.load_identity(symlink)

    def test_missing_identity_refuses_management_before_any_login_or_database_write(self):
        registry = manager.Registry(self.root / "registry.sqlite")
        registry.register("team/repo", 42, {"chatId": "oc_demo", "chatName": "Demo"})
        controller = manager.Controller(registry, Mock())
        before = registry.path.read_bytes()
        with patch.object(config, "CONFIG_PATH", self.root / "missing.json"), patch.object(switch, "command") as command:
            for action in (lambda: switch.inspect_repository("team/repo"),
                           lambda: controller.register("team/repo", "oc_demo"),
                           lambda: controller.configure("team/repo", "oc_demo", None, None),
                           lambda: controller.start("team/repo")):
                with self.assertRaisesRegex(ValueError, "administrator-managed JSON"):
                    action()
            command.assert_not_called()
        self.assertEqual(registry.path.read_bytes(), before)
        self.assertIsNone(registry.operation())

    def test_configured_github_identity_is_verified_before_repository_or_git_access(self):
        chosen = config.parse_identity({"version": 1, "githubAgent": "Another-Team-Bot"})
        info = {"id": 42, "full_name": "team/repo", "default_branch": "main", "permissions": {"push": True}}
        with patch.object(switch, "identity", return_value=chosen):
            with patch.object(switch, "command", return_value="unrelated-bot") as command:
                with self.assertRaisesRegex(ValueError, "Expected GitHub account Another-Team-Bot"):
                    switch.inspect_repository("team/repo")
                self.assertEqual(command.call_count, 1)
            with patch.object(switch, "command", side_effect=["another-team-bot", json.dumps(info), "commit refs/heads/main"]) as command:
                self.assertEqual(switch.inspect_repository("team/repo"), ("team/repo", 42))
                self.assertEqual(command.call_count, 3)

    def test_feishu_identity_is_required_and_verified_before_chat_read(self):
        minimal = config.parse_identity({"version": 1, "githubAgent": "another-team-bot"})
        with patch.object(switch, "identity", return_value=minimal), patch.object(switch, "command") as command:
            with self.assertRaisesRegex(ValueError, "Configure feishuBotId"):
                manager.list_chats()
            command.assert_not_called()
        with patch.object(switch, "identity", return_value=IDENTITY):
            with patch.object(switch, "command", return_value='{"bot":{"open_id":"ou_foreign"}}') as command:
                with self.assertRaisesRegex(ValueError, "身份不符"):
                    manager.list_chats()
                self.assertEqual(command.call_count, 1)
            with patch.object(switch, "command", side_effect=[json.dumps({"bot": {"open_id": IDENTITY.feishu_bot_id}}),
                    '{"items":[{"chat_id":"oc_demo","name":"Demo"}]}']):
                self.assertEqual(manager.list_chats(), [{"chatId": "oc_demo", "chatName": "Demo"}])

    def test_explicit_legacy_mapping_preserves_history_and_rejects_a_different_repository(self):
        original = self.root / "original"
        make_source(original)
        db = original / "orchestrator.sqlite"
        before = db.read_bytes()
        with patch.object(switch, "identity", return_value=IDENTITY), patch.object(switch, "ORIGINAL", original):
            self.assertEqual(switch.locations(ORIGINAL.upper(), 42),
                             (original, IDENTITY.original_project.clone_directory, switch.HOME / "workspaces"))
            self.assertEqual(db.read_bytes(), before)
            with patch.object(switch, "repo_of", return_value="unrelated/repo"):
                with self.assertRaisesRegex(ValueError, "does not belong"):
                    switch.locations(ORIGINAL, 42)
                self.assertEqual(manager.project_people(original), [])

    def test_missing_primary_template_is_rejected_before_clone_or_state_creation(self):
        original = self.root / "original"
        make_source(original)
        new = self.root / "new"
        minimal = config.parse_identity({"version": 1, "githubAgent": "another-team-bot"})
        with patch.object(switch, "identity", return_value=minimal), patch.object(switch, "ORIGINAL", original), \
                patch.object(switch, "snapshot_config", return_value=(b"", original)), \
                patch.object(switch, "locations", return_value=(new, self.root / "clone", self.root / "work")), \
                patch.object(switch, "inspect_repository", return_value=("team/new", 42)), \
                patch.object(switch, "clone_repo") as clone:
            with self.assertRaisesRegex(ValueError, "Initialize and register a numeric-ID primary project"):
                runtime.prepare({"repository": "team/new", "repositoryId": "42", "chatId": "oc_new", "chatName": "New"},
                                runtime.FIRST_PORT, original)
            clone.assert_not_called()
        self.assertFalse(new.exists())

    def test_listener_identity_cannot_report_ready_for_an_unconfigured_account(self):
        state = self.root / "state"
        view = {"setup": {"machine": {"stateDir": str(state)}, "problem": None,
                          "accounts": {"repository": "team/repo", "agent": "foreign-bot"}},
                "health": {"runtime": {"state": "ready"}}}
        with patch.object(switch, "identity", return_value=IDENTITY):
            self.assertFalse(switch.matches(view, (state, "team/repo")))
            view["setup"]["accounts"]["agent"] = IDENTITY.github_agent
            self.assertTrue(switch.matches(view, (state, "team/repo")))


if __name__ == "__main__":
    unittest.main()
