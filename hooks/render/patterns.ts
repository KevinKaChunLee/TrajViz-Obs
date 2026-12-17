/** Short, wrapping descriptions for the pane. The full views retain all detector fields. */
import type { Patterns } from '../../types'
import { clip, displayText, fmtCompact, fmtInt, fmtPct, fmtSecs, stepsText } from '../lib/format'

type Row = Record<string, unknown>
type Section = { key: keyof Patterns; title: string; lines: string[] }

const number = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : null
const text = (v: unknown) => typeof v === 'string' ? displayText(v).replace(/\s+/g, ' ').trim() : ''
const items = (v: unknown): unknown[] => Array.isArray(v) ? v : []
const tools = (v: unknown) => clip(items(v).map(text).filter(Boolean).join(' → '), 80)
const steps = (v: unknown) => stepsText(items(v).map(number))
const step = (v: unknown) => `Step ${fmtInt(number(v))}`
const count = (v: unknown) => typeof v === 'number' && v > 1 ? `${fmtInt(v)}×` : ''
const line = (...parts: string[]) => parts.filter(Boolean).join(' · ')
const percent = (v: unknown) => typeof v === 'number' ? v * 100 : null

function range(row: Row): string {
  const span = items(row.span)
  const first = number(row.start_step ?? row.start ?? span[0])
  const last = number(row.end_step ?? row.end ?? span[1])
  if (first === null) return steps(row.steps)
  return last === null || first === last ? step(first) : `Steps ${fmtInt(first)}–${fmtInt(last)}`
}

function failureLabel(row: Row): string {
  return text(row.cluster_label) || [text(row.tool), text(row.pattern ?? row.message ?? row.example_error)].filter(Boolean).join(': ')
}

function failure(row: Row): string {
  const recovery = tools(row.recovery_path)
  return line(clip(failureLabel(row), 80), count(row.count), steps(row.steps), recovery && `recovery via ${recovery}`)
}

function hotspots(data: Patterns['hotspots']): string[] {
  if (Array.isArray(data)) return data.map(row => line(text(row.file), `${fmtInt(number(row.touches))} touches`))
  // Summarize each ranking separately so a full latency list never crowds out the others.
  const ranking = (title: string, rows: Row[] | undefined, value: (r: Row) => string) =>
    rows?.length ? line(title, ...rows.map(r => `#${fmtInt(number(r.index))} ${value(r)}`)) : ''
  return [
    ranking('Slowest', data.slowest, r => fmtSecs(number(r.duration))),
    ranking('Most tokens', data.heaviest, r => fmtCompact(number(r.tokens_total))),
    ranking('Lowest cache read', data.lowest_cache_read, r => fmtPct(percent(r.cache_ratio))),
    ranking('Context growth', data.top_growth, r => typeof r.growth === 'number' ? `+${fmtCompact(r.growth)}` : '—'),
  ].filter(Boolean)
}

export function patternSections(p: Patterns): Section[] {
  const clusters = Array.isArray(p.error_clusters) ? p.error_clusters : p.error_clusters.clusters
  const chains = Array.isArray(p.failure_chains) ? p.failure_chains : p.failure_chains.chains
  // TrajViz derives failure patterns from error clusters. Prefer the version with the recovery path.
  const distinct = clusters.filter(c => !p.failure_patterns.some(f =>
    failureLabel(c) === failureLabel(f) && c.error_class === f.error_class && c.count === f.count &&
    items(c.steps).join(',') === items(f.steps).join(',')))
  return [
    { key: 'tool_sequences', title: 'Tool sequences', lines: p.tool_sequences.map(r =>
      line(tools(r.sequence), count(r.frequency ?? r.count), steps(r.step_indices))) },
    { key: 'failure_patterns', title: 'Failures and recovery', lines: p.failure_patterns.map(failure) },
    { key: 'error_clusters', title: 'Error clusters', lines: distinct.map(failure) },
    { key: 'failure_chains', title: 'Failure chains', lines: chains.map(r =>
      line(r.start === r.end ? 'Isolated failure' : 'Consecutive failures', steps(r.steps) || range(r), text(r.spawning_agent))) },
    { key: 'fruitless_streaks', title: 'Searches without results', lines: p.fruitless_streaks.map(r =>
      line(range(r), `${fmtInt(number(r.length))} searches`, tools(r.tools))) },
    { key: 'tool_selection', title: 'Tool selection', lines: p.tool_selection.map(r =>
      line(step(r.step), clip(text(r.command), 80), 'try Read')) },
    { key: 'edit_thrash', title: 'Repeated edits', lines: p.edit_thrash.map(r =>
      line(clip(text(r.path ?? r.file), 80), `${fmtInt(number(r.count ?? r.edits))} edits`,
        r.fail_count ? `${fmtInt(number(r.fail_count))} failed` : '', range(r))) },
    { key: 'repeated_searches', title: 'Repeated searches', lines: p.repeated_searches.map(r =>
      line(clip(text(r.display ?? r.query), 80), count(r.count), steps(r.steps))) },
    { key: 'phase_regressions', title: 'Phase regressions', lines: p.phase_regressions.map(r =>
      line(step(r.step_idx), tools([r.from_phase, r.to_phase]),
        typeof r.span_fraction === 'number' ? `${fmtPct(percent(r.span_fraction), 1)} of steps` : '',
        r.category === 'intentional_iteration' ? 'possibly planned' : r.category === 'unintentional_drift' ? 'possible rework' : '')) },
    { key: 'premature_compactions', title: 'Premature compactions', lines: p.premature_compactions.map(r => {
      const before = number(r.before_pct ?? r.pct)
      return line(step(r.step), before === null ? '' : `${fmtPct(before)} full`, r.grew ? 'no space freed' : '', text(r.agent))
    }) },
    { key: 'hotspots', title: 'Hotspots', lines: hotspots(p.hotspots) },
  ]
}
