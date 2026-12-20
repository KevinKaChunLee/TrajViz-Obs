import { autoFixApproval } from './shared/auto-fix.js'
import { autoFixArgs, parseArgs } from './shared/args.js'
import type { CommandResult, RunInput } from './rpc.js'

/** Only a structured clean preview from this session can offer an apply action.
 * Use a distinct RPC phase so polling can never mistake the preview for the apply result. */
export function fixReview(input: RunInput, result: CommandResult) {
  const { sub, flags } = parseArgs(input.args)
  if (sub !== 'auto_fix' || Object.keys(flags).some(key => key !== 'issue') || result.sessionID !== input.sessionID ||
      !result.data || typeof result.data !== 'object') return
  const approval = autoFixApproval(result.data as Record<string, unknown>, flags.issue)
  if (!approval) return
  return {
    question: { id: input.runID, title: 'Apply fix?', message: approval.preview },
    apply: { ...input, args: [sub, ...autoFixArgs(approval.flags)].join(' '), confirmationID: 'apply' },
  }
}
