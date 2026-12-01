"""Prepare an independent DSH runtime for a registered repository as the service user."""
from contextlib import closing
import json
from pathlib import Path
import re
import shutil
import sqlite3
import tempfile

import switch_repository as switch
from repository_state import (
    adopt_unused_source, check_group_history, check_pair, never_bound, prepare_state,
    project_settings, validate_target,
)

INSTANCES = switch.HOME / ".dsh/project-manager/instances"
LEGACY_SESSIONS = switch.HOME / ".dsh/sessions"
PRIMARY_PORT = 3082
FIRST_PORT = 39100
LAST_PORT = 39999


def numeric_id(value):
    if not isinstance(value, str) or not re.fullmatch(r"[1-9][0-9]{0,18}", value):
        raise ValueError("无效的 GitHub 仓库 ID。")
    return value


def session_ids(state):
    with closing(sqlite3.connect((state / "orchestrator.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("BEGIN")
        master = db.execute("SELECT value FROM kv WHERE key='master-id'").fetchone()
        # prepare_state writes only configuration. The first runtime creates the business tables.
        if master is None and not db.execute(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name <> 'kv' AND name NOT GLOB 'sqlite_*' LIMIT 1"
        ).fetchone():
            activity = db.execute("""SELECT 1 FROM kv WHERE key <> 'schema'
                AND key NOT GLOB 'settings-*' AND key NOT GLOB 'prompt-*' LIMIT 1""").fetchone()
            if not activity:
                return set()
        sessions = {"worker-" + ticket for (ticket,) in db.execute("SELECT id FROM ticket")}
        if master:
            sessions.add(json.loads(master[0]))
        return sessions


def install_instance(instance, state, port):
    if not FIRST_PORT <= port <= LAST_PORT:
        raise ValueError("无效的项目实例端口。")
    # The original profile remains the source of model and plugin configuration.
    # Each satellite gets its own JSON storage and session file writer.
    overlay = (f"- id: webserver\n  config:\n    host: 127.0.0.1\n    port: {port}\n"
               f"- id: dsh-superagent\n  config:\n    stateDir: {state}\n"
               f"- id: storage-json\n  config:\n    root: {instance}/storages\n"
               f"- id: session-persistence-jsonl\n  config:\n    root: {instance}/sessions\n")
    if instance.exists():
        if (instance.is_symlink() or (instance / "runtime.yml").read_text() != overlay
                or not all((instance / d).is_dir() for d in ("sessions", "storages"))):
            raise ValueError("已有项目实例目录或运行配置与登记不符。")
        return
    instance.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=instance.parent) as temp:
        staged = Path(temp) / "instance"
        staged.mkdir(mode=0o700)
        (staged / "storages").mkdir(mode=0o700)
        sessions = staged / "sessions"
        sessions.mkdir(mode=0o700)
        known = session_ids(state)
        # DSH indexes sessions by workspace directory. Seed the matching
        # workspace as a whole, including its companion/subagent conversations.
        # New sessions and resumed turns then write exclusively to the satellite.
        if LEGACY_SESSIONS.is_dir() and known:
            for group in LEGACY_SESSIONS.iterdir():
                if group.is_symlink() or not group.is_dir():
                    continue
                names = {child.name for child in group.iterdir() if child.is_dir()}
                if not names.intersection(known):
                    continue
                if any(name.startswith(("worker-", "orchestrator-")) and name not in known for name in names):
                    raise ValueError("一个历史工作区包含不同项目的受管会话，请先核对原始目录。")
                shutil.copytree(group, sessions / group.name,
                                ignore=shutil.ignore_patterns("*.lock"), symlinks=True)
        (staged / "runtime.yml").write_text(overlay)
        staged.rename(instance)


def prepare(project, port, primary):
    switch.identity()
    slug = project["repository"]
    repo_id = numeric_id(project["repositoryId"])
    state, clone, workspace = switch.locations(slug, int(repo_id))
    if primary == state:
        raise ValueError("主项目已由现有运行实例管理。")
    if not state.exists():
        verified, github_id = switch.inspect_repository(slug)
        if verified != slug or str(github_id) != repo_id:
            raise ValueError("GitHub 仓库身份与登记不符。")
        template = switch.original_state()
        switch.clone_repo(clone, slug)
        pair = (project["chatId"], project["chatName"], switch.LARK)
        prepare_state(template, state, slug, clone, workspace, pair=pair)
    switch.check_clone(clone, slug)
    validate_target(state, slug, clone, workspace)
    check_group_history(state, project["chatId"], slug)
    if never_bound(project_settings(state)):
        adopt_unused_source(state, switch.original_state(), (project["chatId"], project["chatName"], switch.LARK))
    settings = project_settings(state)
    # After a shared-only project gains a dedicated group, its original settings
    # still have no group. The managed runtime obtains the active group from the registry.
    native_chats = settings["sources"]["feishu"]["config"].get("chats", [])
    check_pair(settings, None if project.get("managedRouting") and not native_chats else project["chatId"], switch.LARK)
    install_instance(INSTANCES / repo_id, state, port)
    return state
