import type { Plugin, PluginInput } from '@opencode-ai/plugin'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { Backend } from '../backend.js'
import { record } from '../collect.js'
import { runCommand } from '../commands.js'
import { healthRowLabel } from '../presentation.js'
import type { CommandResult } from '../rpc.js'
import { SUBCOMMANDS } from '../shared/args.js'
import { telemetryAgentVersion } from '../shared/telemetry-version.js'
import { commandUsageOutcome, createUsageReporter, type UsageOutcome } from '../telemetry.js'
import { duration, failures, metricName, percent } from '../tui-model.js'
import type { Issue } from '../types.js'
import { usageFeature } from '../usage-features.js'
import { readHistory } from './collect.js'

const template = 'TrajViz Obs $ARGUMENTS'
const help = [
  'TrajViz Obs · OpenCode 1 Desktop',
  'Start here:',
  '- /obs for session health, metrics and top issues',
  '- /obs issue_export to list issue IDs and save issues.json',
  '- /obs dashboard to open the local dashboard',
  '- /obs dashboard stop to close it',
  '- /obs telemetry for queue and delivery status',
  '- /obs enable_telemetry to start usage reporting',
  '- /obs disable_telemetry to stop usage reporting',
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

// Desktop sends the expansion to the chat model. Tool errors and bottleneck
// titles can contain commands or filenames, so send only fixed labels and step numbers.
const issueLabels = [
  'Tool errors', 'System error', 'Frequent system errors', 'Failure cascade', 'Fruitless search streaks',
  'Bash-for-reading', 'Stalled plan items', 'Plan resets', 'Failed edit retries', 'Repeated empty search',
  'Oversized tool outputs', 'Blind retry', 'User repeated a message', 'Code changes were never validated',
  'Re-read an unchanged file', 'Compactions that grew the context window', 'Premature compactions',
  'Post-compaction write', 'Idle/queue bottleneck', 'Tool bottleneck', 'Context/cache bottleneck', 'Inference bottleneck',
]
const kinds = new Map([
  ['error', 'Tool error'], ['bottleneck', 'Performance bottleneck'], ['risk', 'Correctness risk'],
])
function issueLabel(issue: Issue) {
  const label = issueLabels.find(name => issue.title?.startsWith(name)) ?? kinds.get(issue.kind) ?? 'Workflow issue'
  const step = issue.steps?.[0]
  return Number.isSafeInteger(step) ? `${label} · step ${step}` : label
}

function exportLocation(backend: Backend, file: string) {
  const relative = path.relative(backend.runtime.cache, file).split(path.sep).join('/')
  if (path.dirname(path.dirname(file)) !== backend.root || !/^sessions\/[a-f0-9]{24}\/[a-f0-9]{32}\/issues\.json$/.test(relative)) {
    return 'Saved issues.json. Use /obs issue_export in the terminal to see the full path.'
  }
  const xdg = process.platform === 'win32' ? '%XDG_CACHE_HOME%' : '$XDG_CACHE_HOME'
  const base = process.env.XDG_CACHE_HOME === undefined ? '~/.cache' : xdg
  return 'Saved issues.json at `' + base + '/trajviz-obs/opencode1/' + relative + '`'
}

// This adapter sends its reply through chat. Use only fixed category names
// and integers, never the local preview, prompt excerpts or raw export text.
const categories = new Map([
  ['fruitless', 'Searches without matches'], ['repeated_search', 'Repeated empty search'],
  ['bash_read', 'Shell used to read files'], ['oversized_output', 'Oversized tool output'],
  ['redundant_reread', 'Repeated file read'], ['blind_retry', 'Repeated failed call'],
  ['stalled_plan', 'Stalled plan item'], ['plan_resets', 'Plan resets'],
  ['edit_thrash', 'Repeated edits to the same file'], ['user_repeat', 'Repeated user request'],
  ['unvalidated_writes', 'Changes without visible validation'], ['compaction_grew', 'Context grew after compaction'],
  ['compaction_premature', 'Early context compaction'], ['compaction_thin_read', 'Limited context after compaction'],
  ['bottleneck_idle', 'Idle or queue delay'], ['bottleneck_tool', 'Slow tool execution'],
  ['bottleneck_context', 'Slow prompt processing'], ['bottleneck_inference', 'Slow model response'],
  ['system_error', 'System tool error'], ['cascade', 'Failure chain'],
  ['recovered_error', 'Error with an observed recovery'], ['tool_errors', 'Tool error'],
])
function exportIndex(data: unknown) {
  const { index } = record(data)
  if (!Array.isArray(index)) return []
  const lines: string[] = []
  for (const item of index) {
    const { id, category, step, auto_fix } = record(item)
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) continue
    const name = categories.get(typeof category === 'string' ? category : '') ?? 'Workflow issue'
    const where = typeof step === 'number' && Number.isSafeInteger(step) && step >= 0 ? ` · step ${step}` : ''
    lines.push(`#${id} ${name}${where}${auto_fix === true ? ' [auto-fix in OpenCode 2]' : ''}`)
  }
  return lines
}

function display(result: CommandResult, args: string, backend: Backend) {
  if (args === 'issue_export') return 'TrajViz Obs · ' + (result.path
    ? [exportLocation(backend, result.path), ...exportIndex(result.data)].join('\n')
    : 'Complete an assistant response first.')
  if (args === 'dashboard stop') return 'TrajViz Obs · ' + result.text
  // deliveryStatusText only renders known states, counts and UTC timestamps.
  if (args.endsWith('telemetry')) return 'TrajViz Obs · ' + result.text.replaceAll('\n', '\n- ')
  if (result.url && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(result.url)) {
    const link = result.preloaded === false
      ? 'The dashboard could not load this session. [Open dashboard](' + result.url + ') and upload a bundle exported from the terminal.'
      : '[Open session dashboard](' + result.url + ')'
    const labels = result.labelsPreloaded === false ? ' · Cached labels could not load. Upload a valid file in the Labels tab.' : ''
    return 'TrajViz Obs · ' + link + labels + ' · Close with `/obs dashboard stop`.'
  }
  const snap = result.snapshot
  if (!snap || snap.empty) return 'TrajViz Obs · Complete an assistant response first, then run /obs.'
  const health = (snap.health ?? [])
    .filter(row => ['Cache Efficiency', 'Tool Success', 'Throughput', 'Errors'].includes(row.metric))
    .map(row => '- ' + metricName(row.metric) + ' · ' + healthRowLabel(snap, row))
  const issues = snap.issues ?? []
  const count = snap.availability?.issues?.status === 'unavailable' ? 'unavailable' : snap.counts.issues ?? issues.length
  return [
    'TrajViz Obs · Session before this command', '',
    `- Steps ${snap.counts.assistant_steps} · Agents ${snap.counts.agents} · Tools ${snap.tools.calls} · ${failures(snap.tools.failed ?? null, snap.tools.unknown)}`,
    `- Tokens ${snap.tokens.total?.toLocaleString('en-US') ?? '—'} · Context ${percent(snap.context.current_pct)} · Elapsed ${duration(snap.timing.wall_clock_s)}`,
    '', health.length ? '**Health**' : 'Health · Unavailable', ...health,
    '', `**Issues ${count}**`,
    ...issues.slice(0, 3).map((issue, index) => `${index + 1}. ${issueLabel(issue)}`),
    '', 'Run /obs dashboard for details.',
  ].join('\n')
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
      config.command.obs = { description: 'TrajViz Obs (uses chat) · summary, dashboard, issue_export or telemetry', template }
      registered = true
    },
    async 'command.execute.before'(request, output) {
      if (!registered || request.command !== 'obs') return
      const part = output.parts.find(p => p.type === 'text')
      // A later plugin can replace /obs after our config hook has run.
      if (!part || part.text.trim() !== template.replace('$ARGUMENTS', request.arguments).trim()) return
      const args = request.arguments.trim().replace(/\s+/g, ' ')
      const supported = commands.has(args)
      const feature = supported ? usageFeature(args) : undefined
      if (feature && !activated) {
        usage({ surface: 'desktop', feature: 'activation', outcome: 'success', durationMs: 0 })
        activated = true
      }
      const started = performance.now()
      let outcome: UsageOutcome = 'success', text = help
      if (!supported) {
        // Keep the attempted command visible without sending arbitrary arguments through chat.
        const sub = args.split(' ', 1)[0]!
        const known = commands.has(sub) || SUBCOMMANDS.includes(sub) || sub === 'brief'
        const command = known ? '/obs ' + sub : '/obs'
        part.text = command + (known && args === sub ? '' : ' …')
        const reason = commands.has(sub) ? 'Unsupported options for ' + command : 'Unsupported command' + (known ? ' ' + command : '')
        text = `TrajViz Obs · ${reason} in OpenCode 1 Desktop. Use the OpenCode terminal for more commands and options, or /obs help for Desktop commands.`
      } else if (args !== 'help') {
        try {
          backend.invalidate(request.sessionID)
          // Allow the 10-minute cold bootstrap, interpreter probes and dashboard startup.
          const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15 * 60_000)])
          const result = await backend.withSources(false, () =>
            runCommand(backend, { sessionID: request.sessionID, args, runID: randomUUID() }, signal))
          outcome = commandUsageOutcome(result)
          text = display(result, args, backend)
        } catch {
          outcome = lifetime.signal.aborted ? 'cancelled' : 'error'
          text = 'TrajViz Obs could not load this session. Check the local installation with /obs doctor in the 1.x terminal.'
        }
      }
      if (feature) usage({ surface: 'desktop', feature, outcome, durationMs: performance.now() - started })
      // Show the slash command in the transcript. Mark its expansion as
      // generated so the Desktop renderer doesn't display the answer twice.
      if (supported) part.text = ('/obs ' + args).trim()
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
