import type { EngineInterface } from 'claude-code'

/** Remember spawned auto-fix workers so their later summary can return to the originating session. */
const workers = new Map<string, string>()

export function rememberAutoFixWorker(agentId: string, sessionId: string): void {
  workers.set(agentId, sessionId)
}

export function takeAutoFixWorker(agentId: string | undefined, sessionId: string): boolean {
  if (typeof agentId !== 'string' || workers.get(agentId) !== sessionId) return false
  workers.delete(agentId)
  return true
}

export function autoFixStarted(agentId?: string): string {
  return agentId
    ? `Auto-fix started · ${agentId}. Review the diff with Git when the worker finishes.`
    : 'Auto-fix started. Review the diff with Git when the worker finishes.'
}

/** `AgentSpawnArgs`: required `prompt`, plus the optional spawn fields the host accepts. */
export type AgentSpawnArgs = {
  prompt: string
  description?: string
  subagentType?: string
  model?: string
  name?: string
  cwd?: string
  parentAgentId?: string
}

type AgentSpawnResult = { model: string; agentId?: string; deny?: undefined } | { deny: string; model?: undefined; agentId?: undefined }
type SessionStatus = 'busy' | 'waiting' | 'idle'

/**
 * Local `claude-code` declarations are absent in this checkout. Spawn and
 * session info use this narrow host shape that matches the public API.
 */
type AutoFixHost = {
  agent?: { spawn?: (args: AgentSpawnArgs) => Promise<AgentSpawnResult> }
  session: EngineInterface['session'] & {
    info?: () => Promise<{ state?: { status?: SessionStatus } }>
  }
}

const hostOf = ($: EngineInterface): AutoFixHost => $ as EngineInterface & AutoFixHost

/**
 * Refuse spawn while the session is busy or waiting. When `$.session.info()`
 * has no `state`, the host has not reported status, so this check is skipped.
 */
export async function autoFixIdleRefusal($: EngineInterface): Promise<string | undefined> {
  const session = hostOf($).session
  if (typeof session.info !== 'function') return undefined
  let status: SessionStatus | undefined
  try {
    status = (await session.info()).state?.status
  } catch {
    return undefined
  }
  if (status === 'busy') return 'The session is busy. Wait until it is idle, then run /obs auto_fix again.'
  if (status === 'waiting') return 'The session is waiting for input. Finish that prompt, then run /obs auto_fix again.'
  return undefined
}

/** Spawn the worker in `cwd` after the idle check. The answer arrives later as `turn.complete`. */
export async function spawnAutoFixWorker($: EngineInterface, prompt: string, sessionId: string): Promise<string> {
  const idle = await autoFixIdleRefusal($)
  if (idle) return idle
  const agent = hostOf($).agent
  if (typeof agent?.spawn !== 'function') return 'This Claude Code build cannot start an auto-fix worker.'
  const started = await agent.spawn({ prompt, cwd: await $.session.cwd(), description: 'TrajViz auto-fix' })
  if (started.deny) return started.deny
  if (started.agentId) rememberAutoFixWorker(started.agentId, sessionId)
  return autoFixStarted(started.agentId)
}
