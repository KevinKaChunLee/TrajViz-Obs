import { captureSession, record } from '../collect.js'
import type { Origin } from './transport.js'

const matches = (a: Origin | undefined | null, b: Origin) =>
  a?.id === b.id && a.serverId === b.serverId && a.directory === b.directory

/** Fall back to the window's authenticated connection for a remote server
 * without a discoverable local service. Never use the visible message slice. */
async function capture(server: ServerService, origin: Origin, requestID: string, current: () => boolean) {
  const options = { server: origin.serverId, directory: origin.directory, timeout: 12 }
  const signal = AbortSignal.timeout(12_000)
  async function read<T>(id: string, suffix = '') {
    if (!current() || !id.startsWith('ses')) throw new Error('Session changed.')
    const path = '/api/session/' + server.EncodeUri(id) + suffix
    const result = await server.RequestAsync<T>('GET', path, undefined, options)
    if (!result.ok || !result.json) throw Object.assign(new Error('Session read failed.'), { status: result.status })
    return result.json
  }
  const source = await captureSession({
    session: { get: async ({ sessionID }) => {
      const { data } = await read<{ data: unknown }>(sessionID)
      if (sessionID === origin.id && record(record(data).location).directory !== origin.directory) {
        throw new Error('Session moved.')
      }
      return data
    } },
    message: { list: ({ sessionID, limit, cursor }) => read(sessionID,
      '/message?limit=' + limit + (cursor ? '&cursor=' + server.EncodeUri(cursor) : '&order=asc')) },
  }, origin.id, signal)
  if (current()) await server.RpcAsync('trajviz-obs', 'sync', { source, requestID }, options)
}

async function fork(server: ServerService, origin: Origin, requestID: string, current: () => boolean) {
  const options = { server: origin.serverId, directory: origin.directory, timeout: 12 }
  let forkID: string | undefined
  try {
    const response = await server.RequestAsync('POST', '/api/session/' + server.EncodeUri(origin.id) + '/fork', {}, options)
    const child = record(response.json?.data)
    if (response.ok && record(child.fork).sessionID === origin.id &&
        typeof child.id === 'string' && child.id.startsWith('ses') && child.id !== origin.id) forkID = child.id
  } catch { /* A negative reply lets the server clean up the prepared worktree promptly. */ }
  if (current()) await server.RpcAsync('trajviz-obs', 'forked', forkID ? { requestID, forkID } : { requestID }, options)
}

/** Only the window holding a pending, approved apply may create its fork. */
export function connectEvents(ctx: WindowContext, pending: (runID: string) => Origin | undefined,
  childChanged?: (session: Session, childID: string) => void): void {
  const server = ctx.GetService('Server'), sessions = ctx.GetService('Sessions')
  const captures = new Set<string>(), forks = new Set<string>()
  const prefix = 'rpc.trajviz-obs.'
  server.OnEvent<unknown>(prefix, { server: '*' }).Connect(async event => {
    if (event.type !== prefix + 'capture' && event.type !== prefix + 'fork' && event.type !== prefix + 'changed') return
    const payload = record(event.data)
    const { sessionID, requestID, runID } = payload.sessionID == null ? record(payload.data) : payload
    if (typeof sessionID !== 'string' || !sessionID.startsWith('ses')) return
    const routed = sessions.Routed()
    if (!routed?.directory || routed.serverId !== event.serverId ||
        (event.directory && event.directory !== routed.directory)) return
    if (event.type === prefix + 'changed') {
      if (sessionID !== routed.id) childChanged?.(routed, sessionID)
      return
    }
    if (typeof requestID !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(requestID)) return
    const origin = { id: sessionID, serverId: routed.serverId, directory: routed.directory }
    const current = () => matches(sessions.Routed(), routed)
    try {
      if (event.type === prefix + 'fork') {
        if (typeof runID !== 'string' || !matches(routed, origin) || !matches(pending(runID), origin)) return
        for (const id of forks) if (!pending(id)) forks.delete(id)
        if (forks.has(runID)) return
        forks.add(runID)
        await fork(server, origin, requestID, () => current() && matches(pending(runID), origin))
      } else {
        // A selected saved session can be different from the routed session.
        const known = () => current() && (matches(routed, origin) || matches(sessions.Get(sessionID, origin.serverId), origin))
        if (captures.has(requestID) || !known()) return
        captures.add(requestID)
        if (captures.size > 128) captures.delete(captures.values().next().value!)
        await capture(server, origin, requestID, known)
      }
    } catch { /* Cancellation, disconnection or a reply from another window ends the request. */ }
  })
}
