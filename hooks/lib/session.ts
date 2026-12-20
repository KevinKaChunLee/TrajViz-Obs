// Which transcript `/obs` analyzes: the one the classic hooks last saw, else
// the path Claude Code derives from the session id and working directory,
// else the bridge's scan; `--session <id|prefix|path>` goes to the bridge.
// Every helper taking `$` is a function declaration (validate follows `$`
// into one); state is reached only through the functions in state.ts.
import type { EngineInterface } from 'claude-code'
import { BridgeError, runBridge } from './bridge'
import { valueArgv } from './args'
import { configDir, projectSlug } from './paths'
import { invalidatePublication, lockPublication } from './publication'
import { readFlags, readSession, stampRefresh, updateSession, writeLatest, writePaneTab, writeSavedPane } from './state'

/** A transcript to analyze: its path and the session id it belongs to. */
export type Transcript = { path: string; sessionId: string; captureSessionId?: string }

/** The bridge's `resolve` document (`sessions.Resolved`). */
type Resolved = { path: string; session_id: string; project_dir?: string; kind?: 'file' | 'dir' }

/** How long the bridge's `resolve` may take. */
export const RESOLVE_TIMEOUT_MS = 120_000

/** The transcript Claude Code writes for `id` in `cwd`: `<configDir>/projects/<slug>/<id>.jsonl`. */
export async function derivedTranscriptPath($: EngineInterface, cwd: string, id: string): Promise<string> {
  return `${await configDir($)}/projects/${projectSlug(cwd)}/${id}.jsonl`
}

/** `resolve --cwd … --config-dir … <selector>` through the bridge. */
async function resolveViaBridge($: EngineInterface, selector: string[]): Promise<Transcript> {
  const argv = ['resolve', '--cwd', await $.session.cwd(), '--config-dir', await configDir($), ...selector]
  const doc = await runBridge<Resolved>($, argv, { timeoutMs: RESOLVE_TIMEOUT_MS })
  return { path: doc.path, sessionId: doc.session_id }
}

/**
 * The transcript to analyze. With `spec` (an id, a unique id prefix, a path
 * to a TrajViz-readable file or a session directory) the bridge resolves it
 * (`not_found` or `ambiguous` with its candidates as a BridgeError).
 * Otherwise the current session's: the latest `transcript_path` a classic
 * hook stored, else the derived path when `$.fs.exists` says so, else the
 * bridge's scan of every project folder for `<id>.jsonl`.
 */
export async function resolveTranscript($: EngineInterface, spec?: string, captureSessionId?: string): Promise<Transcript> {
  if (spec) return { ...await resolveViaBridge($, valueArgv('session', spec)), ...(captureSessionId === undefined ? {} : { captureSessionId }) }
  const known = await readSession($)
  if (known.transcriptPath) return { path: known.transcriptPath, sessionId: known.sessionId ?? (await $.session.id()) }
  const id = await $.session.id()
  const derived = await derivedTranscriptPath($, await $.session.cwd(), id)
  if (await $.fs.exists(derived)) return { path: derived, sessionId: id }
  return resolveViaBridge($, ['--session-id', id])
}

/** Older plugin versions published imported data in the live slot. Never serve it to the agent. */
export async function clearLegacyPin($: EngineInterface): Promise<void> {
  const release = await lockPublication()
  try {
    if (!(await readSession($)).selected) return
    await invalidateSession($)
    await updateSession($, s => ({ ...s, selected: null }))
  } finally { release() }
}

/** Clears the previous session's live data and invalidates an in-flight bridge reply. */
async function invalidateSession($: EngineInterface): Promise<void> {
  invalidatePublication()
  await writeLatest($, null)
  await writeSavedPane($, null)
  await writePaneTab($, 1)
  await stampRefresh($, { lastRunAt: 0, lastDurationMs: 0, lastSize: 0, lastMtimeMs: 0 })
  if ((await readFlags($)).statusline) $.ui.status(undefined)
}

/**
 * A clear or resume can end the session without a new session.start or a
 * local transcript. Release the pin even if the next prompt hasn't run yet.
 */
export async function forgetTranscript($: EngineInterface): Promise<void> {
  const release = await lockPublication()
  try {
    await updateSession($, s => ({ ...s, transcriptPath: null, sessionId: null, selected: null }))
    await invalidateSession($)
  } finally { release() }
}

/** Normal turns keep a pin, but never carry it into a different conversation. */
export async function rememberTranscript($: EngineInterface, e: { readonly transcript_path: string; readonly session_id: string; readonly source?: string }): Promise<void> {
  const restart = e.source === 'clear' || e.source === 'resume'
  if (!e.transcript_path) {
    if (restart) await forgetTranscript($)
    return
  }
  const release = await lockPublication()
  try {
    const previous = await readSession($)
    const changed = restart || (previous.sessionId !== null && previous.sessionId !== e.session_id)
    await updateSession($, s => ({
      ...s, transcriptPath: e.transcript_path, sessionId: e.session_id, selected: changed ? null : s.selected,
    }))
    if (changed || (previous.transcriptPath !== e.transcript_path && previous.transcriptPath !== null)) await invalidateSession($)
  } finally { release() }
}
