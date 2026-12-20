import { createEffect, createMemo, createSignal, onCleanup } from 'solid-js'
import { duration } from './tui-model.js'

/** Show elapsed time only while a request is visible. Phase changes don't reset the clock. */
export function elapsedLabel(started: () => number | undefined, animate = false) {
  const active = createMemo(started)
  const [label, setLabel] = createSignal('')
  createEffect(() => {
    const start = active()
    if (start === undefined) { setLabel(''); return }
    const frames = animate && process.env.TERM !== 'dumb' ? '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏' : ''
    let timer: ReturnType<typeof setTimeout>
    const tick = () => {
      const ms = performance.now() - start
      const seconds = Math.floor(ms / 1000)
      const frame = frames && ms >= 250 ? ' ' + frames[Math.floor(ms / 250) % frames.length] : ''
      setLabel(frame + (seconds > 0 ? ' · ' + duration(seconds) : ''))
      timer = setTimeout(tick, frames ? 250 : 1000)
    }
    tick()
    onCleanup(() => clearTimeout(timer))
  })
  return label
}
