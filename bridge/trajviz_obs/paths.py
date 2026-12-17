"""Where things live: the cache and artifact folders, and Claude Code's session store."""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Mapping
from pathlib import Path


def _home(env: Mapping[str, str]) -> Path:
    return Path(env["HOME"]) if env.get("HOME") else Path.home()


def cache_root(env: Mapping[str, str]) -> Path:
    """``$XDG_CACHE_HOME``, else ``$HOME/.cache``, else ``%LOCALAPPDATA%`` on Windows (the mod's order)."""
    if env.get("XDG_CACHE_HOME"):
        return Path(env["XDG_CACHE_HOME"])
    if env.get("HOME"):
        return Path(env["HOME"]) / ".cache"
    if env.get("OS") == "Windows_NT" and env.get("LOCALAPPDATA"):
        return Path(env["LOCALAPPDATA"])
    return Path.home() / ".cache"


def artifacts_dir(cache_root: Path, session_id: str) -> Path:
    """``<cache>/trajviz-obs/sessions/<session-id>/``; *session_id* must be one plain path component."""
    if session_id in ("", ".", "..") or "/" in session_id or "\\" in session_id:
        raise ValueError(f"Not a session id: {session_id!r}")
    return cache_root / "trajviz-obs" / "sessions" / session_id


def config_dir(env: Mapping[str, str]) -> Path:
    """Claude Code's configuration folder: ``$CLAUDE_CONFIG_DIR``, else ``~/.claude``."""
    if env.get("CLAUDE_CONFIG_DIR"):
        return Path(env["CLAUDE_CONFIG_DIR"]).expanduser()
    return _home(env) / ".claude"


def projects_dir(config_dir: Path) -> Path:
    """The folder holding one sub-folder of session transcripts per project."""
    return config_dir / "projects"


def project_slug(cwd: str) -> str:
    """Match Claude Code’s project key, measured and hashed in JavaScript UTF-16 code units."""
    name = unicodedata.normalize("NFC", cwd)
    units = name.encode("utf-16-le", errors="surrogatepass")
    chars = "".join(chr(units[i] + 256 * units[i + 1]) for i in range(0, len(units), 2))
    slug = re.sub(r"[^A-Za-z0-9]", "-", chars)
    if len(slug) <= 200:
        return slug
    # Long project keys include the absolute signed 32-bit string hash in base 36.
    value = 0
    for char in chars:
        value = (31 * value + ord(char)) & 0xFFFFFFFF
    value = min(value, 2**32 - value)
    suffix = ""
    while value:
        value, digit = divmod(value, 36)
        suffix = "0123456789abcdefghijklmnopqrstuvwxyz"[digit] + suffix
    return f"{slug[:200]}-{suffix or '0'}"
