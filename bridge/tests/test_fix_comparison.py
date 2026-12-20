"""A matching retry is a separate observation, even when the session contains its full history."""

import copy
import json
import os
from pathlib import Path
from types import SimpleNamespace

import pytest
from agent_trajviz.insight.session import session_from_run

from trajviz_obs.compat import load_run
from trajviz_obs.dashboard_issues import _comparison_card, guided_issues_download, guided_issues_renderer
from trajviz_obs.errors import BridgeError
from trajviz_obs.fix_comparison import (
    _affected,
    active_baseline,
    forget_fork,
    observe_retry,
    preview_warning,
    read_marker,
    record_baseline,
    retry_prompt,
    summary,
)
from trajviz_obs.issue_guidance import instruction_for, issue_export
from trajviz_obs.native_quality import project_dashboard_session


def call(tool="Read", output="result", status="success", **inputs):
    return {"tool_name": tool, "input": inputs, "output": output, "status": status}


def tool_step(index, tool):
    return {"role": "assistant", "index": index, "finish": "tool_use", "model_id": "example",
            "tool_calls": [tool], "parts": [], "tokens": {"total": 99}, "duration": .2}


def turn(start, prompt="Read the log", output="checksum"):
    return [
        {"index": start, "role": "user", "parts": [{"type": "text", "text": prompt}]},
        tool_step(start + 1, call(output=output, file_path="private.log")),
        {"index": start + 2, "role": "assistant", "model_id": "example", "finish": "stop", "tool_calls": [],
         "tokens": {"total": 101}, "duration": .3, "parts": [{"type": "text", "text": "private result"}]},
    ]


@pytest.fixture
def tree(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    path = tmp_path / ".trajviz-obs" / "worktrees" / ("obs-" + "a" * 24) / "test project"
    path.mkdir(parents=True)
    for name in ("AGENTS.md", "CLAUDE.md"):
        (path / name).write_text(f"- {instruction_for('oversized_output')}\n")
    monkeypatch.chdir(path)
    return path


@pytest.fixture
def observed(tree):
    run = SimpleNamespace(format="pi", raw={"metadata": {"session_id": "fork"}},
                          steps=turn(0, output="private data " * 3000))
    record_baseline(run, {"category": "oversized_output", "related_steps": [1]}, "fork", tree)
    return run


def test_private_marker_scoped_to_one_fork_and_tree(observed, tree, monkeypatch):
    path = tree.parent / "auto-fix.json"
    text = path.read_text()
    assert not any(secret in text for secret in ("private", "Read the log", "checksum", str(tree)))
    if os.name != "nt":
        assert path.stat().st_mode & 0o077 == 0
    assert observe_retry(observed)["status"] == "pending"
    subdir = tree / "sub"
    subdir.mkdir()
    monkeypatch.chdir(subdir)
    assert observe_retry(observed)["reason"] == "waiting"
    observed.raw["metadata"]["session_id"] = "parent"
    assert observe_retry(observed) is None
    observed.raw["metadata"]["session_id"] = "fork"
    monkeypatch.chdir(tree.parent)
    assert observe_retry(observed)["reason"] == "wrong_directory"
    monkeypatch.chdir(tree)
    for damaged in ["{", "[]", " " * 4097, text.replace("oversized_output", "<script>"),
                    text.replace('"tool_calls": 1', '"tool_calls": -1')]:
        path.write_text(damaged)
        assert observe_retry(observed) is None
    path.rename(path.with_suffix(".bak"))
    path.symlink_to(path.with_suffix(".bak"))
    assert observe_retry(observed) is None


def test_preexisting_codex_fork_stays_readable(observed, tree, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    legacy = tmp_path / ".codex"
    (tmp_path / ".trajviz-obs").rename(legacy)
    monkeypatch.chdir(legacy / "worktrees" / tree.parent.name / tree.name)
    observed.steps.extend(turn(3))
    assert observe_retry(observed)["status"] == "improved"
    assert not (tmp_path / ".trajviz-obs").exists()


@pytest.mark.parametrize("format,host", [("claude_code", "claude"), ("pi", "pi"), ("opencode", "opencode")])
def test_wrong_directory_warns_only_the_verified_fork(tree, tmp_path, monkeypatch, format, host):
    run = SimpleNamespace(format=format, raw={"metadata": {"session_id": "fork"}},
                          steps=turn(0, output="secret " * 8000))
    issue = {"category": "oversized_output", "related_steps": [1]}
    assert preview_warning(run, issue) is None
    assert not list(tree.parent.glob("*.json"))
    record_baseline(run, issue, "fork", tree)
    index, = tree.parent.parent.glob(".fork-*")
    assert index.read_text() == tree.parent.name
    if os.name != "nt":
        assert index.stat().st_mode & 0o077 == 0
    monkeypatch.chdir(tmp_path)
    run.steps.extend(turn(3))
    misplaced = observe_retry(run)
    assert misplaced["reason"] == "wrong_directory" and misplaced["status"] == "inconclusive"
    assert misplaced["before"] is None and misplaced["after"] is None
    assert "full launch command" in summary(misplaced) and "--finish" not in summary(misplaced)
    assert "对比已暂停" in _comparison_card(misplaced)
    for private in ["Read the log", str(tree), "secret", "checksum"]:
        assert private not in json.dumps(misplaced)
    with pytest.raises(BridgeError, match="full launch command"):
        active_baseline(run, host, "fork")
    for other in ["parent", "../fork", "", None]:
        run.raw["metadata"]["session_id"] = other
        assert observe_retry(run) is None
    run.raw["metadata"]["session_id"] = "fork"
    run.steps[0]["parts"][0]["text"] = "Unrelated history"
    assert observe_retry(run) is None
    run.steps[0]["parts"][0]["text"] = "Read the log"
    forget_fork(format, "fork", tree.parent.parent / "other" / tree.name)
    assert index.is_file()
    forget_fork(format, "fork", tree)
    assert not index.exists() and observe_retry(run) is None
    monkeypatch.chdir(tree)
    assert observe_retry(run)["status"] == "improved"


def test_misplaced_index_cannot_redirect_to_another_path_or_context(observed, tree, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    index, = tree.parent.parent.glob(".fork-*")
    for text in ("../unsafe", "obs-" + "X" * 24, tree.parent.name + " "):
        index.write_text(text)
        assert observe_retry(observed) is None
    index.write_text(tree.parent.name)
    other = tree.parent / "different repository"
    other.mkdir()
    (other / "AGENTS.md").write_bytes((tree / "AGENTS.md").read_bytes())
    monkeypatch.chdir(other)
    assert observe_retry(observed)["reason"] == "wrong_directory"
    target = index.with_suffix(".bak")
    index.rename(target)
    index.symlink_to(target)
    assert observe_retry(observed) is None
    forget_fork("pi", "fork", tree)
    assert index.is_symlink() and target.exists()


def test_index_collision_never_overwrites_files_or_blocks_a_comparison(observed, tree, monkeypatch):
    index, = tree.parent.parent.glob(".fork-*")
    original = index.read_bytes()
    sibling = tree.parent.parent / ("obs-" + "b" * 24) / tree.name
    sibling.mkdir(parents=True)
    (sibling / "AGENTS.md").write_bytes((tree / "AGENTS.md").read_bytes())
    note = record_baseline(observed, {"category": "oversized_output", "related_steps": [1]}, "fork", sibling)
    assert "cannot detect this fork" in note and index.read_bytes() == original
    monkeypatch.chdir(sibling)
    assert observe_retry(observed)["status"] == "pending"
    forget_fork("pi", "fork", sibling)
    assert index.read_bytes() == original


@pytest.mark.skipif(os.name == "nt", reason="POSIX mode bits")
def test_marker_must_remain_private(observed, tree):
    marker = tree.parent / "auto-fix.json"
    marker.chmod(0o644)
    assert read_marker(tree.parent) is None and observe_retry(observed) is None
    marker.chmod(0o600)
    os.link(marker, tree.parent / "alias")
    assert read_marker(tree.parent) is None and observe_retry(observed) is None


@pytest.mark.parametrize("extra", [call(output="(no output)"), call(status="running")])
def test_partial_original_tool_evidence_warns_before_fork_and_never_prompts_for_retry(tree, extra):
    original = turn(0, output="A" * 41000)
    original[1]["tool_calls"].append(extra)
    run = SimpleNamespace(format="pi", raw={"metadata": {"session_id": "fork"}}, steps=original)
    issue = {"category": "oversized_output", "related_steps": [1]}
    warning = preview_warning(run, issue)
    assert "Compare the results manually" in warning
    assert warning in record_baseline(run, issue, "fork", tree)
    with pytest.raises(BridgeError, match="Compare the results manually"):
        retry_prompt(run, active_baseline(run, "pi", "fork"))
    report = observe_retry(run)
    assert report["status"] == "inconclusive" and report["reason"] == "missing_evidence"
    assert warning in summary(report) and "请手动对比" in _comparison_card(report)


def test_no_baseline_still_allows_cleanup_without_retrying_another_turn(tree):
    run = SimpleNamespace(format="pi", raw={"metadata": {"session_id": "fork"}}, steps=turn(0))
    issue = {"category": "oversized_output", "related_steps": [95]}
    assert "No comparable" in preview_warning(run, issue)
    assert "No comparable" in record_baseline(run, issue, "fork", tree)
    baseline = active_baseline(run, "pi", "fork")
    assert baseline["turn"] == 0 and read_marker(tree.parent)["turn"] == 0
    with pytest.raises(BridgeError, match="isolated"):
        retry_prompt(run, baseline)
    report = observe_retry(run)
    assert report["reason"] == "no_baseline" and report["before_turn"] is None
    assert "/obs auto_fix cleanup" in summary(report)
    assert "Original turn None" not in _comparison_card(report)


def test_retry_excerpt_is_single_line_bounded_and_redacted_before_clipping(tree):
    prompt = "Check\n\x1b\u202elog\t" + "sk-" + "A" * 85 + " for errors" * 30
    run = SimpleNamespace(format="pi", raw={"metadata": {"session_id": "fork"}},
                          steps=turn(0, prompt=prompt, output="big " * 12000))
    note = record_baseline(run, {"category": "oversized_output", "related_steps": [1]}, "fork", tree)
    excerpt, guidance = note.splitlines()
    assert excerpt.startswith("Turn 1 excerpt · Check log [REDACTED] for errors") and excerpt.endswith("…")
    assert len(excerpt.split(" · ")[1]) == 80 and "full original prompt" in guidance
    assert "Check" not in (tree.parent / "auto-fix.json").read_text()
    run.steps.extend(turn(3, prompt=prompt))
    assert observe_retry(run)["status"] == "improved"


@pytest.mark.parametrize("prompt", ["Review sk-" + "A" * 85, "Check\x1b[2J logs", "x" * 190_001])
def test_retry_refuses_sensitive_unsafe_or_oversized_text(tree, prompt):
    run = SimpleNamespace(format="pi", raw={"metadata": {"session_id": "fork"}},
                          steps=turn(0, prompt=prompt, output="big " * 10000))
    record_baseline(run, {"category": "oversized_output", "related_steps": [1]}, "fork", tree)
    with pytest.raises(BridgeError, match="Review turn 1 manually"):
        retry_prompt(run, active_baseline(run, "pi", "fork"))
    assert prompt not in (tree.parent / "auto-fix.json").read_text()


def test_excludes_history_and_other_prompts_and_keeps_first_match(observed):
    observed.steps.extend(turn(3, prompt="Other work"))
    assert observe_retry(observed)["reason"] == "different_prompt"
    observed.steps.extend(turn(6))
    observed.steps[7].pop("duration")
    observed.steps[7]["_metrics_unavailable_fields"] = ["Total Tokens"]
    observed.steps.append({**tool_step(9, call(output="big" * 20000)), "is_sub_agent": True})
    report = observe_retry(observed)
    assert report["status"] == "improved" and report["after_turn"] == 3 and report["before_turn"] == 1
    assert report["before"] == {"tool_calls": 1, "tool_errors": 0, "affected_steps": 1,
                                "largest_output_chars": 39000, "total_tokens": 200, "step_seconds": .5}
    assert report["after"] == {"tool_calls": 1, "tool_errors": 0, "affected_steps": 0,
                               "largest_output_chars": 8, "total_tokens": None, "step_seconds": None}
    verdict = summary(report)
    assert "Flagged steps 1 → 0 · Tool calls 1 → 1" in verdict
    assert "Tool errors 0 → 0 · Largest output (chars) 39k → 8" in verdict
    assert "Tokens 200 → — · Time 0.5s → —" in verdict
    assert "/obs auto_fix --finish" in verdict and "/obs auto_fix cleanup" in verdict
    observed.steps.extend(turn(10, output="large" * 8000))
    assert observe_retry(observed) == report


def test_summary_shows_all_measures_and_percentage_deltas_without_false_zeros(observed):
    observed.steps.extend(turn(3))
    report = observe_retry(observed)
    report["before"].update(affected_steps=4, tool_calls=18, total_tokens=64_000, step_seconds=38)
    report["after"].update(tool_calls=11, total_tokens=41_000, step_seconds=22)
    verdict = summary(report)
    assert verdict.startswith("✓ Auto-fix improved · Oversized tool output\n")
    assert "Flagged steps 4 → 0 · Tool calls 18 → 11 (−39%)" in verdict
    assert "Tokens 64k → 41k (−36%) · Time 38s → 22s (−42%)" in verdict
    assert "Tool errors 0 → 0 · Largest output (chars) 39k → 8" in verdict
    assert "/obs" not in summary(report, actions=False)
    card = _comparison_card(report)
    assert "64,000 → 41,000" in card and "(−36%)" in card
    assert "检查如何移除副本" in card and "cleanup" in card
    report["before"].update(total_tokens=64_001, tool_calls=0, step_seconds=None)
    report["after"].update(total_tokens=64_000)
    assert "64,001 → 64,000" in summary(report)
    assert "Tool calls 0 → 11\n" in summary(report)
    assert "Time — → 22s\n" in summary(report)
    report["before"]["step_seconds"] = 245
    assert "Time 4m05s → 22s" in summary(report)
    assert "−100%" not in summary(report)


def test_mistyped_and_interrupted_retries_can_be_corrected_without_loosening_matching(observed):
    observed.steps.extend(turn(3, prompt="Read the log."))
    assert "differed" in summary(observe_retry(observed))
    assert "/obs auto_fix --retry" in summary(observe_retry(observed))
    assert retry_prompt(observed, active_baseline(observed, "pi", "fork")) == "Read the log"
    observed.steps.extend(turn(6))
    observed.steps[-1]["finish"] = "aborted"
    assert observe_retry(observed)["reason"] == "incomplete"
    observed.steps.extend(turn(9))
    report = observe_retry(observed)
    assert report["status"] == "improved" and report["after_turn"] == 4


def test_removed_instruction_cannot_earn_credit(observed, tree):
    observed.steps.extend(turn(3))
    path = tree / "AGENTS.md"
    path.write_text("Different instructions\n")
    assert observe_retry(observed)["reason"] == "instruction_missing"
    path.unlink()
    path.symlink_to(tree / "CLAUDE.md")
    assert observe_retry(observed)["status"] == "inconclusive"


@pytest.mark.parametrize("attachment", [
    {"type": "image", "raw": {"source": {"data": "private-image"}}},
    {"type": "file", "data": {"url": "file:///private-document"}},
    {"type": "text", "text": "[Image: image/png]", "metadata": {"pi_image": {"mimeType": "image/png"}}},
])
def test_attachment_identity_is_not_inferred_from_text_or_mime_type(tree, attachment):
    parent = turn(0, output="big " * 10000)
    parent[0]["parts"].append(attachment)
    run = SimpleNamespace(format="pi", raw={"metadata": {"session_id": "fork"}}, steps=parent)
    warning = preview_warning(run, {"category": "oversized_output", "related_steps": [1]})
    assert "attachments" in warning and "private" not in warning
    note = record_baseline(run, {"category": "oversized_output", "related_steps": [1]}, "fork", tree)
    assert "attachments" in note
    with pytest.raises(BridgeError, match="attachments"):
        retry_prompt(run, active_baseline(run, "pi", "fork"))
    assert "private" not in (tree.parent / "auto-fix.json").read_text()
    run.steps.extend(turn(3))
    assert observe_retry(run)["reason"] == "attachments"
    run.steps[3]["parts"].append(attachment)
    assert observe_retry(run)["status"] == "inconclusive"


def test_attachment_changes_do_not_match_or_extend_a_text_retry(observed):
    retry = turn(3)
    image = {"type": "image", "raw": {"source": {"data": "private-image"}}}
    retry[0]["parts"].append(image)
    observed.steps.extend(retry)
    assert observe_retry(observed)["reason"] == "different_prompt"
    observed.steps.extend(turn(6))
    # An image-only request starts a new turn even without a text block.
    other = turn(9, output="big " * 10000)
    other[0]["parts"] = [image]
    observed.steps.extend(other)
    report = observe_retry(observed)
    assert report["after_turn"] == 3 and report["status"] == "improved"
    assert report["after"]["tool_calls"] == 1


def test_claude_image_source_is_evidence_in_the_same_turn(tree, tmp_session):
    rows = [json.loads(line) for line in Path(tmp_session.transcript).read_text().splitlines()][3:7]
    rows[0]["message"]["content"].append({"type": "image", "source": {"type": "base64", "data": "YQ=="}})
    rows[2]["message"]["content"][0]["content"] = "big " * 10000
    companion = {**rows[0], "uuid": "source", "isMeta": True, "turnCompanion": True,
                 "message": {"role": "user", "content": "[Image: source: example.png]"}}
    rows.insert(1, companion)
    source = tree / "image.jsonl"
    source.write_text("".join(json.dumps(row) + "\n" for row in rows))
    run = load_run(str(source))
    assert run.steps[1]["text_preview"] == "[Image: source: example.png]"
    issue = next(row for row in issue_export(run)["issues"] if row["category"] == "oversized_output")
    assert "attachments" in record_baseline(run, issue, tmp_session.id, tree)
    report = observe_retry(run)
    assert report["before_turn"] == 1 and report["reason"] == "attachments"


@pytest.mark.parametrize("case, status, reason", [
    ("new", "pending", "running"), ("tool_only", "pending", "running"),
    ("interrupted", "inconclusive", "incomplete"), ("failed", "regressed", "more_errors"),
    ("model", "inconclusive", "different_model"), ("unknown", "inconclusive", "missing_evidence"),
    ("no_tools", "inconclusive", "missing_evidence"), ("no_result", "inconclusive", "missing_evidence"),
    ("hidden", "inconclusive", "missing_evidence"),
    ("unrelated", "inconclusive", "different_prompt"), ("history", "inconclusive", "history_changed"),
    ("same", "unchanged", "same_findings"), ("worse", "regressed", "more_findings"),
    ("partial", "inconclusive", "truncated"),
])
def test_never_claim_improvement_without_evidence(observed, case, status, reason):
    retry = turn(3)
    match case:
        case "new":
            retry = retry[:1]
        case "tool_only":
            retry = retry[:2]
        case "interrupted":
            retry[-1]["finish"] = "aborted"
        case "failed":
            retry[1]["tool_calls"][0]["metadata"] = {"exit": 2}
        case "model":
            retry[-1]["model_id"] = "other"
        case "unknown":
            retry[1]["tool_calls"][0]["status"] = "pending"
        case "no_tools":
            del retry[1]
        case "no_result":
            retry[1]["tool_calls"][0].pop("output")
        case "hidden":
            retry[1]["tool_calls"][0]["metadata"] = {"_output_observed": False}
        case "unrelated":
            retry[0]["parts"][0]["text"] += " changed"
        case "history":
            observed.steps[0]["parts"][0]["text"] += " changed"
        case "same" | "worse":
            retry[1]["tool_calls"][0]["output"] = "big" * 13000
            if case == "worse":
                retry[-1]["index"] += 1
                retry.insert(2, {**retry[1], "index": 5})
        case "partial":
            retry += [{}] * 2000
    observed.steps.extend(retry)
    result = observe_retry(observed)
    assert (result["status"], result["reason"]) == (status, reason)


@pytest.mark.parametrize(("before", "after", "reason"), [
    ("example", "example", "fewer_findings"),
    ("example", "other", "different_model"),
    (None, "example", "missing_model"),
    ("example", None, "missing_model"),
    (None, None, "missing_model"),
    ("", "", "missing_model"),
    ("example", "  ", "missing_model"),
    ("unknown", "unknown", "missing_model"),
    ("<synthetic>", "<synthetic>", "missing_model"),
])
def test_model_identity_required_for_comparison(tree, before, after, reason):
    original, retry = turn(0, output="A" * 41000), turn(3)
    # A missing tool-step ID cannot be inferred from the final response.
    for steps, model in ((original, before), (retry, after)):
        if model is None:
            steps[1].pop("model_id")
        else:
            steps[1]["model_id"] = model
    run = SimpleNamespace(format="pi", raw={"metadata": {"session_id": "fork"}}, steps=original)
    issue = {"category": "oversized_output", "related_steps": [1]}
    record_baseline(run, issue, "fork", tree)
    run.steps.extend(retry)
    report = observe_retry(run)
    assert report["reason"] == reason
    assert report["status"] == ("improved" if reason == "fewer_findings" else "inconclusive")
    if reason == "missing_model":
        assert "model ID is missing" in summary(report)
        assert "缺少模型标识" in _comparison_card(report)


def test_latest_turn_with_the_issue_becomes_the_baseline(tree):
    run = SimpleNamespace(format="pi", raw={"metadata": {"session_id": "fork"}},
                          steps=turn(0, output="A" * 41000) + turn(3, "Read again", "B" * 45000) + turn(6))
    note = record_baseline(run, {"category": "oversized_output", "related_steps": [1, 4]}, "fork", tree)
    assert "Turn 2 excerpt · Read again" in note
    assert observe_retry(run)["before"]["largest_output_chars"] == 45000
    run.steps.extend(turn(9, "Read again"))
    report = observe_retry(run)
    assert (report["before_turn"], report["after_turn"]) == (2, 4)


def test_all_eligible_categories_use_native_detectors():
    grep = call("Grep", "No matches found", pattern="missing")
    read = call(file_path="file.txt")
    failed = call("Bash", "failure", "error", command="bad")
    for category, calls, flagged in [
        ("fruitless", [grep] * 3, {0, 1, 2}),
        ("repeated_search", [grep, read, grep, read, grep], {0, 2, 4}),
        ("oversized_output", [call(output="large " * 7000)], {0}),
        ("bash_read", [call("Bash", command="cat file.txt")], {0}),
        ("redundant_reread", [read, read, read], {1, 2}),
        ("blind_retry", [failed, failed], {0, 1}),
    ]:
        assert _affected(category, [tool_step(i, c) for i, c in enumerate(calls)]) == flagged
        assert _affected(category, turn(3)) == set()


def test_compaction_resets_repeated_reads_without_changing_model_or_totals(tree):
    category = "redundant_reread"
    (tree / "CLAUDE.md").write_text(f"- {instruction_for(category)}\n")
    read = call(file_path="log.txt")
    parent = turn(0)[:1] + [tool_step(i, read) for i in (1, 2)] + turn(1)[2:]
    run = SimpleNamespace(format="claude_code", raw={"metadata": {"session_id": "fork"}}, steps=parent)
    record_baseline(run, {"category": category, "related_steps": [2]}, "fork", tree)
    run.steps.extend([turn(4)[0], tool_step(5, read), {"role": "compaction", "index": 6},
                      tool_step(7, read), turn(6)[2], {"role": "compaction", "index": 9}])
    report = observe_retry(run)
    assert report["status"] == "improved"
    assert report["before"]["affected_steps"] == 1
    assert report["after"] == {**report["before"], "affected_steps": 0}
    assert report["after"]["total_tokens"] == 299 and report["after"]["step_seconds"] == .7
    run.steps[-2]["finish"] = "aborted"
    assert observe_retry(run)["reason"] == "incomplete"


def test_changing_the_order_of_empty_searches_is_not_an_improvement(tree):
    category = "repeated_search"
    (tree / "AGENTS.md").write_text(f"- {instruction_for(category)}\n")
    grep = call("Grep", "No matches found", pattern="missing")
    read = call(file_path="file.txt")
    parent = turn(0)[:1] + [tool_step(i, c) for i, c in enumerate([grep, read, grep, read, grep], 1)] + turn(4)[2:]
    run = SimpleNamespace(format="pi", raw={"metadata": {"session_id": "fork"}}, steps=parent)
    record_baseline(run, {"category": category, "related_steps": [1, 3, 5]}, "fork", tree)
    run.steps.extend(turn(7)[:1] + [tool_step(i, grep) for i in (8, 9, 10)] + turn(9)[2:])
    assert observe_retry(run)["reason"] == "search_still_empty"


def test_native_history_snapshot_dashboard_and_exports_agree(tree, tmp_session, run_cli, monkeypatch, tmp_path):
    original = [json.loads(line) for line in Path(tmp_session.transcript).read_text().splitlines()][3:7]
    original[2]["message"]["content"][0]["content"] = "big " * 10000
    path = tree / "fork.jsonl"

    def write(records):
        path.write_text("".join(json.dumps(row) + "\n" for row in records))
        return load_run(str(path))

    run = write(original)
    issue = next(row for row in issue_export(run)["issues"] if row["category"] == "oversized_output")
    record_baseline(run, issue, tmp_session.id, tree)

    with monkeypatch.context() as elsewhere:
        elsewhere.chdir(tmp_path)
        code, doc = run_cli(["snapshot", "--transcript", str(path)])
        assert code == 0 and doc["auto_fix_comparison"]["reason"] == "wrong_directory"
        assert "full launch command" in doc["text"]
        for action in ("--retry", "--finish"):
            code, doc = run_cli(["auto_fix", "--transcript", str(path), "--host", "claude", "--kind", "current",
                                 "--current-id", tmp_session.id, action])
            assert code == 1 and "full launch command" in doc["error"]["message"]

    def retry(n):
        rows = copy.deepcopy(original)
        for i, row in enumerate(rows):
            row.update(uuid=f"retry-{n}-{i}", timestamp=f"2026-10-22T10:00:{n}{i}.000Z")
        rows[1]["message"]["id"] = f"tool-{n}"
        rows[3]["message"]["id"] = f"answer-{n}"
        rows[1]["message"]["content"][0]["id"] = rows[2]["message"]["content"][0]["tool_use_id"] = f"call-{n}"
        rows[2]["message"]["content"][0]["content"] = "ok"
        return rows

    fork = write(original + retry(1))
    session = project_dashboard_session(session_from_run(fork))
    assert not session.user_repeats
    code, snap = run_cli(["snapshot", "--transcript", str(path)])
    assert code == 0 and "Auto-fix improved" in snap["text"]
    assert snap["auto_fix_comparison"].pop("summary") in snap["text"]
    code, doc = run_cli(["issue_export", "--transcript", str(path), "--artifacts", str(tree)])
    assert code == 0 and doc["text"].splitlines()[0].endswith(doc["path"])
    exported = json.loads(Path(doc["path"]).read_text())
    download = guided_issues_download()(session, str(tree / "browser.json"))
    assert snap["auto_fix_comparison"] == exported["auto_fix_comparison"] == json.loads(
        Path(download).read_text())["auto_fix_comparison"]
    card = guided_issues_renderer()(session)
    assert "自动修复前后对比" in card and "Auto-fix comparison" in card
    assert "40,000 → 2" in card and "obs-fix-comparison" in card
    # Intentional retry is exempt from the repeat warning. A later duplicate is still flagged.
    other = write(original + retry(1) + retry(2))
    assert project_dashboard_session(session_from_run(other)).user_repeats[0]["steps"] == [0, 6]
