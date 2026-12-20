import { displayText, fmtCompact, fmtTime, UNKNOWN } from '../hooks/lib/display.js'

type Row = Record<string, unknown>
const record = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const quantity = (n: number | null, unit: string) => `${fmtCompact(n)} ${unit}${n === 1 ? '' : 's'}`

function field(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  const text = displayText(value).replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\ud800-\udfff]/gu, '�').replace(/\s+/g, ' ').trim()
  const chars = Array.from(text)
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : text
}

/** OpenCode and DevEco expose the same list metadata. Never load full transcripts
 * for this view or treat a partial usage breakdown as the total. */
export function sessionLine(row: Row, current: string): string {
  const time = record(row.time)
  const stamp = [time.updated, time.created].filter(count).map(value => new Date(value)).find(date => Number.isFinite(date.getTime()))
  const when = stamp ? fmtTime(stamp, true) : UNKNOWN
  const tokens = record(row.tokens), cache = record(tokens.cache)
  const parts = [tokens.input, tokens.output, tokens.reasoning, cache.read, cache.write]
  const total = count(tokens.total) ? tokens.total : parts.every(count) ? parts.reduce((a, b) => a + b, 0) : null
  const files = record(row.summary).files
  const counts = [quantity(count(total) ? total : null, 'token')]
  if (count(files)) counts.push(quantity(files, 'file'))
  const marker = current && row.id === current ? '* ' : '  '
  return `${marker}${field(row.id, 128) || UNKNOWN} · ${when} · ${counts.join(' · ')} · ${field(row.title, 96) || 'Untitled'}`
}
