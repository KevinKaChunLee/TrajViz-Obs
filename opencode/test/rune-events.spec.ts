import { expect, test } from 'bun:test'
import { captureSession } from '../src/collect.js'
import { connectEvents } from '../src/rune/events.js'

const origin = { id: 'ses_root', directory: '/project', serverId: 'remote' }
const requestID = 'dfdc345a-f900-4135-b0d2-d6208edb2553'
const sessionID = origin.id
const scope = { server: 'remote', directory: '/project', timeout: 12 }
const child = { id: 'ses_copy', fork: { sessionID } }
const ok = (data: unknown) => ({ ok: true, json: { data } })
const native = (id: string) => ({ id, location: { directory: '/project' } })

function windowHost() {
  const calls: unknown[][] = [], replies: unknown[][] = []
  let listener!: (event: object) => Promise<void>
  const state = {
    routed: { ...origin }, approved: undefined as typeof origin | undefined,
    get: (id: string) => id === 'ses_saved' ? { ...origin, id } : undefined,
    request: async (_path: string): Promise<unknown> => ok(child),
  }
  const Server = {
    OnEvent: () => ({ Connect(callback: typeof listener) { listener = callback } }),
    EncodeUri: encodeURIComponent,
    async RequestAsync(method: string, path: string, body: unknown, options: unknown) {
      calls.push([method, path, body, options])
      return state.request(path)
    },
    async RpcAsync(...args: unknown[]) { replies.push(args) },
  }
  const Sessions = { Routed: () => state.routed, Get: (id: string) => state.get(id) }
  connectEvents({ GetService: (key: string) => key === 'Server' ? Server : Sessions } as never,
    id => id === 'approved' ? state.approved : undefined)
  const emit = (type: string, data: object, extra = {}) => listener({
    type: 'rpc.trajviz-obs.' + type, serverId: 'remote', data, ...extra,
  })
  return { state, calls, replies, emit }
}

test('Rune captures all pages and subagents from the requesting server, once per nonce', async () => {
  const { state, calls, replies, emit } = windowHost()
  const tool = (id: string) => ({ type: 'tool', name: 'agent', state: { metadata: { sessionID: id } } })
  const first = { type: 'user', text: '早上好' }
  const last = { type: 'assistant', content: [tool('ses_child'), tool('ses_deleted')] }
  state.request = async path => {
    if (path === '/api/session/ses_saved') return ok(native('ses_saved'))
    if (path === '/api/session/ses_saved/message?limit=200&order=asc') return { ok: true, json: { data: [first], cursor: { next: 'opaque+/=' } } }
    if (path === '/api/session/ses_saved/message?limit=200&cursor=opaque%2B%2F%3D') return { ok: true, json: { data: [last], cursor: {} } }
    if (path === '/api/session/ses_child') return ok({ ...native('ses_child'), parentID: 'ses_saved' })
    if (path === '/api/session/ses_child/message?limit=200&order=asc') return { ok: true, json: { data: [first], cursor: {} } }
    if (path === '/api/session/ses_deleted') return { ok: false, status: 404 }
    throw new Error('Unexpected request')
  }
  const event = { data: { requestID, sessionID: 'ses_saved' } }
  await Promise.all([emit('capture', event), emit('capture', event)])
  expect(calls).toHaveLength(6)
  for (const [method, , body, options] of calls) {
    expect([method, body, options]).toEqual(['GET', undefined, scope])
  }
  expect(replies).toHaveLength(1)
  expect(replies[0]).toMatchObject(['trajviz-obs', 'sync', {
    requestID, source: { session: { id: 'ses_saved' }, messages: [first, last],
      children: [{ session: { id: 'ses_child' }, messages: [first] }] },
  }, scope])
})

test('Rune ignores unrelated, stale, malformed and cross-server events', async () => {
  const { calls, replies, emit, state } = windowHost()
  const payload = { requestID, sessionID, runID: 'approved' }
  await emit('fork', payload)
  state.approved = origin
  for (const type of ['fork', 'capture']) {
    await emit(type, payload, { serverId: 'local' })
    await emit(type, payload, { directory: '/other' })
    await emit(type, { ...payload, requestID: 'malformed' })
    await emit(type, { ...payload, sessionID: 'ses_unknown' })
    await emit(type + '.other', payload)
  }
  await emit('fork', { ...payload, runID: 'wrong' })
  state.approved = { ...origin, serverId: 'other' }
  await emit('fork', payload)
  state.approved = { ...origin, directory: '/moved' }
  await emit('fork', payload)
  expect(calls).toHaveLength(0)
  expect(replies).toHaveLength(0)
})

test('Rune drops captures if the route or workspace changes before sync', async () => {
  const { calls, state, replies, emit } = windowHost()
  state.request = async () => ok({ id: sessionID, location: { directory: '/moved' } })
  await emit('capture', { requestID, sessionID })
  expect(calls).toHaveLength(1)
  state.request = async path => {
    if (!path.includes('/message?')) return ok(native(sessionID))
    state.routed = { ...origin, serverId: 'local' }
    return { ok: true, json: { data: [], cursor: {} } }
  }
  await emit('capture', { sessionID, requestID: crypto.randomUUID() })
  expect(calls).toHaveLength(3)
  expect(replies).toHaveLength(0)
})

test('Rune forks only once per approved apply and verifies the original parent', async () => {
  const { calls, state, replies, emit } = windowHost()
  state.approved = origin
  const payload = { requestID, sessionID, runID: 'approved' }
  await Promise.all([emit('fork', payload), emit('fork', { ...payload, requestID: crypto.randomUUID() })])
  expect(calls).toEqual([['POST', '/api/session/ses_root/fork', {}, scope]])
  expect(replies).toEqual([['trajviz-obs', 'forked', { requestID, forkID: child.id }, scope]])
})

test.each(['wrong parent', 'failed', 'cancelled', 'navigated'])('Rune never hands off a %s fork', async reason => {
  const { state, replies, emit } = windowHost()
  state.approved = origin
  state.request = async () => {
    if (reason === 'wrong parent') return ok({ ...child, fork: { sessionID: 'ses_other' } })
    if (reason === 'failed') throw new Error('Disconnected')
    if (reason === 'cancelled') state.approved = undefined
    if (reason === 'navigated') state.routed = { ...origin, id: 'ses_other' }
    return ok(child)
  }
  await emit('fork', { data: { requestID, sessionID, runID: 'approved' } })
  expect(replies).toEqual(['cancelled', 'navigated'].includes(reason) ? [] : [['trajviz-obs', 'forked', { requestID }, scope]])
})

test('native session size limits count the UTF-8 bytes of mixed and supplementary text exactly', async () => {
  const session = native(sessionID), messages = [{ text: 'A é 你好 😀 \ud800' }]
  const reader = { session: { get: async () => session }, message: { list: async () => ({ data: messages, cursor: {} }) } }
  const remaining = 32 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(session) + JSON.stringify(messages))
  const captured = await captureSession(reader, sessionID, undefined, new Set(), { bytes: remaining })
  expect(captured.messages).toEqual(messages)
  await expect(captureSession(reader, sessionID, undefined, new Set(), { bytes: remaining + 1 })).rejects.toThrow('32 MiB')
})
