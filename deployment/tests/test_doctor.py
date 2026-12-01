"""Read-only diagnostic contract: all services, CLIs and HTTP endpoints are fixtures."""
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import doctor
from deployment_identity import parse_identity
from repository_state import _prepare_command


class DoctorChecks(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.calls = []
        self.views = {}
        self.processes = {}
        self.next_pid = 100
        self.active_satellites = []
        self.versions = {"dsh": "0.2.1-rc.3", "node": "24.22.3", "pnpm": "11.7.0", "gh": "2.88.1", "lark-cli": "1.0.90"}
        self.diagnostic = doctor.Doctor(self.root, run=self.command, fetch=self.fetch,
                                       identity_loader=lambda path: parse_identity(json.loads(path.read_text())))
        self.write("/etc/os-release", 'ID=ubuntu\nVERSION_ID="24.04"\n')
        self.write("/etc/systemd/system/superagent-project@.service", "[Service]\n# Installed template fixture\n")
        self.write("/proc/meminfo", "MemTotal: 8000000 kB\nMemAvailable: 6000000 kB\n")
        for directory in (doctor.HOME, doctor.RELEASE, doctor.HOME + "/.dsh/state", doctor.HOME + "/workspaces", doctor.MANAGER):
            self.path(directory).mkdir(parents=True, exist_ok=True)
        for binary in ("/usr/local/bin/dsh", "/opt/superagent/toolchain/bin/node", "/usr/local/bin/pnpm",
                       "/opt/superagent/toolchain/bin/gh", "/usr/local/bin/lark-cli",
                       doctor.HOME + "/.local/bin/gh-agent", doctor.HOME + "/.local/bin/lark-bot"):
            self.write(binary, "fixture, never execute\n")
            self.path(binary).chmod(0o755)
        self.primary = doctor.HOME + "/.dsh/state/superagent"
        self.set_primary(self.primary)
        self.state(self.primary, "", "initial", paused=True)
        self.service("superagent.service", {"DSH_HOME": doctor.HOME + "/.dsh", "DSH_SUPERAGENT_WORKER_POOL": doctor.POOL},
                     ["dsh", "--profile", "superagent", "--no-open"])
        self.service("superagent-projects.service", {"DSH_SUPERAGENT_WORKER_POOL": doctor.POOL}, active=False)
        self.service("superagent-projects.socket", {}, active=True)
        self.service("superagent-project@.service", {}, active=False)
        self.pool()
        self.views[(3082, "state")] = {"setup": {"machine": {"stateDir": self.primary},
            "problem": {"place": "github", "code": "repositoryUnset", "detail": "SECRET_DO_NOT_PRINT"}, "accounts": None},
            "paused": True, "health": {"runtime": {"state": "paused"}}}
        self.views[(3082, "models")] = {"default": None, "groups": [], "routableProviders": []}

    def path(self, logical):
        return self.root / logical.lstrip("/")

    def write(self, logical, body):
        path = self.path(logical)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body, encoding="utf-8")

    def set_primary(self, state):
        self.primary = state
        self.write(doctor.PROFILE, "- id: webserver\n  config:\n    host: 127.0.0.1\n    port: 3082\n"
                   "- id: dsh-superagent\n  config:\n    stateDir: " + state + "\n")

    def state(self, path, repository, repo_id, paused=False):
        clone = doctor.HOME + "/src/github-" + repo_id
        workspace = doctor.HOME + "/workspaces/github-" + repo_id
        self.path(clone).mkdir(parents=True, exist_ok=True)
        self.path(workspace).mkdir(parents=True, exist_ok=True)
        settings = {"paused": paused,
                    "sources": {"github": {"enabled": bool(repository), "config": {"repository": repository}},
                                "feishu": {"enabled": False, "config": {}}},
                    "eval": {"model": None}, "executor": {"model": None, "directory": workspace,
                                                          "prepare": _prepare_command(Path(clone))}}
        self.path(path).mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path(path) / "orchestrator.sqlite")) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY,value TEXT)")
            for key, value in {"schema": 11, "settings-revision": 1,
                               "settings-version:1": {"revision": 1, "settings": settings}}.items():
                db.execute("INSERT OR REPLACE INTO kv VALUES (?,?)", (key, json.dumps(value)))

    def service(self, name, env, argv=None, active=True):
        pid = str(self.next_pid)
        self.next_pid += 1
        self.processes[name] = {"env": env, "active": active, "pid": pid}
        self.write("/proc/" + pid + "/environ", "\0".join(f"{k}={v}" for k, v in env.items()) + "\0SECRET=SECRET_DO_NOT_PRINT\0")
        self.write("/proc/" + pid + "/cmdline", "\0".join(argv or []) + "\0")

    def command(self, argv):
        self.calls.append(argv)
        if argv[-1] == "--version":
            return SimpleNamespace(returncode=0, stdout=self.versions[Path(argv[0]).name], stderr="SECRET_DO_NOT_PRINT")
        self.assertEqual(argv[0], "/usr/bin/systemctl")
        if argv[1] == "list-units":
            return SimpleNamespace(returncode=0, stdout="\n".join(name + " loaded active running fixture" for name in self.active_satellites))
        self.assertEqual(argv[1], "show")
        unit = self.processes[argv[2]]
        environment = " ".join(f'"{key}={value}"' for key, value in unit["env"].items())
        return SimpleNamespace(returncode=0, stdout=f"LoadState=loaded\nActiveState={'active' if unit['active'] else 'inactive'}\n"
                               f"MainPID={unit['pid']}\nEnvironment={environment}\n")

    def fetch(self, port, resource):
        self.calls.append(("local-api", port, resource))
        return self.views[(port, resource)]

    def pool(self, limit=2, threshold=60):
        with closing(sqlite3.connect(self.path(doctor.POOL))) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS worker_capacity(id INTEGER PRIMARY KEY,limitValue INTEGER,memoryLimitPercent INTEGER)")
            db.execute("INSERT OR REPLACE INTO worker_capacity VALUES (1,?,?)", (limit, threshold))

    def initial_store(self):
        """SQLite shape from Store's first startup: no persisted settings snapshot."""
        path = self.path(self.primary) / "orchestrator.sqlite"
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("DELETE FROM kv")
            db.executemany("INSERT INTO kv VALUES (?,?)", [("schema", "11"), ("master-id", '"orchestrator-fixture"')])
            db.executescript("""
                CREATE TABLE trigger(id TEXT PRIMARY KEY,value TEXT NOT NULL,at TEXT NOT NULL);
                CREATE TABLE disposition(id TEXT PRIMARY KEY,value TEXT NOT NULL);
                CREATE TABLE thread(key TEXT PRIMARY KEY,value TEXT NOT NULL);
                CREATE TABLE ticket(id TEXT PRIMARY KEY,value TEXT NOT NULL);
                CREATE TABLE decision(id TEXT PRIMARY KEY,thread TEXT NOT NULL,value TEXT NOT NULL);
                CREATE TABLE outbox(id TEXT PRIMARY KEY,value TEXT NOT NULL);
                CREATE TABLE trigger_thread(thread TEXT NOT NULL,id TEXT NOT NULL,at TEXT NOT NULL,human INTEGER NOT NULL,
                                            PRIMARY KEY(thread,id));
                CREATE TABLE effect(kind TEXT NOT NULL,key TEXT NOT NULL,value TEXT NOT NULL,seq INTEGER NOT NULL,
                                    generation INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,
                                    error TEXT NOT NULL DEFAULT '',due INTEGER NOT NULL,since TEXT NOT NULL,
                                    PRIMARY KEY(kind,key));
            """)
        return path

    def registry(self, rows):
        with closing(sqlite3.connect(self.path(doctor.MANAGER + "/registry.sqlite"))) as db, db:
            db.execute("CREATE TABLE projects(repositoryId TEXT PRIMARY KEY,repository TEXT)")
            db.execute("CREATE TABLE projectRuntime(repositoryId TEXT,port INTEGER,wanted INTEGER)")
            for repo_id, repository, port, wanted in rows:
                db.execute("INSERT INTO projects VALUES (?,?)", (repo_id, repository))
                if port is not None:
                    db.execute("INSERT INTO projectRuntime VALUES (?,?,?)", (repo_id, port, wanted))

    def ready(self, satellite=False):
        self.set_primary(doctor.HOME + "/.dsh/state/github-11")
        self.state(self.primary, "team/primary", "11")
        self.write(doctor.IDENTITY, '{"version":1,"githubAgent":"fixture-agent"}')
        self.service("superagent.service", {"DSH_HOME": doctor.HOME + "/.dsh", "DSH_SUPERAGENT_WORKER_POOL": doctor.POOL,
                     "DSH_SUPERAGENT_MANAGED_PROJECTS": "1"}, ["dsh", "--profile", "superagent", "--no-open"])
        rows = [("11", "team/primary", None, None)]
        if satellite:
            rows.append(("22", "team/satellite", 39100, 1))
            state = doctor.HOME + "/.dsh/state/github-22"
            self.state(state, "team/satellite", "22")
            instance = doctor.MANAGER + "/instances/22"
            for folder in ("sessions", "storages"):
                self.path(instance + "/" + folder).mkdir(parents=True)
            self.write(instance + "/runtime.yml", "- id: webserver\n  config:\n    host: 127.0.0.1\n    port: 39100\n"
                       "- id: dsh-superagent\n  config:\n    stateDir: " + state + "\n"
                       "- id: storage-json\n  config:\n    root: " + instance + "/storages\n"
                       "- id: session-persistence-jsonl\n  config:\n    root: " + instance + "/sessions\n")
            self.service("superagent-project@22.service", {"DSH_SUPERAGENT_MANAGED_PROJECTS": "1",
                         "DSH_SUPERAGENT_WORKER_POOL": doctor.POOL, "DSH_SUPERAGENT_FEISHU_INGRESS": "off"},
                         ["dsh", "--profile", "superagent", "--patch", instance + "/runtime.yml", "--no-open"])
            self.active_satellites.append("superagent-project@22.service")
            self.views[(39100, "state")] = self.ready_view(state, "team/satellite")
        self.registry(rows)
        self.views[(3082, "state")] = self.ready_view(self.primary, "team/primary")
        self.views[(3082, "models")] = {"default": {"provider": "fixture", "model": "fixture-model"},
                                       "groups": [{"id": "fixture", "models": []}], "routableProviders": []}

    @staticmethod
    def ready_view(state, repository):
        return {"setup": {"machine": {"stateDir": state}, "problem": None,
                          "accounts": {"agent": "fixture-agent", "repository": repository, "feishu": None}},
                "paused": False, "health": {"runtime": {"state": "ready"}}}

    def report(self):
        report = self.diagnostic.check()
        self.assertNotIn("SECRET_DO_NOT_PRINT", json.dumps(report))
        return report

    @staticmethod
    def checks(report):
        return {row["id"]: row["status"] for row in report["checks"]}

    def test_fresh_install_is_explicitly_pending_and_checks_capacity_without_accounts(self):
        report = self.report()
        self.assertEqual((report["stage"], report["exitCode"], report["baseInstalled"]), ("configuration-pending", 2, True))
        checks = self.checks(report)
        self.assertEqual(checks["worker-capacity"], "pass")
        self.assertEqual(checks["identity"], "pending")
        self.assertEqual(checks["models"], "pending")
        self.assertEqual(checks["feishu.primary"], "pass")

    def test_real_empty_store_without_settings_snapshot_is_pending_and_unchanged(self):
        path = self.initial_store()
        before = path.read_bytes()
        report = self.report()
        self.assertEqual((report["stage"], report["exitCode"], report["baseInstalled"]), ("configuration-pending", 2, True))
        self.assertEqual(self.checks(report)["primary-settings"], "pending")
        self.assertEqual(path.read_bytes(), before)

    def test_empty_store_exception_rejects_any_business_history(self):
        path = self.initial_store()
        for table in ("trigger", "disposition", "thread", "ticket", "decision", "outbox", "trigger_thread", "effect"):
            with self.subTest(table=table):
                with closing(sqlite3.connect(path)) as db, db:
                    columns = db.execute(f'PRAGMA table_info("{table}")').fetchall()
                    values = [0 if row[2] == "INTEGER" else "{}" for row in columns]
                    db.execute(f'INSERT INTO "{table}" VALUES ({",".join("?" for _ in values)})', values)
                self.assertFalse(doctor.is_initial_store(path.parent))
                with closing(sqlite3.connect(path)) as db, db:
                    db.execute(f'DELETE FROM "{table}"')

    def test_missing_settings_with_history_is_reported_as_failure(self):
        path = self.initial_store()
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("INSERT INTO ticket VALUES ('previous-ticket','{}')")
        report = self.report()
        self.assertEqual(report["exitCode"], 1)
        self.assertEqual(self.checks(report)["primary-settings"], "fail")

    def test_incomplete_settings_history_and_source_cursors_are_not_initial_defaults(self):
        path = self.initial_store()
        for key, value in (("settings-revision", "1"), ("settings-version:1", '{}'),
                           ("settings-block-revision:policy", "1"), ("github-cursor:1", '"old-cursor"'),
                           ("prompt-revision", "3")):
            with self.subTest(key=key):
                with closing(sqlite3.connect(path)) as db, db:
                    db.execute("INSERT INTO kv VALUES (?,?)", (key, value))
                self.assertFalse(doctor.is_initial_store(path.parent))
                with closing(sqlite3.connect(path)) as db, db:
                    db.execute("DELETE FROM kv WHERE key=?", (key,))

    def test_missing_business_table_is_not_an_empty_initialized_store(self):
        path = self.initial_store()
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("DROP TABLE decision")
        report = self.report()
        self.assertEqual(self.checks(report)["primary-settings"], "fail")

    def test_damaged_sqlite_is_not_downgraded_to_pending(self):
        path = self.initial_store()
        path.write_bytes(b"not a SQLite database")
        report = self.report()
        self.assertEqual(self.checks(report)["primary-settings"], "fail")

    def test_managed_project_missing_snapshot_is_not_a_fresh_install(self):
        self.ready()
        self.initial_store()
        report = self.report()
        self.assertEqual(self.checks(report)["primary-settings"], "fail")

    def test_github_only_primary_can_be_locally_ready_without_feishu(self):
        self.ready()
        report = self.report()
        self.assertEqual((report["stage"], report["exitCode"]), ("locally-ready", 0), report)
        self.assertIn("not certify", " ".join(report["limits"]))

    def test_healthy_satellite_has_its_own_sessions_and_shared_worker_policy(self):
        self.ready(satellite=True)
        report = self.report()
        self.assertEqual(report["exitCode"], 0, report)
        self.assertEqual(self.checks(report)["instance.22"], "pass")

    def test_shared_session_root_or_wrong_loaded_overlay_fails(self):
        self.ready(satellite=True)
        overlay = self.path(doctor.MANAGER + "/instances/22/runtime.yml")
        overlay.write_text(overlay.read_text().replace(doctor.MANAGER + "/instances/22/sessions", doctor.HOME + "/.dsh/sessions"))
        report = self.report()
        self.assertEqual(report["exitCode"], 1)
        self.assertEqual(self.checks(report)["instance.22"], "fail")

    def test_actual_process_pool_override_cannot_be_hidden_by_unit_defaults(self):
        self.ready()
        pid = self.processes["superagent.service"]["pid"]
        self.write("/proc/" + pid + "/environ", "DSH_HOME=" + doctor.HOME + "/.dsh\0DSH_SUPERAGENT_MANAGED_PROJECTS=1\0"
                   "DSH_SUPERAGENT_WORKER_POOL=/tmp/foreign-pool.sqlite\0SECRET=SECRET_DO_NOT_PRINT\0")
        report = self.report()
        self.assertEqual(self.checks(report)["worker-pool.primary"], "fail")
        self.assertEqual(report["exitCode"], 1)
        self.assertNotIn("/tmp/foreign-pool", json.dumps(report))

    def test_disabled_memory_threshold_is_not_accepted_as_complete(self):
        self.ready()
        self.pool(threshold=None)
        report = self.report()
        self.assertEqual(self.checks(report)["worker-capacity"], "fail")

    def test_high_memory_is_admission_warning_not_a_service_failure(self):
        self.ready()
        self.write("/proc/meminfo", "MemTotal: 8000000 kB\nMemAvailable: 2000000 kB\n")
        report = self.report()
        self.assertEqual(report["exitCode"], 0)
        self.assertEqual(self.checks(report)["memory"], "warn")

    def test_unregistered_live_instance_cannot_report_isolated(self):
        self.ready()
        self.active_satellites.append("superagent-project@99.service")
        report = self.report()
        self.assertEqual(self.checks(report)["instances.registered"], "fail")

    def test_wrong_agent_or_invalid_identity_fails_without_echoing_detail(self):
        self.ready()
        self.views[(3082, "state")]["setup"]["accounts"]["agent"] = "SECRET_DO_NOT_PRINT"
        report = self.report()
        self.assertEqual(self.checks(report)["accounts.primary"], "fail")

    def test_unregistered_primary_and_unconfigured_models_remain_pending(self):
        self.ready()
        with closing(sqlite3.connect(self.path(doctor.MANAGER + "/registry.sqlite"))) as db, db:
            db.execute("DELETE FROM projects")
        self.views[(3082, "models")] = {"default": None, "groups": [], "failures": [{"message": "SECRET_DO_NOT_PRINT"}]}
        report = self.report()
        self.assertEqual((report["stage"], report["exitCode"]), ("configuration-pending", 2))

    def test_read_only_run_does_not_create_or_change_files_and_only_runs_queries(self):
        self.ready(satellite=True)
        before = {str(path.relative_to(self.root)): path.read_bytes() for path in self.root.rglob("*") if path.is_file()}
        self.assertEqual(self.report()["exitCode"], 0)
        after = {str(path.relative_to(self.root)): path.read_bytes() for path in self.root.rglob("*") if path.is_file()}
        self.assertEqual(before, after)
        for call in self.calls:
            self.assertTrue(call[0] == "local-api" or call[-1] == "--version" or call[1] in ("show", "list-units"))

    def test_missing_binary_and_unsupported_dsh_are_installation_failures(self):
        self.path("/usr/local/bin/lark-cli").unlink()
        self.versions["dsh"] = "9.0.0"
        report = self.report()
        self.assertEqual((report["stage"], report["exitCode"]), ("installation-incomplete", 1))
        self.assertEqual(self.checks(report)["cli.dsh"], "fail")
        self.assertEqual(self.checks(report)["cli.lark"], "fail")


if __name__ == "__main__":
    unittest.main()
