import type { CommandPresentation, CommandRunResult, EngineInterface, PluginOptions } from 'claude-code'
import { dispatch } from '../commands/index'
import { parseArgs, quoteOption } from './args'
import { withActionProgress } from './progress'
import { publicationGeneration } from './publication'
import { derivedTranscriptPath } from './session'
import { readSavedPane, readSession } from './state'

export type ActionContext = {
  options: PluginOptions
  presentation?: CommandPresentation
}

/**
 * A plugin's command.run skips its own hooks in the native host. UI actions
 * therefore call the same dispatcher directly, then print its answer; they
 * never queue a slash command that cannot reach this plugin's handler.
 */
async function runAction($: EngineInterface, args: string, ctx: ActionContext): Promise<CommandRunResult> {
  const generation = publicationGeneration()
  const parsed = parseArgs(args)
  // The pane shows its own loading state. AI actions hand off from planning
  // to the model's per-call progress rather than stacking another line.
  const label = parsed.sub === 'dashboard' ? 'Opening dashboard…'
    : parsed.sub === 'json' ? 'Exporting JSON…' : undefined
  let result: CommandRunResult
  try {
    result = await withActionProgress($, label, () => dispatch($, { ...ctx, args, parsed, interactiveSession: true }))
  } catch (error) {
    result = { text: `obs: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (generation !== publicationGeneration()) return {}
  $.ui.log(`/obs ${args}`)
  // Native log rows sanitize embedded newlines as replacement characters.
  // Keep each result line readable, including multiline AI answers/errors.
  if (result.text) for (const line of result.text.trimEnd().split(/\r?\n/)) $.ui.log(line || ' ')
  return result
}

/**
 * A card or pane action applies to the displayed trajectory. The active
 * session keeps a plain command so its live engine context window is used;
 * another session, including a card retained across /clear, names its path.
 */
export async function runSnapshotCommand($: EngineInterface, snap: { transcript: { path: string; capture_session_id?: string } }, command: string, ctx: ActionContext): Promise<CommandRunResult> {
  const session = await readSession($)
  const current = session.transcriptPath ?? await derivedTranscriptPath($, await $.session.cwd(), await $.session.id())
  const isCurrent = snap.transcript.capture_session_id === undefined && snap.transcript.path === current
  const args = isCurrent ? command : `${command} ${quoteOption('session', snap.transcript.path)}${snap.transcript.capture_session_id === undefined ? '' : ` ${quoteOption('session-id', snap.transcript.capture_session_id)}`}`
  return runAction($, args, ctx)
}

/** A pane awaiting its first snapshot still applies actions to its selected session. */
export async function runSelectedCommand($: EngineInterface, command: string, ctx: ActionContext): Promise<CommandRunResult> {
  const selected = await readSavedPane($)
  return runAction($, selected ? `${command} ${quoteOption('session', selected.path)}${selected.captureSessionId === undefined ? '' : ` ${quoteOption('session-id', selected.captureSessionId)}`}` : command, ctx)
}
