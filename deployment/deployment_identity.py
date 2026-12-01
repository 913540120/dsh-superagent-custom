"""Administrator-selected identities for the single-team Linux deployment.

This is a non-secret, root-managed allowlist, not a record of whichever account
happens to be logged into a CLI. Identity changes require a controller restart.
"""
from dataclasses import dataclass
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
from typing import Optional


CONFIG_PATH = Path(os.environ.get("DSH_SUPERAGENT_IDENTITY_CONFIG", "/etc/superagent/deployment-identity.json"))


def valid_repository(value):
    return (isinstance(value, str) and len(value) <= 140
            and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9-]{0,38}/[a-zA-Z0-9_.-]{1,100}", value)
            and value.split("/")[1] not in (".", ".."))


@dataclass(frozen=True)
class OriginalProject:
    repository: str
    clone_directory: Path


@dataclass(frozen=True)
class DeploymentIdentity:
    github_agent: str
    feishu_bot_id: Optional[str] = None
    original_project: Optional[OriginalProject] = None

    def require_feishu(self):
        if self.feishu_bot_id is None:
            raise ValueError("Configure feishuBotId in the administrator deployment identity file before using Feishu.")
        return self.feishu_bot_id


def parse_identity(value):
    if (not isinstance(value, dict) or set(value) - {"version", "githubAgent", "feishuBotId", "originalProject"}
            or type(value.get("version")) is not int or value["version"] != 1):
        raise ValueError("Deployment identity must use version 1 and only supported fields.")
    github = value.get("githubAgent")
    if (not isinstance(github, str) or len(github) > 39
            or not re.fullmatch(r"[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*", github)):
        raise ValueError("Configure githubAgent as the expected dedicated GitHub account login.")
    feishu = value.get("feishuBotId")
    if "feishuBotId" in value and (not isinstance(feishu, str) or not re.fullmatch(r"ou_[a-zA-Z0-9]{1,100}", feishu)):
        raise ValueError("feishuBotId must be the expected bot open_id, or omit it when Feishu is not configured.")
    original = None
    if "originalProject" in value:
        row = value["originalProject"]
        if (not isinstance(row, dict) or set(row) != {"repository", "cloneDirectory"}
                or not valid_repository(row["repository"])):
            raise ValueError("originalProject requires repository and cloneDirectory for the explicitly adopted legacy project.")
        directory = row["cloneDirectory"]
        if (not isinstance(directory, str) or not directory.startswith("/home/superagent/src/")
                or not re.fullmatch(r"/home/superagent/src/[a-zA-Z0-9_./-]+", directory)
                or ".." in directory.split("/") or str(PurePosixPath(directory)) != directory):
            raise ValueError("originalProject.cloneDirectory must be a normalized directory below /home/superagent/src/.")
        original = OriginalProject(row["repository"], Path(directory))
    return DeploymentIdentity(github, feishu, original)


def load_identity(path=None):
    path = Path(path) if path is not None else CONFIG_PATH
    if not path.is_absolute():
        raise ValueError("DSH_SUPERAGENT_IDENTITY_CONFIG must be an absolute administrator-managed file path.")
    try:
        # Read and validate the same file descriptor; never follow a replacement
        # symlink or infer trust from the path's name or the CLI's current login.
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        with os.fdopen(descriptor, "r", encoding="utf-8") as stream:
            info = os.fstat(stream.fileno())
            if (not stat.S_ISREG(info.st_mode) or (os.name == "posix"
                    and (info.st_uid != 0 or info.st_mode & 0o022))):
                raise ValueError("Deployment identity must be a regular root-owned file, not writable by group or others.")
            body = stream.read(16385)
            if len(body) > 16384:
                raise ValueError("Deployment identity file is too large.")
            return parse_identity(json.loads(body))
    except (OSError, UnicodeError, json.JSONDecodeError):
        raise ValueError(f"Cannot read deployment identity at {path}. Install a valid administrator-managed JSON file before managing projects.") from None
