import { Command, ComposerPill, MenuItem, Panel, Plugin, Store, Style, createKeyed, type SessionRef, type PanelProps } from '@opencode/plugin/gui'
import { Schema } from 'effect'
import { ErrorBoundary, For, Show, createEffect, createRoot, createSignal, getOwner, onCleanup, onMount, runWithOwner } from 'solid-js'
import { DesktopDiagnostics } from './gui-diagnostics.js'
import { captureSession } from './collect.js'
import { GuiController, type GuiOrigin } from './gui-controller.js'
import { Obs } from './rpc.js'
import { parseArgs } from './shared/args.js'
import { validateArguments } from './command-args.js'
import { usageFeature } from './usage-features.js'
import { errorMessage as errorText, resultNavigation, localTime, watchLabel, type PageRequest, safeText, TABS, statusText } from './tui-model.js'
import { resultFragments } from './presentation.js'

const PANEL = 'main'
const declaration = Plugin.define({ stores: {
  settings: Store.global(Schema.Struct({ watch: Schema.NullOr(Schema.Boolean), statusline: Schema.NullOr(Schema.Boolean) }), { watch: null, statusline: null }),
  updateNotices: Store.global(Schema.Struct({ values: Schema.Record(Schema.String, Schema.Struct({ checkedAt: Schema.Number, shown: Schema.optionalKey(Schema.String) })) }), { values: {} }),
} })
type GuiContext = Parameters<Plugin.Setup<typeof declaration>>[0]
const css = `
.obs-ui{--obs-danger:color-mix(in srgb,var(--v2-state-fg-danger,var(--text-diff-delete-base,var(--text-on-critical-base,var(--icon-critical-base,light-dark(#b82d35,#f17471))))) 70%,var(--text-strong));--obs-success:color-mix(in srgb,var(--v2-state-fg-success,var(--text-diff-add-base,var(--text-on-success-base,var(--icon-success-base,light-dark(#198b43,#6bd586))))) 55%,var(--text-strong));--obs-warning:color-mix(in srgb,var(--v2-state-fg-warning,var(--icon-warning-base,light-dark(#cb9f34,#f2cf76))) 45%,var(--text-strong));--obs-agent:color-mix(in srgb,var(--icon-agent-plan-base) 85%,var(--text-strong));--obs-info:color-mix(in srgb,var(--text-interactive-base) 90%,var(--text-strong));--obs-neutral:color-mix(in srgb,var(--text-base) 85%,var(--text-strong));font:inherit;font-size:13px;line-height:1.5;color:inherit;min-width:0;box-sizing:border-box}
.obs-ui *{box-sizing:border-box}.obs-ui button,.obs-ui input{font:inherit;color:inherit}
.obs-pane{height:100%;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.obs-header{padding:14px 16px 10px;flex-shrink:0;border-bottom:1px solid color-mix(in srgb,currentColor 14%,transparent)}
.obs-header>.obs-muted{white-space:nowrap;text-overflow:ellipsis;overflow:hidden}.obs-heading{font-size:15px;font-weight:600;margin:0;overflow-wrap:anywhere}.obs-muted{color:var(--obs-neutral)}.obs-small{font-size:12px}
.obs-row{display:flex;align-items:center;flex-wrap:wrap;gap:8px}.obs-actions{margin-top:10px}.obs-button{appearance:none;border:1px solid color-mix(in srgb,currentColor 20%,transparent);border-radius:6px;padding:5px 9px;background:transparent;cursor:pointer;min-height:30px;white-space:normal;text-align:center}
.obs-button:hover{background:color-mix(in srgb,currentColor 7%,transparent)}.obs-button:focus-visible,.obs-input:focus-visible,.obs-scroll:focus-visible{outline:2px solid var(--border-interactive-focus,var(--text-interactive-base));outline-offset:2px}
.obs-button:disabled{opacity:.4;cursor:default}.obs-tabs{display:flex;gap:5px;flex-wrap:wrap;margin-top:12px}.obs-tab[aria-selected=true]{color:var(--obs-info);font-weight:600;background:color-mix(in srgb,currentColor 10%,transparent);border-color:currentColor}
.obs-scroll{container:obs-content / inline-size;overflow:auto;min-height:0;flex:1;padding:16px;overscroll-behavior:contain;overflow-wrap:anywhere}
.obs-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-bottom:14px}.obs-card{padding:7px 10px;border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:8px;min-width:0}.obs-value{font-size:18px;font-weight:600;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.obs-tone-neutral{color:var(--obs-neutral)}.obs-tone-info{color:var(--obs-info)}.obs-tone-success{color:var(--obs-success)}.obs-tone-warning{color:var(--obs-warning)}.obs-tone-danger{color:var(--obs-danger)}.obs-tone-agent{color:var(--obs-agent)}.obs-key,.obs-emphasis{font-weight:600}.obs-label{font-weight:500;color:var(--obs-neutral)}.obs-chips{display:flex;flex-wrap:wrap;gap:7px}.obs-chip{border:1px solid color-mix(in srgb,currentColor 28%,transparent);border-radius:6px;padding:4px 7px;background:color-mix(in srgb,currentColor 5%,transparent);font-size:12px}.obs-chip-status{font-weight:600}.obs-agent-name{font-weight:600}.obs-button[aria-pressed=true]{color:var(--obs-info);border-color:var(--obs-info)}
.obs-section{margin:0 0 20px}.obs-section h3{font-size:13px;font-weight:600;margin:0 0 7px;text-transform:none}.obs-line{margin:0 0 6px;white-space:pre-wrap;overflow-wrap:anywhere}.obs-verdict{padding:10px 12px;border-inline-start:3px solid currentColor;border-radius:5px;background:color-mix(in srgb,currentColor 7%,transparent);margin-bottom:14px}
.obs-verdict h3{margin:0 0 3px}.obs-verdict p{margin:0;color:var(--text-strong)}
.obs-quality{font-size:12px;margin:0 0 14px}
.obs-section.obs-health{margin-bottom:12px}.obs-issues .obs-button{margin-top:3px;font-size:12px}
.obs-charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,310px),1fr));gap:12px;margin-bottom:18px}.obs-charts>.obs-chart:last-child:nth-child(odd){grid-column:1/-1}.obs-chart{border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-radius:8px;padding:10px;min-width:0}.obs-chart h4{font-size:13px;font-weight:600;color:var(--obs-info);margin:0 0 6px}.obs-chart-plot{min-width:0;width:100%}.obs-chart svg{display:block;fill:var(--obs-neutral);font-size:10px;overflow:visible}.obs-chart-grid{stroke:color-mix(in srgb,currentColor 15%,transparent);stroke-width:1}.obs-chart-legend{display:flex;flex-wrap:wrap;gap:4px 10px;font-size:11px;margin-top:5px}.obs-chart-legend>span{display:inline-flex;align-items:center;gap:4px}.obs-chart-swatch{width:9px;height:9px;border-radius:2px;display:inline-block;flex-shrink:0}.obs-chart-caption{font-size:11px;color:var(--obs-neutral);margin:7px 0 0}.obs-chart-caption summary{cursor:pointer;width:fit-content}.obs-chart-caption summary:hover{text-decoration:underline}.obs-chart-caption p{margin:5px 0 0}.obs-chart-empty{font-size:12px;color:var(--obs-neutral);padding:20px 0}
.obs-footer{padding:9px 16px;border-top:1px solid color-mix(in srgb,currentColor 14%,transparent);flex-shrink:0;overflow-wrap:anywhere}.obs-error{padding:12px;color:var(--obs-danger);border:1px solid color-mix(in srgb,var(--obs-danger) 60%,transparent);border-radius:6px;margin-bottom:12px}
.obs-result{width:100%;max-height:min(82vh,100vh - 120px);display:flex;flex-direction:column;min-height:0}.obs-result .obs-scroll{flex:auto}.obs-result pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere;margin:0}
.obs-input{border:1px solid color-mix(in srgb,currentColor 25%,transparent);background:transparent;border-radius:6px;padding:6px 9px;min-width:0;flex:1;width:100%}.obs-command{display:flex;gap:8px;margin-top:10px}.obs-path{font-family:ui-monospace,monospace;font-size:11px;overflow-wrap:anywhere}.obs-pending{margin-bottom:12px;white-space:pre-wrap}.obs-expanded{height:min(82vh,100vh - 120px);width:100%}.obs-result-actions{padding:12px 0;border-top:1px solid color-mix(in srgb,currentColor 14%,transparent);flex-shrink:0}
@container obs-content (min-width:415px){.obs-grid{grid-template-columns:repeat(4,minmax(0,1fr))}}
@container obs-content (max-width:649px){
  .obs-card{padding:6px 7px}.obs-card .obs-small{font-size:11px}.obs-value{font-size:16px}
  .obs-grid,.obs-chips{gap:5px}.obs-chip{padding:2px 5px;font-size:11px}
  .obs-card:last-child:nth-child(odd){grid-column:span 2}
}
@container obs-content (max-width:414px){
  .obs-card{display:grid;grid-template-columns:1fr auto;align-items:center;column-gap:4px}
  .obs-card .obs-muted{grid-column:1/-1}
}
@media(max-width:480px){.obs-header,.obs-scroll{padding:12px}.obs-command{flex-wrap:wrap}}
@media(max-height:610px){.obs-pane,.obs-result{overflow-y:auto}.obs-pane .obs-scroll,.obs-result .obs-scroll{min-height:120px}}
`
/** Native Desktop commands do not submit prompts or alter the conversation. */
export function setup(ctx: GuiContext): () => void {
  const confirmationOwner = getOwner()
  const confirm = (plan: { title: string; message: string }, signal: AbortSignal): Promise<boolean> => new Promise(resolve => {
    if (signal.aborted) { resolve(false); return }
    runWithOwner(confirmationOwner, () => createRoot(dispose => {
      let settled = false
      const finish = (accepted: boolean) => {
        if (settled) return
        settled = true; signal.removeEventListener('abort', abort); resolve(accepted); dispose()
      }
      const abort = () => finish(false)
      onCleanup(() => { signal.removeEventListener('abort', abort); if (!settled) { settled = true; resolve(false) } })
      signal.addEventListener('abort', abort, { once: true })
      const title = safeText(plan.title), description = safeText(plan.message)
      const action = title === 'Apply fix?' ? 'Apply fix' : title === 'Update TrajViz Obs?' ? 'Update' : 'Run'
      try {
        if (typeof document === 'undefined') {
          void ctx.dialogs.confirm({ title, description, confirm: action, cancel: 'Cancel' }).then(finish, abort)
          return
        }
        // Keep shortcuts local to the review. Never listen on the composer or
        // accept a repeated Enter from the command that opened this dialog.
        const Review = () => {
          let body: HTMLDivElement | undefined
          onMount(() => body?.focus())
          onCleanup(() => { if (!settled) abort() })
          const key = (event: KeyboardEvent) => {
            if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return
            if (!['Enter', 'Escape', 'y', 'n'].includes(event.key)) return
            const button = (event.target as HTMLElement)?.closest('button')
            if (button && event.key === 'Enter' && !event.repeat) return
            event.stopPropagation()
            event.preventDefault()
            if (!event.repeat) finish(event.key === 'Enter' || event.key === 'y')
          }
          return <ctx.ui.Dialog title={title} size="large">
            <div class="obs-ui obs-result" ref={body} tabIndex={-1} onKeyDown={key} aria-keyshortcuts="Enter y Escape n">
              <div class="obs-scroll"><div class="obs-line">{description}</div></div>
              <footer class="obs-footer obs-row">
                <button class="obs-button obs-tone-info" onClick={() => finish(true)}>{action}</button>
                <button class="obs-button" onClick={abort}>Cancel</button>
                <span class="obs-small obs-muted">Enter/y confirm · Esc/n cancel</span>
              </footer>
            </div>
          </ctx.ui.Dialog>
        }
        const dialog = ctx.dialogs.open(() => <Review />)
        onCleanup(() => dialog.close())
      } catch { abort() }
    }))
  })
  const [revision, setRevision] = createSignal(0)
  const settings = () => ({ watch: ctx.stores.settings.value.watch ?? (ctx.options.watch !== false), statusline: ctx.stores.settings.value.statusline ?? (ctx.options.statusline === true) })
  const notice = (text: string, error = false) => { ctx.toast.show({ title: 'TrajViz Obs', description: safeText(text), variant: error ? 'error' : 'default' }) }
  const controller = new GuiController({
    changed: () => setRevision(value => value + 1), notice,
    updateNoticeStorage: { read: key => ctx.stores.updateNotices.value.values[key], write: (key, value) => ctx.stores.updateNotices.set({ values: { ...ctx.stores.updateNotices.value.values, [key]: value } }) },
    confirm,
  }, ctx.signal)
  const key = `${ctx.id}:${PANEL}`
  const origin = (session: SessionRef): GuiOrigin => ({ key: session.key, id: session.id, client: () => session.server.client, connected: () => session.server.connected, current: () => ctx.sessions.current()?.key === session.key, location: () => session.location, server: session.server.name })
  const read = <T,>(get: () => T): T => { revision(); return get() }
  const active = () => ctx.sessions.current()
  const currentOrigin = async (): Promise<GuiOrigin> => {
    const session = active()
    if (session) return origin(session)
    const server = ctx.servers.list().map(id => ctx.servers.get(id)).find(server => server?.builtin)
    if (!server) throw new Error('Open a project or connect a server first.')
    return { key: `${server.id}\nhome`, id: 'home', client: () => server.client, connected: () => server.connected, location: () => undefined, server: server.name }
  }
  const openPane = (session?: SessionRef) => {
    const target = session ?? active()
    if (!target) { notice('Open a session before opening the live pane.', true); return }
    const started = performance.now()
    let outcome: 'success' | 'error' = 'error'
    try { ctx.layout.open(key, target); outcome = 'success' }
    finally { controller.interaction(origin(target), 'pane', outcome, started) }
  }
  const openURL = (value: string) => {
    try {
      const url = new URL(value)
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only HTTP dashboard URLs can be opened.')
      ctx.system.openExternal(url.href)
    } catch (error) { notice(errorText(error), true) }
  }
  const copy = async (text: string, label: string) => {
    try { await ctx.system.copy(text); notice(`${label} copied.`) }
    catch (error) { notice(`Copy failed. ${errorText(error)}`, true) }
  }
  const selectedModel = () => {
    const model = ctx.screen.current()?.composer.model()
    return model ? { providerID: model.providerID, id: model.modelID, ...(model.variant === undefined ? {} : { variant: model.variant }) } : undefined
  }
  function showResult(id: string, back?: PageRequest) { ctx.dialogs.open(dialog => <ctx.ui.Dialog title={`TrajViz Obs · ${read(() => controller.jobs.get(id)?.args) || 'Overview'}`} size="x-large"><Result id={id} back={back} close={() => dialog.close()} /></ctx.ui.Dialog>) }
  async function command(raw = '', session?: SessionRef, follow = false): Promise<void> {
    try {
      let args = raw.trim().replace(/^\/obs(?:\s+|$)/, '')
      const invalid = validateArguments(args)
      if (invalid) {
        const feature = usageFeature(args), started = performance.now()
        if (feature) void (session ? Promise.resolve(origin(session)) : currentOrigin())
          .then(source => controller.interaction(source, feature, 'rejected', started)).catch(() => {})
        throw new Error(invalid)
      }
      const source = session ? origin(session) : await currentOrigin(), parsed = parseArgs(args)
      if (parsed.sub !== 'update' && parsed.sub !== 'cancel') controller.checkUpdateNotice(source)
      if (parsed.sub === 'cancel') { await controller.cancel(source); return }
      if (parsed.sub === 'watch' || parsed.sub === 'statusline') {
        const option = parsed.positional[0]
        if (parsed.positional.length > 1 || option && !['on', 'off'].includes(option) || Object.keys(parsed.flags).length || parsed.passthrough.length) throw new Error(`Usage: /obs ${parsed.sub} [on|off]`)
        const enabled = option ? option === 'on' : !settings()[parsed.sub]
        const started = performance.now()
        let outcome: 'success' | 'error' = 'error'
        try { ctx.stores.settings.set({ ...ctx.stores.settings.value, [parsed.sub]: enabled }); outcome = 'success' }
        finally { controller.interaction(source, parsed.sub, outcome, started) }
        notice(parsed.sub === 'watch' ? watchLabel(enabled) : `${parsed.sub} ${enabled ? 'on' : 'off'}`)
        if (enabled && source.id !== 'home' && !controller.refreshing(source)) void controller.refresh(source)
        return
      }
      if (follow) {
        if (parsed.sub === 'auto_fix' && controller.target(source).id !== source.id) notice('Auto-fix uses the current session. Saved sessions are read-only.')
        args = controller.follow(source, args)
      }
      if (parsed.sub === 'pane') {
        if (parsed.positional[0] === 'close') { const target = session ?? active(); if (target) ctx.layout.close(key, target); return }
        const target = session ?? active()
        if (!target) {
          controller.interaction(source, 'pane', 'rejected', performance.now())
          throw new Error('Open a session before opening the live pane.')
        }
        openPane(target)
        if (parsed.flags.session) { const run = controller.start(source, args.replace(/^pane\b/, 'overview'), selectedModel(), true); await run.done }
        else await controller.refresh(source)
        return
      }
      const run = controller.start(source, args, selectedModel())
      showResult(run.id)
      await run.done
      const job = controller.jobs.get(run.id)
      if (job?.url && ctx.options.openBrowser === true) openURL(job.url)
    } catch (error) { notice(errorText(error), true) }
  }

  function Result(props: { id: string; back?: PageRequest; close(): void }) {
    const job = () => read(() => controller.jobs.get(props.id))
    const page = () => resultNavigation(job()?.args ?? '', job()?.data, props.back)
    const go = (request?: PageRequest) => {
      const current = job()
      if (!current || current.pending || !request) return
      try { const run = controller.start(current.origin, request.args, selectedModel()); props.close(); showResult(run.id, request.back) }
      catch (error) { notice(errorText(error), true) }
    }
    const overview = () => {
      const current = job()
      return current?.snapshot && !current.snapshot.empty && parseArgs(current.args).sub === 'overview' ? current.snapshot : undefined
    }
    const [issues, setIssues] = createSignal(false)
    let scroll: HTMLDivElement | undefined
    const toggleIssues = () => { setIssues(value => !value); scroll?.scrollTo({ top: 0 }); scroll?.focus() }
    const livePane = () => {
      const current = job(), session = active()
      if (!current || !session || current.origin.key !== session.key) { notice('Return to the result’s session to open its live pane.'); return }
      if (current.target && !controller.restoreResult(origin(session), current.id)) { notice('This result is no longer available. Run its command again.'); return }
      props.close(); openPane(session); void controller.refresh(origin(session))
    }
    return <div class="obs-ui obs-result">
      <Show when={job()?.pending}><div class="obs-muted obs-small" role="status">Working…</div></Show>
      <div class="obs-scroll" ref={scroll} tabIndex={0} aria-label="Command result">
        <Show when={overview()} fallback={
          <pre aria-live="polite"><For each={resultFragments(job()?.text || 'Loading…', job()?.snapshot, job()?.data)}>{fragment =>
            <span class={`obs-tone-${fragment.tone ?? 'neutral'}${fragment.emphasis === 'key' ? ' obs-key' : fragment.emphasis === 'value' ? ' obs-emphasis' : ''}`}>{fragment.text}</span>
          }</For></pre>
        }>{snapshot => <>
          <Show when={issues()}><button type="button" class="obs-button obs-section" onClick={toggleIssues}>← Back to overview</button></Show>
          <DesktopDiagnostics snapshot={snapshot()} tab={issues() ? 2 : 0} openIssues={toggleIssues} />
        </>}</Show>
        <Show when={job()?.path && !job()?.text.includes(job()!.path!)}><p class="obs-path obs-muted">Saved on the server: {job()?.path}</p></Show>
      </div>
      <footer class="obs-result-actions obs-row">
        <Show when={job()?.pending}><ctx.ui.Button onClick={() => { const current = job(); if (current) void controller.cancel(current.origin) }}>Cancel</ctx.ui.Button></Show>
        <Show when={job()?.url}><ctx.ui.Button onClick={() => openURL(job()!.url!)}>Open dashboard</ctx.ui.Button><ctx.ui.Button onClick={() => { void copy(job()!.url!, 'Dashboard URL') }}>Copy URL</ctx.ui.Button></Show>
        <Show when={page()}>{current => <>
          <Show when={current().previous || current().next}><ctx.ui.Button disabled={!current().previous} onClick={() => go(current().previous)}>Previous</ctx.ui.Button></Show>
          <span class="obs-small obs-muted">{current().label}</span>
          <Show when={current().previous || current().next}><ctx.ui.Button disabled={!current().next} onClick={() => go(current().next)}>Next</ctx.ui.Button></Show>
        </>}</Show>
        <ctx.ui.Button onClick={livePane}>Live pane</ctx.ui.Button>
        <ctx.ui.Button disabled={job()?.pending || !job()?.text} onClick={() => { void copy(job()?.text ?? '', 'Result') }}>
          {issues() ? 'Copy overview' : 'Copy result'}
        </ctx.ui.Button>
        <ctx.ui.Button onClick={props.close}>Close</ctx.ui.Button>
      </footer>
    </div>
  }

  function PaneView(props: { session: SessionRef; expanded?: boolean; close?(): void }) {
    const source = () => origin(props.session)
    const view = () => read(() => controller.view(source()))
    const snapshot = () => read(() => controller.snapshot(source()))
    const error = () => read(() => controller.error(source()))
    const refreshing = () => read(() => controller.refreshing(source()))
    const job = () => read(() => { const id = controller.view(source()).running; return id ? controller.jobs.get(id) : undefined })
    const updated = () => { const snap = snapshot(); return snap && !snap.empty ? `Updated ${localTime(snap.generated_at)}` : 'Waiting for session data' }
    const [input, setInput] = createSignal('')
    let scroll: HTMLDivElement | undefined
    onMount(() => { if (props.expanded) scroll?.focus() })
    const refresh = () => { if (!refreshing()) void controller.refreshPane(source()) }
    const toggleWatch = () => { void command('watch', props.session) }
    const dashboard = () => { if (!job()) void command('dashboard', props.session, true) }
    const selectTab = (index: number) => { controller.selectTab(source(), index); scroll?.scrollTo({ top: 0 }) }
    const expand = () => {
      const session = props.session, started = performance.now()
      let outcome: 'success' | 'error' = 'error'
      try {
        ctx.dialogs.open(dialog => <ctx.ui.Dialog title="TrajViz Obs" size="x-large"><div class="obs-expanded"><PaneView session={session} expanded close={() => dialog.close()} /></div></ctx.ui.Dialog>)
        outcome = 'success'
      } finally { controller.interaction(origin(session), 'pane.expand', outcome, started) }
    }
    createEffect(() => {
      const current = source()
      if (!snapshot() && !error() && !refreshing()) void controller.refresh(current)
    })
    const close = () => props.close ? props.close() : ctx.layout.close(key, props.session)
    const title = () => { const snap = snapshot(); return snap && !snap.empty && snap.title ? safeText(snap.title) : '' }
    const targetLabel = () => { const selected = view().selected; return selected?.selector ? 'Saved capture' : selected?.id && selected.id !== props.session.id ? 'Selected session' : 'Current session' }
    const focusTab = (event: KeyboardEvent, index: number) => {
      selectTab(index)
      ;(event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('[role="tab"]')[index]?.focus()
    }
    const selectKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey ||
        (event.target as HTMLElement)?.closest('input,textarea,select,[contenteditable]')) return
      if (/^[1-7]$/.test(event.key)) { event.preventDefault(); selectTab(Number(event.key) - 1) }
      else if (event.key === 'ArrowRight' && (event.target as HTMLElement)?.getAttribute('role') === 'tab') { event.preventDefault(); focusTab(event, (view().tab + 1) % TABS.length) }
      else if (event.key === 'ArrowLeft' && (event.target as HTMLElement)?.getAttribute('role') === 'tab') { event.preventDefault(); focusTab(event, (view().tab + TABS.length - 1) % TABS.length) }
      else if ((event.key === 'Home' || event.key === 'End') && (event.target as HTMLElement)?.getAttribute('role') === 'tab') { event.preventDefault(); focusTab(event, event.key === 'Home' ? 0 : TABS.length - 1) }
      else {
        const actions: Record<string, () => void> = { r: refresh, w: toggleWatch, d: dashboard, f: props.expanded ? close : expand, x: close }
        if (!Object.hasOwn(actions, event.key)) return
        event.preventDefault()
        if (!event.repeat) actions[event.key]!()
      }
      event.stopPropagation()
    }
    return <div class="obs-ui obs-pane" onKeyDown={selectKey} aria-keyshortcuts="1 2 3 4 5 6 7 r w d f x">
      <header class="obs-header"><h2 class="obs-heading">TrajViz Obs</h2><div class="obs-muted obs-small">{targetLabel()}{title() && title() !== targetLabel() ? ' · ' + title() : ''}</div>
        <div class="obs-row obs-actions">
          <ctx.ui.Button disabled={refreshing()} onClick={refresh}>{refreshing() ? 'Refreshing…' : 'Refresh'}</ctx.ui.Button>
          <button class="obs-button" aria-pressed={settings().watch} onClick={toggleWatch}>{watchLabel(settings().watch)}</button>
          <ctx.ui.Button disabled={!!job()} onClick={dashboard}>Dashboard</ctx.ui.Button>
          <Show when={!props.expanded}><ctx.ui.Button onClick={expand}>Expand</ctx.ui.Button></Show>
          <ctx.ui.Button onClick={close}>{props.expanded ? 'Collapse' : 'Close'}</ctx.ui.Button>
        </div>
        <nav class="obs-tabs" role="tablist" aria-label="Diagnostic views"><For each={TABS}>{(tab, index) => <button class="obs-button obs-tab" role="tab" aria-selected={view().tab === index()} tabIndex={view().tab === index() ? 0 : -1} aria-controls={`obs-${props.expanded ? 'expanded-' : ''}${props.session.id}-content`} onClick={() => selectTab(index())}>{tab}</button>}</For></nav>
      </header>
      <div class="obs-scroll" ref={scroll} tabIndex={0} role="tabpanel" id={`obs-${props.expanded ? 'expanded-' : ''}${props.session.id}-content`} aria-label={TABS[view().tab]}>
        <Show when={error()}><div class="obs-error" role="alert">{error()} <ctx.ui.Button onClick={() => { void controller.refreshPane(source()) }}>Retry</ctx.ui.Button></div></Show>
        <Show when={job()}><div class="obs-pending" role="status">{job()?.text}<div><ctx.ui.Button onClick={() => { void controller.cancel(source()) }}>Cancel</ctx.ui.Button></div></div></Show>
        <DesktopDiagnostics snapshot={snapshot()} tab={view().tab} openIssues={() => selectTab(2)} />
      </div>
      <footer class="obs-footer"><div class="obs-muted obs-small" role="status">{updated()}{view().selected?.selector ? ' · refresh saved captures manually' : ''}</div><form class="obs-command" onSubmit={event => { event.preventDefault(); const args = input().trim(); if (args) { setInput(''); void command(args, props.session, true) } }}><input class="obs-input" aria-label="Obs command" placeholder="Command, e.g. issues or label --max-steps 10" value={input()} onInput={event => setInput(event.currentTarget.value)} /><ctx.ui.Button type="submit">Run</ctx.ui.Button><ctx.ui.Button type="button" onClick={() => { void command('help', props.session) }}>Help</ctx.ui.Button></form></footer>
    </div>
  }

  ctx.add(Style, css)
  ctx.add(Command, { id: 'obs', title: 'TrajViz Obs', description: 'Inspect session health, tools, agents, and context', group: 'TrajViz Obs', slash: { name: 'obs', arguments: true }, run: args => command(args) })
  const panelTab = { id: PANEL, title: 'TrajViz Obs', closable: 'compact' as const, tabbable: true }
  ctx.add(Panel, { id: PANEL, region: 'side', wide: true, mobile: { title: 'TrajViz Obs', order: 50, kind: 'menu', icon: 'window-analytics' }, list: input => input.open.includes(PANEL) ? [panelTab] : [],
    close: ({ session }) => controller.interaction(origin(session), 'pane.close', 'success', performance.now()),
    restore: ({ session }) => openPane(session),
    render: (props: PanelProps) => <ErrorBoundary fallback={(_, reset) => <div class="obs-ui obs-scroll" role="alert"><p>Unable to draw the pane.</p><ctx.ui.Button onClick={reset}>Retry</ctx.ui.Button><ctx.ui.Button onClick={() => ctx.layout.close(key, props.session)}>Close</ctx.ui.Button></div>}><PaneView session={props.session} /></ErrorBoundary> })
  ctx.add(MenuItem, { menu: 'session.panel', id: 'open', title: 'TrajViz Obs', icon: 'window-analytics', run: () => openPane() })
  ctx.add(ComposerPill, { id: 'status', show: input => settings().statusline ? { label: read(() => statusText(controller.snapshot(origin(input.session)))), title: 'TrajViz Obs', icon: 'window-analytics', run: () => openPane(input.session) } : undefined })

  // Keep a responder on every authenticated host, including while the pane/watch is closed.
  createEffect(() => { revision(); controller.cancelStaleUpdates() })
  createKeyed(() => ctx.servers.list().map(id => ctx.servers.get(id)).filter((server): server is NonNullable<typeof server> => !!server).map(server => ({ server, client: server.client })), hosts => {
    for (const { server, client } of hosts) {
      const rpc = client.rpc(Obs)
      const changed = (id: string) => {
        const session = active()
        if (!settings().watch || !session || session.server.client !== client) return
        const source = origin(session), target = controller.target(source)
        if (target.selector) return
        if ((ctx.layout.state(key, session) === 'visible' || settings().statusline) && (target.id === id || server.data.session.family(target.id).includes(id))) controller.schedule(source)
      }
      const stopChanged = rpc.events.on('changed', event => changed(event.data.sessionID))
      const stopProgress = rpc.events.on('progress', event => controller.progress(event.data.runID, event.data.text))
      const requests = new Map<string, AbortController>()
      const stopCapture = rpc.events.on('capture', event => {
        if (server.client !== client || requests.has(event.data.requestID)) return
        const request = new AbortController(); requests.set(event.data.requestID, request)
        const signal = AbortSignal.any([ctx.signal, request.signal, AbortSignal.timeout(15_000)])
        void (async () => {
          try {
            const source = await captureSession(client, event.data.sessionID, signal)
            if (server.client !== client) return
            await rpc.sync({ source, requestID: event.data.requestID }, { location: { directory: source.directory }, signal })
          } catch { /* A closed session or another window can finish this request first. */ }
          finally { requests.delete(event.data.requestID) }
        })()
      })
      const stopNative = server.data.listen(({ details }) => {
        if (details.type === 'server.connected') {
          controller.cancelStaleUpdates(client)
          controller.resetInteractionConsent(client)
        } else if (/^session\.(?:step\.|execution\.|compaction\.|tool\.|usage\.|revert\.|deleted|moved)/.test(details.type)) {
          const data = details.data as { sessionID?: unknown }
          if (typeof data.sessionID === 'string') changed(data.sessionID)
        }
      })
      onCleanup(() => { stopChanged(); stopProgress(); stopCapture(); stopNative(); for (const request of requests.values()) request.abort() })
    }
    const session = active()
    if (session && (settings().statusline || ctx.layout.state(key, session) === 'visible')) controller.schedule(origin(session))
  }, { equals: (before, after) => before.length === after.length && before.every((host, index) => host.client === after[index]?.client) })
  createEffect(() => {
    const session = active()
    if (settings().statusline && session) {
      const source = origin(session)
      if (!read(() => controller.snapshot(source)) && !read(() => controller.error(source)) && !controller.refreshing(source)) void controller.refresh(source)
    }
  })
  return () => controller.dispose()
}

export default Plugin.define({ ...declaration, setup })
