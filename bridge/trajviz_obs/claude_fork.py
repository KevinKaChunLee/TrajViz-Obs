"""Create a resumable local Claude Code session without starting an agent or a model call."""

from __future__ import annotations

import json
import os
import unicodedata
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID, uuid4

from .errors import BridgeError
from .paths import project_slug

_MESSAGE_TYPES = {"user", "assistant", "system", "attachment", "progress"}


def _project_key(directory: Path) -> str:
    # Claude applies its path sanitizer to JavaScript (UTF-16) code units.
    name = unicodedata.normalize("NFC", str(directory))
    units = name.encode("utf-16-le")
    chars = "".join(chr(units[i] + 256 * units[i + 1]) for i in range(0, len(units), 2))
    slug = project_slug(chars)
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


def _valid_uuid(value: object) -> bool:
    return isinstance(value, str) and str(UUID(value)) == value.lower()


def _revision(stat: os.stat_result) -> tuple[int, ...]:
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns


def _fork_rows(transcript: Path, session_id: str, fork_id: str, directory: Path, expected: os.stat_result) -> list[dict]:
    """Follow Claude Agent SDK session mutation semantics and rebase the working directory."""
    parents: dict[str, str | None] = {}
    rows = []
    replacements = []
    with transcript.open(encoding="utf-8") as source:
        if _revision(os.fstat(source.fileno())) != _revision(expected):
            raise BridgeError("auto_fix", "The Claude session changed during checkout. Preview the fix again.")
        for line in source:
            if not line.strip():
                continue
            entry = json.loads(line)
            if not isinstance(entry, dict):
                raise TypeError
            kind = entry.get("type")
            if entry.get("isSidechain"):
                continue
            if kind == "content-replacement" and entry.get("sessionId") == session_id:
                if not isinstance(entry.get("replacements"), list):
                    raise ValueError
                replacements.extend(entry["replacements"])
            if kind not in _MESSAGE_TYPES:
                continue
            original = entry.get("uuid")
            if entry.get("sessionId") != session_id or not _valid_uuid(original) or original in parents:
                raise ValueError
            parent = entry.get("parentUuid")
            # Resolve links as we go. Unknown, forward or cyclic references are unsafe to resume.
            entry["parentUuid"] = parents[parent] if parent is not None else None
            if kind == "progress":
                parents[original] = entry["parentUuid"]
                continue
            if kind in ("user", "assistant") and not isinstance(entry.get("message"), dict):
                raise ValueError
            if entry.get("logicalParentUuid") is not None:
                entry["logicalParentUuid"] = parents[entry["logicalParentUuid"]]
            parents[original] = str(uuid4())
            entry.update(uuid=parents[original], sessionId=fork_id, isSidechain=False, cwd=str(directory),
                         forkedFrom={"sessionId": session_id, "messageUuid": original})
            for key in ("agentName", "teamName", "slug", "sourceToolAssistantUUID"):
                entry.pop(key, None)
            rows.append(entry)
        if _revision(os.fstat(source.fileno())) != _revision(expected) or _revision(transcript.stat()) != _revision(expected):
            raise BridgeError("auto_fix", "Claude is still writing the session. Retry when the turn has finished.")
    if not any(row["type"] == "user" for row in rows) or not any(row["type"] == "assistant" for row in rows):
        raise ValueError
    # The new file's mtime records the fork. Re-dating a historical message
    # would charge the entire gap before the fork to the original session.
    if not rows[-1].get("timestamp"):
        last_time = next((row["timestamp"] for row in reversed(rows) if row.get("timestamp")), None)
        rows[-1]["timestamp"] = last_time or datetime.now(UTC).isoformat().replace("+00:00", "Z")
    if replacements:
        rows.append({"type": "content-replacement", "sessionId": fork_id, "replacements": replacements})
    return rows


def fork_session(transcript: Path, session_id: str, directory: Path, *, expected: os.stat_result) -> str:
    """Write only a fresh, private transcript in the copied project's Claude session store."""
    try:
        projects = transcript.parent.parent
        if (projects.name != "projects" or not _valid_uuid(session_id) or transcript.name != f"{session_id}.jsonl"
                or not transcript.is_file() or transcript.is_symlink() or transcript.parent.is_symlink()
                or projects.is_symlink() or not directory.is_dir() or directory.is_symlink()):
            raise ValueError
        directory = directory.resolve(strict=True)
        folder = projects / _project_key(directory)
        if folder.is_symlink() or folder.resolve() == transcript.parent.resolve():
            raise ValueError
        fork_id = str(uuid4())
        rows = _fork_rows(transcript, session_id, fork_id, directory, expected)
        folder.mkdir(mode=0o700, exist_ok=True)
        dest = folder / f"{fork_id}.jsonl"
        fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                stream.writelines(json.dumps(row, separators=(",", ":"), allow_nan=False) + "\n" for row in rows)
        except Exception:
            dest.unlink(missing_ok=True)
            raise
        return fork_id
    except (KeyError, ValueError, TypeError, OSError, RecursionError) as exc:
        raise BridgeError("auto_fix", "Could not safely fork this Claude Code session. "
                          "Check the current transcript and its project directory.") from exc
