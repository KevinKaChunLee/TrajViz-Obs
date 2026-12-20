import type { CommandRunResult, EngineInterface } from 'claude-code'
import { nextCue } from '../lib/display'
import { runBridge } from '../lib/bridge'
import { displayText, fmtBytes, fmtInt, fmtTime } from '../lib/format'
import { configDir } from '../lib/paths'
import { resolveTranscript } from '../lib/session'
import { ensureReady } from '../lib/snapshot'
import { markOutcome } from '../lib/telemetry'
import type { CommandContext } from './index'
import { MAX_LIMIT } from './inline'
import { observedError, sessionSpec } from './overview'

const SESSIONS_TIMEOUT_MS = 120_000

export const SESSIONS_USAGE = `Usage: /obs sessions [N]  (N from 1 to ${MAX_LIMIT})`

/** One of the bridge's `sessions` rows: stat and a glance at the file, never a load. */
export type SessionRow = { id: string; path: string; mtime_ms: number; size: number; records: number | null; started: string | null; title?: string }

type SessionsDoc = { project_dir: string; sessions: SessionRow[]; cut?: number }

/** Keep exact IDs copyable on a separate line, even on a narrow terminal. */
function line(text: string): string {
  return displayText(text).replace(/[\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim()
}

export function sessionsTable(doc: SessionsDoc, currentId: string): string {
  const n = doc.sessions.length
  if (!n) return `No sessions for this project in ${line(doc.project_dir)}.`
  const lines = [`${fmtInt(n)} session${n === 1 ? '' : 's'} · newest first · ● current`]
  for (const s of doc.sessions) {
    const when = fmtTime(new Date(s.started ?? s.mtime_ms), true)
    const title = s.title && line(s.title)
    const count = s.records == null ? '' : ` · ${fmtInt(s.records)} ${s.records === 1 ? 'record' : 'records'}`
    const id = line(s.id)
    lines.push(`${s.id === currentId ? '●' : ' '} ${when} · ${title || id}`,
      `  ${title ? id + ' · ' : ''}${fmtBytes(s.size)}${count}`)
  }
  if (doc.cut) lines.push(`  … ${fmtInt(doc.cut)} more`)
  return lines.join('\n')
}

/** `/obs sessions [N]`: this project's sessions, newest first, through the bridge's `sessions`. */
export async function sessions($: EngineInterface, ctx: CommandContext): Promise<CommandRunResult> {
  const n = ctx.parsed.positional[0]
  const limit = n === undefined ? undefined : /^\d+$/.test(n) ? Number(n) : 0
  if (ctx.parsed.positional.length > 1 || (limit !== undefined && (limit < 1 || limit > MAX_LIMIT))) return { text: markOutcome(ctx.telemetry, 'rejected', SESSIONS_USAGE) }
  const spec = sessionSpec(ctx)
  try {
    await ensureReady($, ctx.options)
    if (spec) {
      const transcript = await resolveTranscript($, spec)
      const doc = await runBridge<{ text: string }>($, ['capture-sessions', '--transcript', transcript.path, '--limit', String(limit ?? 20)], { timeoutMs: SESSIONS_TIMEOUT_MS })
      return { text: doc.text, isTextDisplayOnly: true }
    }
    const argv = ['sessions', '--cwd', await $.session.cwd(), '--config-dir', await configDir($)]
    if (limit !== undefined) argv.push('--limit', String(limit))
    const doc = await runBridge<SessionsDoc>($, argv, { timeoutMs: SESSIONS_TIMEOUT_MS })
    const text = sessionsTable(doc, await $.session.id())
    return { text: doc.sessions.length === 0 ? markOutcome(ctx.telemetry, 'empty', text) : text + '\n' + nextCue('sessions'), isTextDisplayOnly: true }
  } catch (e) {
    return { text: observedError(ctx.telemetry, e, spec) }
  }
}
