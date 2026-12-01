"""Initialize one fresh primary project using the supported local management API.

Run as the superagent service user. Credentials and the root-owned deployment
identity must already be configured. This is not an upgrade or repository switch
tool; it never writes the application or registry databases.
"""
import argparse
from contextlib import closing
from copy import deepcopy
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener

import switch_repository as switch
from repository_state import (_prepare_command, _read, _read_db, assert_idle, project_settings,
                              replace_state, snapshot_config, validate_target)

READ_ONLY_RULE = {"id": "bootstrap-read-only", "name": "Explicit read-only checks", "enabled": True,
                  "instruction": "Accept explicit requests from authorized people to inspect or explain this repository. "
                  "Read files and run read-only inspection commands, then answer with relevant file paths. "
                  "Do not modify files, create commits, push branches or open pull requests for these tasks."}


class LocalApi:
    def __init__(self):
        self.opener = build_opener(ProxyHandler({}), switch.LocalResponse())

    def request(self, method, route, body=None):
        request = Request("http://127.0.0.1:3082/orchestrator/api/" + route,
                          data=None if body is None else json.dumps(body).encode(), method=method,
                          headers={"x-orchestrator-request": "1", "Content-Type": "application/json"})
        try:
            with self.opener.open(request, timeout=45) as response:
                return json.load(response)
        except HTTPError as error:
            # API diagnostics can embed account/CLI output. Do not print bodies.
            hint = " Check bootstrap/managed mode and the local panel." if error.code in (400, 404) else ""
            raise ValueError(f"Local API {method} {route} returned HTTP {error.code}.{hint}") from None
        except (URLError, OSError, json.JSONDecodeError):
            raise ValueError(f"Local API {method} {route} is unavailable. Check superagent.service and retry.") from None

    def settings(self):
        # Saving a source may reload the plugin. Only reads are retried; a lost
        # mutation response is reconciled by rerunning this idempotent command.
        deadline = time.monotonic() + 90
        while True:
            try:
                value = self.request("GET", "settings")
                if isinstance(value.get("blocks"), dict) and isinstance(value.get("sources"), list):
                    return value
            except ValueError:
                pass
            if time.monotonic() >= deadline:
                raise ValueError("The local settings API did not become available. Check superagent.service.")
            time.sleep(1)


def fresh_identity():
    identity = switch.identity()
    if identity.original_project is not None:
        raise ValueError("This bootstrap is for a fresh numeric-ID primary. Use the migration guide for originalProject deployments.")
    return identity


def target(repository):
    fresh_identity()
    slug, repo_id = switch.inspect_repository(repository)
    state, clone, workspace = switch.locations(slug, repo_id)
    return slug, repo_id, state, clone, workspace


def require_stopped():
    result = subprocess.run(["systemctl", "show", switch.UNIT, "--property=ActiveState", "--value"],
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            timeout=15, check=False, text=True)
    if result.returncode or result.stdout.strip() not in ("inactive", "failed"):
        raise ValueError("Stop superagent.service before prepare; start it again afterwards in bootstrap mode.")


def initial_settings(state):
    # A brand-new Store deliberately has no persisted settings snapshot until
    # the first API save. Treat only that precise case as schema defaults.
    with _read_db(state) as db:
        if _read(db, "settings-revision") is None:
            if db.execute("SELECT 1 FROM kv WHERE key GLOB 'settings*' LIMIT 1").fetchone():
                raise ValueError("The initial state has incomplete settings history; inspect it before bootstrap.")
            return None
    return project_settings(state)


def stored_repository(state):
    settings = initial_settings(state) or {}
    return settings.get("sources", {}).get("github", {}).get("config", {}).get("repository", "")


def empty_initial_state(state):
    """Allow only an untouched blank profile; never abandon a configured state."""
    if not state.exists():
        return
    settings = initial_settings(state)
    if settings is not None:
        sources = settings.get("sources", {})
        executor, evaluation = settings["executor"], settings["eval"]
        if (set(sources) - {"github", "feishu"}
                or any(source.get("config", {}).get("repository") or source.get("config", {}).get("chats")
                       or source.get("config", {}).get("cli") not in (None, "", "gh" if name == "github" else "")
                       for name, source in sources.items())
                or any(part.get("allowed") for part in settings["policy"]["sources"].values())
                or executor["directory"] or executor["prepare"] or executor.get("model")
                or executor.get("blockedCommands") or executor.get("maxWorkers", 3) != 3
                or evaluation.get("model") or evaluation.get("mode", "observe") != "observe"):
            raise ValueError("The old profile already has project configuration. Bootstrap will not switch it.")
    assert_idle(state)
    with closing(sqlite3.connect((state / "orchestrator.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
        if db.execute("""SELECT 1 FROM kv WHERE key GLOB 'settings-version:*'
                         AND json_extract(value,'$.source') IN ('panel','tool','sync') LIMIT 1""").fetchone():
            raise ValueError("The old profile has saved operator settings. Bootstrap will not abandon them.")
        for name in ("ticket", "trigger", "thread", "outbox", "effect"):
            if db.execute(f'SELECT 1 FROM "{name}" LIMIT 1').fetchone():
                raise ValueError("The old profile has work history. Bootstrap will not abandon it.")


def prepare(repository):
    require_stopped()
    slug, repo_id, state, clone, workspace = target(repository)
    original, current = snapshot_config(switch.PROFILE)
    if current != state:
        empty_initial_state(current)
        if state.exists() or state.is_symlink():
            raise ValueError("The target state already exists outside this profile. Refusing automatic adoption.")
    elif state.exists():
        stored = stored_repository(state)
        if stored and stored.lower() != slug.lower():
            raise ValueError("The current primary state belongs to another repository.")
    switch.clone_repo(clone, slug)
    workspace.mkdir(mode=0o700, parents=True, exist_ok=True)
    if current != state:
        require_stopped()
        replace_state(switch.PROFILE, original, state)
    return {"status": "prepared", "repository": slug, "repositoryId": str(repo_id), "stateDir": str(state),
            "next": "Start superagent.service in bootstrap mode, then run configure."}


def primary(repository, api):
    slug, repo_id, state, clone, workspace = target(repository)
    if snapshot_config(switch.PROFILE)[1] != state:
        raise ValueError("This repository is not the prepared primary. Run prepare with the service stopped first.")
    view = api.request("GET", "state")
    if view.get("setup", {}).get("machine", {}).get("stateDir") != str(state):
        raise ValueError("The running service uses a different state directory. Restart it after prepare.")
    switch.check_clone(clone, slug)
    return slug, repo_id, state, clone, workspace


def source(view, name):
    found = [row for row in view["sources"] if row["id"] == name]
    if len(found) != 1 or not found[0].get("installed"):
        raise ValueError(f"Install the {name} source plugin in the superagent profile first.")
    return found[0]


def configure(repository, github_users, api=None, *, read_only_rule=False):
    identity = fresh_identity()
    users = sorted(set(github_users), key=str.lower)
    if (not users or len({user.lower() for user in users}) != len(users)
            or any(not re.fullmatch(r"[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*", user) or len(user) > 39 for user in users)
            or identity.github_agent.lower() in {user.lower() for user in users}):
        raise ValueError("Supply distinct human GitHub logins with --github-user; do not authorize the agent itself.")
    api = api or LocalApi()
    slug, repo_id, state, clone, workspace = primary(repository, api)
    view = api.settings()
    github = source(view, "github")
    value = deepcopy(github["value"])
    config = value["config"]
    if (config.get("repository") not in (None, "", slug)
            or config.get("cli") not in (None, "", "gh", switch.GH)
            or any(config.get(key) for key in ("observeIssues", "observePulls", "observeComments", "observeCi"))):
        raise ValueError("GitHub settings were customized. Bootstrap will not replace them.")
    value["enabled"] = True
    config.update(repository=slug, cli=switch.GH,
                  observeIssues=False, observePulls=False, observeComments=False, observeCi=False)
    executor = deepcopy(view["blocks"]["executor"]["value"])
    prepare_command = _prepare_command(clone)
    if executor["directory"] not in ("", workspace.as_posix()) or executor["prepare"] not in ("", prepare_command):
        raise ValueError("Executor paths were customized. Bootstrap will not replace them.")
    executor.update(directory=workspace.as_posix(), prepare=prepare_command)
    policy = deepcopy(view["blocks"]["policy"]["value"])
    github_policy = policy["sources"].setdefault("github", {"allowed": [], "admission": {}})
    existing = github_policy.get("allowed", [])
    if existing and {row["id"].lower() for row in existing} != {user.lower() for user in users}:
        raise ValueError("GitHub authorization is already configured differently. Use the panel to change it.")
    if not existing:
        github_policy["allowed"] = [{"id": user} for user in users]
    if read_only_rule:
        rules = [rule for rule in policy["rules"] if rule["id"] == READ_ONLY_RULE["id"]]
        if rules and rules != [READ_ONLY_RULE]:
            raise ValueError("The bootstrap read-only rule was customized. Use the panel to review it.")
        if not rules:
            policy["rules"].append(deepcopy(READ_ONLY_RULE))
    desired = [("source:github", github, value), ("executor", view["blocks"]["executor"], executor),
               ("policy", view["blocks"]["policy"], policy)]
    changes = [(block, old, wanted) for block, old, wanted in desired if old["value"] != wanted]
    if changes:
        assert_idle(state)
        api.request("POST", "executor/pause", {"paused": True})
        for block, old, wanted in changes:
            api.request("PUT", "settings/" + block, {"value": wanted, "revision": old["revision"]})
            api.settings()
    # A repeat invocation verifies only; it does not pause a working deployment,
    # change model choices, reset policies or rewrite settings revision history.
    validate_target(state, slug, clone, workspace)
    return {"status": "configured" if changes else "already-configured", "repository": slug,
            "repositoryId": str(repo_id), "paused": project_settings(state)["paused"],
            "next": "Activate managed mode, then run register. Resume processing explicitly after review."}


def register(repository, api=None):
    api = api or LocalApi()
    slug, repo_id, state, clone, workspace = primary(repository, api)
    validate_target(state, slug, clone, workspace)
    projects = api.request("GET", "projects")
    found = [row for row in projects["projects"] if row["repository"].lower() == slug.lower()
             or row["repositoryId"] == str(repo_id)]
    if found:
        if len(found) != 1 or found[0]["repository"].lower() != slug.lower() or found[0]["repositoryId"] != str(repo_id):
            raise ValueError("The project registry has a conflicting repository identity.")
        return {"status": "already-registered", "repository": slug, "repositoryId": str(repo_id)}
    if not project_settings(state)["paused"]:
        raise ValueError("Pause the primary project before initial registration.")
    api.request("POST", "projects/configure", {"repository": slug, "chatId": None, "shared": None, "revision": None})
    return {"status": "registered", "repository": slug, "repositoryId": str(repo_id), "paused": True,
            "next": "Review model, permissions and capacity in the panel; explicitly resume when ready."}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subcommands = parser.add_subparsers(dest="command", required=True)
    for name in ("prepare", "configure", "register"):
        command = subcommands.add_parser(name)
        command.add_argument("--repository", required=True, help="Canonical GitHub owner/repo")
        if name == "configure":
            command.add_argument("--github-user", required=True, action="append", help="Authorized human login (repeatable)")
            command.add_argument("--read-only-rule", action="store_true", help="Explicitly add a rule allowing read-only repository checks")
    args = parser.parse_args()
    try:
        import pwd
        if os.geteuid() != pwd.getpwnam("superagent").pw_uid:
            raise ValueError("Run this command as the superagent service user, not root.")
        result = configure(args.repository, args.github_user, read_only_rule=args.read_only_rule) if args.command == "configure" else globals()[args.command](args.repository)
        print(json.dumps(result, ensure_ascii=False))
    except (ValueError, OSError, sqlite3.Error, subprocess.SubprocessError) as error:
        print(f"BOOTSTRAP_FAILED: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
