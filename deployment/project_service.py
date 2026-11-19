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
import uuid
from urllib.error import URLError

import switch_repository as switch
from repository_state import (
    assert_idle, check_group_history, check_pair, never_bound, project_settings,
    replace_state, repo_of, snapshot_config, validate_target,
)

REGISTRY = switch.HOME / ".dsh/project-manager/registry.sqlite"
LOCK = Path("/run/superagent-repository-switch.lock")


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

    def project(self, repository):
        with self.db() as db:
            row = db.execute("SELECT * FROM projects WHERE repository=?", (repository,)).fetchone()
            if row is None:
                raise ValueError("仓库尚未登记。")
            return dict(row)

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
    import fcntl
    with LOCK.open("rb") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Conflict("另一项切换正在进行。") from None
        yield


def active_project(projects):
    _, state = snapshot_config(switch.PROFILE)
    repository = repo_of(state)
    registered = next((p for p in projects if p["repository"].lower() == repository.lower()), None)
    if registered:
        target, clone, workspace = switch.locations(registered["repository"], int(registered["repositoryId"]))
        if target != state:
            return None
        validate_target(state, repository, clone, workspace)
        check_pair(project_settings(state), registered["chatId"], switch.LARK)
    return repository if switch.matches(switch.state_api(), (state, repository)) else None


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

    def status(self):
        projects = self.registry.projects()
        try:
            current = active_project(projects)
        except (OSError, URLError, ValueError, KeyError, sqlite3.Error):
            current = None
        return {"current": current, "projects": projects, "operation": self.registry.operation()}

    def register(self, repository, chat_id):
        if not switch.valid_slug(repository) or not valid_chat(chat_id):
            raise ValueError("请输入 owner/repo 格式的仓库并选择有效的飞书群。")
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
                check_group_history(state, chat_id)
            return self.registry.register(slug, repo_id, chat)

    def start(self, repository):
        if not switch.valid_slug(repository):
            raise ValueError("请输入 owner/repo 格式的仓库。")
        project = self.registry.project(repository)
        with self.launch:
            operation, created = self.registry.begin(project, "")
            if created:
                threading.Thread(target=self.work, args=(operation, project), daemon=True).start()
            return operation

    def work(self, operation, project):
        try:
            with switch_lock():
                self.registry.remember_previous(operation["id"], snapshot_config(switch.PROFILE)[1])
                inspect_chat(project["chatId"])
                switch.run(project["repository"], False, self.control, binding=project)
            self.registry.finish(operation["id"])
        except Exception as exc:
            self.registry.finish(operation["id"], safe_error(exc))

    def recover(self):
        operation = self.registry.operation(internal=True)
        if not operation or operation["status"] != "running":
            return
        if not operation["previousState"]:
            self.registry.finish(operation["id"], "服务在切换开始前中断，可以重新点击切换。")
            return
        try:
            with switch_lock():
                project = self.registry.project(operation["repository"])
                previous = Path(operation["previousState"])
                candidate, _, _ = switch.locations(project["repository"], int(project["repositoryId"]))
                contents, current = snapshot_config(switch.PROFILE)
                if current not in (previous, candidate):
                    raise ValueError("切换中断后，运行配置已改为第三个项目，请核对面板。")
                service = switch.Service(self.control, contents, project)
                service.require_group = current == candidate
                service.start()
                if current != candidate:
                    service.ready((current, repo_of(current)))
                    raise ValueError("切换曾中断，原项目已恢复运行。")
                try:
                    service.ready((current, repo_of(current)))
                except Exception:
                    if current == previous:
                        raise
                    # Never abandon a ticket that arrived just as the manager
                    # was interrupted. Recheck under a stopped runtime.
                    assert_idle(current)
                    service.stop()
                    try:
                        assert_idle(current)
                        replace_state(switch.PROFILE, contents, previous)
                    finally:
                        service.start()
                    service.require_group = False
                    service.ready((previous, repo_of(previous)))
                    raise ValueError("切换曾中断，目标项目未就绪，原项目已恢复运行。")
            self.registry.finish(operation["id"])
        except Exception as exc:
            self.registry.finish(operation["id"], safe_error(exc))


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
            elif not mutation and self.path == "/chats":
                result, status = {"chats": list_chats()}, 200
            elif mutation and self.path == "/projects/register" and set(body) == {"repository", "chatId"}:
                result, status = {"project": controller.register(body["repository"], body["chatId"])}, 200
            elif mutation and self.path == "/projects/switch" and set(body) == {"repository"}:
                result, status = {"operation": controller.start(body["repository"])}, 202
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
        controller.recover()
        server.serve_forever()


def main():
    import pwd
    import stat
    if os.getuid() != 0 or os.getenv("LISTEN_FDS") != "1" or os.getenv("LISTEN_PID") != str(os.getpid()):
        raise SystemExit("Start superagent-projects.socket with systemd.")
    if switch.command(["/usr/bin/systemctl", "show", "--property=User", "--value", switch.UNIT],
                      "Service identity") != "superagent":
        raise SystemExit("Unexpected SuperAgent service identity.")
    account = pwd.getpwnam("superagent")
    os.umask(0o077)
    # The parent opens a fixed root-owned lock in /run. Group read permits the
    # unprivileged worker to take the same Linux flock as the existing SSH CLI.
    fd = os.open(LOCK, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o640)
    try:
        entry = os.fstat(fd)
        if entry.st_uid != 0 or not stat.S_ISREG(entry.st_mode) or entry.st_nlink != 1:
            raise SystemExit("Invalid repository switch lock.")
        os.fchown(fd, 0, account.pw_gid)
        os.fchmod(fd, 0o640)
    finally:
        os.close(fd)
    listener = socket.socket(fileno=3)
    parent, child = socket.socketpair()
    pid = os.fork()
    if pid == 0:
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
    # No HTTP, registry paths, subprocess arguments or platform data reach
    # the privileged process. It accepts only these two single-byte operations.
    with parent:
        while verb := parent.recv(1):
            if verb not in (b"S", b"T"):
                break
            action = "start" if verb == b"S" else "stop"
            result = subprocess.run(["/usr/bin/systemctl", action, switch.UNIT], check=False)
            try:
                parent.sendall(b"1" if result.returncode == 0 else b"0")
            except BrokenPipeError:
                break
    return os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])


if __name__ == "__main__":
    sys.exit(main())
