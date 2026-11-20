"""Local project registry and switch jobs for the SuperAgent panel."""
from contextlib import closing, contextmanager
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
from repository_state import check_group_history, check_pair, never_bound, project_settings, snapshot_config, validate_target

REGISTRY = switch.HOME / ".dsh/project-manager/registry.sqlite"
LOCK = Path("/run/superagent-repository-switch.lock")
MUTATIONS = threading.Lock()
# Read the installed unit's path before the unprivileged controller clears its environment.
WORKER_POOL = os.environ.get("DSH_SUPERAGENT_WORKER_POOL")
ROUTING_CONFIG = os.environ.get("DSH_SUPERAGENT_FEISHU_ROUTING_CONFIG")


def shared_feishu():
    if not ROUTING_CONFIG:
        return None
    config = json.loads(Path(ROUTING_CONFIG).read_text(encoding="utf-8"))
    return {"chatId": config["chatId"], "chatName": config.get("chatName") or config["chatId"],
            "repositories": [p["repository"] for p in config["projects"]]}


def global_workers():
    if not WORKER_POOL:
        return None
    path = Path(WORKER_POOL)
    if not path.is_absolute():
        return None
    try:
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0.5)) as db:
            # An abandoned waiter's eligibility expires after 45s; an occupied seat has no time-based expiry.
            running, queued = db.execute("""SELECT count(slot),
                count(CASE WHEN slot IS NULL AND seen >= ? THEN 1 END)
                FROM worker_slot""", (int(time.time() * 1000) - 45_000,)).fetchone()
        return {"limit": 2, "running": running, "queued": queued}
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
    identity = switch.command([switch.LARK, "api", "GET", "/open-apis/bot/v3/info",
                               "--as", "bot", "--format", "ndjson"], "Feishu bot identity")
    if not any(value.get("bot", {}).get("open_id") == switch.FEISHU_BOT for value in json_values(identity)):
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
                    chatId TEXT NOT NULL UNIQUE, chatName TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS operation (
                    singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL, repository TEXT NOT NULL,
                    status TEXT NOT NULL, error TEXT, previousState TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS projectRuntime (
                    repositoryId TEXT PRIMARY KEY REFERENCES projects(repositoryId),
                    port INTEGER NOT NULL UNIQUE CHECK(port BETWEEN 39100 AND 39999),
                    wanted INTEGER NOT NULL DEFAULT 0 CHECK(wanted IN (0,1)));
            """)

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

    def projects(self):
        with self.db() as db:
            return [dict(row) for row in db.execute("SELECT * FROM projects ORDER BY repository")]

    def project_runtime_rows(self, project_id=None):
        query = "SELECT p.*, r.port, r.wanted FROM projects p LEFT JOIN projectRuntime r USING(repositoryId)"
        with self.db() as db:
            if project_id is not None:
                return [dict(row) for row in db.execute(query + " WHERE p.repositoryId=?", (project_id,))]
            return [dict(row) for row in db.execute(query + " ORDER BY p.repository")]

    def project(self, repository):
        with self.db() as db:
            row = db.execute("SELECT * FROM projects WHERE repository=?", (repository,)).fetchone()
            if row is None:
                raise ValueError("仓库尚未登记。")
            return dict(row)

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

    def status(self, project_id=None):
        primary = snapshot_config(switch.PROFILE)[1]
        operation = self.registry.operation()
        current = None
        projects = []
        for project in self.registry.project_runtime_rows(project_id):
            slug = project["repository"]
            state = switch.locations(slug, int(runtime.numeric_id(project["repositoryId"])))[0]
            main = state == primary
            recorded_port, wanted = project.pop("port"), project.pop("wanted")
            port = runtime.PRIMARY_PORT if main else recorded_port
            active = ready_view(port, state, slug) if port else None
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
            projects.append({**project, "runtime": info})
        if project_id is not None:
            return projects[0] if projects else None
        result = {"mode": "parallel", "current": current, "projects": projects, "operation": operation}
        workers = global_workers()
        if workers is not None:
            result["globalWorkers"] = workers
        shared = shared_feishu()
        if shared:
            result["sharedFeishu"] = shared
        return result

    def register(self, repository, chat_id):
        if not switch.valid_slug(repository) or not valid_chat(chat_id):
            raise ValueError("请输入 owner/repo 格式的仓库并选择有效的飞书群。")
        shared = shared_feishu()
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

    def start(self, repository):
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
                if not 0 < size <= 4096:
                    raise ValueError("无效请求。")
                body = json.loads(self.rfile.read(size))
                if not isinstance(body, dict):
                    raise ValueError("无效请求。")
            if not mutation and self.path == "/projects":
                result, status = controller.status(), 200
            elif not mutation and (selected := re.fullmatch(r"/projects/([0-9]{1,20})", self.path)):
                result = controller.status(selected[1])
                result, status = (result, 200) if result else ({"error": "Unknown project"}, 404)
            elif not mutation and self.path == "/chats":
                result, status = {"chats": list_chats()}, 200
            elif mutation and self.path == "/projects/register" and set(body) == {"repository", "chatId"}:
                result, status = {"project": controller.register(body["repository"], body["chatId"])}, 200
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
