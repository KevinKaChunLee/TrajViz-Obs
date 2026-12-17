// The live pane: `$.ui.open({ id: 'obs' })`, drawn by the `Pane` render hook
// in register.tsx from the latest snapshot. A tab bar of plain Buttons with
// hotkeys `1`–`7` (writing `paneTab`), an action row (`r` refresh, `w`
// watch, `d` dashboard, `f` expand, `x` close), the open tab's body sized to
// `e.props.bodyColumns`, and a footer naming the snapshot. `placePane` and
// `renderPane` are function declarations taking `$` (validate follows `$`
// across an import only into one); state is reached through state.ts.
import type { EngineInterface, HookFailure, PaneOpenArgs, PluginOptions, RenderElement, RenderInput, SessionUsage, Timer, UiOpenResult } from 'claude-code'
import type { Dashboards, EmptySnapshot, Flags, Snapshot } from '../../types'
import { EMPTY_TEXT } from '../commands/overview'
import { refreshPane } from '../commands/pane'
import { runSelectedCommand, runSnapshotCommand } from '../lib/actions'
import { clip, displayText, failureSummary, fmtCompact, fmtInt, fmtPct, fmtSecs, fmtTime, qualitySummary, quantity, unavailableView, watchLabel } from '../lib/format'
import { isEmpty } from '../lib/snapshot'
import { toggleWatch, writePaneTab } from '../lib/state'
import { reportTelemetry, telemetryConsentAtStart, type OutcomeTracker } from '../lib/telemetry'
import { patternSections } from './patterns'
import {
  ContextBlock,
  Comparison,
  HealthChips,
  issueColor,
  IssuesList,
  MdTable,
  PaneMetrics,
  PaneTrends,
  Swimlane,
  ToolBars,
  WarningsLine,
  type Els,
} from './widgets'

/** The pane's id: its `ui.render` requestId, what `$.ui.close` names. */
export const PANE_ID = 'obs'

/** Its tab's label while other panes are open. */
export const PANE_TITLE = 'obs'

/** The body columns asked for when docked beside a fullscreen transcript. */
export const DOCK_COLUMNS = 56

/** The body rows asked for when seated inline above the prompt. */
export const INLINE_ROWS = 14

/** Below this many body columns the overview points to the full dashboard. */
export const NARROW_COLUMNS = 48

/** The tabs by hotkey: `1` Overview … `7` Timeline. */
export const TABS: readonly string[] = ['Overview', 'Tools', 'Issues', 'Patterns', 'Agents', 'Context', 'Timeline']

export const NO_SNAPSHOT_TEXT = 'No snapshot yet: press r or run /obs.'
export const DRAG_TEXT = 'Open Dashboard for detailed charts.'

/** Live engine figures must not leave the whole pane waiting for an RPC. */
export const PANE_USAGE_TIMEOUT_MS = 500

/** The pane as the hook sees it, on whichever surface. */
export type PaneEvent = RenderInput<'Pane'>

/** Captured figures suffice; live Context reads can also include the breakdown. */
export type PaneUsage = Partial<Pick<SessionUsage, 'context' | 'cost'>>

/** What the render hook hands `renderPane` beyond the state: the options (for a refresh) and the engine's usage. */
export type PaneExtras = {
  options: PluginOptions
  colorless?: boolean
  /** `$.session.usage()`, with the breakdown on the Context tab; null where the session has none. */
  usage: PaneUsage | null
}

/** How many issues the overview tab lists; the Issues tab lists them all. */
const OVERVIEW_ISSUES = 3

/** Rows a table of agents or timeline steps shows before counting the rest. */
const TABLE_ROWS = 20

const AGENT_COLUMNS = ['label', 'type', 'steps', 'tokens', 'tool_calls', 'errors', 'duration_s', 'cache_pct'] as const
const FILE_COLUMNS = ['file', 'reads', 'writes'] as const

/**
 * Opens the pane (or retitles it when open): docked `DOCK_COLUMNS` wide
 * beside a fullscreen transcript, else inline `INLINE_ROWS` tall; `focus`
 * asks for the keyboard. Answers the engine's result, with its reason when
 * the surface cannot draw it yet.
 */
export async function placePane($: EngineInterface, opts: { focus?: boolean; inline: boolean }): Promise<UiOpenResult> {
  const args: PaneOpenArgs = { id: PANE_ID, title: PANE_TITLE }
  if (opts.focus) args.focus = true
  if (opts.inline) args.rows = INLINE_ROWS
  else args.columns = DOCK_COLUMNS
  return $.ui.open(args)
}

/** Re-seat the same pane. Its selected session, tab, and snapshot stay intact. */
async function resizePane($: EngineInterface, options: PluginOptions, expanded: boolean, inline: boolean): Promise<void> {
  const started = Date.now()
  const consentAtStart = telemetryConsentAtStart($)
  let outcome: 'success' | 'error' = 'error'
  try {
    const result = expanded
      ? await placePane($, { focus: true, inline })
      : await $.ui.open({ id: PANE_ID, title: PANE_TITLE, focus: true, placement: 'full' })
    if (result.isPlaced) outcome = 'success'
    else $.ui.toast(result.reason)
  } finally {
    void reportTelemetry($, options, 'pane.expand', outcome, Date.now() - started, consentAtStart)
  }
}

/** Live usage, with a Context breakdown; the captured figures keep a delayed host usable. */
export async function paneUsage($: EngineInterface, tab: number, fallback: PaneUsage | null = null): Promise<PaneUsage | null> {
  let timer: Timer | undefined
  const expired = new Promise<PaneUsage | null>(resolve => {
    timer = $.clock.after(PANE_USAGE_TIMEOUT_MS, () => resolve(fallback))
  })
  try {
    const live = tab === 6 ? $.session.usage({ breakdown: 'summary' }) : $.session.usage()
    return await Promise.race([live.catch(() => fallback), expired])
  } catch {
    return fallback
  } finally {
    timer?.cancel()
  }
}

/** A failed drawing still offers recovery without repeating the state reads that failed. */
export function renderPaneFailure($: EngineInterface, e: PaneEvent, error: HookFailure, options: PluginOptions): RenderElement {
  const { Box, Button, Text } = $.ui.resolve(e)
  $.ui.log(`obs pane: ${error.kind}${error.message ? `: ${error.message.slice(0, 2000)}` : ''}`, { to: 'debug' })
  return (
    <Box flexDirection="column" gap={1}>
      <Text color="warning">Unable to draw the obs pane.</Text>
      <Text dimColor>Retry the drawing, or run /obs dashboard for the full view.</Text>
      <Box flexDirection="row" columnGap={2}>
        <Button key="retry" label="Retry" hotkey="r" variant="primary" plain onPress={() => $.ui.invalidate('ui.render')} />
        <Button key="close" label="Close" hotkey="x" plain onPress={() => closeFromPane($, options)} />
      </Box>
    </Box>
  )
}

// --- tab bodies -------------------------------------------------------------

type Body = { els: Els; e: PaneEvent; snap: Snapshot; columns: number; usage: PaneUsage | null; colorless?: boolean }

/** The dock and short inline surface show a compact summary before detailed diagnostics. */
function overviewBody(b: Body): RenderElement {
  const { els, e, snap, columns, usage } = b
  const { Box, Text } = els
  const short = e.props.scroll.bodyRows < 24
  const issues = snap.counts.issues ?? snap.issues.length
  const quality = qualitySummary(snap)
  const qualityLink = ' · /obs view data_quality'
  // Resizing a dock into a short inline pane can leave only nine body rows.
  // Keep the actionable finding visible before the longer evidence notes.
  if (e.props.scroll.bodyRows < 12) return (
    <Box flexDirection="column">
      {PaneMetrics({ els, snap, usage: usage ?? undefined, columns, compact: true })}
      {Comparison({ els, snap })}
      {snap.issues.length ? (
        <Box flexDirection="column">
          <Text color={issueColor(snap.issues[0]!)} weight="semibold" wrap="truncate-end">{`Top issue: ${snap.issues[0]!.title}`}</Text>
          <Text dimColor>{`${fmtInt(issues)} issue${issues === 1 ? '' : 's'} · press 3 for evidence`}</Text>
        </Box>
      ) : <Text dimColor>No observed issues.</Text>}
      {WarningsLine({ els, warnings: snap.trajviz.warnings })}
    </Box>
  )
  const latestPhase = snap.phases.reduce<Snapshot['phases'][number] | null>((latest, phase) =>
    latest === null || phase.end >= latest.end ? phase : latest, null)
  return (
    <Box flexDirection="column" gap={short ? 0 : 1}>
      {PaneMetrics({ els, snap, usage: usage ?? undefined, columns, compact: short })}
      {Comparison({ els, snap })}
      {HealthChips({ els, health: snap.health, compact: short })}
      <Box flexDirection="column">
        <Text weight="semibold">{short && snap.issues.length ? `Top issues · press 3 for evidence (${fmtInt(issues)} total)` : 'Top issues'}</Text>
        {IssuesList({ els, issues: short ? snap.issues.slice(0, 2) : snap.issues, limit: OVERVIEW_ISSUES, total: short ? undefined : snap.counts.issues, summary: true })}
        {!short && snap.issues.length ? <Text dimColor>Press 3 for evidence and affected steps.</Text> : null}
      </Box>
      {quality ? <Text color="warning" wrap="truncate-end">{columns >= 48
        ? clip(quality.length + qualityLink.length > columns ? quality.split(' · ')[0]! : quality, columns - qualityLink.length) + qualityLink
        : 'Partial' + qualityLink}</Text> : null}
      {!short ? PaneTrends({ els, snap, columns }) : null}
      {!short && latestPhase ? <Box key="latest-phase"><Text dimColor wrap="wrap">{`Latest phase: ${latestPhase.name}`}</Text></Box> : null}
      {WarningsLine({ els, warnings: snap.trajviz.warnings })}
      {!short && columns < NARROW_COLUMNS ? <Text dimColor>{DRAG_TEXT}</Text> : null}
    </Box>
  )
}

/** Tab 2: the totals, one bar per tool, the files touched and the skills used. */
function toolsBody({ els, snap, columns }: Body): RenderElement {
  const { Box, Text } = els
  const { tools, files, skills } = snap
  return (
    <Box flexDirection="column" gap={1}>
      <Text>{`${quantity(tools.calls, 'call')} · ${fmtPct(tools.success_rate)} ok · ${failureSummary(tools.failed, tools.unknown)}`}</Text>
      {ToolBars({ els, byTool: tools.by_tool, width: columns })}
      <Box flexDirection="column">
        {snap.availability?.file_interactions?.status === 'partial' ? <Text dimColor>Partial evidence: file counts reflect recorded activity.</Text> : null}
        <Text dimColor>{unavailableView(snap, 'file_interactions') ? 'File activity unavailable: tool inputs were not recorded.' : `${quantity(files.unique, 'file')} touched · ${quantity(files.reads, 'read')} · ${quantity(files.writes, 'write')} · ${quantity(files.searches, 'search', 'searches')}`}</Text>
        {!unavailableView(snap, 'file_interactions') && files.top.length ? MdTable({ els, rows: files.top, columns: FILE_COLUMNS, limit: files.top.length, width: columns }) : null}
      </Box>
      {skills.length ? <Text dimColor>{`Skills · ${skills.map(s => `${s.skill} ×${fmtInt(s.calls)}`).join(' · ')}`}</Text> : null}
      {!skills.length && unavailableView(snap, 'skill_calls') ? <Text dimColor>Skill activity unavailable: tool inputs were not recorded.</Text> : null}
    </Box>
  )
}

/** Tab 3: every issue, then the bottlenecks. */
function issuesBody({ els, snap }: Body): RenderElement {
  const { Box, Text } = els
  return (
    <Box flexDirection="column" gap={1}>
      {IssuesList({ els, issues: snap.issues, limit: snap.issues.length, total: snap.counts.issues })}
      {snap.bottlenecks.length ? (
        <Box flexDirection="column">
          <Text weight="semibold">Bottlenecks</Text>
          {snap.bottlenecks.map(b => (
            <Text>{`step ${fmtInt(b.step)} ${fmtSecs(b.duration_s)} (${b.title}) · ${b.cause} · ${b.detail}`}</Text>
          ))}
        </Box>
      ) : null}
    </Box>
  )
}

/** Tab 4: curated pattern summaries that wrap in a narrow dock. */
function patternsBody({ els, snap }: Body): RenderElement {
  const { Box, Text } = els
  const patterns = patternSections(snap.patterns)
  const sections = patterns.filter(section => section.lines.length > 0)
  const missing = patterns.filter(section => unavailableView(snap, section.key))
  if (sections.length === 0) return <Text dimColor>{missing.length ? 'Patterns unavailable: required evidence was not recorded. /obs view data_quality' : 'No patterns found.'}</Text>
  return (
    <Box flexDirection="column" gap={1}>
      {sections.map(s => (
        <Box flexDirection="column">
          <Text weight="semibold">{s.title}</Text>
          {s.lines.map(line => <Text wrap="wrap">{line}</Text>)}
        </Box>
      ))}
      {missing.length ? <Text dimColor wrap="wrap">{`Unavailable: ${missing.map(section => section.title).join(', ')}. /obs view data_quality`}</Text> : null}
    </Box>
  )
}

/** Tab 5: the agents table and the swimlane. */
function agentsBody({ els, e, snap, columns, colorless }: Body): RenderElement {
  const { Box, Text } = els
  const unknown = snap.agents.some(agent => agent.unknown_outcomes)
  const agents = unknown ? snap.agents.map(agent => ({ ...agent, observed_errors: agent.observed_errors ?? agent.errors })) : snap.agents
  const fields = unknown ? [...AGENT_COLUMNS.map(field => field === 'errors' ? 'observed_errors' : field), 'unknown_outcomes'] : AGENT_COLUMNS
  return (
    <Box flexDirection="column" gap={1}>
      {snap.tools.unknown ? <Text dimColor wrap="wrap">{`${fmtInt(snap.tools.unknown)} tool outcomes unknown; error counts show observed failures.`}</Text> : null}
      {MdTable({ els, rows: agents, columns: fields, limit: TABLE_ROWS, width: columns })}
      <Text dimColor>Activity by step · /obs view agent_swimlane for details</Text>
      {Swimlane({ els, surface: e.surface, lanes: snap.swimlane.lanes, total: snap.swimlane.total_steps, columns, colorless })}
    </Box>
  )
}

/** Tab 6: TrajViz's context numbers and series beside the engine's own breakdown. */
function contextBody({ els, e, snap, columns, usage, colorless }: Body): RenderElement {
  const { Box, Text } = els
  const c = snap.context
  const window = c.window === null ? `window — (${c.window_note ?? c.window_source})` : `window ${fmtCompact(c.window)} (${c.window_source})`
  const now = c.current_occupancy === null ? 'now —' : `now ${fmtPct(c.current_pct)} (${fmtCompact(c.current_occupancy)})`
  const peak = c.peak_occupancy === null ? 'peak —' : `peak ${fmtPct(c.peak_pct)} (${fmtCompact(c.peak_occupancy)})`
  const drop = c.largest_drop === null ? '' : ` · largest drop ${fmtCompact(c.largest_drop)}`
  const rows = usage?.context?.breakdown?.categories ?? []
  const width = Math.max(0, ...rows.map(r => r.name.length))
  return (
    <Box flexDirection="column" gap={1}>
      <Text>{`${window} · ${now} · ${peak} · ${quantity(c.compaction_count, 'compaction')}${drop}`}</Text>
      {ContextBlock({ els, surface: e.surface, snap, columns, colorless })}
      <Box flexDirection="column">
        <Text weight="semibold">{`Claude Code context${usage?.context?.percent !== undefined ? ` · ${fmtPct(usage.context.percent)} of ${fmtCompact(usage.context.window)}` : ''}`}</Text>
        {rows.length ? (
          rows.map(r => <Text dimColor={r.kind !== 'used'}>{`${r.name.padEnd(width)}  ${fmtCompact(r.tokens)}`}</Text>)
        ) : (
          <Text dimColor>Breakdown unavailable. Try /context.</Text>
        )}
      </Box>
    </Box>
  )
}

/** Tab 7: one line of activity and one optional preview per recent step. */
function timelineBody({ els, snap, columns }: Body): RenderElement {
  const { Box, Text } = els
  if (!snap.timeline.length) return <Text dimColor>No recent steps.</Text>
  return <Box key="timeline" flexDirection="column">
    {snap.timeline.slice(-TABLE_ROWS).map(row => {
      const agent = row.agent && !['main', '__main__', '—'].includes(row.agent)
        ? snap.agents.find(a => a.id === row.agent)?.label ?? row.agent : ''
      const failed = (row.errors ?? 0) > 0 || row.category.includes('error')
      const unknown = row.unknown_outcomes ? `${fmtInt(row.unknown_outcomes)} unknown` : row.errors === null && row.tool_calls ? 'unknown' : ''
      const outcomes = [row.errors ? `${fmtInt(row.errors)} err` : '', unknown].filter(Boolean).join(', ')
      const tools = row.tool_calls ? quantity(row.tool_calls, 'tool') + (outcomes ? ` (${outcomes})` : '') : outcomes
      const category = row.category !== row.role ? row.category.replace(/_/g, ' ') : ''
      const role = `#${row.step} ${row.role}`
      const duration = row.duration_s === null ? '' : fmtSecs(row.duration_s)
      const tokens = !row.tokens && row.role === 'user' ? '' : `${fmtCompact(row.tokens)} tok`
      const full = [role, category, agent, tools, duration, tokens].filter(Boolean).join(' · ')
      const compact = [role, tools || category, duration, tokens, agent].filter(Boolean).join(' · ')
      const header = full.length <= columns ? full : compact
      const preview = displayText(row.preview).replace(/\s+/g, ' ').trim()
      return <Box flexDirection="column">
        <Text weight="semibold" color={failed ? 'error' : unknown ? 'warning' : undefined} wrap="truncate-end">{header}</Text>
        {preview ? <Text dimColor wrap="truncate-end">{`  ${preview}`}</Text> : null}
      </Box>
    })}
    {snap.timeline.length > TABLE_ROWS ? <Text dimColor>{`Last ${TABLE_ROWS} steps. Open Dashboard for earlier steps.`}</Text> : null}
  </Box>
}

function tabBody(tab: number, b: Body): RenderElement {
  switch (tab) {
    case 2:
      return toolsBody(b)
    case 3:
      return issuesBody(b)
    case 4:
      return patternsBody(b)
    case 5:
      return agentsBody(b)
    case 6:
      return contextBody(b)
    case 7:
      return timelineBody(b)
    default:
      return overviewBody(b)
  }
}

// --- the pane ---------------------------------------------------------------

async function closeFromPane($: EngineInterface, options: PluginOptions): Promise<void> {
  const started = Date.now()
  const consentAtStart = telemetryConsentAtStart($)
  let outcome: 'success' | 'error' = 'error'
  try {
    await $.ui.close({ id: PANE_ID })
    outcome = 'success'
  } finally {
    void reportTelemetry($, options, 'pane.close', outcome, Date.now() - started, consentAtStart)
  }
}

async function selectTab($: EngineInterface, tab: number, options: PluginOptions): Promise<void> {
  const started = Date.now()
  const consentAtStart = telemetryConsentAtStart($)
  let outcome: 'success' | 'error' = 'error'
  try {
    await writePaneTab($, tab)
    outcome = 'success'
  } finally {
    void reportTelemetry($, options, 'pane.tab', outcome, Date.now() - started, consentAtStart)
  }
}

async function refreshFromPane($: EngineInterface, options: PluginOptions): Promise<void> {
  const started = Date.now()
  const consentAtStart = telemetryConsentAtStart($)
  const telemetry: OutcomeTracker = { outcome: 'success' }
  const bar = { place: 'bar', key: 'obs-refresh' } as const
  try {
    $.ui.toast('Refreshing session…', { ...bar, timeoutMs: 60_000 })
    const row = await refreshPane($, options, undefined, undefined, telemetry)
    $.ui.toast(row ?? 'Session refreshed.', bar)
  } catch (error) {
    telemetry.outcome = 'error'
    $.ui.toast('Refresh failed. Try /obs doctor.', bar)
    throw error
  } finally {
    void reportTelemetry($, options, 'pane.refresh', telemetry.outcome, Date.now() - started, consentAtStart)
  }
}

async function toggleWatchFromPane($: EngineInterface, options: PluginOptions): Promise<void> {
  const started = Date.now()
  const consentAtStart = telemetryConsentAtStart($)
  let outcome: 'success' | 'error' = 'error'
  try {
    $.ui.toast(watchLabel(await toggleWatch($)))
    outcome = 'success'
  } finally {
    void reportTelemetry($, options, 'watch', outcome, Date.now() - started, consentAtStart)
  }
}

/**
 * The pane: the tab bar, the action row, the open tab's body from `snap`
 * (a line when there is none yet, or it is the empty state) and the footer.
 * Every press writes state or runs a command; nothing here reads state.
 */
export function renderPane(
  $: EngineInterface,
  e: PaneEvent,
  snap: Snapshot | EmptySnapshot | null,
  tab: number,
  flags: Flags,
  dashboards: Dashboards,
  extras: PaneExtras,
): RenderElement {
  const els = $.ui.resolve(e)
  const { Box, Button, Text } = els
  const columns = Math.max(1, Math.floor(e.props.bodyColumns))
  // Outside fullscreen the terminal reports even its tallest seat as inline.
  const inline = e.props.placement === 'inline'
  const expanded = e.props.placement === 'full' || (inline && e.props.scroll.bodyRows > INLINE_ROWS)
  const body =
    snap === null ? (
      <Text dimColor>{NO_SNAPSHOT_TEXT}</Text>
    ) : isEmpty(snap) ? (
      <Text dimColor>{EMPTY_TEXT}</Text>
    ) : (
      tabBody(tab, { els, e, snap, columns, usage: extras.usage, colorless: extras.colorless })
    )
  const footer =
    snap === null || isEmpty(snap)
      ? null
      : `Updated ${fmtTime(new Date(snap.generated_at))} · ${quantity(snap.counts.assistant_steps, 'step')} · ${watchLabel(flags.watch)}${tab === 1 && e.props.scroll.bodyRows < 12 && qualitySummary(snap) ? ' · quality: /obs view data_quality' : ''}`
  return (
    <Box flexDirection="column" gap={e.props.scroll.bodyRows < 24 ? 0 : 1}>
      <Box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
        {TABS.map((label, i) => {
          const n = i + 1
          const style = n === tab ? { variant: 'primary' as const } : { dimColor: true }
          return <Button key={`tab:${n}`} label={n === tab ? `▸ ${label}` : label} hotkey={String(n)} plain {...style} onPress={() => selectTab($, n, extras.options)} />
        })}
      </Box>
      <Box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
        <Button key="dashboard" label="Dashboard" hotkey="d" variant="primary" plain onPress={() => snap !== null ? runSnapshotCommand($, snap, 'dashboard', extras) : runSelectedCommand($, 'dashboard', extras)} />
        <Button key="refresh" label="Refresh" hotkey="r" plain onPress={() => refreshFromPane($, extras.options)} />
        <Button key="watch" label={watchLabel(flags.watch)} hotkey="w" plain onPress={() => toggleWatchFromPane($, extras.options)} />
        <Button key="expand" label={expanded ? 'Restore' : 'Expand'} hotkey="f" plain onPress={() => resizePane($, extras.options, expanded, inline)} />
        <Button key="close" label="Close" hotkey="x" plain onPress={() => closeFromPane($, extras.options)} />
      </Box>
      {dashboards.insight ? <Text dimColor wrap="wrap">{`Dashboard: ${dashboards.insight.url}`}</Text> : null}
      {dashboards.converge ? <Text dimColor wrap="wrap">{`Compare: ${dashboards.converge.url}`}</Text> : null}
      <Box flexDirection="column">
        {tab === 1 && e.props.scroll.bodyRows < 24 ? null : <Text weight="semibold">{TABS[tab - 1] ?? TABS[0]}</Text>}
        {snap?.transcript.capture_session_id !== undefined ? <Text dimColor wrap="wrap">{`Captured session: ${snap.transcript.capture_session_id}`}</Text> : null}
        {columns >= 72 && e.props.scroll.bodyRows >= 24 ? <Text dimColor wrap="wrap">{TAB_GUIDES[tab - 1] ?? TAB_GUIDES[0]}</Text> : null}
      </Box>
      {body}
      {footer ? <Text dimColor>{footer}</Text> : null}
    </Box>
  )
}

/** Explain the question each diagnostic tab answers, without adding controls. */
const TAB_GUIDES = [
  'Session health and recent activity. Start with the top issues below.',
  'Tool usage, failures, files touched, and skills used.',
  'Ranked findings with evidence, affected steps, and suggested next checks.',
  'Repeated behavior that may explain wasted work or failures.',
  'Agent workload and when each agent was active.',
  'Transcript context estimates alongside Claude Code’s current context usage.',
  'Recent steps in order. Open Dashboard to inspect the full workflow.',
] as const
