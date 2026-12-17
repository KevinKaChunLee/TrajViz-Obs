import { afterAll, beforeAll, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { renderToString } from 'solid-js/web'
import { createServer, type ViteDevServer } from 'vite'
import solid from 'vite-plugin-solid'
import { SNAPSHOT } from '../../hooks/testdata/snapshot.js'
import { PARTIAL_SNAPSHOT } from '../../hooks/testdata/quality.js'
import type { Snapshot } from '../src/types.js'

// Render the actual Solid components without starting a browser or an HTTP listener.
let server: ViteDevServer
let render: (snapshot: Snapshot | undefined, tab: number) => string
beforeAll(async () => {
  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, logLevel: 'silent',
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true },
    plugins: [solid({ ssr: true })],
  })
  const { DesktopDiagnostics } = await server.ssrLoadModule('/src/gui-diagnostics.tsx')
  render = (snapshot, tab) => renderToString(() => DesktopDiagnostics({ snapshot, tab, openIssues() {} }))
})
afterAll(async () => { await server?.close() })

test('Desktop prioritizes the comparison and issues before charts, with notes last', () => {
  const snapshot = { ...SNAPSHOT, data_quality: PARTIAL_SNAPSHOT.data_quality,
    auto_fix_comparison: { summary: 'Auto-fix · improved · flagged steps 1 → 0', status: 'improved' as const } }
  const html = render(snapshot, 0)
  let cursor = -1
  for (const marker of ['Before and after', snapshot.auto_fix_comparison.summary, '>Health<', 'class="obs-grid"',
    'Data quality', 'Top issues', 'View issues and evidence', 'class="obs-charts"', '>Notes<']) {
    expect(html.indexOf(marker)).toBeGreaterThan(cursor)
    cursor = html.indexOf(marker)
  }
  expect(html).toContain('obs-verdict obs-tone-success')
  expect(html.match(/<svg\b/g)).toHaveLength(3)
  expect(html.split('Before and after')).toHaveLength(2)
  expect(html.split('Top issues')).toHaveLength(2)
  expect(render(snapshot, 2)).not.toContain('obs-verdict')
})

test('Desktop shows the comparison outcome in text and tone and limits quality warnings to missing evidence', () => {
  for (const [status, tone] of [['regressed', 'danger'], ['inconclusive', 'warning'], ['pending', 'info'], ['unchanged', 'neutral']] as const) {
    const html = render({ ...SNAPSHOT, auto_fix_comparison: { status, summary: 'Retry ' + status } }, 0)
    expect(html).toContain('obs-verdict obs-tone-' + tone)
    expect(html).toContain('Retry ' + status)
  }
  const quality = { source: 'native', basis: 'records', fields: {} }
  for (const capture_complete of [true, null, false]) {
    const html = render({ ...SNAPSHOT, data_quality: { ...quality, capture_complete } }, 0)
    expect(html).not.toContain('obs-verdict')
    expect(html.includes('Data quality')).toBe(capture_complete === false)
  }
  expect(render(undefined, 0)).toContain('Loading session data')
})

test('Desktop Tools, Agents and Context each draw one chart and retain complementary details', () => {
  const snapshot = structuredClone(SNAPSHOT)
  snapshot.context.window_note = 'Window is approximate.'
  const tools = render(snapshot, 1), agents = render(snapshot, 4), context = render(snapshot, 5)
  for (const html of [tools, agents, context]) {
    expect(html.match(/<svg\b/g)).toHaveLength(1)
    expect(html).not.toMatch(/[━▁▂▃▄▅▆▇█]/)
  }
  for (const label of ['Tool calls', 'Tool outcomes', 'Files', 'Skills']) expect(tools).toContain(label)
  expect(agents.split('/obs view agent_swimlane')).toHaveLength(2)
  expect(agents).toContain('obs-agent-name')
  expect(context).not.toContain('Window source:')
  // The accessible SVG description mirrors the one visible caption.
  expect(context.replace(/<desc[^>]*>.*?<\/desc>/g, '').split(snapshot.context.window_note)).toHaveLength(2)
  expect(context).toContain('largest drop')
  expect(context).toContain('Token use')
})
