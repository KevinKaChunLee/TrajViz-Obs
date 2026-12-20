import type { CommandRunResult, EngineInterface, PluginOptions } from 'claude-code'
import { lockPublication, publicationGeneration } from '../lib/publication'
import { NoPythonError } from '../lib/python'
import { BUSY_TEXT, captureSnapshot, isEmpty } from '../lib/snapshot'
import { readLatest, readSavedPane, writePaneTab, writeSavedPane } from '../lib/state'
import { markOutcome, type OutcomeTracker } from '../lib/telemetry'
import { syncStatusLine } from '../lib/watch'
import { PANE_ID, placePane } from '../render/pane'
import type { CommandContext } from './index'
import { EMPTY_TEXT, NO_TRANSCRIPT_TEXT, captureSessionSpec, observedError, overview, sessionSpec } from './overview'

export const PANE_OPENED_TEXT = 'obs pane opened.'
export const PANE_CLOSED_TEXT = 'obs pane closed.'

// ui.open can mount a pane before captureSnapshot has claimed the refresh
// atom. Cover that interval without fabricating an empty/error state.
let opening: { key: string; dismissed: boolean } | undefined
let paneGeneration = 0
let problem: { generation: number; message: string } | undefined

export function paneOpening(): boolean {
  return Boolean(opening && !opening.dismissed)
}

/** A failed first load should not masquerade as an unrequested snapshot. */
export function paneProblem(): string | undefined {
  return problem?.generation === publicationGeneration() ? problem.message : undefined
}

/** Closing hides this request's completion. Never reopen on receipt of data. */
export async function dismissPane($: EngineInterface): Promise<void> {
  if (opening) opening.dismissed = true
  problem = undefined
  await unpinPane($, false)
}

/**
 * One more snapshot for the pane (the `r` key, or `/obs pane` before any):
 * through the bridge for `spec`, else the session `--session` selected,
 * else the current one. Publishing the result redraws the pane, including
 * when an empty snapshot replaces older data. Returns text for an empty
 * result or an error, and null for a populated snapshot.
 */
export async function refreshPane($: EngineInterface, options: PluginOptions, spec?: string, captureSessionId?: string, telemetry?: OutcomeTracker): Promise<string | null> {
  const token = paneGeneration
  const generation = publicationGeneration()
  const selected = await readSavedPane($)
  const target = spec ?? selected?.path ?? undefined
  const capture = captureSessionId ?? (spec === undefined ? selected?.captureSessionId : undefined)
  return updatePaneSnapshot($, options, token, generation, target, capture, telemetry)
}

/** Explicitly unpin even if this conversation has no transcript yet. */
export async function returnToLive($: EngineInterface): Promise<void> {
  await unpinPane($, true)
}

/** Discard late replies even when the user closed the pane before its first capture. */
async function unpinPane($: EngineInterface, resetTab: boolean): Promise<void> {
  paneGeneration++
  const release = await lockPublication()
  try {
    const pinned = await readSavedPane($)
    if (pinned) await writeSavedPane($, null)
    if (resetTab || pinned) await writePaneTab($, 1)
  } finally { release() }
}

/** Capture exactly the requested session. An absent selector returns to the current session. */
async function updatePaneSnapshot($: EngineInterface, options: PluginOptions, token: number, generation: number, target?: string, capture?: string, telemetry?: OutcomeTracker): Promise<string | null> {
  let snap
  problem = undefined
  try {
    const result = await captureSnapshot($, options, target, generation, capture)
    snap = result.snap
    if (target) {
      const release = await lockPublication()
      try {
        if (token !== paneGeneration || generation !== publicationGeneration()) return null
        const previous = await readSavedPane($)
        const { path, sessionId } = result.transcript
        if (path !== previous?.path || capture !== previous.captureSessionId) await writePaneTab($, 1)
        await writeSavedPane($, { path, label: capture ?? sessionId, ...(capture ? { captureSessionId: capture } : {}), snap })
      } finally { release() }
    }
  } catch (e) {
    const row = observedError(telemetry, e, target)
    if (token === paneGeneration && !opening?.dismissed && row !== BUSY_TEXT && generation === publicationGeneration()) {
      // Keep arbitrary installer stderr, paths and imported content out of cached UI state.
      const message = row === NO_TRANSCRIPT_TEXT ? row
        : e instanceof NoPythonError ? 'Install uv or Python 3.11+, then run /obs again.'
        : row.startsWith('obs setup:') ? 'Setup failed. Check /obs doctor, then run /obs setup.'
        : target ? 'Cannot open the saved session. Check /obs sessions or run /obs to return to live.'
        : 'Could not analyze this session. Check /obs doctor, then press r to retry.'
      problem = { generation, message }
      $.ui.invalidate('ui.render')
    }
    return row
  }
  if (!target) void syncStatusLine($, snap, generation)
  if (isEmpty(snap)) return markOutcome(telemetry, 'empty', EMPTY_TEXT)
  return null
}

/**
 * `/obs pane`: opens the pane with focus, docked beside a fullscreen
 * transcript and inline (`rows: 14`) on the main screen, and takes the
 * first snapshot when there is none yet; `/obs pane close` closes it.
 */
export async function pane($: EngineInterface, ctx: CommandContext): Promise<CommandRunResult> {
  if (ctx.parsed.positional[0] === 'close') {
    await $.ui.close({ id: PANE_ID })
    await dismissPane($)
    return { text: PANE_CLOSED_TEXT }
  }
  const seat = { focus: true, inline: ctx.presentation?.isFullscreen !== true }
  const bare = ctx.args.trim() === ''
  const spec = sessionSpec(ctx)
  const capture = captureSessionSpec(ctx)
  const key = JSON.stringify([spec, capture])
  if (opening) {
    if (opening.dismissed || opening.key !== key) return { text: markOutcome(ctx.telemetry, 'rejected', BUSY_TEXT) }
    await placePane($, seat)
    return bare ? {} : { text: PANE_OPENED_TEXT }
  }
  const request = { key, dismissed: false }
  opening = request
  try {
    if (!spec) await unpinPane($, bare)
    if (request.dismissed) return {}
    let placed
    try { placed = await placePane($, seat) } catch (error) {
      if (!bare) throw error
    }
    if (request.dismissed) return {}
    if (!placed || (bare && !placed.isPlaced)) return overview($, ctx)
    let row: string | null = null
    if (bare || spec !== undefined || (await readLatest($)) === null) {
      row = await refreshPane($, ctx.options, spec, capture, ctx.telemetry)
    }
    if (request.dismissed) return {}
    if (bare) return row === null ? {} : { text: row }
    const message = placed.isPlaced ? PANE_OPENED_TEXT : markOutcome(ctx.telemetry, 'error', `obs pane is open but not drawn: ${placed.reason}`)
    return { text: row === null ? message : `${message}\n${row}` }
  } finally {
    if (opening === request) opening = undefined
    if (!request.dismissed) $.ui.invalidate('ui.render')
  }
}
