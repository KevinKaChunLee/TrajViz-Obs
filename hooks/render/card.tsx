// The overview card: `/obs`'s CommandOutput row drawn from its own snapshot.
// `renderCard` is a function declaration taking `$` (validate follows `$`
// across an import only into one); it reads nothing from state, the hook in
// register.tsx hands it the snapshot the row's provenance line names. The
// Wide surfaces show the full charts; narrower surfaces lead with actions,
// compact metrics and ranked issue titles, with details in the pane/dashboard.
import type { EngineInterface, PluginOptions, RenderElement, RenderInput, SessionUsage } from 'claude-code'
import type { Snapshot } from '../../types'
import { runSnapshotCommand } from '../lib/actions'
import { sessionOptions } from '../lib/args'
import { fmtInt, fmtSecs } from '../lib/format'
import {
  DimLine,
  Comparison,
  DataQualityNote,
  HealthChips,
  IssuesList,
  KpiRow,
  Swimlane,
  ToolBars,
  WarningsLine,
  seriesOf,
} from './widgets'

/** The row as the hook sees it, on whichever surface. */
export type CardEvent = RenderInput<'CommandOutput'>

export type CardOptions = {
  colorless?: boolean
  savedLabel?: string
  /** The plugin configuration captured by the render hook for its actions. */
  options: PluginOptions
  /** Whether the button row is drawn (where a press can land); else the dim line of `/obs` forms. */
  showButtons: boolean
  /** The viewport's columns, what the card is sized to. */
  columns: number
  /** The engine's usage for the live context fill and the cost; null where it has none. */
  usage: Snapshot['engine_usage'] | null
}

/** The columns assumed while no surface has measured. */
export const DEFAULT_COLUMNS = 80

/** From here the full layout: the series side by side and the swimlane. */
export const FULL_COLUMNS = 100

/** The button row, in order: each key is the `/obs` subcommand its press runs. */
export const BUTTONS: readonly { key: string; label: string }[] = [
  { key: 'dashboard', label: 'Dashboard' },
  { key: 'pane', label: 'Live pane' },
  { key: 'json', label: 'Export JSON' },
  { key: 'fixes', label: 'AI fixes' },
  { key: 'analyze', label: 'AI analyze' },
]

/** How many issues the full and compact cards list. */
const ISSUES_SHOWN = 5
const ISSUES_SHOWN_MINIMAL = 3

/** The cells between two series drawn side by side. */
const SERIES_GAP = 2

/** The viewport's columns, `DEFAULT_COLUMNS` while unmeasured. */
export function cardColumns(e: CardEvent): number {
  const c = e.viewport?.columns
  return c !== undefined && Number.isFinite(c) && c > 0 ? Math.floor(c) : DEFAULT_COLUMNS
}

/** Whether a button can be pressed where the row draws: the terminal's fullscreen layout, or any other surface. */
export function showsButtons(e: CardEvent): boolean {
  return e.surface !== 'terminal' || e.viewport?.isFullscreen === true
}

/** The engine's usage, null where the session has none to report. */
export async function sessionUsage($: EngineInterface): Promise<SessionUsage | null> {
  try {
    return await $.session.usage()
  } catch {
    return null
  }
}

/** The first line of the row's text, the provenance line, without its warnings (drawn in colour below). */
function provenance(text: string): string {
  const first = text.split('\n')[0] ?? ''
  const cut = first.indexOf(' · warnings:')
  return cut >= 0 ? first.slice(0, cut) : first
}

function evidenceHint(snap: Snapshot, saved: boolean): string {
  if (!saved) return 'Run /obs issues for evidence and affected steps.'
  const target = sessionOptions(snap.transcript.path, snap.transcript.capture_session_id)
  // A sanitized or split command could select a different file or capture.
  if (/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(target)) return 'Pin this saved session to inspect the evidence in Issues.'
  return `Evidence · /obs issues ${target}`
}

/**
 * The card: the provenance line with the snapshot's compute time, health
 * chips, the KPIs, the series (from 100 columns), tool bars, the phase
 * ribbon, the swimlane (from 100), the top issues, the bottlenecks, the
 * load warnings, and the button row or the dim line of `/obs` forms.
 */
export function renderCard($: EngineInterface, e: CardEvent, snap: Snapshot, opts: CardOptions): RenderElement {
  const els = $.ui.resolve(e)
  const { Box, Button, Text } = els
  const { usage, showButtons, colorless } = opts
  const surface = e.surface
  const full = opts.columns >= FULL_COLUMNS
  // The terminal measures the whole viewport, including the command result gutter.
  const columns = Math.max(1, opts.columns - (surface === 'terminal' ? 6 : 0))
  const plotWidth = Math.floor((columns - 2 * SERIES_GAP) / 3)
  const saved = opts.savedLabel !== undefined
  const series = full ? seriesOf({ els, surface, snap, columns: plotWidth, colorless }) : []
  const bottlenecks = snap.bottlenecks.map(b => `step ${fmtInt(b.step)} ${fmtSecs(b.duration_s)} (${b.title})`).join(' · ')
  return (
    <Box flexDirection="column" gap={1}>
      {saved ? <Text color="warning">{opts.savedLabel}</Text> : null}
      <Text dimColor>{`${provenance(e.props.text)} · computed in ${fmtInt(snap.duration_ms)} ms`}</Text>
      {showButtons ? (
        <Box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
          {BUTTONS.map(b => (
            <Button key={b.key} label={saved && b.key === 'pane' ? 'Pin in pane' : b.label} {...(b.key === 'dashboard' ? { variant: 'primary' as const } : {})} onPress={() => runSnapshotCommand($, snap, b.key, { options: opts.options, presentation: { columns, isFullscreen: e.viewport?.isFullscreen === true } })} />
          ))}
        </Box>
      ) : (
        DimLine({ els, text: saved ? 'Use /obs pane --session with the same selection to pin this view.' : BUTTONS.map(b => `/obs ${b.key}`).join(' · ') })
      )}
      {HealthChips({ els, health: snap.health })}
      {KpiRow({ els, snap, usage: usage ?? undefined, columns, summary: !full })}
      {Comparison({ els, snap })}
      {DataQualityNote({ els, snap })}
      <Box flexDirection="column">
        <Text weight="semibold">Top issues</Text>
        {IssuesList({ els, issues: snap.issues, limit: full ? ISSUES_SHOWN : ISSUES_SHOWN_MINIMAL, total: snap.counts.issues, summary: !full, live: !saved })}
        {!full && snap.issues.length ? <Text dimColor wrap="wrap">{evidenceHint(snap, saved)}</Text> : null}
      </Box>
      {WarningsLine({ els, warnings: snap.trajviz.warnings })}
      {full ? (
        <Box key="charts" flexDirection="row" flexWrap="wrap" columnGap={SERIES_GAP} rowGap={1} mono>
          {series.map(chart => <Box width={plotWidth} flexShrink={0} flexDirection="column">{chart}</Box>)}
        </Box>
      ) : null}
      {full ? ToolBars({ els, byTool: snap.tools.by_tool, width: columns }) : null}
      {full ? Swimlane({ els, surface, phases: snap.phases, lanes: snap.swimlane.lanes, total: snap.swimlane.total_steps, columns, colorless }) : null}
      {bottlenecks ? <Text dimColor>{`Bottlenecks: ${bottlenecks}`}</Text> : null}
    </Box>
  )
}
