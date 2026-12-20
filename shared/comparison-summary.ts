import { displayText, statusIcon } from '../hooks/lib/display.js'

/** The bridge formats the six measured deltas together, including rounding
 * safeguards and unknown values. Keep all lines and normalize old verdicts. */
export function comparisonSummary(comparison: { summary: string; status?: string }): string {
  const text = displayText(comparison.summary)
  const icon = statusIcon(comparison.status ?? '')
  return icon ? icon + ' ' + text.replace(/^(?:✓|!|⚠|×|⏳) +/, '') : text
}
