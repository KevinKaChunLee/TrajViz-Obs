/** The bridge creates a clean detached copy, then waits for a native session fork
 * before it writes the reviewed instruction. A failed fork leaves the checkout clean. */
export async function autoFix(
  argv: string[], run: (args: string[]) => Promise<Record<string, unknown>>,
  fork: (directory: string) => Promise<string>,
): Promise<Record<string, unknown>> {
  const plan = await run(argv)
  if (!plan.needs_fork) return plan
  if (typeof plan.directory !== 'string' || typeof plan.worktree !== 'string' || !argv.includes('--apply')) {
    throw new Error('Invalid auto-fix preparation. No edit attempted.')
  }
  let id: string
  try {
    id = await fork(plan.directory)
  } catch (error) {
    throw new Error(`Session fork failed. No instruction applied. Inspect the detached copy at ${plan.worktree}. ${error instanceof Error ? error.message : ''}`)
  }
  return run([...argv, '--fork-id', id])
}
