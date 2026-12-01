#!/usr/bin/env python3
"""Run offline deployment tests; a complete Linux run is the default release gate.

Install the application's locked dependencies first. On Windows/macOS,
--allow-skips permits the portable subset and explicitly does not verify a release.
This entry point does not install services or run the root-only browser suite.
"""
import argparse
import os
from pathlib import Path
import shutil
import sys
import unittest


ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--allow-skips", action="store_true",
        help="allow platform-specific skips for local development; not a release check",
    )
    args = parser.parse_args()
    if sys.version_info < (3, 12):
        parser.error("Python 3.12 or newer is required.")
    if not args.allow_skips and not sys.platform.startswith("linux"):
        parser.error("Complete deployment validation requires Linux. Use --allow-skips only for a local subset.")
    for executable in ("node", "git"):
        if not shutil.which(executable):
            parser.error(f"{executable} must be on PATH; see .github/TESTING.md.")
    if sys.platform.startswith("linux") and not shutil.which("sh"):
        parser.error("sh must be on PATH for the Git worktree integration test.")
    if not (ROOT / "node_modules/zod").exists():
        parser.error("Run pnpm install --frozen-lockfile before deployment tests; the Node/Python contract must not be skipped.")

    # Resolve discovery from this checkout, regardless of the caller's directory.
    sys.dont_write_bytecode = True
    os.chdir(ROOT)
    suite = unittest.defaultTestLoader.discover(str(ROOT / "deployment/tests"), pattern="test_*.py")
    if not suite.countTestCases():
        parser.error("No deployment tests were discovered.")
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    if not result.wasSuccessful():
        return 1
    if args.allow_skips:
        print("LOCAL SUBSET PASSED: --allow-skips is not complete release validation.")
    elif result.skipped:
        print("INCOMPLETE: skipped deployment tests are not allowed in release validation.", file=sys.stderr)
        return 1
    else:
        print(f"COMPLETE: {result.testsRun} deployment tests passed with no skips.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
