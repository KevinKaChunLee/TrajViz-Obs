import type { Plugin, PluginInput } from '@opencode-ai/plugin'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { Backend } from '../backend.js'
import { record } from '../collect.js'
import { runCommand } from '../commands.js'
import type { CommandResult } from '../rpc.js'
import { telemetryAgentVersion } from '../shared/telemetry-version.js'
import { commandUsageOutcome, createUsageReporter, type UsageOutcome } from '../telemetry.js'
import { duration, percent } from '../tui-model.js'
import { usageFeature } from '../usage-features.js'
import { readHistory } from './collect.js'

const template = 'TrajViz Obs $ARGUMENTS'
const help = [
  'TrajViz Obs · OpenCode 1 Desktop',
  '- /obs for session metrics',
  '- /obs issue_export to save issues.json in the session folder',
  '- /obs dashboard to open the local dashboard',
  '- /obs dashboard stop to close it',
  '- /obs telemetry, /obs enable_telemetry or /obs disable_telemetry to manage usage reporting',
  'Use the OpenCode terminal for other commands.',
].join('\n')
const commands = new Set(['', 'overview', 'help', 'issue_export', 'dashboard', 'dashboard stop', 'telemetry', 'enable_telemetry', 'disable_telemetry'])

async function desktopVersion(client: PluginInput['client']) {
  // Desktop runs plugins in its Bun sidecar. The 1.x plugin SDK has no app.version
  // or global.health binding, so reuse its authenticated transport for this route.
  try {
    const transport = record(record(client)._client)
    if (typeof transport.get === 'function') {
      const response = await transport.get({ url: '/global/health', signal: AbortSignal.timeout(1000) })
      const health = record(response?.data)
      const version = telemetryAgentVersion(health.version)
      if (health.healthy === true && version) return version
    }
  } catch { /* Older servers may lack the health endpoint. */ }
  // Electron can provide app metadata directly. Never infer it from a saved session.
  const resources = 'resourcesPath' in process ? process.resourcesPath : undefined
  if (typeof resources === 'string') {
    try {
      const pkg = record(JSON.parse(await readFile(path.join(resources, 'app.asar', 'package.json'), 'utf8')))
      if (pkg.name === '@opencode-ai/desktop') return telemetryAgentVersion(pkg.version) ?? ''
    } catch { /* Unpackaged hosts may lack Electron metadata. */ }
  }
  return ''
}

async function capture({ client, directory }: PluginInput, sessionID: string, signal?: AbortSignal) {
  const source = await readHistory({
    project: async () => (await client.project.current({ query: { directory }, signal })).data?.id,
    get: id => client.session.get({ path: { id }, query: { directory }, signal }),
    page: (id, limit, before) => {
      const query = { directory, limit, before }
      return client.session.messages({ path: { id }, query, signal })
    },
  }, sessionID, directory, signal)
  const model = record(source.session.model)
  if (typeof model.id === 'string') {
    const timeout = AbortSignal.timeout(5000)
    const providers = await client.config.providers({ query: { directory }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout }).catch(() => undefined)
    signal?.throwIfAborted()
    const provider = providers?.data?.providers.find(p => p.id === model.providerID)
    const limit = provider?.models[model.id]?.limit?.context
    if (limit && Number.isSafeInteger(limit) && limit > 0) source.window = limit
  }
  return source
}

// Desktop turns command templates into user messages. Give the model only
// aggregate metrics, a verified loopback link or a fixed status message.
function display(result: CommandResult, args: string) {
  if (args === 'issue_export') return result.path ? 'TrajViz Obs · Saved issues.json in the session folder.' : 'TrajViz Obs · Complete an assistant response first.'
  if (args === 'dashboard stop') return 'TrajViz Obs · ' + result.text
  if (args.endsWith('telemetry')) return 'TrajViz Obs · ' + result.text.split('\n')[0]
  if (result.url && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(result.url)) {
    const link = result.preloaded === false
      ? 'The dashboard could not load this session. [Open dashboard](' + result.url + ') and upload a bundle exported from the terminal.'
      : '[Open session dashboard](' + result.url + ')'
    const labels = result.labelsPreloaded === false ? ' · Cached labels could not load. Upload a valid file in the Labels tab.' : ''
    return 'TrajViz Obs · ' + link + labels + ' · Close with `/obs dashboard stop`.'
  }
  const snap = result.snapshot
  if (!snap || snap.empty) return 'TrajViz Obs · Complete an assistant response first, then run /obs.'
  return [
    'TrajViz Obs · Session before this command',
    'Steps ' + snap.counts.assistant_steps, 'Tools ' + snap.tools.calls, 'Agents ' + snap.counts.agents,
    'Tokens ' + (snap.tokens.total?.toLocaleString('en-US') ?? 'unknown'),
    'Context ' + percent(snap.context.current_pct), 'Elapsed ' + duration(snap.timing.wall_clock_s),
    'Issues ' + (snap.counts.issues ?? snap.issues.length),
  ].join(' · ')
}

const desktop: Plugin = async input => {
  // The same opencode.json may also be used by the TUI. Leave its local /obs alone.
  if (process.env.OPENCODE_CLIENT !== 'desktop') return {}
  const version = await desktopVersion(input.client)
  const backend = new Backend({
    app: { version }, location: { directory: input.directory },
    capture: (id, signal) => capture(input, id, signal),
  }, {})
  const lifetime = new AbortController()
  const usage = createUsageReporter(backend.runtime, version)
  let registered = false, activated = false
  return {
    async config(config) {
      config.command ??= {}
      if (config.command.obs) return
      config.command.obs = { description: 'TrajViz Obs · session summary or dashboard (uses chat)', template }
      registered = true
    },
    async 'command.execute.before'(request, output) {
      if (!registered || request.command !== 'obs') return
      const part = output.parts.find(p => p.type === 'text')
      // A later plugin can replace /obs after our config hook has run.
      if (!part || part.text.trim() !== template.replace('$ARGUMENTS', request.arguments).trim()) return
      const inputArgs = request.arguments.trim().replace(/\s+/g, ' ')
      const args = commands.has(inputArgs) ? inputArgs : 'help'
      const feature = args === inputArgs ? usageFeature(args) : undefined
      if (feature && !activated) {
        usage({ surface: 'desktop', feature: 'activation', outcome: 'success', durationMs: 0 })
        activated = true
      }
      const started = performance.now()
      let outcome: UsageOutcome = 'success', text = help
      if (args !== 'help') {
        try {
          backend.invalidate(request.sessionID)
          // Allow the 10-minute cold bootstrap, interpreter probes and dashboard startup.
          const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15 * 60_000)])
          const result = await backend.withSources(false, () =>
            runCommand(backend, { sessionID: request.sessionID, args, runID: randomUUID() }, signal))
          outcome = commandUsageOutcome(result)
          text = display(result, args)
        } catch {
          outcome = lifetime.signal.aborted ? 'cancelled' : 'error'
          text = 'TrajViz Obs could not load this session. Check the local installation with /obs doctor in the 1.x terminal.'
        }
      }
      if (feature) usage({ surface: 'desktop', feature, outcome, durationMs: performance.now() - started })
      // Show the slash command in the transcript. Mark its expansion as
      // generated so the Desktop renderer doesn't display the answer twice.
      part.text = ('/obs ' + args).trim()
      output.parts.splice(0, output.parts.length, part, {
        ...part, synthetic: true, text: 'Display only the following result verbatim, without using tools.\n\n' + text,
      })
    },
    async dispose() {
      lifetime.abort()
      await Promise.all([usage.flush(), backend.close()])
    },
  }
}

export default desktop
