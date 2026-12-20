import type { EngineInterface } from 'claude-code'
import { fmtSecs } from './format'

let sequence = 0

/** Each command owns its line. A slow completion must never clear another
 * action's feedback or bring its own expired message back after cleanup. */
export function progressLine($: EngineInterface, scope: string) {
  const bar = { place: 'bar', key: `obs-${scope}-${++sequence}`, timeoutMs: 60_000 } as const
  const started = $.clock.now().catch(() => undefined)
  let active = true, text = '', elapsed = ''
  const draw = () => { if (active && text) $.ui.toast('⏳ ' + text + elapsed, bar) }
  const tick = $.clock.every(30_000, () => {
    void Promise.all([started, $.clock.now()]).then(([start, now]) => {
      if (start !== undefined) elapsed = ` · ${fmtSecs((now - start) / 1000)} elapsed`
      draw()
    }).catch(() => {})
  })
  return {
    show(value: string) { text = value; draw() },
    stop() {
      if (!active) return
      active = false
      tick.cancel()
      $.ui.toast(undefined, bar)
    },
  }
}

/** Static action labels only. Never publish arguments, paths or approval tokens. */
export async function withActionProgress<T>($: EngineInterface, label: string | undefined, work: () => Promise<T>): Promise<T> {
  if (!label) return work()
  const line = progressLine($, 'action')
  try {
    line.show(label)
    return await work()
  } finally { line.stop() }
}
