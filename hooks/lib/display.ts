// Pure presentation helpers shared by Claude Code, OpenCode and Pi.
export const UNKNOWN = '—'
const two = (n: number): string => String(n).padStart(2, '0')

/** Local HH:MM:SS, optionally prefixed with the date for session listings. */
export function fmtTime(at: Date, withDate = false): string {
  if (Number.isNaN(at.getTime())) return UNKNOWN
  const date = withDate ? `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ` : ''
  return `${date}${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`
}

export const watchLabel = (on: boolean): string => on ? 'Watch: On' : 'Watch: Off'

/** A duration: `3.1s`, `46s`, `4m05s`, `1h02m`; `—` for null or not finite. */
export function fmtSecs(s: number | null | undefined): string {
  if (typeof s !== 'number' || !Number.isFinite(s) || s < 0) return UNKNOWN
  if (s < 9.95) return `${s.toFixed(1)}s`
  // Round the whole duration first so 59.5 carries into `1m00s`, never `0m60s`.
  const t = Math.round(s)
  if (t < 60) return `${t}s`
  const minutes = Math.floor(t / 60)
  if (minutes < 60) return `${minutes}m${two(t % 60)}s`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h${two(minutes % 60)}m`
  return `${Math.floor(hours / 24)}d${two(hours % 24)}h`
}
