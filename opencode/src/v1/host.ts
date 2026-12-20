import type { Renderable, TuiPluginApi } from '@opencode-ai/plugin/tui'
import type { V1Host } from '../backend.js'
import { record } from '../collect.js'
import { HELP_TOPICS } from '../shared/args.js'
import { captureSession } from './collect.js'

export function terminalHost(api: TuiPluginApi, directory: string): Required<V1Host> {
  return {
    app: api.app, location: { directory },
    async capture(sessionID, signal) {
      const source = await captureSession(api.client, sessionID, directory, signal)
      const model = record(source.session.model)
      const provider = api.state.provider.find(p => p.id === model.providerID)
      const window = typeof model.id === 'string' ? provider?.models[model.id]?.limit.context : undefined
      if (window && Number.isSafeInteger(window) && window > 0) source.window = window
      return source
    },
    async sessions(limit) {
      const response = await api.client.session.list({ directory, limit: limit ?? 10_000 },
        { signal: AbortSignal.any([api.lifecycle.signal, AbortSignal.timeout(15_000)]) })
      if (!response.data) throw new Error('Could not list OpenCode sessions.')
      const sessions = response.data.filter(item => item.directory === directory)
      if (limit === undefined && response.data.length >= 10_000) throw new Error('Too many sessions to resolve a prefix. Open the session directly.')
      return sessions.map(({ id, title, time, tokens, summary }) => ({
        id, title, ...(time && { time }), ...(tokens && { tokens }), ...(summary && { summary: { files: summary.files } }),
      }))
    },
  }
}

export function currentSession(api: TuiPluginApi): string {
  const route = api.route.current
  const id = route.name === 'session' ? route.params?.sessionID : undefined
  return typeof id === 'string' ? id : 'home'
}

const obs = /^\/obs(?:\s|$)/i

// OpenCode folds long or multiline pastes into placeholders. Its prompt
// exposes the expansion used for copying text, without reading the clipboard.
// Never execute commands hidden by a fold or forward them to a model.
function promptCommand(focused: object): string | false | undefined {
  if (!('plainText' in focused) || typeof focused.plainText !== 'string') return
  const text = focused.plainText.trim()
  if (!obs.test(text) && !text.startsWith('[Pasted ')) return
  if (/\[Pasted ~\d+ lines\]/.test(text)) {
    if (!('getClipboardText' in focused) || typeof focused.getClipboardText !== 'function') return false
    try {
      const expanded = focused.getClipboardText(text)
      if (typeof expanded !== 'string') return false
      if (expanded !== text && (obs.test(text) || obs.test(expanded.trimStart()))) return false
    } catch { return false }
  }
  if (!obs.test(text)) return
  return /[\r\n]/.test(text) ? false : text
}

// In 1.19.6 prompt.clear sends drafts of 20+ characters to native history.
// There is no history append API for shorter commands. Recall only a small
// run of safe commands in memory, never questions, file names or client keys.
function recallable(command: string): boolean {
  if (command.length >= 20) return false
  const args = command.slice(4).trim()
  return !args || HELP_TOPICS.includes(args) || ['last', 'brief', 'cancel'].includes(args) ||
    /^(?:pane close|dashboard stop|(?:watch|statusline) (?:on|off)|step \d+)$/.test(args) ||
    (args.startsWith('help ') && HELP_TOPICS.includes(args.slice(5)))
}

/** In 1.x the palette handles bare names only. A slash command with arguments
 * otherwise becomes a normal model prompt. Use the configured submit and
 * history keys, leaving shell, dialogs and unrelated input alone. */
export function registerCommands(api: TuiPluginApi, run: (args: string) => void): () => void {
  const submit = api.tuiConfig.keybinds.get('input.submit')
  if (!submit.length) throw new Error('TrajViz Obs needs an OpenCode input.submit binding.')
  const prompt = (focused: Renderable | null): focused is Renderable => {
    if (!focused || !['home', 'session'].includes(api.route.current.name) || api.ui.dialog.open) return false
    const traits = record('traits' in focused ? focused.traits : undefined)
    return traits.owner === 'opencode' && traits.role === 'prompt' && traits.status !== 'SHELL'
  }
  // Do not retain the render tree if the user leaves this session.
  let history: { focused: WeakRef<Renderable>; session: string; entries: string[]; index: number } | undefined
  const stop = api.keymap.on?.('dispatch', event => {
    if (event.phase !== 'binding-execute' || typeof event.command !== 'string') return
    if (['prompt.clear', 'prompt.submit', 'input.submit'].includes(event.command)) history = undefined
  })
  const remember = (focused: Renderable, command: string) => {
    if (!recallable(command)) { history = undefined; return }
    const session = currentSession(api)
    const entries = history?.focused.deref() === focused && history.session === session ? history.entries : []
    if (entries[0] !== command) entries.unshift(command)
    history = { focused: new WeakRef(focused), session, entries: entries.slice(0, 12), index: -1 }
  }
  const navigate = (direction: 'previous' | 'next') => api.tuiConfig.keybinds.get('prompt.history.' + direction).map(binding => ({
    ...binding,
    cmd({ focused }: { focused: Renderable | null }) {
      if (!history || focused !== history.focused.deref() || !prompt(focused) || history.session !== currentSession(api)) return false
      if (!('setText' in focused) || typeof focused.setText !== 'function' || !('plainText' in focused) || !('cursorOffset' in focused)) return false
      const { capture } = record('traits' in focused ? focused.traits : undefined)
      if (Array.isArray(capture) && capture.includes('navigate')) return false
      const { entries } = history
      if (focused.plainText === '') history.index = -1
      else if (focused.plainText !== entries[history.index]) return false
      const index = history.index + (direction === 'previous' ? 1 : -1)
      if (index < -1) return false
      if (index >= entries.length) {
        // OpenCode won't move through its own history over a nonempty draft.
        // Restore the oldest Obs entry if no previous native row exists.
        focused.setText('')
        if (api.keymap.dispatchCommand('prompt.history.previous').ok) { history.index = -1; return true }
      }
      history.index = Math.min(index, entries.length - 1)
      const text = entries[history.index] ?? ''
      focused.setText(text)
      focused.cursorOffset = direction === 'previous' ? 0 : text.length
      return true
    },
  }))
  const palette = api.keymap.registerLayer({ commands: [{
    name: 'trajviz.obs', namespace: 'palette', title: 'TrajViz Obs', category: 'Session',
    slashName: 'obs', run(ctx) {
      // Slash completion dispatches bare /obs without invoking input.submit.
      const focused = ctx?.focused ?? api.renderer?.currentFocusedEditor
      if (prompt(focused)) remember(focused, '/obs')
      run('')
    },
  }] })
  const release = api.keymap.registerLayer({
    mode: 'base', priority: 100,
    bindings: [...submit.map(binding => ({
      ...binding,
      cmd({ focused }: { focused: Renderable | null }) {
        if (!prompt(focused)) return false
        const command = promptCommand(focused)
        if (command === undefined) { history = undefined; return false }
        if (command === false) {
          api.ui.toast({ title: 'TrajViz Obs', variant: 'warning',
            message: 'Draft kept. Type /obs and its arguments on one visible line.' })
          return true
        }
        api.keymap.dispatchCommand('prompt.clear')
        remember(focused, command)
        run(command.slice(4).trim())
        return true
      },
    })), ...navigate('previous'), ...navigate('next')],
  })
  return () => { stop?.(); release(); palette() }
}
