import { For, Show } from 'solid-js'
import { DesktopCharts } from './gui-charts.js'
import { agentFailureTone, comparisonTone, healthRowLabel, healthRowTone, metricTone } from './presentation.js'
import { duration, failures, metrics, qualitySummary, quantity, safeText, sections } from './tui-model.js'
import type { EmptySnapshot, Snapshot } from './types.js'

function Overview(props: { snapshot: Snapshot }) {
  return <>
    <Show when={props.snapshot.auto_fix_comparison}>{comparison =>
      <section class={`obs-section obs-verdict obs-tone-${comparisonTone(comparison().status)}`}>
        <h3>Before and after</h3>
        <p>{safeText(comparison().summary)}</p>
      </section>
    }</Show>
    <Show when={props.snapshot.health.length > 0}>
      <section class="obs-section obs-health">
        <h3 class="obs-tone-info">Health</h3>
        <div class="obs-chips"><For each={props.snapshot.health}>{row =>
          <span class={`obs-chip obs-tone-${healthRowTone(props.snapshot, row)}`} title={safeText(row.detail)}>
            {safeText(row.metric).replaceAll('_', ' ')}:{' '}
            <Show when={healthRowTone(props.snapshot, row) !== 'neutral'}>{safeText(row.label)} · </Show>
            <span class="obs-chip-status">{healthRowLabel(props.snapshot, row)}</span>
          </span>
        }</For></div>
      </section>
    </Show>
    <div class="obs-grid"><For each={metrics(props.snapshot)}>{metric =>
      <div class="obs-card">
        <div class="obs-small obs-label">{metric.label}</div>
        <div class={`obs-value obs-tone-${metricTone(props.snapshot, metric.label)}`}>{metric.value}</div>
        <Show when={metric.detail}><div class="obs-small obs-muted">{metric.detail}</div></Show>
      </div>
    }</For></div>
    <Show when={qualitySummary(props.snapshot)}>{summary =>
      <p class="obs-quality obs-tone-warning"><strong>Data quality</strong> · {summary()}</p>
    }</Show>
  </>
}

function Issues(props: { snapshot: Snapshot; overview: boolean; openIssues(): void }) {
  const shown = () => props.overview ? props.snapshot.issues.slice(0, 3) : props.snapshot.issues
  const remaining = () => Math.max(0, (props.snapshot.counts.issues ?? props.snapshot.issues.length) - shown().length)
  return <section class="obs-section obs-issues">
    <h3 class="obs-tone-info">{props.overview ? 'Top issues' : 'Issues'}</h3>
    <For each={shown()} fallback={<p class="obs-line">{props.snapshot.availability?.issues?.status === 'unavailable'
      ? 'Issues unavailable: required evidence was not recorded.' : 'No observed issues.'}</p>}>{(issue, index) =>
      <div>
        <p class={`obs-line obs-emphasis obs-tone-${issue.kind === 'error' ? 'danger' : 'warning'}`}>
          {index() + 1}. {safeText(issue.title)}<Show when={!props.overview}> · steps {issue.steps.join(', ') || '—'}</Show>
        </p>
        <Show when={!props.overview}><For each={[issue.evidence, issue.detail, issue.why].filter(Boolean)}>{line =>
          <p class="obs-line">{safeText(line)}</p>
        }</For></Show>
      </div>
    }</For>
    <Show when={props.overview && shown().length > 0}>
      <button type="button" class="obs-button" onClick={props.openIssues}>
        {remaining() ? `${remaining()} more · ` : ''}View issues and evidence
      </button>
    </Show>
    <Show when={!props.overview && remaining() > 0}>
      <p class="obs-line obs-small obs-muted">{remaining()} more · /obs issues for details.</p>
    </Show>
  </section>
}

function Agents(props: { snapshot: Snapshot }) {
  return <section class="obs-section">
    <h3 class="obs-tone-info">Agents</h3>
    <For each={props.snapshot.agents} fallback={<p class="obs-line">No agent activity recorded.</p>}>{agent =>
      <section class="obs-section">
        <p class="obs-line">
          <span class="obs-agent-name obs-tone-agent">{safeText(agent.label)}</span>
          <Show when={agent.type}> <span class="obs-muted">({safeText(agent.type!)})</span></Show>
        </p>
        <Show when={typeof agent.spawned_by_step === 'number' && Number.isSafeInteger(agent.spawned_by_step) && agent.spawned_by_step >= 0}>
          <p class="obs-line obs-small obs-tone-info">Spawned at step #{agent.spawned_by_step}</p>
        </Show>
        <p class="obs-line">{quantity(agent.steps, 'step')} · {quantity(agent.tokens, 'token')} · {quantity(agent.tool_calls, 'tool')} ·{' '}
          <span class={`obs-emphasis obs-tone-${agentFailureTone(agent)}`}>
            {failures(agent.unknown_outcomes ? agent.observed_errors ?? agent.errors : agent.errors, agent.unknown_outcomes)}
          </span> · {duration(agent.duration_s)}
        </p>
        <Show when={agent.description}><p class="obs-line obs-muted">{safeText(agent.description!)}</p></Show>
      </section>
    }</For>
  </section>
}

export function DesktopDiagnostics(props: { snapshot?: Snapshot | EmptySnapshot; tab: number; openIssues(): void }) {
  return <>
    <Show when={props.snapshot && !props.snapshot.empty && props.snapshot}>{snapshot => <>
      <Show when={props.tab === 0}><Overview snapshot={snapshot()} /></Show>
      <Show when={props.tab === 0 || props.tab === 2}>
        <Issues snapshot={snapshot()} overview={props.tab === 0} openIssues={props.openIssues} />
      </Show>
      <Show when={[0, 1, 4, 5].includes(props.tab)}><DesktopCharts snapshot={snapshot()} tab={props.tab} /></Show>
      <Show when={props.tab === 4}><Agents snapshot={snapshot()} /></Show>
    </>}</Show>
    <For each={sections(props.snapshot, props.tab, 0, 'desktop')}>{section =>
      <section class="obs-section">
        <h3 class="obs-tone-info">{section.title}</h3>
        <For each={section.lines}>{line => <p class="obs-line">{line}</p>}</For>
      </section>
    }</For>
  </>
}
