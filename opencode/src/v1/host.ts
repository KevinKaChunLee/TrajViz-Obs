import type { TuiPluginApi } from '@opencode-ai/plugin/tui'
import type { TerminalHost } from '../backend.js'
import { record } from '../collect.js'
import { captureSession } from './collect.js'

export function terminalHost(api: TuiPluginApi, directory: string): TerminalHost {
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
      return sessions.map(({ id, title }) => ({ id, title }))
    },
  }
}

export function currentSession(api: TuiPluginApi): string {
  const route = api.route.current
  const id = route.name === 'session' ? route.params?.sessionID : undefined
  return typeof id === 'string' ? id : 'home'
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
        if (!('plainText' in focused) || typeof focused.plainText !== 'string' || !/^\/obs(?:\s|$)/.test(focused.plainText)) return false
        const args = focused.plainText.slice(4).trim()
        api.keymap.dispatchCommand('prompt.clear')
        run(args)
        return true
      },
    })),
  })
  return () => { release(); palette() }
}
