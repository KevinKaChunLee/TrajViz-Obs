import { isSessionlessCommand } from './shared/command-args.js'
import type { Parsed } from './shared/args.js'

export * from './shared/command-args.js'

/** Stop follows the selected dashboard owner, but only the server needs to resolve it. */
export function needsSessionSource(parsed: Parsed): boolean {
  return !isSessionlessCommand(parsed) && parsed.sub !== 'report' && !(parsed.sub === 'dashboard' && parsed.positional[0] === 'stop')
}
