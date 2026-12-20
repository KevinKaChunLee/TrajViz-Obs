"""Measure one reviewed instruction on a matching, completed retry in its native fork."""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import stat
from pathlib import Path

from agent_trajviz._redact import redact
from agent_trajviz.insight import patterns
from agent_trajviz.insight.session import MAX_STEPS
from agent_trajviz.insight.telemetry_quality import tool_field_observed
from agent_trajviz.insight.tool_failure import tool_call_failed

from .errors import BridgeError
from .issue_guidance import instruction_for, issue_title
from .native_quality import dashboard_field_observed, project_analysis
from .native_records import local_command_text, text_content
from .pi import is_user_prompt
from .text import _clip, _duration

MARKER = "auto-fix.json"
_SCHEMA = "trajviz_obs.auto_fix.v1"
_FOLDER = re.compile(r"obs-[0-9a-f]{24}")
_INDEX_BYTES = len("obs-") + 24
_FORK_ID = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_-]{0,199}")
_FORMATS = {"claude_code", "opencode", "pi"}
_INVALID = (OSError, ValueError, AttributeError, IndexError, TypeError, KeyError, OverflowError, RuntimeError)
_METRICS = ("affected_steps", "tool_calls", "tool_errors", "largest_output_chars", "total_tokens", "step_seconds")
_BY_STEP = {
    "bash_read": patterns.detect_tool_selection_antipatterns,
    "oversized_output": patterns.detect_oversized_outputs,
}
_BY_GROUP = {
    "blind_retry": patterns.detect_blind_retries,
    "redundant_reread": patterns.detect_redundant_re_reads,
    "repeated_search": patterns.detect_repeated_searches,
}


def worktrees_root() -> Path:
    return Path.home().resolve() / ".trajviz-obs" / "worktrees"


def _affected(category: str, steps: list[dict]) -> set[int]:
    """Re-run the dashboard detectors within each turn so repeats cannot cross the fork."""
    if category in _BY_STEP:
        return {row["step"] for row in _BY_STEP[category](steps)}
    if category == "fruitless":
        streaks = patterns.detect_fruitless_streaks(steps)
        return {step["index"] for row in streaks for step in steps
                if row["start_step"] <= step["index"] <= row["end_step"]}
    return {index for row in _BY_GROUP[category](steps) for index in row["steps"]}


def _hash(value) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def prompt_attachments(step: dict) -> list:
    """Keep attachment positions and available content separate from the visible prompt text."""
    attachments = []
    for i, part in enumerate(step.get("parts") or []):
        if not isinstance(part, dict):
            continue
        metadata = part.get("metadata")
        if isinstance(metadata, dict) and "pi_image" in metadata:
            # Pi's normalized image placeholder contains the MIME type only.
            attachments.append((i, "image", metadata["pi_image"]))
        elif part.get("type") in {"image", "file", "document", "audio", "video", "attachment"}:
            attachments.append((i, part["type"], part.get("raw", part.get("data", part))))
    return attachments


def turn_records(run):
    """Use the same main-agent prompt boundaries in Timeline and retry comparisons."""
    companions = set(run.raw.get("_trajviz_obs_turn_companions", [])) if run.format == "claude_code" else set()
    for index, step in enumerate(run.steps):
        if step.get("is_sub_agent"):
            continue
        if is_user_prompt(step):
            if step.get("id") in companions:
                continue
            prompt = text_content(step.get("parts")).strip()
            attachments = prompt_attachments(step)
            local = run.format == "claude_code" and local_command_text(prompt, is_meta=True, confirmed_command=True)
            if not attachments and (not prompt or local):
                continue
            yield index, step, [prompt, attachments] if attachments else prompt
        elif step.get("role") in {"assistant", "compaction"}:
            yield index, step, None


def _turns(run) -> list[tuple[str, list[dict]]]:
    # Forking may rewrite every native message ID and timestamp. Main-agent user
    # prompts retain their order, including repeated identical prompts.
    turns = []
    for _, step, prompt in turn_records(run):
        if prompt is not None:
            turns.append((_hash(prompt), [step]))
        elif turns:
            # TrajViz resets read history at compaction. Keep those boundaries
            # for the detectors, but only count assistant replies in metrics.
            turns[-1][1].append(step)
    return turns


def _last_response(turn: list[dict]) -> dict:
    return next((s for s in reversed(turn) if s.get("role") == "assistant"), {})


def _complete(last: dict) -> bool:
    return (last.get("finish") in {"end_turn", "stop", "stop_sequence"}
            and not last.get("tool_calls") and bool(text_content(last.get("parts")).strip()))


def _models(turn: list[dict]) -> str:
    return _hash(sorted({(s.get("provider_id") or "", s.get("model_id") or "")
                         for s in turn if s.get("role") == "assistant"}))


def _known_models(turn: list[dict]) -> bool:
    # A matching fingerprint of two unidentified models is not evidence of a match.
    # Provider IDs are optional, notably on Claude Code.
    return all(isinstance(model := step.get("model_id"), str)
               and model.strip().lower() not in {"", "unknown", "<synthetic>"}
               for step in turn if step.get("role") == "assistant")


def _measure(category: str, turn: list[dict]) -> dict:
    responses = [s for s in turn if s.get("role") == "assistant"]
    calls = [call for s in responses for call in s.get("tool_calls", [])]
    observed = all(tool_field_observed(c, "tool_outcomes") and
                   (c.get("status") in {"success", "completed", "complete", "done", "ok"} or tool_call_failed(c))
                   for c in calls)
    outputs = [c.get("output") if tool_field_observed(c, "tool_outputs") else None for c in calls]
    visible = all(isinstance(o, str) and o != "(no output)" for o in outputs)
    inputs = all(tool_field_observed(c, "tool_inputs") and c.get("input") is not None for c in calls)
    evidence = (visible or category not in {"oversized_output", "fruitless", "repeated_search"}) and (
        inputs or category == "oversized_output")
    tokens = responses and all(dashboard_field_observed(s, "tokens.total") for s in responses)
    timing = responses and all(dashboard_field_observed(s, "duration") for s in responses)
    return {
        "affected_steps": len(_affected(category, turn)) if evidence else None,
        "tool_calls": len(calls),
        "tool_errors": sum(map(tool_call_failed, calls)) if observed else None,
        "largest_output_chars": max(map(len, outputs), default=None) if visible else None,
        "total_tokens": sum(s["tokens"]["total"] for s in responses) if tokens else None,
        "step_seconds": round(sum(s["duration"] for s in responses), 3) if timing else None,
    }


def _source_turn(turns: list, issue: dict) -> tuple[int, list[dict]]:
    affected = set(issue["related_steps"])
    for index in reversed(range(len(turns))):
        turn = turns[index][1]
        if any(s["index"] in affected for s in turn[1:]):
            return index + 1, turn
    return 0, []


def _baseline_problem(turn: list[dict], complete: bool, before: dict) -> str | None:
    """Use the same evidence requirements before approval, retry and comparison."""
    if prompt_attachments(turn[0]):
        return "attachments"
    if not complete or before["affected_steps"] == 0:
        return "no_baseline"
    if before["affected_steps"] is None or before["tool_errors"] is None:
        return "missing_evidence"
    if not _known_models(turn):
        return "missing_model"
    return None


def _warning(turn: list[dict], before: dict) -> str | None:
    if not turn:
        return "No comparable main-agent turn for this issue. Verify the result manually."
    reason = _baseline_problem(turn, _complete(_last_response(turn)), before)
    return REASONS[reason][0] if reason else None


def preview_warning(run, issue: dict) -> str | None:
    """Explain limitations before the user creates a copy. Never reveal attachment contents."""
    _, turn = _source_turn(_turns(run), issue)
    return _warning(turn, _measure(issue["category"], turn) if turn else {})


def _index_path(format: str, fork_id: str) -> Path:
    # A single lookup per snapshot, independent of how many worktrees exist.
    return worktrees_root() / (".fork-" + _hash([format, fork_id]))


def _private_bytes(path: Path, limit: int) -> bytes | None:
    try:
        info = path.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit
                or (os.name != "nt" and (info.st_uid != os.getuid() or info.st_mode & 0o077))
                or path.parent.resolve() != path.parent):
            return None
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
        with os.fdopen(os.open(path, flags), "rb") as source:
            if os.path.samestat(info, os.fstat(source.fileno())):
                data = source.read(limit + 1)
                if len(data) <= limit:
                    return data
    except (OSError, RuntimeError):
        pass
    return None


def forget_fork(format: str, fork_id: str, tree: Path) -> None:
    """Remove only this fork's index after verified cleanup, never a replacement."""
    index = _index_path(format, fork_id)
    if tree.parent.parent == index.parent and _private_bytes(index, _INDEX_BYTES) == os.fsencode(tree.parent.name):
        index.unlink(missing_ok=True)


def record_baseline(run, issue: dict, fork_id: str, tree: Path, *, checkout: dict | None = None) -> str:
    """Store aggregates and fingerprints beside the worktree. Never copy prompt text into a report."""
    turns = _turns(run)
    number, turn = _source_turn(turns, issue)
    category = issue["category"]
    # Even a fork without comparable evidence needs a receipt for safe cleanup.
    before = _measure(category, turn) if turn else dict.fromkeys(_METRICS)
    baseline = {
        "schema": _SCHEMA, "fork_id": fork_id, "format": run.format, "category": category,
        "turn_count": len(turns), "turn": number, "prefix": _hash([key for key, _ in turns]),
        "tree_hash": _hash(tree.name),
        "models": _models(turn), "complete": _complete(_last_response(turn)), "before": before,
    }
    if checkout is not None:
        baseline["checkout"] = checkout
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    fd = os.open(tree.parent / MARKER, flags, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as out:
        json.dump(baseline, out, allow_nan=False)
    note = ""
    try:
        with os.fdopen(os.open(_index_path(run.format, fork_id), flags, 0o600), "wb") as index:
            index.write(os.fsencode(tree.parent.name))
    except OSError:
        # Missing optional wrong-directory detection must not hide a valid marker.
        note = "\nObs cannot detect this fork outside the worktree. Use the full launch command above."
    if warning := _warning(turn, before):
        return warning + " Run /obs auto_fix --finish in the fork for next steps." + note
    # Only the local apply response may show a hint. The marker and reports
    # retain fingerprints, never the prompt or the excerpt.
    prompt, _ = redact(text_content(turn[0].get("parts")))
    excerpt = _clip("".join(c if c.isprintable() else " " for c in prompt), 80)
    return (f"Turn {number} excerpt · {excerpt}\n"
            "In the fork, use /obs auto_fix --retry to view the full original prompt. "
            "Review and resubmit it unchanged, then check /obs auto_fix --finish." + note)


def read_marker(folder: Path) -> dict | None:
    """Accept only a private, bounded marker in a managed worktree folder."""
    if (not _FOLDER.fullmatch(folder.name)
            or folder.parent not in (worktrees_root(), Path.home().resolve() / ".codex" / "worktrees")):
        return None
    raw = _private_bytes(folder / MARKER, 4096)
    if raw is None:
        return None
    try:
        data = json.loads(raw)
        if (data.get("schema") != _SCHEMA or data["format"] not in _FORMATS
                or not _FORK_ID.fullmatch(data["fork_id"])
                or not instruction_for(data["category"]) or type(data["complete"]) is not bool
                or type(data["turn"]) is not int or type(data["turn_count"]) is not int
                or not 0 <= data["turn"] <= data["turn_count"] <= MAX_STEPS
                or (not data["turn"] and data["complete"])
                or not re.fullmatch("[0-9a-f]{64}", data["prefix"])
                or not re.fullmatch("[0-9a-f]{64}", data["models"])):
            return None
        metrics = data["before"]
        if metrics.keys() != set(_METRICS) or any(
                v is not None and (type(v) not in (int, float) or not math.isfinite(v) or v < 0)
                for v in metrics.values()):
            return None
        return data
    except _INVALID:
        return None


def _baseline(run) -> dict | None:
    # The running host sets cwd. Never follow a path supplied by an uploaded session.
    cwd = Path.cwd()
    if "worktrees" not in cwd.parts:
        return None
    root = worktrees_root()
    if not cwd.is_relative_to(root):
        # Keep existing forks comparable without moving them or writing here.
        root = Path.home().resolve() / ".codex" / "worktrees"
    if not cwd.is_relative_to(root):
        return None
    relative = cwd.relative_to(root)
    if len(relative.parts) < 2:
        return None
    folder = root / relative.parts[0]
    data = read_marker(folder)
    if (not data or data["format"] != run.format or data["fork_id"] != run.raw["metadata"]["session_id"]
            or ("tree_hash" in data and data["tree_hash"] != _hash(relative.parts[1]))):
        return None
    # Confirm the reviewed line is still present without following any transcript-supplied path.
    name = "CLAUDE.md" if run.format == "claude_code" else "AGENTS.md"
    data["tree"] = folder / relative.parts[1]
    instructions = data["tree"] / name
    line = f"- {instruction_for(data['category'])}".encode()
    data["present"] = (not instructions.is_symlink() and instructions.is_file()
                       and instructions.stat().st_size <= 257 * 1024 and line in instructions.read_bytes().splitlines())
    return data


def _misplaced(run) -> dict | None:
    """Recognize a misplaced native fork without granting access to its marker, prompt or paths."""
    if run.format not in _FORMATS:
        return None
    fork_id = run.raw.get("metadata", {}).get("session_id")
    if not isinstance(fork_id, str) or not _FORK_ID.fullmatch(fork_id):
        return None
    index = _index_path(run.format, fork_id)
    key = _private_bytes(index, _INDEX_BYTES)
    if not key or not _FOLDER.fullmatch(os.fsdecode(key)):
        return None
    folder = index.parent / os.fsdecode(key)
    data = read_marker(folder)
    if not data or data["format"] != run.format or data["fork_id"] != fork_id:
        return None
    count = data["turn_count"]
    if not count or _hash([key for key, _ in _turns(run)[:count]]) != data["prefix"]:
        return None
    return {"category": data["category"], "before_turn": data["turn"] or None, "before": None,
            "after_turn": None, "after_prompt_step": None, "after": None, "status": "inconclusive",
            "reason": "wrong_directory"}


def active_baseline(run, host: str, session_id: str) -> dict:
    """Only the host's current fork may request a prompt or worktree handoff."""
    expected = "claude_code" if host == "claude" else host
    try:
        baseline = _baseline(run)
        if (not baseline and run.format == expected and run.raw["metadata"]["session_id"] == session_id
                and _misplaced(run)):
            raise BridgeError("auto_fix", REASONS["wrong_directory"][0])
    except _INVALID:
        baseline = None
    if not baseline or run.format != expected or baseline["fork_id"] != session_id:
        raise BridgeError("auto_fix", "Open the forked session in its auto-fix worktree first.")
    return baseline


def retry_prompt(run, baseline: dict) -> str:
    """Recover text on demand from verified inherited history, never from a saved report."""
    count, source = baseline["turn_count"], baseline["turn"]
    if not source:
        raise BridgeError("auto_fix", REASONS["no_baseline"][0])
    if not baseline["present"] or len(run.steps) > MAX_STEPS:
        raise BridgeError("auto_fix", "Check the reviewed instruction and fork history before retrying.")
    turns = _turns(run)
    if len(turns) < count or _hash([key for key, _ in turns[:count]]) != baseline.get("prefix"):
        raise BridgeError("auto_fix", REASONS["history_changed"][0])
    turn = turns[source - 1][1]
    if problem := _baseline_problem(turn, baseline["complete"], baseline["before"]):
        raise BridgeError("auto_fix", REASONS[problem][0])
    step = turn[0]
    prompt = text_content(step.get("parts")).strip()
    if (any(not c.isprintable() and c != "\n" for c in prompt)
            or len(json.dumps(prompt)) > 190_000 or redact(prompt)[0] != prompt):
        raise BridgeError("auto_fix", f"Cannot display this prompt safely and completely. Review turn {source} manually.")
    return prompt


def _compare(run, baseline: dict) -> dict:
    category = baseline["category"]
    before = baseline["before"]
    count, source = baseline["turn_count"], baseline["turn"]
    report = {"category": category, "before_turn": source or None, "before": before,
              "after_turn": None, "after_prompt_step": None, "after": None}

    def finish(reason: str, status: str = "inconclusive") -> dict:
        return {**report, "status": status, "reason": reason}

    if not baseline["present"]:
        return finish("instruction_missing")
    if not source:
        return finish("no_baseline")
    if len(run.steps) > MAX_STEPS:
        return finish("truncated")
    turns = _turns(run)
    if _hash([key for key, _ in turns[:count]]) != baseline["prefix"]:
        return finish("history_changed")
    if problem := _baseline_problem(turns[source - 1][1], baseline["complete"], before):
        return finish(problem)
    if len(turns) == count:
        return finish("waiting", "pending")
    for number, (key, turn) in enumerate(turns[count:], count + 1):
        if key != turns[source - 1][0]:
            continue
        report["after_turn"] = number
        report["after_prompt_step"] = turn[0]["index"]
        last = _last_response(turn)
        if not _complete(last):
            if number == len(turns) and last.get("finish") in {None, "", "tool_use", "toolUse", "tool-calls"}:
                return finish("running", "pending")
            # A cancelled attempt must not permanently block the first
            # completed retry. Never cherry-pick among completed attempts.
            continue
        after = _measure(category, turn)
        report["after"] = after
        if not _known_models(turn):
            return finish("missing_model")
        if baseline["models"] != _models(turn):
            return finish("different_model")
        if not after["tool_calls"] or after["tool_errors"] is None:
            return finish("missing_evidence")
        if after["tool_errors"] > before["tool_errors"]:
            return finish("more_errors", "regressed")
        if after["affected_steps"] is None or (category == "oversized_output" and not after["largest_output_chars"]):
            return finish("missing_evidence")
        if after["affected_steps"] > before["affected_steps"]:
            return finish("more_findings", "regressed")
        if after["affected_steps"] == before["affected_steps"]:
            return finish("same_findings", "unchanged")
        if after["tool_errors"]:
            return finish("failed_tools")
        # TrajViz distinguishes consecutive empty searches from spaced repeats.
        # Switching from one pattern to the other does not demonstrate a fix.
        if category in {"fruitless", "repeated_search"}:
            other = "fruitless" if category == "repeated_search" else "repeated_search"
            if _affected(other, turn):
                return finish("search_still_empty")
        if category == "oversized_output" and (not before["largest_output_chars"] or
                                              after["largest_output_chars"] >= before["largest_output_chars"]):
            return finish("no_reduction")
        return finish("fewer_findings", "improved")
    return finish("incomplete" if report["after_turn"] is not None else "different_prompt")


def observe_retry(run) -> dict | None:
    """Optional per-fork observation. An unavailable marker must never block normal diagnostics."""
    try:
        baseline = _baseline(run)
        return _compare(run, baseline) if baseline else _misplaced(run)
    except _INVALID:
        return None


def comparison(run) -> dict | None:
    return getattr(project_analysis(run), "auto_fix_comparison", None) if run is not None else None


def percent_delta(before, after) -> str:
    """Percent change from a measured, nonzero baseline. Keep the exact counts beside it."""
    if before is None or after is None or before == 0 or before == after:
        return ""
    magnitude = abs(after - before) / before * 100
    if not math.isfinite(magnitude):
        return ""
    if magnitude < 0.01:
        return "(↘ <0.01%)" if after < before else "(↗ <0.01%)"
    sign = "−" if after < before else "+"
    if magnitude > 1_000_000:
        return "(↗ >1,000,000%)"
    if magnitude >= 99.5 and after < before and after > 0:
        return "(↘ >99%)"
    number = f"{magnitude:.2g}" if magnitude < 1 else f"{magnitude:.0f}"
    return f"({sign}{number}%)"


def _measure_text(key: str, value) -> str:
    if value is None:
        return "—"
    if key == "step_seconds":
        return _duration(value)
    if key in {"total_tokens", "largest_output_chars"}:
        for scale, suffix in ((1_000_000_000, "B"), (1_000_000, "M"), (1_000, "k")):
            if value >= scale * 10 or (value >= scale and value % scale == 0):
                return f"{value / scale:.1f}".removesuffix(".0") + suffix
    return f"{value:,}"


def _delta(report: dict, key: str, label: str) -> str:
    before, after = report["before"][key], report["after"][key]
    a, b = _measure_text(key, before), _measure_text(key, after)
    if before != after and a == b:
        # Rounding must not suggest an unchanged value next to a nonzero delta.
        unit = "s" if key == "step_seconds" else ""
        a, b = f"{before:,}{unit}", f"{after:,}{unit}"
    delta = percent_delta(before, after) if key in {"tool_calls", "total_tokens", "step_seconds"} else ""
    return f"{label} {a} → {b} {delta}".rstrip()


def summary(report: dict, *, actions: bool = True) -> str:
    """The concise in-agent verdict. Never include user content or a checkout path."""
    name = issue_title(report["category"])[0]
    status, reason = report["status"], report["reason"]
    symbol = {"improved": "✓ ", "regressed": "× ", "pending": "⏳ ", "inconclusive": "! "}.get(status, "")
    lines = [f"{symbol}Auto-fix {status} · {name}"]
    if status in {"pending", "inconclusive", "regressed"}:
        lines.append(REASONS[reason][0])
    if report["after"] is not None:
        pairs = (
            (("affected_steps", "Flagged steps"), ("tool_calls", "Tool calls")),
            (("total_tokens", "Tokens"), ("step_seconds", "Time")),
            (("tool_errors", "Tool errors"), ("largest_output_chars", "Largest output (chars)")),
        )
        lines.extend(" · ".join(_delta(report, key, label) for key, label in pair) for pair in pairs)
    if reason in {"waiting", "different_prompt", "incomplete"}:
        lines.append(f"/obs auto_fix --retry · Review turn {report['before_turn']} and resend it unchanged.")
    if actions and reason != "wrong_directory":
        lines.append("/obs auto_fix --finish · Review results and how to keep the fix")
        lines.append("/obs auto_fix cleanup · Check how to remove the copy")
    return "\n".join(lines)


REASONS = {
    "wrong_directory": ("Comparison paused. Reopen this fork in its auto-fix worktree using the full launch command.",
                        "对比已暂停。请使用完整启动命令，在自动修复的工作树中重新打开分支会话。"),
    "waiting": ("Repeat the original prompt in this fork.", "请在此分支会话中重新发送原提示词。"),
    "running": ("Waiting for the retry to finish.", "正在等待重试完成。"),
    "different_prompt": ("The prompt differed. You can still retry the exact original in this fork.",
                         "提示词不一致。仍可在此分支会话中重新发送原提示词。"),
    "no_baseline": ("The issue could not be isolated to one completed turn. Compare the results manually.",
                    "无法在单轮完整对话中复现该问题，请手动对比结果。"),
    "truncated": ("This session exceeds the analysis limit.", "会话超出分析上限。"),
    "history_changed": ("The inherited history has changed.", "继承的会话历史已发生变化。"),
    "attachments": ("Obs cannot verify identical attachments across turns. Compare the results manually.",
                    "无法核实两轮对话的附件是否相同，请手动对比结果。"),
    "instruction_missing": ("The reviewed instruction is no longer present.", "未找到已确认的修复指令。"),
    "incomplete": ("The matching retry did not finish normally.", "匹配的重试未正常完成。"),
    "different_model": ("The model changed between attempts.", "两次尝试所用的模型不同。"),
    "missing_model": ("A model ID is missing. Obs cannot verify that both attempts used the same model.",
                      "缺少模型标识，无法确认两次尝试是否使用了相同的模型。"),
    "missing_evidence": ("Some tool inputs, outputs or outcomes are missing. Compare the results manually.",
                         "部分工具调用缺少输入、输出或执行结果，请手动对比。"),
    "failed_tools": ("The retry still had tool failures.", "重试仍有工具调用失败。"),
    "search_still_empty": ("Empty searches still repeated on retry.", "重试时仍多次搜索无结果。"),
    "no_reduction": ("The largest output did not shrink.", "最长工具输出没有缩短。"),
    "more_errors": ("More tool calls failed.", "工具调用失败次数增加。"),
    "more_findings": ("More steps showed this issue.", "出现该问题的步骤增加。"),
    "same_findings": ("The same number of steps showed this issue.", "出现该问题的步骤数不变。"),
    "fewer_findings": ("Fewer steps showed this issue.", "出现该问题的步骤减少。"),
}
