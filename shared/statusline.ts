import type { Snapshot, TimelineRow } from '../types'
import { fmtCompact, fmtPct, statusIcon, UNKNOWN } from '../hooks/lib/display'

// Never put excerpts, paths, or arbitrary issue titles in a persistent status line.
const tags = new Map(Object.entries({
  blind_retry: 'blind retry', edit_thrash: 'edit loop', repeated_search: 'repeat search',
  repeated_failure: 'repeat failure', fruitless: 'no progress', redundant_reread: 'reread',
  bash_read: 'shell reads', oversized_output: 'large output', stalled_plan: 'stalled plan',
  plan_resets: 'plan resets', user_repeat: 'repeat prompt', unvalidated_writes: 'unchecked edits',
  compaction_grew: 'context grew', compaction_premature: 'early compact',
  compaction_thin_read: 'thin context', premature_compaction: 'early compact',
  bottleneck_idle: 'idle wait', bottleneck_tool: 'slow tool', bottleneck_context: 'high context',
  bottleneck_inference: 'slow inference', bottleneck: 'slow step', cascade: 'failure chain',
  system_error: 'system error', recovered_error: 'recovered', tool_errors: 'tool error', error: 'error',
}))

/** Individual requests can cost fractions of a cent. Keep totals compact by default. */
export function costText(cost: NonNullable<Snapshot['engine_usage']>['cost'], subcentDigits: 2 | 4 = 2): string {
  if (!cost || !Number.isFinite(cost.usd) || cost.usd < 0) return UNKNOWN
  const digits = cost.usd > 0 && cost.usd < 0.01 ? subcentDigits : 2
  const minimum = digits === 4 ? 0.0001 : 0.01
  const amount = cost.usd > 0 && cost.usd < minimum ? '<$' + minimum : '$' + cost.usd.toFixed(digits)
  return (cost.source === 'estimate' ? '~' : '') + amount
}

export type LiveStatus = { text: string; tone: 'normal' | 'warning' | 'error' }

/** Drop secondary details as space runs out. Every retained number keeps its unit. */
export function liveStatus(snap: Snapshot, width = 80): LiveStatus {
  const { tools, issues, engine_usage: usage } = snap
  const context = usage?.context?.percent ?? snap.context.current_pct
  const cost = costText(usage?.cost)
  const failed = tools.failed
  // Count failures across the whole session, but don't leave a recovered run
  // red forever. Older snapshots have no turn boundaries.
  const turn = snap.timeline.at(-1)?.turn
  // A single turn can outgrow the recent timeline. Its older failures are
  // retained separately so the error filter and the status line agree.
  const failedThisTurn = (row: TimelineRow) =>
    row.turn === turn && ((row.errors ?? 0) > 0 || row.category.includes('error'))
  const currentFailure = turn == null ? (failed ?? 0) > 0
    : snap.timeline.some(failedThisTurn) || snap.timeline_history?.steps.some(failedThisTurn)
  const high = context != null && context > 80
  const tone = currentFailure ? 'error' : high ? 'warning' : 'normal'
  const top = issues[0]
  const count = snap.counts.issues ?? issues.length
  const tag = top && (tags.get(top.category ?? '') ?? tags.get(top.kind))
  const ctx = 'ctx ' + (high && context < 80.5 ? '>80%' : fmtPct(context))
  const failures = currentFailure && failed === 0 ? 'step error' : fmtCompact(failed) + ' failed'
  const errors = failures + (tools.unknown ? ' + ' + fmtCompact(tools.unknown) + ' unknown' : '')
  const alert = tag ? '! ' + tag : count > 0 ? '! ' + fmtCompact(count) + (count === 1 ? ' issue' : ' issues') : ''
  const tokens = fmtCompact(snap.tokens.total) + ' tok'
  const calls = fmtCompact(tools.calls) + (tools.calls === 1 ? ' tool' : ' tools')
  const measured = cost === UNKNOWN ? '' : cost
  const shortErrors = tools.unknown || !failed ? errors : fmtCompact(failed) + '×'
  const full = [ctx, measured || 'cost —', errors, alert]
  const join = (...parts: string[]) => parts.filter(Boolean).join(' · ')
  // A host may offer only ~30 cells even when the terminal is much wider.
  const candidates = [
    join(...full, tokens, calls), join(...full, tokens), join(...full),
    [ctx, measured, shortErrors, alert].filter(Boolean).join(' '),
    join(ctx, measured, errors), join(ctx, errors), tone === 'error' ? failures : ctx, '…',
  ]
  const prefix = tone === 'normal' ? '' : statusIcon(tone) + ' '
  const content = candidates.find(text => text.length + prefix.length <= width)
  return { text: content ? prefix + content : '', tone }
}
