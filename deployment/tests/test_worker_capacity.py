from contextlib import closing
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from configure_worker_capacity import configure


class WorkerCapacity(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "pool.sqlite"
        with closing(sqlite3.connect(self.path)) as db, db:
            db.executescript("""CREATE TABLE worker_capacity(id INTEGER PRIMARY KEY,limitValue INTEGER,memoryLimitPercent INTEGER);
                INSERT INTO worker_capacity VALUES(1,2,NULL);
                CREATE TABLE worker_slot(ticket TEXT,slot INTEGER);
                INSERT INTO worker_slot VALUES('held',1),('waiting',NULL);""")

    def test_updates_shared_policy_without_changing_workers_and_preserves_unspecified_values(self):
        self.assertEqual(configure(self.path, limit=4, memory_limit_percent=60), {"limit": 4, "memoryLimitPercent": 60})
        self.assertEqual(configure(self.path, limit=2), {"limit": 2, "memoryLimitPercent": 60})
        self.assertEqual(configure(self.path, disable_memory_limit=True), {"limit": 2, "memoryLimitPercent": None})
        with closing(sqlite3.connect(self.path)) as db, db:
            self.assertEqual(db.execute("SELECT ticket,slot FROM worker_slot").fetchall(), [('held', 1), ('waiting', None)])

    def test_invalid_policy_cannot_change_current_capacity(self):
        for kwargs in ({"limit": 0}, {"limit": 17}, {"limit": True}, {"limit": 4.0}, {"memory_limit_percent": 0},
                       {"memory_limit_percent": 100}, {"memory_limit_percent": True}, {"memory_limit_percent": 60.0},
                       {"disable_memory_limit": True, "memory_limit_percent": 60}):
            with self.assertRaises(ValueError):
                configure(self.path, **kwargs)
        self.assertEqual(configure(self.path), {"limit": 2, "memoryLimitPercent": None})

    def test_partial_update_rejects_an_invalid_retained_field_and_explicit_repair_succeeds(self):
        for capacity, threshold, change in ((0, 60, {"memory_limit_percent": 50}),
                                            (4, 100, {"limit": 3}), (4, "invalid", {"limit": 3})):
            with self.subTest(capacity=capacity, threshold=threshold):
                with closing(sqlite3.connect(self.path)) as db, db:
                    db.execute("UPDATE worker_capacity SET limitValue=?,memoryLimitPercent=? WHERE id=1", (capacity, threshold))
                with self.assertRaises(ValueError):
                    configure(self.path, **change)
                with closing(sqlite3.connect(self.path)) as db:
                    self.assertEqual(db.execute("SELECT limitValue,memoryLimitPercent FROM worker_capacity WHERE id=1").fetchone(),
                                     (capacity, threshold))
                    self.assertEqual(db.execute("SELECT ticket,slot FROM worker_slot").fetchall(), [('held', 1), ('waiting', None)])
                self.assertEqual(configure(self.path, limit=4, memory_limit_percent=60), {"limit": 4, "memoryLimitPercent": 60})

    def test_requires_existing_initialized_pool(self):
        missing = self.path.parent / "missing.sqlite"
        with self.assertRaises(sqlite3.Error):
            configure(missing, limit=4)
        self.assertFalse(missing.exists())
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("DROP TABLE worker_capacity")
        with self.assertRaises(sqlite3.Error):
            configure(self.path, limit=4)


if __name__ == "__main__":
    unittest.main()
