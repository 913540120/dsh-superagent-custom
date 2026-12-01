from pathlib import Path
from contextlib import closing
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import project_runtime as runtime
import project_service as manager
from test_repository_switch import IDENTITY, make_source


class ParallelProjects(unittest.TestCase):
    def setUp(self):
        identity = patch.object(manager.switch, "identity", return_value=IDENTITY)
        identity.start()
        self.addCleanup(identity.stop)
        temp = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[1])
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.registry = manager.Registry(self.base / "registry.sqlite")
        self.a = self.registry.register("org/a", 10, {"chatId": "oc_a", "chatName": "A"})
        self.b = self.registry.register("org/b", 20, {"chatId": "oc_b", "chatName": "B"})
        self.control = Mock()
        self.controller = manager.Controller(self.registry, self.control)

    def test_unique_stable_ports_and_separate_desired_state(self):
        a, b = self.registry.reserve_port("10"), self.registry.reserve_port("20")
        self.assertNotEqual(a, b)
        self.registry.want("20")
        reopened = manager.Registry(self.registry.path)
        self.assertEqual(reopened.reserve_port("10"), a)
        self.assertEqual(reopened.reserve_port("20"), b)
        self.assertEqual({k: v["wanted"] for k, v in reopened.runtimes().items()}, {"10": 0, "20": 1})
        with self.assertRaises(ValueError):
            reopened.reserve_port("../bad")

    def test_machine_pool_snapshot_is_read_only_and_unknown_until_initialized(self):
        path = self.base / "pool.sqlite"
        with patch.object(manager, "WORKER_POOL", str(path)), patch.object(manager.time, "time", return_value=100):
            self.assertIsNone(manager.global_workers())
            self.assertFalse(path.exists())
            with closing(sqlite3.connect(path)) as db:
                db.execute("CREATE TABLE worker_slot(slot INTEGER, seen INTEGER)")
                db.executemany("INSERT INTO worker_slot VALUES (?,?)", [(1, 0), (2, 0), (None, 0), (None, 99_000)])
                db.commit()
                self.assertEqual(manager.global_workers(), {"limit": 2, "running": 2, "queued": 1})
                self.assertEqual(db.execute("SELECT count(*) FROM worker_slot").fetchone()[0], 4)

    def test_machine_pool_reports_shared_capacity_and_memory_gate_without_mutating_slots(self):
        path = self.base / "pool.sqlite"
        with closing(sqlite3.connect(path)) as db:
            db.execute("CREATE TABLE worker_slot(slot INTEGER, seen INTEGER)")
            db.execute("CREATE TABLE worker_capacity(id INTEGER PRIMARY KEY, limitValue INTEGER, memoryLimitPercent INTEGER)")
            db.execute("INSERT INTO worker_capacity VALUES (1,4,60)")
            db.executemany("INSERT INTO worker_slot VALUES (?,?)", [(1, 0), (3, 0), (None, 99_000)])
            db.commit()
            with patch.object(manager, "WORKER_POOL", str(path)), patch.object(manager.time, "time", return_value=100):
                with patch.object(Path, "read_text", return_value="MemTotal: 1000 kB\nMemAvailable: 400 kB\n"):
                    self.assertEqual(manager.global_workers(), {"limit": 4, "running": 2, "queued": 1,
                        "memory": {"limitPercent": 60, "usedPercent": 60, "blocked": True}})
                with patch.object(Path, "read_text", return_value="MemTotal: 1000 kB\nMemAvailable: 401 kB\n"):
                    memory = manager.global_workers()["memory"]
                    self.assertEqual(memory["usedPercent"], 59.9)
                    self.assertFalse(memory["blocked"])
                db.execute("UPDATE worker_capacity SET limitValue=3,memoryLimitPercent=NULL")
                db.commit()
                with patch.object(Path, "read_text", side_effect=AssertionError("Disabled memory policy must not sample memory")):
                    self.assertEqual(manager.global_workers(), {"limit": 3, "running": 2, "queued": 1})
                self.assertEqual(db.execute("SELECT slot,seen FROM worker_slot ORDER BY rowid").fetchall(),
                                 [(1, 0), (3, 0), (None, 99_000)])

    def test_memory_status_fails_closed_when_the_sample_is_unavailable_or_invalid(self):
        for sample in ("", "MemTotal: 0 kB\nMemAvailable: 0 kB\n",
                       "MemTotal: 1000 kB\nMemAvailable: 1001 kB\n", "MemTotal: 1000 kB\n",
                       "MemTotal: 1000 kB\nMemTotal: 1000 kB\nMemAvailable: 500 kB\n",
                       "MemTotal: 1000 kB\nMemAvailable: 500 kB\nMemAvailable: 500 kB\n",
                       "MemTotal: 9007199254740992 kB\nMemAvailable: 500 kB\n",
                       "MemTotal: 1000 kB\nMemAvailable: 9007199254740992 kB\n"):
            with self.subTest(sample=sample), patch.object(Path, "read_text", return_value=sample):
                self.assertEqual(manager.worker_memory_status(60), {"limitPercent": 60, "usedPercent": None, "blocked": True})
        with patch.object(Path, "read_text", side_effect=OSError("unavailable")):
            self.assertTrue(manager.worker_memory_status(60)["blocked"])

    def test_machine_pool_policy_and_counts_share_one_read_snapshot(self):
        path = self.base / "pool.sqlite"
        with closing(sqlite3.connect(path)) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript("""CREATE TABLE worker_slot(slot INTEGER, seen INTEGER);
                CREATE TABLE worker_capacity(id INTEGER PRIMARY KEY,limitValue INTEGER,memoryLimitPercent INTEGER);
                INSERT INTO worker_capacity VALUES(1,2,NULL);
                INSERT INTO worker_slot VALUES(1,0),(2,0);""")
        original_connect = sqlite3.connect
        changed = []

        def concurrent_change(statement):
            if "SELECT count(slot)" in statement and not changed:
                changed.append(True)
                with closing(original_connect(path)) as writer, writer:
                    writer.execute("UPDATE worker_capacity SET limitValue=4 WHERE id=1")
                    writer.execute("INSERT INTO worker_slot VALUES(3,0)")

        def traced_connection(*args, **kwargs):
            db = original_connect(*args, **kwargs)
            db.set_trace_callback(concurrent_change)
            return db

        with patch.object(manager, "WORKER_POOL", str(path)), patch.object(manager.sqlite3, "connect", side_effect=traced_connection):
            self.assertEqual(manager.global_workers(), {"limit": 2, "running": 2, "queued": 0})
        self.assertEqual(changed, [True])
        with closing(original_connect(path)) as db:
            self.assertEqual(db.execute("SELECT limitValue FROM worker_capacity").fetchone(), (4,))
            self.assertEqual(db.execute("SELECT count(slot) FROM worker_slot").fetchone(), (3,))

    def test_memory_status_accepts_trailing_whitespace_and_safe_integer_boundary(self):
        samples = (("MemTotal: 1000 kB \t\nMemAvailable: 400 kB\t\n", 60),
                   ("MemTotal: 9007199254740991 kB\nMemAvailable: 0 kB\n", 100))
        for sample, expected in samples:
            with self.subTest(sample=sample), patch.object(Path, "read_text", return_value=sample):
                self.assertEqual(manager.worker_memory_status(60),
                                 {"limitPercent": 60, "usedPercent": expected, "blocked": True})

    def test_invalid_capacity_is_not_misreported_as_a_healthy_legacy_pool(self):
        path = self.base / "pool.sqlite"
        with closing(sqlite3.connect(path)) as db:
            db.execute("CREATE TABLE worker_slot(slot INTEGER, seen INTEGER)")
            db.execute("CREATE TABLE worker_capacity(id INTEGER PRIMARY KEY, limitValue INTEGER, memoryLimitPercent INTEGER)")
            db.commit()
            with patch.object(manager, "WORKER_POOL", str(path)):
                self.assertIsNone(manager.global_workers())
                for capacity, threshold in ((0, None), (17, None), (4, 0), (4, 100)):
                    db.execute("INSERT OR REPLACE INTO worker_capacity VALUES (1,?,?)", (capacity, threshold))
                    db.commit()
                    self.assertIsNone(manager.global_workers())

    def test_existing_history_seed_is_per_project_and_never_repeated(self):
        state = self.base / "state"
        make_source(state)
        legacy = self.base / "history"
        for name in ("sdk/worker-old-ticket", "sdk/session-companion", "master/only-in-the-old-repository",
                     "tft/worker-another"):
            d = legacy / name
            d.mkdir(parents=True)
            (d / "session.v4.jsonl.zstd").write_bytes(b"old history")
            (d / "session.lock").write_text("old process")
        instance = self.base / "instances/10"
        with patch.object(runtime, "LEGACY_SESSIONS", legacy):
            runtime.install_instance(instance, state, runtime.FIRST_PORT)
            root = instance / "sessions"
            self.assertTrue((root / "master/only-in-the-old-repository/session.v4.jsonl.zstd").is_file())
            self.assertTrue((root / "sdk/session-companion/session.v4.jsonl.zstd").is_file())
            self.assertFalse((root / "tft").exists())
            self.assertFalse((root / "sdk/worker-old-ticket/session.lock").exists())
            worker = root / "sdk/worker-old-ticket/session.v4.jsonl.zstd"
            worker.write_bytes(b"continued work")
            runtime.install_instance(instance, state, runtime.FIRST_PORT)
            self.assertEqual(worker.read_bytes(), b"continued work")
            self.assertEqual((legacy / "sdk/worker-old-ticket/session.v4.jsonl.zstd").read_bytes(), b"old history")
            with self.assertRaises(ValueError):
                runtime.install_instance(instance, state, runtime.FIRST_PORT + 1)
            (legacy / "sdk/worker-not-in-project").mkdir()
            with self.assertRaisesRegex(ValueError, "不同项目"):
                runtime.install_instance(self.base / "alternative", state, runtime.FIRST_PORT)
            self.assertFalse((self.base / "alternative").exists())

    def test_first_start_of_new_repository_installs_an_empty_session_store(self):
        template = self.base / "primary"
        make_source(template)
        state = self.base / "new-state"
        instances = self.base / "instances"
        locations = (state, self.base / "clone", self.base / "work")
        legacy = self.base / "old-sessions"
        (legacy / "primary-work" / "worker-old-ticket").mkdir(parents=True)
        with patch.object(runtime.switch, "ORIGINAL", template), \
                patch.object(runtime.switch, "locations", return_value=locations), \
                patch.object(runtime.switch, "inspect_repository", return_value=("org/b", 20)), \
                patch.object(runtime.switch, "clone_repo"), patch.object(runtime.switch, "check_clone"), \
                patch.object(runtime, "INSTANCES", instances), patch.object(runtime, "LEGACY_SESSIONS", legacy):
            self.assertEqual(runtime.prepare(self.b, runtime.FIRST_PORT, template), state)
            instance = instances / "20"
            self.assertTrue((instance / "runtime.yml").is_file())
            self.assertTrue((instance / "storages").is_dir())
            self.assertEqual(list((instance / "sessions").iterdir()), [])
            preserved = instance / "storages" / "existing.json"
            preserved.write_text("{}")
            self.assertEqual(runtime.prepare(self.b, runtime.FIRST_PORT, template), state)
            self.assertEqual(preserved.read_text(), "{}")

    def test_incomplete_historical_database_is_not_treated_as_new(self):
        state = self.base / "history"
        make_source(state)
        with closing(sqlite3.connect(state / "orchestrator.sqlite")) as db, db:
            db.execute("DROP TABLE ticket")
        with self.assertRaisesRegex(sqlite3.OperationalError, "no such table: ticket"):
            runtime.session_ids(state)
        # Even if the master and all business tables have been lost, a cursor records prior activity.
        with closing(sqlite3.connect(state / "orchestrator.sqlite")) as db, db:
            db.execute("DELETE FROM kv WHERE key='master-id'")
            for table in ("trigger", "thread", "outbox", "effect"):
                db.execute(f"DROP TABLE {table}")
        with self.assertRaisesRegex(sqlite3.OperationalError, "no such table: ticket"):
            runtime.session_ids(state)

    def test_spectating_is_read_only_and_each_online_repo_reports_its_own_port(self):
        b_port = self.registry.reserve_port("20")
        primary = manager.switch.locations("org/a", 10)[0]
        lookups = []
        def view(port, state, repo):
            lookups.append((port, state, repo))
            return {"paused": repo == "org/b"}
        with patch.object(manager, "snapshot_config", return_value=(b"", primary)), patch.object(manager, "ready_view", view):
            first = self.controller.status()
            self.assertEqual(first, self.controller.status())
        self.assertEqual(first["current"], "org/a")
        self.assertEqual(first["mode"], "parallel")
        self.assertEqual([p["runtime"]["port"] for p in first["projects"]], [3082, b_port])
        self.assertEqual([p["runtime"]["paused"] for p in first["projects"]], [False, True])
        self.assertEqual([x[2] for x in lookups], ["org/a", "org/b", "org/a", "org/b"])
        self.assertEqual(self.control.mock_calls, [])

    def test_proxy_lookup_probes_only_the_requested_project_as_the_registry_grows(self):
        primary = manager.switch.locations("org/a", 10)[0]
        selected_port = self.registry.reserve_port("20")
        selected_state = manager.switch.locations("org/b", 20)[0]
        with patch.object(manager, "snapshot_config", return_value=(b"", primary)), \
                patch.object(manager, "ready_view", return_value={"paused": False}) as probe:
            count = 2
            for total in (2, 4, 8):
                while count < total:
                    count += 1
                    self.registry.register(f"org/repo{count}", count, {"chatId": f"oc_{count}", "chatName": str(count)})
                    self.registry.reserve_port(str(count))
                with self.subTest(projects=total):
                    probe.reset_mock()
                    handler = Mock(path="/projects/20")
                    handler.server.controller = self.controller
                    manager.Handler.route(handler, mutation=False)
                    handler.send_json.assert_called_once()
                    status, project = handler.send_json.call_args.args
                    self.assertEqual(status, 200)
                    self.assertEqual(project["repository"], "org/b")
                    self.assertEqual(project["runtime"]["port"], selected_port)
                    probe.assert_called_once_with(selected_port, selected_state, "org/b")
            probe.reset_mock()
            handler.path = "/projects/999"
            manager.Handler.route(handler, mutation=False)
            handler.send_json.assert_called_with(404, {"error": "Unknown project"})
            probe.assert_not_called()
            probe.return_value = None
            self.assertEqual(self.controller.status("20")["runtime"]["status"], "offline")
            probe.assert_called_once_with(selected_port, selected_state, "org/b")

    def test_enable_only_starts_registered_satellite_and_retry_keeps_running_worker(self):
        primary = manager.switch.locations("org/a", 10)[0]
        ready = {"paused": False}
        self.control.recv.return_value = b"1"
        with patch.object(manager, "snapshot_config", return_value=(b"", primary)), \
                patch.object(manager, "ready_view", side_effect=[None, ready, ready, ready]), \
                patch.object(runtime, "prepare") as prepare:
            self.controller.ensure_runtime(self.b)
            self.controller.ensure_runtime(self.b)
            self.controller.ensure_runtime(self.a)
        prepare.assert_called_once_with(self.b, runtime.FIRST_PORT, primary)
        self.control.sendall.assert_called_once_with(b"20\n")
        self.assertEqual(self.registry.runtimes()["20"]["wanted"], 1)
        self.assertNotIn("10", self.registry.runtimes())

    def test_restarting_manager_resumes_persisted_enable_and_skips_dormant_projects(self):
        self.registry.reserve_port("10")
        self.registry.reserve_port("20")
        self.registry.want("20")
        op, _ = self.registry.begin(self.b, "parallel-enable")
        reopened = manager.Controller(manager.Registry(self.registry.path), self.control)
        with patch.object(reopened, "ensure_runtime") as ensure:
            reopened.recover()
            ensure.assert_called_once_with(self.b)
        self.assertEqual(self.registry.operation()["status"], "succeeded")
        self.assertEqual(self.registry.operation()["id"], op["id"])
        with patch.object(reopened, "ensure_runtime") as ensure:
            reopened.recover()
            ensure.assert_called_once_with(self.b)

    def test_wrong_listener_identity_is_never_included_as_online(self):
        state = manager.switch.locations("org/b", 20)[0]
        fake = {"paused": False, "setup": {"machine": {"stateDir": str(state)}, "problem": None,
                "accounts": {"agent": IDENTITY.github_agent, "repository": "org/a"}},
                "health": {"runtime": {"state": "ready"}}}
        with patch.object(manager.switch, "state_api", return_value=fake):
            self.assertIsNone(manager.ready_view(runtime.FIRST_PORT, state, "org/b"))
            fake["setup"]["accounts"]["repository"] = "org/b"
            fake["setup"]["machine"]["stateDir"] = "/some-other-state"
            self.assertIsNone(manager.ready_view(runtime.FIRST_PORT, state, "org/b"))
            fake["setup"]["machine"]["stateDir"] = str(state)
            self.assertIs(manager.ready_view(runtime.FIRST_PORT, state, "org/b"), fake)


if __name__ == "__main__":
    unittest.main()
