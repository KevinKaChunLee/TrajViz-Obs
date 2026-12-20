import ui from '@opencode/ui'
import { agentFailureTone, comparisonTone, healthRowLabel, healthRowTone, metricTone, type Tone } from '../presentation.js'
import { comparisonSummary } from '../shared/comparison-summary.js'
import { issueLabel, statusIcon } from '../shared/display.js'
import { duration, failures, issueActions, issueDetails, issueSteps, latestPhaseLabel, metricName, metrics, qualitySummary, quantity, safeText, sections } from '../tui-model.js'
import type { Snapshot } from '../types.js'
import { paneCharts } from './charts.js'

type Options = {
  width: number
  live: boolean
  busy: boolean
  errorsOnly: boolean
  toggleErrors(): void
  run(args: string): void
  openIssues?(): void
}

const ink: Record<Tone, ui.Color> = {
  neutral: 'text-weak', success: 'status-success', warning: 'status-warning',
  danger: 'status-danger-strong', info: 'text-interactive', agent: 'text-strong',
}
const text = (value: string, props: UiTextProps = {}) =>
  ui.text(safeText(value), { w: 'full', size: 13, wrap: true, color: 'text-base', ...props })
const heading = (value: string) => text(value, { weight: 'semibold', color: 'text-strong' })
const detail = (value: string) => text(value, { size: 12, color: 'text-weak' })
const row = (children: UiNode[]) => ui.row({ w: 'full', wrap: true, align: 'center', gap: 6 }, children)
const button = (opts: Options, caption: string, args: string) =>
  ui.button({ text: caption, size: 'small', disabled: opts.busy, onPress: () => opts.run(args) })

function issues(snap: Snapshot, opts: Options, summary: boolean): UiNode[] {
  const total = snap.counts.issues ?? snap.issues.length
  const nodes: UiNode[] = [heading((summary && total ? 'Top issue' : 'Issues') + (total ? ' · ' + total + (summary ? ' total' : '') : ''))]
  if (!snap.issues.length) nodes.push(detail(snap.availability?.issues?.status === 'unavailable'
    ? 'Issues unavailable. Required evidence was not recorded.' : 'No observed issues.'))
  const shown = summary ? snap.issues.slice(0, 1) : snap.issues
  shown.forEach((issue, index) => {
    const tone = issue.kind === 'error' ? 'danger' : 'warning'
    const steps = issueSteps(issue)
    const commands = issueActions(issue, index, steps[0], opts.live)
    const body = [text(statusIcon(tone) + ' ' + issueLabel(issue, index, opts.live), {
      color: tone === 'danger' ? ink.danger : 'text-strong', weight: 'semibold',
    })]
    const tip = issue.suggestion || issue.why
    if (tip) body.push(text(tip))
    if (!summary) {
      if (issue.evidence) body.push(text(issue.evidence, { mono: true, size: 12, selectable: true }))
      for (const line of issueDetails(issue)) body.push(detail(line))
    }
    const actions = (summary ? steps.slice(0, 1) : steps).map(step => button(opts, 'Step ' + step, 'step ' + step))
    actions.push(button(opts, 'Ask AI', commands.analyze))
    if (commands.preview) actions.push(button(opts, 'Preview fix', commands.preview))
    if (summary && opts.openIssues) actions.push(ui.button({ size: 'small', text: 'Issues', variant: 'ghost', onPress: opts.openIssues }))
    body.push(row(actions))
    nodes.push(ui.col({ w: 'full', gap: 6, pad: 10, radius: 8, fill: tone === 'danger' ? 'status-danger-bg' : 'status-warning-bg' }, body))
  })
  if (!summary || (!opts.openIssues && total)) nodes.push(row([
    button(opts, 'All issues', 'issues'), button(opts, 'Export JSON', 'issue_export'),
  ]))
  return nodes
}

function overview(snap: Snapshot, opts: Options) {
  const nodes: UiNode[] = []
  if (snap.auto_fix_comparison) {
    const { status } = snap.auto_fix_comparison
    nodes.push(ui.col({ w: 'full', gap: 4, pad: 10, radius: 8, fill: 'surface-1' }, [
      heading('Before and after'), text(comparisonSummary(snap.auto_fix_comparison), { color: ink[comparisonTone(status)] }),
    ]))
  }
  nodes.push(...issues(snap, opts, true))
  if (snap.health.length) nodes.push(row(snap.health.map(check => {
    const tone = healthRowTone(snap, check)
    const verdict = healthRowLabel(snap, check)
    return ui.text((statusIcon(tone) || '—') + ' ' + metricName(check.metric), {
      size: 12, color: ink[tone], weight: 'medium',
      help: safeText([verdict, tone !== 'neutral' && check.label, check.detail].filter(Boolean).join(' · ')),
    })
  })))
  const items = metrics(snap)
  if (!items.some(item => item.label === 'Cost')) items.push({ label: 'Cost', value: '—', detail: 'Not reported' })
  // Equal, paired cells avoid clipped labels in docked panels.
  const columns = opts.width >= 580 ? 4 : opts.width < 252 ? 1 : 2
  nodes.push(ui.col({ w: 'full', gap: 6, cols: columns }, items.map(item => {
    const tone = metricTone(snap, item.label)
    const value = item.label === 'Cache efficiency' && tone === 'neutral' ? '—' : item.value
    const cells = [detail(item.label), text(value, { size: 17, weight: 'semibold', tabular: true,
      color: item.label === 'Tools' || tone === 'info' ? 'text-strong' : ink[tone] })]
    if (item.detail) cells.push(item.label === 'Tools' ? text([statusIcon(tone), item.detail].filter(Boolean).join(' '), {
      size: 12, color: ink[tone],
    }) : detail(item.detail))
    return ui.col({ w: 'full', gap: 2, px: 9, py: 7, fill: 'surface-1', radius: 7 }, cells)
  })))
  const quality = qualitySummary(snap)
  if (quality) nodes.push(row([ui.text(quality, { size: 12, color: 'status-warning', wrap: true }), button(opts, 'Details', 'view data_quality')]))
  const phase = latestPhaseLabel(snap)
  if (phase) nodes.push(detail(phase))
  return nodes
}

function agents(snap: Snapshot, opts: Options) {
  return snap.agents.map(agent => {
    const tone = agentFailureTone(agent)
    const body = [heading(agent.label + (agent.type ? ' · ' + agent.type : '')),
      text([quantity(agent.steps, 'step'), quantity(agent.tokens, 'token'), quantity(agent.tool_calls, 'tool'), duration(agent.duration_s)].join(' · ')),
      text([statusIcon(tone), failures(agent.unknown_outcomes ? agent.observed_errors ?? agent.errors : agent.errors,
        agent.unknown_outcomes)].filter(Boolean).join(' '), { size: 12, color: ink[tone] })]
    if (agent.description) body.push(detail(agent.description))
    const step = agent.spawned_by_step
    if (step != null && Number.isSafeInteger(step) && step >= 0) body.push(button(opts, 'Spawned at step ' + step, 'step ' + step))
    return ui.col({ w: 'full', gap: 4 }, body)
  })
}

export function renderPane(snap: Snapshot, tab: number, opts: Options): UiNode[] {
  const nodes: UiNode[] = []
  if (tab === 0) nodes.push(...overview(snap, opts))
  if (tab === 2) nodes.push(...issues(snap, opts, false))
  if (tab === 6) nodes.push(row([
    ui.button({ text: opts.errorsOnly ? 'Show all' : 'Errors only', pressed: opts.errorsOnly, size: 'small', onPress: opts.toggleErrors }),
    button(opts, 'Full timeline', 'timeline'),
  ]))
  nodes.push(...paneCharts(snap, tab, opts))
  if (tab === 4) nodes.push(...agents(snap, opts))
  for (const section of sections(snap, tab, 0, 'desktop', opts.errorsOnly)) {
    const lines = section.lines.map((line, index) => {
      const step = section.stepAt?.[index]
      if (step === undefined) return line.startsWith('  ') ? detail(line.trimStart()) : text(line)
      return ui.col({
        w: 'full', pad: 7, radius: 6, fill: 'surface-1', hover: 'surface-hover', focusable: true, disabled: opts.busy,
        help: 'Inspect step ' + step, onPress: () => opts.run('step ' + step),
      }, [text(line, { color: ink[section.stepTone?.[index] ?? 'info'], weight: 'medium' })])
    })
    if (section.citations?.length) lines.push(row(section.citations.map(step => button(opts, 'Step ' + step, 'step ' + step))))
    nodes.push(ui.col({ w: 'full', gap: 6 }, [heading(section.title), ...lines]))
  }
  return nodes
}
