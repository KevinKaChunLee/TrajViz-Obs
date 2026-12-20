import type { CommandRunResult, EngineInterface, PluginOptions } from 'claude-code'
import { attributionText, type AttributionDoc } from '../../shared/diagnostics'
import { doctorArgs, doctorUnavailable, doctorText as renderDoctor, doctorRow as row, type DoctorDoc } from '../../shared/doctor'
import { passArgs } from '../lib/args'
import { BridgeError, runBridge } from '../lib/bridge'
import { fmtTime } from '../lib/format'
import { ensureEnv, forgetRuntimeCheck, needsSetup, readEnvState, trajvizSource, type EnvState, type Extra } from '../lib/python'
import { BUSY_STALE_MS, BUSY_TEXT, FIRST_RUN_TOAST, ensureReady, sessionArgv, setupProgress } from '../lib/snapshot'
import { claimRefresh, releaseRefresh } from '../lib/state'
import { publicationGeneration } from '../lib/publication'
import { markOutcome } from '../lib/telemetry'
import { restoreStatusLine } from '../lib/watch'
import type { CommandContext } from './index'
import { EMPTY_TEXT, observedError, captureSessionSpec, sessionSpec } from './overview'

export { attributionText, type AttributionDoc, type DoctorDoc }

/** `doctor` answers at once; attribution and collectors can load a complete run: the plan's 600 s. */
const DOCTOR_TIMEOUT_MS = 120_000
const PASS_TIMEOUT_MS = 600_000

export const ATTRIBUTION_USAGE = 'Usage: /obs attribution [--reference-root DIR] [--agent A] [--instance I]'
export const COLLECT_USAGE = "Usage: /obs collect <cursor|opencode|codearts> ...  (agent-trajviz-collect's arguments; --help lists them)"
export const SETUP_USAGE = 'Usage: /obs setup [--extras all|none|charts,app] [--source <pip requirement or checkout path>]'

type Empty = { empty: true; reason: string }

type CollectDoc = { exit: number; stdout: string; stderr: string }

/** `attribution [--reference-root DIR] [--agent A] [--instance I]`: the bridge's `attribution` over the session as text. */
async function attribution($: EngineInterface, ctx: CommandContext, spec: string | undefined): Promise<string> {
  const values: string[] = []
  for (const name of ['reference-root', 'agent', 'instance']) {
    const v = ctx.parsed.flags[name]
    if (v === true || (typeof v === 'string' && !v.trim())) return markOutcome(ctx.telemetry, 'rejected', ATTRIBUTION_USAGE)
    if (v !== undefined) values.push(`--${name}`, v)
  }
  await ensureReady($, ctx.options)
  const { argv } = await sessionArgv($, spec, undefined, captureSessionSpec(ctx))
  const doc = await runBridge<Empty | AttributionDoc>($, ['attribution', ...argv, ...values], { timeoutMs: PASS_TIMEOUT_MS })
  if ('empty' in doc) return markOutcome(ctx.telemetry, 'empty', EMPTY_TEXT)
  return attributionText(doc)
}

/** `collect …`: every argument through to `agent-trajviz-collect`; what it wrote, and its exit status when not 0. */
async function collect($: EngineInterface, ctx: CommandContext): Promise<string> {
  const args = passArgs(ctx.args)
  if (args.length === 0) return markOutcome(ctx.telemetry, 'rejected', COLLECT_USAGE)
  await ensureReady($, ctx.options)
  const doc = await runBridge<CollectDoc>($, ['collect', '--', ...args], { timeoutMs: PASS_TIMEOUT_MS })
  const parts = [doc.stdout.trimEnd(), doc.stderr.trimEnd()].filter(Boolean)
  if (doc.exit !== 0) parts.push(markOutcome(ctx.telemetry, 'error', `agent-trajviz-collect exited with ${doc.exit}.`))
  return parts.length ? parts.join('\n') : 'agent-trajviz-collect printed nothing.'
}

const EXTRAS: readonly Extra[] = ['charts', 'app']

/**
 * The extras `--extras` names: `all` is both, `none` (or no flag) neither,
 * else a comma list of `llm` (always installed, so dropped), `charts` and
 * `app`, each once; undefined for a bare flag or an unknown name.
 */
export function parseExtras(flag: string | true | undefined): Extra[] | undefined {
  if (flag === undefined || flag === 'none') return []
  if (flag === true) return undefined
  if (flag === 'all') return [...EXTRAS]
  const out: Extra[] = []
  for (const name of flag.split(',').map(s => s.trim())) {
    if (name === 'llm') continue
    if (!(EXTRAS as readonly string[]).includes(name)) return undefined
    if (!out.includes(name as Extra)) out.push(name as Extra)
  }
  return out
}

/** The row after a setup: version, interpreter, source and extras of the environment as it stands. */
export function setupText(state: EnvState, source: string): string {
  const version = state.trajviz === null ? '(version unknown)' : state.trajviz
  return `TrajViz ${version} is set up at ${state.python} (source ${source}; extras ${state.extras.join(', ')}).`
}

/**
 * `setup [--extras all|none|charts,app] [--source S]`: the environment built
 * once with all requested extras if the configured source or requirements
 * differ from the installed generation. Setup runs under the refresh
 * lock as a first run holds it; progress on the status line, the first run
 * announced by its toast. No ask: the person asked. A `--source` other than
 * the config's is named, since the next `/obs` rebuilds from the config's.
 */
async function setup($: EngineInterface, ctx: CommandContext): Promise<string> {
  const extras = parseExtras(ctx.parsed.flags['extras'])
  const sourceFlag = ctx.parsed.flags['source']
  if (extras === undefined || sourceFlag === true || (typeof sourceFlag === 'string' && !sourceFlag.trim())) return markOutcome(ctx.telemetry, 'rejected', SETUP_USAGE)
  const options: PluginOptions = sourceFlag === undefined ? ctx.options : { ...ctx.options, trajvizSource: sourceFlag }
  const source = trajvizSource(options)
  if (typeof sourceFlag === 'string' && sourceFlag.trim() !== source) {
    return markOutcome(ctx.telemetry, 'rejected', 'That source pins an unsupported TrajViz version. Run /obs setup without --source to use the configured source.')
  }
  const claim = await claimRefresh($, BUSY_STALE_MS)
  if (claim === null) throw new BridgeError('busy', BUSY_TEXT)
  const generation = publicationGeneration()
  const report = (line: string) => setupProgress($, claim, line)
  try {
    forgetRuntimeCheck()
    if ((await readEnvState($)) === null) $.ui.toast(FIRST_RUN_TOAST)
    const state = await ensureEnv($, options, report, extras)
    const text = setupText(state, source)
    const configured = trajvizSource(ctx.options)
    return source === configured ? text + '\nNext: /obs' : `${text}\ntrajvizSource in /config is still ${configured}: the next /obs rebuilds from it unless you set it to ${source} there.`
  } finally {
    restoreStatusLine($, generation)
    await releaseRefresh($, claim)
  }
}

/** The configured source may be a credential-bearing package URL. */
function environment(state: EnvState): string {
  return `${state.python} (built ${fmtTime(new Date(state.createdAt), true)})`
}

/** How LLM features run, from the options (the manifest's defaults when unset). */
function llmMode(options: PluginOptions): string {
  if (options['llm'] === 'env') return "env (TrajViz's own client from ANALYZE_*/LABEL_*)"
  const name = (key: string, fallback: string): string => {
    const v = options[key]
    return typeof v === 'string' && v.trim() ? v.trim() : fallback
  }
  return `session (analysisModel ${name('analysisModel', 'sonnet')}, labelModel ${name('labelModel', 'haiku')})`
}

export function doctorText(doc: DoctorDoc, state: EnvState, options: PluginOptions): string {
  return renderDoctor(doc, { host: 'Claude Code', environment: environment(state), llmMode: llmMode(options), mismatch: doc.trajviz.version !== state.trajviz })
}

/**
 * `doctor`: the table above. No environment is the setup line (nothing is
 * built); a bridge that cannot answer keeps the environment rows and ends
 * with its error, so a broken venv is still named.
 */
async function doctor($: EngineInterface, ctx: CommandContext): Promise<string> {
  const state = await readEnvState($)
  if (state === null) return markOutcome(ctx.telemetry, 'empty', doctorUnavailable({ host: 'Claude Code' }))
  if (needsSetup(state, ctx.options)) {
    return doctorUnavailable({ host: 'Claude Code', detail: `TrajViz ${state.trajviz || 'unknown'} (outdated environment)` })
  }
  try {
    const argv = doctorArgs(ctx.options['llm'] === 'env' ? 'env' : 'session', await $.session.cwd())
    const doc = await runBridge<DoctorDoc>($, argv, { timeoutMs: DOCTOR_TIMEOUT_MS })
    if (doc.trajviz.version !== state.trajviz) forgetRuntimeCheck()
    return doctorText(doc, state, ctx.options)
  } catch (e) {
    forgetRuntimeCheck()
    return ['obs doctor', '', '× Core · Needs attention', row('environment', environment(state)),
      row('error', observedError(ctx.telemetry, e)), 'Next: /obs setup'].join('\n')
  }
}

/** `/obs attribution | collect | setup | doctor`: attribution, the collect CLI and the environment. */
export async function misc($: EngineInterface, ctx: CommandContext): Promise<CommandRunResult> {
  const spec = sessionSpec(ctx)
  try {
    switch (ctx.parsed.sub) {
      case 'attribution':
        return { text: await attribution($, ctx, spec) }
      case 'collect':
        return { text: await collect($, ctx) }
      case 'setup':
        return { text: await setup($, ctx) }
      default:
        return { text: await doctor($, ctx) }
    }
  } catch (e) {
    return { text: observedError(ctx.telemetry, e, spec) }
  }
}
