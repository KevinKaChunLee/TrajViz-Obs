import { For, Show, createMemo } from 'solid-js'
import type { HueScale, ResolvedTheme } from '@opencode/theme/tui'
import type { RGBA } from '@opentui/core'
import { charts } from './charts.js'
import { compact, duration, latestPhaseLabel, percent, quantity, safeText } from './tui-model.js'
import type { Fragment, Tone } from './presentation.js'
import type { Snapshot } from './types.js'

type Color = string | RGBA
export type TerminalPalette = { base: Color; muted: Color; enabled: boolean; ascii: boolean; tone(tone?: Tone): Color; category(index: number): Color }

function channels(color: Color | undefined): readonly number[] | undefined {
  if (typeof color !== 'string') return color?.toInts()
  const hex = color.replace(/^#/, '')
  if (!/^(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(hex)) return
  const full = hex.length < 5 ? [...hex].map(value => value + value).join('') : hex
  return [0, 2, 4, 6].map(offset => offset < full.length ? Number.parseInt(full.slice(offset, offset + 2), 16) : 255)
}

function luminance(rgb: readonly number[]): number {
  const linear = rgb.slice(0, 3).map(value => { const channel = value / 255; return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4 })
  return linear[0]! * 0.2126 + linear[1]! * 0.7152 + linear[2]! * 0.0722
}

export function terminalPalette(theme: ResolvedTheme): TerminalPalette {
  const ascii = process.env.TERM === 'dumb', enabled = process.env.NO_COLOR === undefined && !ascii
  const background = channels(theme.background?.base)
  const readable = (preferred: Color, scale?: Readonly<Record<number, Color>>, minimum = 4.5): Color => {
    if (!background || background[3] !== 255) return preferred
    const contrast = (color: Color): number => {
      const rgba = channels(color)
      if (!rgba) return 0
      const alpha = rgba[3]! / 255
      const foreground = luminance(rgba.slice(0, 3).map((channel, index) => channel * alpha + background[index]! * (1 - alpha)))
      const behind = luminance(background)
      return (Math.max(foreground, behind) + 0.05) / (Math.min(foreground, behind) + 0.05)
    }
    if (contrast(preferred) >= minimum) return preferred
    // Stay on the theme's own hue ramp, choosing its nearest readable shade.
    const candidates = scale ? Object.entries(scale).sort(([a], [b]) => Math.abs(Number(a) - 500) - Math.abs(Number(b) - 500)).map(([, color]) => color)
      : typeof preferred !== 'string' && theme.source?.(preferred) ? [1, 2, 3, 4, 5, 6, 7, 8].flatMap(step => [theme.decrease(preferred, step), theme.increase(preferred, step)]) : []
    return candidates.find(color => contrast(color) >= minimum) ?? theme.text.base
  }
  const color = (tone: Tone = 'neutral'): Color => {
    if (!enabled) return theme.text.base
    // A larger margin keeps categorical text readable after ANSI256 rounding.
    if (tone === 'agent') return readable(theme.hue?.accent?.[500] ?? theme.text.base, theme.hue?.accent, 7)
    // The 2.5 light theme supplies a literal amber with insufficient contrast.
    // Blend toward its text color before trying the near-black end of the ramp.
    if (tone === 'warning') {
      const hues: Partial<Record<string, HueScale>> = theme.hue ?? {}
      const ramp = hues.warning ?? hues.amber ?? hues.orange
      const preferred = theme.text.feedback?.warning?.base ?? theme.text.base
      if (ramp && readable(preferred) === theme.text.base && preferred !== theme.text.base) {
        const from = channels(preferred), to = channels(theme.text.base)
        if (from && to) for (const amount of [0.25, 0.4, 0.55]) {
          const shade = '#' + from.slice(0, 3).map((c, i) => Math.round(c + (to[i]! - c) * amount).toString(16).padStart(2, '0')).join('')
          if (readable(shade) === shade) return shade
        }
      }
      return readable(preferred, ramp)
    }
    return tone === 'neutral' ? theme.text.base : readable(theme.text.feedback?.[tone === 'danger' ? 'error' : tone]?.base ?? theme.text.base)
  }
  return { base: theme.text.base, muted: enabled ? readable(theme.text.muted) : theme.text.base, enabled, ascii, tone: color,
    category: index => {
      if (!enabled) return theme.text.base
      const scale = theme.categorical?.[index % (theme.categorical?.length || 1)]
      return scale?.[500] ? readable(scale[500], scale, 7) : color(['info','success','warning','agent'][index % 4] as Tone)
    } }
}

/** Terminal-cell clipping keeps a wide grapheme intact and never emits control codes. */
export function chartLabel(value: string, columns: number, ascii = false): string {
  const clean = safeText(value).replace(/\s+/g, ' ').trim(), suffix = ascii ? '~' : '…'
  if (Bun.stringWidth(clean) <= columns) return clean
  let clipped = ''
  for (const {segment} of new Intl.Segmenter(undefined, {granularity:'grapheme'}).segment(clean)) {
    if (Bun.stringWidth(clipped + segment + suffix) > columns) break
    clipped += segment
  }
  return columns > 0 ? clipped + suffix : ''
}

export function TerminalText(props: { palette: TerminalPalette; children?: string; fragments?: Fragment[]; tone?: Tone; muted?: boolean }) {
  return <text fg={props.muted ? props.palette.muted : props.palette.tone(props.tone)} wrapMode="word" flexShrink={0}>
    <Show when={props.fragments} fallback={safeText(props.children ?? '')}>
      <For each={props.fragments}>{fragment => <span style={{fg:props.palette.tone(fragment.tone)}}><Show when={fragment.emphasis} fallback={fragment.text}><b>{fragment.text}</b></Show></span>}</For>
    </Show>
  </text>
}

type Cell = { text: string; color?: Color }
const glyphs = '▁▂▃▄▅▆▇█'
const level = (value: number | null, max: number | null, ascii: boolean): string => {
  if (value === null) return ' '
  if (value === 0) return '_'
  return (ascii ? '.:-=+*#@' : glyphs)[Math.min(7, Math.max(0, Math.ceil(value / (max || value) * 8) - 1))]!
}

/** Compact charts share actual work-step bins; no horizontal position implies wall time. */
export function TerminalCharts(props: { snapshot: Snapshot; width: number; palette: TerminalPalette; mode: 'overview'|'tools'|'agents'|'context'; compact?: boolean }) {
  const width = () => Math.max(8, Math.floor(props.width))
  const margin = () => Math.min(12, Math.max(5, Math.floor(width() * 0.4)))
  const showPeak = () => props.mode === 'overview' && width() >= 24
  const columns = () => Math.max(1, Math.min(48, width() - margin() - (showPeak() ? 7 : 0)))
  const model = createMemo(() => charts(props.snapshot, columns()))
  const text = (value: string, tone?: Tone) => <TerminalText palette={props.palette} tone={tone}>{value}</TerminalText>
  const Row = (row: { label: string; cells: Cell[]; peak?: string }) => <box flexDirection="row" flexShrink={0} width={width()}>
    <text width={margin()} truncate wrapMode="none" fg={props.palette.muted} flexShrink={0}>{chartLabel(row.label,margin() - 1,props.palette.ascii)}</text>
    <text width={Math.min(columns(), row.cells.length)} wrapMode="none" flexShrink={0} fg={props.palette.base}><For each={row.cells}>{cell => <span style={{fg:cell.color ?? props.palette.base}}>{cell.text}</span>}</For></text>
    <Show when={showPeak() && row.peak}>{peak => <text width={7} wrapMode="none" truncate fg={props.palette.muted}>{` ${peak()}`}</text>}</Show>
  </box>
  const axis = () => text(`Work steps #${model().axis.start}–#${model().axis.end} · ${model().tokens.bins.length} bins`, 'info')
  // One line per component keeps even a small output visible beside a large
  // cache hit. All four values come from the same selected step in each bin.
  const keys = [['fresh','Fresh'],['cache_read','Cache read'],['cache_write','Cache write'],['output','Output']] as const
  const missing = () => props.palette.ascii ? '-' : '—'
  const Marks = (input: { cells: string[]; description?: string; tone?: Tone; zero: boolean }) => {
    const legend = () => [
      input.cells.includes('!') || input.cells.includes('C') ? input.description : '',
      input.cells.includes(missing()) ? missing() + ' incomplete' : '',
      input.cells.includes('*') ? `* ${input.description?.slice(2)} + incomplete` : '',
      input.zero ? '_ zero' : '',
    ].filter(Boolean).join(' · ')
    return <>
      <Show when={input.cells.some(cell => cell !== ' ')}>
        <Row label="Flags" cells={input.cells.map(mark => ({text:mark, color:props.palette.tone(mark===missing()?'warning':input.tone)}))} />
      </Show>
      <Show when={legend()}>{value => text(value())}</Show>
    </>
  }
  const Tokens = () => <box flexDirection="column" flexShrink={0}>
    {text('Tokens / step · each row scaled to its peak', 'info')}
    <For each={keys}>{([key, label], index) => {
      const peak = createMemo(() => Math.max(...model().tokens.bins.map(bin => bin[key] ?? -1)))
      return <Row label={margin() < 12 ? label.replace('Cache ', 'C. ') : label} peak={peak() < 0 ? '—' : compact(peak())}
        cells={model().tokens.bins.map(bin => ({text:level(bin[key], peak(), props.palette.ascii), color:props.palette.category(index())}))} />
    }}</For>
    <Marks cells={model().tokens.bins.map(bin => bin.unknown ? missing() : ' ')}
      zero={model().tokens.bins.some(bin => keys.some(([key]) => bin[key] === 0))} />
  </box>
  const Durations = () => <box flexDirection="column" flexShrink={0}>
    {text(`Step time · peak ${duration(model().durations.max)}`, 'info')}
    <Row label="Seconds" cells={model().durations.bins.map(bin=>({text:level(bin.seconds,model().durations.max,props.palette.ascii),color:props.palette.tone(bin.outlier?'warning':'info')}))} />
    <Marks cells={model().durations.bins.map(bin=>bin.outlier?bin.unknown?'*':'!':bin.unknown?missing():' ')}
      description="! outlier" tone="warning" zero={model().durations.bins.some(bin => bin.seconds === 0)} />
    <Show when={props.snapshot.counts.agents > 1}>{text('Excludes recorded subagent waits. See Timeline for full duration.')}</Show>
    <Show when={model().durations.bins.some(bin=>bin.outlier)}>{text(`Outlier steps: ${model().durations.bins.flatMap(bin=>bin.outliers).join(', ')}`)}</Show>
  </box>
  const Context = () => <box flexDirection="column" flexShrink={0}>
    {text(`Context occupancy · peak per bin ${percent(model().context.max)}`, 'info')}
    <Row label="% window" cells={model().context.bins.map(bin=>({text:level(bin.max,model().context.max,props.palette.ascii),color:props.palette.tone('info')}))} />
    <Marks cells={model().context.bins.map(bin=>bin.compactions.length?bin.unknown?'*':'C':bin.unknown?missing():' ')}
      description="C compaction" tone="agent" zero={model().context.bins.some(bin => bin.max === 0)} />
    {text(`Window: ${compact(model().context.window)} · ${safeText(model().context.windowSource)}`)}
    <Show when={model().context.windowNote}>{text(safeText(model().context.windowNote!))}</Show>
  </box>
  const Tools = () => <box flexDirection="column" flexShrink={0}>
    {text('Tool calls · top 8 by count', 'info')}
    <For each={model().tools} fallback={text('No recorded tool calls.')} >{tool => {
      const count = tool.calls>0?Math.max(1,Math.round(tool.calls / (model().toolMax || 1) * columns())):0
      const unknown = tool.unknown===null || tool.errors===null ? tool.calls : Math.min(tool.calls,tool.unknown)
      const failures = Math.min(tool.calls - unknown,tool.errors ?? 0)
      const success = Math.max(0,tool.calls - unknown - failures)
      const cells = Array.from({length:columns()},(_,index):Cell=> {
        if(index>=count)return {text:' '}
        const position=(index+0.5)/Math.max(1,count)*tool.calls
        const state=position<=success?'success':position<=success+failures?'danger':'neutral'
        return {text:state==='neutral'?missing():props.palette.ascii?state==='danger'?'x':'#':'█',color:props.palette.tone(state)}
      })
      return <box flexDirection="column" flexShrink={0}><Row label={tool.name} cells={cells}/><TerminalText palette={props.palette} fragments={[
        {text:`${quantity(tool.calls, 'call')} · `},
        {text:`${compact(tool.errors)} failed`,tone:tool.errors!==null && tool.errors>0?'danger':'neutral'},
        {text:` · ${compact(tool.unknown)} unknown`},
      ]}/></box>
    }}</For>
    {text('/obs view tool_usage for the full ranking.')}
  </box>
  const Agents = () => <box flexDirection="column" flexShrink={0}>
    {text('Agent work-step activity', 'info')}
    <For each={model().agents} fallback={text('No recorded activity lanes.')} >{(lane,index)=><Row label={lane.label} cells={lane.bins.map(value=>({text:value>0?props.palette.ascii?'#':'━':' ',color:props.palette.category(index())}))}/>}</For>
    {text('Active work steps; blank means no recorded activity.')}
    {text(`${model().omittedLanes ? quantity(model().omittedLanes, 'more lane') + ' · ' : ''}/obs view agent_swimlane`)}
  </box>
  return <box id={`obs-charts-${props.mode}`} flexDirection="column" gap={props.compact ? 0 : 1} flexShrink={0}>
    <Show when={props.mode!=='tools'}>{axis()}</Show>
    <Show when={props.mode==='overview'}><Tokens/><Durations/><Context/><Show when={latestPhaseLabel(props.snapshot)}>{label=>text(label(),'agent')}</Show></Show>
    <Show when={props.mode==='context'}><Context/></Show>
    <Show when={props.mode==='tools'}><Tools/></Show>
    <Show when={props.mode==='agents'}><Agents/></Show>
  </box>
}
