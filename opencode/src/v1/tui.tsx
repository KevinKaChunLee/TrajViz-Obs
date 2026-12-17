import type { TuiPluginApi, TuiPluginModule } from '@opencode-ai/plugin/tui'
import type { ScrollBoxRenderable } from '@opentui/core'
import { useKeyboard, useTerminalDimensions } from '@opentui/solid'
import { createEffect, createSignal, For, on, Show } from 'solid-js'
import { z } from 'zod'
import { Backend } from '../backend.js'
import { openDashboard } from '../open-dashboard.js'
import type { CommandResult } from '../rpc.js'
import { parseArgs } from '../shared/args.js'
import { commandText, errorMessage, metrics, safeText, sections, statusText, TABS } from '../tui-model.js'
import { currentSession, registerCommands, terminalHost } from './host.js'
import { TerminalController } from './controller.js'

const options = z.object({
  python: z.string().min(1).optional(), trajvizSource: z.string().min(1).optional(), cacheRoot: z.string().min(1).optional(),
  llm: z.literal('env').optional(), labelMaxSteps: z.number().int().min(1).max(10000).optional(), openBrowser: z.boolean().optional(),
  watch: z.boolean().optional(), statusline: z.boolean().optional(), dashboardPort: z.number().int().min(0).max(65535).optional(),
}).strict()

function confirm(api: TuiPluginApi, title: string, message: string, signal: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    const cancel = () => finish(false)
    function finish(accepted: boolean) {
      signal.removeEventListener('abort', cancel)
      resolve(accepted)
      api.ui.dialog.clear()
    }
    if (signal.aborted) return resolve(false)
    signal.addEventListener('abort', cancel, { once: true })
    api.ui.dialog.replace(() => api.ui.DialogConfirm({ title, message: safeText(message), onConfirm: () => finish(true), onCancel: cancel }),
      () => { signal.removeEventListener('abort', cancel); resolve(false) })
    api.ui.dialog.setSize('xlarge')
  })
}

const plugin: TuiPluginModule = {
  id: 'trajviz-obs',
  async tui(api, config) {
    const settings = options.parse(config ?? {})
    const { signal } = api.lifecycle
    const [watch, setWatch] = createSignal(api.kv.get('obs.watch', settings.watch ?? true))
    const [status, setStatus] = createSignal(api.kv.get('obs.statusline', settings.statusline ?? false))
    const [pane, setPane] = createSignal<string>()
    const [latest, setLatest] = createSignal<CommandResult>()
    const theme = () => api.theme.current
    const notify = (message: string) => api.ui.toast({ title: 'TrajViz Obs', message: safeText(message), duration: 3500 })
    const preference = (name: 'watch' | 'statusline', value?: boolean) => {
      if (value !== undefined) {
        api.kv.set('obs.' + name, value)
        if (name === 'watch') setWatch(value)
        else setStatus(value)
        if (value) scheduleRefresh(currentSession(api), 'initial', 0)
      }
      return name === 'watch' ? watch() : status()
    }
    // OpenCode fills state.path during initial sync, after loading plugins.
    let host: TerminalController | undefined
    function controller() {
      const directory = api.state.path.directory || process.cwd()
      if (!host) host = new TerminalController(new Backend(terminalHost(api, directory), settings), {
        confirm: (title, message, signal) => confirm(api, title, message, signal), notify, preference,
        closePane: () => setPane(undefined),
      }, signal)
      if (host.backend.ctx.location.directory !== directory) throw new Error('The OpenCode directory changed. Reopen the terminal to use Obs here.')
      return host
    }
    function show(result: CommandResult, args: string) {
      const [tab, setTab] = createSignal(0)
      let scroll: ScrollBoxRenderable | undefined
      const select = (index: number) => { setTab(index); scroll?.scrollTo(0); host?.track('pane.tab') }
      const fullText = safeText(commandText(result))
      const text = fullText.length <= 64000 ? fullText : fullText.slice(0, 64000) + '\nDisplay clipped. Use /obs json for full session data.'
      const snapshot = result.snapshot
      const open = () => { if (result.url) void openDashboard(result.url, notify) }
      if (settings.openBrowser) open()
      const Result = () => {
        const size = useTerminalDimensions()
        // The native dialog reserves a quarter of the terminal above its content.
        const rows = () => {
          const { width, height } = size()
          const available = Math.floor(height * 0.75) - (snapshot ? (width < 82 ? 10 : 9) : 6)
          const lines = snapshot ? 25 : text.split('\n').reduce((n, s) => n + 1 + Math.floor(s.length / Math.max(12, Math.min(90, width - 18))), 0)
          return Math.max(3, Math.min(25, available, lines))
        }
        useKeyboard(event => {
          if (event.ctrl || event.meta || event.shift) return
          if (event.name === 'o') open()
          if (snapshot && /^[1-7]$/.test(event.name)) select(Number(event.name) - 1)
          if (event.name === 'up' || event.name === 'down') scroll?.scrollBy(event.name === 'up' ? -2 : 2)
          if (event.name === 'pageup' || event.name === 'pagedown') scroll?.scrollBy(event.name === 'pageup' ? -1 : 1, 'viewport')
        })
        return <box flexDirection="column" paddingX={2} paddingBottom={1} gap={1}>
          <text fg={theme().primary}><b>TrajViz Obs · {snapshot ? TABS[tab()] : safeText(parseArgs(args).sub)}</b></text>
          <Show when={snapshot}>
            <box flexDirection="row" flexWrap="wrap" columnGap={2}>
              <For each={TABS}>{(name, i) => <text fg={i() === tab() ? theme().accent : theme().textMuted}
                onMouseDown={() => select(i())}>{i() + 1} {name}</text>}</For>
            </box>
          </Show>
          <scrollbox ref={scroll} height={rows()} scrollX={false} contentOptions={{ gap: 1 }}>
            <Show when={snapshot} fallback={<text fg={theme().text}>{text}</text>}>
              <Show when={snapshot && !snapshot.empty && tab() === 0}>
                <box flexDirection="row" flexWrap="wrap" columnGap={3}>
                  <For each={snapshot && !snapshot.empty ? metrics(snapshot) : []}>{item =>
                    <text fg={theme().text}>{item.label} <span style={{ fg: theme().primary }}>{item.value}</span></text>}</For>
                </box>
              </Show>
              <For each={sections(snapshot, tab(), 64)}>{section => <box flexDirection="column">
                <text fg={theme().accent}>{section.title}</text>
                <text fg={theme().text}>{section.lines.join('\n')}</text>
              </box>}</For>
            </Show>
          </scrollbox>
          <box flexDirection="row" flexWrap="wrap">
            <Show when={result.url}><text fg={theme().accent} onMouseDown={open}>o Open URL · </text></Show>
            <text fg={theme().textMuted}>{snapshot ? '1–7 switch tabs · ' : ''}↑↓ scroll · Esc close</text>
          </box>
        </box>
      }
      api.ui.dialog.replace(() => <Result />)
      api.ui.dialog.setSize('xlarge')
    }
    async function run(args: string) {
      const id = currentSession(api), active = controller()
      const progress = setTimeout(() => notify('Working…  /obs cancel to stop'), 750)
      try {
        const result = await active.run(id, args)
        if (signal.aborted || currentSession(api) !== id) return
        if (result.snapshot && result.sessionID === id) {
          setLatest(result)
          if (parseArgs(args).sub === 'pane') setPane(id)
        }
        show(result, args)
      } finally { clearTimeout(progress) }
    }
    const unregister = registerCommands(api, args => {
      void run(args).catch(error => { if (!signal.aborted) notify(errorMessage(error)) })
    })
    const selected = (id: string) => latest()?.sessionID === id ? latest()?.snapshot : undefined
    api.slots.register({ slots: {
      sidebar_content: (_ctx, props) => <Show when={pane() === props.session_id && selected(props.session_id)}>
        {snapshot => <box flexDirection="column">
          <text fg={theme().primary}><b>TrajViz Obs</b> · {watch() ? 'live' : 'paused'}</text>
          <Show when={!snapshot().empty} fallback={<text fg={theme().textMuted}>Awaiting first turn</text>}>
            <For each={metricsForSidebar(snapshot())}>{row => <text fg={theme().text}>{row.label}  {row.value}</text>}</For>
          </Show>
          <text fg={theme().textMuted}>/obs for details</text>
        </box>}
      </Show>,
      session_prompt_right: (_ctx, props) => {
        // Opening a saved session need not emit session.idle. A fast initial
        // turn can also finish before the terminal switches away from home.
        createEffect(on(() => props.session_id, id => scheduleRefresh(id, 'initial')))
        return <Show when={status() && selected(props.session_id)}>
          {snapshot => <text fg={theme().primary}>{statusText(snapshot())}</text>}
        </Show>
      },
    } })
    let refresh: ReturnType<typeof setTimeout> | undefined
    const invalidated = api.event.on('message.updated', e => host?.backend.invalidate(e.properties.info.sessionID))
    const idle = api.event.on('session.idle', e => scheduleRefresh(e.properties.sessionID, 'idle'))
    function scheduleRefresh(id: string, reason: 'initial' | 'idle', delay = 500) {
      // Pausing live updates still allows the status line to load once for each session.
      const visible = () => !signal.aborted && id !== 'home' && id === currentSession(api)
        && (watch() ? pane() === id || status() : reason === 'initial' && status())
      if (!visible()) return
      clearTimeout(refresh)
      refresh = setTimeout(async () => {
        if (!visible()) return
        if (host?.busy) return scheduleRefresh(id, reason)
        try {
          const backend = controller().backend
          backend.invalidate(id)
          const snapshot = await backend.withSources(false, () => backend.snapshot(id, signal))
          if (visible()) setLatest({ sessionID: id, snapshot, text: '' })
        } catch (error) { if (!signal.aborted) notify(errorMessage(error)) }
      }, delay)
    }
    api.lifecycle.onDispose(async () => {
      clearTimeout(refresh)
      unregister(); invalidated(); idle()
      await host?.close()
    })
  },
}

function metricsForSidebar(snapshot: NonNullable<CommandResult['snapshot']>) {
  return snapshot.empty ? [] : metrics(snapshot)
}

export default plugin
