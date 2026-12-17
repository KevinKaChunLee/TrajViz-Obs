/** The bridge creates a clean detached copy, then waits for a native session fork
 * before it writes the reviewed instruction. Release only copies the host never used. */
export async function autoFix(
  argv: string[], run: (args: string[], signal?: AbortSignal) => Promise<Record<string, unknown>>,
  fork: (directory: string, retain: () => void) => Promise<string>,
): Promise<Record<string, unknown>> {
  const plan = await run(argv)
  if (!plan.needs_fork) return plan
  if (typeof plan.directory !== 'string' || typeof plan.worktree !== 'string' || !argv.includes('--apply')) {
    throw new Error('Invalid auto-fix preparation. No edit attempted.')
  }
  const prepared = typeof plan.fork_token === 'string' ? [...argv, '--fork-token', plan.fork_token] : argv
  let id: string, retained = false
  try {
    id = await fork(plan.directory, () => { retained = true })
  } catch (error) {
    // The command's signal may already be cancelled. Never retry an uncertain move or a failed write.
    const discarded = !retained && typeof plan.fork_token === 'string' &&
      await run([...prepared, '--discard-unforked'], AbortSignal.timeout(30_000))
        .then(result => result.discarded === true, () => false)
    const note = discarded ? 'Removed the unused worktree.' : `Inspect the detached copy at ${plan.worktree}.`
    throw new Error(`Session fork failed. No instruction applied. ${note} ${error instanceof Error ? error.message : ''}`)
  }
  return run([...prepared, '--fork-id', id])
}
