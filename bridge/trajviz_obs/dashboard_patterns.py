"""Ranked Patterns for the live dashboard and its standalone HTML export."""

from __future__ import annotations

import inspect
from dataclasses import replace
from functools import wraps

from agent_trajviz.i18n import paired_text

from .pattern_insights import bilingual_insights

PATTERNS_CSS = """
.obs-patterns { color:var(--ov-text); overflow-wrap:anywhere; }
.obs-patterns ol { display:grid; gap:10px; padding:0; margin:8px 0; list-style:none;
  grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr)); }
.obs-patterns li { margin:0; padding:12px 14px; line-height:1.5; min-width:0;
  border:1px solid var(--ov-border); border-radius:8px; }
.obs-patterns .obs-pattern-heading { display:flex; align-items:baseline; justify-content:space-between;
  flex-wrap:wrap; gap:4px 12px; }
.obs-patterns .obs-pattern-links { display:flex; flex-wrap:wrap; gap:6px; font-variant-numeric:tabular-nums; }
.obs-patterns a.insight-step-link { display:inline-block; padding:2px 6px; border:1px solid var(--ov-border);
  border-radius:5px; color:var(--ov-accent); text-decoration:underline; }
.obs-patterns .obs-pattern-evidence { margin:5px 0; color:var(--ov-muted); }
"""


def render_patterns(run, *, workflow_links: bool) -> str:
    """Only live sessions have a Workflow destination for cited steps."""
    if run is None:
        return ""
    findings = bilingual_insights(run)
    if not findings["en"]:
        return paired_text("No clear patterns in the recorded steps.", "已记录的步骤中没有明显的行为模式。")
    available = {step["index"] for step in run.steps}
    cards = []
    for rank, (en, zh) in enumerate(zip(findings["en"], findings["zh"], strict=True), 1):
        links = []
        for step in en["steps"]:
            if type(step) is int and step in available:
                links.append(f"<a class='insight-step-link' href='#tv-step-{step}'>#{step}</a>"
                             if workflow_links else f"<span>#{step}</span>")
        citations = (f"<span class='obs-pattern-links'>{paired_text('Steps', '步骤')} {''.join(links)}</span>"
                     if links else "")
        cards.append(
            "<li><div class='obs-pattern-heading'>"
            f"<strong>{rank}. {paired_text(en['title'], zh['title'])}</strong>{citations}</div>"
            f"<div class='obs-pattern-evidence'>{paired_text(en['evidence'], zh['evidence'])}</div>"
            f"<div><strong>{paired_text('Next', '建议')}</strong> · {paired_text(en['action'], zh['action'])}</div></li>"
        )
    return ("<div class='obs-patterns'><strong>" + paired_text("What to check first", "优先检查")
            + "</strong><ol>" + "".join(cards) + "</ol></div>")


def mount_patterns(app) -> None:
    """Replace the hidden tab's subtitle, preserving its native detail tables."""
    import gradio as gr

    loader = next(entry for entry in app.fns.values() if getattr(entry.fn, "__name__", "") == "_do_load")
    original = loader.fn
    slots = inspect.getclosurevars(inspect.unwrap(original)).nonlocals["slots"]
    tab = slots["patterns_tool_html"].parent.parent
    tab.visible = True
    for child in tab.children:
        if isinstance(child, gr.Accordion):
            child.open = False
    summary = next(child for child in tab.children if isinstance(child, gr.HTML))
    summary.value = paired_text("Load a session to inspect patterns.", "加载会话后可查看行为模式。")

    @wraps(original)
    def load(*args, **kwargs):
        outputs = original(*args, **kwargs)
        run = outputs[slots["state_run"]]
        shown = outputs[slots["state_steps"]]
        # TrajViz retains the full run for comparisons, but caps the steps in Workflow.
        if run is not None and len(run.steps) > len(shown):
            run = replace(run, steps=run.steps[:len(shown)])
        outputs[summary] = render_patterns(run, workflow_links=True)
        return outputs

    loader.outputs = [*loader.outputs, summary]
    loader.fn = load
