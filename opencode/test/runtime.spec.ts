import { afterEach, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { atomicJSON, Runtime } from '../src/runtime.js'
import { DEFAULT_SOURCE, ENV_REVISION, VERSION_PROBE } from '../src/runtime-version.js'
import { runCommand } from '../src/commands.js'
import type { Backend } from '../src/backend.js'

const owned: { runtime: Runtime; folder: string }[] = []
afterEach(async () => {
  for (const { runtime, folder } of owned.splice(0)) { runtime.close(); await rm(folder, { recursive: true, force: true }) }
})
async function runtime(): Promise<Runtime> {
  const folder = await mkdtemp(path.join(tmpdir(), 'trajviz-runtime-test-'))
  const instance = new Runtime({ cacheRoot: path.join(folder, 'cache') }, folder)
  owned.push({ runtime: instance, folder })
  return instance
}

test('telemetry resolves the configured interpreter before runtime setup', () => {
  const cwd = path.dirname(process.execPath)
  const absolute = new Runtime({ python: process.execPath }, cwd)
  const relative = new Runtime({ python: `.${path.sep}${path.basename(process.execPath)}` }, cwd)
  expect(absolute.telemetryPython()).toBe(process.execPath)
  expect(relative.telemetryPython()).toBe(process.execPath)
})

function generation(instance: Runtime, id: string) {
  const python = path.join(instance.cache, 'envs', 'a'.repeat(24), id.repeat(32),
    ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']))
  return { revision: ENV_REVISION, source: DEFAULT_SOURCE, trajviz: '0.7.1', python, extras: ['llm', 'charts', 'zstd'] }
}

test.skipIf(process.platform !== 'darwin')('Finder launches find user-local Python and Bun without changing the host PATH', async () => {
  const { cwd } = await runtime()
  const home = path.join(cwd, 'test home')
  for (const command of ['.local/bin/python3.14', '.bun/bin/bun']) {
    const file = path.join(home, command)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, '#!/bin/sh\necho controlled\n', { mode: 0o700 })
  }
  const probe = Bun.spawn([process.execPath, '--eval', `
    import { Runtime } from './src/runtime.ts'
    import { runLocalUpdateCommand } from '../shared/local-update.ts'
    const rt = new Runtime({}, process.cwd())
    const python = await rt.execute(['python3.14', '--version'], undefined, 5000, 4096, true)
    const bun = await runLocalUpdateCommand('bun', ['--version'], process.cwd())
    console.log(JSON.stringify([python.trim(), bun.trim(), rt.telemetryPython(), process.env.PATH]))
  `], { cwd: path.join(import.meta.dir, '..'), env: { ...process.env, HOME: home, PATH: '/usr/bin:/bin' }, stdout: 'pipe' })
  expect(await probe.exited).toBe(0)
  expect(await new Response(probe.stdout).json()).toEqual(['controlled', 'controlled', path.join(home, '.local/bin/python3.14'), '/usr/bin:/bin'])
})

test('first setup without uv finds a versioned Python 3.14 even when python3 is too old', async () => {
  const instance = await runtime()
  const current = generation(instance, 'c')
  const attempts: string[] = []
  instance.execute = async <T>(argv: readonly string[]) => {
    if (argv.at(-2) === '--request') {
      expect(argv.slice(0, 2)).toEqual(['python3.14', '-I'])
      expect(JSON.parse(argv.at(-1)!)).toMatchObject({ uv: null, pythonOption: '' })
      return current as T
    }
    attempts.push(argv[0]!)
    if (argv[0] === 'python3.14' || argv[0] === 'python3') return { ok: argv[0] === 'python3.14' } as T
    throw new Error('not installed')
  }
  expect(await instance.ready()).toEqual(current)
  expect(attempts).toEqual(['uv', 'python3.14'])
})

test.each([
  { reason: 'old default', state: { revision: 6, source: 'agent-trajviz==0.5.1', trajviz: '0.5.1' } },
  { reason: 'old revision', state: { revision: 6 } },
  { reason: 'missing engine metadata', state: { trajviz: undefined } },
  { reason: 'stale engine metadata', state: { trajviz: '0.5.1' } },
  { reason: 'wrong pinned release', state: { trajviz: '0.7.2' } },
  { reason: 'stale interpreter', state: {}, actual: '0.5.1' },
  { reason: 'broken import', state: {}, actual: null },
])('runtime repairs $reason once, then verifies the replacement on cold reuse', async ({ state, actual }) => {
  const instance = await runtime()
  const old = { ...generation(instance, 'b'), ...state }
  const current = generation(instance, 'c')
  const statePath = path.join(instance.cache, 'state.json')
  await atomicJSON(old.python, 'old interpreter')
  await atomicJSON(current.python, 'current interpreter')
  await atomicJSON(statePath, old)
  let bootstraps = 0, probes = 0
  instance.execute = async <T>(argv: readonly string[]) => {
    if (argv[0] === old.python) {
      probes++
      if (actual === null) throw new Error('Import failed')
      return actual as T
    }
    if (argv[0] === 'uv' && argv[1] === '--version') return 'uv 0.11.28' as T
    expect(argv.at(-2)).toBe('--request')
    expect(JSON.parse(argv.at(-1)!)).toMatchObject({ source: current.source, extras: [] })
    bootstraps++
    await atomicJSON(statePath, current)
    return current as T
  }

  expect(await Promise.all([instance.ready(), instance.ready()])).toEqual([current, current])
  expect(probes).toBe(actual === undefined ? 0 : 1)
  expect(bootstraps).toBe(1)
  const fresh = new Runtime({ cacheRoot: instance.cache }, instance.cwd)
  try {
    const calls: (readonly string[])[] = []
    fresh.execute = async <T>(argv: readonly string[]) => { calls.push(argv); return '0.7.1\n' as T }
    expect(await fresh.ready()).toEqual(current)
    expect(await fresh.ready()).toEqual(current)
    expect(calls).toEqual([[current.python, '-I', '-c', VERSION_PROBE]])
  } finally { fresh.close() }
})

test('explicit pins are preserved and an incompatible bootstrap result is never cached', async () => {
  const instance = await runtime()
  const source = 'agent-trajviz==0.5.1'
  instance.options.trajvizSource = source
  const requests: string[] = []
  instance.execute = async <T>(argv: readonly string[]) => {
    if (argv[0] === 'uv' && argv[1] === '--version') return 'uv' as T
    requests.push(JSON.parse(argv.at(-1)!).source)
    return { ...generation(instance, 'b'), source, trajviz: '0.5.1' } as T
  }
  await expect(instance.ready()).rejects.toThrow('incompatible environment')
  await expect(instance.ready()).rejects.toThrow('incompatible environment')
  expect(requests).toEqual([source, source])
})

test.each(['setup', `setup --source ${DEFAULT_SOURCE}`])('%s rechecks a warm generation and bridge errors never retry commands', async args => {
  const instance = await runtime()
  const cache = generation(instance, 'b')
  await atomicJSON(cache.python, 'interpreter')
  await atomicJSON(path.join(instance.cache, 'state.json'), cache)
  const spawn = instance.spawn.bind(instance)
  let probes = 0, commands = 0
  instance.spawn = argv => {
    if (argv[0] !== cache.python) throw new Error('Unexpected bootstrap')
    if (argv.at(-1) === VERSION_PROBE) {
      probes++
      return spawn([process.execPath, '-e', 'console.log("0.7.1")'])
    }
    commands++
    return spawn([process.execPath, '-e', 'console.log(JSON.stringify({error:{code:"unsupported_trajviz",message:"stale"}}));process.exit(1)'])
  }
  expect(await instance.ready()).toEqual(cache)
  const backend = { runtime: instance, options: {} } as Backend
  const setup = await runCommand(backend, { sessionID: '', runID: 'test', args }, new AbortController().signal)
  expect(setup.text).toContain('TrajViz ready')
  expect(setup.text).not.toContain('applies to setup only')
  expect(probes).toBe(2)
  await expect(instance.run(['snapshot'])).rejects.toThrow('stale')
  expect(commands).toBe(1)
  expect(probes).toBe(2)
  expect(await instance.ready()).toEqual(cache)
  expect(probes).toBe(3)
  instance.bridgeError(['earlier-generation'], { code: 'unsupported_trajviz' })
  instance.bridgeError([cache.python], { code: 'bad_view' })
  expect(await instance.ready()).toEqual(cache)
  expect(probes).toBe(3)
})

test('a different setup source is temporary and preserves the configured session interpreter', async () => {
  const instance = await runtime()
  const primary = generation(instance, 'b')
  const alternate = { ...generation(instance, 'c'), source: 'agent-trajviz==0.7.2', trajviz: '0.7.2' }
  const requests: string[] = []
  const execute = spyOn(Runtime.prototype, 'execute').mockImplementation(async <T>(argv: readonly string[]) => {
    if (argv[0] === 'uv' && argv[1] === '--version') return 'uv' as T
    const { source } = JSON.parse(argv.at(-1)!)
    requests.push(source)
    return (source === primary.source ? primary : alternate) as T
  })
  try {
    expect(await instance.ready()).toEqual(primary)
    expect(await instance.setup([], alternate.source)).toEqual(alternate)
    expect(await instance.ready()).toEqual(primary)
    expect(requests).toEqual([primary.source, alternate.source])
  } finally { execute.mockRestore() }
})

test('a custom source is rechecked when its compatible installed version differs from the metadata', async () => {
  const instance = await runtime()
  const source = 'agent-trajviz>=0.7.1,<0.8'
  instance.options.trajvizSource = source
  const cached = { ...generation(instance, 'b'), source }
  const updated = { ...generation(instance, 'c'), source, trajviz: '0.7.2' }
  await atomicJSON(cached.python, 'changed interpreter')
  await atomicJSON(path.join(instance.cache, 'state.json'), cached)
  instance.execute = async <T>(argv: readonly string[]) => {
    if (argv[0] === cached.python) return '0.7.2\n' as T
    if (argv[0] === 'uv' && argv[1] === '--version') return 'uv' as T
    expect(JSON.parse(argv.at(-1)!).source).toBe(source)
    return updated as T
  }
  expect(await instance.ready()).toEqual(updated)
})

test('runtime executes argument arrays literally and keeps stdout as one JSON result', async () => {
  const instance = await runtime()
  const literal = 'path with spaces; $(no-shell) `no-shell`'
  const result = await instance.execute<{ value: string }>([process.execPath, '-e', 'console.log(JSON.stringify({value: process.argv.at(-1)}))', '--', literal])
  expect(result.value).toBe(literal)
  expect(instance.children.size).toBe(0)
})

test('runtime preserves bridge errors and rejects invalid or excessive output', async () => {
  const instance = await runtime()
  await expect(instance.execute([process.execPath, '-e', 'console.log(JSON.stringify({error:{message:"Controlled failure"}}));process.exit(1)'])).rejects.toThrow('Controlled failure')
  await expect(instance.execute([process.execPath, '-e', 'console.log("not JSON")'])).rejects.toThrow('Bridge returned no valid result')
  await expect(instance.execute([process.execPath, '-e', 'process.stdout.write("x".repeat(4096))'], undefined, 5000, 256)).rejects.toThrow('size limit')
  expect(instance.children.size).toBe(0)
})

test('bootstrap failure exposes bounded installer diagnostics without terminal controls or URL credentials', async () => {
  const instance = await runtime()
  const stderr = [
    'Installing TrajViz...',
    'Old installer noise\n'.repeat(1000),
    'ERROR: ' + 'Controlled repeated installer output '.repeat(1000),
    '\u001b]8;;https://hidden.invalid/?token=osc-secret\u0007hidden link\u001b]8;;\u0007',
    '\u001b[31mERROR: Could not fetch https://installer-user:password-secret@packages.invalid/simple?token=query-secret#fragment-secret\u001b[0m',
    'ERROR: No matching distribution found for controlled-missing-package',
  ].join('\n')
  const script = `process.stderr.write(${JSON.stringify(stderr)});console.log(JSON.stringify({error:{code:'setup_failed',message:'python exited with 1; see the setup progress above.'}}));process.exit(1)`
  const error = await instance.execute([process.execPath, '-e', script, '--', path.join(instance.cwd, 'bootstrap.py')]).then(() => undefined, error => error as Error)
  expect(error).toBeInstanceOf(Error)
  expect(error!.message).toContain('No matching distribution found for controlled-missing-package')
  expect(error!.message).toContain('https://[redacted]@packages.invalid/simple?[redacted]')
  expect(error!.message).toContain('Setup output:')
  expect(error!.message).not.toContain('setup progress above')
  expect(error!.message.length).toBeLessThan(2048)
  for (const value of ['installer-user', 'password-secret', 'query-secret', 'fragment-secret', 'osc-secret', '\u001b', 'Old installer noise']) {
    expect(error!.message).not.toContain(value)
  }
  expect(instance.children.size).toBe(0)
})

test('normal structured bridge errors and setup errors without captured progress retain their original message', async () => {
  const instance = await runtime()
  for (const [code, message, stderr] of [
    ['bad_view', 'Controlled view failure', 'ERROR: Unrelated stderr'],
    ['setup_failed', 'Install a supported Python interpreter.', 'ERROR: Unrelated stderr'],
    ['setup_failed', 'python exited with 1; see the setup progress above.', ''],
  ] as const) {
    const script = `process.stderr.write(${JSON.stringify(stderr)});console.log(JSON.stringify({error:{code:${JSON.stringify(code)},message:${JSON.stringify(message)}}}));process.exit(1)`
    const error = await instance.execute([process.execPath, '-e', script, '--', path.join(instance.cwd, 'bootstrap.py')]).then(() => undefined, error => error as Error)
    expect(error!.message).toBe(message)
  }
  const message = 'python exited with 1; see the setup progress above.'
  const script = `process.stderr.write('ERROR: Unrelated stderr');console.log(JSON.stringify({error:{code:'setup_failed',message:${JSON.stringify(message)}}}));process.exit(1)`
  const error = await instance.execute([process.execPath, '-e', script]).then(() => undefined, error => error as Error)
  expect(error!.message).toBe(message)
})

test('runtime cancellation and timeout terminate owned processes', async () => {
  const instance = await runtime()
  const controller = new AbortController()
  const pending = instance.execute([process.execPath, '-e', 'setInterval(()=>{},1000)'], controller.signal)
  const timer = setTimeout(() => controller.abort(), 30)
  try { await expect(pending).rejects.toThrow('Cancelled') } finally { clearTimeout(timer) }
  expect(instance.children.size).toBe(0)
  await expect(instance.execute([process.execPath, '-e', 'setInterval(()=>{},1000)'], undefined, 40)).rejects.toThrow('Operation exceeded')
  expect(instance.children.size).toBe(0)
})

test('a pre-cancelled operation starts no child process', async () => {
  const instance = await runtime()
  const controller = new AbortController(); controller.abort()
  await expect(instance.execute([process.execPath, '-e', 'console.log("unexpected")'], controller.signal)).rejects.toThrow()
  expect(instance.children.size).toBe(0)
})
