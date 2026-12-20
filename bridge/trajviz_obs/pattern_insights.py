"""Rank observed behavior and resource spikes for every Obs surface.

Never treat a ranking as evidence of a problem. Compare measured assistant steps
within an agent, count distinct incidents, and cite only recorded workflow IDs.
"""

from __future__ import annotations

from bisect import bisect_left, bisect_right
from collections import defaultdict
from statistics import median
from typing import Any, NamedTuple

from agent_trajviz import Trajectory
from agent_trajviz.insight.metrics import tool_call_stats_duration_ms
from agent_trajviz.insight.telemetry_quality import is_otel_step, tool_field_observed

from .native_quality import context_identity, project_view
from .opencode import _number

_VIEWS = (
    "step_durations", "token_usage", "hotspots", "failure_patterns", "failure_chains",
    "edit_thrash", "repeated_searches", "fruitless_streaks", "phase_regressions",
    "premature_compactions", "tool_selection", "error_clusters", "issues",
)
# Prefer specific behaviors to generic failure clusters and resource spikes.
_PRIORITY = ("retry", "edits", "search", "failure", "reread", "output", "compaction",
             "cache", "time", "growth", "cost", "tokens", "reads", "phase")
_Text = tuple[str, str]  # English, Simplified Chinese


class _Finding(NamedTuple):
    kind: str
    steps: list[int]
    title: _Text
    evidence: _Text
    action: _Text
    magnitude: float = 0


def step_costs(run: Trajectory):
    """Read observed message costs only. A session total cannot price individual steps."""
    pi = run.format == "pi"
    records = run.raw.get("_pi_entries" if pi else "messages")
    if not isinstance(records, list) or not (pi or run.format == "opencode"):
        return
    for step in run.steps:
        raw_index = step.get("raw_index")
        if (step.get("role") != "assistant" or type(raw_index) is not int
                or not 0 <= raw_index < len(records)):
            continue
        record = records[raw_index]
        if not isinstance(record, dict):
            continue
        # Match the native source index, including Pi's selected branch or
        # an interleaved subagent, before displaying the global step number.
        message = record.get("message" if pi else "info")
        if not isinstance(message, dict) or message.get("role") != "assistant":
            continue
        if (record if pi else message).get("id", "") != step.get("id"):
            continue
        source = None
        if pi:
            usage = message.get("usage")
            cost = usage.get("cost") if isinstance(usage, dict) else None
            if not isinstance(cost, dict):
                continue
            amount = cost.get("total")
            source = "provider" if cost.get("totalFromProvider") is True else "estimate"
        else:
            amount = message.get("cost")
        if _number(amount) and amount >= 0:
            yield {"index": step["index"], "usd": amount, **({"source": source} if source else {})}


def _rows(data: Any, key: str | None = None):
    if key:
        data = data.get(key) if isinstance(data, dict) else None
    if isinstance(data, list):
        yield from (row for row in data if isinstance(row, dict))


def _groups(agents, indices, minimum=2):
    groups = defaultdict(set)
    for index in indices:
        if type(index) is int and index in agents:
            groups[agents[index]].add(index)
    for group in groups.values():
        if len(group) >= minimum:
            yield sorted(group)


def _behavior(views, agents, steps):
    # A single tool error can also appear as a cluster and a chain. Prefer the
    # most specific explanation. Never echo commands, paths or raw error bodies.
    for issue in _rows(views.get("issues")):
        source = issue.get("source_id")
        ids = issue.get("steps")
        if not isinstance(source, str) or not isinstance(ids, list) or not source.startswith("antipattern:"):
            continue
        detector = source.split(":", 2)[1]
        for group in _groups(agents, ids):
            if detector == "blind_retry":
                # The detector compares normalized inputs across the whole trace.
                # Missing arguments can both normalize to {}, and another agent
                # may account for all failures in a mixed-agent run.
                if len(group) != len(ids) or any(
                    not tool_field_observed(call, "tool_inputs")
                    for i in group for call in _rows(steps[i].get("tool_calls"))
                ):
                    continue
                yield _Finding("retry", group, ("Unchanged retries", "重复提交相同调用"),
                       (f"One failed call and its retries spanned {len(group)} steps.",
                        f"同一调用失败后反复重试，涉及 {len(group)} 个步骤。"),
                       ("Compare the arguments and the first error. Retry only after the input or environment changes.",
                        "对照首次错误检查参数，等输入或环境变化后再重试。"))
            elif detector == "redundant_reread":
                yield _Finding("reread", group, ("Repeated file reads", "反复读取同一文件"),
                       (f"The same file was read again in {len(group)} steps.",
                        f"有 {len(group)} 个步骤重复读取同一文件。"),
                       ("Reuse the earlier result or request just the missing lines.",
                        "复用已有内容，或只读取缺失的行。"))
            elif detector == "oversized_output":
                yield _Finding("output", group, ("Large tool results recurred", "多次出现超长工具结果"),
                       (f"Tools returned unusually large results in {len(group)} steps.",
                        f"{len(group)} 个步骤返回了过长的工具结果。"),
                       ("Narrow the query or cap output to the lines needed for the next decision.",
                        "缩小查询范围，或仅保留下一步决策需要的行。"))

    for row in _rows(views.get("edit_thrash")):
        ids = row.get("steps")
        failed = row.get("fail_count")
        if not isinstance(ids, list) or not _number(failed) or failed < 1:
            continue
        for group in _groups(agents, ids, 3):
            if len(group) != len({i for i in ids if type(i) is int}):
                continue
            yield _Finding("edits", group, ("Edits needed retries", "同一文件反复修改"),
                   (f"One file, {len(group)} editing steps, {failed} failed edit{'s' if failed != 1 else ''}.",
                    f"{len(group)} 个步骤修改同一文件，失败 {failed} 次。"),
                   ("Reopen the changed lines and match the current text before editing again.",
                    "重新读取改动行，确认当前文本后再修改。"), failed)

    for row in _rows(views.get("repeated_searches")):
        ids = row.get("steps")
        for group in _groups(agents, ids if isinstance(ids, list) else (), 3):
            yield _Finding("search", group, ("Same search kept coming up empty", "相同搜索反复无结果"),
                   (f"The same query returned no matches in {len(group)} steps.",
                    f"相同查询在 {len(group)} 个步骤中都没有匹配结果。"),
                   ("Check the search root and try a shorter literal from a known file.",
                    "检查搜索目录，并用已知文件中的较短文本重试。"))

    indices = sorted(agents)
    for row in _rows(views.get("fruitless_streaks")):
        start, end = row.get("start_step"), row.get("end_step")
        if type(start) is not int or type(end) is not int or start not in agents or end not in agents:
            continue
        interval = indices[bisect_left(indices, start):bisect_right(indices, end)]
        for group in _groups(agents, interval, 3):
            yield _Finding("search", group, ("Searches stalled", "搜索陷入停滞"),
                   (f"{len(group)} steps in a row found no matches.", f"连续 {len(group)} 步搜索无结果。"),
                   ("List the target directory and check exclusions before searching again.",
                    "先查看目标目录和排除规则，再继续搜索。"))

    for key in ("failure_patterns", "failure_chains"):
        cluster = key == "failure_patterns"
        for row in _rows(views.get(key), None if cluster else "chains"):
            ids = row.get("steps")
            for group in _groups(agents, ids if isinstance(ids, list) else ()):
                if cluster:
                    yield _Finding("failure", group, ("Similar errors recurred", "类似错误反复出现"),
                           (f"{len(group)} steps produced matching errors.", f"{len(group)} 个步骤出现相同错误。"),
                           ("Compare the first and last failed inputs. Change the failing argument before retrying.",
                            "对比首次和末次失败的输入，修正错误参数后再试。"))
                else:
                    yield _Finding("failure", group, ("Failures clustered", "连续失败"),
                           (f"{len(group)} consecutive steps had errors.", f"连续 {len(group)} 个步骤出现错误。"),
                           ("Inspect the first failure for a missing prerequisite before fixing later errors.",
                            "先检查首次失败是否缺少前置条件，再处理后续错误。"))

    reads = (row.get("step") for row in _rows(views.get("tool_selection")))
    for group in _groups(agents, reads, 3):
        yield _Finding("reads", group, ("Repeated shell reads", "反复用命令行读取文件"),
               (f"File reads used the shell in {len(group)} steps.", f"{len(group)} 个步骤通过命令行读取文件。"),
               ("Check for overlapping reads. Use a file reader with a line range when available.",
                "检查读取范围是否重复，尽量使用文件读取工具指定行范围。"))

    # Phase transitions are session-wide. A handoff isn't a return to an earlier phase.
    if len(set(agents.values())) > 1:
        return
    returns = (row.get("step_idx") for row in _rows(views.get("phase_regressions"))
               if row.get("category") == "unintentional_drift" and row.get("to_phase") == "understand")
    for group in _groups(agents, returns):
        yield _Finding("phase", group, ("Investigation restarted", "多次回到问题分析阶段"),
               (f"The agent returned to investigation {len(group)} times.", f"智能体 {len(group)} 次重新开始分析。"),
               ("Check for new requirements. If the goal stayed the same, summarize what was already ruled out.",
                "检查需求是否变化。如果目标未变，先总结已排除的可能性。"))


def _measurements(views, agents, steps, costs):
    series = defaultdict(list)
    previous = {}
    for row in _rows(views.get("premature_compactions")):
        i, before, after = row.get("step"), row.get("occupancy_before"), row.get("occupancy_after")
        if (type(i) is int and i in steps and row.get("grew") is True
                and _number(before) and _number(after) and after >= before > 0):
            yield _Finding("compaction", [i], ("Compaction freed no space", "压缩后上下文未减少"),
                   (f"Context went from {before:,} to {after:,} tokens.", f"上下文从 {before:,} 变为 {after:,} 个 token。"),
                   ("Compare the summary with the removed messages before compacting again.",
                    "再次压缩前，先对比摘要和被替换的消息。"), after - before)
    usage = {row.get("step"): row for row in _rows(views.get("token_usage"), "steps")
             if type(row.get("step")) is int}
    for i, step in steps.items():
        if step.get("is_compaction_checkpoint") or step.get("role") == "compaction":
            previous.pop(context_identity(step), None)
        if i not in agents:
            continue
        row = usage.get(i, {})
        conversation = context_identity(step)
        total = row.get("usable_total", row.get("total"))
        if _number(total) and total > 0:
            series[agents[i], "tokens"].append((total, i))
        parts = [row.get(key) for key in ("fresh_input", "cache_read", "cache_write")]
        if row.get("invalid") or not all(_number(n) and n >= 0 for n in parts) or not sum(parts):
            previous.pop(conversation, None)
            continue
        fraction = parts[1] / sum(parts)
        if conversation in previous:
            prev, old = previous[conversation]
            same_model = all(step.get(k) == steps[prev].get(k) for k in ("provider_id", "model_id"))
            if same_model and old - fraction >= .5 and parts[0] + parts[2] >= 2048:
                yield _Finding("cache", [prev, i], ("Cache reuse dropped", "缓存复用率下降"),
                       (f"Cached share of input fell from {old:.0%} to {fraction:.0%}.",
                        f"缓存读取占输入的比例从 {old:.0%} 降至 {fraction:.0%}。"),
                       ("Compare the shared prompt prefix and tool definitions between these requests.",
                        "对比两次请求中的公共提示词前缀和工具定义。"), old - fraction)
        previous[conversation] = i, fraction

    for row in _rows(views.get("step_durations"), "steps"):
        i, seconds = row.get("step"), row.get("duration_s")
        if type(i) is int and i in agents and _number(seconds) and seconds > 0:
            series[agents[i], "time"].append((seconds, i))
    for row in costs:
        i, usd = row["index"], row["usd"]
        if i in agents and _number(usd) and usd > 0:
            series[agents[i], row.get("source", "provider")].append((usd, i))

    # Rank spikes against a real baseline. Short traces and tiny differences
    # otherwise turn the inevitable largest value into a warning on every run.
    for (_, metric), samples in series.items():
        if len(samples) < 4:
            continue
        peak, i = max(samples)
        typical = median(n for n, _ in samples)
        if metric == "time" and peak >= max(5, typical * 3):
            # The duration chart measures model requests separately from their tools.
            step = steps[i]
            if step.get("timing_source") == "model_request" or is_otel_step(step):
                yield _Finding("time", [i], ("Slow model request", "模型请求耗时突增"),
                       (f"{peak:.1f}s vs this agent’s median of {typical:.1f}s.",
                        f"耗时 {peak:.1f} 秒，该智能体的中位数为 {typical:.1f} 秒。"),
                       ("Compare response length and latency with nearby requests to the same model.",
                        "对比同一模型前后请求的回复长度和延迟。"), peak - typical)
                continue
            # Step durations exclude delegation waits. Nested calls overlap their parent.
            durations = (tool_call_stats_duration_ms(t) for t in _rows(step.get("tool_calls")))
            longest = max((ms / 1000 for ms in durations if _number(ms)), default=0)
            if peak / 2 <= longest <= peak:
                yield _Finding("time", [i], ("Long tool call", "工具调用耗时较长"),
                       (f"One tool took {longest:.1f}s. Step time {peak:.1f}s vs a {typical:.1f}s median.",
                        f"一个工具耗时 {longest:.1f} 秒。该步骤耗时 {peak:.1f} 秒，中位数为 {typical:.1f} 秒。"),
                       ("Check the slowest call’s scope and whether its result can be reused.",
                        "检查最慢调用的范围，确认能否复用其结果。"), peak - typical)
                continue
            yield _Finding("time", [i], ("Slow step", "单步耗时突增"),
                   (f"{peak:.1f}s vs this agent’s median of {typical:.1f}s.",
                    f"耗时 {peak:.1f} 秒，该智能体的中位数为 {typical:.1f} 秒。"),
                   ("Compare tool wait with model time before changing the prompt.",
                    "对比工具等待与模型耗时，再决定是否调整提示词。"), peak - typical)
        elif metric == "tokens" and peak >= max(typical + 4096, typical * 2):
            yield _Finding("tokens", [i], ("Token spike", "单步 token 用量突增"),
                   (f"{peak:,.0f} tokens vs this agent’s median of {typical:,.0f}.",
                    f"使用 {peak:,.0f} 个 token，该智能体的中位数为 {typical:,.0f}。"),
                   ("Compare fresh input with cached input before trimming context.",
                    "先对比新增输入和缓存读取量，再决定是否精简上下文。"), peak - typical)
        elif metric in ("estimate", "provider") and peak >= max(.01, typical * 3):
            title = ("Estimated cost spike", "预估费用突增") if metric == "estimate" else ("Cost spike", "费用突增")
            yield _Finding("cost", [i], title,
                   (f"${peak:.4f} vs this agent’s median of ${typical:.4f}.",
                    f"${peak:.4f}，该智能体的中位数为 ${typical:.4f}。"),
                   ("Check the model, cache reads and output length on this request.",
                    "检查本次请求使用的模型、缓存读取和输出长度。"), peak - typical)

    for row in _rows(views.get("hotspots"), "top_growth"):
        i, growth, other = row.get("index"), row.get("growth"), row.get("new_content")
        if type(i) is int and i in agents and _number(growth) and growth >= 2048 and _number(other) and 0 <= other <= growth:
            action = (("Check whether the reply could be shorter before trimming the next prompt.",
                       "检查上一步的回复能否缩短，再考虑精简下次提示词。") if other < growth / 2 else
                      ("Check the intervening tool results and messages for content that can be shortened.",
                       "检查两次请求间的工具结果和消息，看看哪些内容可以精简。"))
            yield _Finding("growth", [i], ("Prompt grew sharply", "提示词明显变长"),
                   (f"Next prompt grew by {growth:,.0f} tokens, {other:,.0f} beyond the reply.",
                    f"下次提示词增加 {growth:,.0f} 个 token，扣除回复后增加 {other:,.0f} 个。"),
                   action, growth)


def bilingual_insights(run: Trajectory, *, built=None, costs=None) -> dict[str, list[dict]]:
    """Use identical evidence and ordering in both dashboard languages."""
    if built is None:
        built = {k: project_view(run, v) for k, v in run.views(only=_VIEWS).items()}
    views = {k: v.data for k, v in built.items() if k in _VIEWS
             and (v.availability or {}).get("status") != "unavailable"}
    # Missing outputs and some hosts' normalized errors can collapse unrelated
    # failures to the same string. Consecutive failures remain observable.
    clusters = views.get("error_clusters")
    if "error_clusters" in built and (not isinstance(clusters, dict) or clusters.get("reliable") is not True):
        views.pop("failure_patterns", None)
    steps = {s["index"]: s for s in run.steps if type(s.get("index")) is int and s["index"] >= 0}
    # Claude children can share a session. OpenCode children can share an agent name.
    agents = {i: (s.get("session_id"), s.get("agent")) for i, s in steps.items()
              if s.get("role") == "assistant" and not s.get("is_compaction_checkpoint")}
    candidates = [*_behavior(views, agents, steps),
                  *_measurements(views, agents, steps, step_costs(run) if costs is None else costs)]
    candidates.sort(key=lambda f: (_PRIORITY.index(f.kind), -f.magnitude, -len(f.steps), -f.steps[-1]))
    result: dict[str, list[dict]] = {"en": [], "zh": []}
    used, seen = set(), set()
    for finding in candidates:
        kind, indices = finding.kind, finding.steps
        if kind in used or len(seen.intersection(indices)) * 2 >= len(indices):
            continue
        used.add(kind)
        seen.update(indices)
        cited = indices if len(indices) <= 3 else [indices[0], indices[-2], indices[-1]]
        for locale, language in enumerate(result):
            result[language].append({"title": finding.title[locale], "evidence": finding.evidence[locale],
                                     "action": finding.action[locale], "steps": cited})
        if len(used) == 6:
            break
    return result


def pattern_insights(run: Trajectory, *, language="en", built=None, costs=None) -> list[dict]:
    return bilingual_insights(run, built=built, costs=costs).get(language, [])
