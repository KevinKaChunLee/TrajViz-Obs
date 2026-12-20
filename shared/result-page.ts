import { parseArgs, quoteArgument, tokenize } from '../hooks/lib/args.js'

export const PAGED_COMMANDS = ['view', 'issues', 'health', 'patterns', 'agents', 'context', 'timeline']
type ResultPage = { label: string; previous?: string; next?: string }
export type Page = { unit: string; offset: number; count: number; total: number }
export type PageRequest = { args: string; back?: PageRequest }

/** Keep visited offsets only for the lifetime of this result. With clipped
 * pages, subtracting the requested limit can jump over a page on the way back. */
export function resultNavigation(args: string, data: unknown, back?: PageRequest) {
  const page = resultPage(args, data)
  return page && {
    label: page.label,
    previous: page.previous ? back ?? { args: page.previous } : undefined,
    next: page.next ? { args: page.next, back: { args, back } } : undefined,
  }
}

/** Keep the command and its session selector intact. A clipped page may contain
 * fewer rows than requested, and grouped sparklines page by line, not point. */
export function resultPage(args: string, data: unknown): ResultPage | undefined {
  if (!data || typeof data !== 'object' || !('rows_total' in data)) return
  const { sub, flags } = parseArgs(args)
  if (!PAGED_COMMANDS.includes(sub)) return
  const limit = Number(flags.limit ?? 25), offset = Number(flags.offset ?? 0)
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500) return
  const { page, inline } = data as { page?: Page; inline?: { data?: unknown } }
  if (!page && inline?.data !== undefined) return // the bridge supplied the entire JSON document
  if (page && (page.offset !== offset || !['lines', 'rows'].includes(page.unit))) return
  const total = page ? page.total : data.rows_total
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) return
  const unit = sub === 'patterns' && flags.json === undefined ? 'Findings' : page?.unit === 'lines' ? 'Lines' : 'Rows'
  if (!total) return { label: 'No ' + unit.toLowerCase() }
  const remaining = Math.max(0, total - offset)
  const count = page ? page.count : Math.min(limit, remaining)
  if (!Number.isInteger(count) || count < 0 || count > Math.min(limit, remaining)) return
  const tokens = tokenize(args).filter((token, i, all) =>
    !/^-{1,2}offset(?:=|$)/.test(token) && !/^-{1,2}offset$/.test(all[i - 1] ?? ''))
  const command = tokens.map(token => !token || /[\s"'\\]/.test(token) ? quoteArgument(token) : token).join(' ')
  const at = (value: number) => `${command} --offset ${value}`
  return {
    label: count ? `${unit} ${offset + 1}–${offset + count} of ${total}` : `No ${unit.toLowerCase()} at this offset · ${total} total`,
    ...(offset ? { previous: at(Math.max(0, Math.min(offset, total) - limit)) } : {}),
    ...(count && count < remaining ? { next: at(offset + count) } : {}),
  }
}
