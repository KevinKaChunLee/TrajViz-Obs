// The widgets the overview card and the pane tabs are built from: pure
// functions from the surface's element table (`els = $.ui.resolve(e)`) and
// the snapshot's data to a plain-data tree. None takes `$`, so nothing here
// is a hook or a state reader. A Raster is drawn only on the terminal (the
// one surface whose table has it); elsewhere the same series is block-glyph
// text. Colours are theme keys where a theme has one (status, dim), and raw
// RGB where a Raster's cells need numbers, with the same RGB as `#rrggbb`
// on the Text beside it.
import type { ElementTable, RenderElement, RenderSurface, ThemeKey } from 'claude-code'
import type { HealthRow, Issue, Phase, Segment, Snapshot, Tokens, ToolRow } from '../../types'
import { clip, failureSummary, fmtCompact, fmtInt, fmtPct, fmtSecs, qualitySummary, quantity, stepsText, sumMeasured } from '../lib/format'
import { bar, sparkline } from '../lib/sparkline'
import { sparklineRaster, stackedRaster, swimlaneRaster } from '../lib/raster'

/** The element table of whichever surface draws: the constructors every surface carries, `Raster` only on the terminal's. */
export type Els = ElementTable

/** The Raster constructor when `surface` is the terminal and the table has it; null elsewhere. */
function rasterOf(els: Els, surface: RenderSurface, colorless?: boolean): ElementTable<'terminal'>['Raster'] | null {
  return !colorless && surface === 'terminal' && 'Raster' in els ? els.Raster : null
}

/** `0xRRGGBB` as the `#rrggbb` a Text's `color` takes. */
export const hex = (rgb: number): string => `#${(rgb & 0xffffff).toString(16).padStart(6, '0')}`

// Only Raster requires RGB. These mid-tones contrast with both light and dark
// backgrounds. The corresponding text legend must use the exact same colors.
const FRESH = 0x3779db
const CACHE_READ = 0x12865d
const CACHE_WRITE = 0xc65e28
const OUTPUT = 0x9654dd
const SECONDS = 0xad760e
const OCCUPANCY = 0xc64786
export const LANE_COLORS: readonly number[] = [FRESH, SECONDS, CACHE_READ, OUTPUT, OCCUPANCY, CACHE_WRITE]
const LANE_KEYS: readonly ThemeKey[] = ['permission', 'warning', 'success', 'merged', 'claude', 'ide']

/** The theme key of a health status: `good`/`ok` → success, `warn` → warning, `bad`/`error` → error; undefined for anything else. */
export function statusColor(status: string): ThemeKey | undefined {
  switch (status.toLowerCase()) {
    case 'ok':
    case 'good':
    case 'pass':
      return 'success'
    case 'warn':
    case 'warning':
      return 'warning'
    case 'bad':
    case 'error':
    case 'fail':
    case 'critical':
      return 'error'
    default:
      return undefined
  }
}

/** Cache reads over every input token (fresh, cache read and cache write), in 0–100; null with no input at all. */
export function cacheEfficiency(t: Tokens): number | null {
  const all = sumMeasured([t.input, t.cache_read, t.cache_write])
  return all !== null && all > 0 && t.cache_read !== null ? (t.cache_read / all) * 100 : null
}

/** The Raster's limits: 1 to 512 columns, 1 to 256 rows. */
const rasterColumns = (n: number): number => Math.max(1, Math.min(512, Math.floor(n)))
const rasterRows = (n: number): number => Math.max(1, Math.min(256, Math.floor(n)))

// --- health -----------------------------------------------------------------

/** One chip per health row, `● metric label`, in the status colour. */
export function HealthChips({ els, health, compact = false }: { els: Els; health: HealthRow[]; compact?: boolean }): RenderElement {
  const { Box, Text } = els
  return (
    <Box key="health" flexDirection="row" flexWrap="wrap" columnGap={compact ? 1 : 2} rowGap={0}>
      {health.map(row => {
        const unavailable = row.status === 'unavailable'
        const label = unavailable ? 'unavailable' : row.label
        const unknown = unavailable || /^(?:n\/a|unknown|\?|—)$/i.test(label.trim())
        const metric = row.metric.replace(/_/g, ' ')
        const name = compact ? metric.replace(/cache efficiency/i, 'Cache').replace(/tool success/i, 'Tools').replace(/throughput/i, 'Speed') : metric
        const color = unknown ? undefined : statusColor(row.status)
        const status = unknown || compact || label === row.status ? '' : ` · ${row.status}`
        const mark = unknown ? '○' : !compact ? '●' : color === 'success' ? '✓' : color === 'error' ? '×' : color === 'warning' ? '!' : '●'
        return <Text color={color} dimColor={unknown} weight="semibold">
          {`${mark} ${name} ${label}${status}`}
        </Text>
      })}
    </Box>
  )
}

/** Coverage belongs beside the figures it qualifies; the full view retains every reason. */
export function DataQualityNote({ els, snap }: { els: Els; snap: Snapshot }): RenderElement | null {
  const { Box, Text } = els
  const summary = qualitySummary(snap)
  if (!summary) return null
  return <Box key="data-quality" flexDirection="column">
    <Text dimColor wrap="wrap">{summary}</Text>
    <Text dimColor wrap="wrap">Unknown values use ? / — / ·. /obs view data_quality</Text>
  </Box>
}

// --- KPIs -------------------------------------------------------------------

type Kpi = { label: string; value: string; sub?: string }

/** The KPI tiles: steps, prompts, agents, tokens, cache efficiency, tools, wall clock, cost and the live context fill. */
function kpis(snap: Snapshot, usage?: Snapshot['engine_usage']): Kpi[] {
  const { counts, tokens, tools, timing, context } = snap
  const cacheHealth = snap.health.find(row => /cache[\s_]*efficien/i.test(row.metric))
  const out: Kpi[] = [
    { label: 'Steps', value: fmtInt(counts.assistant_steps), sub: quantity(counts.prompts, 'prompt') },
    { label: 'Agents', value: fmtInt(counts.agents), sub: quantity(counts.compactions, 'compaction') },
    { label: 'Tokens', value: fmtCompact(tokens.total), sub: `${fmtCompact(tokens.input)} fresh · ${fmtCompact(tokens.cache_read)} cache · ${fmtCompact(tokens.output)} out` },
    { label: cacheHealth ? 'Cache Efficiency' : 'Cache read', value: cacheHealth ? cacheHealth.status === 'unavailable' ? 'unavailable' : cacheHealth.label : fmtPct(cacheEfficiency(tokens)), sub: `${fmtCompact(tokens.cache_write)} written` },
    { label: 'Tools', value: fmtInt(tools.calls), sub: `${fmtPct(tools.success_rate)} ok · ${failureSummary(tools.failed, tools.unknown)}` },
    { label: 'Wall clock', value: timing.wall_clock_fmt ?? fmtSecs(timing.wall_clock_s), sub: `avg ${fmtSecs(timing.avg_step_s)} · p95 ${fmtSecs(timing.p95_step_s)}` },
  ]
  if (usage?.cost) out.push({ label: 'Cost', value: `$${usage.cost.usd.toFixed(2)}` })
  const live = usage?.context?.percent
  const fill = live !== undefined ? fmtPct(live) : context.window === null ? '?' : fmtPct(context.current_pct)
  const sub = context.window === null ? (context.window_note ?? 'window unknown') : `peak ${fmtPct(context.peak_pct)} of ${fmtCompact(context.window)}`
  out.push({ label: 'Context', value: fill, sub })
  return out
}

/** The cells between two tiles on a row. */
const TILE_GAP = 3

/** A tile's width in cells: its widest line. */
const tileWidth = (k: Kpi): number => Math.max(k.label.length, k.value.length, k.sub?.length ?? 0)

/**
 * Packs the tiles into rows by their measured widths: a tile joins the row
 * while the row's tiles plus `TILE_GAP` between each pair stay within
 * `columns`; a tile wider than `columns` has a row of its own.
 */
function packTiles(items: Kpi[], columns: number): Kpi[][] {
  const rows: Kpi[][] = []
  let row: Kpi[] = []
  let used = 0
  for (const k of items) {
    const w = tileWidth(k)
    const next = row.length === 0 ? w : used + TILE_GAP + w
    if (row.length > 0 && next > columns) {
      rows.push(row)
      row = []
      used = w
    } else {
      used = next
    }
    row.push(k)
  }
  if (row.length > 0) rows.push(row)
  return rows
}

/**
 * The KPIs by the breakpoints: from 72 columns tiles (a dim label over the
 * value over a dim sub), packed into as few rows as their measured widths
 * fit in `columns` (one row where the width allows, two or three on the
 * narrower terminals); below 72, each value and its dim detail on separate lines. The
 * tiles sit under a Box keyed `kpis`, one row Box each.
 */
export function KpiRow({ els, snap, usage, columns, summary = false }: { els: Els; snap: Snapshot; usage?: Snapshot['engine_usage']; columns: number; summary?: boolean }): RenderElement {
  const { Box, Text } = els
  const items = kpis(snap, usage)
  if (summary) return (
    <Box key="kpis-summary" flexDirection="column">
      <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
        {items.map(k => (
          <Box flexDirection="row" gap={1}>
            <Text dimColor>{k.label === 'Cache Efficiency' ? 'Cache' : k.label === 'Wall clock' ? 'Elapsed' : k.label}</Text>
            <Text weight="semibold">{k.value}</Text>
          </Box>
        ))}
      </Box>
      <Text dimColor wrap="wrap">{`${quantity(snap.counts.prompts, 'prompt')} · ${quantity(snap.counts.compactions, 'compaction')} · p95 ${fmtSecs(snap.timing.p95_step_s)}`}</Text>
    </Box>
  )
  if (columns < 72) {
    return (
      <Box key="kpis-compact" flexDirection="column" gap={1}>
        {items.map(k => (
          <Box flexDirection="column">
            <Text weight="semibold" wrap="wrap">{`${k.label}  ${k.value}`}</Text>
            {k.sub ? <Text dimColor wrap="wrap">{k.sub}</Text> : null}
          </Box>
        ))}
      </Box>
    )
  }
  return (
    <Box key="kpis" flexDirection="column" gap={1}>
      {packTiles(items, columns).map(row => (
        <Box flexDirection="row" gap={TILE_GAP}>
          {row.map(k => (
            <Box flexDirection="column">
              <Text dimColor>{k.label}</Text>
              <Text weight="semibold">{k.value}</Text>
              {k.sub ? <Text dimColor>{k.sub}</Text> : null}
            </Box>
          ))}
        </Box>
      ))}
    </Box>
  )
}

/** Stable label/value columns for the pane, without the card's variable-width tiles. */
export function PaneMetrics({ els, snap, usage, columns, compact = false }: {
  els: Els; snap: Snapshot; usage?: Snapshot['engine_usage']; columns: number; compact?: boolean
}): RenderElement {
  const { Box, Text } = els
  const metrics = kpis(snap, usage)
  const cacheLabel = metrics.some(k => k.label === 'Cache Efficiency') ? 'Cache Efficiency' : 'Cache read'
  const named = (label: string): Kpi => metrics.find(k => k.label === label) ?? { label, value: '?' }
  const order = compact ? ['Steps', 'Tools', 'Context', 'Cost'] : ['Steps', 'Tools', 'Tokens', 'Cost', 'Context', cacheLabel, 'Agents', 'Wall clock']
  const items = order.filter(label => label !== 'Cost' || usage?.cost).map(label => {
    const k = named(label)
    if (label === 'Cache Efficiency') return { label: 'Cache', value: k.value }
    return { label: label === 'Wall clock' ? 'Elapsed' : label, value: k.value }
  })
  const width = Math.max(1, Math.floor(columns))
  const labelWidth = Math.max(7, ...items.map(k => k.label.length))
  const pairWidth = Math.floor((width - 2) / 2)
  const across = width >= 40 && items.every(k => labelWidth + 1 + k.value.length <= pairWidth) ? 2 : 1
  const cellWidth = across === 2 ? pairWidth : width
  const rows = Array.from({ length: Math.ceil(items.length / across) }, (_, i) => items.slice(i * across, (i + 1) * across))
  const labelCells = Math.min(labelWidth, Math.max(1, cellWidth - 2))
  const valueCells = Math.max(1, cellWidth - labelCells - 1)
  const prompts = quantity(snap.counts.prompts, 'prompt')
  const compactions = quantity(snap.counts.compactions, 'compaction')
  return (
    <Box key="pane-metrics" flexDirection="column">
      <Box key="pane-metric-rows" flexDirection="column">
        {rows.map(row => (
          <Box flexDirection="row" columnGap={2}>
            {row.map(k => (
              <Box width={cellWidth} flexShrink={0} flexDirection="row" columnGap={1}>
                <Box width={labelCells} flexShrink={0}><Text dimColor wrap="wrap">{k.label}</Text></Box>
                <Box width={valueCells} flexShrink={0}><Text weight="semibold" wrap="wrap">{k.value}</Text></Box>
              </Box>
            ))}
          </Box>
        ))}
      </Box>
      {compact ? (
        <Text dimColor wrap="wrap">{`Tokens ${named('Tokens').value} · ${cacheLabel === 'Cache read' ? cacheLabel : 'Cache'} ${named(cacheLabel).value} · Agents ${named('Agents').value} · Elapsed ${named('Wall clock').value}`}</Text>
      ) : (
        <Text dimColor wrap="wrap">{`${prompts} · ${compactions} · ${fmtPct(snap.tools.success_rate)} tool success · p95 ${fmtSecs(snap.timing.p95_step_s)}`}</Text>
      )}
      {!compact && columns >= 72 ? <Text dimColor wrap="wrap">{`Token split: ${fmtCompact(snap.tokens.input)} fresh · ${fmtCompact(snap.tokens.cache_read)} cached · ${fmtCompact(snap.tokens.cache_write)} written · ${fmtCompact(snap.tokens.output)} out`}</Text> : null}
    </Box>
  )
}

/** Three small, labeled trends for the pane; detailed charts remain in diagnostic views. */
export function PaneTrends({ els, snap, columns }: { els: Els; snap: Snapshot; columns: number }): RenderElement {
  const { Box, Text } = els
  const t = snap.series.tokens
  const stacks = [t.fresh, t.cache_read, t.cache_write, t.output]
  const tokens = Array.from({ length: Math.max(0, ...stacks.map(s => s.length)) }, (_, i) => sumMeasured(stacks.map(s => s[i])))
  const window = snap.context.window
  const percent = window !== null && Number.isFinite(window) && window > 0
  const context = percent ? snap.series.context.occupancy.map(v => v === null ? null : v * 100 / window) : snap.series.context.occupancy
  const trends = [
    { key: 'tokens', label: 'Tokens/step', values: tokens, color: 'success', format: (n: number) => fmtCompact(n) },
    { key: 'durations', label: 'Step time', values: snap.series.durations.seconds, color: 'warning', format: (n: number) => fmtSecs(n) },
    { key: 'context', label: 'Context est.', values: context, color: 'permission', format: (n: number) => percent ? fmtPct(n) : `${fmtCompact(n)} tok` },
  ].map(trend => {
    let max: number | null = null
    for (const v of trend.values) if (v !== null && Number.isFinite(v)) max = Math.max(max ?? 0, v)
    return { ...trend, max, summary: max === null ? 'n/a' : `max ${trend.format(max)}` }
  })
  const labelWidth = Math.max(...trends.map(t => t.label.length))
  const statWidth = Math.max(...trends.map(t => t.summary.length))
  const plotWidth = Math.min(40, Math.floor(columns) - labelWidth - statWidth - 2)
  return (
    <Box key="pane-trends" flexDirection="column">
      <Text dimColor>Trends · earlier → later</Text>
      {trends.map(trend => {
        const expanded = trend.values.length > 0 && trend.values.length < plotWidth
          ? Array.from({ length: plotWidth }, (_, i) => trend.values[Math.min(trend.values.length - 1, Math.floor(i * trend.values.length / plotWidth))] ?? null)
          : trend.values
        const line = sparkline(expanded, plotWidth)
        return (
          <Box key={`trend:${trend.key}`} flexDirection="column">
            {plotWidth < 4 ? <Text dimColor wrap="wrap">{`${trend.label}: ${trend.summary}`}</Text> : (
              <Text><Text dimColor>{`${trend.label.padEnd(labelWidth)} `}</Text><Text color={trend.color}>{line}</Text><Text dimColor>{` ${trend.summary.padStart(statWidth)}`}</Text></Text>
            )}
          </Box>
        )
      })}
    </Box>
  )
}

// --- series -----------------------------------------------------------------

type SparklineProps = {
  els: Els
  surface: RenderSurface
  label: string
  caption?: string
  colorless?: boolean
  values: (number | null)[]
  columns: number
  rows: number
  /** The bars' colour, `0xRRGGBB`. */
  color: number
  /** The Raster's address, unique in the tree. */
  key: string
}

/** A label line over one series: a Raster column chart on the terminal, a block-glyph line elsewhere. */
export function SparklineBlock({ els, surface, label, caption, values, columns, rows, color, key, colorless }: SparklineProps): RenderElement {
  const { Box, Text } = els
  const Raster = rasterOf(els, surface, colorless)
  const cols = rasterColumns(columns)
  return (
    <Box flexDirection="column">
      <Text dimColor>{label}</Text>
      {Raster ? <Raster key={key} {...sparklineRaster(values, cols, rasterRows(rows), color)} /> : <Text color={key === 'context' ? 'permission' : 'warning'}>{sparkline(values, cols)}</Text>}
      {caption ? <Text dimColor wrap="wrap">{caption}</Text> : null}
    </Box>
  )
}

type Stack = { name: string; values: (number | null)[]; color: number }

type StackedProps = {
  els: Els
  surface: RenderSurface
  label: string
  colorless?: boolean
  stacks: Stack[]
  columns: number
  rows: number
  key: string
}

/**
 * A label and legend over stacked series (tokens by segment): a stacked
 * Raster on the terminal, elsewhere a block-glyph line of the per-step
 * totals.
 */
export function StackedBlock({ els, surface, label, stacks, columns, rows, key, colorless }: StackedProps): RenderElement {
  const { Box, Text } = els
  const Raster = rasterOf(els, surface, colorless)
  const cols = rasterColumns(columns)
  if (!Raster) {
    const n = Math.max(0, ...stacks.map(s => s.values.length))
    const totals = Array.from({ length: n }, (_, i) => sumMeasured(stacks.map(s => s.values[i])))
    return <Box flexDirection="column">
      <Text dimColor>{`${label} · total`}</Text>
      <Text color="success">{sparkline(totals, cols)}</Text>
    </Box>
  }
  return (
    <Box flexDirection="column">
      <Text dimColor>{label}</Text>
      <Raster key={key} {...stackedRaster(stacks.map(s => ({ values: s.values, fg: s.color })), cols, rasterRows(rows))} />
      <Box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
        {stacks.map(s => (
          <Text color={hex(s.color)}>{`■ ${s.name}`}</Text>
        ))}
      </Box>
    </Box>
  )
}

// --- the snapshot's series --------------------------------------------------

/** `a, b, c` of the numbers, or '' with none. */
const list = (ns: number[]): string => ns.map(n => fmtInt(n)).join(', ')

type SeriesProps = { els: Els; surface: RenderSurface; snap: Snapshot; columns: number; colorless?: boolean }

/** The context occupancy series, keyed `context`, the compaction turns named on its label. */
export function ContextBlock({ els, surface, snap, columns, colorless }: SeriesProps): RenderElement {
  const c = snap.series.context
  return SparklineBlock({
    els,
    surface,
    colorless,
    label: 'context occupancy',
    caption: c.compactions.length ? `compactions at turns ${list(c.compactions)}` : undefined,
    key: 'context',
    values: c.occupancy,
    columns,
    rows: 4,
    color: OCCUPANCY,
  })
}

/**
 * One short title above each four-row chart. Legends and annotations go
 * underneath so a long list of outliers never shifts a chart down.
 */
export function seriesOf(p: SeriesProps): RenderElement[] {
  const { els, surface, snap, columns } = p
  const t = snap.series.tokens
  const d = snap.series.durations
  const outliers = d.outliers
  return [
    StackedBlock({
      els,
      surface,
      colorless: p.colorless,
      label: 'tokens per step',
      key: 'tokens',
      columns,
      rows: 4,
      stacks: [
        { name: 'fresh', values: t.fresh, color: FRESH },
        { name: 'cache', values: t.cache_read, color: CACHE_READ },
        { name: 'write', values: t.cache_write, color: CACHE_WRITE },
        { name: 'out', values: t.output, color: OUTPUT },
      ],
    }),
    SparklineBlock({
      els,
      surface,
      colorless: p.colorless,
      label: 'step seconds',
      caption: outliers.length ? `outliers at steps ${list(outliers)}` : undefined,
      key: 'durations',
      values: d.seconds,
      columns,
      rows: 4,
      color: SECONDS,
    }),
    ContextBlock(p),
  ]
}

// --- tools ------------------------------------------------------------------

/** One line per tool: the name, a bar by calls and the counts, errors in the error colour. */
export function ToolBars({ els, byTool, width }: { els: Els; byTool: ToolRow[]; width: number }): RenderElement {
  const { Box, Text } = els
  if (byTool.length === 0) return <Text dimColor>No tool calls.</Text>
  // A bar, tool label and counters cannot share a very narrow dock. Keep the
  // full tool names and counts in a wrapping list instead of clipping them.
  if (width < 40) return (
    <Box flexDirection="column">
      {byTool.map(t => <Text wrap="wrap">{`${t.tool} · ${quantity(t.calls, 'call')}${t.errors !== 0 || t.unknown ? ` · ${failureSummary(t.errors, t.unknown)}` : ''}`}</Text>)}
    </Box>
  )
  const name = Math.min(14, Math.max(...byTool.map(t => t.tool.length)))
  const max = Math.max(...byTool.map(t => t.calls))
  const barWidth = Math.max(4, Math.min(40, width - name - 18))
  return (
    <Box flexDirection="column">
      {byTool.map(t => (
        <Box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
          <Text>{clip(t.tool, name).padEnd(name)}</Text>
          <Text color="claude">{bar(t.calls, max, barWidth)}</Text>
          <Text dimColor>{fmtInt(t.calls).padStart(5)}</Text>
          {t.errors !== null && t.errors > 0 ? <Text color="error">{`· ${fmtInt(t.errors)} err`}</Text> : null}
          {t.unknown ? <Text dimColor>{`· ${fmtInt(t.unknown)} unknown`}</Text> : t.errors === null ? <Text dimColor>· outcomes unknown</Text> : null}
        </Box>
      ))}
    </Box>
  )
}

// --- phases and agents ------------------------------------------------------

/** The columns step `lo`..`hi` (inclusive, 1-based or 0-based alike) own of `columns` over `total` steps, as the swimlane raster maps them. */
function span(lo: number, hi: number, total: number, columns: number): [number, number] {
  const t = Math.max(1, total)
  const first = Math.max(0, Math.min(columns - 1, Math.floor((Math.min(lo, hi) * columns) / t)))
  const last = Math.max(first, Math.min(columns - 1, Math.ceil(((Math.max(lo, hi) + 1) * columns) / t) - 1))
  return [first, last]
}

/**
 * The cells of `columns` the steps `lo`..`hi` own over `total`, half-open
 * `[first, next)`: step `k` owns `[k * columns / total, (k + 1) * columns / total)`,
 * so bands over adjacent steps meet with no overlap and no gap, and a band
 * is at least one cell wide.
 */
function cellRange(lo: number, hi: number, total: number, columns: number): [number, number] {
  const t = Math.max(1, total)
  const first = Math.max(0, Math.min(columns - 1, Math.floor((Math.min(lo, hi) * columns) / t)))
  const next = Math.max(first + 1, Math.min(columns, Math.floor(((Math.max(lo, hi) + 1) * columns) / t)))
  return [first, next]
}

/**
 * One line of bands, at most `columns` cells in all (at most 512): each
 * phase's name on the cells its steps own over `total`,
 * in a lane colour; the cells no phase owns (before the first, between two)
 * are blank spacers. Under a Box keyed `phases`.
 */
export function PhaseRibbon({ els, phases, total, columns, colorless }: { els: Els; phases: Phase[]; total: number; columns: number; colorless?: boolean }): RenderElement {
  const { Box, Text } = els
  if (phases.length === 0) return <Text dimColor>No phases.</Text>
  const width = Math.max(1, Math.min(512, Math.floor(columns)))
  // Which phase owns each cell, in step order so a later phase settles a shared boundary cell.
  const owner: (number | null)[] = Array.from({ length: width }, () => null)
  const order = phases.map((p, i) => i).sort((a, b) => Math.min(phases[a]!.start, phases[a]!.end) - Math.min(phases[b]!.start, phases[b]!.end))
  if (colorless) return <Box key="phases"><Text wrap="wrap">{order.map(i => phases[i]!.name).join(' → ')}</Text></Box>
  for (const i of order) {
    const p = phases[i]!
    const [first, next] = cellRange(p.start, p.end, total, width)
    for (let c = first; c < next; c++) owner[c] = i
  }
  // Runs of one owner, each one Text: a band with the name, or a blank spacer.
  const runs: { owner: number | null; cells: number }[] = []
  for (const o of owner) {
    const last = runs[runs.length - 1]
    if (last && last.owner === o) last.cells++
    else runs.push({ owner: o, cells: 1 })
  }
  return (
    <Box key="phases" flexDirection="row">
      {runs.map(run =>
        run.owner === null ? (
          <Text>{' '.repeat(run.cells)}</Text>
        ) : (
          <Text color="inverseText" backgroundColor={LANE_KEYS[run.owner % LANE_KEYS.length]}>
            {clip(phases[run.owner]!.name, run.cells).padEnd(run.cells)}
          </Text>
        ),
      )}
    </Box>
  )
}

/** A lane as block glyphs: full blocks over its segments, spaces elsewhere. */
function laneText(segments: Segment[], total: number, columns: number): string {
  const cells = Array.from({ length: columns }, () => ' ')
  for (const seg of segments) {
    const [first, last] = span(seg.start, seg.end, total, columns)
    for (let c = first; c <= last; c++) cells[c] = '█'
  }
  return cells.join('')
}

type Lane = { id: string; label: string; segments: Segment[] }

/**
 * The agent swimlane: a label column beside one row per lane, a Raster on
 * the terminal and block-glyph lines elsewhere, over `columns` in all.
 */
export function Swimlane({ els, surface, lanes, total, columns, colorless }: { els: Els; surface: RenderSurface; lanes: Lane[]; total: number; columns: number; colorless?: boolean }): RenderElement {
  const { Box, Text } = els
  if (lanes.length === 0) return <Text dimColor>No agents.</Text>
  const Raster = rasterOf(els, surface, colorless)
  const shown = lanes.slice(0, 256)
  const labelWidth = Math.min(16, Math.max(0, columns - 2), Math.max(...shown.map(l => l.label.length)))
  const gap = labelWidth > 0 ? 1 : 0
  const width = rasterColumns(columns - labelWidth - gap)
  const colored = shown.map((l, i) => ({ segments: l.segments, fg: LANE_COLORS[i % LANE_COLORS.length] as number }))
  const more = lanes.length > shown.length ? <Text dimColor>{`… ${fmtInt(lanes.length - shown.length)} more agent lanes`}</Text> : null
  if (Raster) {
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" gap={gap}>
          {labelWidth > 0 ? <Box flexDirection="column">
            {shown.map(l => <Text>{clip(l.label, labelWidth).padEnd(labelWidth)}</Text>)}
          </Box> : null}
          <Raster key="swimlane" {...swimlaneRaster(colored, total, width)} />
        </Box>
        {more}
      </Box>
    )
  }
  return (
    <Box flexDirection="column">
      {shown.map((l, i) => (
        <Text color={LANE_KEYS[i % LANE_KEYS.length]}>{`${labelWidth > 0 ? `${clip(l.label, labelWidth).padEnd(labelWidth)} ` : ''}${laneText(l.segments, total, width)}`}</Text>
      ))}
      {more}
    </Box>
  )
}

// --- issues and warnings ----------------------------------------------------

export const issueColor = (issue: Issue): ThemeKey =>
  /error|failure/.test(issue.kind) || /^System error:/i.test(issue.title) ? 'error' : 'warning'

export function Comparison({ els, snap }: { els: Els; snap: Snapshot }): RenderElement | null {
  const result = snap.auto_fix_comparison
  if (!result) return null
  const { Text } = els
  const color = result.status === 'improved' ? 'success' : result.status === 'regressed' ? 'error'
    : result.status === 'inconclusive' || result.status === 'unchanged' ? 'warning' : 'subtle'
  return <Text color={color} weight="semibold" wrap="wrap">{result.summary}</Text>
}

/** The top `limit` issues, each its title with its steps, its evidence and, dim, its `why`. */
export function IssuesList({ els, issues, limit, total = issues.length, summary = false, emptyText = 'No observed issues.' }: { els: Els; issues: Issue[]; limit: number; total?: number; summary?: boolean; emptyText?: string }): RenderElement {
  const { Box, Text } = els
  const shown = issues.slice(0, Math.max(0, limit))
  if (shown.length === 0) return <Text dimColor>{emptyText}</Text>
  return (
    <Box flexDirection="column">
      {shown.map((issue, i) => (
        <Box flexDirection="column">
          <Box flexDirection="row" flexWrap="wrap" columnGap={1} rowGap={0}>
            <Text color={issueColor(issue)} weight="semibold" wrap={summary ? 'truncate-end' : 'wrap'}>{`${i + 1}. ${issue.title}`}</Text>
            {!summary && issue.steps.length > 0 ? <Text dimColor>{stepsText(issue.steps)}</Text> : null}
          </Box>
          {!summary && issue.detail && !issue.title.includes(issue.detail) && issue.evidence !== issue.detail && issue.why !== issue.detail
            ? <Text wrap="wrap">{`   ${issue.detail}`}</Text> : null}
          {!summary && issue.evidence ? <Text color="subtle">{`   ${issue.evidence}`}</Text> : null}
          {!summary && issue.why ? <Text dimColor>{`   ${issue.why}`}</Text> : null}
        </Box>
      ))}
      {total > shown.length ? <Text dimColor>{`… ${fmtInt(total - shown.length)} more`}</Text> : null}
    </Box>
  )
}

/** TrajViz's load warnings on one line in the warning colour; null with none. */
export function WarningsLine({ els, warnings }: { els: Els; warnings: string[] }): RenderElement | null {
  const { Text } = els
  if (warnings.length === 0) return null
  return <Text color="warning">{`⚠ ${warnings.join('; ')}`}</Text>
}

// --- tables and lines -------------------------------------------------------

/** A cell's text: numbers and strings as they are, null and undefined empty, anything else as JSON; `|` escaped. */
function cellText(v: unknown): string {
  if (v === null || v === undefined) return '—'
  const s = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v)
  return s.replace(/\|/g, '\\|').replace(/\n/g, ' ')
}

/** A table when its cells fit `width`, otherwise wrapping records; the remaining rows are counted. */
export function MdTable({ els, rows, columns, limit, width }: { els: Els; rows: Record<string, unknown>[]; columns: readonly string[]; limit: number; width?: number }): RenderElement {
  const { Box, Markdown, Text } = els
  const shown = rows.slice(0, Math.max(0, limit))
  if (shown.length === 0 || columns.length === 0) return <Text dimColor>No rows.</Text>
  // Markdown's table layout has no horizontal-scroll contract in the host.
  // Measure the actual columns before choosing it; a dock gets a wrapping
  // record list instead, retaining every field and the complete cell values.
  const cells = columns.reduce((n, c) => n + Math.max(3, c.length, ...shown.map(r => cellText(r[c]).length)) + 3, 1)
  // Code-point counts cannot predict a host font's CJK/emoji width. Keep
  // those cells, and multiline values, in records with native text wrapping.
  const singleWidth = columns.every(c => /^[\x20-\x7e]*$/.test(c) && shown.every(r => {
    const value = r[c]
    const text = value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)
    return /^[\x20-\x7e]*$/.test(text)
  }))
  const more = rows.length - shown.length
  if (width !== undefined && (!singleWidth || cells > Math.max(1, width))) return (
    <Box key="records" flexDirection="column" gap={1}>
      {shown.map((row, i) => (
        <Box flexDirection="column">
          <Text weight="semibold" wrap="wrap">{`${i + 1}. ${columnLabel(columns[0]!)}: ${recordCell(columns[0]!, row[columns[0]!])}`}</Text>
          <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
            {columns.slice(1).map(c => {
              const value = recordCell(c, row[c])
              const long = value.length + columnLabel(c).length > Math.min(28, Math.max(1, width) - 2) || !/^[\x20-\x7e]*$/.test(value)
              return <Box width={long ? '100%' : undefined}><Text wrap="wrap"><Text dimColor>{`${columnLabel(c)}: `}</Text>{value}</Text></Box>
            })}
          </Box>
        </Box>
      ))}
      {more > 0 ? <Text dimColor>{`… ${fmtInt(more)} more; open Dashboard for the full view.`}</Text> : null}
    </Box>
  )
  const lines = [`| ${columns.join(' | ')} |`, `| ${columns.map(() => '---').join(' | ')} |`]
  for (const row of shown) lines.push(`| ${columns.map(c => cellText(row[c])).join(' | ')} |`)
  return (
    <Box flexDirection="column">
      <Markdown text={lines.join('\n')} />
      {more > 0 ? <Text dimColor>{`… ${fmtInt(more)} more`}</Text> : null}
    </Box>
  )
}

/** Plain cells bypass Markdown escaping in the narrow record layout. */
function plainCell(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—'
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

/** Familiar labels and units for the pane's common diagnostic columns. */
const COLUMN_LABELS: Readonly<Record<string, string>> = {
  label: 'Agent', type: 'Type', step: 'Step', role: 'Role', category: 'Category', agent: 'Agent',
  steps: 'Steps', tokens: 'Tokens', tool_calls: 'Tool calls', errors: 'Errors', duration_s: 'Duration',
  cache_pct: 'Cache', file: 'File', reads: 'Reads', writes: 'Writes', preview: 'Preview',
  unknown_outcomes: 'Unknown outcomes',
  observed_errors: 'Observed errors',
}

const columnLabel = (key: string): string => COLUMN_LABELS[key] ?? key.replace(/_/g, ' ')

function recordCell(key: string, value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (key === 'duration_s') return fmtSecs(value)
    if (key === 'cache_pct') return fmtPct(value)
    if (Number.isInteger(value)) return fmtInt(value)
  }
  return plainCell(value)
}

/** One dim line. */
export function DimLine({ els, text }: { els: Els; text: string }): RenderElement {
  const { Text } = els
  return <Text dimColor>{text}</Text>
}
