import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import type { TuiPluginApi } from '@opencode-ai/plugin/tui'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Backend, type V1Host } from '../src/backend.js'
import { commandUsageOutcome } from '../src/telemetry.js'
import { registerCommands, terminalHost } from '../src/v1/host.js'
import { TerminalController } from '../src/v1/controller.js'
import { LocalCheckoutUpdater, type LocalUpdatePlan } from '../src/shared/local-update.js'

function terminalPrompt() {
  const calls: string[] = []
  const prompt = { owner: 'opencode', role: 'prompt' }
  let submit!: (input: { focused: unknown }) => boolean, palette!: () => void
  const field = { traits: prompt, plainText: '', cursorOffset: 0, setText(value: string) { this.plainText = value } }
  const keys: Record<string, typeof submit> = {}
  let dispatch!: (event: { phase: string; command: string }) => void
  const clear = mock((name: string) => {
    if (name === 'prompt.clear') field.setText('')
    return { ok: true }
  }), release = mock(() => {})
  const dialog = { open: false }, route = { current: { name: 'session', params: { sessionID: 'ses_first' } } }
  const toast = mock((_notice: { message: string }) => {})
  const api = {
    route, ui: { dialog, toast }, renderer: { currentFocusedEditor: field },
    tuiConfig: { keybinds: { get(name: string) {
      const key = new Map([['input.submit', 'f9'], ['prompt.history.previous', 'f7'], ['prompt.history.next', 'f8']]).get(name)
      return key ? [{ key, cmd: name }] : []
    } } },
    keymap: {
      on(name: string, listener: typeof dispatch) { expect(name).toBe('dispatch'); dispatch = listener; return () => {} },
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
          for (const binding of layer.bindings) keys[binding.key] = binding.cmd
        }
        return release
      },
    },
  } as unknown as TuiPluginApi
  const dispose = registerCommands(api, args => calls.push(args))
  const enter = (plainText: string, traits: object = prompt, getClipboardText?: (text: string) => string) =>
    submit({ focused: Object.assign(field, { traits, plainText, getClipboardText }) })
  const previous = () => keys.f7!({ focused: field }), next = () => keys.f8!({ focused: field })
  return { enter, prompt, palette, route, dialog, calls, clear, toast, dispose, release, previous, next, field, dispatch }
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
  expect(enter(fold, prompt, () => { throw new Error('Unavailable') })).toBe(true)
  expect(enter(fold)).toBe(true)
  expect(calls).toEqual([])
  expect(clear).not.toHaveBeenCalled()
  expect(toast).toHaveBeenCalledTimes(6)
  expect(toast.mock.calls[0]![0].message).toContain('/obs')
  dispose()
})

test('mixed-case Obs prefixes are accepted without lowercasing the arguments', () => {
  const { enter, calls, toast, clear, dispose } = terminalPrompt()
  for (const command of ['/OBS update', '/Obs', '  /oBS help', '/OBS json -o KeepCase.json']) expect(enter(command)).toBe(true)
  expect(calls).toEqual(['update', '', 'help', 'json -o KeepCase.json'])
  expect(clear).toHaveBeenCalledTimes(4)
  expect(toast).not.toHaveBeenCalled()
  dispose()
})

test('short Obs commands are recalled by the configured keys and then yield to native prompt history', () => {
  const { palette, enter, field, previous, next, clear, calls, dispose } = terminalPrompt()
  expect(previous()).toBe(false)
  palette() // Bare slash completion bypasses input.submit in the OpenCode TUI.
  enter('/obs help')
  enter('/obs help')
  expect(next()).toBe(false)
  expect(previous()).toBe(true)
  expect(field.plainText).toBe('/obs help')
  expect(previous()).toBe(true)
  expect(field.plainText).toBe('/obs')
  expect(next()).toBe(true)
  expect(field.plainText).toBe('/obs help')
  expect(next()).toBe(true)
  expect(field.plainText).toBe('')
  previous(); previous()
  clear.mockImplementationOnce(() => ({ ok: false }))
  expect(previous()).toBe(true)
  expect(field.plainText).toBe('/obs')
  clear.mockImplementationOnce(name => {
    expect(name).toBe('prompt.history.previous')
    expect(field.plainText).toBe('')
    field.setText('Earlier native prompt')
    return { ok: true }
  })
  expect(previous()).toBe(true)
  expect(field.plainText).toBe('Earlier native prompt')
  expect(previous()).toBe(false)
  expect(next()).toBe(false)
  expect(calls).toEqual(['', 'help', 'help'])
  dispose()
})

test('Obs recall cannot replace unrelated drafts, newer native entries, or sensitive arguments', () => {
  const { enter, field, previous, dispatch, dialog, route, dispose } = terminalPrompt()
  enter('/obs issues')
  field.setText('new draft')
  expect(previous()).toBe(false)
  expect(field.plainText).toBe('new draft')
  field.setText('')
  dialog.open = true
  expect(previous()).toBe(false)
  dialog.open = false
  route.current.name = 'home'
  expect(previous()).toBe(false)
  route.current.name = 'session'
  dispatch({ phase: 'binding-execute', command: 'prompt.clear' })
  expect(previous()).toBe(false)
  for (const command of ['dialogue', '/obs analyze secret', '/obs json -o mine', '/obs help issue_export']) {
    enter('/obs pane')
    enter(command)
    field.setText('')
    expect(previous()).toBe(false)
  }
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
const decline = async (_title: string, _message: string) => false
let confirm = mock(decline)
let session: string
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
  confirm = mock(decline)
  session = 'ses_first'
  const preferences = { watch: true, statusline: false }
  controller = new TerminalController(backend, {
    currentSession: () => session, confirm, closePane, notify() {}, preference(name, value) { return preferences[name] = value ?? preferences[name] },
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
  expect((await run('help all')).text).toContain('Pin live metrics in the sidebar')
  expect((await run('sessions')).text).toContain('* ses_first')
  expect((await run('overview --session ses_f')).text).toContain('Ambiguous')
  const runtime = spyOn(backend.runtime, 'run').mockResolvedValue({ empty: true, reason: 'No steps' })
  const result = await run('overview --session ses_fir')
  expect(result.sessionID).toBe('ses_first')
  expect(commandUsageOutcome(result)).toBe('empty')
  expect(runtime.mock.calls[0]![0]).toContain('128000')
  expect((await run('watch off')).text).toBe('Watch: Off')
  expect((await run('watch')).text).toBe('Watch: On')
  expect((await run('watch')).text).toBe('Watch: Off')
  expect((await run('statusline on')).text).toBe('Status line: On')
  expect((await run('statusline')).text).toBe('Status line: Off')
  expect((await run('statusline')).text).toBe('Status line: On')
  expect(commandUsageOutcome(await run('pane close more'))).toBe('rejected')
  expect((await controller.run('home', 'pane --session ses_first')).text).toContain('Open a session')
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

test('a paused status line loads on session switches and stays paused on idle', () => {
  // Keep the real OpenTUI JSX transform isolated from logic-only tests.
  const code = `
    import { testRender } from '@opentui/solid'
    import { createSignal } from 'solid-js'
    import { SNAPSHOT } from '../hooks/testdata/snapshot.ts'
    import { Backend } from './src/backend.ts'
    import plugin from './src/v1/tui.tsx'
    const noop = () => {}, events = {}, calls = [], life = new AbortController()
    const [id, setID] = createSignal('ses_first')
    let slot, dispose
    Backend.prototype.snapshot = async session => {
      calls.push(session)
      return { ...SNAPSHOT, context: { ...SNAPSHOT.context, current_pct: session === 'ses_first' ? 11 : 22 } }
    }
    await plugin.tui({
      app: { version: '1.19.6' }, state: { path: { directory: process.cwd() } },
      lifecycle: { signal: life.signal, onDispose: fn => dispose = fn },
      route: { get current() { return { name: 'session', params: { sessionID: id() } } } },
      kv: { get: (key, fallback) => fallback }, theme: { current: { primary: '#ff0000' } },
      keymap: { registerLayer: () => noop }, tuiConfig: { keybinds: { get: () => [{}] } },
      event: { on: (name, fn) => { events[name] = fn; return noop } },
      slots: { register: ({ slots }) => slot = slots.session_prompt_right },
      ui: { toast: ({ message }) => { throw new Error(message) } },
    }, { watch: false, statusline: true })
    const view = await testRender(() => slot(null, { get session_id() { return id() } }),
      { width: 80, height: 4, consoleMode: 'disabled' })
    const frames = []
    try {
      for (const sessionID of ['ses_first', 'ses_next']) {
        setID(sessionID)
        for (let i = 0; i < 80 && calls.at(-1) !== sessionID; i++) await Bun.sleep(20)
        await view.renderOnce(); await view.flush()
        frames.push(view.captureCharFrame())
      }
      events['session.idle']({ properties: { sessionID: id() } })
      await Bun.sleep(650)
    } finally { life.abort(); await dispose(); await view.dispose() }
    console.log(JSON.stringify({ calls, frames }))
  `
  const rendered = execFileSync(process.execPath, ['--preload', '@opentui/solid/preload', '--eval', code], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 12_000,
  })
  const { calls, frames } = JSON.parse(rendered)
  expect(calls).toEqual(['ses_first', 'ses_next'])
  expect(frames[0]).toContain('ctx 11%')
  expect(frames[1]).toContain('ctx 22%')
}, 15_000)

function availableUpdate() {
  const plan: LocalUpdatePlan = {
    token: 'reviewed', root: directory, branch: 'main', remote: 'https://github.com/rshu/TrajViz-Obs.git',
    effectiveRemote: 'file:///local/mirror', current: 'a'.repeat(40), available: 'b'.repeat(40),
    version: '0.6.0', currentVersion: '0.6.0', availableVersion: '0.6.1', expiresAt: Date.now() + 60_000, steps: ['Rebuild'],
  }
  spyOn(LocalCheckoutUpdater.prototype, 'check').mockResolvedValue({ state: 'available', text: 'Available', plan })
  return plan
}

test('lazy terminal controllers keep the module load time for update restart checks', () => {
  const loadedAt = controller['updater']['loadedAt']
  const later = Date.now() + 60_000
  spyOn(Date, 'now').mockReturnValue(later)
  const reopened = new TerminalController(backend, controller['actions'], new AbortController().signal)
  expect(loadedAt).toBeGreaterThan(0)
  expect(reopened['updater']['loadedAt']).toBe(loadedAt)
})

test('update checks and declined plans never apply changes, confirmation uses only the reviewed token', async () => {
  const plan = availableUpdate()
  const apply = spyOn(LocalCheckoutUpdater.prototype, 'apply').mockResolvedValue({ state: 'updated', text: 'Updated to 0.6.1. Restart the OpenCode 1 terminal.' })
  expect((await run('update --check')).text).toContain('Available')
  expect(confirm).not.toHaveBeenCalled()
  expect((await run('update')).text).toBe('Cancelled — no changes made')
  const detail = confirm.mock.calls[0]![1]
  for (const item of [directory, plan.effectiveRemote, plan.available.slice(0, 12), '0.6.0 → 0.6.1', 'dashboards', 'rebuild', 'Restart']) {
    expect(detail).toContain(item)
  }
  expect(detail.split('\n').length).toBeLessThanOrEqual(7)
  expect(apply).not.toHaveBeenCalled()
  confirm.mockResolvedValue(true)
  expect((await run('update')).text).toContain('Updated to 0.6.1')
  expect(apply.mock.calls[0]![0]).toBe('reviewed')
})

for (const phase of ['planning', 'confirmation']) {
  test(`a session change during ${phase} prevents a paid model continuation`, async () => {
    backend.options.llm = 'env'
    const runtime = spyOn(backend.runtime, 'run').mockResolvedValue({ feature: 'fixes', hash: 'test', plan: { calls: 5, approx_input_tokens: 120 } })
    confirm.mockImplementation(async () => { session = 'ses_final'; return true })
    const pending = run('fixes')
    if (phase === 'planning') session = 'ses_final'
    expect(commandUsageOutcome(await pending)).toBe('cancelled')
    expect(confirm).toHaveBeenCalledTimes(phase === 'planning' ? 0 : 1)
    expect(runtime.mock.calls.map(([args]) => args[0])).toEqual(['llm-prompt'])
  })

  test(`a session change during ${phase} prevents applying an update`, async () => {
    availableUpdate()
    const apply = spyOn(LocalCheckoutUpdater.prototype, 'apply').mockResolvedValue({ state: 'updated', text: 'Updated' })
    confirm.mockImplementation(async () => { session = 'ses_final'; return true })
    const pending = run('update')
    if (phase === 'planning') session = 'ses_final'
    expect(commandUsageOutcome(await pending)).toBe('cancelled')
    expect(confirm).toHaveBeenCalledTimes(phase === 'planning' ? 0 : 1)
    expect(apply).not.toHaveBeenCalled()
  })
}

test('late cancellation preserves the update worker’s final result', async () => {
  availableUpdate()
  confirm.mockResolvedValue(true)
  const apply = spyOn(LocalCheckoutUpdater.prototype, 'apply')
  const track = spyOn(controller, 'track')
  for (const result of [
    { state: 'updated', text: 'Updated. Restart OpenCode.' },
    { state: 'error', text: 'Build incomplete. Repair before restarting.' },
    { state: 'cancelled', text: 'No checkout update was applied.' },
  ] as const) {
    apply.mockImplementationOnce(async () => {
      expect((await run('cancel')).text).toContain('will finish')
      return result
    })
    expect((await run('update')).text).toBe(result.text)
    expect(controller.busy).toBe(false)
  }
  expect(track).not.toHaveBeenCalled()
})
