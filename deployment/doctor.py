"""Read-only checks for the fixed-layout Ubuntu deployment; never prints credentials.

Exit 0: local configuration is ready (not an end-to-end platform/model test).
Exit 2: installation is present, but account/project setup is still pending.
Exit 1: installation or isolation/capacity consistency needs repair.
"""
import argparse
from contextlib import closing
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import shlex
import sqlite3
import subprocess
import sys
from urllib.request import Request, build_opener, ProxyHandler

# A diagnostic must not leave __pycache__ in the installed controller directory.
sys.dont_write_bytecode = True

from configure_worker_capacity import validate_policy
from deployment_identity import load_identity
from repository_state import _read_db, project_settings, snapshot_config, validate_target
from switch_repository import LocalResponse


HOME = "/home/superagent"
PROFILE = HOME + "/.dsh/profiles/superagent/cordis.patch.yml"
MANAGER = HOME + "/.dsh/project-manager"
POOL = MANAGER + "/worker-pool.sqlite"
IDENTITY = "/etc/superagent/deployment-identity.json"
RELEASE = HOME + "/dsh-superagent-prototype"
UNITS = ("superagent.service", "superagent-projects.socket", "superagent-projects.service")
ENV_KEYS = {"DSH_SUPERAGENT_MANAGED_PROJECTS", "DSH_SUPERAGENT_WORKER_POOL",
            "DSH_SUPERAGENT_FEISHU_INGRESS", "DSH_HOME"}


def command(argv):
    """Only callers' fixed version/systemctl queries; never include raw output in a report."""
    return subprocess.run(argv, capture_output=True, text=True, timeout=12, check=False, stdin=subprocess.DEVNULL,
                          env={**os.environ, "LARKSUITE_CLI_NO_UPDATE_NOTIFIER": "1",
                               "LARKSUITE_CLI_NO_SKILLS_NOTIFIER": "1"})


def api(port, resource):
    if (port != 3082 and not 39100 <= port <= 39999) or resource not in ("state", "models"):
        raise ValueError("Unexpected diagnostic endpoint")
    request = Request(f"http://127.0.0.1:{port}/orchestrator/api/{resource}",
                      headers={"x-orchestrator-request": "1"})
    with build_opener(ProxyHandler({}), LocalResponse()).open(request, timeout=3) as response:
        body = response.read(2_000_001)
    if len(body) > 2_000_000:
        raise ValueError("Diagnostic response too large")
    value = json.loads(body)
    if not isinstance(value, dict):
        raise ValueError("Unexpected diagnostic response")
    return value


def read_rows(path, query):
    # mode=ro never creates a missing DB or performs the Registry constructor's migrations.
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
        db.row_factory = sqlite3.Row
        return [dict(row) for row in db.execute(query)]


def is_initial_store(state):
    """Accept only a complete, untouched Store before its first settings save.

    Runtime writes schema/master-id on startup, while Store.settings() serves
    in-memory defaults. Missing snapshots in any used or incomplete database
    must remain an error; checking one read transaction also avoids mixed reads.
    """
    columns = {
        "trigger": "id,value,at", "disposition": "id,value", "thread": "key,value",
        "ticket": "id,value", "decision": "id,thread,value", "outbox": "id,value",
        "trigger_thread": "thread,id,at,human", "effect": "kind,key,value,seq,generation,attempts,error,due,since",
    }
    with _read_db(state) as db:
        if db.execute("PRAGMA quick_check(1)").fetchall() != [("ok",)]:
            return False
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'")}
        if tables != {"kv", *columns}:
            return False
        for table, fields in columns.items():
            # Selecting actual Store columns rejects an empty but incomplete schema.
            if db.execute(f'SELECT {fields} FROM "{table}" LIMIT 1').fetchone() is not None:
                return False
        for key, encoded in db.execute("SELECT key,value FROM kv"):
            if key == "schema":
                continue  # _read_db already requires the supported schema version.
            if key != "master-id":
                return False
            value = json.loads(encoded)
            if not isinstance(value, str) or not value.startswith("orchestrator-"):
                return False
        return True


def block_value(text, plugin, key):
    """Read one literal scalar from the installer/runtime's narrow YAML block format."""
    blocks = re.findall(r"(?m)^- id: " + re.escape(plugin) + r"\s*\n((?:[ \t].*\n|\n)*)", text + "\n")
    if len(blocks) != 1:
        raise ValueError("Missing or duplicate deployment profile block")
    values = re.findall(r"(?m)^    " + re.escape(key) + r": ([^\r\n#]+?)\s*$", blocks[0])
    if len(values) != 1:
        raise ValueError("Missing or duplicate deployment profile scalar")
    return values[0].strip().strip("\"'")


class Doctor:
    def __init__(self, root=Path("/"), run=command, fetch=api, identity_loader=load_identity):
        self.root, self.run, self.fetch, self.identity_loader = root, run, fetch, identity_loader
        self.checks = []
        self.units = {}

    def path(self, value):
        return self.root / str(value).replace("\\", "/").lstrip("/")

    def add(self, name, status, message, category="configuration"):
        self.checks.append({"id": name, "status": status, "category": category, "message": message})

    def install(self):
        try:
            release = self.path("/etc/os-release").read_text(encoding="utf-8")
            ok = (re.search(r'(?m)^ID=["\']?ubuntu["\']?$', release)
                  and re.search(r'(?m)^VERSION_ID=["\']?24\.04["\']?$', release)
                  and platform.machine().lower() in ("x86_64", "amd64"))
            self.add("os", "pass" if ok else "fail", "Supported deployment: Ubuntu 24.04 x86_64.", "installation")
        except OSError:
            self.add("os", "fail", "Cannot read the Ubuntu release information.", "installation")
        binaries = {"dsh": ("/usr/local/bin/dsh", "0.2.1-rc.3"),
                    "node": ("/opt/superagent/toolchain/bin/node", None), "pnpm": ("/usr/local/bin/pnpm", None),
                    "gh": ("/opt/superagent/toolchain/bin/gh", None), "lark": ("/usr/local/bin/lark-cli", None)}
        for name, (location, required) in binaries.items():
            # The fresh installer uses an isolated toolchain; older deployments
            # use the system installation. Diagnose either supported layout.
            if name in ("node", "gh") and not self.path(location).is_file():
                location = next((p for p in ("/usr/local/bin/" + name, "/usr/bin/" + name)
                                 if self.path(p).is_file()), location)
            try:
                if not self.path(location).is_file() or not os.access(self.path(location), os.X_OK):
                    raise OSError()
                result = self.run([str(self.path(location)), "--version"])
                version = re.search(r"(?<![\w.])v?(\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?)(?![\w.])", result.stdout)
                if result.returncode or not version:
                    raise ValueError()
                value = version[1]
                valid = not required or value == required
                if name == "node":
                    parts = tuple(map(int, value.split("-")[0].split(".")))
                    valid = parts >= (24, 0, 0) or ((22, 19, 0) <= parts < (23, 0, 0))
                self.add("cli." + name, "pass" if valid else "fail", f"{name} {value}" +
                         ("; incompatible with this release." if not valid else ""), "installation")
            except (OSError, ValueError, subprocess.SubprocessError):
                self.add("cli." + name, "fail", f"{name} is missing or its version cannot be checked.", "installation")
        for name, location in {"home": HOME, "release": RELEASE, "state": HOME + "/.dsh/state",
                               "workspaces": HOME + "/workspaces", "manager": MANAGER}.items():
            self.add("directory." + name, "pass" if self.path(location).is_dir() else "fail",
                     "Required deployment directory: " + location, "installation")
        for name in ("gh-agent", "lark-bot"):
            path = self.path(HOME + "/.local/bin/" + name)
            self.add("wrapper." + name, "pass" if path.is_file() and os.access(path, os.X_OK) else "fail",
                     "Dedicated CLI wrapper: " + name, "installation")

    def unit(self, name, required_active=True):
        try:
            result = self.run(["/usr/bin/systemctl", "show", name, "--no-pager",
                               "--property=LoadState,ActiveState,MainPID,Environment"])
            values = dict(line.split("=", 1) for line in result.stdout.splitlines() if "=" in line)
            loaded = result.returncode == 0 and values.get("LoadState") == "loaded"
            active = values.get("ActiveState") == "active"
            env = {}
            argv = []
            for item in shlex.split(values.get("Environment", "")):
                key, _, value = item.partition("=")
                if key in ENV_KEYS:
                    env[key] = value
            # EnvironmentFile overrides are not expanded by systemctl show. Read the running
            # process's initial environment instead; retain only known non-secret keys.
            if active and name.endswith(".service"):
                pid = values.get("MainPID", "")
                if not re.fullmatch(r"[1-9][0-9]*", pid):
                    raise ValueError()
                raw = self.path("/proc/" + pid + "/environ").read_bytes()
                env = {key: value for row in raw.decode("utf-8").split("\0")
                       for key, _, value in [row.partition("=")] if key in ENV_KEYS}
                if name == "superagent.service" or name.startswith("superagent-project@"):
                    argv = self.path("/proc/" + pid + "/cmdline").read_bytes().decode("utf-8").split("\0")
            self.units[name] = {"active": active, "env": env, "argv": argv}
            healthy = active or (not required_active and values.get("ActiveState") == "inactive")
            self.add("service." + name, "pass" if loaded and healthy else "fail",
                     "Service is loaded" + (" and active." if active else "; not running."), "installation")
            return env
        except (OSError, ValueError, subprocess.SubprocessError):
            self.add("service." + name, "fail", "Cannot inspect service/environment; run doctor as root.", "installation")
            return {}

    def profile(self):
        try:
            content, state = snapshot_config(self.path(PROFILE))
            state = state.as_posix()
            if (not state.startswith(HOME + "/.dsh/state/") or ".." in PurePosixPath(state).parts
                    or not self.path(state).is_dir()):
                raise ValueError()
            text = content.decode("utf-8")
            if block_value(text, "webserver", "host") != "127.0.0.1" or block_value(text, "webserver", "port") != "3082":
                raise ValueError()
            for plugin, directory in (("storage-json", "storages"), ("session-persistence-jsonl", "sessions")):
                if re.search(r"(?m)^- id: " + plugin + r"\s*$", text):
                    if block_value(text, plugin, "root") != HOME + "/.dsh/" + directory:
                        raise ValueError()
            self.add("profile", "pass", "Primary profile uses a managed state directory and localhost:3082.", "installation")
            return state
        except (OSError, UnicodeError, ValueError):
            self.add("profile", "fail", "Primary profile/state is missing or its fixed-layout localhost binding is invalid.", "installation")
            return None

    def identity(self):
        if not self.path(IDENTITY).exists():
            self.add("identity", "pending", "Install the administrator identity file after choosing the agent GitHub account.")
            return None
        try:
            identity = self.identity_loader(self.path(IDENTITY))
            self.add("identity", "pass", "Administrator identity file is valid; no credentials were printed.")
            return identity
        except (OSError, ValueError):
            self.add("identity", "fail", "Administrator identity file is invalid or not root-owned with safe permissions.")
            return None

    def pool(self, managed, primary_env):
        if not managed:
            self.add("worker-pool.mode", "pending", "The primary has shared admission; activate managed mode to enable multiple project runtimes.")
        for name, env in (("primary", primary_env), ("controller", self.units.get("superagent-projects.service", {}).get("env", {}))):
            self.add("worker-pool." + name, "pass" if env.get("DSH_SUPERAGENT_WORKER_POOL") == POOL else "fail",
                     "Service must use the shared worker-pool.sqlite.")
        try:
            rows = read_rows(self.path(POOL), "SELECT limitValue,memoryLimitPercent FROM worker_capacity WHERE id=1")
            if len(rows) != 1:
                raise ValueError()
            limit, threshold = rows[0]["limitValue"], rows[0]["memoryLimitPercent"]
            validate_policy(limit, threshold)
            self.add("worker-capacity", "pass" if threshold == 60 else "fail",
                     f"Worker ceiling: {limit}; new Worker memory threshold must be 60%" +
                     (" (configured)." if threshold == 60 else " (not configured)."))
        except (OSError, ValueError, sqlite3.Error):
            self.add("worker-capacity", "fail", "Shared Worker policy is missing, unreadable, or invalid; expected an initialized 60% policy.")
        try:
            text = self.path("/proc/meminfo").read_text(encoding="utf-8")
            total, available = [int(re.findall(rf"(?m)^{key}:\s+([0-9]+)\s+kB\s*$", text)[0])
                                for key in ("MemTotal", "MemAvailable")]
            if total <= 0 or not 0 <= available <= total:
                raise ValueError()
            used = (total - available) * 100 / total
            self.add("memory", "warn" if used >= 60 else "pass",
                     f"Host memory used: {used:.1f}%; " + ("new Workers wait; existing Workers continue." if used >= 60 else "below admission threshold."), "runtime")
        except (OSError, ValueError, IndexError):
            self.add("memory", "pending", "Memory sample unavailable; admission fails closed until it recovers.", "runtime")

    def live(self, port, state, identity, repository=None, suffix="primary", settings=None):
        try:
            view = self.fetch(port, "state")
            setup = view["setup"]
            if setup["machine"]["stateDir"] != state:
                raise ValueError()
        except (OSError, ValueError, KeyError, TypeError):
            self.add("api." + suffix, "fail", "Local state endpoint is unavailable or reports a different project state.", "installation")
            return
        self.add("api." + suffix, "pass", "Local state API matches the project's state directory.", "installation")
        problem = setup.get("problem")
        accounts = setup.get("accounts") or {}
        if problem or not accounts:
            place = (problem or {}).get("place")
            self.add("accounts." + suffix, "fail" if place == "deployment" else "pending",
                     "Runtime environment needs repair." if place == "deployment" else "GitHub account/repository setup is not ready; complete it in the panel.")
        elif identity is None:
            self.add("accounts." + suffix, "pending", "Runtime has an account, but an administrator identity is required to verify it.")
        else:
            matches = (accounts.get("agent", "").casefold() == identity.github_agent.casefold()
                       and (repository is None or accounts.get("repository", "").casefold() == repository.casefold()))
            self.add("accounts." + suffix, "pass" if matches else "fail", "Runtime GitHub identity and repository " + ("match." if matches else "do not match the configured project."))
        source = (settings or {}).get("sources", {}).get("feishu", {})
        feishu_expected = bool(source.get("enabled") or (identity and identity.feishu_bot_id))
        if feishu_expected:
            actual = accounts.get("feishu") or {}
            if setup.get("feishuProblem") or not actual:
                self.add("feishu." + suffix, "pending", "Feishu was selected, but its bot account is not ready.")
            elif not identity or not identity.feishu_bot_id:
                self.add("feishu." + suffix, "pending", "Pin the expected Feishu bot identity before accepting Feishu setup.")
            else:
                self.add("feishu." + suffix, "pass" if actual.get("botId") == identity.feishu_bot_id else "fail",
                         "Runtime Feishu bot must match the administrator identity.")
        else:
            self.add("feishu." + suffix, "pass", "Feishu is optional and has not been enabled.")
        if view.get("paused"):
            self.add("dispatch." + suffix, "pending", "Project processing is paused; resume it after configuring allowed users.")
        health = view.get("health", {})
        if health.get("runtime", {}).get("state") != "ready" and not problem:
            self.add("runtime." + suffix, "pending", "Runtime is not ready yet; inspect the panel's health indicators.", "runtime")

    def models(self, settings):
        try:
            catalog = self.fetch(3082, "models")
            default = catalog.get("default")
            routes = [((settings or {}).get(key) or {}).get("model") or default for key in ("eval", "executor")]
            providers = {row["id"] for row in catalog.get("groups", []) if isinstance(row, dict) and isinstance(row.get("id"), str)}
            providers.update(value for value in catalog.get("routableProviders", []) if isinstance(value, str))
            selected = all(isinstance(route, dict) and route.get("provider") in providers and route.get("model") for route in routes)
            self.add("models", "pass" if selected else "pending",
                     "Both role model routes are configured; credentials/quota still require a real test task." if selected else
                     "Choose a usable default model or configure both evaluator and Worker model routes in the panel.")
        except (OSError, ValueError, KeyError, TypeError):
            self.add("models", "pending", "Cannot inspect model routes; finish model setup in the panel.")

    def projects(self, state, identity, managed):
        try:
            settings = project_settings(self.path(state)) if state else None
        except (OSError, ValueError, sqlite3.Error, KeyError, TypeError):
            initial = False
            if state and not managed:
                try:
                    initial = is_initial_store(self.path(state))
                except (OSError, ValueError, sqlite3.Error, KeyError, TypeError):
                    pass
            self.add("primary-settings", "pending" if initial else "fail",
                     "Fresh empty Store is using default settings; save the first repository/account configuration in the panel."
                     if initial else "Primary project settings are missing or unreadable.")
            settings = None
        repository = ((settings or {}).get("sources", {}).get("github", {}).get("config") or {}).get("repository")
        if state:
            self.live(3082, state, identity, repository, settings=settings)
        self.models(settings)
        if not managed:
            self.add("managed-mode", "pending", "Initial setup mode: finish account/model/repository setup, then activate managed mode and register the primary project.")
            return
        try:
            rows = read_rows(self.path(MANAGER + "/registry.sqlite"), "SELECT p.repositoryId,p.repository,r.port,r.wanted FROM projects p LEFT JOIN projectRuntime r USING(repositoryId)")
        except (OSError, sqlite3.Error):
            self.add("registry", "pending", "Register the configured primary repository; the project registry is not ready.")
            return
        primary = [row for row in rows if repository and row["repository"].casefold() == repository.casefold()]
        if len(primary) != 1:
            self.add("registry.primary", "pending", "The primary repository is not registered in the project panel.")
        else:
            expected = self.state_for(primary[0], identity)
            self.add("registry.primary", "pass" if state == expected else "fail", "Primary repository registration must match its state directory.")
            if state == expected:
                try:
                    clone, work = self.workspace_for(primary[0], identity)
                    validate_target(self.path(state), repository, Path(clone), Path(work))
                    if not self.path(clone).is_dir() or not self.path(work).is_dir():
                        raise ValueError()
                    self.add("primary-workspace", "pass", "Primary clone/workspace and preparation command match registration.")
                except (OSError, ValueError, sqlite3.Error, KeyError, TypeError):
                    self.add("primary-workspace", "fail", "Primary clone/workspace or preparation command does not match registration.")
        # Main DSH owns its default session root; every satellite gets separate writers.
        roots = {str(self.path(HOME + "/.dsh/sessions").resolve()), str(self.path(HOME + "/.dsh/storages").resolve())}
        ports = {3082}
        for row in rows:
            expected = self.state_for(row, identity)
            if expected == state:
                if row["wanted"]:
                    self.add("instance.primary", "fail", "Primary project is also marked as a satellite; do not run two writers for one state.")
                continue
            if not row["wanted"]:
                continue
            self.satellite(row, expected, identity, roots, ports)
        try:
            result = self.run(["/usr/bin/systemctl", "list-units", "--type=service", "--state=active", "--no-legend", "--plain", "superagent-project@*.service"])
            if result.returncode:
                raise ValueError()
            expected_units = {"superagent-project@" + str(row["repositoryId"]) + ".service" for row in rows
                              if row["wanted"] and self.state_for(row, identity) != state}
            active_units = {line.split()[0] for line in result.stdout.splitlines() if line.strip()}
            self.add("instances.registered", "pass" if active_units <= expected_units else "fail",
                     "Every active satellite must belong to an enabled registered project.")
        except (OSError, ValueError, subprocess.SubprocessError):
            self.add("instances.registered", "fail", "Cannot compare running satellites with the registry.")
        self.add("sessions.scope", "pass", "Checks cover configured active instance roots; they do not certify historical message contents.")

    def workspace_for(self, row, identity):
        if identity and identity.original_project and row["repository"].casefold() == identity.original_project.repository.casefold():
            return identity.original_project.clone_directory.as_posix(), HOME + "/workspaces"
        suffix = "github-" + str(row["repositoryId"])
        return HOME + "/src/" + suffix, HOME + "/workspaces/" + suffix

    def state_for(self, row, identity):
        if not re.fullmatch(r"[1-9][0-9]{0,18}", str(row["repositoryId"])):
            return None
        if identity and identity.original_project and row["repository"].casefold() == identity.original_project.repository.casefold():
            return HOME + "/.dsh/state/superagent"
        return HOME + "/.dsh/state/github-" + str(row["repositoryId"])

    def satellite(self, row, state, identity, roots, ports):
        repo_id, port = str(row["repositoryId"]), row["port"]
        if state is None or type(port) is not int or not 39100 <= port <= 39999 or port in ports:
            self.add("instances", "fail", "Invalid or duplicate registered instance ID/port.")
            return
        ports.add(port)
        instance = MANAGER + "/instances/" + repo_id
        try:
            path = self.path(instance)
            overlay = (path / "runtime.yml").read_text(encoding="utf-8")
            if path.is_symlink() or (path / "runtime.yml").is_symlink():
                raise ValueError()
            expected = {("webserver", "host"): "127.0.0.1", ("webserver", "port"): str(port),
                        ("dsh-superagent", "stateDir"): state,
                        ("storage-json", "root"): instance + "/storages",
                        ("session-persistence-jsonl", "root"): instance + "/sessions"}
            for (plugin, key), value in expected.items():
                if block_value(overlay, plugin, key) != value:
                    raise ValueError()
            for directory in ("sessions", "storages"):
                folder = path / directory
                resolved = str(folder.resolve())
                if folder.is_symlink() or not folder.is_dir() or resolved in roots:
                    raise ValueError()
                roots.add(resolved)
            settings = project_settings(self.path(state))
            clone, work = self.workspace_for(row, identity)
            validate_target(self.path(state), row["repository"], Path(clone), Path(work))
            if not self.path(clone).is_dir() or not self.path(work).is_dir():
                raise ValueError()
            self.add("instance." + repo_id, "pass", "Registered state, localhost port, workspace and session/storage roots agree.")
        except (OSError, ValueError, sqlite3.Error, KeyError, TypeError):
            self.add("instance." + repo_id, "fail", "Instance overlay, workspace or isolated session/storage roots do not match registration.")
            return
        env = self.unit("superagent-project@" + repo_id + ".service")
        valid = (env.get("DSH_SUPERAGENT_WORKER_POOL") == POOL and env.get("DSH_SUPERAGENT_MANAGED_PROJECTS") == "1"
                 and env.get("DSH_SUPERAGENT_FEISHU_INGRESS") == "off")
        self.add("instance-environment." + repo_id, "pass" if valid else "fail", "Satellite must use the shared pool, managed mode and disabled duplicate Feishu ingress.")
        argv = self.units.get("superagent-project@" + repo_id + ".service", {}).get("argv", [])
        patches = [argv[index + 1] for index, value in enumerate(argv[:-1]) if value == "--patch"]
        self.add("instance-patch." + repo_id, "pass" if patches == [instance + "/runtime.yml"] else "fail",
                 "Running satellite must load exactly its own runtime overlay.")
        self.live(port, state, identity, row["repository"], repo_id, settings)

    def check(self):
        self.install()
        env = self.unit("superagent.service")
        managed = env.get("DSH_SUPERAGENT_MANAGED_PROJECTS") == "1"
        argv = self.units.get("superagent.service", {}).get("argv", [])
        self.add("primary-environment", "pass" if env.get("DSH_HOME") == HOME + "/.dsh" and "--patch" not in argv else "fail",
                 "Primary must use its fixed DSH home without a satellite overlay.", "installation")
        self.unit("superagent-projects.socket")
        self.unit("superagent-projects.service", required_active=False)
        # An uninstantiated template is not a running unit; systemctl show differs
        # across systemd versions. Inspect its installed file, then each live unit.
        self.add("service.project-template", "pass" if self.path("/etc/systemd/system/superagent-project@.service").is_file() else "fail",
                 "Satellite systemd template must be installed.", "installation")
        state = self.profile()
        identity = self.identity()
        self.pool(managed, env)
        self.projects(state, identity, managed)
        failed = any(row["status"] == "fail" for row in self.checks)
        pending = any(row["status"] == "pending" for row in self.checks)
        installed = not any(row["status"] == "fail" and row["category"] == "installation" for row in self.checks)
        stage = "installation-incomplete" if not installed else "inconsistent" if failed else "configuration-pending" if pending else "locally-ready"
        return {"stage": stage, "baseInstalled": installed, "exitCode": 1 if failed else 2 if pending else 0,
                "checks": self.checks,
                "limits": ["Read-only local checks: no test task, platform message, login or model completion was sent.",
                           "A locally-ready result does not certify model credentials/quota or real GitHub/Feishu task delivery."]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true", help="Machine-readable, credential-free report")
    args = parser.parse_args()
    report = Doctor().check()
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print("Stage: " + report["stage"])
        for row in report["checks"]:
            print(f"[{row['status'].upper()}] {row['id']}: {row['message']}")
        for limit in report["limits"]:
            print("NOTE: " + limit)
    return report["exitCode"]


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    raise SystemExit(main())
