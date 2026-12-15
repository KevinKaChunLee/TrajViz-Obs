import { defineConfig } from 'vite'
import solid from 'vite-plugin-solid'
import { isAbsolute } from 'node:path'

// OpenTUI's runtime JSX transform excludes node_modules. Ship compiled JSX
// while preserving the host's SDK, Solid and terminal-renderer instances.
export default defineConfig(({ mode }) => ({
  plugins: [solid({ solid: { generate: 'universal', moduleName: '@opentui/solid' } })],
  build: {
    target: 'esnext',
    emptyOutDir: false,
    lib: {
      entry: mode === 'desktop-v1' ? 'src/v1/desktop.ts' : mode === 'v1' ? 'src/v1/tui.tsx' : 'src/tui.tsx',
      formats: ['es'], fileName: () => mode === 'desktop-v1' ? 'desktop-v1.js' : mode === 'v1' ? 'tui-v1.js' : 'tui.js',
    },
    rollupOptions: {
      external: id => !id.startsWith('.') && !isAbsolute(id),
      output: { inlineDynamicImports: true },
    },
  },
}))
