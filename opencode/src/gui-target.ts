import { analyzeSelection, parseArgs, quoteOption } from './shared/args.js'
import { isSessionlessCommand } from './command-args.js'

/** Panel actions follow a saved selection. Explicit slash commands default to the current session. */
export function followTarget(args: string, currentID: string, target: { id: string; selector?: string; captureSessionID?: string }) {
  const parsed = parseArgs(args)
  if (!args || isSessionlessCommand(parsed) || ['pane', 'last', 'watch', 'statusline', 'cancel', 'auto_fix', 'report'].includes(parsed.sub)) return args
  if (parsed.sub === 'analyze' ? analyzeSelection(args).session !== undefined : parsed.flags.session !== undefined) return args
  if (!target.selector && target.id === currentID) return args
  const selection = quoteOption('session', target.selector ?? target.id) + (target.captureSessionID ? ` ${quoteOption('session-id', target.captureSessionID)}` : '')
  // The first token parsed as analyze, even if quoted. Insert the selector
  // before the question so anything after -- remains literal.
  return parsed.sub === 'analyze' ? args.replace(/^\s*\S+/, () => `analyze ${selection}`) : `${args} ${selection}`
}
