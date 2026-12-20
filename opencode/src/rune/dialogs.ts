import ui from '@opencode/ui'
import { tableBlocks, displayWidth } from '../shared/terminal-tables.js'
import { safeText } from '../tui-model.js'

const plain = (text: string) => ui.text(text, { size: 13, mono: true, wrap: true, selectable: true, w: 'full' })

/** Native tables have single-line cells. Use wrapping rows for long commands and evidence. */
export function resultBody(sub: string, text: string): UiNode[] {
  if (sub === 'analyze' || sub === 'fixes') return [ui.markdown({ source: text, selectable: true })]
  if (!/^\s*\|\s*:?-{3,}/m.test(text)) return [plain(text)]
  return tableBlocks(text).flatMap(block => {
    if (block.kind !== 'table') return [plain(block.text)]
    const { headers, rows } = block
    if (!rows.length) return [plain('No rows.')]
    const widths = headers.map((h, i) => rows.reduce((n, row) => Math.max(n, displayWidth(row[i]!)), displayWidth(h)) * 8 + 24)
    if (widths.reduce((sum, w) => sum + w, 0) <= 635 && rows.length <= 2000) {
      return [ui.table({
        w: 'full', columns: headers.map((title, i) => ({ key: String(i), title, width: widths[i] })),
        rows: rows.map((row, i) => ({ id: String(i), ...row })),
      })]
    }
    return rows.map(row => ui.col({ w: 'full', gap: 5, fill: 'surface-1', pad: 10, radius: 8 },
      row.map((value, i) => ui.text(headers[i] + ' · ' + value, {
        w: 'full', wrap: true, selectable: true, size: 13, weight: i ? undefined : 'semibold',
      }))))
  })
}

// The built-in confirmation focuses the affirmative action. Require deliberate
// selection for writes and paid calls, and revoke approval when the route changes.
export function registerReview(ctx: WindowContext) {
  const dialog = ctx.GetService('Dialog')
  let pending: { title: string; body: string; label: string; finish(approved: boolean): void } | undefined
  ctx.AddDialog({
    id: 'review', title: 'TrajViz Obs', size: 'tall',
    onDismiss: () => pending?.finish(false),
    render: () => {
      if (!pending) return null
      const { title, body, label, finish } = pending
      return ui.col({ w: 'full', pad: 16, gap: 14 }, [
        ui.text(title, { size: 16, weight: 'semibold', wrap: true }),
        ui.col({ w: 'full', minH: 0, scrollY: true, shrink: true }, [plain(body)]),
        ui.row({ gap: 8 }, [
          ui.button({ text: 'Cancel', autofocus: true, onPress: () => finish(false) }),
          ui.button({ text: label, variant: 'primary', onPress: () => finish(true) }),
        ]),
      ])
    },
  })
  return (signal: AbortSignal, title: string, body: string, label: string) => new Promise<boolean>(resolve => {
    if (signal.aborted || pending || dialog.AnyOpen()) { resolve(false); return }
    const cancel = () => finish(false)
    function finish(approved: boolean) {
      if (pending?.finish !== finish) return
      pending = undefined
      signal.removeEventListener('abort', cancel)
      if (dialog.IsOpen('review')) dialog.Close()
      resolve(approved && !signal.aborted)
    }
    pending = { title, body: safeText(body), label, finish }
    signal.addEventListener('abort', cancel, { once: true })
    dialog.Open('review')
  })
}
