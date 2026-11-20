"""Offline project state operations for dsh-superagent schema 11, run as its service user."""

from contextlib import closing, contextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shlex
import sqlite3
import tempfile


DB = "orchestrator.sqlite"
ROUTING_DB = os.environ.get("DSH_SUPERAGENT_FEISHU_ROUTING_DB")
# Support the block form written by the deployment, preserving every other byte
# (including model configuration, comments, line endings and credential references).
_ENTRY = re.compile(rb"(?m)^- +id: +['\"]?dsh-superagent['\"]? *(?:#[^\r\n]*)?\r?$")
_CONFIG = re.compile(rb"(?m)^  config: *(?:#[^\r\n]*)?\r?$")
_STATE = re.compile(rb"""(?m)^    stateDir: +(?P<quote>['"]?)(?P<path>/[a-zA-Z0-9_./-]+)(?P=quote) *(?:\#[^\r\n]*)?\r?$""")


def _state_position(content: bytes) -> tuple[int, int]:
    entries = list(_ENTRY.finditer(content))
    if len(entries) != 1:
        raise ValueError("Expected one block for dsh-superagent in the profile.")
    start = entries[0].end()
    block = re.split(rb"\n(?=[^ \t\r\n#])", content[start:], maxsplit=1)[0]
    configs = list(_CONFIG.finditer(block))
    if len(configs) != 1:
        raise ValueError("Expected one config block for dsh-superagent.")
    start += configs[0].end()
    section = re.split(rb"\n(?= {0,3}[^ \t\r\n#])", block[configs[0].end():], maxsplit=1)[0]
    values = list(_STATE.finditer(section))
    if len(values) != 1 or len(re.findall(rb"(?m)^    stateDir:", section)) != 1:
        raise ValueError("Expected one literal absolute stateDir for dsh-superagent.")
    lo, hi = values[0].span("path")
    return start + lo, start + hi


def snapshot_config(profile: Path) -> tuple[bytes, Path]:
    if profile.is_symlink() or not profile.is_file():
        raise ValueError("The DSH profile must be a regular file.")
    data = profile.read_bytes()
    lo, hi = _state_position(data)
    return data, Path(data[lo:hi].decode("ascii"))


def _write_config(profile: Path, expected: bytes, data: bytes) -> None:
    if snapshot_config(profile)[0] != expected:
        raise ValueError("DSH profile changed since the switch began.")
    with tempfile.NamedTemporaryFile(dir=profile.parent, delete=False) as staged:
        name = Path(staged.name)
        try:
            staged.write(data)
            staged.flush()
            os.fsync(staged.fileno())
        except BaseException:
            staged.close()
            name.unlink(missing_ok=True)
            raise
    try:
        if snapshot_config(profile)[0] != expected:
            raise ValueError("DSH profile changed during the switch.")
        os.replace(name, profile)
    finally:
        name.unlink(missing_ok=True)


def replace_state(profile: Path, expected: bytes, target: Path) -> bytes:
    path = target.as_posix()
    if not re.fullmatch(r"/[a-zA-Z0-9_./-]+", path) or ".." in target.parts:
        raise ValueError("Unsupported state directory path.")
    lo, hi = _state_position(expected)
    updated = expected[:lo] + path.encode("ascii") + expected[hi:]
    _write_config(profile, expected, updated)
    return updated


def restore_config(profile: Path, expected: bytes, original: bytes) -> None:
    _state_position(original)
    _write_config(profile, expected, original)


@contextmanager
def _read_db(state: Path):
    path = state / DB
    if state.is_symlink() or path.is_symlink() or not path.is_file():
        raise ValueError("Expected a project state directory containing a regular SQLite database.")
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("BEGIN")
        if _read(db, "schema") != 11:
            raise ValueError("Unsupported SuperAgent database schema (expected 11).")
        yield db


def _read(db, key):
    row = db.execute("SELECT value FROM kv WHERE key=?", (key,)).fetchone()
    return None if row is None else json.loads(row[0])


def _settings(db):
    rev = _read(db, "settings-revision")
    record = _read(db, f"settings-version:{rev}")
    if not isinstance(record, dict) or record.get("revision") != rev or not isinstance(record.get("settings"), dict):
        raise ValueError("Project has no valid current settings snapshot.")
    return record["settings"]


def repo_of(state: Path) -> str:
    with _read_db(state) as db:
        return _settings(db)["sources"]["github"]["config"]["repository"]


def assert_idle(state: Path) -> None:
    # Inspect one consistent snapshot after stopping the service, including
    # requests that have yet to become visible tickets in the panel.
    checks = {
        "open tickets": "SELECT 1 FROM ticket WHERE json_extract(value,'$.ended') IS NULL LIMIT 1",
        "pending evaluations": """SELECT 1 FROM thread WHERE json_array_length(value,'$.pending')>0
            OR json_extract(value,'$.evaluating') IS NOT NULL LIMIT 1""",
        "pending replies": "SELECT 1 FROM outbox WHERE json_extract(value,'$.status')='pending' LIMIT 1",
        "queued effects": "SELECT 1 FROM effect LIMIT 1",
    }
    with _read_db(state) as db:
        for reason, sql in checks.items():
            if db.execute(sql).fetchone():
                raise ValueError(f"Cannot switch while the current project has {reason}.")


def _prepare_command(clone: Path) -> str:
    return "\n".join([
        "repo=" + shlex.quote(clone.as_posix()),
        'git -C "$repo" fetch --no-tags "https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git" '
        '"${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&',
        'git -C "$repo" worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" '
        '"refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"',
    ])


def validate_target(state: Path, repository: str, clone: Path, workspace: Path) -> None:
    with _read_db(state) as db:
        settings = _settings(db)
        source = settings["sources"]["github"]
        if not source["enabled"] or source["config"]["repository"].lower() != repository.lower():
            raise ValueError("The stored GitHub source does not match the requested repository.")
        executor = settings["executor"]
        if executor["directory"] != workspace.as_posix() or executor["prepare"].strip() != _prepare_command(clone):
            raise ValueError("Unexpected workspace or preparation command in the target project.")


def project_settings(state: Path):
    with _read_db(state) as db:
        return _settings(db)


def never_bound(settings):
    source = settings["sources"].get("feishu", {})
    return not source.get("enabled") and not source.get("config", {}).get("chats") and not settings["policy"]["sources"].get("feishu")


def check_pair(settings, chat_id, cli):
    source = settings["sources"].get("feishu", {})
    config = source.get("config", {})
    chats = config.get("chats", [])
    if (not source.get("enabled") or config.get("cli") != cli or config.get("otherChats") != "none"
            or config.get("directMessages") is not False or len(chats) != (1 if chat_id else 0)
            or (chat_id and (chats[0].get("chatId") != chat_id or chats[0].get("listen") != "mentions"))):
        raise ValueError("已保存的飞书来源与登记不符。请核对仓库原先绑定的专属群。")


def check_group_history(state, chat_id, repository=None):
    with _read_db(state) as db:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trigger'").fetchone():
            return
        others = """SELECT 1 FROM trigger AS e WHERE json_extract(e.value,'$.source')='feishu'
                    AND (? IS NULL OR json_extract(e.value,'$.meta.chatId') IS NOT ?)"""
        if not db.execute(others + " LIMIT 1", (chat_id, chat_id)).fetchone():
            return
        # Preserve historical topics across restarts. Only a matching durable
        # routing receipt authorizes shared-group history in a project database.
        if repository and ROUTING_DB and Path(ROUTING_DB).is_absolute():
            db.execute("ATTACH DATABASE ? AS routing", (Path(ROUTING_DB).as_uri() + "?mode=ro",))
            unknown = db.execute(others + """ AND NOT EXISTS (
                SELECT 1 FROM routing.feishu_message m JOIN routing.feishu_topic t USING(chatId,rootId)
                WHERE m.chatId=json_extract(e.value,'$.meta.chatId')
                  AND m.messageId=json_extract(e.value,'$.meta.messageId')
                  AND m.rootId=json_extract(e.value,'$.meta.sharedFeishuRoot')
                  AND m.triggerId=e.id AND t.repository=? COLLATE NOCASE
            ) LIMIT 1""", (chat_id, chat_id, repository)).fetchone()
            if not unknown:
                return
        raise ValueError("已有历史包含其他飞书群的消息，需要先核对历史归属。原有记录已保留。")


def _set_group(settings, allowed, pair):
    chat_id, chat_name, cli = pair
    if not allowed:
        raise ValueError("模板仓库缺少飞书派活名单，请先配置派活人。")
    source = settings["sources"].setdefault("feishu", {"config": {}})
    source["enabled"] = True
    chats = [{"chatId": chat_id, "name": chat_name[:60], "listen": "mentions"}] if chat_id else []
    source["config"].update(cli=cli, chats=chats,
                            directMessages=False, otherChats="none")
    settings["policy"]["sources"]["feishu"] = {
        "allowed": allowed, "bots": [], "syncChat": "",
        "admission": {chat_id: {"listedUnaddressed": "ignore", "unlistedAddressed": "ignore",
                                "unlistedUnaddressed": "ignore"}} if chat_id else {},
    }


def adopt_unused_source(state, template, pair):
    # A legacy CLI-created project has no Feishu configuration. Its SQLite
    # history is preserved: append a settings version, never rewrite one.
    check_group_history(state, pair[0])
    allowed = project_settings(template)["policy"]["sources"].get("feishu", {}).get("allowed")
    with closing(sqlite3.connect((state / DB).resolve().as_uri() + "?mode=rw", uri=True)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        if _read(db, "schema") != 11:
            raise ValueError("Unsupported SuperAgent database schema.")
        settings = _settings(db)
        if not never_bound(settings):
            check_pair(settings, pair[0], pair[2])
            return
        previous = _read(db, "settings-revision")
        _set_group(settings, allowed, pair)
        _save_pair_revision(db, settings)
        return previous


def undo_adoption(state, previous):
    with closing(sqlite3.connect((state / DB).resolve().as_uri() + "?mode=rw", uri=True)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        if _read(db, "settings-revision") != previous + 1:
            raise ValueError("飞书来源已被再次修改，无法自动撤回本次绑定。")
        _save_pair_revision(db, _read(db, f"settings-version:{previous}")["settings"])


def _save_pair_revision(db, settings):
    rev = _read(db, "settings-revision") + 1
    record = {"settings": settings, "revision": rev, "savedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
              "source": "internal", "policyVersion": "", "policyChanged": True, "notified": []}
    db.execute("INSERT INTO kv(key,value) VALUES (?,?)", (f"settings-version:{rev}", json.dumps(record)))
    for key in ("settings-revision", "settings-block-revision:source:feishu", "settings-block-revision:policy"):
        value = rev if key == "settings-revision" else (_read(db, key) or 0) + 1
        db.execute("INSERT INTO kv(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                   (key, json.dumps(value)))


def _configuration(source_db, repository, clone, workspace, pair=None):
    settings = _settings(source_db)
    feishu_allowed = settings["policy"]["sources"].get("feishu", {}).get("allowed", [])
    github = settings["sources"]["github"]["config"]
    if not github.get("cli"):
        raise ValueError("Template has no GitHub CLI configured.")
    github.update(repository=repository, observeIssues=False, observePulls=False, observeComments=False, observeCi=False)
    settings["sources"] = {
        "github": {"enabled": True, "config": github},
        "feishu": {"enabled": False, "config": {"cli": "", "chats": [], "directMessages": False, "otherChats": "none"}},
    }
    allowed = settings["policy"]["sources"]["github"]["allowed"]
    settings["policy"]["sources"] = {"github": {"allowed": allowed, "admission": {}}}
    settings["eval"]["mode"] = "observe"
    settings["paused"] = True
    if pair:
        _set_group(settings, feishu_allowed, pair)
        settings["paused"] = False
    settings["executor"].update(directory=workspace.as_posix(), prepare=_prepare_command(clone))
    now = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    records = {"schema": 11, "settings-revision": 1, "settings-version:1": {
        "settings": settings, "revision": 1, "savedAt": now, "source": "internal",
        "policyVersion": "", "policyChanged": False, "notified": [],
    }}
    # The panel walks the prompt revisions back to 0. Copy the built-in baseline
    # and latest config, omitting the template's intermediate edits/legacy data.
    rev = _read(source_db, "prompt-revision")
    if rev:
        prompt = _read(source_db, f"prompt-version:{rev}")
        baseline = _read(source_db, "prompt-version:0")
        if not baseline or not prompt or prompt.get("revision") != rev:
            raise ValueError("Template prompt history is incomplete.")
        records["prompt-revision"] = 1
        records["prompt-version:0"] = {"revision": 0, "previousRevision": None, "savedAt": "",
                                      "source": "defaults", "config": baseline["config"]}
        records["prompt-version:1"] = {"revision": 1, "previousRevision": 0, "savedAt": now,
                                      "source": "internal", "config": prompt["config"]}
        for override in prompt["config"].get("overrides", {}).values():
            if override.get("base"):
                key = "prompt-built-in:" + override["base"]
                text = _read(source_db, key)
                if text is not None:
                    records[key] = text
    return records


def prepare_state(source: Path, dest: Path, repository: str, clone: Path, workspace: Path, *, pair=None) -> None:
    if dest.exists() or dest.is_symlink():
        raise ValueError("Target state directory already exists.")
    with _read_db(source) as db:
        records = _configuration(db, repository, clone, workspace, pair)
    dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent, prefix=".init-project-") as temporary:
        stage = Path(temporary) / "state"
        stage.mkdir(mode=0o700)
        with closing(sqlite3.connect(stage / DB)) as db:
            db.execute("CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            db.executemany("INSERT INTO kv VALUES (?,?)", ((k, json.dumps(v, ensure_ascii=False)) for k, v in records.items()))
            db.commit()
        (stage / DB).chmod(0o600)
        validate_target(stage, repository, clone, workspace)
        if dest.exists() or dest.is_symlink():
            raise ValueError("Target state directory was created during setup.")
        stage.rename(dest)
