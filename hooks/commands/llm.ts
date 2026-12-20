import type { CommandRunResult, EngineInterface, PluginOptions } from 'claude-code'
import { analyzeSelection, valueArgv } from '../lib/args'
import { nextCue } from '../lib/display'
import { runBridge, spawnBridge } from '../lib/bridge'
import { ASK_ABOVE, SESSION_DELAY_TEXT, confirmCalls, modelProgress, planLine, resolveModel, runPlan, usageLine, type Feature, type PromptPlan } from '../lib/llm'
import { artifactsDir } from '../lib/paths'
import { withActionProgress } from '../lib/progress'
import { ensureReady, sessionArgv } from '../lib/snapshot'
import { readFlags } from '../lib/state'
import { markOutcome, type OutcomeTracker } from '../lib/telemetry'
import { outFlag, outputError } from './exports'
import type { CommandContext } from './index'
import { EMPTY_TEXT, captureSessionSpec, observedError, sessionSpec } from './overview'

/** Planning loads the session and builds the prompts; applying may write a sidecar and its views. */
const PROMPT_TIMEOUT_MS = 120_000
const APPLY_TIMEOUT_MS = 600_000
/** Env mode caps analysis and fixes at ten minutes. Labeling has no overall deadline. */
const DIRECT_TIMEOUT_MS = 600_000
let repliesSequence = 0

/** The most issues the fix judge takes (the bridge's `FIXES_CAP`). */
export const FIXES_CAP = 8
/** The bridge's default step cap for `label` (its `DEFAULT_MAX_STEPS`). */
export const DEFAULT_MAX_STEPS = 50

export const LIMIT_TEXT = `--limit must be a whole number from 1 to ${FIXES_CAP}.`
export const MAX_STEPS_TEXT = '--max-steps must be a whole number of 1 or more.'
export const CANCELLED_TEXT = 'Cancelled: no model call was made.'

type Empty = { empty: true; reason: string }
type AnalyzeDoc = { reply: string; thread_text?: string; history_path: string | null; error?: string }
type FixesDoc = { issues: unknown[]; errors: string[]; text: string }
type LabelDoc = { path: string; summary: unknown; text: string; errors: string[] }
type Answer = (AnalyzeDoc | FixesDoc | LabelDoc) & { usage_text?: string }
type ResultDoc = Empty | Answer

/** What the person asked for, by feature: the bridge flags shared by `llm-prompt`, `llm-apply` and the direct subcommand. */
type Request = { feature: Feature; spec: string | undefined; captureSessionId?: string; argv: string[]; out?: string; model?: string }

/**
 * `analyze [question] [--session S]` read off the raw text after the
 * subcommand, so apostrophes survive (the tokenizer opens a quote on one).
 * Only unquoted selectors before `--` are lifted out, matching selectionError.
 */
export function analyzeArgs(args: string): { question: string | undefined; session: string | undefined; captureSessionId?: string; fresh?: boolean; once?: boolean } {
  return analyzeSelection(args)
}

/** A whole number from `flags[name]` within `[min, max]`; null when unset; undefined when refused. */
function wholeFlag(ctx: CommandContext, name: string, min: number, max: number): number | null | undefined {
  const v = ctx.parsed.flags[name]
  if (v === undefined) return null
  if (!/^\d+$/.test(String(v))) return undefined
  const n = Number(v)
  return n >= min && n <= max ? n : undefined
}

/** `options.labelMaxSteps` as a positive whole number, the manifest's 50 otherwise. */
function labelMaxSteps(options: PluginOptions): number {
  const v = options['labelMaxSteps']
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : DEFAULT_MAX_STEPS
}

/** Labeler options shared by prompt capture, session replay and environment execution. */
function extraLabelArgs(ctx: CommandContext): string[] | string {
  const argv: string[] = []
  for (const name of ['taxonomy', 'user-phase', 'user-action']) {
    const value = ctx.parsed.flags[name]
    if (value === undefined) continue
    if (typeof value !== 'string' || !value.trim()) return `--${name} needs ${name === 'taxonomy' ? 'a taxonomy path' : 'a label'}.`
    argv.push(`--${name}`, value.trim())
  }
  for (const [name, max] of [['max-content-chars', Number.MAX_SAFE_INTEGER], ['max-tokens', 64000]] as const) {
    const value = wholeFlag(ctx, name, 1, max)
    if (value === undefined) return `--${name} must be a whole number from 1 to ${max}.`
    if (value !== null) argv.push(`--${name}`, String(value))
  }
  for (const name of ['delay', 'temperature']) {
    const value = ctx.parsed.flags[name]
    if (value === undefined) continue
    const number = typeof value === 'string' && value.trim() ? Number(value) : Number.NaN
    if (!Number.isFinite(number) || number < 0) return `--${name} must be a finite number of zero or more.`
    if (name === 'delay' && number > 3600) return '--delay must be from 0 to 3600 seconds.'
    if (name === 'delay' && number > 0 && ctx.options['llm'] !== 'env') return SESSION_DELAY_TEXT
    if (name === 'temperature' && ctx.options['llm'] !== 'env') return '--temperature requires llm=env; Claude Code’s session model API does not expose temperature.'
    argv.push(`--${name}`, String(number))
  }
  return argv
}

/**
 * The request for `ctx`, or the usage row refusing it. A headless `label`
 * is planned no further than `labelMaxSteps`, so the bridge expects no
 * reply that is never made.
 */
function parseRequest(ctx: CommandContext, interactive: boolean): Request | string {
  const spec = sessionSpec(ctx)
  switch (ctx.parsed.sub) {
    case 'analyze': {
      const a = analyzeArgs(ctx.args)
      return { feature: 'analyze', spec: a.session, captureSessionId: a.captureSessionId, argv: [...(a.once ? ['--once'] : []), ...(a.fresh ? ['--new'] : []), ...(a.question ? valueArgv('question', a.question) : [])] }
    }
    case 'fixes': {
      const limit = wholeFlag(ctx, 'limit', 1, FIXES_CAP)
      if (limit === undefined) return LIMIT_TEXT
      return { feature: 'fixes', spec, captureSessionId: captureSessionSpec(ctx), argv: limit === null ? [] : ['--limit', String(limit)] }
    }
    default: {
      const invalidOutput = outputError(ctx)
      if (invalidOutput) return invalidOutput
      const model = ctx.parsed.flags['model']
      if (model === true || (typeof model === 'string' && !model.trim())) return '--model needs a model name.'
      let steps = wholeFlag(ctx, 'max-steps', 1, Number.MAX_SAFE_INTEGER)
      if (steps === undefined) return MAX_STEPS_TEXT
      if (!interactive) steps = Math.min(steps ?? DEFAULT_MAX_STEPS, labelMaxSteps(ctx.options))
      const argv: string[] = []
      if (steps !== null) argv.push('--max-steps', String(steps))
      if (ctx.parsed.flags['assistant-only'] !== undefined) argv.push('--assistant-only')
      const extra = extraLabelArgs(ctx)
      if (typeof extra === 'string') return extra
      argv.push(...extra)
      return { feature: 'label', spec, captureSessionId: captureSessionSpec(ctx), argv, out: outFlag(ctx), model: typeof model === 'string' ? model.trim() : undefined }
    }
  }
}

/** `--out` and `--model` for `llm-apply label` and the direct `label`, when given. */
const labelArgv = (req: Request, model?: string): string[] => [
  ...(req.out ? ['--out', req.out] : []),
  ...(model ? ['--model', model] : []),
]

/** A partial result can still carry model failures. Keep its text and record the outcome. */
function resultText(doc: Answer, telemetry?: OutcomeTracker): string {
  if (telemetry && (('error' in doc && doc.error) || ('errors' in doc && doc.errors?.length))) telemetry.outcome = 'error'
  // The bridge's label footer already includes the path and dashboard guidance.
  return 'reply' in doc ? (doc.thread_text ? doc.thread_text + '\n\n' : '') + doc.reply : doc.text
}

/**
 * Env mode: the plan (for the row's first line and the ask, as in session
 * mode), then TrajViz's own client (`ANALYZE_*`/`LABEL_*`) through the
 * bridge's `ask`, `fixes` or `label`. `ask` and `fixes` run under a
 * deadline; `label` makes one request per step for as many steps as the
 * person confirmed, so it is spawned with none.
 */
async function direct($: EngineInterface, req: Request, plan: PromptPlan, session: string[], interactive: boolean, telemetry?: OutcomeTracker): Promise<string> {
  const model = `${plan.env_model ?? req.model ?? (req.feature === 'label' ? 'LABEL_MODEL' : 'ANALYZE_MODEL')} (env)`
  const line = planLine(plan, model)
  $.ui.log(line)
  if (interactive && plan.plan.calls > ASK_ABOVE && !(await confirmCalls($, plan, model))) {
    return markOutcome(telemetry, 'cancelled', `${line}\n${CANCELLED_TEXT}`)
  }
  const argv = [...session, ...req.argv, ...labelArgv(req, req.model)]
  if (plan.env_model) argv.push('--plan-hash', plan.hash)
  const progress = interactive && plan.plan.calls ? modelProgress($, req.feature, plan.plan.calls) : undefined
  let doc: ResultDoc
  try {
    progress?.show()
    if (req.feature === 'label') {
      doc = await spawnBridge<ResultDoc>($, ['label', ...argv], { stderr: progress?.stderr })
    } else if (req.feature === 'fixes' && progress && plan.env_model) {
      doc = await spawnBridge<ResultDoc>($, ['fixes', ...argv], { stderr: progress.stderr, timeoutMs: DIRECT_TIMEOUT_MS })
    } else {
      doc = await runBridge<ResultDoc>($, [req.feature === 'analyze' ? 'ask' : 'fixes', ...argv], { timeoutMs: DIRECT_TIMEOUT_MS })
    }
  } finally {
    progress?.stop()
  }
  if ('empty' in doc) return markOutcome(telemetry, 'empty', EMPTY_TEXT)
  return `${line}\n${resultText(doc, telemetry)}${doc.usage_text ? '\n\n' + doc.usage_text : ''}`
}

/**
 * Session mode: the plan's calls through the session's model (asked when
 * over 4 in an interactive session, capped at `labelMaxSteps` in a headless
 * one); the replies written beside the artifacts for `llm-apply`, whose
 * result and the summed usage end the row under the plan line.
 */
async function viaSession($: EngineInterface, ctx: CommandContext, req: Request, plan: PromptPlan, session: string[], sessionId: string, interactive: boolean): Promise<string> {
  const model = req.model ?? (await resolveModel($, ctx.options, req.feature))
  const line = planLine(plan, model)
  $.ui.log(line)
  const cap = req.feature === 'label' && !interactive ? labelMaxSteps(ctx.options) : Number.POSITIVE_INFINITY
  const run = await runPlan($, plan, model, { confirm: interactive, cap })
  if (run === null) return markOutcome(ctx.telemetry, 'cancelled', `${line}\n${CANCELLED_TEXT}`)
  let result: string
  try {
    const artifactsAt = session.indexOf('--artifacts')
    const directory = artifactsAt >= 0 ? session[artifactsAt + 1]! : await artifactsDir($, sessionId)
    const repliesPath = `${directory}/replies-${req.feature}-${await $.clock.now()}-${++repliesSequence}.json`
    await $.fs.write(repliesPath, JSON.stringify({ hash: plan.hash, replies: run.replies }))
    const apply = ['llm-apply', ...session, '--feature', req.feature, '--replies', repliesPath, ...req.argv]
    if (req.feature === 'label') apply.push(...labelArgv(req, model))
    const doc = await runBridge<ResultDoc>($, apply, { timeoutMs: APPLY_TIMEOUT_MS })
    result = 'empty' in doc ? markOutcome(ctx.telemetry, 'empty', EMPTY_TEXT) : resultText(doc, ctx.telemetry)
  } catch (error) {
    // The model already ran. A changed thread or failed write still incurred usage.
    result = observedError(ctx.telemetry, error, req.spec)
  }
  return `${line}\n${result}\n\n${usageLine(run.usage)}`
}

/**
 * `/obs analyze | fixes | label`: TrajViz's LLM features. The bridge's plan
 * comes first in either mode (the row opens with it, and an interactive
 * session is asked above 4 calls); then the session's model, or TrajViz's
 * own client when `llm` is `env` in /config.
 */
export async function llm($: EngineInterface, ctx: CommandContext): Promise<CommandRunResult> {
  const interactive = ctx.interactiveSession ?? (await readFlags($)).isInteractive
  const req = parseRequest(ctx, interactive)
  if (typeof req === 'string') return { text: markOutcome(ctx.telemetry, 'rejected', req) }
  try {
    const env = ctx.options['llm'] === 'env'
    const preparing = { analyze: 'Preparing AI analysis…', fixes: 'Preparing AI fixes…', label: 'Preparing step labels…' }
    const { transcript, argv, plan } = await withActionProgress($, interactive ? preparing[req.feature] : undefined, async () => {
      await ensureReady($, ctx.options)
      const { transcript, argv } = await sessionArgv($, req.spec, undefined, req.captureSessionId)
      const plan = await runBridge<PromptPlan | Empty>($, ['llm-prompt', ...argv, '--feature', req.feature, ...req.argv,
        ...labelArgv(req, env ? req.model : undefined), ...(env ? ['--env-plan'] : [])], { timeoutMs: PROMPT_TIMEOUT_MS })
      return { transcript, argv, plan }
    })
    if ('empty' in plan) return { text: markOutcome(ctx.telemetry, 'empty', EMPTY_TEXT) }
    const text = env ? await direct($, req, plan, argv, interactive, ctx.telemetry)
      : await viaSession($, ctx, req, plan, argv, transcript.sessionId, interactive)
    // A saved run or custom sidecar needs its own path. The bridge already
    // gives those instructions. Don't point the user back at a live run.
    if (ctx.telemetry?.outcome !== 'success' || req.spec || req.out || req.feature === 'fixes' || req.argv[0] === '--once') return { text }
    return { text: text + '\n' + nextCue(req.feature) }
  } catch (e) {
    return { text: observedError(ctx.telemetry, e, req.spec) }
  }
}
