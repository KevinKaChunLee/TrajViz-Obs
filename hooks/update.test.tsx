import { expect, mock, test } from 'claude-code/testing'
import type { EngineInterface, ProcessRunInit, ProcessRunResult } from 'claude-code'
import { parseArgs } from './lib/args'
import { updatePlugin } from './commands/update'
import type { CommandContext } from './commands/index'

const ROOT = '/config/plugins/cache/fixture/trajviz-obs/1.0.0'
const CWD = '/projects/current/nested'
const PROJECT = '/projects/current'
const OTHER = '/projects/other'
const ID = 'trajviz-obs@fixture'
const MARKET = '/config/plugins/marketplaces/fixture'
const row = (extra: Record<string, unknown> = {}) => ({ id: ID, scope: 'user', version: '1.0.0', installPath: ROOT, ...extra })
const catalog = (version = '1.1.0') => ({ name: 'fixture', plugins: [{ name: 'trajviz-obs', version }] })
const ok = (doc: unknown): ProcessRunResult => ({ exitCode: 0, stdout: JSON.stringify(doc), stderr: '', isStdoutTruncated: false, isStderrTruncated: false })
type Settings = {
  rows?: unknown; root?: string; manifest?: unknown; metadata?: unknown; cached?: unknown; remote?: unknown;
  directories?: Record<string, string | undefined>; windows?: boolean; noCanonical?: boolean;
  run?: (argv: readonly string[], init: ProcessRunInit | undefined) => Promise<ProcessRunResult>;
  fetch?: (url: string) => Promise<{ ok: boolean; text: string }>;
  configuration?: string;
  scheduleError?: boolean; reloadError?: string;
  session?: () => string
  ask?: () => Promise<string>
  open?: (id: string) => Promise<unknown>
}

function host(settings: Settings = {}) {
  const ran: { argv: string[]; init?: ProcessRunInit }[] = [], urls: string[] = [], statuses: (string | undefined)[] = []
  const timers: { ms: number; callback: () => void | Promise<void> }[] = [], commands: { command: string }[] = [], logs: string[] = []
  const questions: { message: string; choices: readonly string[] }[] = []
  let applied = false
  const root = settings.root ?? ROOT
  const directories: Record<string, string | undefined> = { '/config': '/config', '/config/plugins/cache': '/config/plugins/cache', '/config/plugins/marketplaces': '/config/plugins/marketplaces', [MARKET]: MARKET, [root]: root, [ROOT]: ROOT, [CWD]: CWD, [PROJECT]: PROJECT, [OTHER]: OTHER, ...settings.directories }
  const files: Record<string, unknown> = {
    [`${root}/.claude-plugin/plugin.json`]: settings.manifest ?? { name: 'trajviz-obs', version: '1.0.0' },
    '/config/plugins/known_marketplaces.json': settings.metadata ?? { fixture: { source: { source: 'github', repo: 'owner/repo' }, installLocation: MARKET } },
    [`${MARKET}/.claude-plugin/marketplace.json`]: settings.cached === undefined ? catalog() : settings.cached,
  }
  const $ = {
    plugin: { name: 'trajviz-obs', root },
    session: { cwd: async () => CWD, id: async () => settings.session?.() ?? 'current' },
    env: { get: async (key: string) => key === 'CLAUDE_CONFIG_DIR' ? settings.configuration ?? '/config' : key === 'OS' && settings.windows ? 'Windows_NT' : undefined },
    fs: {
      stat: async (path: string) => {
        if (!directories[path]) throw new Error('No directory')
        return { kind: 'dir', realPath: settings.noCanonical ? undefined : directories[path], size: 0, mtimeMs: 0, isLink: path !== directories[path] }
      },
      read: async (path: string) => {
        if (!(path in files)) throw new Error('No file')
        return JSON.stringify(files[path])
      },
    },
    clock: { after: (ms: number, callback: () => void | Promise<void>) => {
      if (settings.scheduleError) throw new Error('Timer unavailable')
      timers.push({ ms, callback })
      return { cancel: () => {} }
    } },
    command: { run: async (command: { command: string }) => {
      commands.push(command)
      if (settings.reloadError) throw new Error(settings.reloadError)
      return { text: 'Native reload accepted.' }
    } },
    ui: {
      status: (text: string | undefined) => { statuses.push(text) }, log: (text: string) => { logs.push(text) },
      open: async ({ id }: { id: string }) => settings.open?.(id) ?? { isPlaced: false, reason: 'no terminal' },
      ask: async (message: string, choices: readonly string[]) => {
        questions.push({ message, choices })
        return settings.ask?.() ?? 'Update'
      },
    },
    state: { get: async () => ({ value: null, version: 0 }) },
    http: { fetch: async (url: string) => {
      urls.push(url)
      if (settings.fetch) return settings.fetch(url)
      return { ok: true, text: JSON.stringify(settings.remote === undefined ? catalog() : settings.remote) }
    } },
    process: { run: async (argv: readonly string[], init?: ProcessRunInit) => {
      ran.push({ argv: [...argv], init })
      if (settings.run) return settings.run(argv, init)
      if (argv[2] === 'list') {
        const rows = settings.rows ?? [row()]
        return ok(applied && Array.isArray(rows) ? rows.map(item => ({ ...item, version: '1.1.0' })) : rows)
      }
      if (argv[2] === 'update') applied = true
      return ok({ outcome: 'ok', message: argv[2] === 'marketplace' ? 'Refreshed' : 'Updated to 1.1.0.', ...(argv[2] === 'update' ? { newVersion: '1.1.0' } : {}) })
    } },
  } as unknown as EngineInterface
  return { $, ran, urls, statuses, files, directories, timers, commands, logs, questions }
}

function context(args = 'update', personRequested = true, interactiveTerminal = false): CommandContext {
  return { args, parsed: parseArgs(args), options: {}, personRequested, interactiveTerminal, interactiveSession: true }
}

test('update --check reads the running installation and remote catalog without modifying anything', async () => {
  const h = host()
  const result = await updatePlugin(h.$, context('update --check', false))
  expect(result.text).toContain('Installed: 1.0.0 · user · trajviz-obs@fixture')
  expect(result.text).toContain('Available: 1.1.0 · remote catalog (HEAD)')
  expect(result.text).toContain('Run /obs update')
  expect(result.text).toContain('No installation was changed.')
  expect(h.urls).toEqual(['https://raw.githubusercontent.com/owner/repo/HEAD/.claude-plugin/marketplace.json'])
  expect(h.questions).toHaveLength(0)
  expect(h.ran.map(call => call.argv)).toEqual([['claude', 'plugin', 'list', '--json']])
  expect(h.statuses.at(-1)).toBe(undefined)
})

test('version checks preserve pinned refs and identify offline cached evidence without claiming freshness', async () => {
  const metadata = { fixture: { source: { source: 'github', repo: 'owner/repo', ref: 'release/v1' }, installLocation: MARKET } }
  const pinned = host({ metadata })
  expect((await updatePlugin(pinned.$, context('update --check'))).text).toContain('remote catalog (release/v1)')
  expect(pinned.urls[0]).toContain('/release/v1/')
  const offline = host({ metadata, fetch: async () => { throw new Error('Offline') }, cached: catalog('1.0.0') })
  const result = await updatePlugin(offline.$, context('update --check'))
  expect(result.text).toContain('Available: 1.0.0 · cached catalog; latest remote version unknown')
  expect(result.text).not.toContain('up to date')
  expect(result.text).not.toContain('Run /obs update')
  expect(offline.urls).toHaveLength(1)
})

test('version checks encode ref components separately and reject path traversal', async () => {
  for (const ref of ['release/v1#beta', '../other', 'release/../other', 'release//other']) {
    const h = host({ metadata: { fixture: { source: { source: 'github', repo: 'owner/repo', ref } } } })
    await updatePlugin(h.$, context('update --check'))
    expect(h.urls).toEqual(ref.includes('#') ? ['https://raw.githubusercontent.com/owner/repo/release/v1%23beta/.claude-plugin/marketplace.json'] : [])
  }
})

test('only a newer remote release recommends an update', async () => {
  for (const [version, current, guidance] of [
    ['1.0.0', '1.0.0', 'up to date'],
    ['1.0.0', '0.9.0', '/reload-plugins'],
    ['0.9.0', '1.0.0', 'Available: 0.9.0'],
  ] as const) {
    const h = host({ remote: catalog(version), manifest: { name: 'trajviz-obs', version: current } })
    const result = await updatePlugin(h.$, context('update --check'))
    expect(result.text).toContain(guidance)
    expect(result.text).not.toContain('Run /obs update')
    expect(h.ran).toHaveLength(1)
  }
})

test('explicit checks order prereleases by SemVer precedence and ignore build metadata', async () => {
  for (const [version, available, upgrade] of [
    ['1.0.0-rc.1', '1.0.0', true],
    ['1.0.0-rc.2', '1.0.0-rc.10+build.3', true],
    ['1.0.0-alpha', '1.0.0-alpha.1', true],
    ['1.0.0-1', '1.0.0-beta', true],
    ['1.0.0', '1.1.0-beta.1', true],
    ['1.0.0', '1.0.0-rc.2', false],
    ['1.0.0-rc.10', '1.0.0-rc.2', false],
    ['1.0.0-rc.1+old', '1.0.0-rc.1+new', false],
    ['1.0.0-rc.1', '1.0.0-rc.02', false],
  ] as const) {
    const h = host({ rows: [row({ version })], remote: catalog(available), cached: null })
    const result = await updatePlugin(h.$, context('update --check'))
    expect(result.text?.includes('Run /obs update')).toBe(upgrade)
    expect(h.ran).toHaveLength(1)
  }
})

test('invalid, ambiguous, wrong-marketplace and missing catalog versions stay unknown', async () => {
  for (const malformed of [null, { name: 'other', plugins: [{ name: 'trajviz-obs', version: '1.1.0' }] }, { ...catalog(), plugins: [catalog().plugins[0], catalog().plugins[0]] }, { ...catalog(), plugins: [{ name: 'trajviz-obs' }] }]) {
    const h = host({ remote: malformed, cached: malformed })
    const result = await updatePlugin(h.$, context('update --check'))
    expect(result.text).toContain('Available: unknown')
    expect(h.ran).toHaveLength(1)
  }
})

test('native apply refreshes only this marketplace and updates the exact user scope without auto-approval', async () => {
  const h = host()
  const result = await updatePlugin(h.$, context())
  expect(h.ran.map(call => call.argv)).toEqual([
    ['claude', 'plugin', 'list', '--json'],
    ['claude', 'plugin', 'list', '--json'],
    ['claude', 'plugin', 'marketplace', 'update', 'fixture', '--json'],
    ['claude', 'plugin', 'list', '--json'],
    ['claude', 'plugin', 'update', ID, '--scope', 'user', '--json'],
    ['claude', 'plugin', 'list', '--json'],
  ])
  expect(h.urls).toHaveLength(0)
  expect(h.questions).toHaveLength(1)
  expect(h.questions[0]!.choices).toEqual(['Cancel', 'Update'])
  expect(h.questions[0]!.message).toContain('trajviz-obs@fixture · user · installed 1.0.0')
  expect(h.questions[0]!.message).toContain('Reload plugins manually')
  expect(h.ran.filter(call => call.argv[2] !== 'list').every(call => call.init?.stdin === '' && call.init.timeoutMs === 120000)).toBe(true)
  expect(h.ran.every(call => call.init?.env?.CLAUDE_CONFIG_DIR === '/config')).toBe(true)
  expect(result.text).toContain('Verified installed: 1.1.0')
  expect(result.text).toContain('/reload-plugins')
  expect(h.timers).toEqual([])
  expect(h.commands).toEqual([])
  expect(h.statuses.at(-1)).toBe(undefined)
})

test('headless callers can check releases but cannot approve an update', async () => {
  const h = host()
  const update = await updatePlugin(h.$, { ...context(), interactiveSession: false })
  expect(update.text).toContain('requires confirmation')
  expect(h.ran).toHaveLength(0)
  const check = await updatePlugin(h.$, { ...context('update --check'), interactiveSession: false })
  expect(check.text).toContain('Available: 1.1.0')
  expect(h.questions).toHaveLength(0)
  expect(h.ran.map(call => call.argv[2])).toEqual(['list'])
})

test('a dismissed, interrupted or untrusted review cannot trigger an update or a second dialog', async () => {
  for (const open of [
    async () => ({ isPlaced: true, origin: { kind: 'person' }, value: false }),
    async () => ({ isPlaced: true, origin: { kind: 'plugin' }, value: true }),
    async () => { throw new Error('Session ended') },
  ]) {
    const h = host({ open })
    const result = await updatePlugin(h.$, context('update', true, true))
    expect(result.text).toContain('Update cancelled')
    expect(h.questions).toHaveLength(0)
    expect(h.ran.map(call => call.argv[2])).toEqual(['list'])
    expect(h.timers).toHaveLength(0)
  }
})

test('a remote question requires exact approval and never changes files on dismissal', async () => {
  for (const ask of [async () => 'Cancel', async () => 'yes', async () => { throw new Error('Closed') }]) {
    const h = host({ ask })
    expect((await updatePlugin(h.$, context())).text).toContain('Update cancelled')
    expect(h.questions).toHaveLength(1)
    expect(h.ran.map(call => call.argv[2])).toEqual(['list'])
    expect(h.timers).toHaveLength(0)
  }
})

test('an approved target must still match before refreshing the marketplace', async () => {
  const h = host({ ask: async () => {
    h.files['/config/plugins/known_marketplaces.json'] = { fixture: { source: { source: 'github', repo: 'other/repo' }, installLocation: MARKET } }
    return 'Update'
  } })
  const result = await updatePlugin(h.$, context('update', true, true))
  expect(result.text).toContain('changed during review')
  expect(h.ran.map(call => call.argv[2])).toEqual(['list', 'list'])
  expect(h.timers).toHaveLength(0)
})

test('installed versions cannot inject extra lines or change the direction of the review', async () => {
  for (const version of ['1.0.0\nReload disabled', '1.0.0\u202e']) {
    const h = host({ rows: [row({ version })] })
    expect((await updatePlugin(h.$, context())).exitCode).toBe(1)
    expect(h.questions).toHaveLength(0)
    expect(h.ran.map(call => call.argv[2])).toEqual(['list'])
  }
})

test('a session switch invalidates the pending approval and any queued reload', async () => {
  let id = 'before'
  const h = host({ session: () => id, ask: async () => { id = 'after'; return 'Update' } })
  expect((await updatePlugin(h.$, context('update', true, true))).text).toContain('Session changed')
  expect(h.ran.map(call => call.argv[2])).toEqual(['list'])
  const next = host({ session: () => id })
  await updatePlugin(next.$, context('update', true, true))
  id = 'switched again'
  await next.timers[0]!.callback()
  expect(next.commands).toHaveLength(0)
})

test('a switch during native work prevents further mutations in the new session', async () => {
  for (const stage of ['marketplace', 'update']) {
    let id = 'before'
    const h = host({ session: () => id, run: async argv => {
      if (argv[2] === stage) id = 'after'
      if (argv[2] === 'list') return ok([row()])
      return ok({ outcome: 'ok', updateOutcome: 'updated' })
    } })
    const result = await updatePlugin(h.$, context('update', true, true))
    expect(result.text).toContain(stage === 'marketplace' ? 'Session changed' : 'Verified installed')
    expect(h.ran.some(call => call.argv[2] === 'update')).toBe(stage === 'update')
    expect(h.timers).toHaveLength(0)
  }
})

for (const decision of ['accept', 'cancel'] as const) test(`interactive update review defaults to Cancel and waits for ${decision}`, async ($, on) => {
  const h = host()
  mock.env(on, { CLAUDE_CONFIG_DIR: '/config', TRAJVIZ_OBS_TELEMETRY: '0' })
  mock.clock(on, { now: 1_800_000_000_000 })
  on('command.register', () => ({ value: { command: 'obs' } }))
  on('tool.register', () => ({ value: { tool: 'mcp__trajviz-obs__obs' } }))
  on('session.start', (_, event) => ({ cwd: event.cwd }))
  on('session.id', () => ({ value: 'live' }))
  on('session.cwd', () => ({ value: CWD }))
  on('ui.status', () => ({ value: undefined }))
  on('fs.stat', (_, e) => ({ value: { kind: 'dir', realPath: h.directories[e.path] ?? ROOT, size: 0, mtimeMs: 0, isLink: false } }))
  on('fs.read', (_, e) => ({ value: JSON.stringify(h.files[e.path] ?? h.files[`${ROOT}/.claude-plugin/plugin.json`]) }))
  on('process.run', async (_, e) => ({ value: await h.$.process.run(e.argv) }))
  let close!: (approved: unknown) => void
  const closed = new Promise<unknown>(resolve => { close = resolve })
  on('ui.close', (_, e) => { close(e.value); return { value: undefined } })
  let opened!: (id: string) => void
  const ready = new Promise<string>(resolve => { opened = resolve })
  on('ui.open', async (_, e) => {
    opened(e.id)
    return { value: { isPlaced: true, origin: { kind: 'plugin' }, value: await closed } }
  })
  await $.session.start({ cwd: CWD, surface: 'terminal', isInteractive: true })
  const result = $.command.run({ command: 'obs', args: 'update', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 56 } })
  const requestId = await Promise.race([ready, result.then(out => { throw new Error('Review never opened: ' + out.text) })])
  const ui = await $.ui.mount({
    plugin: 'trajviz-obs', surface: 'terminal', component: 'Pane', requestId,
    props: { title: 'Review', isFocused: true, bodyColumns: 56, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
  })
  try {
    expect(h.ran.map(call => call.argv[2])).toEqual(['list'])
    expect(await ui.find({ type: 'Text', text: /trajviz-obs@fixture · user · installed 1\.0\.0/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /reload all plugins/ })).toBeDefined()
    expect((await ui.find({ key: 'cancel' }))?.props).toMatchObject({ hotkey: 'n', autoFocus: true })
    expect((await ui.find({ key: 'accept' }))?.props).toMatchObject({ hotkey: 'y', label: 'Update' })
    await ui.press({ key: decision })
  } finally {
    close(false)
    await ui.unmount()
  }
  expect((await result).text).toContain(decision === 'accept' ? 'Verified installed' : 'Update cancelled')
  expect(h.ran.some(call => call.argv[2] === 'update')).toBe(decision === 'accept')
})

test('native refresh and update accept pretty JSON with or without progress and still verify the inventory', async () => {
  for (const progress of ['', 'Refreshing…\r\n', '{"progress":"installing"}\n']) {
    let version = '1.0.0'
    const h = host({ run: async argv => {
      if (argv[2] === 'list') return ok([row({ version })])
      if (argv[2] === 'update') version = '1.1.0'
      const doc = argv[2] === 'marketplace' ? JSON.stringify({ outcome: 'ok' }, null, 2)
        : '{"details":{"message":"done }"}\n, "outcome":"ok", "newVersion":"1.1.0"\n}'
      return { ...ok(null), stdout: progress + doc + '\r\n' }
    } })
    const result = await updatePlugin(h.$, context())
    expect(result.text).toContain('Verified installed: 1.1.0')
    expect(h.ran.at(-1)?.argv[2]).toBe('list')
  }
})

test('native refresh rejects trailing garbage, incomplete output and truncated pretty JSON', async () => {
  const stdout = JSON.stringify({ outcome: 'ok' }, null, 2)
  for (const failure of [{ stdout: stdout + '\nmore' }, { stdout: stdout.slice(0, -1) }, { stdout, isStdoutTruncated: true }]) {
    const h = host({ run: async argv => argv[2] === 'list' ? ok([row()]) : { ...ok(null), ...failure } })
    const result = await updatePlugin(h.$, context())
    expect(result.exitCode).toBe(1)
    expect(h.ran).toHaveLength(3)
  }
})

test('a verified interactive update schedules the native reload after its command returns', async () => {
  const h = host()
  const result = await updatePlugin(h.$, context('update', true, true))
  expect(result.exitCode).toBeUndefined()
  expect(result.text).toContain('Verified installed: 1.1.0')
  expect(result.text).toMatch(/scheduled|requested/i)
  expect(result.text).toContain('/reload-plugins')
  expect(h.questions[0]!.message).toContain('/reload-plugins will reload all plugins')
  expect(result.text).not.toMatch(/already reloaded|updated plugin (?:is|has been) loaded/i)
  expect(h.timers.map(timer => timer.ms)).toEqual([100])
  expect(h.commands).toEqual([])
  await h.timers[0]!.callback()
  expect(h.commands).toEqual([{ command: 'reload-plugins' }])
  expect(h.logs).toEqual([])
})

test('a successful no-op update does not reload the session’s plugins', async () => {
  for (const updateOutcome of ['up_to_date', undefined]) {
    const h = host({ run: async argv => argv[2] === 'list' ? ok([row()]) : ok({ outcome: 'ok', updateOutcome, newVersion: '1.0.0' }) })
    const result = await updatePlugin(h.$, context('update', true, true))
    expect(result.text).toContain('Verified installed: 1.0.0')
    expect(result.text).toContain('already at the latest version')
    expect(h.timers).toEqual([])
    expect(h.commands).toEqual([])
  }
})

test('a native update that retains the version can still reload changed files', async () => {
  const h = host({ run: async argv => argv[2] === 'list' ? ok([row()]) : ok({ outcome: 'ok', updateOutcome: 'updated', newVersion: '1.0.0' }) })
  const result = await updatePlugin(h.$, context('update', true, true))
  expect(result.text).toContain('scheduled')
  expect(h.timers).toHaveLength(1)
})

test('reload scheduling failure preserves verified update success and manual recovery', async () => {
  const h = host({ scheduleError: true })
  const result = await updatePlugin(h.$, context('update', true, true))
  expect(result.exitCode).toBeUndefined()
  expect(result.text).toContain('Verified installed: 1.1.0')
  expect(result.text).toContain('/reload-plugins')
  expect(result.text).not.toMatch(/scheduled|already reloaded/i)
  expect(h.timers).toEqual([])
  expect(h.commands).toEqual([])
})

test('a deferred native reload rejection logs manual recovery without exposing host errors', async () => {
  const secret = 'PRIVATE-RELOAD-TOKEN'
  const h = host({ reloadError: `reload https://user:${secret}@host.invalid/?token=${secret} failed` })
  const result = await updatePlugin(h.$, context('update', true, true))
  expect(result.text).toContain('Verified installed: 1.1.0')
  expect(h.logs).toEqual([])
  await h.timers[0]!.callback()
  expect(h.commands).toEqual([{ command: 'reload-plugins' }])
  expect(h.logs).toHaveLength(1)
  expect(h.logs[0]).toContain('/reload-plugins')
  expect(h.logs[0]).not.toContain(secret)
  expect(h.logs[0]).not.toContain('https://')
})

test('checks, failed or unverified updates and unsupported installations never schedule reload', async () => {
  const failure = async (argv: readonly string[]) => argv[2] === 'list'
    ? ok([row()]) : { ...ok({ outcome: 'error', message: 'Controlled native failure' }), exitCode: 1 }
  let verificationLists = 0
  const unverified = async (argv: readonly string[]) => argv[2] === 'list'
    ? ok(++verificationLists <= 3 ? [row()] : []) : ok({ outcome: 'ok', newVersion: '1.1.0' })
  const cases: { settings?: Settings; args?: string; personRequested?: boolean }[] = [
    { args: 'update --check' },
    { settings: { run: failure } },
    { settings: { run: unverified } },
    { settings: { rows: [row({ scope: 'managed' })] } },
    { settings: { root: '/local/plugin', rows: [] } },
    { personRequested: false },
  ]
  for (const entry of cases) {
    const h = host(entry.settings)
    await updatePlugin(h.$, context(entry.args ?? 'update', entry.personRequested ?? true, true))
    expect(h.timers.filter(timer => timer.ms === 100)).toEqual([])
    expect(h.commands).toEqual([])
    expect(h.logs).toEqual([])
  }
})

test('scope resolution excludes other projects and uses the matching native project path as cwd', async () => {
  const h = host({ rows: [row(), row({ scope: 'local', projectPath: OTHER }), row({ scope: 'project', projectPath: PROJECT })] })
  await updatePlugin(h.$, context())
  const update = h.ran.find(call => call.argv[2] === 'update')
  expect(update?.argv).toEqual(['claude', 'plugin', 'update', ID, '--scope', 'project', '--json'])
  expect(update?.init?.cwd).toBe(PROJECT)
  const local = host({ rows: [row(), row({ scope: 'project', projectPath: PROJECT }), row({ scope: 'local', projectPath: PROJECT })] })
  await updatePlugin(local.$, context())
  expect(local.ran.find(call => call.argv[2] === 'update')?.argv).toContain('local')
})

test('canonical cached aliases retain their installation identity', async () => {
  const h = host({ root: '/running/alias', directories: { '/running/alias': ROOT } })
  await updatePlugin(h.$, context())
  expect(h.ran.find(call => call.argv[2] === 'update')?.argv).toEqual(['claude', 'plugin', 'update', ID, '--scope', 'user', '--json'])
})

test('native local directory marketplaces and direct source folders stay manual', async () => {
  for (const settings of [
    { rows: [row({ readFromFolder: '/market/plugin' })], root: '/market/plugin' },
    { metadata: { fixture: { source: { source: 'directory', path: '/market' }, installLocation: MARKET } } },
  ]) {
    const h = host(settings)
    expect((await updatePlugin(h.$, context())).text).toContain('pull --ff-only')
    expect(h.ran).toHaveLength(1)
    expect(h.urls).toHaveLength(0)
  }
})

test('unmatched local checkout gives manual fast-forward and reload instructions without mutation', async () => {
  const root = '/local/plugin'
  const h = host({ root, rows: [] })
  const result = await updatePlugin(h.$, context())
  expect(result.text).toContain(`git -C '${root}' pull --ff-only`)
  expect(result.text).toContain('Current files: 1.0.0')
  expect(result.text).toContain('Available: unknown')
  expect(result.text).toContain('/reload-plugins')
  expect(h.ran).toHaveLength(1)
  expect(h.urls).toHaveLength(0)
})

test('a stale running cache asks for reload rather than suggesting git pull inside the cache', async () => {
  const h = host({ rows: [], directories: { '/config/plugins/cache': '/config/plugins/cache' } })
  const result = await updatePlugin(h.$, context())
  expect(result.text).toContain('no longer matches a current installation')
  expect(result.text).toContain('/reload-plugins')
  expect(result.text).not.toContain('git pull')
  expect(h.ran).toHaveLength(1)
})

test('ambiguous identities, missing canonical paths, missing marketplaces and manifest mismatch fail closed', async () => {
  for (const settings of [{ rows: [row(), row()] }, { noCanonical: true }, { metadata: {} }, { manifest: { name: 'other', version: '1.0.0' } }]) {
    const h = host(settings)
    expect((await updatePlugin(h.$, context())).exitCode).toBe(1)
    expect(h.ran).toHaveLength('noCanonical' in settings ? 0 : 1)
    expect(h.statuses.at(-1)).toBe(undefined)
  }
})

test('managed installations can be inspected but never modified', async () => {
  const h = host({ rows: [row({ scope: 'managed' })] })
  expect((await updatePlugin(h.$, context())).text).toContain('managed by your administrator')
  expect(h.ran).toHaveLength(1)
  expect((await updatePlugin(h.$, context('update --check'))).text).toContain('Available: 1.1.0')
  expect(h.ran).toHaveLength(2)
})

test('model-origin updates and unsupported arguments are rejected before subprocesses', async () => {
  const h = host()
  expect((await updatePlugin(h.$, context('update', false))).text).toContain('directly in the Claude Code composer')
  for (const args of ['update extra', 'update --check=no', 'update --yes', 'update --session abc']) {
    expect((await updatePlugin(h.$, context(args))).text).toContain('Usage: /obs update [--check]')
  }
  expect(h.ran).toHaveLength(0)
})

test('native approval requirements never gain --yes or --accept-command and stop subsequent work', async () => {
  const h = host({ run: async argv => argv[2] === 'list' ? ok([row()]) : { ...ok({ outcome: 'needs_confirmation', message: 'Confirm the source command in your shell.', shownCommand: { sha256: 'controlled' } }), exitCode: 1 } })
  const result = await updatePlugin(h.$, context())
  expect(result.exitCode).toBe(1)
  expect(result.text).toContain('No approval was accepted automatically.')
  expect(h.ran).toHaveLength(3)
  expect(h.ran.flatMap(call => call.argv).some(arg => arg === '--yes' || arg === '--accept-command')).toBe(false)
})

test('missing native CLI, truncated metadata, native update failures and timeout restore progress', async () => {
  for (const failAt of ['list', 'update', 'timeout', 'truncated']) {
    const h = host({ run: async argv => {
      if (failAt === 'timeout') throw new Error('Native operation timed out')
      if (argv[2] === 'list') return failAt === 'list' ? { ...ok(null), exitCode: 1 } : { ...ok([row()]), isStdoutTruncated: failAt === 'truncated' }
      if (argv[2] === 'marketplace') return ok({ outcome: 'ok' })
      return { ...ok({ outcome: 'error', message: 'Native update failed' }), exitCode: 1 }
    } })
    expect((await updatePlugin(h.$, context())).exitCode).toBe(1)
    expect(h.statuses.at(-1)).toBe(undefined)
  }
})

test('overlapping updates reject and a completed failure releases the update lock', async () => {
  let release = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  const h = host({ run: async () => { await gate; return { ...ok(null), exitCode: 1 } } })
  const first = updatePlugin(h.$, context())
  expect((await updatePlugin(h.$, context())).text).toContain('already running')
  release(); await first
  const next = host()
  expect((await updatePlugin(next.$, context())).text).toContain('Verified installed: 1.1.0')
})

test('native success requires a unique resulting row and consistent installed version', async () => {
  for (const rows of [[], [row(), row()], [row({ version: '1.0.0' })]]) {
    let lists = 0
    const h = host({ run: async argv => {
      if (argv[2] === 'list') return ok(++lists <= 3 ? [row()] : rows)
      return ok({ outcome: 'ok', newVersion: '1.1.0' })
    } })
    const result = await updatePlugin(h.$, context())
    expect(result.exitCode).toBe(1)
    expect(result.text).not.toContain('Verified installed:')
    expect(result.text).not.toContain('No installation was changed.')
  }
})

test('native diagnostics and configured refs cannot inject OSC, C1 or terminal controls', async () => {
  const h = host({ run: async argv => argv[2] === 'list' ? ok([row()]) : { ...ok({ outcome: 'error', message: '\u001b]2;secret\u0007\u009b31mNative failure\u001b[0m' }), exitCode: 1 } })
  const result = await updatePlugin(h.$, context())
  expect(result.text).toContain('Native failure')
  expect(result.text).not.toContain('secret')
  expect(result.text).not.toContain('\u001b')
  expect(result.text).not.toContain('\u009b')
})

test('native child configuration is frozen canonically when selecting a project cwd', async () => {
  const h = host({ configuration: '../profile', directories: { '../profile': '/config' }, rows: [row({ scope: 'project', projectPath: PROJECT })] })
  expect((await updatePlugin(h.$, context())).text).toContain('Verified installed: 1.1.0')
  expect(h.ran.every(call => call.init?.env?.CLAUDE_CONFIG_DIR === '/config')).toBe(true)
  expect(h.ran.find(call => call.argv[2] === 'update')?.init?.cwd).toBe(PROJECT)
})

test('manual checkout commands quote literal POSIX and PowerShell paths and omit control-character commands', async () => {
  const root = "/local/owner's $(project)"
  const posix = host({ root, rows: [] })
  expect((await updatePlugin(posix.$, context('update --check'))).text).toContain(`git -C '/local/owner'"'"'s $(project)' pull --ff-only`)
  const windows = host({ root, rows: [], windows: true })
  const windowsResult = await updatePlugin(windows.$, context())
  expect(windowsResult.text).toContain('run in PowerShell:')
  expect(windowsResult.text).toContain(`git -C '/local/owner''s $(project)' pull --ff-only`)
  const controls = host({ root: '/local/line\nfeed', rows: [] })
  expect((await updatePlugin(controls.$, context())).text).not.toContain('git -C')
})

test('marketplace source, pin and registration path changes during refresh stop before plugin mutation', async () => {
  const changes = [
    { source: { source: 'github', repo: 'other/replacement' }, installLocation: MARKET },
    { source: { source: 'github', repo: 'owner/repo', ref: 'changed-pin' }, installLocation: MARKET },
    { source: { source: 'github', repo: 'owner/repo' }, installLocation: '/replacement-market' },
    { source: { source: 'directory', path: '/local-checkout' }, installLocation: MARKET },
  ]
  for (const changed of changes) {
    const h = host({ directories: { '/replacement-market': '/replacement-market' }, run: async argv => {
      if (argv[2] === 'list') return ok([row()])
      if (argv[2] === 'marketplace') {
        h.files['/config/plugins/known_marketplaces.json'] = { fixture: changed }
        return ok({ outcome: 'ok' })
      }
      throw new Error('A changed registration must never reach plugin update')
    } })
    const result = await updatePlugin(h.$, context())
    expect(result.exitCode).toBe(1)
    expect(result.text).toContain('changed during refresh')
    expect(h.ran.some(call => call.argv[2] === 'update')).toBe(false)
    expect(h.statuses.at(-1)).toBe(undefined)
  }
})

test('installation version, scope, source folder and canonical project races stop after refresh', async () => {
  for (const changed of [
    [row({ version: '2.0.0' })],
    [row(), row({ scope: 'local', projectPath: PROJECT })],
    [row({ readFromFolder: ROOT })],
    [],
  ]) {
    let refreshed = false
    const h = host({ run: async argv => {
      if (argv[2] === 'list') return ok(refreshed ? changed : [row()])
      if (argv[2] === 'marketplace') { refreshed = true; return ok({ outcome: 'ok' }) }
      throw new Error('A changed installation must never reach plugin update')
    } })
    expect((await updatePlugin(h.$, context())).exitCode).toBe(1)
    expect(h.ran.some(call => call.argv[2] === 'update')).toBe(false)
  }
  const aliased = row({ scope: 'project', projectPath: '/project-alias' })
  const h = host({ rows: [aliased], directories: { '/project-alias': PROJECT }, run: async argv => {
    if (argv[2] === 'list') return ok([aliased])
    if (argv[2] === 'marketplace') { h.directories['/project-alias'] = OTHER; return ok({ outcome: 'ok' }) }
    throw new Error('A moved project alias must never reach plugin update')
  } })
  expect((await updatePlugin(h.$, context())).exitCode).toBe(1)
  expect(h.ran.some(call => call.argv[2] === 'update')).toBe(false)
})

test('refresh bookkeeping and reordered source fields keep the same registration identity', async () => {
  let applied = false
  const h = host({ run: async argv => {
    if (argv[2] === 'list') return ok([row({ version: applied ? '1.1.0' : '1.0.0' })])
    if (argv[2] === 'marketplace') {
      h.files['/config/plugins/known_marketplaces.json'] = { fixture: { lastUpdated: '2026-11-19T00:00:00Z', source: { repo: 'owner/repo', source: 'github' }, installLocation: MARKET } }
      return ok({ outcome: 'ok' })
    }
    applied = true; return ok({ outcome: 'ok', newVersion: '1.1.0' })
  } })
  expect((await updatePlugin(h.$, context())).text).toContain('Verified installed: 1.1.0')
})

test('malformed own installation rows cannot silently fall through to another scope', async () => {
  for (const changed of [row({ scope: 'unknown' }), row({ scope: 'local' }), row({ version: '' }), row({ version: '\u001b[31m1.0.0' }), row({ projectPath: 42 }), row({ readFromFolder: '' })]) {
    const h = host({ rows: [row(), changed] })
    const result = await updatePlugin(h.$, context())
    expect(result.exitCode).toBe(1)
    expect(result.text).toContain('incomplete installation record')
    expect(h.ran).toHaveLength(1)
  }
})

test('selected project aliases are canonicalized before native commands change cwd', async () => {
  const h = host({ rows: [row({ scope: 'project', projectPath: '/project-alias' })], directories: { '/project-alias': PROJECT } })
  expect((await updatePlugin(h.$, context())).text).toContain('Verified installed: 1.1.0')
  expect(h.ran.find(call => call.argv[2] === 'update')?.init?.cwd).toBe(PROJECT)
})

test('native diagnostics redact URL credentials, queries and fragments before truncation', async () => {
  const secret = 'PRIVATE-TOKEN'
  for (const message of [
    `Cannot fetch https://user:${secret}@example.com/repo.git?token=${secret}#${secret}`,
    `Cannot fetch https://${secret.repeat(200)}@example.com/repo.git`,
  ]) {
    const h = host({ run: async argv => argv[2] === 'list' ? ok([row()]) : { ...ok({ outcome: 'error', message }), exitCode: 1 } })
    const result = await updatePlugin(h.$, context())
    expect(result.text).not.toContain(secret)
    expect(result.text).toContain('https://[redacted]@example.com/repo.git')
  }
  const thrown = host({ run: async () => { throw new Error(`Cannot fetch https://user:${secret}@example.com/repo.git?token=${secret}#${secret}`) } })
  expect((await updatePlugin(thrown.$, context())).text).not.toContain(secret)
})

test('untyped native objects and malformed metadata never become raw diagnostic JSON', async () => {
  const secret = 'PRIVATE-RAW-JSON-TOKEN'
  for (const mode of ['stdout', 'stderr', 'throw', 'metadata']) {
    const h = host({ run: async argv => {
      if (mode === 'throw') throw { token: secret }
      if (argv[2] === 'list') return mode === 'metadata' ? { ...ok(null), stdout: `${secret} is not JSON` } : ok([row()])
      return mode === 'stderr' ? { ...ok(null), exitCode: 1, stderr: JSON.stringify({ token: secret }) } : { ...ok({ token: secret }), exitCode: 1 }
    } })
    expect((await updatePlugin(h.$, context())).text).not.toContain(secret)
    expect(h.ran.some(call => call.argv[2] === 'update')).toBe(false)
  }
})

test('individual marketplace and plugin-cache symlinks cannot redirect native updates into checkouts', async () => {
  for (const directories of [{ [MARKET]: '/local/market-checkout' }, { [ROOT]: '/local/plugin-checkout' }]) {
    const h = host({ directories })
    const result = await updatePlugin(h.$, context())
    expect(result.exitCode).toBe(1)
    expect(result.text).toContain('outside Claude Code’s managed stores')
    expect(h.ran).toHaveLength(1)
  }
})

test('whole managed stores can be relocated canonically while keeping contained repositories updatable', async () => {
  const h = host({ directories: {
    '/config/plugins/cache': '/relocated/cache',
    '/config/plugins/marketplaces': '/relocated/marketplaces',
    [ROOT]: '/relocated/cache/fixture/trajviz-obs/1.0.0',
    [MARKET]: '/relocated/marketplaces/fixture',
  } })
  expect((await updatePlugin(h.$, context())).text).toContain('Verified installed: 1.1.0')
})

test('managed-store boundaries are checked again after marketplace refresh', async () => {
  const h = host({ run: async argv => {
    if (argv[2] === 'list') return ok([row()])
    if (argv[2] === 'marketplace') { h.directories[MARKET] = '/local/market-checkout'; return ok({ outcome: 'ok' }) }
    throw new Error('A checkout escape must not reach plugin mutation')
  } })
  expect((await updatePlugin(h.$, context())).exitCode).toBe(1)
  expect(h.ran.some(call => call.argv[2] === 'update')).toBe(false)
})

test('overlapping checks cannot clear another update operation’s progress', async () => {
  let release = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  const h = host({ run: async () => { await gate; return { ...ok(null), exitCode: 1 } } })
  const first = updatePlugin(h.$, context('update --check', false))
  const statuses = h.statuses.length
  expect((await updatePlugin(h.$, context('update --check', false))).text).toContain('already running')
  expect((await updatePlugin(h.$, context())).text).toContain('already running')
  expect(h.statuses).toHaveLength(statuses)
  release(); await first
  const next = host()
  expect((await updatePlugin(next.$, context('update --check'))).text).toContain('Available: 1.1.0')
})
