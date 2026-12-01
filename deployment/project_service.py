"""Local project registry and switch jobs for the SuperAgent panel."""
from contextlib import closing, contextmanager
from datetime import datetime, timezone
import hashlib
from http.server import BaseHTTPRequestHandler
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
from urllib.error import URLError

import switch_repository as switch
import project_runtime as runtime
import repository_state
from repository_state import check_group_history, check_pair, never_bound, project_settings, repo_of, snapshot_config, validate_target

REGISTRY = switch.HOME / ".dsh/project-manager/registry.sqlite"
LOCK = Path("/run/superagent-repository-switch.lock")
MUTATIONS = threading.Lock()
# Read the installed unit's path before the unprivileged controller clears its environment.
WORKER_POOL = os.environ.get("DSH_SUPERAGENT_WORKER_POOL")
ROUTING_CONFIG = os.environ.get("DSH_SUPERAGENT_FEISHU_ROUTING_CONFIG")


def routing_manifest():
    if not ROUTING_CONFIG:
        return None
    return json.loads(Path(ROUTING_CONFIG).read_text(encoding="utf-8"))


def legacy_entry(manifest, repository):
    if manifest:
        for entry in manifest["projects"]:
            if entry["repository"].lower() == repository.lower():
                return entry
    return None


def legacy_revision(project, manifest):
    data = [project["repositoryId"], project["repository"], project["chatId"], legacy_entry(manifest, project["repository"])]
    return hashlib.sha256(json.dumps(data, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def allowed_people(settings):
    users = settings["policy"]["sources"].get("feishu", {}).get("allowed", [])
    return [{"id": u["id"], **({"name": u["name"]} if u.get("name") else {})} for u in users
            if isinstance(u, dict) and isinstance(u.get("id"), str) and re.fullmatch(r"ou_[A-Za-z0-9]+", u["id"])]


def project_people(state):
    try:
        if state == switch.ORIGINAL:
            switch.original_state()
        if state.exists():
            configured = project_settings(state)
            if not never_bound(configured):
                return allowed_people(configured)
        # Newly provisioned or never-bound projects adopt the template's existing human allowlist.
        return allowed_people(project_settings(switch.template_state()))
    except (ValueError, OSError, sqlite3.Error, KeyError):
        return []


def routing_acknowledgements(chat_id):
    if not repository_state.ROUTING_DB:
        return {}
    path = Path(repository_state.ROUTING_DB)
    if not path.is_absolute():
        return {}
    try:
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0.5)) as db:
            return {(repo.lower(), role): revision for repo, role, revision in db.execute(
                "SELECT repository,role,revision FROM feishu_config_applied WHERE chatId=?", (chat_id,))}
    except sqlite3.Error:
        # An old or offline routing process cannot confirm a newly saved revision.
        return {}


def feishu_ready(active):
    return active is not None and active.get("health", {}).get("feishu", {}).get("state") == "ready"


def validate_shared(shared, manifest):
    if shared is None:
        return None
    if not isinstance(shared, dict) or set(shared) != {"chatId", "description", "signals", "allowedUsers"}:
        raise ValueError("共享群设置格式无效。")
    if not manifest or shared["chatId"] != manifest["chatId"]:
        raise ValueError("请选择部署已配置的共享飞书群。")
    description = shared["description"].strip() if isinstance(shared["description"], str) else ""
    signals, users = shared["signals"], shared["allowedUsers"]
    if not 1 <= len(description) <= 800:
        raise ValueError("请填写 1 至 800 字的项目用途。")
    if (not isinstance(signals, list) or not 1 <= len(signals) <= 32
            or any(not isinstance(s, str) or not 2 <= len(s.strip()) <= 100 for s in signals)):
        raise ValueError("请填写 1 至 32 个项目特征词，每项 2 至 100 字。")
    signals = [s.strip() for s in signals]
    if len({s.casefold() for s in signals}) != len(signals):
        raise ValueError("项目特征词重复。")
    if (not isinstance(users, list) or not 1 <= len(users) <= 256
            or any(not isinstance(u, str) or not re.fullmatch(r"ou_[a-zA-Z0-9]+", u) for u in users)
            or len(set(users)) != len(users)):
        raise ValueError("请选择有效且不重复的飞书派活人员。")
    return {"chatId": manifest["chatId"], "description": description, "signals": signals, "allowedUsers": users}


def worker_memory_status(limit_percent):
    """Describe the same whole-host admission threshold used by the Worker pool."""
    used_percent = None
    blocked = True
    try:
        text = Path("/proc/meminfo").read_text(encoding="utf-8")
        values = {}
        for key in ("MemTotal", "MemAvailable"):
            rows = re.findall(rf"^{key}:\s+([0-9]+)\s+kB\s*$", text, re.M)
            if len(rows) != 1 or int(rows[0]) > 9_007_199_254_740_991:
                raise ValueError("Invalid memory sample")
            values[key] = int(rows[0])
        total, available = values["MemTotal"], values["MemAvailable"]
        if total > 0 and 0 <= available <= total:
            used_percent = (total - available) * 100.0 / total
            blocked = used_percent >= limit_percent
    except (OSError, UnicodeError, ValueError, KeyError):
        pass
    return {"limitPercent": limit_percent, "usedPercent": used_percent, "blocked": blocked}


def global_workers():
    if not WORKER_POOL:
        return None
    path = Path(WORKER_POOL)
    if not path.is_absolute():
        return None
    try:
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0.5)) as db:
            # Hot policy updates and admission transactions must not produce a mixed panel snapshot.
            db.execute("BEGIN")
            limit, memory_limit = 2, None
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='worker_capacity'").fetchone():
                policy = db.execute("SELECT limitValue,memoryLimitPercent FROM worker_capacity WHERE id=1").fetchone()
                if (policy is None or type(policy[0]) is not int or not 1 <= policy[0] <= 16
                        or (policy[1] is not None and (type(policy[1]) is not int or not 1 <= policy[1] <= 99))):
                    return None
                limit, memory_limit = policy
            # An abandoned waiter's eligibility expires after 45s; an occupied seat has no time-based expiry.
            running, queued = db.execute("""SELECT count(slot),
                count(CASE WHEN slot IS NULL AND seen >= ? THEN 1 END)
                FROM worker_slot""", (int(time.time() * 1000) - 45_000,)).fetchone()
        result = {"limit": limit, "running": running, "queued": queued}
        if memory_limit is not None:
            result["memory"] = worker_memory_status(memory_limit)
        return result
    except sqlite3.Error:
        return None


class Conflict(ValueError):
    pass


def json_values(text):
    decoder = json.JSONDecoder()
    text = text.lstrip()
    while text:
        value, end = decoder.raw_decode(text)
        yield value
        text = text[end:].lstrip()


def chat_rows(value):
    if isinstance(value, list):
        for item in value:
            yield from chat_rows(item)
    elif isinstance(value, dict):
        chat_id, name = value.get("chat_id"), value.get("name")
        if valid_chat(chat_id) and isinstance(name, str) and name.strip():
            yield {"chatId": chat_id, "chatName": name}
        else:
            for item in value.values():
                yield from chat_rows(item)


def valid_chat(value):
    return isinstance(value, str) and re.fullmatch(r"oc_[a-zA-Z0-9]{1,100}", value)


def list_chats():
    bot_id = switch.identity().require_feishu()
    identity = switch.command([switch.LARK, "api", "GET", "/open-apis/bot/v3/info",
                               "--as", "bot", "--format", "ndjson"], "Feishu bot identity")
    if not any(value.get("bot", {}).get("open_id") == bot_id for value in json_values(identity)):
        raise ValueError("飞书 CLI 使用的机器人与部署身份不符。")
    result = switch.command([switch.LARK, "im", "+chat-list", "--as", "bot", "--page-all",
                             "--format", "json"], "Feishu joined chats", timeout=60)
    chats = {row["chatId"]: row for page in json_values(result) for row in chat_rows(page)}
    return sorted(chats.values(), key=lambda row: (row["chatName"], row["chatId"]))


def inspect_chat(chat_id):
    for chat in list_chats():
        if chat["chatId"] == chat_id:
            return chat
    raise ValueError("机器人未加入所选群，请检查群机器人后刷新列表。")


class Registry:
    def __init__(self, path):
        self.path = path
        path.parent.mkdir(mode=0o700, exist_ok=True, parents=True)
        with self.db() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS projects (
                    repositoryId TEXT PRIMARY KEY, repository TEXT COLLATE NOCASE NOT NULL UNIQUE,
                    chatId TEXT UNIQUE, chatName TEXT);
                CREATE TABLE IF NOT EXISTS operation (
                    singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL, repository TEXT NOT NULL,
                    status TEXT NOT NULL, error TEXT, previousState TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS projectRuntime (
                    repositoryId TEXT PRIMARY KEY REFERENCES projects(repositoryId),
                    port INTEGER NOT NULL UNIQUE CHECK(port BETWEEN 39100 AND 39999),
                    wanted INTEGER NOT NULL DEFAULT 0 CHECK(wanted IN (0,1)));
                CREATE TABLE IF NOT EXISTS projectRouting (
                    repositoryId TEXT PRIMARY KEY REFERENCES projects(repositoryId), repository TEXT COLLATE NOCASE NOT NULL UNIQUE,
                    sharedChatId TEXT, description TEXT NOT NULL, signals TEXT NOT NULL, allowedUsers TEXT NOT NULL,
                    dedicatedChatId TEXT, revision TEXT NOT NULL, sharedSince TEXT, userSince TEXT NOT NULL, dedicatedSince TEXT);
            """)
            db.execute("BEGIN IMMEDIATE")
            if any(row["name"] == "chatId" and row["notnull"] for row in db.execute("PRAGMA table_info(projects)")):
                # Preserve registry IDs and external references. A NULL chat reserves no dedicated group.
                db.execute("""CREATE TABLE projects_nullable(repositoryId TEXT PRIMARY KEY,
                    repository TEXT COLLATE NOCASE NOT NULL UNIQUE, chatId TEXT UNIQUE, chatName TEXT)""")
                db.execute("INSERT INTO projects_nullable SELECT repositoryId,repository,chatId,chatName FROM projects")
                db.execute("DROP TABLE projects")
                db.execute("ALTER TABLE projects_nullable RENAME TO projects")

    @contextmanager
    def db(self):
        with closing(sqlite3.connect(self.path, timeout=10)) as db:
            db.row_factory = sqlite3.Row
            with db:
                yield db

    def register(self, slug, repo_id, chat):
        repo_id = str(repo_id)
        with self.db() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM projects WHERE repositoryId=? OR repository=? OR chatId=?",
                             (repo_id, slug, chat["chatId"])).fetchall()
            if row and (len(row) != 1 or row[0]["repositoryId"] != repo_id or row[0]["chatId"] != chat["chatId"]):
                raise Conflict("该仓库或飞书群已经绑定到另一个项目。")
            db.execute("""INSERT INTO projects(repositoryId,repository,chatId,chatName) VALUES (?,?,?,?)
                ON CONFLICT(repositoryId) DO UPDATE SET repository=excluded.repository,chatName=excluded.chatName""",
                       (repo_id, slug, chat["chatId"], chat["chatName"]))
        return {"repository": slug, "repositoryId": repo_id, **chat}

    def routing(self, project_id=None):
        with self.db() as db:
            rows = db.execute("SELECT * FROM projectRouting WHERE repositoryId=?", (project_id,)) if project_id else db.execute("SELECT * FROM projectRouting")
            return {row["repositoryId"]: dict(row) for row in rows}

    def configure(self, slug, repo_id, dedicated, shared, revision, manifest, *, primary=False):
        repo_id = runtime.numeric_id(str(repo_id))
        now = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        chat_id = dedicated["chatId"] if dedicated else None
        with self.db() as db:
            db.execute("BEGIN IMMEDIATE")
            project = db.execute("SELECT * FROM projects WHERE repositoryId=? OR repository=?", (repo_id, slug)).fetchone()
            if project and (project["repositoryId"] != repo_id or project["repository"].lower() != slug.lower()):
                raise Conflict("GitHub 仓库身份与原登记不符，请核对原项目。")
            saved = db.execute("SELECT * FROM projectRouting WHERE repositoryId=?", (repo_id,)).fetchone()
            current = saved["revision"] if saved else legacy_revision(project, manifest) if project else None
            if revision != current:
                raise Conflict("项目设置已更改，请刷新项目列表后重新保存。")
            if chat_id:
                claim = db.execute("SELECT repositoryId FROM projects WHERE chatId=?", (chat_id,)).fetchone()
                if claim and claim[0] != repo_id:
                    raise Conflict("该专属群已归属另一个项目，不能重新指派历史话题。")
                if project and project["chatId"] and project["chatId"] != chat_id:
                    raise Conflict("该仓库已有历史专属群。可以停用或恢复原群；更换专属群需要迁移历史话题。")
            if not project:
                db.execute("INSERT INTO projects VALUES (?,?,?,?)", (repo_id, slug, chat_id, dedicated["chatName"] if dedicated else None))
            elif dedicated:
                db.execute("UPDATE projects SET chatId=?,chatName=? WHERE repositoryId=?", (chat_id, dedicated["chatName"], repo_id))
            original = legacy_entry(manifest, slug)
            old_shared = saved["sharedChatId"] if saved else (manifest["chatId"] if original else None)
            old_since = saved["sharedSince"] if saved else (manifest["since"] if original else None)
            user_since = json.loads(saved["userSince"]) if saved else {u: old_since for u in (original or {}).get("allowedUsers", [])}
            old_dedicated = saved["dedicatedChatId"] if saved else (project["chatId"] if project else None)
            dedicated_since = saved["dedicatedSince"] if saved else None
            if shared:
                shared_since = old_since if old_shared == shared["chatId"] else now
                user_since = {u: (user_since.get(u, now) if old_shared == shared["chatId"] else now) for u in shared["allowedUsers"]}
            else:
                shared_since, user_since = None, {}
            if chat_id != old_dedicated or (not saved and not primary):
                dedicated_since = now if chat_id else None
            db.execute("""INSERT INTO projectRouting (repositoryId,repository,sharedChatId,description,signals,allowedUsers,
                          dedicatedChatId,revision,sharedSince,userSince,dedicatedSince) VALUES (?,?,?,?,?,?,?,?,?,?,?)
                       ON CONFLICT(repositoryId) DO UPDATE SET repository=excluded.repository,
                          sharedChatId=excluded.sharedChatId,description=excluded.description,signals=excluded.signals,
                          allowedUsers=excluded.allowedUsers,dedicatedChatId=excluded.dedicatedChatId,revision=excluded.revision,
                          sharedSince=excluded.sharedSince,userSince=excluded.userSince,dedicatedSince=excluded.dedicatedSince""",
                       (repo_id, slug, shared["chatId"] if shared else None, shared["description"] if shared else "",
                        json.dumps(shared["signals"] if shared else [], ensure_ascii=False), json.dumps(shared["allowedUsers"] if shared else []),
                        chat_id, uuid.uuid4().hex, shared_since, json.dumps(user_since), dedicated_since))

    def projects(self):
        with self.db() as db:
            return [self.runtime_project(row) for row in db.execute("""SELECT p.*, r.revision FROM projects p
                LEFT JOIN projectRouting r USING(repositoryId) ORDER BY p.repository""")]

    @staticmethod
    def runtime_project(row):
        project = dict(row)
        if project.pop("revision") is not None:
            project["managedRouting"] = True
        return project

    def project_runtime_rows(self, project_id=None):
        query = "SELECT p.*, r.port, r.wanted FROM projects p LEFT JOIN projectRuntime r USING(repositoryId)"
        with self.db() as db:
            if project_id is not None:
                return [dict(row) for row in db.execute(query + " WHERE p.repositoryId=?", (project_id,))]
            return [dict(row) for row in db.execute(query + " ORDER BY p.repository")]

    def project(self, repository):
        with self.db() as db:
            row = db.execute("""SELECT p.*, r.revision FROM projects p LEFT JOIN projectRouting r USING(repositoryId)
                WHERE p.repository=?""", (repository,)).fetchone()
            if row is None:
                raise ValueError("仓库尚未登记。")
            return self.runtime_project(row)

    def runtimes(self):
        with self.db() as db:
            return {row["repositoryId"]: dict(row) for row in db.execute("SELECT * FROM projectRuntime")}

    def reserve_port(self, project_id):
        runtime.numeric_id(project_id)
        with self.db() as db:
            db.execute("BEGIN IMMEDIATE")
            found = db.execute("SELECT port FROM projectRuntime WHERE repositoryId=?", (project_id,)).fetchone()
            if found:
                return found["port"]
            used = {row["port"] for row in db.execute("SELECT port FROM projectRuntime")}
            for port in range(runtime.FIRST_PORT, runtime.LAST_PORT + 1):
                if port not in used:
                    db.execute("INSERT INTO projectRuntime(repositoryId,port) VALUES (?,?)", (project_id, port))
                    return port
        raise Conflict("当前可用实例端口已用完。")

    def want(self, project_id):
        with self.db() as db:
            db.execute("UPDATE projectRuntime SET wanted=1 WHERE repositoryId=?", (project_id,))

    def begin(self, project, previous):
        with self.db() as db:
            db.execute("BEGIN IMMEDIATE")
            current = db.execute("SELECT * FROM operation WHERE status='running'").fetchone()
            if current:
                if current["repository"] == project["repository"]:
                    return self.public(current), False
                raise Conflict("另一个项目正在切换，请等待切换完成。")
            ticket = uuid.uuid4().hex
            db.execute("INSERT OR REPLACE INTO operation VALUES (1, ?, ?, 'running', NULL, ?)",
                       (ticket, project["repository"], str(previous)))
            return {"id": ticket, "repository": project["repository"], "status": "running"}, True

    def operation(self, internal=False):
        with self.db() as db:
            row = db.execute("SELECT * FROM operation").fetchone()
            if row is None:
                return None
            return dict(row) if internal else self.public(row)

    @staticmethod
    def public(row):
        result = {key: row[key] for key in ("id", "repository", "status")}
        if row["error"]:
            result["error"] = row["error"]
        return result

    def finish(self, ticket, error=None):
        with self.db() as db:
            db.execute("UPDATE operation SET status=?,error=? WHERE id=? AND status='running'",
                       ("failed" if error else "succeeded", error, ticket))

    def remember_previous(self, ticket, state):
        with self.db() as db:
            db.execute("UPDATE operation SET previousState=? WHERE id=? AND status='running'", (str(state), ticket))


@contextmanager
def switch_lock():
    with MUTATIONS:
        yield


def ready_view(port, state, repository):
    try:
        view = switch.state_api(port, timeout=1.5)
        if switch.matches(view, (state, repository)):
            return view
    except (OSError, URLError, ValueError, KeyError, TypeError):
        pass
    return None


def safe_error(exc):
    # Only controlled value errors and switch rollback messages are user-visible.
    if isinstance(exc, (ValueError, RuntimeError)) and not isinstance(exc, (json.JSONDecodeError, UnicodeError)):
        return str(exc)[:700]
    return "项目服务无法完成操作，请检查服务、平台连接和项目状态后重试。"


class Controller:
    def __init__(self, registry, control):
        self.registry = registry
        self.control = control
        self.launch = threading.Lock()
        self.control_lock = threading.Lock()

    @staticmethod
    def describe_routing(project, state, active, saved, manifest):
        project["routingRevision"] = saved["revision"] if saved else legacy_revision(project, manifest)
        project["availableUsers"] = project_people(state)
        if project["chatId"]:
            project["reservedChat"] = {"chatId": project["chatId"], "chatName": project["chatName"]}
        if saved and saved["dedicatedChatId"] is None:
            project.update(chatId=None, chatName=None)
        initial = legacy_entry(manifest, project["repository"])
        shared = None
        if saved and saved["sharedChatId"]:
            shared = {"chatId": saved["sharedChatId"], "description": saved["description"],
                      "signals": json.loads(saved["signals"]), "allowedUsers": json.loads(saved["allowedUsers"])}
        elif not saved and initial:
            intent = initial.get("intent", {})
            shared = {"chatId": manifest["chatId"], "description": intent.get("description", ""),
                      "signals": intent.get("signals", []), "allowedUsers": initial["allowedUsers"]}
        if shared:
            users = {u["id"] for u in project["availableUsers"]}
            shared["effectiveUsers"] = [u for u in shared["allowedUsers"] if u in users]
            if not manifest or shared["chatId"] != manifest["chatId"]:
                shared.update(status="blocked", reason="该共享群与已部署入口不符，请检查共享群配置。")
            elif not shared["effectiveUsers"]:
                shared.update(status="blocked", reason="共享群与项目飞书授权没有共同派活人，请核对项目飞书授权。")
            elif not feishu_ready(active) or active.get("paused"):
                shared.update(status="pending", reason="等待项目启动、恢复处理并连接飞书。")
            else:
                shared["status"] = "active"
                if len(shared["effectiveUsers"]) != len(shared["allowedUsers"]):
                    shared["reason"] = "部分人员缺少项目飞书授权；只有实际生效名单中的人可以派活。"
        project["shared"] = shared

    def status(self, project_id=None, *, details=False):
        primary = snapshot_config(switch.PROFILE)[1]
        operation = self.registry.operation()
        current = None
        projects = []
        include_routing = not project_id or details
        manifest = routing_manifest() if include_routing else None
        routes = self.registry.routing(project_id) if include_routing else {}
        ingress_online = None
        for project in self.registry.project_runtime_rows(project_id):
            slug = project["repository"]
            state = switch.locations(slug, int(runtime.numeric_id(project["repositoryId"])))[0]
            main = state == primary
            recorded_port, wanted = project.pop("port"), project.pop("wanted")
            port = runtime.PRIMARY_PORT if main else recorded_port
            active = ready_view(port, state, slug) if port else None
            if main:
                ingress_online = feishu_ready(active)
            info = {"primary": main, "port": None, "status": "offline", "paused": None}
            if active is not None:
                info.update(status="online", port=port, paused=active["paused"])
                if main:
                    current = slug
            elif operation and operation["repository"] == slug and operation["status"] in ("running", "failed"):
                info["status"] = "starting" if operation["status"] == "running" else "failed"
                if operation.get("error"):
                    info["error"] = operation["error"]
            elif main or wanted:
                info.update(status="failed", error="项目运行实例未就绪，稍后可重试。")
            if include_routing:
                self.describe_routing(project, state, active, routes.get(project["repositoryId"]), manifest)
            projects.append({**project, "runtime": info})
        managed = [p for p in projects if p["repositoryId"] in routes and p.get("shared") and p["shared"]["status"] == "active"]
        if manifest and managed:
            if ingress_online is None:
                try:
                    ingress_online = feishu_ready(ready_view(runtime.PRIMARY_PORT, primary, repo_of(primary)))
                except (ValueError, OSError, sqlite3.Error, KeyError):
                    ingress_online = False
            acks = routing_acknowledgements(manifest["chatId"])
            for p in managed:
                key = p["repository"].lower()
                if not ingress_online or any(acks.get((key, role)) != p["routingRevision"] for role in ("ingress", "target")):
                    p["shared"].update(status="pending", reason="设置已保存，等待共享群入口和项目实例确认同一版本。")
        if project_id is not None:
            return projects[0] if projects else None
        result = {"mode": "parallel", "current": current, "projects": projects, "operation": operation}
        workers = global_workers()
        if workers is not None:
            result["globalWorkers"] = workers
        if manifest:
            repos = {p["repository"].lower(): p["repository"] for p in manifest["projects"]}
            for saved in routes.values():
                repo = saved["repository"]
                if saved["sharedChatId"] == manifest["chatId"]:
                    repos[repo.lower()] = repo
                else:
                    repos.pop(repo.lower(), None)
            result["sharedFeishu"] = {"chatId": manifest["chatId"], "chatName": manifest.get("chatName") or manifest["chatId"],
                                      "repositories": list(repos.values()), "allowedUsers": project_people(switch.ORIGINAL)}
        return result

    def register(self, repository, chat_id):
        if not switch.valid_slug(repository) or not valid_chat(chat_id):
            raise ValueError("请输入 owner/repo 格式的仓库并选择有效的飞书群。")
        shared = routing_manifest()
        if shared and shared["chatId"] == chat_id:
            raise ValueError("该群已作为多个项目的共享群，请选择项目的专属群。")
        slug, repo_id = switch.inspect_repository(repository)
        chat = inspect_chat(chat_id)
        # Serialize the final adoption check with CLI/panel switches.
        with switch_lock():
            state, clone, workspace = switch.locations(slug, repo_id)
            if state.exists():
                validate_target(state, slug, clone, workspace)
                settings = project_settings(state)
                if not never_bound(settings):
                    check_pair(settings, chat_id, switch.LARK)
                check_group_history(state, chat_id, slug)
            return self.registry.register(slug, repo_id, chat)

    def configure(self, repository, chat_id, shared, revision):
        if not isinstance(repository, str) or not switch.valid_slug(repository) or (chat_id is not None and not valid_chat(chat_id)):
            raise ValueError("请输入有效的 GitHub 仓库与飞书群。")
        if revision is not None and (not isinstance(revision, str) or not 1 <= len(revision) <= 128):
            raise ValueError("项目设置版本无效，请刷新后重试。")
        manifest = routing_manifest()
        shared = validate_shared(shared, manifest)
        if manifest and manifest["chatId"] == chat_id:
            raise ValueError("共享群不能作为任何项目的专属群。")
        slug, repo_id = switch.inspect_repository(repository)
        chats = {row["chatId"]: row for row in list_chats()} if chat_id or shared else {}
        if any(selected and selected not in chats for selected in (chat_id, shared and shared["chatId"])):
            raise ValueError("机器人未加入所选群，请检查群机器人后刷新列表。")
        state, clone, workspace = switch.locations(slug, repo_id)
        with switch_lock():
            primary = snapshot_config(switch.PROFILE)[1]
            if not chat_id and not shared:
                # The bootstrap CLI can register a GitHub-only primary before
                # the operator has created a Feishu app. It cannot use this to
                # silently unbind an existing Feishu project or provision a
                # satellite whose source setup is still missing.
                if state != primary or not state.exists():
                    raise ValueError("无飞书群时只能登记已初始化的主项目。附属项目请选择专属群或已有共享群。")
                configured = project_settings(state)
                if not never_bound(configured):
                    raise ValueError("已有飞书配置的项目不能通过无群初始化移除绑定。")
            rows = self.registry.project_runtime_rows(str(repo_id))
            historical = rows[0]["chatId"] if rows else None
            if state.exists():
                validate_target(state, slug, clone, workspace)
                settings = project_settings(state)
                if not never_bound(settings):
                    # A shared-only project can later add its first dedicated group through the registry overlay.
                    source_chats = settings["sources"]["feishu"]["config"].get("chats", [])
                    check_pair(settings, (historical or chat_id) if source_chats else None, switch.LARK)
                check_group_history(state, historical or chat_id, slug)
            available = {u["id"] for u in project_people(state)}
            if shared and not set(shared["allowedUsers"]).issubset(available):
                raise ValueError("所选人员缺少项目飞书授权。请刷新名单，或在项目的飞书派活策略中先授权。")
            self.registry.configure(slug, repo_id, chats.get(chat_id), shared, revision, manifest,
                                    primary=state == primary)
        return self.status(str(repo_id), details=True)

    def start(self, repository):
        switch.identity()  # Refuse missing identity before recording or launching any operation.
        if not switch.valid_slug(repository):
            raise ValueError("请输入 owner/repo 格式的仓库。")
        project = self.registry.project(repository)
        with self.launch:
            operation, created = self.registry.begin(project, "parallel-enable")
            if created:
                threading.Thread(target=self.work, args=(operation, project), daemon=True).start()
            return operation

    def work(self, operation, project):
        try:
            with switch_lock():
                self.ensure_runtime(project)
            self.registry.finish(operation["id"])
        except Exception as exc:
            self.registry.finish(operation["id"], safe_error(exc))

    def ensure_runtime(self, project):
        project_id = runtime.numeric_id(project["repositoryId"])
        slug = project["repository"]
        state = switch.locations(slug, int(project_id))[0]
        primary = snapshot_config(switch.PROFILE)[1]
        if state == primary:
            if ready_view(runtime.PRIMARY_PORT, state, slug) is None:
                raise ValueError("主服务未就绪，请检查其运行状态。")
            return
        port = self.registry.reserve_port(project_id)
        if ready_view(port, state, slug) is not None:
            self.registry.want(project_id)
            return
        runtime.prepare(project, port, primary)
        self.registry.want(project_id)
        with self.control_lock:
            self.control.sendall(project_id.encode("ascii") + b"\n")
            if self.control.recv(1) != b"1":
                raise ValueError("项目实例启动失败，请检查对应的 systemd 服务。")
        deadline = time.monotonic() + 140
        while time.monotonic() < deadline:
            if ready_view(port, state, slug) is not None:
                return
            time.sleep(1)
        raise ValueError("项目实例未能在指定端口确认仓库、账号和状态目录。")

    def recover(self):
        operation = self.registry.operation(internal=True)
        pending = None
        if operation and operation["status"] == "running":
            if operation["previousState"] == "parallel-enable":
                pending = self.registry.project(operation["repository"])
                self.work(operation, pending)
            else:
                self.registry.finish(operation["id"], "旧版切仓已中断，请核实主项目后启用独立实例。")
        states = self.registry.runtimes()
        for project in self.registry.projects():
            if project != pending and states.get(project["repositoryId"], {}).get("wanted"):
                try:
                    with switch_lock():
                        self.ensure_runtime(project)
                except Exception as exc:
                    print(f"Project {project['repositoryId']} recovery: {safe_error(exc)}", file=sys.stderr, flush=True)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def send_json(self, status, result):
        data = json.dumps(result, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.route(False)

    def do_POST(self):
        self.route(True)

    def route(self, mutation):
        try:
            controller = self.server.controller
            if mutation:
                size = int(self.headers.get("Content-Length", 0))
                if not 0 < size <= 65536:
                    raise ValueError("无效请求。")
                body = json.loads(self.rfile.read(size))
                if not isinstance(body, dict):
                    raise ValueError("无效请求。")
            if not mutation and self.path == "/projects":
                result, status = controller.status(), 200
            elif not mutation and (selected := re.fullmatch(r"/projects/([0-9]{1,20})", self.path)):
                result = controller.status(selected[1])
                result, status = (result, 200) if result else ({"error": "Unknown project"}, 404)
            elif not mutation and (selected := re.fullmatch(r"/projects/([0-9]{1,20})/receipts", self.path)):
                from project_receipts import recent_receipts
                rows = controller.registry.project_runtime_rows(selected[1])
                manifest = routing_manifest()
                result, status = ({"receipts": recent_receipts(rows[0], manifest["chatId"] if manifest else None)}, 200) if rows else ({"error": "Unknown project"}, 404)
            elif not mutation and self.path == "/chats":
                result, status = {"chats": list_chats()}, 200
            elif mutation and self.path == "/projects/register" and set(body) == {"repository", "chatId"}:
                result, status = {"project": controller.register(body["repository"], body["chatId"])}, 200
            elif mutation and self.path == "/projects/configure" and set(body) == {"repository", "chatId", "shared", "revision"}:
                result, status = {"project": controller.configure(body["repository"], body["chatId"], body["shared"], body["revision"])}, 200
            elif mutation and self.path == "/projects/enable" and set(body) == {"repository"}:
                result, status = {"operation": controller.start(body["repository"])}, 202
            elif mutation and self.path == "/projects/switch":
                raise Conflict("并行模式已启用。请选择查看项目或启用独立实例。")
            else:
                result, status = {"error": "未知请求。"}, 404
        except Conflict as exc:
            result, status = {"error": safe_error(exc)}, 409
        except ValueError as exc:
            result, status = {"error": safe_error(exc)}, 400
        except Exception as exc:
            result, status = {"error": safe_error(exc)}, 503
        self.send_json(status, result)


def serve(listener, control):
    from socketserver import ThreadingMixIn, UnixStreamServer

    class Server(ThreadingMixIn, UnixStreamServer):
        daemon_threads = True

        def get_request(self):
            connection, addr = super().get_request()
            connection.settimeout(15)
            return connection, addr

    controller = Controller(Registry(REGISTRY), control)
    with Server(listener.getsockname(), Handler, bind_and_activate=False) as server:
        server.socket.close()
        server.socket = listener
        server.controller = controller
        threading.Thread(target=controller.recover, daemon=True).start()
        server.serve_forever()


def main():
    import fcntl
    import pwd
    import stat
    if os.getuid() != 0 or os.getenv("LISTEN_FDS") != "1" or os.getenv("LISTEN_PID") != str(os.getpid()):
        raise SystemExit("Start superagent-projects.socket with systemd.")
    if switch.command(["/usr/bin/systemctl", "show", "--property=User", "--value", switch.UNIT],
                      "Service identity") != "superagent":
        raise SystemExit("Unexpected SuperAgent service identity.")
    account = pwd.getpwnam("superagent")
    os.umask(0o077)
    # Holding a shared lease for the manager's lifetime fences the original
    # v1 SSH helper (including already downloaded copies), which needs LOCK_EX.
    fd = os.open(LOCK, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o640)
    try:
        entry = os.fstat(fd)
        if entry.st_uid != 0 or not stat.S_ISREG(entry.st_mode) or entry.st_nlink != 1:
            raise SystemExit("Invalid repository switch lock.")
        os.fchown(fd, 0, account.pw_gid)
        os.fchmod(fd, 0o640)
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BaseException:
        os.close(fd)
        raise
    listener = socket.socket(fileno=3)
    parent, child = socket.socketpair()
    pid = os.fork()
    if pid == 0:
        os.close(fd)
        parent.close()
        os.initgroups(account.pw_name, account.pw_gid)
        os.setgid(account.pw_gid)
        os.setuid(account.pw_uid)
        os.environ.clear()
        os.environ.update(HOME=str(switch.HOME), USER="superagent", LOGNAME="superagent", LANG="C.UTF-8",
                          PATH=f"{switch.HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin",
                          GH_PROMPT_DISABLED="1", GIT_TERMINAL_PROMPT="0", LARKSUITE_CLI_NO_UPDATE_NOTIFIER="1")
        os.chdir(switch.HOME)
        serve(listener, child)
        return 0
    child.close()
    listener.close()
    # The privileged parent may only start numeric instances of a fixed
    # root-owned unit. It never accepts a service name, path, or shell command.
    with parent, parent.makefile("rb") as messages:
        while line := messages.readline(21):
            if not re.fullmatch(rb"[1-9][0-9]{0,18}\n", line):
                break
            instance = line[:-1].decode("ascii")
            result = subprocess.run(["/usr/bin/systemctl", "start", "--no-block",
                                     f"superagent-project@{instance}.service"], check=False)
            try:
                parent.sendall(b"1" if result.returncode == 0 else b"0")
            except BrokenPipeError:
                break
    os.close(fd)
    return os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])


if __name__ == "__main__":
    sys.exit(main())
