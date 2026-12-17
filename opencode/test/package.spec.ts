import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

test('published package contains only the adapter, shared runtime, license and focused README', async () => {
  const cache = await mkdtemp(path.join(tmpdir(),'trajviz-package-'))
  try {
    const cwd = fileURLToPath(new URL('..', import.meta.url))
    const [packed] = JSON.parse(execFileSync('npm',['--cache',cache,'pack','--dry-run','--json','--ignore-scripts'],{cwd,encoding:'utf8'})) as {files:{path:string}[]}[]
    const names = packed!.files.map(f=>f.path)
    expect(names).toContain('src/server.ts')
    expect(names).toContain('src/runtime-version.ts')
    expect(names).toContain('src/tui.tsx')
    expect(names).toContain('src/rpc.ts')
    expect(names).toContain('dist/gui-experimental.cjs')
    expect(names).toContain('dist/tui.js')
    expect(names).toContain('dist/tui-v1.js')
    expect(names).toContain('dist/desktop-v1.js')
    expect(names).toContain('runtime/bridge/trajviz_obs/opencode.py')
    expect(names).toContain('runtime/bridge/telemetry_client.py')
    expect(names).toContain('runtime/bridge/telemetry_protocol.py')
    expect(names).toContain('LICENSE')
    for (const name of names) expect(name).toMatch(/^(?:src\/.+\.(?:ts|tsx)|dist\/(?:gui-experimental\.cjs|(?:tui(?:-v1)?|desktop-v1)\.js)|runtime\/bridge\/.+\.py|README\.md|LICENSE|package\.json)$/)
    // Type-only imports disappear from bundles. Resolve them against just the tarball contents.
    const paths = new Set(names.map(name => '/package/' + name))
    const host = { fileExists: (file: string) => paths.has(file), readFile: () => undefined }
    const options = { moduleResolution: ts.ModuleResolutionKind.Bundler, resolveJsonModule: true }
    for (const name of names.filter(name => name.startsWith('src/'))) {
      const source = await readFile(path.join(cwd, name), 'utf8')
      for (const { fileName } of ts.preProcessFile(source).importedFiles) {
        if (!fileName.startsWith('.')) continue
        const { resolvedModule } = ts.resolveModuleName(fileName, '/package/' + name, options, host)
        expect(resolvedModule, `${name} imports missing module ${fileName}`).toBeDefined()
      }
    }
  } finally { await rm(cache,{recursive:true,force:true}) }
})

test('packaged 1.x and 2.x entries load by subpath without a consumer JSX configuration', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'trajviz-installed-tui-'))
  try {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const installed = path.join(folder, 'node_modules/trajviz-obs-opencode')
    await mkdir(path.join(installed, 'dist'), { recursive: true })
    await cp(path.join(root, 'package.json'), path.join(installed, 'package.json'))
    await cp(path.join(root, 'dist/tui.js'), path.join(installed, 'dist/tui.js'))
    await cp(path.join(root, 'dist/tui-v1.js'), path.join(installed, 'dist/tui-v1.js'))
    await cp(path.join(root, 'dist/desktop-v1.js'), path.join(installed, 'dist/desktop-v1.js'))
    // Use the same host dependencies; bundling another Solid renderer breaks
    // native contexts even when a standalone import appears to succeed.
    for (const name of ['@opencode', '@opentui', 'solid-js', 'zod']) await symlink(path.join(root, 'node_modules', name), path.join(folder, 'node_modules', name))
    const entry = JSON.parse(await readFile(path.join(installed, 'package.json'), 'utf8')).exports['./tui']
    expect(entry).toBe('./dist/tui.js')
    const output = execFileSync(process.execPath, ['--eval', 'const plugin = await import("trajviz-obs-opencode/tui"); if (typeof plugin.default?.setup !== "function") throw new Error("Missing terminal plugin setup"); console.log("installed-tui-ok")'], {
      cwd: folder, encoding: 'utf8', env: { ...process.env, BUN_OPTIONS: '' },
    })
    expect(output.trim()).toBe('installed-tui-ok')
    const v1 = execFileSync(process.execPath, ['--eval', `
      const { default: plugin } = await import("trajviz-obs-opencode/tui-v1")
      const { default: desktop } = await import("trajviz-obs-opencode/desktop-v1")
      console.log(plugin.id, typeof plugin.tui, typeof desktop)
    `], {
      cwd: folder, encoding: 'utf8', env: { ...process.env, BUN_OPTIONS: '' },
    })
    expect(v1.trim()).toBe('trajviz-obs function function')
  } finally { await rm(folder, { recursive: true, force: true }) }
})
