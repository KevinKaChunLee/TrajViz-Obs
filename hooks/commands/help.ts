import type { CommandRunResult, EngineInterface } from 'claude-code'
import { commandHelp } from '../../shared/help'
import type { CommandContext } from './index'

export async function help(_$: EngineInterface, ctx: CommandContext): Promise<CommandRunResult> {
  return { text: commandHelp('claude', ctx.parsed.positional[0]) }
}
