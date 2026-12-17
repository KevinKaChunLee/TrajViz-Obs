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

/** The bridge's `doctor` document. */
export type DoctorDoc = {
  python: string
  trajviz: { version: string; path: string }
  plugins: { loaded: string[]; error: string | null }
  extras: Record<string, boolean>
  attribution: { available: boolean; reason: string | null }
  llm_env: { available: boolean; ready: boolean; missing: string[]; reason: string | null }
  reference_root: string | null
}

const str = (v: unknown): string => (typeof v === 'string' && v ? v : String(v ?? '?'))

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

/** The extras in the order they are installed (`llm` first, always); one the bridge adds later comes after. */
const EXTRA_ORDER: readonly string[] = ['llm', 'charts', 'app']
const extraRank = (name: string): number => {
  const i = EXTRA_ORDER.indexOf(name)
  return i === -1 ? EXTRA_ORDER.length : i
}

const LABEL_WIDTH = 14
export const doctorRow = (label: string, value: string): string => `  ${label.padEnd(LABEL_WIDTH)}${value}`

/** Keep each host's environment and model defaults separate from the shared bridge report. */
export function doctorText(doc: DoctorDoc, options: { environment?: string; llmMode: string; host?: string }): string {
  const names = Object.keys(doc.extras).sort((a, b) => extraRank(a) - extraRank(b))
  const installed = names.filter(e => doc.extras[e])
  const missing = names.filter(e => !doc.extras[e])
  const optional = missing.filter(name => name === 'charts' || name === 'app')
  const setup = optional.length ? `/obs setup --extras ${optional.join(',')}` : '/obs setup'
  const extras = `${installed.join(', ') || 'none'} installed${missing.length ? `; ${missing.join(', ')} not installed (${setup})` : ''}`
  const plugins = doc.plugins.error !== null ? `error: ${doc.plugins.error}` : doc.plugins.loaded.join(', ') || 'none'
  const attribution = doc.attribution.available ? 'available' : `not available: ${attributionReason(doc.attribution.reason, 'Attribution is not available here.')}`
  const llm = doc.llm_env.ready ? 'ready' : doc.llm_env.available ? `not ready: ${doc.llm_env.missing.join(', ')} unset (names only)` : (doc.llm_env.reason ?? 'not available')
  return [
    'obs doctor',
    ...(options.environment ? [doctorRow('environment', options.environment)] : []),
    doctorRow('python', doc.python),
    doctorRow('trajviz', `${doc.trajviz.version} at ${doc.trajviz.path}`),
    doctorRow('plugins', plugins),
    doctorRow('extras', extras),
    doctorRow('attribution', attribution),
    doctorRow('llm env', llm),
    doctorRow('reference', doc.reference_root ?? 'TRAJVIZ_REFERENCE_ROOT unset'),
    doctorRow('llm mode', options.llmMode),
    ...(options.host ? [doctorRow('host', options.host)] : []),
  ].join('\n')
}
