"""Switch the installed SuperAgent systemd service between repository state directories."""
import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time
import sqlite3
from contextlib import closing
from functools import lru_cache
from urllib.error import URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from deployment_identity import load_identity, valid_repository

from repository_state import (
    adopt_unused_source, assert_idle, check_pair, never_bound, prepare_state, project_settings,
    replace_state, repo_of, restore_config, snapshot_config, undo_adoption, validate_target,
)

HOME = Path("/home/superagent")
PROFILE = HOME / ".dsh/profiles/superagent/cordis.patch.yml"
STATES = HOME / ".dsh/state"
ORIGINAL = STATES / "superagent"
GH = str(HOME / ".local/bin/gh-agent")
LARK = str(HOME / ".local/bin/lark-bot")
VERSION = "8c32a9dc5d72c033816c6a8110b37f40cf94fba4"
UNIT = "superagent.service"


def valid_slug(slug):
    return valid_repository(slug)


@lru_cache(maxsize=1)
def identity():
    return load_identity()


def original_state():
    original = identity().original_project
    if original is None:
        raise ValueError("Configure originalProject explicitly before adopting the legacy original state or its settings.")
    if repo_of(ORIGINAL).lower() != original.repository.lower():
        raise ValueError("The original state does not belong to the configured originalProject repository.")
    return ORIGINAL


def template_state():
    """Use a verified primary project; legacy directory adoption remains explicit."""
    if identity().original_project is not None:
        return original_state()
    primary = snapshot_config(PROFILE)[1]
    if primary.parent != STATES or not re.fullmatch(r"github-[1-9][0-9]{0,18}", primary.name):
        raise ValueError("Initialize and register a numeric-ID primary project before adding projects.")
    repo_id = primary.name.removeprefix("github-")
    repository = repo_of(primary)
    registry = HOME / ".dsh/project-manager/registry.sqlite"
    try:
        with closing(sqlite3.connect(registry.as_uri() + "?mode=ro", uri=True)) as db:
            row = db.execute("SELECT repository FROM projects WHERE repositoryId=?", (repo_id,)).fetchone()
    except sqlite3.Error:
        raise ValueError("Register the initialized primary project before using it as a template.") from None
    if not row or row[0].lower() != repository.lower():
        raise ValueError("The primary state and registered repository identity do not match.")
    validate_target(primary, repository, HOME / "src" / primary.name, HOME / "workspaces" / primary.name)
    return primary


def command(argv, label, timeout=40):
    # Diagnostics from Git, gh or systemd can include URLs or credentials.
    result = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=timeout, check=False)
    if result.returncode:
        raise ValueError(f"{label} failed (exit {result.returncode}).")
    return result.stdout.decode().strip()


def inspect_repository(requested):
    if not valid_slug(requested):
        raise ValueError("Use a GitHub repository in owner/repo format.")
    bot = identity().github_agent
    if command([GH, "api", "user", "--jq", ".login"], "Bot login check").lower() != bot.lower():
        raise ValueError(f"Expected GitHub account {bot}.")
    info = json.loads(command([GH, "api", f"repos/{requested}"], "Bot repository access check"))
    slug = info["full_name"]
    if not valid_slug(slug) or slug.lower() != requested.lower():
        raise ValueError("Use the current canonical owner/repo reported by GitHub.")
    if type(info["id"]) is not int or info["id"] <= 0:
        raise ValueError("Invalid GitHub repository ID.")
    if info.get("archived") or info.get("disabled") or info.get("permissions", {}).get("push") is not True:
        raise ValueError("An active writable repository and accepted Bot invitation are required.")
    url = f"https://github.com/{slug}.git"
    branch = info.get("default_branch")
    if not branch:
        raise ValueError("Create an initial commit and default branch first.")
    command(git_args("ls-remote", "--exit-code", url, f"refs/heads/{branch}"),
            "Read default branch (check that it has a commit)")
    return slug, info["id"]


def git_args(*args):
    return ["/usr/bin/git", "-c", "credential.helper=", "-c", f"credential.helper=!{GH} auth git-credential", *args]


def locations(slug, repo_id):
    original = identity().original_project
    if original is not None and slug.lower() == original.repository.lower():
        return original_state(), original.clone_directory, HOME / "workspaces"
    folder = f"github-{repo_id}"
    return STATES / folder, HOME / "src" / folder, HOME / "workspaces" / folder


def check_clone(clone, slug):
    remote = command(["/usr/bin/git", "-C", str(clone), "remote", "get-url", "origin"], "Clone origin check")
    if remote.removesuffix(".git").lower() != f"https://github.com/{slug}".lower():
        raise ValueError("Existing local clone has a different origin. Inspect it before switching.")


def clone_repo(clone, slug):
    if not clone.exists():
        clone.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=clone.parent) as tmp:
            staged = Path(tmp) / "clone"
            command(git_args("clone", "--no-checkout", "--single-branch", "--",
                             f"https://github.com/{slug}.git", str(staged)), "Clone repository", timeout=1200)
            staged.rename(clone)
    check_clone(clone, slug)


class LocalResponse(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def state_api(port=3082, timeout=5):
    if port != 3082 and not 39100 <= port <= 39999:
        raise ValueError("Invalid project runtime port.")
    req = Request(f"http://127.0.0.1:{port}/orchestrator/api/state", headers={"x-orchestrator-request": "1"})
    with build_opener(ProxyHandler({}), LocalResponse()).open(req, timeout=timeout) as response:
        return json.load(response)


def matches(view, project):
    bot = identity().github_agent
    state, repo = project
    setup = view["setup"]
    accounts = setup.get("accounts") or {}
    return (setup["machine"]["stateDir"] == str(state) and setup["problem"] is None
            and (accounts.get("repository") or "").lower() == repo.lower()
            and (accounts.get("agent") or "").lower() == bot.lower()
            and view["health"]["runtime"]["state"] == "ready")


class Service:
    def __init__(self, control, original_profile, target=None):
        self.control = control
        self.original_profile = original_profile
        self.selected_profile = None
        self.target = target
        self.adopted_revision = None
        self.require_group = False

    def service(self, verb):
        self.control.sendall(verb)
        if self.control.recv(1) != b"1":
            raise RuntimeError(f"systemctl {verb.decode()} {UNIT} failed.")

    def start(self):
        self.service(b"S")

    def stop(self):
        self.service(b"T")

    def idle(self, project):
        assert_idle(project[0])

    def select(self, old, new):
        if self.target and never_bound(project_settings(new[0])):
            self.adopted_revision = adopt_unused_source(new[0], original_state(), (
                self.target["chatId"], self.target["chatName"], LARK))
        if old != new:
            self.selected_profile = replace_state(PROFILE, self.original_profile, new[0])
        self.require_group = self.target is not None

    def restore(self, old, new):
        self.require_group = False
        if old == new and self.adopted_revision is not None:
            undo_adoption(new[0], self.adopted_revision)
        if self.selected_profile is not None:
            restore_config(PROFILE, self.selected_profile, self.original_profile)

    def ready(self, project):
        deadline = time.monotonic() + 140
        while time.monotonic() < deadline:
            try:
                view = state_api()
                if matches(view, project):
                    if not self.require_group or project[1] != self.target["repository"]:
                        return
                    accounts = view["setup"]["accounts"]
                    if ((accounts.get("feishu") or {}).get("botId") == identity().require_feishu()
                            and view["health"].get("feishu", {}).get("state") == "ready"):
                        check_pair(project_settings(project[0]), self.target["chatId"], LARK)
                        return
            except (URLError, OSError, ValueError, KeyError):
                pass
            time.sleep(1)
        raise ValueError(f"Panel did not confirm repository, Bot and runtime readiness for {project[1]}.")


def switch_service(ops, old, new):
    selected = False
    try:
        ops.stop()
        ops.idle(old)  # catch work that arrived during preparation or shutdown
        ops.select(old, new)
        selected = True
        ops.start()
        ops.ready(new)
    except Exception as failure:
        try:
            if selected:
                ops.stop()
                ops.restore(old, new)
            ops.start()
            ops.ready(old)
        except Exception as recovery:
            raise RuntimeError(f"Switch failed: {failure} Recovery failed: {recovery} Inspect {UNIT} before retrying.") from None
        raise ValueError(f"Switch failed; original project restored: {failure}") from None


def run(requested, check_only, control, *, binding=None):
    original_state()
    rev = command(["/usr/bin/git", "-C", str(HOME / "dsh-superagent-prototype"), "rev-parse", "HEAD"], "Deployment version check")
    if rev != VERSION:
        raise ValueError("Review this switch helper for the installed SuperAgent version first.")
    profile, active = snapshot_config(PROFILE)
    if active != ORIGINAL and (active.parent != STATES or not re.fullmatch(r"github-[1-9][0-9]*", active.name)):
        raise ValueError("The profile points outside this deployment's managed repository states.")
    old = (active, repo_of(active))
    view = state_api()
    if not matches(view, old):
        raise ValueError("The running service and profile disagree or setup is incomplete.")
    slug, repo_id = inspect_repository(requested)
    if binding and (str(repo_id) != binding["repositoryId"] or slug != binding["repository"]):
        raise ValueError("GitHub 仓库身份与登记不符。")
    dest, clone, workspace = locations(slug, repo_id)
    print(f"Current: {old[1]}   Target: {slug}", flush=True)
    needs_pair = False
    if dest.exists():
        validate_target(dest, slug, clone, workspace)
        if binding:
            settings = project_settings(dest)
            needs_pair = never_bound(settings)
            if not needs_pair:
                check_pair(settings, binding["chatId"], LARK)
    if clone.exists():
        check_clone(clone, slug)
    elif dest.exists():
        raise ValueError("The registered clone is missing. Inspect the existing worktrees before switching.")
    if dest == active and not needs_pair:
        if binding:
            service = Service(control, profile, binding)
            service.require_group = True
            service.ready(old)
        print("Already active and verified.")
        return
    if view["load"]["running"] or view["load"]["queued"]:
        raise ValueError("Finish the running or queued tickets before switching.")
    assert_idle(active)
    if check_only:
        print("CHECK_OK: GitHub access, default branch, current work and repository paths verified.")
        return
    clone_repo(clone, slug)
    if not dest.exists():
        pair = (binding["chatId"], binding["chatName"], LARK) if binding else None
        prepare_state(original_state(), dest, slug, clone, workspace, pair=pair)
    validate_target(dest, slug, clone, workspace)
    assert_idle(active)
    print("Activating target and checking the panel...", flush=True)
    switch_service(Service(control, profile, binding), old, (dest, slug))
    print(f"ACTIVE: {slug}. Check the panel processing status; new projects start paused.")


def main():
    import contextlib
    import fcntl
    import pwd

    if len(sys.argv) != 3 or sys.argv[1] not in ("check", "switch") or not valid_slug(sys.argv[2]):
        print("Usage: switch_repository.py check|switch owner/repo", file=sys.stderr)
        return 2
    if os.getuid() != 0:
        print("Start this helper through the deployment's SSH wrapper.", file=sys.stderr)
        return 2
    check_only = sys.argv[1] == "check"
    os.umask(0o077)
    # The service account controls its checkout, config and CLI wrappers. Only
    # the parent stays privileged, and its only requests are for this fixed unit.
    with contextlib.ExitStack() as stack:
        lock_path = Path("/run/superagent-repository-switch.lock")
        lock = None
        if not check_only or lock_path.exists():
            lock = stack.enter_context(lock_path.open("rb" if check_only else "ab"))
            try:
                fcntl.flock(lock, (fcntl.LOCK_SH if check_only else fcntl.LOCK_EX) | fcntl.LOCK_NB)
            except BlockingIOError:
                print("Another repository switch is in progress.", file=sys.stderr)
                return 1
        if (subprocess.run(["/usr/bin/systemctl", "is-active", "--quiet", UNIT]).returncode != 0
                or command(["/usr/bin/systemctl", "show", "--property=User", "--value", UNIT], "Service user check") != "superagent"):
            print("Expected an active superagent.service running as superagent.", file=sys.stderr)
            return 1
        account = pwd.getpwnam("superagent")
        parent, child = socket.socketpair()
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        pid = os.fork()
        if pid == 0:
            parent.close()
            try:
                if lock is not None:
                    lock.close()
                os.initgroups(account.pw_name, account.pw_gid)
                os.setgid(account.pw_gid)
                os.setuid(account.pw_uid)
                os.environ.clear()
                os.environ.update(HOME=str(HOME), USER="superagent", LOGNAME="superagent", LANG="C.UTF-8",
                                  PATH=f"{HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin",
                                  GH_PROMPT_DISABLED="1", GIT_TERMINAL_PROMPT="0")
                os.chdir(HOME)
                run(sys.argv[2], check_only, child)
                sys.stdout.flush()
            except Exception as exc:
                print(f"ERROR: {exc}", file=sys.stderr, flush=True)
                os._exit(1)
            os._exit(0)
        child.close()
        with parent:
            while verb := parent.recv(1):
                if check_only or verb not in (b"T", b"S"):
                    break
                action = "start" if verb == b"S" else "stop"
                code = subprocess.run(["/usr/bin/systemctl", action, UNIT], check=False).returncode
                try:
                    parent.sendall(b"1" if code == 0 else b"0")
                except BrokenPipeError:
                    break
        return 0 if os.waitpid(pid, 0)[1] == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
