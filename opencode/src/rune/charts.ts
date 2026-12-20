import ui from '@opencode/ui'
import { charts, type Charts } from '../charts.js'
import { compact, duration, percent, safeText } from '../tui-model.js'
import type { Snapshot } from '../types.js'

type Options = { width: number; run(command: string): void; busy: boolean }

const channels = [
  ['fresh', 'Fresh', 'status-info'], ['cache_read', 'Read', 'status-success'],
  ['cache_write', 'Write', 'status-warning'], ['output', 'Output', 'avatar-purple'],
] as const
const height = 72
const label = (text: string, color: ui.Color = 'text-weak') =>
  ui.text(safeText(text), { size: 12, color, wrap: true, tabular: true })
const panel = (title: string, children: UiNode[]) => ui.col({
  w: 'full', fill: 'surface-1', radius: 8, pad: 10, gap: 7,
}, [ui.text(title, { weight: 'semibold', color: 'text-strong', size: 13 }), ...children])

function trend(data: Charts, kind: 'tokens' | 'durations' | 'context', opts: Options) {
  const { bins, max } = data[kind]
  const name = kind === 'tokens' ? 'Tokens per step' : kind === 'durations' ? 'Step time' : 'Context occupancy'
  const children: UiNode[] = []
  if (max === null) {
    children.push(label(kind === 'context' && !data.context.window ? 'Window size unknown.' : 'No measured samples.'))
  } else {
    const width = Math.max(120, opts.width - 20)
    const stride = width / bins.length
    const x = (i: number) => (i + 0.5) * stride
    const ceiling = kind === 'context' ? Math.max(100, max) : max || 1
    const y = (value: number) => height - 3 - (height - 6) * value / ceiling
    const shapes: CanvasOp[] = [0, ceiling / 2, ceiling].map(v => ({
      kind: 'line', from: [0, y(v)], to: [width, y(v)], color: 'border-weak', width: 1,
    }))
    function bar(i: number, value: number, fill: ui.Color, offset = 0) {
      const size = Math.min(28, stride * 0.8)
      if (value > 0) shapes.push({ kind: 'rect', rect: [x(i) - size / 2, y(offset + value), size, y(offset) - y(offset + value)], fill })
    }
    if (kind === 'tokens') {
      data.tokens.bins.forEach((bin, i) => {
        let offset = 0
        for (const [key, , fill] of channels) {
          const value = bin[key] ?? 0
          bar(i, value, fill, offset)
          offset += value
        }
      })
    } else if (kind === 'durations') {
      data.durations.bins.forEach((bin, i) => bar(i, bin.seconds ?? 0, bin.outlier ? 'status-warning' : 'status-info'))
    } else {
      // Empty prompt bins don't break the curve. Unknown observations do.
      let last: number[] | undefined
      data.context.bins.forEach((bin, i) => {
        if (bin.compactions.length) shapes.push({ kind: 'line', from: [x(i), 3], to: [x(i), height - 3],
          width: 1, dash: [3, 3], color: 'status-warning' })
        if (!bin.samples) return
        if (bin.unknown) last = undefined
        if (bin.percent === null) return
        const point = [x(i), y(bin.percent)]
        if (last) shapes.push({ kind: 'line', from: last, to: point, width: 2, color: 'status-info' })
        if (bin.min !== null && bin.max !== null && bin.max > bin.min) {
          shapes.push({ kind: 'line', from: [x(i), y(bin.min)], to: [x(i), y(bin.max)], width: 1, color: 'status-info' })
        }
        shapes.push({ kind: 'circle', center: point, radius: bin.compactions.length ? 3.5 : 2,
          fill: bin.compactions.length ? 'status-warning' : 'status-info' })
        last = point
      })
    }
    const peak = kind === 'tokens' ? compact(max) : kind === 'durations' ? duration(max) : percent(max)
    const scale = kind === 'context' ? ' · Scale 0–' + percent(ceiling) : ''
    const caption = 'Peak ' + peak + scale + ' · Steps 0–' + data.axis.end
    children.push(label(caption), ui.canvas({
      w: 'full', h: height, viewBox: [width, height], shapes, label: name + ' · ' + caption,
      cursor: opts.busy ? 'default' : 'pointer', help: 'Click a sample to inspect its step',
      onPointerDown: event => {
        if (opts.busy || event.nx === undefined) return
        const step = bins[Math.min(bins.length - 1, Math.floor(event.nx * bins.length))]?.step
        if (step != null) opts.run('step ' + step)
      },
    }))
    if (kind === 'tokens') children.push(ui.row({ w: 'full', gap: 8, wrap: true }, channels.map(([, title, color]) =>
      ui.row({ gap: 4, align: 'center' }, [ui.box({ w: 8, h: 8, radius: 2, fill: color }), label(title)]))))
    if (kind === 'durations' && data.durations.bins.some(b => b.outlier)) children.push(label('Amber bars mark outliers.'))
    if (kind === 'context' && data.context.bins.some(b => b.compactions.length)) children.push(label('Dashed lines mark compactions.'))
    if (bins.some(bin => bin.unknown)) children.push(label('Some measurements are missing.'))
  }
  if (kind === 'context') {
    const context = data.context
    children.push(label('Window ' + compact(context.window) + ' · ' + (context.windowSource === 'default' ? 'assumed' : context.windowSource)))
    if (context.windowNote) children.push(label(context.windowNote))
  }
  return panel(name, children)
}

function tools(data: Charts, opts: Options) {
  const rows: UiNode[] = []
  for (const tool of data.tools) {
    const { calls, errors, unknown } = tool
    const failed = Math.min(calls, errors ?? 0)
    const uncertain = errors === null || unknown === null ? calls - failed : Math.min(calls - failed, unknown)
    const note = [compact(calls) + (calls === 1 ? ' call' : ' calls'), failed && failed + ' failed', uncertain && uncertain + ' unknown'].filter(Boolean).join(' · ')
    const shapes: CanvasOp[] = []
    let x = 0
    for (const [count, fill] of [[calls - failed - uncertain, 'status-success'], [failed, 'status-danger'], [uncertain, 'icon-weak']] as const) {
      const width = 100 * count / (data.toolMax || 1)
      if (count) shapes.push({ kind: 'rect', rect: [x, 0, width, 6], fill })
      x += width
    }
    rows.push(ui.col({ w: 'full', gap: 4 }, [
      ui.row({ justify: 'between', align: 'center', w: 'full', gap: 4, wrap: true }, [
        label(tool.name, 'text-strong'), label(note, failed ? 'status-danger-strong' : 'text-weak')]),
      ui.canvas({ w: 'full', h: 6, fill: 'surface-3', viewBox: [100, 6], shapes }),
    ]))
  }
  if (!rows.length) rows.push(label('No tool activity recorded.'))
  rows.push(ui.button({ text: 'Full ranking', size: 'small', disabled: opts.busy, onPress: () => opts.run('view tool_usage') }))
  return panel(data.tools.length ? 'Tool calls · top ' + data.tools.length : 'Tool calls', rows)
}

function agents(data: Charts, opts: Options) {
  const rows: UiNode[] = []
  const colors: ui.Color[] = ['status-info', 'avatar-purple', 'status-success', 'avatar-orange']
  data.agents.forEach((lane, i) => {
    const fill = colors[i % colors.length]!
    const shapes: CanvasOp[] = lane.segments.map(({ start, end }) => ({
      kind: 'rect', rect: [start, 0, end - start + 1, 9], fill,
    }))
    rows.push(label(lane.label + (lane.omittedSegments ? ' · partial' : ''), 'text-strong'),
      ui.canvas({ w: 'full', h: 9, fill: 'surface-3', viewBox: [data.axis.end + 1, 9], shapes }))
  })
  if (data.omittedLanes) rows.push(label(data.omittedLanes + ' more agents'))
  if (!rows.length) rows.push(label('No recorded activity lanes.'))
  rows.push(ui.button({ text: 'Full activity', size: 'small', disabled: opts.busy, onPress: () => opts.run('view agent_swimlane') }))
  return panel('Activity · steps 0–' + data.axis.end, rows)
}

export function paneCharts(snap: Snapshot, tab: number, opts: Options): UiNode[] {
  if (![0, 1, 4, 5].includes(tab)) return []
  const data = charts(snap, Math.min(80, Math.max(12, Math.floor((opts.width - 20) / 7))))
  if (tab === 1) return [tools(data, opts)]
  if (tab === 4) return [agents(data, opts)]
  const context = trend(data, 'context', opts)
  return tab === 5 ? [context] : [trend(data, 'tokens', opts), trend(data, 'durations', opts), context]
}
