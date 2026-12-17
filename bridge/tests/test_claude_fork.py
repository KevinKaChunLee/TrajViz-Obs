"""Exercise Claude's session file format without calling a model."""

import json
import os
from pathlib import Path
from uuid import UUID, uuid4

import pytest

from trajviz_obs.claude_fork import _fork_rows, _project_key, fork_session
from trajviz_obs.errors import BridgeError


@pytest.fixture
def fork_source(tmp_path):
    original = tmp_path / "config" / "projects" / "-source"
    original.mkdir(parents=True)
    directory = tmp_path / "work tree"
    directory.mkdir()
    sid = str(uuid4())
    source = original / f"{sid}.jsonl"
    first, progress, assistant = (str(uuid4()) for _ in range(3))
    rows = [
        {"type": "last-prompt", "sessionId": sid},
        {"type": "user", "sessionId": sid, "uuid": first, "parentUuid": None, "isMeta": True,
         "message": {"role": "user", "content": "hello\u2028world"}, "cwd": "/source"},
        {"type": "progress", "sessionId": sid, "uuid": progress, "parentUuid": first},
        {"type": "assistant", "sessionId": sid, "uuid": str(uuid4()), "isSidechain": True},
        {"type": "assistant", "sessionId": sid, "uuid": assistant, "parentUuid": progress, "slug": "old",
         "message": {"role": "assistant", "content": [{"type": "text", "text": "reply"}]}},
        {"type": "system", "sessionId": sid, "uuid": str(uuid4()), "subtype": "compact_boundary",
         "parentUuid": None, "logicalParentUuid": assistant},
        {"type": "content-replacement", "sessionId": sid, "replacements": [{"toolUseId": "a"}]},
        {"type": "content-replacement", "sessionId": "other", "replacements": [{"toolUseId": "b"}]},
    ]
    source.write_text("".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows), encoding="utf-8")
    return source, directory, rows


def test_local_fork_preserves_history_without_leaking_source_state(fork_source):
    source, directory, rows = fork_source
    original = source.read_bytes()
    session = fork_session(source, source.stem, directory, expected=source.stat())
    assert UUID(session).version == 4 and session != source.stem
    dest = source.parent.parent / _project_key(directory.resolve()) / f"{session}.jsonl"
    assert source.read_bytes() == original
    if os.name != "nt":
        assert dest.stat().st_mode & 0o077 == 0
    user, assistant, boundary, replacement = [json.loads(line) for line in dest.read_bytes().splitlines()]
    for entry, src in zip((user, assistant, boundary), (rows[1], rows[4], rows[5]), strict=True):
        assert entry["sessionId"] == session and entry["uuid"] != src["uuid"]
        assert entry["cwd"] == str(directory.resolve()) and not entry["isSidechain"]
        assert entry["forkedFrom"] == {"sessionId": source.stem, "messageUuid": src["uuid"]}
    assert user["message"] == rows[1]["message"] and user["isMeta"]
    assert assistant["parentUuid"] == user["uuid"] and "slug" not in assistant
    assert boundary["logicalParentUuid"] == assistant["uuid"] and boundary["timestamp"].endswith("Z")
    assert replacement == {"type": "content-replacement", "sessionId": session, "replacements": [{"toolUseId": "a"}]}


def test_fork_preserves_elapsed_time_before_retry(fixture_session, tmp_path):
    from agent_trajviz.insight.formats.claude_code import convert_claude_code_events

    original = [json.loads(line) for line in fixture_session.read_bytes().splitlines()]
    fork = _fork_rows(fixture_session, original[-1]["sessionId"], str(uuid4()), tmp_path, fixture_session.stat())
    source = next(row for row in original if row.get("uuid") == fork[-1]["forkedFrom"]["messageUuid"])
    assert fork[-1]["timestamp"] == source["timestamp"]
    assert convert_claude_code_events(fork, source_path=str(fixture_session))["timing"] == (
        convert_claude_code_events(original, source_path=str(fixture_session))["timing"])


@pytest.mark.parametrize("problem", ["malformed", "sidechain_only", "other_session", "duplicate", "missing_parent",
                                     "cycle", "wrong_name", "non_message", "invalid_replacement"])
def test_invalid_source_never_produces_a_fork(fork_source, problem):
    source, directory, rows = fork_source
    if problem == "other_session":
        rows[1]["sessionId"] = str(uuid4())
    elif problem == "duplicate":
        rows.append(rows[1])
    elif problem == "missing_parent":
        rows[4]["parentUuid"] = str(uuid4())
    elif problem == "cycle":
        rows[2]["parentUuid"] = rows[2]["uuid"]
    elif problem == "sidechain_only":
        rows = [rows[3]]
    elif problem == "non_message":
        rows = [False]
    elif problem == "invalid_replacement":
        rows[6]["replacements"] = "bad"
    source.write_text("".join(json.dumps(row) + "\n" for row in rows) + ("{" if problem == "malformed" else ""))
    original = source.read_bytes()
    with pytest.raises(BridgeError) as error:
        fork_session(source, str(uuid4()) if problem == "wrong_name" else source.stem, directory, expected=source.stat())
    assert error.value.code == "auto_fix"
    assert source.read_bytes() == original
    assert list(source.parent.parent.rglob("*.jsonl")) == [source]


def test_fork_rejects_new_turn_during_checkout(fork_source):
    source, directory, rows = fork_source
    reviewed = source.stat()
    with source.open("a", encoding="utf-8") as out:
        out.write(json.dumps({**rows[1], "uuid": str(uuid4())}) + "\n")
    with pytest.raises(BridgeError, match="changed during checkout"):
        fork_session(source, source.stem, directory, expected=reviewed)
    assert list(source.parent.parent.rglob("*.jsonl")) == [source]


def test_fork_rejects_symlinked_session_directory(fork_source, tmp_path):
    source, directory, _ = fork_source
    unrelated = tmp_path / "other"
    unrelated.mkdir()
    (source.parent.parent / _project_key(directory.resolve())).symlink_to(unrelated, target_is_directory=True)
    with pytest.raises(BridgeError):
        fork_session(source, source.stem, directory, expected=source.stat())
    assert not list(unrelated.iterdir())


def test_long_project_key_matches_claude_code_hash():
    path = Path("project" * 30)
    assert _project_key(path) == str(path)[:200] + "-4ezw80"
