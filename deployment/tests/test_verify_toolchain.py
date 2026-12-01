"""No installed toolchains or native processes are used by these wrapper tests."""
import json
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import verify_toolchain as probe


class NativeToolchainProbe(unittest.TestCase):
    def test_requires_native_probe_success_and_uses_the_isolated_node(self):
        run = Mock(return_value=SimpleNamespace(returncode=0, stdout='{"ok":true,"step":"pty-exit"}', stderr='SECRET'))
        with patch.dict(probe.os.environ, {"NODE_OPTIONS": "SECRET", "NODE_PATH": "/different/node_modules"}):
            result = probe.verify(run=run)
        self.assertTrue(result["ok"])
        args, kwargs = run.call_args
        self.assertEqual(Path(args[0][0]).as_posix(), "/opt/superagent/toolchain/bin/node")
        self.assertNotIn("NODE_OPTIONS", kwargs["env"])
        self.assertNotIn("NODE_PATH", kwargs["env"])
        self.assertEqual(kwargs["cwd"], "/")
        self.assertEqual(kwargs["timeout"], 12)
        self.assertNotIn("SECRET", json.dumps(result))

    def test_a_version_exit_or_partial_probe_is_not_success(self):
        for output in ('0.2.1-rc.3', '{"ok":true,"step":"resolve"}', '{"ok":true}', '[]', '{"ok":false,"step":"pty-spawn"}'):
            with self.subTest(output=output):
                result = probe.verify(run=Mock(return_value=SimpleNamespace(returncode=0, stdout=output, stderr='SECRET')))
                self.assertFalse(result["ok"])
                self.assertNotIn("SECRET", json.dumps(result))

    def test_native_loader_failure_and_timeout_are_sanitized(self):
        for error in (FileNotFoundError('SECRET'), subprocess.TimeoutExpired('SECRET', 12, output='SECRET')):
            with self.subTest(error=type(error).__name__):
                result = probe.verify(run=Mock(side_effect=error))
                self.assertFalse(result["ok"])
                self.assertNotIn("SECRET", json.dumps(result))
        result = probe.verify(run=Mock(return_value=SimpleNamespace(returncode=1,
            stdout='{"ok":false,"step":"native-ffi"}', stderr='SECRET')))
        self.assertIn("koffi", result["message"])


if __name__ == "__main__":
    unittest.main()
