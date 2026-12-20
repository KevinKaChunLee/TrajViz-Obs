import type { TuiPluginApi } from '@opencode-ai/plugin/tui'
import { For, Show } from 'solid-js'
import { agentFailureTone, comparisonTone, failureTone, healthRowLabel, healthRowTone, metricTone, type Tone } from '../presentation.js'
import { statusIcon } from '../shared/display.js'
import { contrastOn, legibleShade } from '../tui-colors.js'
import { type issueNavigation, TerminalIssues, TerminalSteps } from '../tui-issues.js'
import { duration, failures, metricName, overviewMetrics, quantity, safeText, sections, tabLabel, TABS, type Section } from '../tui-model.js'
import type { EmptySnapshot, Snapshot } from '../types.js'

type Ink = Tone | 'muted'
type Color = ReturnType<typeof palette>
type Navigation = ReturnType<typeof issueNavigation>

export function palette(api: TuiPluginApi) {
  const key = { danger: 'error', agent: 'accent', neutral: 'text', info: 'primary', warning: 'warning', success: 'success', muted: 'textMuted' } as const
  const plain = process.env.NO_COLOR !== undefined || process.env.TERM === 'dumb'
  return (tone: Ink = 'neutral') => {
    const theme = api.theme.current
    if (plain) return theme.text
    const preferred = theme[key[tone]] ?? theme.text
    const contrast = contrastOn(theme.backgroundPanel ?? theme.background)
    if (!contrast || contrast(preferred) >= 4.5) return preferred
    // Unlike 2.x there is no hue ramp. Preserve the original hue as far
    // as possible, then fall back to legible text on custom themes.
    const base = contrast(theme.text) >= 4.5 ? theme.text : contrast('#000') >= 4.5 ? '#000' : '#fff'
    return legibleShade(preferred, base, contrast) ?? base
  }
}

const shortNames = ['Main', 'Tool', 'Iss', 'Pat', 'Agt', 'Ctx', 'Log']
const initials = ['Ov', 'Tl', 'Is', 'Pt', 'Ag', 'Cx', 'Log']
function label(index: number, width: number, active: boolean) {
  if (width >= 45) return tabLabel(index, width, active)
  const name = width >= 37 ? shortNames[index]! : width >= 29 ? initials[index]! :
    width >= 15 ? shortNames[index]![0] : active ? shortNames[index]! : ''
  return (active ? '▸' : '') + (index + 1) + name
}

export function DiagnosticTabs(props: { tab: number; width: number; color: Color; select(index: number): void }) {
  return <box flexDirection="row" flexShrink={0} columnGap={props.width < 21 ? 0 : 1}>
    <For each={TABS}>{(_, index) =>
      <text fg={props.color(index() === props.tab ? 'agent' : 'muted')} onMouseDown={() => props.select(index())}>
        {label(index(), props.width, index() === props.tab)}
      </text>}
    </For>
  </box>
}

function marked(value: string, tone: Ink) {
  const icon = statusIcon(tone)
  return icon && !value.startsWith(icon + ' ') ? icon + ' ' + value : value
}

function Health(props: { snapshot: Snapshot; color: Color }) {
  return <>
    <box flexDirection="row" flexWrap="wrap" columnGap={2}>
      <For each={props.snapshot.health}>{row => {
        const tone = healthRowTone(props.snapshot, row)
        const value = tone === 'neutral' ? '' : safeText(row.label) + ' · '
        return <text fg={props.color(tone === 'neutral' ? 'muted' : tone)}>{metricName(row.metric)} {value}{healthRowLabel(props.snapshot, row)}</text>
      }}</For>
    </box>
    <box flexDirection="row" flexWrap="wrap" columnGap={2}>
      <For each={overviewMetrics(props.snapshot)}>{item =>
        <text fg={props.color()}>{item.label} <span style={{ fg: props.color(metricTone(props.snapshot, item.label)) }}>{marked(safeText(item.value), metricTone(props.snapshot, item.label))}</span></text>}
      </For>
    </box>
  </>
}

function Agents(props: { snapshot: Snapshot; color: Color }) {
  return <box flexDirection="column" flexShrink={0} gap={1}>
    <For each={props.snapshot.agents}>{agent =>
      <box flexDirection="column" flexShrink={0}>
        <text fg={props.color('agent')}><b>{safeText(agent.label + (agent.type ? ' (' + agent.type + ')' : ''))}</b></text>
        <Show when={typeof agent.spawned_by_step === 'number' && Number.isSafeInteger(agent.spawned_by_step) && agent.spawned_by_step >= 0}>
          <text fg={props.color('info')}>Spawned at step #{agent.spawned_by_step}</text>
        </Show>
        <text fg={props.color()} wrapMode="word">
          {quantity(agent.steps, 'step')} · {quantity(agent.tokens, 'token')} · {quantity(agent.tool_calls, 'tool')} · <span style={{ fg: props.color(agentFailureTone(agent)) }}>
            {marked(failures(agent.unknown_outcomes ? agent.observed_errors ?? agent.errors : agent.errors, agent.unknown_outcomes), agentFailureTone(agent))}
          </span> · {duration(agent.duration_s)}
        </text>
        <Show when={agent.description}>{description => <text fg={props.color('muted')}>{safeText(description())}</text>}</Show>
      </box>}
    </For>
  </box>
}

// Use structured facts for verdicts. Tool names and evidence can contain
// arbitrary user text, including strings that look like errors.
function rowTone(snapshot: Snapshot, section: Section, index: number): Ink {
  switch (section.title) {
    case 'Tools': {
      const tool = snapshot.tools.by_tool[index - 1]
      return tool ? failureTone(tool.errors, tool.unknown, tool.calls) : metricTone(snapshot, 'Tools')
    }
    case 'Before and after': return comparisonTone(snapshot.auto_fix_comparison?.status)
    case 'Data quality': case 'Repeated edits': case 'Searches without results':
    case 'Repeated searches': case 'Premature compactions': return 'warning'
    case 'Failures and recovery': case 'Error clusters': case 'Failure chains': return 'danger'
    case 'Hotspots': case 'Token use': return 'info'
    case 'Context': return index === 0 || index === section.lines.length - 1 ? metricTone(snapshot, 'Context') : 'neutral'
    case 'Notes': case 'Unavailable': return 'muted'
    default: {
      if (!section.title.startsWith('Trends')) return 'neutral'
      const tones: Ink[] = ['info', 'agent', metricTone(snapshot, 'Context')]
      return tones[index] ?? 'neutral'
    }
  }
}

export function Diagnostics(props: { snapshot: Snapshot | EmptySnapshot; tab: number; width: number; color: Color; nav: Navigation }) {
  const facts = () => props.snapshot.empty ? undefined : props.snapshot
  return <For each={sections(props.snapshot, props.tab, props.width, 'text', props.nav.errorsOnly())}>{section => {
    const snap = facts()
    const issues = !!snap?.issues.length && ['Top issues', 'Issues'].includes(section.title)
    const body = () => {
      if (section.stepAt || section.citations?.length) return <TerminalSteps nav={props.nav} section={section} color={props.color} />
      if (issues) return <TerminalIssues nav={props.nav} overview={props.tab === 0} total={snap?.counts.issues} color={props.color} spaced />
      if (snap && section.title === 'Health') return <Health snapshot={snap} color={props.color} />
      if (snap?.agents.length && section.title === 'Agents') return <Agents snapshot={snap} color={props.color} />
      return <For each={section.lines}>{(line, index) => {
        const tone = (): Ink => snap ? rowTone(snap, section, index()) : 'neutral'
        const label = () => ['Before and after', 'Data quality', 'Notes'].includes(section.title)
          ? line : marked(line, tone())
        return <text fg={props.color(tone())} wrapMode="word">{label()}</text>
      }}</For>
    }
    return <box flexDirection="column" flexShrink={0}>
      <Show when={!issues && section.title !== 'Data quality' && section.title !== TABS[props.tab]}>
        <text fg={props.color('agent')}><b>{section.title}</b></text>
      </Show>
      {body()}
    </box>
  }}</For>
}
