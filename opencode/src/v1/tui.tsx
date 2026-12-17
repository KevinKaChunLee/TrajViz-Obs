import type { TuiPluginApi, TuiPluginModule } from '@opencode-ai/plugin/tui'
import type { ScrollBoxRenderable } from '@opentui/core'
import { useKeyboard, useTerminalDimensions } from '@opentui/solid'
import { createEffect, createSignal, For, on, onCleanup, Show } from 'solid-js'
import { z } from 'zod'
import { Backend } from '../backend.js'
import { openDashboard } from '../open-dashboard.js'
import { comparisonTone, healthRowLabel, healthRowTone, metricTone, type Tone } from '../presentation.js'
import type { CommandResult } from '../rpc.js'
import { parseArgs, quoteOption } from '../shared/args.js'
import { commandUsageOutcome } from '../telemetry.js'
import { commandText, errorMessage, metricName, metrics, watchLabel, safeText, sections, statusText, TABS, type Section } from '../tui-model.js'
import { currentSession, registerCommands, terminalHost } from './host.js'
import { TerminalController } from './controller.js'

const options = z.object({
  python: z.string().min(1).optional(), trajvizSource: z.string().min(1).optional(), cacheRoot: z.string().min(1).optional(),
  llm: z.literal('env').optional(), labelMaxSteps: z.number().int().min(1).max(10000).optional(), openBrowser: z.boolean().optional(),
  watch: z.boolean().optional(), statusline: z.boolean().optional(), dashboardPort: z.number().int().min(0).max(65535).optional(),
}).strict()

type Summary = NonNullable<CommandResult['snapshot']>
type Pin = { selection: string; path?: string; owner: string; sessionID: string; snapshot: Summary; saved: boolean }

function palette(api: TuiPluginApi) {
  const key = { danger: 'error', agent: 'accent', neutral: 'text', info: 'primary', warning: 'warning', success: 'success', muted: 'textMuted' } as const
  const plain = process.env.NO_COLOR !== undefined || process.env.TERM === 'dumb'
  return (tone: Tone | 'muted' = 'neutral') => api.theme.current[plain ? 'text' : key[tone]]
}

function dialogScroll(api: TuiPluginApi, scroll: () => ScrollBoxRenderable | undefined) {
  // Otherwise OpenCode's page keys can dismiss a confirmation and scroll
  // the underlying conversation. Own them only while this dialog is mounted.
  onCleanup(api.keymap.registerLayer({
    mode: 'modal', priority: 100,
    bindings: ['up', 'down', 'pageup', 'pagedown'].map(key => ({ key, cmd: () => {
      if (key === 'up' || key === 'down') scroll()?.scrollBy(key === 'up' ? -2 : 2)
      else scroll()?.scrollBy(key === 'pageup' ? -1 : 1, 'viewport')
    } })),
  }))
}

function textRows(text: string, columns: number) {
  return text.split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(Bun.stringWidth(line) / columns)), 0)
}

// The host's DialogConfirm clips long plans. Scroll the review text only so
// both choices remain visible, and let the dialog stack handle Escape.
function confirm(api: TuiPluginApi, title: string, message: string, signal: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    let settled = false
    const cancel = () => finish(false)
    function finish(accepted: boolean, close = true) {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', cancel)
      resolve(accepted)
      if (close) api.ui.dialog.clear()
    }
    if (signal.aborted) return resolve(false)
    const Review = () => {
      const size = useTerminalDimensions()
      const color = palette(api)
      const text = safeText(message)
      const rows = () => {
        const available = Math.floor(size().height * 0.75) - 9
        return Math.max(2, Math.min(18, available, textRows(text, Math.max(12, Math.min(90, size().width - 10)))))
      }
      let scroll: ScrollBoxRenderable | undefined
      dialogScroll(api, () => scroll)
      useKeyboard(event => {
        if (event.ctrl || event.meta || event.shift) return
        if (event.name === 'y' || event.name === 'return' || event.name === 'n') {
          event.preventDefault()
          if (!event.repeated) finish(event.name !== 'n')
        }
      })
      return <box flexDirection="column" paddingX={2} paddingBottom={1} gap={1}>
        <text fg={color('info')}><b>{safeText(title)}</b></text>
        <scrollbox ref={scroll} height={rows()} scrollX={false}>
          <text fg={color()}>{text}</text>
        </scrollbox>
        <box flexDirection="row" flexWrap="wrap" columnGap={2}>
          <text fg={color('agent')} onMouseDown={() => finish(true)}>[Enter/y Confirm]</text>
          <text fg={color()} onMouseDown={cancel}>[Esc/n Cancel]</text>
          <text fg={color('muted')}>↑↓ PgUp/PgDn scroll</text>
        </box>
      </box>
    }
    signal.addEventListener('abort', cancel, { once: true })
    api.ui.dialog.replace(() => <Review />, () => finish(false, false))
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
    const [pane, setPane] = createSignal<Pin>()
    const [latest, setLatest] = createSignal<CommandResult>()
    const [working, setWorking] = createSignal('')
    const color = palette(api)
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
    function selection(result: CommandResult, args: string) {
      if (!result.sessionID) return ''
      const { flags } = parseArgs(args)
      if (typeof flags.session !== 'string') return ''
      const capture = typeof flags['session-id'] === 'string' ? ' ' + quoteOption('session-id', flags['session-id']) : ''
      return ' ' + quoteOption('session', result.path ?? flags.session) + capture
    }
    function show(result: CommandResult, args: string, initialTab = 0, expanded = false) {
      const [tab, setTab] = createSignal(initialTab)
      const [full, setFull] = createSignal(expanded)
      const owner = currentSession(api), target = selection(result, args)
      let visible = true
      let scroll: ScrollBoxRenderable | undefined
      const select = (index: number) => { setTab(index); scroll?.scrollTo(0); host?.track('pane.tab') }
      const fullText = safeText(commandText(result))
      const text = fullText.length <= 64000 ? fullText : fullText.slice(0, 64000) + '\nDisplay clipped. Use /obs json for full session data.'
      const snapshot = result.snapshot
      const facts = snapshot && !snapshot.empty ? snapshot : undefined
      const body = (section: Section) => {
        if (facts && tab() === 0 && section.title === 'Health' && facts.health.length) {
          return <box flexDirection="row" flexWrap="wrap" columnGap={2}>
            <For each={facts.health}>{row => {
              const tone = healthRowTone(facts, row)
              const value = tone === 'neutral' ? '' : safeText(row.label) + ' · '
              return <text fg={color(tone)}>{metricName(row.metric)} {value}{healthRowLabel(facts, row)}</text>
            }}</For>
          </box>
        }
        if (facts && tab() === 0 && section.title === 'Top issues') {
          return <For each={section.lines}>{(line, i) => {
            const issue = i() < 3 ? facts.issues[i()] : undefined
            return <text fg={color(issue ? issue.kind === 'error' ? 'danger' : 'warning' : 'muted')}>{line}</text>
          }}</For>
        }
        const tone = section.title === 'Before and after' ? comparisonTone(facts?.auto_fix_comparison?.status)
          : section.title === 'Data quality' ? 'warning' : 'neutral'
        return <text fg={color(tone)}>{section.lines.join('\n')}</text>
      }
      const open = () => { if (result.url) void openDashboard(result.url, notify) }
      if (settings.openBrowser) open()
      const Result = () => {
        const size = useTerminalDimensions()
        dialogScroll(api, () => scroll)
        const [width, setWidth] = createSignal(0)
        const columns = () => Math.max(12, width() || size().width - 18)
        // The native dialog reserves a quarter of the terminal above its content.
        const rows = () => {
          const available = Math.floor(size().height * 0.75) - (snapshot ? (columns() < 82 ? 10 : 9) : 6)
          const max = full() ? available : 25
          return Math.max(3, Math.min(max, available, snapshot ? max : textRows(text, columns())))
        }
        useKeyboard(event => {
          if (event.ctrl || event.meta || event.shift) return
          if (!visible || event.repeated || currentSession(api) !== owner) return
          const key = event.name
          if (key === 'x') api.ui.dialog.clear()
          else if (key === 'o') open()
          else if (!snapshot) return
          else if (/^[1-7]$/.test(key)) select(Number(key) - 1)
          else if (key === 'w') {
            const value = preference('watch', !watch())
            host?.track('watch')
            notify(watchLabel(value))
          } else if (key === 'f') {
            setFull(value => !value)
            api.ui.dialog.setSize(full() ? 'xlarge' : 'large')
            host?.track('pane.expand')
          } else if (key === 'r' || key === 'd') {
            if (host?.busy) return
            if (key === 'r' && result.sessionID && !result.path) host?.backend.invalidate(result.sessionID)
            const next = (key === 'r' ? 'overview' : 'dashboard') + target
            notify(key === 'r' ? 'Refreshing…' : 'Starting dashboard…')
            void run(next, { visible: () => visible, tab, full }).catch(error => notify(errorMessage(error)))
          } else return
          event.preventDefault()
        })
        return <box flexDirection="column" paddingX={2} paddingBottom={1} gap={1}>
          <text fg={color('info')}><b>TrajViz Obs · {snapshot ? TABS[tab()] : safeText(parseArgs(args).sub)}</b></text>
          <Show when={snapshot}>
            <box flexDirection="row" flexWrap="wrap" columnGap={2}>
              <For each={TABS}>{(name, i) => <text fg={color(i() === tab() ? 'agent' : 'muted')}
                onMouseDown={() => select(i())}>{i() === tab() ? '▸' : ' '}{i() + 1}{columns() < 44 ? '' : ' ' + name}</text>}</For>
            </box>
          </Show>
          <scrollbox ref={scroll} height={rows()} scrollX={false} contentOptions={{ gap: 1 }}
            onSizeChange={() => { if (scroll) setWidth(scroll.width - 2) }}>
            <Show when={snapshot} fallback={<text fg={color()}>{text}</text>}>
              <Show when={facts && tab() === 0}>
                <box flexDirection="row" flexWrap="wrap" columnGap={3}>
                  <For each={facts && coloredMetrics(facts)}>{item =>
                    <text fg={color()}>{item.label} <span style={{ fg: color(item.tone) }}>{item.value}</span></text>}</For>
                </box>
              </Show>
              <For each={sections(snapshot, tab(), columns())}>{section => <box flexDirection="column">
                <text fg={color('agent')}><b>{section.title}</b></text>
                {body(section)}
              </box>}</For>
            </Show>
          </scrollbox>
          <box flexDirection="row" flexWrap="wrap">
            <Show when={result.url}><text fg={color('agent')} onMouseDown={open}>o Open URL · </text></Show>
            <text fg={color('muted')}>{snapshot
              ? `1–7 tabs · r Refresh · w ${watchLabel(watch())} · d Dashboard · f ${full() ? 'Restore' : 'Expand'} · x Close`
              : '↑↓ scroll · x/Esc close'}</text>
          </box>
        </box>
      }
      api.ui.dialog.replace(() => <Result />, () => { visible = false })
      api.ui.dialog.setSize(snapshot && !full() ? 'large' : 'xlarge')
    }
    let progress: ReturnType<typeof setInterval> | undefined
    async function run(args: string, parent?: { visible(): boolean; tab(): number; full(): boolean }) {
      const id = currentSession(api), active = controller()
      const { sub } = parseArgs(args)
      // The prompt stays usable for /obs cancel. A concurrent cancel or busy
      // reply must not take ownership of the running command's indicator.
      const started = performance.now()
      const timer = active.busy ? undefined : setInterval(() => {
        setWorking(`Obs · ${safeText(sub)} · ${Math.round((performance.now() - started) / 1000)}s · /obs cancel`)
      }, 1000)
      if (timer) progress = timer
      try {
        const result = await active.run(id, args)
        if (signal.aborted || currentSession(api) !== id || (parent && !parent.visible())) return
        if (result.snapshot && result.sessionID) {
          accept(result.sessionID, result.snapshot)
          if (sub === 'pane') {
            setPane({ path: result.path, selection: selection(result, args), owner: id, sessionID: result.sessionID, snapshot: result.snapshot, saved: !!result.path })
            notify('Pinned to the session sidebar. Widen the terminal if it is hidden.')
            return
          }
        }
        // A closed or superseded review must never reopen over the next dialog.
        if (sub === 'pane' || sub === 'cancel' || commandUsageOutcome(result) === 'cancelled') return notify(result.text)
        show(result, args, parent?.tab(), parent?.full())
      } finally {
        if (timer) {
          clearInterval(timer)
          progress = undefined
          setWorking('')
        }
      }
    }
    const unregister = registerCommands(api, args => {
      void run(args).catch(error => { if (!signal.aborted) notify(errorMessage(error)) })
    })
    const pinned = (id: string) => pane()?.owner === id ? pane() : undefined
    const selected = (id: string) => latest()?.sessionID === id ? latest()?.snapshot : undefined
    api.slots.register({ slots: {
      app_bottom: () => <Show when={working() && !api.ui.dialog.open}><text fg={color('info')}>{working()}</text></Show>,
      sidebar_content: (_ctx, props) => <Show when={pinned(props.session_id)}>
        {pin => <box flexDirection="column">
          <text fg={color('info')}><b>TrajViz Obs</b> · {pin().saved ? 'Saved' : watchLabel(watch())}</text>
          <Show when={pin().owner !== pin().sessionID}><text fg={color('muted')}>{safeText(pin().sessionID)}</text></Show>
          <Show when={!pin().snapshot.empty} fallback={<text fg={color('muted')}>Awaiting first turn</text>}>
            <For each={coloredMetrics(pin().snapshot)}>{row =>
              <text fg={color()}>{row.label}  <span style={{ fg: color(row.tone) }}>{row.value}</span></text>}</For>
          </Show>
          <box flexDirection="row" columnGap={1}>
            <text fg={color('info')} onMouseDown={() => {
              if (api.ui.dialog.open || pin().owner !== currentSession(api)) return
              const { selection, ...selected } = pin()
              show({ ...selected, text: '' }, 'overview' + selection)
            }}>[Open tabs]</text>
            <text fg={color('muted')} onMouseDown={() => { setPane(undefined); host?.track('pane.close') }}>[Close]</text>
          </box>
        </box>}
      </Show>,
      session_prompt_right: (_ctx, props) => {
        // Opening a saved session need not emit session.idle. A fast initial
        // turn can also finish before the terminal switches away from home.
        createEffect(on(() => props.session_id, id => scheduleRefresh(id, 'initial')))
        return <Show when={status() && selected(props.session_id)}>
          {snapshot => <text fg={color('info')}>{statusText(snapshot())}</text>}
        </Show>
      },
    } })
    // The status line always follows the active conversation. A pinned sidebar
    // can instead follow a different native session or show a saved capture.
    const refresh = new Map<string, ReturnType<typeof setTimeout>>()
    function accept(id: string, snapshot: Summary) {
      clearTimeout(refresh.get(id))
      refresh.delete(id)
      if (id === currentSession(api)) setLatest({ sessionID: id, snapshot, text: '' })
      setPane(pin => pin?.sessionID === id ? { ...pin, snapshot } : pin)
    }
    const invalidated = api.event.on('message.updated', e => host?.backend.invalidate(e.properties.info.sessionID))
    const idle = api.event.on('session.idle', e => scheduleRefresh(e.properties.sessionID, 'idle'))
    function scheduleRefresh(id: string, reason: 'initial' | 'idle', delay = 500) {
      const target = pinned(id)
      if (reason === 'initial' && target && target.sessionID !== id && !target.saved) {
        queueRefresh(target.sessionID, reason, delay)
      }
      queueRefresh(id, reason, delay)
    }
    function queueRefresh(id: string, reason: 'initial' | 'idle', delay: number) {
      const visible = () => {
        const owner = currentSession(api), pin = pinned(owner)
        if (signal.aborted || owner === 'home') return false
        return id === owner && status() && (watch() || reason === 'initial')
          || watch() && pin?.sessionID === id && !pin.saved
      }
      if (!visible()) return
      clearTimeout(refresh.get(id))
      const timer = setTimeout(async () => {
        try {
          if (!visible()) return
          if (host?.busy) return queueRefresh(id, reason, 500)
          const backend = controller().backend
          backend.invalidate(id)
          const snapshot = await backend.withSources(false, () => backend.snapshot(id, signal))
          if (refresh.get(id) === timer && visible()) accept(id, snapshot)
        } catch (error) {
          if (refresh.get(id) === timer && visible()) notify(errorMessage(error))
        } finally {
          if (refresh.get(id) === timer) refresh.delete(id)
        }
      }, delay)
      refresh.set(id, timer)
    }
    api.lifecycle.onDispose(async () => {
      clearInterval(progress)
      for (const timer of refresh.values()) clearTimeout(timer)
      refresh.clear()
      unregister(); invalidated(); idle()
      await host?.close()
    })
  },
}

function coloredMetrics(snapshot: Summary) {
  return snapshot.empty ? [] : metrics(snapshot).map(item => ({ ...item, tone: metricTone(snapshot, item.label) }))
}

export default plugin
