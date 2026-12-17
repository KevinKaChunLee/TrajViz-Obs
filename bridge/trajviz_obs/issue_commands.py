"""Issue exports and opt-in, single-instruction remediation in detached Git worktrees."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import subprocess
import time
from pathlib import Path

from agent_trajviz import Trajectory

from .cli import register
from .compat import EmptySession, protect_run_outputs
from .errors import BridgeError
from .fix_comparison import comparison, prompt_attachments, record_baseline, summary, worktrees_root
from .issue_guidance import instruction_for, issue_export
from .native_records import local_command_text, text_content
from .views_cmd import _artifacts, _load, _session_args, _write_json


def add_parser(sub: argparse._SubParsersAction) -> None:
    p = sub.add_parser("issue_export", help="Export ranked dashboard findings with bilingual remediation guidance.")
    _session_args(p)
    p.add_argument("--out", type=Path)
    p = sub.add_parser("auto_fix", help="Preview or apply one reviewed project instruction in a session fork.")
    _session_args(p)
    p.add_argument("--host", choices=("claude", "opencode", "pi"), required=True)
    p.add_argument("--current-id", required=True)
    p.add_argument("--issue", type=int)
    p.add_argument("--apply")
    # Only the native host may finish or release a prepared worktree.
    p.add_argument("--fork-token", help=argparse.SUPPRESS)
    completion = p.add_mutually_exclusive_group()
    completion.add_argument("--fork-id", help=argparse.SUPPRESS)
    completion.add_argument("--discard-unforked", action="store_true", help=argparse.SUPPRESS)


@register("issue_export")
def export_issues(args: argparse.Namespace) -> dict:
    try:
        run = _load(args)
    except EmptySession as exc:
        return {"empty": True, "reason": exc.reason}
    path = (args.out or _artifacts(args) / "issues.json").expanduser().absolute()
    if path.suffix.lower() != ".json" or path.is_symlink() or (path.exists() and not path.is_file()):
        raise BridgeError("bad_output", "Choose a regular .json file for the issue export.")
    protect_run_outputs(run, [path])
    report = issue_export(run)
    observation = comparison(run)
    if observation:
        report["auto_fix_comparison"] = observation
    if path.exists():
        # A typo such as "-o package.json" must not destroy project configuration.
        try:
            with path.open(encoding="utf-8") as stream:
                previous = json.load(stream)
        except (OSError, ValueError, RecursionError):
            previous = None
        if (not isinstance(previous, dict) or previous.get("schema") != report["schema"]
                or not isinstance(previous.get("issues"), list) or previous.get("issue_count") != len(previous["issues"])):
            raise BridgeError("bad_output", "This file is not an Obs issue export. Choose a new .json path.", path=str(path))
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    size = _write_json(path, report)
    count = report["issue_count"]
    note = f" (first {report['steps_shown']} of {report['steps_total']} steps)" if report["truncated"] else ""
    lines = [f"Exported {count} dashboard issue{'' if count == 1 else 's'}{note} to {path}"]
    if observation:
        lines.append(summary(observation))
    index = []
    # Use only the predefined title and step numbers, never diagnostic excerpts.
    for issue in report["issues"]:
        steps = issue["related_steps"]
        first = steps[0] if steps and type(steps[0]) is int and steps[0] >= 0 else None
        location = f" · step {first}" if first is not None else ""
        if location and len(steps) > 1:
            location += f" +{len(steps) - 1}"
        eligible = issue["has_predefined_instruction"] and not report["truncated"]
        marker = " [auto-fix]" if eligible else ""
        lines.append(f"#{issue['id']} {issue['title']}{location}{marker}")
        index.append({"id": issue["id"], "category": issue["category"], "auto_fix": eligible, "step": first})
    return {"path": str(path), "bytes": size, "issue_count": count, "index": index, "text": "\n".join(lines)}


def _git(cwd: Path, *args: str) -> str:
    # Never inherit an index/worktree override or run the project's checkout hook.
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_TERMINAL_PROMPT="0", GIT_OPTIONAL_LOCKS="0", GIT_NO_LAZY_FETCH="1", GIT_LFS_SKIP_SMUDGE="1")
    try:
        result = subprocess.run(
            ["git", "-c", f"core.hooksPath={os.devnull}", "-c", "core.fsmonitor=false", *args],
            cwd=cwd, env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=60, check=False,
        )
        # check-ignore returns 1 when the given path is not ignored.
        if not (args[0] == "check-ignore" and result.returncode == 1):
            result.check_returncode()
        return os.fsdecode(result.stdout).rstrip("\n")
    except (OSError, subprocess.SubprocessError) as exc:
        raise BridgeError("auto_fix", "Git could not verify or create a clean local worktree. "
                          "Check that this is a Git checkout with a commit and Git is available.") from exc


def _dirty(root: Path) -> bool:
    return bool(_git(root, "status", "--porcelain", "--untracked-files=normal"))


def _check_copy_inputs(root: Path, head: str, name: str) -> None:
    """Git status omits ignored files and empty directories. Neither will be copied."""
    if _git(root, "check-ignore", "--", name):
        raise BridgeError("auto_fix", f"Git ignores {name}. Review the suggestion manually instead.")
    relative = Path.cwd().relative_to(root)
    if relative.parts and not _git(root, "--literal-pathspecs", "ls-tree", "-d", "-z", head, "--", relative.as_posix()):
        raise BridgeError("auto_fix", "This directory is absent from HEAD. Run /obs auto_fix from the project root.")


def _contents(path: Path) -> bytes:
    if path.is_symlink() or (path.exists() and (not path.is_file() or path.stat().st_size > 256 * 1024)):
        raise BridgeError("auto_fix", f"Expected a small, regular {path.name} file, without symlinks.")
    if not path.exists():
        return b""
    data = path.read_bytes()
    try:
        data.decode("utf-8")
        if b"\0" in data:
            raise ValueError
    except ValueError as exc:
        raise BridgeError("auto_fix", f"{path.name} must be UTF-8 text.") from exc
    return data


def _verify_tree(root: Path, tree: Path, head: str) -> None:
    if (tree.resolve() != tree or Path(_git(tree, "rev-parse", "--show-toplevel")).resolve() != tree
            or _git(tree, "rev-parse", "HEAD") != head or _git(tree, "rev-parse", "--abbrev-ref", "HEAD") != "HEAD"
            or _git(tree, "rev-parse", "--path-format=absolute", "--git-common-dir")
            != _git(root, "rev-parse", "--path-format=absolute", "--git-common-dir")):
        raise BridgeError("auto_fix", "The detached worktree no longer matches the preview.")
    if _dirty(tree):
        raise BridgeError("auto_fix", "The detached worktree has local changes.")


def _discard_unforked_copy(root: Path, tree: Path, head: str, *, created: bool) -> bool:
    """Release this attempt's reservation only while its copy is still pristine."""
    try:
        if created:
            _verify_tree(root, tree, head)
            # Git can remove ignored files even without --force.
            if _git(tree, "status", "--porcelain", "--ignored", "--untracked-files=all"):
                return False
            _git(root, "worktree", "remove", "--", str(tree))
        tree.parent.rmdir()
        return True
    except (BridgeError, OSError):
        return False


def _worktree(root: Path, token: str) -> Path:
    if not re.fullmatch("[a-f0-9]{24}", token):
        raise BridgeError("auto_fix", "Invalid worktree approval.")
    tree = worktrees_root() / f"obs-{token}" / root.name
    if tree.is_relative_to(root) or tree.resolve() != tree:
        raise BridgeError("auto_fix", "The worktree must be outside the source repository and free of symlinks.")
    return tree


def _pending_fork(args: argparse.Namespace, root: Path, tree: Path, head: str, nonce: str) -> Path:
    """Unlinking this marker claims one attempt, even if a retry reuses the same preview and path."""
    gitfile = (tree / ".git").lstat()
    attempt = [nonce, args.host, args.current_id, str(root), head, gitfile.st_dev, gitfile.st_ino, gitfile.st_mtime_ns]
    digest = hashlib.sha256(json.dumps(attempt).encode()).hexdigest()
    return tree.parent / f".obs-pending-{digest}"


def _release_pending_fork(args: argparse.Namespace) -> bool:
    # The capture, source checkout or approval may have changed during a failed fork.
    # Only the original pending copy is eligible. No user-supplied path is accepted.
    root = Path(_git(Path.cwd(), "rev-parse", "--show-toplevel")).resolve()
    tree = _worktree(root, args.apply)
    head = _git(tree, "rev-parse", "--verify", "HEAD")
    try:
        _pending_fork(args, root, tree, head, args.fork_token).unlink()
    except OSError as exc:
        raise BridgeError("auto_fix", f"Cannot verify the pending fork. Inspect {tree}.") from exc
    return _discard_unforked_copy(root, tree, head, created=True)


def _apply(tree: Path, directory: Path, name: str, previous: bytes, line: str, fork_id: str,
           args: argparse.Namespace) -> dict:
    path = tree / name
    if _contents(path) != previous:
        raise BridgeError("auto_fix", f"{name} changed since the preview.")
    # Never follow a symlink, touch another inode or replace any existing text.
    newline = b"\r\n" if b"\r\n" in previous else b"\n"
    suffix = (newline if previous and not previous.endswith(b"\n") else b"") + line.encode() + newline
    flags = os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    flags |= os.O_APPEND if path.exists() else os.O_CREAT | os.O_EXCL
    with os.fdopen(os.open(path, flags, 0o600), "wb") as stream:
        info = os.fstat(stream.fileno())
        if info.st_nlink != 1 or info.st_size != len(previous):
            raise BridgeError("auto_fix", f"Unsafe or changed {name}.")
        stream.write(suffix)
    resume = {"claude": "claude --resume", "pi": "pi --session", "opencode": "opencode --session"}[args.host]
    return {"worktree": str(tree), "directory": str(directory), "fork_id": fork_id, "path": str(path),
            "text": f"Added one instruction to {name} in a detached worktree.\n{line}\n"
                    f"Worktree: {tree}\nForked session: {fork_id}\n"
                    f"Review {path}. To retry the task, run this from {directory}:\n{resume} {fork_id}\n"
                    "Nothing was committed or merged."}


def _history_digest(run: Trajectory) -> str:
    """Bind approval to the conversation, independently of capture paths, timings and UI records."""
    digest = hashlib.sha256()
    fields = ("type", "text", "summary", "tool_id", "tool_name", "status", "input", "output", "error")
    for step in run.steps:
        role, parts = step.get("role"), step.get("parts") or []
        # A running slash command may already have an entry but no matching stdout yet.
        attachments = prompt_attachments(step) if role == "user" else []
        if (run.format == "claude_code" and role == "user" and len(parts) == 1 and not attachments
                and local_command_text(text_content(parts), is_meta=True, confirmed_command=True)):
            continue
        content = [{key: part[key] for key in fields if key in part} for part in parts]
        record = [role, step.get("session_id"), step.get("id"), step.get("message_id"),
                  content or step.get("text_preview")]
        if attachments:
            record.append(attachments)
            # Pi normalizes images into MIME-only placeholders. Bind approval
            # to the native content without adding it to the exported views.
            if run.format == "pi":
                entries = run.raw.get("_pi_entries") or []
                index = step.get("raw_index")
                if isinstance(index, int) and 0 <= index < len(entries):
                    record.append(entries[index].get("message", {}).get("content"))
        digest.update(json.dumps(record, sort_keys=True, separators=(",", ":")).encode())
    return digest.hexdigest()


def _approval(plan: list, supplied: str | None) -> str:
    """A fresh preview can retry failed forks. The same approval cannot create a second worktree."""
    now = int(time.time())
    if supplied is not None and not re.fullmatch("[a-f0-9]{24}", supplied):
        raise BridgeError("auto_fix", "Invalid approval. Run /obs auto_fix to review a fresh preview.")
    issued = int(supplied[:8], 16) if supplied else now
    digest = hashlib.sha256(json.dumps([issued, *plan], sort_keys=True).encode()).hexdigest()
    token = f"{issued:08x}{digest[:16]}"
    if supplied is not None and (supplied != token or not 0 <= now - issued < 900):
        raise BridgeError("auto_fix", "Stale approval. Run /obs auto_fix to review a fresh preview.")
    return token


@register("auto_fix")
def auto_fix(args: argparse.Namespace) -> dict:
    if args.kind != "current" or args.session_id is not None or not args.current_id:
        raise BridgeError("auto_fix", "Auto-fix requires the current native session.")
    completing = args.fork_id is not None or args.discard_unforked
    if completing != (args.fork_token is not None) or (completing and (not args.apply or args.host == "claude")):
        raise BridgeError("auto_fix", "Expected a pending native fork and its approval.")
    if args.discard_unforked:
        return {"discarded": _release_pending_fork(args)}
    try:
        # Claude reads the live transcript again after checkout. Pin its revision before loading.
        transcript = Path(args.transcript)
        revision = transcript.stat() if args.host == "claude" and args.apply is not None else None
        run = _load(args)
        report = issue_export(run)
    except EmptySession as exc:
        return {"empty": True, "reason": exc.reason}
    except OSError as exc:
        raise BridgeError("auto_fix", "Could not read the current session. Preview the fix again.") from exc
    if report["truncated"]:
        raise BridgeError("auto_fix", "Only part of this session is visible. Review /obs issue_export manually.")
    candidates = [i for i in report["issues"] if args.issue is None or i["id"] == args.issue]
    if args.issue is not None and not candidates:
        raise BridgeError("auto_fix", "Unknown issue. Use a dashboard issue number from /obs issue_export.")
    if not candidates:
        return {"text": "No dashboard issues to fix."}
    eligible = [i for i in candidates if instruction_for(i["category"])]
    if not eligible:
        return {"text": "No safe automatic change for these findings. Review /obs issue_export for manual steps."}
    root = Path(_git(Path.cwd(), "rev-parse", "--show-toplevel")).resolve()
    head = _git(root, "rev-parse", "--verify", "HEAD")
    dirty = _dirty(root)
    if dirty and args.apply is not None:
        raise BridgeError("auto_fix", "Commit or set aside local changes before applying a fix. "
                          "Then run /obs auto_fix again to review a fresh preview.")
    name = "CLAUDE.md" if args.host == "claude" else "AGENTS.md"
    # A dirty preview describes a suggestion only. Don't inspect or copy any
    # uncommitted instruction file, or issue an approval that could outlive it.
    if not dirty:
        _check_copy_inputs(root, head, name)
    previous = b"" if dirty else _contents(root / name)
    for issue in eligible:
        line = f"- {instruction_for(issue['category'])}"
        if line.encode() not in previous:
            break
    else:
        return {"text": f"The suggested instructions are already in {name}."}

    preview = (f"Preview · #{issue['id']} {issue['title']}\nSource: {Path.cwd()} ({head[:10]})\n"
               f"Fork the current session locally. Append one line to {name} in a detached copy:\n{line}\n"
               "No model calls, source edits, commits or merges.")
    if dirty:
        return {"text": preview + "\nRead-only preview. Commit or set aside local changes before applying. "
                "Then run /obs auto_fix again to review the clean checkout.",
                "issue": issue["id"], "dirty": True}

    # Include the destination so approvals cannot be replayed after a worktree layout change.
    plan = [args.host, args.current_id, str(root), str(Path.cwd()), str(worktrees_root()), head, issue, name, line,
            hashlib.sha256(previous).hexdigest(), _history_digest(run)]
    token = _approval(plan, args.apply)
    tree = _worktree(root, token)
    if args.apply is None:
        return {"text": f"{preview}\nTo approve within 15 minutes, run\n"
                        f"/obs auto_fix --issue {issue['id']} --apply {token}",
                "preview": preview, "token": token, "issue": issue["id"]}
    if args.fork_id is None:
        try:
            tree.parent.mkdir(mode=0o700, parents=True, exist_ok=False)
        except FileExistsError as exc:
            raise BridgeError("auto_fix", f"This preview already has a worktree. Inspect {tree}.") from exc
    created = False
    fork_id = args.fork_id
    try:
        if fork_id is None:
            _git(root, "worktree", "add", "--detach", "--", str(tree), head)
            created = True
        _verify_tree(root, tree, head)
        if _contents(tree / name) != previous:
            raise BridgeError("auto_fix", f"The copied {name} does not match the preview.")
        directory = tree / Path.cwd().relative_to(root)
        if not directory.is_dir() or directory.resolve() != directory:
            raise BridgeError("auto_fix", "The current directory is unavailable in the copy.")
        if args.host == "claude":
            from .claude_fork import fork_session
            fork_id = fork_session(transcript, args.current_id, directory, expected=revision)
        elif fork_id is None:
            nonce = secrets.token_hex(16)
            _pending_fork(args, root, tree, head, nonce).touch(mode=0o600, exist_ok=False)
            return {"directory": str(directory), "worktree": str(tree), "needs_fork": True,
                    "fork_token": nonce}
        if not fork_id or fork_id == args.current_id or not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", fork_id):
            raise BridgeError("auto_fix", "Could not verify a distinct forked session.")
        if args.host != "claude":
            _pending_fork(args, root, tree, head, args.fork_token).unlink()
        result = _apply(tree, directory, name, previous, line, fork_id, args)
        try:
            note = record_baseline(run, issue, fork_id, tree)
        except (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError, OverflowError, RecursionError):
            # The reviewed instruction has already been written. Never ask the user to apply it again.
            note = "The instruction was applied, but the automatic comparison baseline could not be saved."
        result["text"] += "\n" + note
        return result
    except (BridgeError, OSError) as exc:
        if fork_id is None and _discard_unforked_copy(root, tree, head, created=created):
            raise BridgeError("auto_fix", f"{exc} No copy was kept. Run /obs auto_fix to retry.") from exc
        raise BridgeError("auto_fix", f"{exc} Inspect the isolated worktree at {tree}.") from exc
