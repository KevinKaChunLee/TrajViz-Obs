import { describe, expect, test } from 'bun:test'
import { OpenCode } from '@opencode/client'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { captureSession, validateSource } from '../src/collect.js'

type Reader = Parameters<typeof captureSession>[0]
const session = (id: string, parentID?: string, fork?: object) => ({ id, parentID, fork, location: {directory:'/demo'} })

describe('native OpenCode history collection', () => {
  test('Desktop capture and sync validation work without Node globals and retain UTF-8 limits', () => {
    const code = `
      delete globalThis.Buffer
      const { captureSession, validateSource } = await import('./src/collect.ts')
      const { Obs } = await import('./src/rpc.ts')
      const session = { id: 'ses_browser', location: { directory: '/demo' } }
      const messages = [{ id: 'unicode', type: 'assistant', text: '🧪' }]
      const reader = { session: { get: async () => session },
        message: { list: async () => ({ data: messages, cursor: {} }) } }
      const source = await captureSession(reader, session.id)
      validateSource(source)
      Obs.methods.sync.input.parse({ source })
      const sessionBytes = new TextEncoder().encode(JSON.stringify(session)).byteLength
      const remaining = JSON.stringify(messages).length
      let limited = false
      try {
        await captureSession(reader, session.id, undefined, new Set(), { bytes: 32 * 1024 * 1024 - sessionBytes - remaining })
      } catch (error) { limited = error.message.includes('32 MiB') }
      if (!limited) throw new Error('Unicode payload bypassed the UTF-8 byte limit')
      console.log(JSON.stringify({ id: source.session.id, text: source.messages[0].text, limited }))
    `
    const output = execFileSync(process.execPath, ['--eval', code], {
      cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 10_000,
    })
    expect(JSON.parse(output)).toEqual({ id: 'ses_browser', text: '🧪', limited: true })
  })

  test('follows opaque cursors and confirmed subagents, retaining pre-compaction history', async () => {
    const requests: object[] = []
    const child = session('ses_child','ses_root'), fork = session('ses_fork','ses_root',{sessionID:'ses_root'})
    const reader = {
      session: { get: async ({sessionID}: {sessionID:string}) => sessionID === 'ses_root' ? session(sessionID) : sessionID === 'ses_child' ? child : fork },
      message: {list: async (input: {sessionID:string;cursor?:string}) => {
        requests.push(input)
        if (input.sessionID === 'ses_child') return {data:[{id:'child_work',type:'assistant',content:[]}],cursor:{}}
        if (!input.cursor) return { data:[{id:'before_compaction',type:'user',text:'Earlier task'},{id:'compact',type:'compaction',status:'completed'}], cursor:{next:'opaque+/next='} }
        return {data:[{id:'spawn',type:'assistant',content:[{type:'tool',name:'subagent',state:{metadata:{sessionID:'ses_child'}}},{type:'tool',name:'subagent',state:{metadata:{sessionID:'ses_fork'}}},{type:'tool',name:'read',state:{metadata:{sessionID:'ses_wrong'}}}]}],cursor:{}}
      }},
    } as unknown as Reader
    const source = await captureSession(reader,'ses_root')
    expect(source.messages.map(m=>m.id)).toEqual(['before_compaction','compact','spawn'])
    expect(source.children.map(c=>c.session.id)).toEqual(['ses_child'])
    expect(source.messages[2]!.content).toMatchObject([
      { state: { metadata: { sessionID: 'ses_child' } } },
      { state: { metadata: { sessionId: 'ses_fork' } } },
      { state: { metadata: { sessionID: 'ses_wrong' } } },
    ])
    expect(source.messages[2]).not.toHaveProperty('content.1.state.metadata.sessionID')
    expect(requests[1]).toEqual({sessionID:'ses_root',limit:200,cursor:'opaque+/next='})
    expect(validateSource(source)).toBe(source)
  })

  test('rejects a subagent tree beyond the bridge depth limit, including externally synced captures', async () => {
    let last = 32
    const reader = {
      session: { get: async ({ sessionID }: { sessionID: string }) => session(sessionID, String(Number(sessionID) - 1)) },
      message: { list: async ({ sessionID }: { sessionID: string }) => ({ cursor: {}, data: Number(sessionID) === last ? [] : [
        { type: 'assistant', content: [{ type: 'tool', name: 'agent', state: { metadata: { sessionID: String(Number(sessionID) + 1) } } }] },
      ] }) },
    } as unknown as Reader
    const source = await captureSession(reader, '0')
    expect(validateSource(source)).toBe(source)
    expect(() => validateSource({ ...source, session: session('outer'), children: [source] })).toThrow('depth')
    last++
    await expect(captureSession(reader, '0')).rejects.toThrow('depth')
  })

  test('rejects repeated cursors rather than returning silently truncated history', async () => {
    const reader = {session:{get:async()=>session('ses_root')},message:{list:async()=>({data:[],cursor:{next:'same'}})}} as unknown as Reader
    await expect(captureSession(reader,'ses_root')).rejects.toThrow('repeated a message cursor')
  })

  test('deleted children do not drop surviving agents or publish a partial history', async () => {
    const requests: string[] = []
    const spawn = (name: string, sessionID: string) => ({ type: 'tool', name, state: { metadata: { sessionID } } })
    const history = (content: object[], next?: string) => Response.json({ data: [{ type: 'assistant', content }], cursor: { next } })
    // The 2.x SDK throws a tagged error for a declared 404 without a status property.
    const client = OpenCode.make({ baseUrl: 'http://fixture.invalid', fetch: (async url => {
      const { pathname, searchParams } = new URL(String(url))
      const [, , , id, message] = pathname.split('/')
      requests.push(pathname)
      const missing = () => Response.json({ _tag: 'SessionNotFoundError', sessionID: id, message: 'Deleted' }, { status: 404 })
      if (id === 'gone') return missing()
      if (!message) return Response.json({ data: session(id!, id === 'root' ? undefined : 'root') })
      if (id === 'root') return history([spawn('task', 'gone'), spawn('subagent', 'partial'), spawn('agent', 'kept'), spawn('Agent', 'another')])
      if (id === 'partial') return searchParams.has('cursor') ? missing() : history([], 'next')
      return history([])
    }) as typeof fetch })
    const source = await captureSession(client, 'root')
    expect(source.children.map(child => child.session.id)).toEqual(['kept', 'another'])
    expect(source.messages[0]!.content).toHaveLength(4)
    expect(source.messages[0]).toHaveProperty('content.0.state.metadata.sessionID', 'gone')
    expect(requests.filter(path => path === '/api/session/kept')).toHaveLength(1)
    expect(requests.filter(path => path === '/api/session/partial/message')).toHaveLength(2)
    await expect(captureSession(client, 'gone')).rejects.toThrow('Deleted')
  })

  test('only child 404 responses are optional, and missing references count toward the family limit', async () => {
    const refs = ['missing']
    let error: unknown = { status: 404 }
    const reader = {
      session: { get: async ({ sessionID }: { sessionID: string }) => {
        if (sessionID !== 'root') throw error
        return session(sessionID)
      } },
      message: { list: async () => ({ data: [{ type: 'assistant', content: refs.map(sessionID =>
        ({ type: 'tool', name: 'agent', state: { metadata: { sessionID } } })) }], cursor: {} }) },
    } as unknown as Reader
    expect((await captureSession(reader, 'root')).children).toEqual([])
    for (error of [{ status: 403 }, { response: { status: 503 } }, { _tag: 'SessionNotFoundError', sessionID: 'root' }]) {
      await expect(captureSession(reader, 'root')).rejects.toEqual(error)
    }
    error = { response: { status: 404 } }
    refs.push(...Array.from({ length: 63 }, (_, i) => 'deleted' + i))
    await expect(captureSession(reader, 'root')).rejects.toThrow('64 sessions')
  })

  test('a nested agent is only attached to its confirmed parent even if another session referenced it first', async () => {
    const requests: string[] = []
    const reader = {
      session: { get: async ({ sessionID }: { sessionID: string }) => {
        requests.push(sessionID)
        return session(sessionID, sessionID === 'agent' ? 'parent' : 'root')
      } },
      message: { list: async ({ sessionID }: { sessionID: string }) => {
        const ids = sessionID === 'root' ? ['agent', 'parent'] : ['agent']
        const content = ids.map(sessionID => ({ type: 'tool', name: 'agent', state: { metadata: { sessionID } } }))
        return { data: [{ type: 'assistant', content }], cursor: {} }
      } },
    } as unknown as Reader
    const source = await captureSession(reader, 'root')
    expect(source.children.map(child => child.session.id)).toEqual(['parent'])
    expect(source.children[0]?.children.map(child => child.session.id)).toEqual(['agent'])
    expect(source.messages[0]).not.toHaveProperty('content.0.state.metadata.sessionID')
    expect(source.children[0]?.messages[0]).toHaveProperty('content.0.state.metadata.sessionID', 'agent')
    expect(requests).toEqual(['root', 'agent', 'parent'])
  })

  test('cancellation takes precedence over a missing child response', async () => {
    const controller = new AbortController()
    const reader = {
      session: { get: async ({ sessionID }: { sessionID: string }) => {
        if (sessionID === 'root') return session('root')
        controller.abort(new Error('capture interrupted'))
        throw { status: 404 }
      } },
      message: { list: async () => ({ data: [{ type: 'assistant', content: [
        { type: 'tool', name: 'agent', state: { metadata: { sessionID: 'gone' } } },
      ] }], cursor: {} }) },
    } as unknown as Reader
    await expect(captureSession(reader, 'root', controller.signal)).rejects.toThrow('capture interrupted')
  })

  test('an unexpected child history error remains an explicit collection failure', async () => {
    const reader = {session:{get:async({sessionID}:{sessionID:string})=>{if(sessionID!=='ses_root')throw new Error('child inaccessible');return session(sessionID)}},message:{list:async()=>({data:[{type:'assistant',content:[{type:'tool',name:'subagent',state:{metadata:{sessionID:'ses_child'}}}]}],cursor:{}})}} as unknown as Reader
    await expect(captureSession(reader,'ses_root')).rejects.toThrow('child inaccessible')
  })

  test('validates recursive source contracts and duplicate session identities', () => {
    const root = {source_format:'opencode_v2',schema_version:1,directory:'/demo',session:{id:'ses_root'},messages:[],children:[]} as const
    expect(()=>validateSource({...root,children:[{...root}]})).toThrow('Invalid')
    expect(()=>validateSource({...root,children:[{}]})).toThrow('Invalid')
    expect(()=>validateSource({...root,messages:[null]})).toThrow('Invalid')
    expect(()=>validateSource({...root,schema_version:2})).toThrow('Invalid')
  })
})
