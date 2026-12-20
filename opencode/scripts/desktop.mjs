import { build } from 'esbuild'
import { writeFile } from 'node:fs/promises'
import manifest from '../package.json' with { type: 'json' }

// Psychoscript provides only these two modules. Keep the GUI folder self-contained.
await build({
  entryPoints: ['src/rune/init.ts'], outfile: 'dist/gui/init.js', bundle: true, format: 'cjs',
  platform: 'neutral', target: 'es2021', external: ['@opencode/plugin', '@opencode/ui'],
  tsconfig: 'tsconfig.rune.json',
})
await writeFile('dist/gui/plugin.toml', `id = "trajviz-obs"
name = "TrajViz Obs"
version = "${manifest.version}"
contract = "1.22"
description = "Inspect session health, tools, issues, agents and context with /obs."
entry = "init.js"
capabilities = ["server-write"]
`)

// Electron and Rune resolve the same export to incompatible formats. Older
// Desktop releases can load dist as a GUI-only companion to the server.
await writeFile('dist/package.json', JSON.stringify({
  name: 'trajviz-obs-electron', private: true, type: 'module',
  exports: { './gui-experimental': './gui-experimental.cjs' },
}, null, 2) + '\n')
