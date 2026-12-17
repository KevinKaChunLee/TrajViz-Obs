/** Include the complete UTF-8 response envelope in the model tool's 64 KiB budget. */
export const TOOL_BYTES = 65_536

/** Return the largest prefix of whole rows that fits, or let the host point to the saved file. */
export function toolPage(data: unknown, total: number, limit: number, render: (rows: unknown[]) => string): string | undefined {
  if (!Array.isArray(data) || (!data.length && total > 0)) return
  const encoder = new TextEncoder()
  const page = (count: number) => render(data.slice(0, count))
  let high = Math.min(data.length, limit)
  const text = page(high)
  if (encoder.encode(text).length <= TOOL_BYTES) return text
  let low = 0
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2)
    if (encoder.encode(page(mid)).length <= TOOL_BYTES) low = mid
    else high = mid
  }
  return low ? page(low) : undefined
}
