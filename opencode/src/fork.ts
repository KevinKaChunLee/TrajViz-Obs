import type { LocationRef, OpenCodeClient } from '@opencode/client'
import { autoFixApproval } from './shared/auto-fix.js'
import { autoFixArgs, parseArgs } from './shared/args.js'
import { Obs, type CommandResult, type RunInput } from './rpc.js'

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

/** Only the window running this apply command can answer, and only once. */
export function listenForFork(client: OpenCodeClient, sessionID: string, runID: string,
                              options: { location?: LocationRef; signal: AbortSignal }, current: () => boolean) {
  const rpc = client.rpc(Obs)
  let claimed = false
  return rpc.events.on('fork', ({ data }) => {
    if (claimed || data.runID !== runID || data.sessionID !== sessionID || options.signal.aborted || !current()) return
    claimed = true
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(12_000)])
    void (async () => {
      const fork = await client.session.fork({ sessionID }, { signal }).catch(() => undefined)
      if (signal.aborted || !current()) return
      const forkID = fork?.fork?.sessionID === sessionID && fork.id !== sessionID ? fork.id : undefined
      await rpc.forked({ requestID: data.requestID, ...(forkID ? { forkID } : {}) }, { ...options, signal })
    })().catch(() => { /* The server expires unanswered requests without applying changes. */ })
  })
}
