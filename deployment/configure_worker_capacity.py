"""Atomically configure the shared Worker pool after deploying the capacity-aware runtime."""
import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3


def validate_policy(limit, memory_limit_percent):
    if type(limit) is not int or not 1 <= limit <= 16:
        raise ValueError("Worker limit must be an integer from 1 to 16")
    if memory_limit_percent is not None and (type(memory_limit_percent) is not int or not 1 <= memory_limit_percent <= 99):
        raise ValueError("Memory threshold must be an integer from 1 to 99")


def configure(path, *, limit=None, memory_limit_percent=None, disable_memory_limit=False):
    path = Path(path)
    if not path.is_absolute():
        raise ValueError("Worker pool must be an absolute path")
    validate_policy(2 if limit is None else limit, memory_limit_percent)
    if disable_memory_limit and memory_limit_percent is not None:
        raise ValueError("Specify a memory threshold or disable it, not both")
    with closing(sqlite3.connect(path.as_uri() + "?mode=rw", uri=True, timeout=3)) as db:
        db.execute("BEGIN IMMEDIATE")
        try:
            row = db.execute("SELECT limitValue, memoryLimitPercent FROM worker_capacity WHERE id=1").fetchone()
            if row is None:
                raise ValueError("Capacity policy is not initialized; deploy and start the updated runtimes first")
            next_limit = row[0] if limit is None else limit
            threshold = None if disable_memory_limit else row[1] if memory_limit_percent is None else memory_limit_percent
            # Validate retained fields too: a partial update must not report an unusable stored policy as successful.
            validate_policy(next_limit, threshold)
            db.execute("UPDATE worker_capacity SET limitValue=?,memoryLimitPercent=? WHERE id=1", (next_limit, threshold))
            db.commit()
            return {"limit": next_limit, "memoryLimitPercent": threshold}
        except BaseException:
            db.rollback()
            raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pool", default=os.environ.get("DSH_SUPERAGENT_WORKER_POOL"), help="Absolute shared SQLite path")
    parser.add_argument("--limit", type=int)
    memory = parser.add_mutually_exclusive_group()
    memory.add_argument("--memory-limit-percent", type=int)
    memory.add_argument("--disable-memory-limit", action="store_true")
    args = parser.parse_args()
    if not args.pool:
        parser.error("--pool or DSH_SUPERAGENT_WORKER_POOL is required")
    try:
        print(json.dumps(configure(args.pool, limit=args.limit, memory_limit_percent=args.memory_limit_percent,
                                   disable_memory_limit=args.disable_memory_limit)))
    except (OSError, ValueError, sqlite3.Error) as error:
        parser.exit(1, "Capacity update failed: " + str(error) + "\n")


if __name__ == "__main__":
    main()
