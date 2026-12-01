"""Offline switch checks. Run: python -B -m unittest discover -s deployment/tests"""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import repository_state as state
from deployment_identity import DeploymentIdentity, OriginalProject


ORIGINAL = "team-one/app"
DESTINATION = "team-two/app"
DB_NAME = "orchestrator.sqlite"
IDENTITY = DeploymentIdentity("fixture-agent", "ou_fixturebot",
                              OriginalProject(ORIGINAL, Path("/home/superagent/src/initial-project")))


def put(db, key, value):
    db.execute("INSERT OR REPLACE INTO kv VALUES (?,?)", (key, json.dumps(value)))


def make_source(directory):
    directory.mkdir()
    settings = {
        "paused": False,
        "sources": {
            "github": {"enabled": True, "config": {"repository": ORIGINAL,
                      "cli": "/home/superagent/.local/bin/gh-agent"}},
            "feishu": {"enabled": True, "config": {"cli": "/home/superagent/.local/bin/lark-bot",
                      "chats": [{"chatId": "old-group", "listen": "mentions"}]}},
        },
        "policy": {"rules": [], "sources": {"github": {"allowed": [{"id": "alice"}]},
                                            "feishu": {"allowed": [{"id": "alice-fs"}]}}},
        "eval": {"mode": "observe", "model": {"provider": "coding", "model": "example"}},
        "executor": {"model": {"provider": "coding", "model": "example"}, "maxWorkers": 1,
                     "blockedCommands": [], "directory": "/old/work", "prepare": "cd /old/checkout"},
    }
    with closing(sqlite3.connect(directory / DB_NAME)) as db, db:
        db.executescript("""
            CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE trigger(id TEXT PRIMARY KEY, value TEXT, at TEXT);
            CREATE TABLE ticket(id TEXT PRIMARY KEY, value TEXT);
            CREATE TABLE thread(key TEXT PRIMARY KEY, value TEXT);
            CREATE TABLE outbox(id TEXT PRIMARY KEY, value TEXT);
            CREATE TABLE effect(kind TEXT, key TEXT, value TEXT, seq INTEGER,
                generation INTEGER, attempts INTEGER, error TEXT, due INTEGER, since TEXT,
                PRIMARY KEY(kind, key));
        """)
        put(db, "schema", 11)
        put(db, "settings-revision", 7)
        put(db, "settings-version:7", {"revision": 7, "savedAt": "2026-11-17T00:00:00Z",
            "source": "panel", "settings": settings, "policyVersion": "sample",
            "policyChanged": False, "notified": []})
        put(db, "master-id", "only-in-the-old-repository")
        put(db, "github-cursor:1", "only-in-the-old-repository")
        put(db, "prompt-revision", 3)
        put(db, "prompt-version:0", {"revision": 0, "config": {"skills": {}}})
        put(db, "prompt-version:3", {"revision": 3, "config": {
            "skills": {}, "overrides": {"dispatch": {"base": "base1", "text": "Ask for a human merge."}}}})
        put(db, "prompt-built-in:base1", "Built-in dispatch instructions")
        db.execute("INSERT INTO ticket VALUES (?,?)",
                   ("old-ticket", json.dumps({"id": "old-ticket", "ended": {"by": "human"}})))
        db.execute("INSERT INTO outbox VALUES (?,?)",
                   ("old-reply", json.dumps({"id": "old-reply", "status": "sent"})))
    return settings


class RepositoryStates(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1])
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name)
        self.old = self.base / "old-state"
        self.new = self.base / "new-state"
        self.clone = Path("/srv/repos/team-two/app")
        self.work = Path("/srv/work/team-two/app")
        self.settings = make_source(self.old)

    def test_new_project_changes_execution_target_without_copying_private_history(self):
        state.prepare_state(self.old, self.new, DESTINATION, self.clone, self.work)
        self.assertEqual(state.repo_of(self.new), DESTINATION)
        self.assertEqual(state.repo_of(self.old), ORIGINAL)
        state.validate_target(self.new, DESTINATION, self.clone, self.work)
        with closing(sqlite3.connect(self.new / DB_NAME)) as db:
            kv = {k: json.loads(v) for k, v in db.execute("SELECT key,value FROM kv")}
            settings = kv[f"settings-version:{kv['settings-revision']}"]["settings"]
            self.assertEqual(settings["executor"]["model"], self.settings["executor"]["model"])
            self.assertEqual(settings["policy"]["sources"]["github"]["allowed"], [{"id": "alice"}])
            self.assertTrue(settings["paused"])
            self.assertFalse(settings["sources"]["feishu"]["enabled"])
            for name in ("observeIssues", "observePulls", "observeComments", "observeCi"):
                self.assertFalse(settings["sources"]["github"]["config"][name])
            prompt = kv[f"prompt-version:{kv['prompt-revision']}"]
            self.assertEqual(prompt["config"]["overrides"]["dispatch"]["text"], "Ask for a human merge.")
            self.assertNotIn("old", settings["executor"]["prepare"])
            self.assertNotIn("master-id", kv)
            self.assertNotIn("github-cursor:1", kv)
            existing = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            for table in ("ticket", "outbox"):
                if table in existing:
                    self.assertEqual(db.execute(f"SELECT count(*) FROM {table}").fetchone()[0], 0)
        with closing(sqlite3.connect(self.old / DB_NAME)) as db:
            self.assertEqual(db.execute("SELECT id FROM ticket").fetchone(), ("old-ticket",))
            self.assertEqual(db.execute("SELECT id FROM outbox").fetchone(), ("old-reply",))

    def test_stale_or_mismatched_repo_never_passes_target_validation(self):
        state.prepare_state(self.old, self.new, DESTINATION, self.clone, self.work)
        with self.assertRaises(Exception):
            state.validate_target(self.new, ORIGINAL, self.clone, self.work)
        with self.assertRaises(Exception):
            state.validate_target(self.new, DESTINATION, self.clone, Path("/wrong/workspace"))

    def test_busy_check_after_stop_protects_each_form_of_pending_work(self):
        state.assert_idle(self.old)
        cases = (
            ("ticket", "INSERT INTO ticket VALUES('active',?)", {"id": "active", "assignments": []}),
            ("thread", "INSERT INTO thread VALUES('one',?)", {"pending": ["event"]}),
            ("outbox", "INSERT INTO outbox VALUES('pending-reply',?)", {"status": "pending"}),
            ("effect", "INSERT INTO effect VALUES('launch','e1',?,1,1,0,'',0,'')", {}),
        )
        for table, sql, value in cases:
            with self.subTest(table=table):
                with closing(sqlite3.connect(self.old / DB_NAME)) as db, db:
                    row = db.execute(sql, (json.dumps(value),)).lastrowid
                try:
                    with self.assertRaises(Exception):
                        state.assert_idle(self.old)
                finally:
                    with closing(sqlite3.connect(self.old / DB_NAME)) as db, db:
                        db.execute(f"DELETE FROM {table} WHERE rowid=?", (row,))

    def test_profile_compare_and_swap_and_exact_rollback(self):
        profile = self.base / "cordis.patch.yml"
        body = (b"# preserve the web configuration\n"
                b"- id: webserver\n  config:\n    host: 127.0.0.1\n    port: 3082\n"
                b"- id: dsh-superagent\n  config:\n    stateDir: /home/superagent/.dsh/state/superagent\n"
                b"- id: dsh-superagent-feishu\n  disabled: false\n")
        profile.write_bytes(body)
        original, _ = state.snapshot_config(profile)
        changed = state.replace_state(profile, original, Path("/srv/state/team-two/app"))
        self.assertEqual(changed, profile.read_bytes())
        self.assertIn(b"port: 3082", changed)
        self.assertIn(b"dsh-superagent-feishu", changed)
        self.assertNotEqual(original, changed)
        with self.assertRaisesRegex(ValueError, "changed"):
            state.replace_state(profile, original, Path("/srv/state/original"))
        state.restore_config(profile, changed, original)
        self.assertEqual(profile.read_bytes(), body)

    @unittest.skipUnless(sys.platform.startswith("linux"), "Generated prepare command runs under Linux sh")
    def test_git_worktrees_follow_the_selected_repo_across_a_round_trip(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        env.update(HOME=str(self.base), GIT_CONFIG_GLOBAL=str(self.base / "gitconfig"),
                   GIT_CONFIG_NOSYSTEM="1", GIT_ALLOW_PROTOCOL="file", GIT_TERMINAL_PROMPT="0",
                   GIT_AUTHOR_NAME="Test Bot", GIT_AUTHOR_EMAIL="test@example.com",
                   GIT_COMMITTER_NAME="Test Bot", GIT_COMMITTER_EMAIL="test@example.com")

        def git(*args, cwd=self.base):
            return subprocess.run(["git", *args], cwd=cwd, env=env, check=True,
                                  capture_output=True, text=True).stdout.strip()

        projects = {}
        for i, repo in enumerate((ORIGINAL, DESTINATION)):
            url = f"https://github.com/{repo}.git"
            bare, seed = self.base / f"remote-{i}.git", self.base / f"seed-{i}"
            git("init", "--bare", "--initial-branch=main", bare)
            git("init", "--initial-branch=main", seed)
            (seed / "README.md").write_text(repo + "\n", encoding="utf-8")
            git("add", "README.md", cwd=seed)
            git("commit", "-m", f"Initialize {repo}", cwd=seed)
            git("push", str(bare), "main", cwd=seed)
            git("config", "--global", f"url.{bare.as_uri()}.insteadOf", url)
            clone = self.base / f"clone-{i}"
            work = self.base / f"work-{i}"
            work.mkdir()
            git("clone", "--no-checkout", "--single-branch", url, clone)
            project_state = self.base / f"state-{i}"
            state.prepare_state(self.old, project_state, repo, clone, work)
            projects[repo] = (project_state, work, git("rev-parse", "main", cwd=bare))

        profile = self.base / "cordis.patch.yml"
        profile.write_text(f"- id: dsh-superagent\n  config:\n    stateDir: {self.old}\n",
                           encoding="utf-8")
        for ticket, expected_repo in enumerate((ORIGINAL, DESTINATION, ORIGINAL), 1):
            before, _ = state.snapshot_config(profile)
            project_state, work, expected_commit = projects[expected_repo]
            state.replace_state(profile, before, project_state)
            _, active = state.snapshot_config(profile)
            repo = state.repo_of(active)
            with closing(sqlite3.connect(active / DB_NAME)) as db:
                values = {k: json.loads(v) for k, v in db.execute("SELECT key,value FROM kv")}
            settings = values[f"settings-version:{values['settings-revision']}"]["settings"]
            task_dir = Path(settings["executor"]["directory"]) / f"task-{ticket}"
            task_env = {**env, "DSH_SUPERAGENT_GITHUB_REPOSITORY": repo,
                        "DSH_SUPERAGENT_TICKET": str(ticket), "DSH_SUPERAGENT_DIR": str(task_dir),
                        "DSH_SUPERAGENT_NAME": f"task-{ticket}"}
            subprocess.run(["sh", "-eu", "-c", settings["executor"]["prepare"]], env=task_env,
                           cwd=work, capture_output=True, check=True)
            self.assertEqual(task_dir.parent, work)
            self.assertEqual((task_dir / "README.md").read_text().strip(), expected_repo)
            self.assertEqual(git("config", "--get", "remote.origin.url", cwd=task_dir),
                             f"https://github.com/{expected_repo}.git")
            self.assertEqual(git("rev-parse", "HEAD", cwd=task_dir), expected_commit)
            self.assertEqual(git("branch", "--show-current", cwd=task_dir), f"agent/task-{ticket}")


class FakeService:
    """Two selectable repositories and one running instance; no remote commands."""
    def __init__(self, busy=False, new_unhealthy=False):
        self.active = ORIGINAL
        self.running = True
        self.busy = busy
        self.new_unhealthy = new_unhealthy
        self.starts = []

    def stop(self):
        self.running = False

    def idle(self, project):
        if self.running or self.busy:
            raise RuntimeError("Work arrived just before stop")

    def select(self, old, new):
        if self.active != old or self.running:
            raise AssertionError("Race during profile update")
        self.active = new

    def restore(self, old, new):
        self.select(new, old)

    def start(self):
        self.starts.append(self.active)
        self.running = True

    def ready(self, project):
        if not self.running or self.active != project or (self.new_unhealthy and project == DESTINATION):
            raise RuntimeError("Failed health check")


class SwitchService(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import switch_repository
        cls.switch_service = staticmethod(switch_repository.switch_service)

    def test_ready_instance_remains_selected(self):
        service = FakeService()
        self.switch_service(service, ORIGINAL, DESTINATION)
        self.assertTrue(service.running)
        self.assertEqual(service.active, DESTINATION)
        self.assertEqual(service.starts, [DESTINATION])

    def test_unhealthy_target_restarts_previous_instance(self):
        service = FakeService(new_unhealthy=True)
        with self.assertRaises(Exception):
            self.switch_service(service, ORIGINAL, DESTINATION)
        self.assertTrue(service.running)
        self.assertEqual(service.active, ORIGINAL)
        self.assertEqual(service.starts, [DESTINATION, ORIGINAL])

    def test_work_arriving_before_stop_stays_with_original_instance(self):
        service = FakeService(busy=True)
        with self.assertRaises(Exception):
            self.switch_service(service, ORIGINAL, DESTINATION)
        self.assertTrue(service.running)
        self.assertEqual(service.active, ORIGINAL)
        self.assertNotIn(DESTINATION, service.starts)


class Preflight(unittest.TestCase):
    def setUp(self):
        import switch_repository as controller
        self.identity = mock.patch.object(controller, "identity", return_value=IDENTITY)
        self.identity.start()
        self.addCleanup(self.identity.stop)

    def test_bot_without_push_permission_is_refused_before_clone(self):
        import switch_repository as controller
        info = {"id": 313, "full_name": DESTINATION, "default_branch": "main",
                "permissions": {"pull": True, "push": False}}
        with mock.patch.object(controller, "command", side_effect=[
            IDENTITY.github_agent, json.dumps(info)
        ]) as command:
            with self.assertRaisesRegex(ValueError, "writable"):
                controller.inspect_repository(DESTINATION)
        self.assertEqual(command.call_count, 2)

    def test_check_only_inspects_source_and_permission_without_switching(self):
        import switch_repository as controller
        with tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1]) as temporary:
            root = Path(temporary)
            old, new = root / "old", root / "new"
            make_source(old)
            view = {"setup": {"machine": {"stateDir": str(old)}, "problem": None,
                              "accounts": {"agent": IDENTITY.github_agent, "repository": ORIGINAL}},
                    "health": {"runtime": {"state": "ready"}}, "load": {"running": 0, "queued": 0}}
            before = (old / DB_NAME).read_bytes()
            with mock.patch.multiple(controller, ORIGINAL=old,
                    command=mock.Mock(return_value=controller.VERSION),
                    snapshot_config=mock.Mock(return_value=(b"profile", old)),
                    state_api=mock.Mock(return_value=view),
                    inspect_repository=mock.Mock(return_value=(DESTINATION, 313)),
                    locations=mock.Mock(return_value=(new, root / "clone", root / "work")),
                    clone_repo=mock.Mock(side_effect=AssertionError("unexpected clone")),
                    switch_service=mock.Mock(side_effect=AssertionError("unexpected restart"))):
                controller.run(DESTINATION, True, None)
                controller.inspect_repository.assert_called_once_with(DESTINATION)
            self.assertFalse(new.exists())
            self.assertFalse((root / "clone").exists())
            self.assertEqual((old / DB_NAME).read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
