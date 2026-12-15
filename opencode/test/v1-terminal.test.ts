import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import type { TuiPluginApi } from '@opencode-ai/plugin/tui'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Backend, type V1Host } from '../src/backend.js'
import { commandUsageOutcome } from '../src/telemetry.js'
import { registerCommands, terminalHost } from '../src/v1/host.js'
import { TerminalController } from '../src/v1/controller.js'
import { LocalCheckoutUpdater } from '../src/shared/local-update.js'

function terminalPrompt() {
  const calls: string[] = []
  const prompt = { owner: 'opencode', role: 'prompt' }
  let submit!: (input: { focused: unknown }) => boolean, palette!: () => void
  const clear = mock((_name: string) => ({ ok: true })), release = mock(() => {})
  const dialog = { open: false }, route = { current: { name: 'session' } }
  const toast = mock((_notice: { message: string }) => {})
  const api = {
    route, ui: { dialog, toast },
    tuiConfig: { keybinds: { get(name: string) { expect(name).toBe('input.submit'); return [{ key: 'f9', cmd: name }] } } },
    keymap: {
      dispatchCommand: clear,
      registerLayer(layer: { commands?: { run(): void; slashName: string }[]; bindings?: { cmd: typeof submit; key: string }[]; mode?: string }) {
        if (layer.commands) {
          expect(layer.commands[0]!.slashName).toBe('obs')
          palette = layer.commands[0]!.run
        }
        if (layer.bindings) {
          expect(layer.mode).toBe('base')
          expect(layer.bindings[0]!.key).toBe('f9')
          submit = layer.bindings[0]!.cmd
        }
        return release
      },
    },
  } as unknown as TuiPluginApi
  const dispose = registerCommands(api, args => calls.push(args))
  const enter = (plainText: string, traits: object = prompt, getClipboardText?: (text: string) => string) =>
    submit({ focused: { traits, plainText, getClipboardText } })
  return { enter, prompt, palette, route, dialog, calls, clear, toast, dispose, release }
}

test('the palette and remapped submit key run only Obs commands in a normal prompt', () => {
  const { enter, prompt, palette, route, dialog, calls, clear, toast, dispose, release } = terminalPrompt()
  palette()
  expect(enter('/obs dashboard --html "summary file.html"')).toBe(true)
  expect(enter('/obs')).toBe(true)
  route.current.name = 'home'
  expect(enter('/obs help')).toBe(true)
  expect(enter('   /obs help  ')).toBe(true)
  expect(enter('  /obs\tview "context"')).toBe(true)
  for (const input of ['hello', 'explain /obs', '/observe', '/obs-tools', '/other']) expect(enter(input)).toBe(false)
  for (const traits of [{ ...prompt, status: 'SHELL' }, { ...prompt, role: 'editor' }, { ...prompt, owner: 'other' }]) {
    expect(enter('/obs update', traits)).toBe(false)
  }
  dialog.open = true
  expect(enter('/obs')).toBe(false)
  dialog.open = false
  route.current.name = 'custom'
  expect(enter('/obs')).toBe(false)
  expect(calls).toEqual(['', 'dashboard --html "summary file.html"', '', 'help', 'help', 'view "context"'])
  expect(clear.mock.calls).toEqual(Array(5).fill(['prompt.clear']))
  expect(toast).not.toHaveBeenCalled()
  dispose()
  expect(release).toHaveBeenCalledTimes(2)
})

test('folded and multiline Obs commands cannot run unseen or fall through to a prompt', () => {
  const { enter, prompt, calls, toast, clear, dispose } = terminalPrompt()
  const fold = '[Pasted ~3 lines]'
  expect(enter(fold, prompt, () => 'A regular paste\nwith /obs help\non the second line.')).toBe(false)
  expect(enter(fold, prompt, () => '/observer some text')).toBe(false)
  expect(enter('A question about ' + fold, prompt, () => '/obs help')).toBe(false)
  expect(toast).not.toHaveBeenCalled()
  expect(clear).not.toHaveBeenCalled()
  expect(enter('[Pasted ~1 lines] ', prompt, () => '/obs ' + 'x'.repeat(200))).toBe(true)
  expect(enter(fold, prompt, () => ' /obs update\nignored\nlines')).toBe(true)
  expect(enter('/obs ' + fold, prompt, () => '/obs update')).toBe(true)
  expect(enter('/obs help\nignored')).toBe(true)
  expect(enter('/OBS update')).toBe(true)
  expect(enter(fold, prompt, () => { throw new Error('Unavailable') })).toBe(true)
  expect(enter(fold)).toBe(true)
  expect(calls).toEqual([])
  expect(clear).not.toHaveBeenCalled()
  expect(toast).toHaveBeenCalledTimes(7)
  expect(toast.mock.calls[0]![0].message).toContain('/obs')
  dispose()
})

test('the 1.x session picker stays in the current directory and never queries a 2.x server', async () => {
  const list = mock(async (_input: object) => ({ data: [
    { id: 'ses_a', title: 'First', directory: '/project' }, { id: 'ses_b', title: 'Other', directory: '/sibling' },
  ] }))
  const host = terminalHost({ app: { version: '1.19.6' }, lifecycle: new AbortController(), client: { session: { list } } } as unknown as TuiPluginApi, '/project')
  expect(await host.sessions(5)).toEqual([{ id: 'ses_a', title: 'First' }])
  expect(list.mock.calls[0]![0]).toEqual({ directory: '/project', limit: 5 })
})

const keys = ['TRAJVIZ_OBS_TELEMETRY', 'TRAJVIZ_OBS_TELEMETRY_STATE_DIR', 'TRAJVIZ_OBS_UPDATE_NOTICES'] as const
let env: [string, string | undefined][], directory: string, backend: Backend, controller: TerminalController
let confirm = mock(async () => false)
const closePane = mock(() => {})
beforeEach(async () => {
  env = keys.map(key => [key, process.env[key]])
  directory = await mkdtemp(path.join(tmpdir(), 'obs-v1-'))
  process.env.TRAJVIZ_OBS_TELEMETRY = '0'
  process.env.TRAJVIZ_OBS_TELEMETRY_STATE_DIR = directory
  process.env.TRAJVIZ_OBS_UPDATE_NOTICES = '0'
  const host: V1Host = {
    app: { version: '1.19.6' }, location: { directory },
    sessions: async () => [{ id: 'ses_first', title: 'First' }, { id: 'ses_final', title: 'Final' }],
    capture: async id => ({ source_format: 'opencode_v2', schema_version: 1, session: { id }, directory, messages: [], children: [], window: 128000 }),
  }
  backend = new Backend(host, { cacheRoot: directory })
  confirm = mock(async () => false)
  const preferences = { watch: true, statusline: false }
  controller = new TerminalController(backend, {
    confirm, closePane, notify() {}, preference(name, value) { return preferences[name] = value ?? preferences[name] },
  }, new AbortController().signal)
})
afterEach(async () => {
  mock.restore()
  await controller.close()
  for (const [key, value] of env) if (value === undefined) delete process.env[key]; else process.env[key] = value
  await rm(directory, { recursive: true, force: true })
})
const run = (args: string) => controller.run('ses_first', args)

test('terminal command handling shares the session resolver, bridge and local preferences', async () => {
  expect((await run('help')).text).toContain('OpenCode 1 terminal')
  expect((await run('help')).text).toContain('live session sidebar')
  expect((await run('sessions')).text).toContain('* ses_first')
  expect((await run('overview --session ses_f')).text).toContain('Ambiguous')
  const runtime = spyOn(backend.runtime, 'run').mockResolvedValue({ empty: true, reason: 'No steps' })
  const result = await run('overview --session ses_fir')
  expect(result.sessionID).toBe('ses_first')
  expect(commandUsageOutcome(result)).toBe('empty')
  expect(runtime.mock.calls[0]![0]).toContain('128000')
  expect((await run('watch off')).text).toBe('watch off')
  expect((await run('watch')).text).toBe('watch off')
  expect((await run('statusline on')).text).toBe('statusline on')
  expect(commandUsageOutcome(await run('pane close more'))).toBe('rejected')
  expect(closePane).not.toHaveBeenCalled()
  await run('pane close')
  expect(closePane).toHaveBeenCalledTimes(1)
  for (const modelCommand of ['analyze', 'label', 'fixes']) expect((await run(modelCommand)).text).toContain('llm=env')
  expect(runtime).toHaveBeenCalledTimes(1)
})

test('cancel interrupts work, prevents overlapping commands and releases the terminal', async () => {
  spyOn(backend, 'snapshot').mockImplementation((_id, signal) => new Promise((_, reject) => {
    signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
  }))
  const pending = run('overview')
  expect((await run('update')).text).toContain('busy')
  await run('cancel')
  expect(commandUsageOutcome(await pending)).toBe('cancelled')
  expect(controller.busy).toBe(false)
  expect((await run('help')).text).toContain('OpenCode 1')
})

test('update checks and declined plans never apply changes, confirmation uses only the reviewed token', async () => {
  const plan = { token: 'reviewed', root: directory, effectiveRemote: 'origin', steps: ['Rebuild'] }
  spyOn(LocalCheckoutUpdater.prototype, 'check').mockResolvedValue({ state: 'available', text: 'Available', plan: plan as import('../src/shared/local-update.js').LocalUpdatePlan })
  const apply = spyOn(LocalCheckoutUpdater.prototype, 'apply').mockResolvedValue({ state: 'updated', text: 'Updated to 0.6.1. Restart the OpenCode 1 terminal.' })
  expect((await run('update --check')).text).toContain('Available')
  expect(confirm).not.toHaveBeenCalled()
  expect((await run('update')).text).toContain('cancelled')
  expect(apply).not.toHaveBeenCalled()
  confirm.mockResolvedValue(true)
  expect((await run('update')).text).toContain('Updated to 0.6.1')
  expect(apply.mock.calls[0]![0]).toBe('reviewed')
})
