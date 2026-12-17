"""Exercise the command boundary against a real local Git repository."""

import json
import os
import subprocess
from pathlib import Path

import pytest

from trajviz_obs.issue_guidance import issue_export


def git(cwd, *args):
    return subprocess.check_output(["git", "-C", str(cwd), *args], text=True).strip()


@pytest.fixture
def checkout(tmp_path, monkeypatch):
    for key in list(os.environ):
        if key.startswith("GIT_"):
            monkeypatch.delenv(key)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    root = tmp_path / "test project"
    root.mkdir()
    git(root, "init", "-q")
    (root / "AGENTS.md").write_bytes(b"Existing instructions\n")
    git(root, "add", "AGENTS.md")
    git(root, "-c", "user.email=qa@example.invalid", "-c", "user.name=Test", "commit", "-qm", "base")
    hook = root / ".git" / "hooks" / "post-checkout"
    hook.write_text("#!/bin/sh\ntouch HOOK_RAN\n")
    hook.chmod(0o700)
    monkeypatch.chdir(root)
    return root


@pytest.fixture
def command(tmp_session):
    path = Path(tmp_session.transcript)
    text = path.read_text().replace("1 failed", "private trace output. " * 5000)
    path.write_text(text)
    return ["auto_fix", "--transcript", str(path), "--host", "pi", "--current-id", tmp_session.id, "--kind", "current"]


def test_issue_export_matches_live_projection_and_protects_sources(run_cli, fixture_run, fixture_session, tmp_path):
    source = tmp_path / "session.jsonl"
    source.write_bytes(fixture_session.read_bytes())
    argv = ["issue_export", "--transcript", str(source), "--artifacts", str(tmp_path)]
    code, result = run_cli(argv)
    path = tmp_path / "issues.json"
    assert code == 0 and path == Path(result["path"]) and result["bytes"] == path.stat().st_size
    assert json.loads(path.read_text()) == issue_export(fixture_run)
    assert "#1 System tool error · step 4" in result["text"] and "[auto-fix]" not in result["text"]
    assert result["index"] == [{"id": 1, "category": "system_error", "step": 4, "auto_fix": False}]
    if os.name != "nt":
        assert path.stat().st_mode & 0o077 == 0
    out = tmp_path / "subdir" / "my issues.json"
    assert run_cli([*argv, "--out", str(out)])[0] == 0
    assert out.read_bytes() == path.read_bytes()
    alias = tmp_path / "alias.json"
    os.link(source, alias)
    for dest in (source, alias, tmp_path / "bad.txt"):
        assert run_cli([*argv, "--out", str(dest)])[0] == 1


def test_export_shows_approval_ids_without_source_text(run_cli, checkout, command, tmp_path):
    code, result = run_cli(["issue_export", *command[1:3], "--artifacts", str(tmp_path)])
    assert code == 0
    report = json.loads(Path(result["path"]).read_text())
    assert report["issue_count"] > 0 and "private trace" not in result["text"]
    assert "fix the tests" not in result["text"]
    for row, item, line in zip(report["issues"], result["index"], result["text"].splitlines()[1:], strict=True):
        assert item == {"id": row["id"], "category": row["category"], "auto_fix": row["has_predefined_instruction"],
                        "step": next(iter(row["related_steps"]), None)}
        assert line.startswith(f"#{row['id']} {row['title']}")
        assert ("[auto-fix]" in line) is row["has_predefined_instruction"]
    _, plan = run_cli(command)
    assert f"#{plan['issue']} Oversized tool output" in result["text"] and "[auto-fix]" in result["text"]


def approval(run_cli, command):
    code, preview = run_cli(command)
    assert code == 0 and "token" in preview, preview
    assert preview["text"].startswith(preview["preview"] + "\n")
    assert preview["token"] not in preview["preview"] and "--apply" not in preview["preview"]
    assert f"--issue {preview['issue']} --apply {preview['token']}" in preview["text"]
    assert "private trace" not in preview["text"]
    return [*command, "--issue", str(preview["issue"]), "--apply", preview["token"]]


def test_preview_and_single_instruction_only_after_fork(run_cli, checkout, command):
    original = Path(command[2]).read_bytes()
    tree_root = checkout.parent / ".trajviz-obs"
    argv = approval(run_cli, command)
    assert not tree_root.exists()
    code, plan = run_cli(argv)
    assert code == 0 and plan["needs_fork"], plan
    tree = Path(plan["directory"])
    assert tree == tree_root / "worktrees" / f"obs-{argv[-1]}" / checkout.name
    assert not (checkout.parent / ".codex").exists()
    marker = tree.parent / "auto-fix.json"
    assert not marker.exists()
    assert tree.is_relative_to(tree_root) and git(tree, "rev-parse", "--abbrev-ref", "HEAD") == "HEAD"
    assert git(tree, "status", "--porcelain") == ""
    pending = [*argv, "--fork-token", plan["fork_token"]]
    assert run_cli([*pending, "--fork-id", command[6]])[0] == 1
    assert git(tree, "status", "--porcelain") == ""
    code, result = run_cli([*pending, "--fork-id", "new-child"])
    assert code == 0 and result["fork_id"] == "new-child", result
    assert "Turn 1 excerpt · fix the tests" in result["text"]
    assert "fix the tests" not in marker.read_text()
    assert json.loads(marker.read_text())["fork_id"] == "new-child"
    assert "private trace" not in marker.read_text()
    assert git(tree, "diff", "--name-only") == "AGENTS.md"
    assert git(tree, "rev-parse", "HEAD") == git(checkout, "rev-parse", "HEAD")
    assert len((tree / "AGENTS.md").read_text().splitlines()) == 2
    assert "private trace" not in (tree / "AGENTS.md").read_text()
    assert git(checkout, "status", "--porcelain") == ""
    assert Path(command[2]).read_bytes() == original
    assert run_cli(argv)[0] == 1
    assert run_cli([*pending, "--fork-id", "repeated"])[0] == 1


@pytest.mark.parametrize("host", ["opencode", "pi"])
def test_host_fork_failure_releases_only_its_own_reservation(run_cli, checkout, command, host):
    argv = approval(run_cli, [*command, "--host", host])
    code, plan = run_cli(argv)
    assert code == 0 and plan["needs_fork"]
    tree = Path(plan["worktree"])
    rollback = [*argv, "--discard-unforked", "--fork-token", plan["fork_token"]]
    assert run_cli([*rollback[:-1], "wrong"])[0] == 1
    assert tree.is_dir()
    assert run_cli(rollback) == (0, {"discarded": True})
    assert not tree.parent.exists()
    assert str(tree) not in git(checkout, "worktree", "list", "--porcelain")
    assert run_cli(rollback)[0] == 1 and not tree.parent.exists()
    code, retry = run_cli(argv)
    assert code == 0 and retry["fork_token"] != plan["fork_token"]
    assert run_cli(rollback)[0] == 1 and tree.is_dir()
    assert run_cli([*argv, "--fork-id", "old-child", "--fork-token", plan["fork_token"]])[0] == 1
    assert run_cli([*argv, "--fork-id", "new-child", "--fork-token", retry["fork_token"]])[0] == 0
    # Even a reverted instruction does not make an attached worktree disposable.
    (tree / "AGENTS.md").write_bytes((checkout / "AGENTS.md").read_bytes())
    assert git(tree, "status", "--porcelain") == ""
    assert run_cli([*rollback[:-1], retry["fork_token"]])[0] == 1
    assert tree.is_dir()


@pytest.mark.parametrize("filename", ["AGENTS.md", "ignored", "untracked"])
def test_host_fork_failure_preserves_changes(run_cli, checkout, command, filename):
    (checkout / ".git/info/exclude").write_text("ignored\n")
    argv = approval(run_cli, command)
    _, plan = run_cli(argv)
    tree = Path(plan["worktree"])
    (tree / filename).write_text("keep me")
    rollback = [*argv, "--discard-unforked", "--fork-token", plan["fork_token"]]
    assert run_cli(rollback) == (0, {"discarded": False})
    assert (tree / filename).read_text() == "keep me"
    assert git(checkout, "status", "--porcelain") == ""


def test_failed_host_fork_can_release_copy_after_source_changes(run_cli, checkout, command, monkeypatch):
    from trajviz_obs import issue_commands

    argv = approval(run_cli, command)
    _, plan = run_cli(argv)
    rollback = [*argv, "--discard-unforked", "--fork-token", plan["fork_token"]]
    for invalid in [[*rollback, "--host", "opencode"], [*rollback, "--current-id", "other"],
                    [*rollback, "--apply", "../unknown"], [*rollback, "--host", "claude"]]:
        assert run_cli(invalid)[0] == 1
    Path(command[2]).unlink()
    (checkout / "AGENTS.md").write_text("new source edits")
    monkeypatch.setattr(issue_commands.time, "time", lambda: int(argv[-1][:8], 16) + 901)
    assert run_cli(rollback) == (0, {"discarded": True})
    assert not Path(plan["worktree"]).parent.exists()
    assert (checkout / "AGENTS.md").read_text() == "new source edits"


def test_failed_checkout_releases_empty_reservation(run_cli, checkout, command, monkeypatch):
    from trajviz_obs import issue_commands
    from trajviz_obs.errors import BridgeError

    argv = approval(run_cli, command)
    original = issue_commands._git

    def fail(directory, *args):
        if args[:2] == ("worktree", "add"):
            raise BridgeError("auto_fix", "Checkout failed.")
        return original(directory, *args)

    with monkeypatch.context() as patch:
        patch.setattr(issue_commands, "_git", fail)
        code, result = run_cli(argv)
        assert code == 1 and "No copy was kept" in result["error"]["message"]
    assert run_cli(argv)[1]["needs_fork"]


def test_failed_claude_fork_releases_worktree_and_allows_same_approval(run_cli, checkout, command, monkeypatch):
    from trajviz_obs import claude_fork
    from trajviz_obs.errors import BridgeError

    argv = approval(run_cli, [*command, "--host", "claude"])
    before = git(checkout, "worktree", "list", "--porcelain")

    def fail(*args, **kwargs):
        raise BridgeError("auto_fix", "Fork failed.")

    monkeypatch.setattr(claude_fork, "fork_session", fail)
    code, result = run_cli(argv)
    assert code == 1 and "Fork failed. No copy was kept." in result["error"]["message"]
    assert git(checkout, "worktree", "list", "--porcelain") == before
    assert not (checkout.parent / ".trajviz-obs" / "worktrees" / f"obs-{argv[-1]}").exists()
    monkeypatch.setattr(claude_fork, "fork_session", lambda *a, **kw: "new-child")
    code, result = run_cli(argv)
    assert code == 0 and result["fork_id"] == "new-child", result
    assert run_cli(argv)[0] == 1


@pytest.mark.parametrize("filename", ["AGENTS.md", "ignored", "untracked"])
def test_failed_claude_fork_preserves_changed_worktree(run_cli, checkout, command, monkeypatch, filename):
    from trajviz_obs import claude_fork

    (checkout / ".git/info/exclude").write_text("ignored\n")
    argv = approval(run_cli, [*command, "--host", "claude"])
    tree = checkout.parent / ".trajviz-obs" / "worktrees" / f"obs-{argv[-1]}" / checkout.name

    def fail(transcript, session_id, directory, **kwargs):
        (directory / filename).write_text("keep me")
        raise OSError("Fork failed.")

    monkeypatch.setattr(claude_fork, "fork_session", fail)
    code, result = run_cli(argv)
    assert code == 1 and str(tree) in result["error"]["message"]
    assert (tree / filename).read_text() == "keep me"
    assert run_cli(argv)[0] == 1


def test_baseline_failure_never_retries_or_overwrites_a_file(run_cli, checkout, command):
    argv = approval(run_cli, command)
    _, plan = run_cli(argv)
    tree = Path(plan["worktree"])
    marker = tree.parent / "auto-fix.json"
    marker.write_text("unrelated file")
    code, result = run_cli([*argv, "--fork-id", "child", "--fork-token", plan["fork_token"]])
    assert code == 0 and "baseline could not be saved" in result["text"]
    assert marker.read_text() == "unrelated file"
    assert len((tree / "AGENTS.md").read_text().splitlines()) == 2
    assert git(checkout, "status", "--porcelain") == ""


def test_auto_fix_fails_closed(run_cli, checkout, command):
    apply = approval(run_cli, command)
    for args in [apply[:-1] + ["deadbeef"], [*apply, "--current-id", "other"], [*apply, "--host", "opencode"],
                 [*apply, "--kind", "other"], [*command, "--issue", "1000000"]]:
        assert run_cli(args)[0] == 1, args
    (checkout / "untracked").write_text("work in progress")
    assert run_cli(apply)[0] == 1
    assert not (checkout.parent / ".trajviz-obs").exists()


@pytest.mark.parametrize(("host", "change"), [
    ("claude", "untracked"), ("opencode", "worktree"), ("pi", "staged"),
])
def test_dirty_preview_never_issues_or_accepts_approval(run_cli, checkout, command, host, change):
    command = [*command, "--host", host]
    apply = approval(run_cli, command)
    path = checkout / ("untracked" if change == "untracked" else "AGENTS.md")
    path.write_bytes(b"Uncommitted\x00work")
    if change == "staged":
        git(checkout, "add", path.name)
    before = git(checkout, "status", "--porcelain"), git(checkout, "worktree", "list", "--porcelain")
    code, preview = run_cli(command)
    assert code == 0 and preview["dirty"] and preview["issue"] == int(apply[-3])
    assert "Read-only preview" in preview["text"] and "local changes" in preview["text"]
    assert "For large results" in preview["text"] and "--apply" not in preview["text"]
    assert "token" not in preview and "Uncommitted" not in preview["text"]
    code, error = run_cli(apply)
    assert code == 1 and "local changes" in error["error"]["message"]
    assert not (checkout.parent / ".trajviz-obs").exists()
    assert before == (git(checkout, "status", "--porcelain"), git(checkout, "worktree", "list", "--porcelain"))
    assert path.read_bytes() == b"Uncommitted\x00work"


def test_changed_worktree_root_invalidates_approval(run_cli, checkout, command, monkeypatch):
    apply = approval(run_cli, command)
    other_home = checkout.parent / "other-home"
    other_home.mkdir()
    monkeypatch.setenv("HOME", str(other_home))
    monkeypatch.setenv("USERPROFILE", str(other_home))
    code, error = run_cli(apply)
    assert code == 1 and "Stale approval" in error["error"]["message"]
    assert not (other_home / ".trajviz-obs").exists()


def test_no_edit_on_advisory_only_findings(run_cli, fixture_session, tmp_path):
    code, result = run_cli(["auto_fix", "--host", "claude", "--current-id", "test", "--kind", "current",
                            "--transcript", str(fixture_session)])
    assert code == 0 and "token" not in result and "manual" in result["text"]


def test_changed_copy_is_never_written_through(run_cli, checkout, command):
    apply = approval(run_cli, command)
    code, plan = run_cli(apply)
    assert code == 0, plan
    path = Path(plan["worktree"]) / "AGENTS.md"
    path.unlink()
    path.symlink_to(checkout / "AGENTS.md")
    assert run_cli([*apply, "--fork-id", "fork", "--fork-token", plan["fork_token"]])[0] == 1
    assert git(checkout, "status", "--porcelain") == ""


def test_expired_approval_and_changed_directory_are_rejected(run_cli, checkout, command, monkeypatch):
    from trajviz_obs import issue_commands

    monkeypatch.setattr(issue_commands.time, "time", lambda: 1800000000)
    argv = approval(run_cli, command)
    subdir = checkout / "nested"
    subdir.mkdir()
    monkeypatch.chdir(subdir)
    assert run_cli(argv)[0] == 1
    monkeypatch.chdir(checkout)
    monkeypatch.setattr(issue_commands.time, "time", lambda: 1800000900)
    assert run_cli(argv)[0] == 1
    assert not (checkout.parent / ".trajviz-obs").exists()
    assert approval(run_cli, command)[-1] != argv[-1]


def test_existing_instruction_is_not_duplicated(run_cli, checkout, command):
    code, preview = run_cli(command)
    assert code == 0
    line = next(line for line in preview["text"].splitlines() if line.startswith("- "))
    (checkout / "AGENTS.md").write_text(line + "\n")
    git(checkout, "-c", "user.email=qa@example.invalid", "-c", "user.name=Test", "commit", "-am", "instruction")
    code, result = run_cli([*command, "--issue", str(preview["issue"])])
    assert code == 0 and "already" in result["text"] and "token" not in result


@pytest.mark.parametrize("mutation", ["new_turn", "edited_request", "edited_output", "edited_attachment"])
def test_approval_rejects_history_changes_even_if_the_ranked_issue_is_unchanged(
        run_cli, checkout, command, mutation):
    path = Path(command[2])
    rows = [json.loads(line) for line in path.read_text().splitlines()]
    if mutation == "edited_attachment":
        rows[3]["message"]["content"].append({"type": "image", "source": {"type": "base64", "data": "YQ=="}})
        path.write_text("".join(json.dumps(row) + "\n" for row in rows))
    argv = approval(run_cli, command)
    if mutation == "new_turn":
        user, reply = rows[3], rows[6]
        rows.extend([{**user, "uuid": "new-user", "parentUuid": reply["uuid"],
                      "message": {"role": "user", "content": "Another request"}},
                     {**reply, "uuid": "new-response", "parentUuid": "new-user",
                      "message": {**reply["message"], "id": "new-answer"}}])
    elif mutation == "edited_request":
        rows[3]["message"]["content"][0]["text"] = "A different task"
    elif mutation == "edited_attachment":
        rows[3]["message"]["content"][1]["source"]["data"] = "Yg=="
    else:
        rows[5]["message"]["content"][0]["content"] += "different output beyond the preview"
    path.write_text("".join(json.dumps(row) + "\n" for row in rows))
    code, result = run_cli(argv)
    assert code == 1 and "Stale approval" in result["error"]["message"]
    assert not (checkout.parent / ".trajviz-obs").exists()


def test_approval_survives_local_claude_command_records(run_cli, checkout, command):
    path = Path(command[2])
    argv = approval(run_cli, command)
    for i, text in enumerate(("<command-name>/obs</command-name>\n<command-message>obs</command-message>",
                              "<local-command-stdout>Preview</local-command-stdout>")):
        with path.open("a") as out:
            out.write(json.dumps({"type": "user", "uuid": f"command-{i}", "sessionId": command[6],
                                  "message": {"role": "user", "content": text}}) + "\n")
    code, result = run_cli(argv)
    assert code == 0 and result["needs_fork"], result


@pytest.mark.parametrize("content", [
    '{"name":"important project"}', '', '[1, 2]', 'not json', '{"schema":"trajviz_obs.issues.v1"}',
])
def test_export_refuses_non_report_files(run_cli, tmp_path, fixture_session, content):
    output = tmp_path / "package.json"
    output.write_text(content)
    code, result = run_cli(["issue_export", "--transcript", str(fixture_session), "--out", str(output)])
    assert code == 1 and result["error"]["code"] == "bad_output"
    assert output.read_text() == content


def test_export_refreshes_prior_report_only(run_cli, tmp_path, fixture_session):
    args = ["issue_export", "--transcript", str(fixture_session), "--artifacts", str(tmp_path)]
    code, result = run_cli(args)
    path = Path(result["path"])
    assert code == 0
    original = path.read_bytes()
    assert run_cli(args)[0] == run_cli([*args, "--out", str(path)])[0] == 0
    assert path.read_bytes() == original
    path.write_text("unrelated")
    assert run_cli(args)[0] == 1 and path.read_text() == "unrelated"


def test_ignored_instructions_block_worktree_creation(run_cli, checkout, command):
    (checkout / ".git/info/exclude").write_text("CLAUDE.md\n")
    args = [*command, "--host", "claude"]
    for exists in (False, True):
        if exists:
            (checkout / "CLAUDE.md").write_text("ignored")
        code, result = run_cli(args)
        assert code == 1 and "Git ignores CLAUDE.md" in result["error"]["message"]
        assert not (checkout.parent / ".trajviz-obs").exists()


def test_untracked_subdirectory_rejected_before_approval(run_cli, checkout, command, monkeypatch):
    cwd = checkout / "empty"
    cwd.mkdir()
    monkeypatch.chdir(cwd)
    code, result = run_cli(command)
    assert code == 1 and "project root" in result["error"]["message"]
    assert not (checkout.parent / ".trajviz-obs").exists()
