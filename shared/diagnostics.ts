/** A capability row, as `agent_trajviz.attribution.diagnose` gives it. */
type CapabilityScore = { capability: string; assessed: boolean; blamed: boolean; weight: number; tier: string | null; top_error: string | null }

/** Reference diagnosis fields used by the native text formatter. */
type ReferenceAttributionDoc = {
  available: boolean
  reason: string | null
  mode: string
  agent?: string | null
  instance_id?: string | null
  blame_status?: string | null
  primary?: { capability?: unknown; error_type?: unknown } | string | null
  scorecard?: CapabilityScore[]
  faults?: { capability?: unknown; error_type?: unknown; confidence?: unknown }[]
  notes?: string[]
}

type TrajectoryAttributionDoc = { available?: boolean; mode: 'trajectory_only'; text: string }
export type AttributionDoc = ReferenceAttributionDoc | TrajectoryAttributionDoc

function isTrajectoryAttribution(doc: AttributionDoc): doc is TrajectoryAttributionDoc {
  return doc.mode === 'trajectory_only' && 'text' in doc && typeof doc.text === 'string'
}

const str = (v: unknown): string => v == null || v === '' ? '—' : String(v)

/** Keep upstream dependency names and installation commands out of attribution availability rows. */
function attributionReason(reason: string | null, fallback: string): string {
  return reason && !/(?<![\w/\\.-])decaf(?:[-_]attribution)?(?![\w/\\-]|\.[\w])/i.test(reason) ? reason : fallback
}

/**
 * Reference-free inspection supplies its own bounded text. Reference diagnosis
 * draws availability, verdict, primary failure, capabilities, faults and notes.
 */
export function attributionText(doc: AttributionDoc): string {
  if (isTrajectoryAttribution(doc)) return doc.text
  if (!doc.available) return attributionReason(doc.reason, 'Attribution is not available here.')
  const who = doc.agent || doc.instance_id ? ` of ${str(doc.agent)}/${str(doc.instance_id)}` : ''
  const lines = [`Attribution (${doc.mode})${who}: ${doc.blame_status ?? 'no verdict'}`]
  if (typeof doc.primary === 'string') lines.push(`Primary failure: ${doc.primary}`)
  else if (doc.primary) lines.push(`Primary failure: ${str(doc.primary.capability)} · ${str(doc.primary.error_type)}`)
  if (doc.scorecard) {
    const blamed = doc.scorecard.filter(s => s.blamed).map(s => `${s.capability} (weight ${s.weight}${s.tier ? `, ${s.tier}` : ''})`)
    lines.push(`Blamed capabilities: ${blamed.length ? blamed.join(', ') : 'none'}`)
  }
  if (doc.faults?.length) lines.push('Faults:', ...doc.faults.map(f => `- ${str(f.capability)} · ${str(f.error_type)} (confidence ${str(f.confidence)})`))
  if (doc.notes?.length) lines.push('Notes:', ...doc.notes.map(n => `- ${n.replace(/(?<![\w/\\.-])decaf(?![\w/\\-]|\.[\w])/gi, 'attribution')}`))
  return lines.join('\n')
}
