import { afterEach, expect, mock, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { OpenCodeClient } from '@opencode/client'
import type { Plugin } from '@opencode/plugin'
import { Backend } from '../src/backend.js'
import { listenForFork } from '../src/fork.js'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose() })

type Request = { runID: string; sessionID: string; requestID: string }

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'obs-fork-')))
  const directory = path.join(root, 'src')
  await mkdir(directory)
  const parent = { id: 'ses_parent', projectID: 'test', location: { directory }, time: { updated: 1, busy: 0, idle: 0 } }
  const child = { ...parent, id: 'ses_child', fork: { sessionID: parent.id }, time: { created: 0 } }
  const prompt = mock(async (_input: { sessionID: string; text: string }, _options?: { signal?: AbortSignal }) => {})
  const session = {
    async get({ sessionID }: { sessionID: string }) {
      if (sessionID === parent.id) return structuredClone(parent)
      return structuredClone(child)
    },
    prompt,
  }
  const backend = new Backend({ location: { directory }, session } as unknown as Plugin.Context, {})
  const controller = new AbortController()
  const fork = mock(async () => { child.time.created = Date.now(); return child })
  let emit!: (event: { data: Request }) => void
  const rpc = {
    events: { on(_name: string, handler: typeof emit) { emit = handler; return () => {} } },
    async forked(reply: { requestID: string; forkID?: string }) { backend.acceptFork(reply.requestID, reply.forkID) },
  }
  const client = { rpc: () => rpc, session: { fork } } as unknown as OpenCodeClient
  const stop = listenForFork(client, parent.id, 'run', { location: parent.location, signal: controller.signal }, () => true)
  backend.requestFork = async data => { emit({ data }) }
  cleanup.push(async () => { stop(); await backend.close(); await rm(root, { recursive: true }) })
  const start = (promptText = 'Repair the cited findings.') => backend.startFixWorker(parent.id, promptText, controller.signal, 'run')
  return { start, backend, controller, child, parent, directory, fork, prompt, emit }
}

test('auto-fix forks the current session in the same directory and prompts the worker', async () => {
  const { start, backend, child, parent, directory, fork, prompt, emit } = await fixture()
  backend.requestFork = async data => {
    emit({ data: { ...data, runID: 'another' } })
    emit({ data: { ...data, sessionID: 'ses_another' } })
    backend.acceptFork('wrong-request', 'ses_another')
    expect(fork).not.toHaveBeenCalled()
    emit({ data }); emit({ data })
  }
  expect(await start('Repair #2')).toBe(child.id)
  expect(child.location.directory).toBe(directory)
  expect(parent.location.directory).toBe(directory)
  expect(fork).toHaveBeenCalledTimes(1)
  expect(prompt.mock.calls).toEqual([[{ sessionID: child.id, text: 'Repair #2' }, expect.anything()]])
})

test('source identity is required before any fork', async () => {
  const { start, parent, directory, fork } = await fixture()
  const other = path.join(directory, 'other')
  await mkdir(other)
  parent.location = { directory: other }
  await expect(start()).rejects.toThrow('does not match')
  expect(fork).not.toHaveBeenCalled()
})

test('reject the source, a pre-existing fork, or an unrelated child even with a valid request ID', async () => {
  const { start, backend, child, parent, prompt } = await fixture()
  backend.requestFork = async request => { backend.acceptFork(request.requestID, parent.id) }
  await expect(start()).rejects.toThrow('distinct fork')
  backend.requestFork = async request => { backend.acceptFork(request.requestID, child.id) }
  await expect(start()).rejects.toThrow('verify')
  child.time.created = Date.now() + 1000
  child.fork.sessionID = 'ses_other'
  await expect(start()).rejects.toThrow('verify')
  expect(prompt).not.toHaveBeenCalled()
})

test('a fork failure never prompts a worker', async () => {
  const { start, fork, prompt } = await fixture()
  fork.mockRejectedValueOnce(new Error('fork rejected'))
  await expect(start()).rejects.toThrow('could not fork')
  expect(prompt).not.toHaveBeenCalled()
})

test('never start a worker on a busy session', async () => {
  const { start, parent, fork, prompt } = await fixture()
  parent.time.busy = 10
  await expect(start()).rejects.toThrow('busy')
  expect(fork).not.toHaveBeenCalled()
  expect(prompt).not.toHaveBeenCalled()
})

test('a parent timestamp bump after the worker prompt still succeeds', async () => {
  const { start, parent, child, prompt } = await fixture()
  parent.time.idle = 11
  prompt.mockImplementation(async () => { parent.time.updated++ })
  expect(await start()).toBe(child.id)
  expect(prompt).toHaveBeenCalledTimes(1)
})

test('cancellation ignores late replies and OpenCode 1 never starts a worker', async () => {
  const { start, backend, child, controller, directory, prompt } = await fixture()
  backend.requestFork = async request => { controller.abort(); backend.acceptFork(request.requestID, child.id) }
  await expect(start()).rejects.toThrow()
  expect(prompt).not.toHaveBeenCalled()
  const legacy = new Backend({ app: { version: '1.19.6' }, location: { directory }, async capture() { throw new Error('unexpected') } }, {})
  await expect(legacy.startFixWorker('ses_parent', 'Repair', AbortSignal.timeout(1000), 'run')).rejects.toThrow('issue_export')
  await legacy.close()
})
