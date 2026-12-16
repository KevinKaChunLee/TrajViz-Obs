"""Attach the same local guidance to live and saved TrajViz Overview cards."""

from functools import cache

from agent_trajviz.i18n import paired_text
from agent_trajviz.insight import issue_export
from agent_trajviz.insight.presenters import issues

from .issue_guidance import guidance_for, issue_row
from .native_quality import _clone_native_function as clone


def _guided_card(issue, number, *, workflow_links):
    card = issues._issue_card(issue, number, workflow_links=workflow_links)
    guide = guidance_for(issue)
    rows = "".join(
        f"<div class='overview-issue-detail'><span class='overview-issue-label'>{paired_text(*label)}</span>"
        f"{paired_text(*advice)}</div>"
        for label, advice in (
            (("Inspect", "排查"), guide.inspect),
            (("Adjust", "调整"), guide.fix),
            (("Verify", "验证"), guide.verify),
        )
    )
    details = (
        "<details class='overview-issue-tech obs-issue-guidance'>"
        f"<summary>{paired_text('Detailed fix suggestions', '详细修复建议')}</summary>{rows}</details>"
    )
    # Keep the native evidence and AI action after the guidance. Both are optional.
    for marker in ("<details class='overview-issue-tech'>", "<button type='button' class='overview-issue-analyze'"):
        if marker in card:
            return card.replace(marker, details + marker, 1)
    return card.removesuffix("</div>") + details + "</div>"


@cache
def guided_issues_renderer():
    """Bind the leaf renderer locally, retaining native grouping, numbering and AI controls."""
    children = clone(issues._issue_group_children_html, {"_issue_card": _guided_card})
    group = clone(issues._issue_group_html, {"_issue_card": _guided_card, "_issue_group_children_html": children})
    cards = clone(issues._issue_cards_html, {"_issue_group_html": group})
    render = clone(issues.render_overview_issues_html, {"_issue_cards_html": cards})
    return clone(issues.build_overview_issues_html, {"render_overview_issues_html": render})


def guided_issues_download():
    """Extend the browser's evidence-rich JSON while preserving its native fields and schema."""
    def pack(issue, number, steps):
        return issue_row(issue, number) | issue_export._pack_issue(issue, number, steps)

    build = clone(issue_export.build_issues_agent_export, {"_pack_issue": pack})
    return clone(issue_export.write_issues_agent_export, {"build_issues_agent_export": build})
