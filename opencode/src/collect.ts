export type NativeSource = {
  source_format: 'opencode_v2'
  schema_version: 1
  directory: string
  session: Record<string, unknown>
  messages: Record<string, unknown>[]
  children: NativeSource[]
  window?: number
}

// The SDK and Desktop's native Server service expose the same two reads.
type ReadOptions = { signal?: AbortSignal }
type MessagePage = { data: readonly unknown[]; cursor: { next?: string | null } }
type Reader = {
  session: { get(input: { sessionID: string }, options?: ReadOptions): Promise<unknown> }
  message: { list(input: { sessionID: string; limit: number; order?: 'asc'; cursor?: string }, options?: ReadOptions): Promise<MessagePage> }
}

// Match the bridge's OpenCode traversal limit so a deeper branch is never silently dropped.
const MAX_DEPTH = 32
export class HistoryFormatError extends Error {}
export const record = (v: unknown): Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {}

// Psychoscript has neither Buffer nor TextEncoder. Count UTF-8 without
// allocating a second copy of multi-megabyte tool outputs.
function jsonBytes(value: unknown): number {
  const text = JSON.stringify(value)
  // Skip ASCII spans in the native string search, outside the script VM.
  const first = text.search(/[^\x00-\x7f]/)
  if (first === -1) return text.length
  let bytes = first
  for (let i = first; i < text.length; i++) {
    const cp = text.codePointAt(i)!
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (cp > 0xffff) i++
  }
  return bytes
}
function account(budget: { bytes: number }, value: unknown) {
  budget.bytes += jsonBytes(value)
  if (budget.bytes > 32 * 1024 * 1024) throw new Error('Session family exceeds 32 MiB; use an explicit source export.')
}

function missingSession(error: unknown, id: string): boolean {
  // The 2.x SDK throws the declared error body for a 404. Other clients expose the HTTP status.
  const e = record(error)
  if (e.sessionID !== undefined && e.sessionID !== id) return false
  return e._tag === 'SessionNotFoundError' || e.status === 404 || record(e.response).status === 404
    || (e.reason === 'UnexpectedStatus' && record(e.cause).status === 404)
}

async function readMessages(client: Reader, sessionID: string, signal: AbortSignal | undefined, budget: { bytes: number }) {
  const messages: Record<string, unknown>[] = []
  let cursor: string | undefined
  const cursors = new Set<string>()
  do {
    signal?.throwIfAborted()
    const page = await client.message.list({ sessionID, limit: 200, ...(cursor ? { cursor } : { order: 'asc' as const }) }, { signal })
    if (!Array.isArray(page?.data) || !page.cursor || typeof page.cursor !== 'object' ||
      (page.cursor.next != null && typeof page.cursor.next !== 'string') ||
      page.data.some(message => !message || typeof message !== 'object' || Array.isArray(message))) {
      throw new HistoryFormatError('OpenCode returned an invalid message page.')
    }
    account(budget, page.data)
    messages.push(...page.data.map(record))
    cursor = page.cursor.next ?? undefined
    if (cursor && cursors.has(cursor)) throw new Error('OpenCode repeated a message cursor; retry after refreshing the session.')
    if (cursor) cursors.add(cursor)
    if (messages.length > 200_000) throw new Error('Session exceeds 200,000 messages; export the source explicitly instead.')
  } while (cursor)
  return messages
}

function childLinks(messages: Record<string, unknown>[]) {
  const links = new Map<string, Record<string, unknown>[]>()
  for (const [index, message] of messages.entries()) {
    if (!Array.isArray(message.content)) continue
    let content: unknown[] | undefined
    for (const [i, raw] of message.content.entries()) {
      const part = record(raw), state = record(part.state), metadata = record(state.metadata)
      if (part.type === 'tool' && typeof part.name === 'string' && ['task', 'subagent', 'agent'].includes(part.name.toLowerCase())
        && typeof metadata.sessionID === 'string' && metadata.sessionID) {
        // Only edit our own copies. The UI may reuse the SDK records.
        content ??= [...message.content]
        const link = { ...metadata }
        content[i] = { ...part, state: { ...state, metadata: link } }
        const references = links.get(metadata.sessionID) ?? []
        references.push(link)
        links.set(metadata.sessionID, references)
      }
    }
    if (content) messages[index] = { ...message, content }
  }
  return links
}

/** Read every projected message, including pre-compaction history. Never use model context as a transcript. */
export async function captureSession(client: Reader, sessionID: string, signal?: AbortSignal, seen = new Set<string>(), budget = { bytes: 0 }): Promise<NativeSource> {
  // Bound lookups even for deleted or unrelated references. A different parent can later
  // confirm the same reference, so cache session metadata separately from visited children.
  const sessions = new Map<string, Record<string, unknown> | null>()
  async function read(id: string, parent?: string, depth = 0): Promise<NativeSource | undefined> {
    signal?.throwIfAborted()
    let session = sessions.get(id)
    if (seen.has(id) || session === null) return
    let messages: NativeSource['messages']
    try {
      if (!session) {
        if (sessions.size >= 64) throw new Error('Session family exceeds 64 sessions; export the source explicitly instead.')
        session = record(await client.session.get({ sessionID: id }, { signal }))
        if (session.id !== id) throw new Error('OpenCode did not return the requested session.')
        account(budget, session)
        sessions.set(id, session)
      }
      if (parent !== undefined && (session.parentID !== parent || session.fork)) return
      if (depth > MAX_DEPTH) throw new Error('OpenCode session nesting exceeds the supported depth.')
      seen.add(id)
      messages = await readMessages(client, id, signal, budget)
    } catch (error) {
      signal?.throwIfAborted()
      if (parent === undefined || !missingSession(error, id)) throw error
      // Keep the parent's tool reference so the bridge can report the missing history.
      sessions.set(id, null)
      return
    }
    const children: NativeSource[] = []
    for (const [childID, links] of childLinks(messages)) {
      const child = await read(childID, id, depth + 1)
      if (child) children.push(child)
      else if (sessions.get(childID) !== null) {
        // As in 1.x, sessionID denotes a spawn. Preserve other references as
        // sessionId, including forks and links to a different agent's child.
        for (const link of links) { link.sessionId ??= childID; delete link.sessionID }
      }
    }
    const location = record(session.location)
    return { source_format: 'opencode_v2', schema_version: 1, directory: String(location.directory ?? ''), session, messages, children }
  }
  const root = await read(sessionID)
  signal?.throwIfAborted()
  if (!root) throw new Error('Cyclic subagent session relationship')
  return root
}

export function validateSource(value: unknown): NativeSource {
  const source = record(value)
  const pending = [{ item: source, depth: 0 }], ids = new Set<string>()
  while (pending.length) {
    const { item, depth } = pending.pop()!, id = record(item.session).id
    if (depth > MAX_DEPTH) throw new Error('OpenCode session nesting exceeds the supported depth.')
    if (item.source_format !== 'opencode_v2' || item.schema_version !== 1 || typeof id !== 'string' || !id || id.length > 256 || ids.has(id) || typeof item.directory !== 'string' || !Array.isArray(item.messages) || !Array.isArray(item.children) || item.messages.some(m => !m || typeof m !== 'object' || Array.isArray(m)) || (item.window !== undefined && (!Number.isSafeInteger(item.window) || Number(item.window) <= 0))) throw new Error('Invalid OpenCode 2 session capture.')
    ids.add(id)
    if (ids.size > 64) throw new Error('Session family exceeds 64 sessions.')
    for (const child of item.children) pending.push({ item: record(child), depth: depth + 1 })
  }
  if (jsonBytes(source) > 32 * 1024 * 1024) throw new Error('Session capture exceeds 32 MiB; use an explicit source export.')
  return source as NativeSource
}
