/** Remember spawned auto-fix workers so their later summary can return to the original session. */
const workers = new Set<string>()

export function rememberAutoFixWorker(agentId: string): void {
  workers.add(agentId)
}

export function takeAutoFixWorker(agentId: string | undefined): boolean {
  return typeof agentId === 'string' && workers.delete(agentId)
}

export function autoFixStarted(agentId?: string): string {
  return agentId
    ? `Auto-fix started · ${agentId}. Review the diff with Git when the worker finishes.`
    : 'Auto-fix started. Review the diff with Git when the worker finishes.'
}
