"""Exercise the installer's actual preflight without systemd, network or credentials."""
from copy import deepcopy
import io
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, patch
from urllib import request

DEPLOYMENT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DEPLOYMENT))
from deployment_identity import DeploymentIdentity
import repository_state as state
import switch_repository as switch

# Run the same code that executes before any service is stopped or mode changes.
INSTALLER = (DEPLOYMENT / "install-ubuntu.sh").read_text(encoding="utf-8")
PREFLIGHT = INSTALLER.split('  /usr/bin/python3 - "$CONTROL" "$mode" <<\'PY\'\n', 1)[1].split('\nPY\n', 1)[0]


class ManagedActivation(unittest.TestCase):
    def setUp(self):
        self.directory = switch.STATES / "github-42"
        self.identity = DeploymentIdentity("fixture-bot", "ou_fixture")
        self.settings = {"paused": True, "sources": {"github": {
            "enabled": True, "config": {"repository": "team/first", "cli": switch.GH}}}}
        self.view = {"paused": True, "setup": {"machine": {"stateDir": str(self.directory)},
            "problem": None, "accounts": {"agent": "fixture-bot", "repository": "team/first"}},
            "health": {"models": {"state": "error", "detail": "Model provider not configured"},
                       "runtime": {"state": "paused"}}}

    def run_preflight(self, mode="--activate-managed", validate_error=None):
        opener = Mock()
        opener.open.return_value = io.StringIO(json.dumps(self.view))
        with patch.object(sys, "argv", ["preflight", str(DEPLOYMENT), mode]), \
                patch.object(sys, "path", list(sys.path)), \
                patch.object(switch, "identity", return_value=self.identity), \
                patch.object(state, "snapshot_config", return_value=(b"", self.directory)), \
                patch.object(state, "project_settings", return_value=deepcopy(self.settings)), \
                patch.object(state, "validate_target", side_effect=validate_error) as validate, \
                patch.object(state, "assert_idle") as idle, \
                patch.object(Path, "exists", return_value=False), \
                patch.object(request, "build_opener", return_value=opener), \
                patch("builtins.print"):
            exec(compile(PREFLIGHT, "install-ubuntu.sh:mode-preflight", "exec"), {})
            return validate.call_args_list, idle.call_args_list

    def test_valid_primary_can_activate_before_model_credentials(self):
        calls, idle = self.run_preflight()
        self.assertEqual(calls[0].args, (self.directory, "team/first", switch.HOME / "src/github-42",
                                      switch.HOME / "workspaces/github-42"))
        self.assertEqual(len(idle), 1)

    def test_running_state_must_match_the_profile(self):
        self.view["setup"]["machine"]["stateDir"] = str(switch.STATES / "github-99")
        with self.assertRaisesRegex(SystemExit, "state directory differs"):
            self.run_preflight()

    def test_primary_must_have_the_prepared_numeric_directory(self):
        self.directory = switch.ORIGINAL
        self.view["setup"]["machine"]["stateDir"] = str(self.directory)
        with self.assertRaisesRegex(SystemExit, "numeric-ID primary"):
            self.run_preflight()

    def test_refuses_unverified_or_foreign_account_and_repository(self):
        for accounts in (None, {}, {"agent": "other", "repository": "team/first"},
                         {"agent": "fixture-bot", "repository": "team/other"}):
            with self.subTest(accounts=accounts):
                self.view["setup"]["accounts"] = accounts
                with self.assertRaisesRegex(SystemExit, "live GitHub account/repository"):
                    self.run_preflight()

    def test_setup_problem_blocks_activation_even_if_cached_account_matches(self):
        self.view["setup"]["problem"] = {"place": "github", "message": "login required"}
        with self.assertRaisesRegex(SystemExit, "live GitHub account/repository"):
            self.run_preflight()

    def test_wrong_source_cli_disabled_source_and_custom_executor_are_refused(self):
        self.settings["sources"]["github"]["config"]["cli"] = "/other/gh"
        with self.assertRaisesRegex(SystemExit, "isolated gh-agent"):
            self.run_preflight()
        self.settings["sources"]["github"]["config"]["cli"] = switch.GH
        self.settings["sources"]["github"]["enabled"] = False
        with self.assertRaisesRegex(SystemExit, "isolated gh-agent"):
            self.run_preflight()
        self.settings["sources"]["github"]["enabled"] = True
        with self.assertRaisesRegex(ValueError, "Unexpected workspace"):
            self.run_preflight(validate_error=ValueError("Unexpected workspace or preparation command"))

    def test_pause_is_an_explicit_boolean(self):
        self.view["paused"] = "true"
        with self.assertRaisesRegex(SystemExit, "explicitly paused"):
            self.run_preflight()

    def test_optional_feishu_must_match_when_enabled(self):
        self.settings["sources"]["feishu"] = {"enabled": True, "config": {"cli": switch.LARK}}
        with self.assertRaisesRegex(SystemExit, "enabled Feishu source"):
            self.run_preflight()
        self.view["setup"]["accounts"]["feishu"] = {"botId": "ou_fixture"}
        self.run_preflight()
        self.view["setup"]["feishuProblem"] = {"place": "feishu"}
        with self.assertRaisesRegex(SystemExit, "enabled Feishu source"):
            self.run_preflight()

    def test_configuration_mode_still_allows_fixing_account_or_executor_settings(self):
        self.view["setup"]["accounts"] = None
        self.view["setup"]["problem"] = {"place": "github"}
        self.settings["sources"]["github"]["config"]["cli"] = "/wrong/gh"
        calls, idle = self.run_preflight("--configure-mode")
        self.assertEqual(calls, [])
        self.assertEqual(len(idle), 1)


if __name__ == "__main__":
    unittest.main()
