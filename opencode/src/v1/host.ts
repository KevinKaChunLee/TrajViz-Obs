import type { TuiPluginApi } from '@opencode-ai/plugin/tui'
import type { V1Host } from '../backend.js'
import { record } from '../collect.js'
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

/** In 1.x the palette handles bare names only. A slash command with arguments
 * otherwise becomes a normal model prompt. Bind just the configured submit
 * keys in the host's prompt, leaving shell, dialogs and unrelated input alone. */
export function registerCommands(api: TuiPluginApi, run: (args: string) => void): () => void {
  const submit = api.tuiConfig.keybinds.get('input.submit')
  if (!submit.length) throw new Error('TrajViz Obs needs an OpenCode input.submit binding.')
  const palette = api.keymap.registerLayer({ commands: [{
    name: 'trajviz.obs', namespace: 'palette', title: 'TrajViz Obs', category: 'Session',
    slashName: 'obs', run() { run('') },
  }] })
  const release = api.keymap.registerLayer({
    mode: 'base', priority: 100,
    bindings: submit.map(binding => ({
      ...binding,
      cmd({ focused }) {
        if (!focused || !['home', 'session'].includes(api.route.current.name) || api.ui.dialog.open) return false
        const traits = record('traits' in focused ? focused.traits : undefined)
        if (traits.owner !== 'opencode' || traits.role !== 'prompt' || traits.status === 'SHELL') return false
        const command = promptCommand(focused)
        if (command === undefined) return false
        if (command === false || !command.startsWith('/obs')) {
          api.ui.toast({ title: 'TrajViz Obs', variant: 'warning',
            message: command === false ? 'Draft kept. Type /obs and its arguments on one visible line.'
              : 'Draft kept. Use lowercase /obs to run this command.' })
          return true
        }
        api.keymap.dispatchCommand('prompt.clear')
        run(command.slice(4).trim())
        return true
      },
    })),
  })
  return () => { release(); palette() }
}
