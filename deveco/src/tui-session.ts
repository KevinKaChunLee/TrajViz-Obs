import { fmtSecs, statusIcon, UNKNOWN } from '../../hooks/lib/display.js'
import type { EmptySnapshot, Snapshot } from '../../types/index.js'
import type { Backend } from './backend.js'
import type { HostClient, HostResponse } from './host.js'

type SessionQuery = { sessionID: string; directory: string }
type RequestOptions = { signal?: AbortSignal; throwOnError?: boolean }
export type TuiSession = {
  get(input: SessionQuery, options: RequestOptions): Promise<HostResponse<Record<string, unknown>>>
  messages(input: SessionQuery, options: RequestOptions): Promise<HostResponse<unknown[]>>
}

/** DevEco's TUI uses flat SDK arguments. The tool uses the legacy path/query shape.
 * Both feed the same captureSession validation and child-session discovery. */
export function terminalClient(session: TuiSession, directory: string): HostClient {
  return { session: {
    get: ({ path, signal, throwOnError }) => session.get({ directory, sessionID: path.id }, { signal, throwOnError }),
    messages: ({ path, signal, throwOnError }) => session.messages({ directory, sessionID: path.id }, { signal, throwOnError }),
  } }
}

const clean = (text: string) => Bun.stripANSI(text).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim()
const clip = (text: string, max: number) => {
  const chars = Array.from(clean(text))
  return chars.length <= max ? chars.join('') : chars.slice(0, max - 1).join('') + '…'
}

/** DialogAlert has no scroller. Leave room for the primary finding and one next action. */
function overview(snap: Snapshot | EmptySnapshot): string {
  if (snap.empty || !snap.counts.assistant_steps) return 'Complete an assistant response in this session, then run /obs.'
  const { counts, context, tokens, tools, timing } = snap
  const issue = snap.issues[0]
  const pct = context.current_pct == null ? UNKNOWN : `${context.window_source === 'default' ? '~' : ''}${+context.current_pct.toFixed(1)}%`
  const step = issue?.steps[0]
  const suggestion = issue?.suggestion || issue?.why
  return [
    `Steps ${counts.assistant_steps} · Elapsed ${fmtSecs(timing.wall_clock_s)} · Context ${pct}`,
    `Tokens ${tokens.total?.toLocaleString('en-US') ?? UNKNOWN} · Tools ${tools.calls} · ${tools.failed ?? UNKNOWN} failed`,
    '',
    issue ? `${statusIcon(issue.kind === 'error' ? 'error' : 'warning')} Top issue${step == null ? '' : ' at step ' + step} · ${clip(issue.title, 86)}` : snap.availability?.issues?.status === 'unavailable' ? '— Issues unavailable' : '✓ No issues flagged.',
    ...(suggestion ? [`Suggestion · ${clip(suggestion, 132)}`] : []),
    '',
    'Next: /obs-dashboard',
  ].join('\n')
}

function patterns(snap: Snapshot): string {
  const findings = snap.patterns?.insights
  const top = findings?.[0]
  if (!top) return 'No clear patterns in the recorded steps yet.'
  return [
    clip(top.title, 86),
    ...(top.steps.length ? [(top.steps.length === 1 ? 'Step ' : 'Steps ') + top.steps.join(', ')] : []),
    clip(top.evidence, 160),
    '',
    'Next · ' + clip(top.action, 160),
    '',
    (findings.length > 1 ? `All ${findings.length} findings` : 'Details') + ' · /obs-dashboard',
  ].join('\n')
}

export type Diagnostic = 'obs' | 'obs-patterns' | 'obs-dashboard' | 'obs-dashboard-stop'

export async function diagnose(backend: Backend, sessionID: string, action: Diagnostic, signal: AbortSignal) {
  if (action === 'obs-dashboard-stop') {
    return await backend.stop(sessionID) ? 'Dashboard stopped.' : 'No TUI dashboard is running for this session.'
  }
  if (action === 'obs-dashboard') {
    const { url } = await backend.dashboard(sessionID, backend.options.dashboardPort, signal)
    return `Open ${url}\n\nUse Load to refresh this session.\nNext: /obs-dashboard-stop`
  }
  const snapshot = await backend.inspect(sessionID, 'snapshot', [], signal) as Snapshot | EmptySnapshot
  if (action === 'obs-patterns' && !snapshot.empty && snapshot.counts.assistant_steps) return patterns(snapshot)
  return overview(snapshot)
}
