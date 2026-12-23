import type { CommandRunResult, EngineInterface } from 'claude-code'
import { autoFixBrief } from '../../shared/auto-fix'
import { autoFixArgs, flagValues, valueArgv } from '../lib/args'
import { autoFixStarted, rememberAutoFixWorker } from '../lib/auto-fix-worker'
import { nextCue } from '../lib/display'
import { runBridge } from '../lib/bridge'
import { fmtBytes, fmtInt } from '../lib/format'
import { artifactsDir } from '../lib/paths'
import { withActionProgress } from '../lib/progress'
import { ensureReady, sessionArgv } from '../lib/snapshot'
import type { CommandContext } from './index'
import { EMPTY_TEXT, observedError, captureSessionSpec, sessionSpec } from './overview'
import { markOutcome } from '../lib/telemetry'

/** The exports load every step and may draw figures: the plan's 600 s. */
const EXPORT_TIMEOUT_MS = 600_000

type Empty = { empty: true; reason: string }
type Written = { path: string; bytes: number }
type JsonDoc = Empty | (Written & { files: string[] })
type BundleDoc = Written & { members: string[]; members_total: number; note?: string }
type SchemasDoc = Written & { files: string[] }
type IssueDoc = Empty | Record<string, unknown> & { text?: string }

type SpawnResult = { agentId?: string; deny?: string; model?: string }

async function autoFix($: EngineInterface, ctx: CommandContext, argv: string[], id: string): Promise<string> {
  const changed = 'The active session changed. Run /obs auto_fix again.'
  if (id !== await $.session.id()) return changed
  const call = ['auto_fix', ...argv, '--host', 'claude', '--current-id', id, ...autoFixArgs(ctx.parsed.flags)]
  const doc = await withActionProgress($, ctx.interactiveSession ? 'Starting auto-fix…' : undefined,
    () => runBridge<IssueDoc>($, call, { timeoutMs: EXPORT_TIMEOUT_MS }))
  if ('empty' in doc) return EMPTY_TEXT
  const brief = autoFixBrief(doc)
  if (!brief) return typeof doc.text === 'string' ? doc.text : 'No dashboard issues to fix.'
  if (id !== await $.session.id()) return changed
  const spawn = ($ as EngineInterface & { agent?: { spawn?: (input: { prompt: string; cwd?: string; description?: string }) => Promise<SpawnResult> } }).agent?.spawn
  if (!spawn) return 'This Claude Code build cannot start an auto-fix worker.'
  const cwd = await $.session.cwd()
  const started = await spawn({ prompt: brief.prompt, cwd, description: 'TrajViz auto-fix' })
  if (started?.deny) return started.deny
  if (started?.agentId) rememberAutoFixWorker(started.agentId)
  return autoFixStarted(started?.agentId)
}

/** `<n> <word>s`. */
const count = (n: number, word: string): string => `${fmtInt(n)} ${word}${n === 1 ? '' : 's'}`

/** The usage row for a `--view` with no id. */
export const VIEW_USAGE = '--view needs a view id (/obs view lists them).'
export const OUT_USAGE = '-o/--out needs an output path.'

/** Refuse a supplied output flag that would otherwise silently use the default file. */
export function outputError(ctx: CommandContext): string | undefined {
  for (const name of ['o', 'out']) {
    const value = ctx.parsed.flags[name]
    if (value === true || (typeof value === 'string' && !value.trim())) return OUT_USAGE
  }
  return undefined
}

/** `-o PATH` (or `--out PATH`) when given as a value. */
export function outFlag(ctx: CommandContext): string | undefined {
  const o = ctx.parsed.flags['o'] ?? ctx.parsed.flags['out']
  return typeof o === 'string' && o ? o : undefined
}

/**
 * `json [-o DIR] [--view ID]… [--views-only]`: every view (or the named
 * ones) as files. `--view` repeats, so its ids come from `flagValues` over the
 * raw arguments (`parsed.flags` keeps only the last); a bare `--view` is
 * refused before anything runs.
 */
async function exportJson($: EngineInterface, ctx: CommandContext, spec: string | undefined): Promise<string> {
  const views = flagValues(ctx.args, 'view')
  if (views.some(v => v === true || !v.trim())) return markOutcome(ctx.telemetry, 'rejected', VIEW_USAGE)
  if (ctx.parsed.flags['with-trajectory'] && ctx.parsed.flags['views-only']) return markOutcome(ctx.telemetry, 'rejected', 'Choose either --with-trajectory or --views-only.')
  await ensureReady($, ctx.options)
  const { argv } = await sessionArgv($, spec, undefined, captureSessionSpec(ctx))
  const call = ['json', ...argv]
  const out = outFlag(ctx)
  if (out) call.push('--out', out)
  for (const id of views) call.push('--view', String(id))
  if (ctx.parsed.flags['with-trajectory'] !== undefined) call.push('--with-trajectory')
  if (ctx.parsed.flags['views-only'] !== undefined) call.push('--views-only')
  const doc = await runBridge<JsonDoc>($, call, { timeoutMs: EXPORT_TIMEOUT_MS })
  if ('empty' in doc) return markOutcome(ctx.telemetry, 'empty', EMPTY_TEXT)
  return `${count(doc.files.length, 'file')} (${fmtBytes(doc.bytes)}) written to ${doc.path}.`
}

/** `bundle [-o PATH]`: the original session family as a ZIP. */
async function bundle($: EngineInterface, ctx: CommandContext, spec: string | undefined): Promise<string> {
  await ensureReady($, ctx.options)
  const { transcript } = await sessionArgv($, spec, undefined, captureSessionSpec(ctx))
  const call = ['bundle', '--transcript', transcript.path, '--artifacts', await artifactsDir($, transcript.sessionId, transcript.captureSessionId, spec ? transcript.path : undefined)]
  if (transcript.captureSessionId !== undefined) call.push(...valueArgv('session-id', transcript.captureSessionId))
  const out = outFlag(ctx)
  if (out) call.push('--out', out)
  const doc = await runBridge<BundleDoc>($, call, { timeoutMs: EXPORT_TIMEOUT_MS })
  return `Bundle of ${count(doc.members_total, 'file')} (${fmtBytes(doc.bytes)}) written to ${doc.path}.${doc.note ? `\n${doc.note}` : ''}`
}

/** `schemas [DIR]`: the JSON Schema of every view, as files. */
async function schemas($: EngineInterface, ctx: CommandContext): Promise<string> {
  await ensureReady($, ctx.options)
  const call = ['schemas']
  if (ctx.parsed.positional.length > 1) return 'Usage: /obs schemas [DIR]'
  const dir = outFlag(ctx) ?? ctx.parsed.positional[0]
  if (dir) call.push('--out', dir)
  const doc = await runBridge<SchemasDoc>($, call, { timeoutMs: EXPORT_TIMEOUT_MS })
  return `JSON Schemas of ${count(doc.files.length, 'view')} (${fmtBytes(doc.bytes)}) written to ${doc.path}.`
}

/** `/obs json | bundle | schemas`: one bridge export each, its row naming what was written. */
export async function exportCmd($: EngineInterface, ctx: CommandContext): Promise<CommandRunResult> {
  const invalidOutput = outputError(ctx)
  if (invalidOutput) return { text: markOutcome(ctx.telemetry, 'rejected', invalidOutput) }
  const spec = sessionSpec(ctx)
  try {
    switch (ctx.parsed.sub) {
      case 'issue_export':
      case 'auto_fix': {
        const sub = ctx.parsed.sub
        if (sub === 'auto_fix' && !ctx.personRequested) return { text: 'Run /obs auto_fix directly in your current session.' }
        await ensureReady($, ctx.options)
        const { argv, transcript } = await sessionArgv($, spec, undefined, captureSessionSpec(ctx))
        if (sub === 'auto_fix') return { text: await autoFix($, ctx, argv, transcript.sessionId), isTextDisplayOnly: true }
        const call = [sub, ...argv]
        const out = outFlag(ctx)
        if (out) call.push(...valueArgv('out', out))
        const doc = await runBridge<Empty | { text: string }>($, call, { timeoutMs: EXPORT_TIMEOUT_MS })
        return { text: 'empty' in doc ? EMPTY_TEXT : spec ? doc.text : doc.text + '\n' + nextCue('issue_export') }
      }
      case 'json':
        return { text: await exportJson($, ctx, spec) }
      case 'bundle':
        return { text: await bundle($, ctx, spec) }
      default:
        return { text: await schemas($, ctx) }
    }
  } catch (e) {
    return { text: observedError(ctx.telemetry, e, spec) }
  }
}
