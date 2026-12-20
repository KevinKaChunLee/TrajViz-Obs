const CONFIGURATION: Record<string, string> = {
  disabled: 'Off',
  missing_endpoint: 'Endpoint missing',
  invalid_endpoint: 'Endpoint invalid',
  invalid_token: 'Credential invalid',
  invalid_state_directory: 'State directory invalid',
  ready: 'On',
}

const FAILURE: Record<string, string> = {
  network: 'Network unavailable',
  connection_refused: 'Collector refused the connection',
  throttled: 'Collector throttled delivery',
  collector_unavailable: 'Collector unavailable',
  authentication: 'Collector rejected the credential',
  endpoint: 'Collector endpoint rejected delivery',
  payload_rejected: 'Collector rejected events',
}

export const DELIVERY_STATUS_UNAVAILABLE = 'Usage telemetry · Local delivery status unavailable.'
export const DESTINATION_STATUS_UNAVAILABLE = 'Telemetry destination · Local configuration unavailable.'

const DESTINATION_SOURCE: Record<string, string> = {
  saved: 'saved', launch: 'launch environment', default: 'local default',
}

const DESTINATION_ERROR: Record<string, string> = {
  invalid_endpoint: 'Use an HTTPS collector URL such as https://telemetry.example.com. Plain HTTP is only supported for loopback.',
  missing_token: 'Set TRAJVIZ_OBS_TELEMETRY_TOKEN in the host launch environment before binding it.',
  invalid_token: 'The token in the host launch environment is invalid.',
  token_endpoint_mismatch: 'The launch token does not match this collector. Check TRAJVIZ_OBS_TELEMETRY_URL or save the destination without --use-launch-token.',
  invalid_arguments: 'Check the command form in /obs help.',
}

const label = (choices: Record<string, string>, value: unknown): string | undefined =>
  typeof value === 'string' && Object.hasOwn(choices, value) ? choices[value] : undefined
const count = (value: unknown): string | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : undefined
const timestamp = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(value)) return undefined
  const time = Date.parse(value)
  if (Number.isFinite(time)) return new Date(time).toISOString().replace('.000Z', 'Z')
}

/** Show the effective destination only for the explicit destination command. */
export function destinationStatusText(value: unknown, operation: 'read' | 'set' | 'reset'): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return DESTINATION_STATUS_UNAVAILABLE
  const status = value as Record<string, unknown>
  const error = status.adapter === 'opencode' && status.destination_error === 'token_endpoint_mismatch'
    ? 'OpenCode uses its launch token only for the exact collector in TRAJVIZ_OBS_TELEMETRY_URL. Set the server’s launch URL or save this destination without --use-launch-token.'
    : label(DESTINATION_ERROR, status.destination_error)
  if (error) return `Telemetry destination · Could not save. ${error}`
  if (status.destination_source === 'invalid') return 'Telemetry destination · Invalid configuration. Set a valid collector URL or run /obs telemetry_destination default.'
  const source = label(DESTINATION_SOURCE, status.destination_source)
  const destination = status.destination
  // The helper validates the URL. Keep raw credentials, arbitrary text and controls out of command results even on a bad reply.
  if (!source || typeof destination !== 'string' || destination.length > 2048
      || !/^https?:\/\/(?:[\w.-]+|\[[\w:.-]+(?:%25[\w.-]+)?\])(?::\d+)?\/v1\/events$/i.test(destination)) return DESTINATION_STATUS_UNAVAILABLE
  const lines = [`Telemetry destination · ${destination} (${source})`]
  if (status.credential_invalid === true || status.configuration === 'invalid_token') {
    lines.push(status.adapter === 'opencode'
      ? 'Collector credential · Invalid. Run /obs telemetry_destination default to restore the server’s launch destination, or set its launch URL and token and restart the server.'
      : 'Collector credential · Invalid. Check the launch token, then run /obs telemetry_destination URL --use-launch-token.')
  } else if (typeof status.credential_configured === 'boolean') {
    lines.push(`Collector credential · ${status.credential_configured ? 'Configured' : 'Not configured'}`)
  }
  if (operation !== 'read') lines.push(`Destination ${operation === 'reset' ? 'reset' : 'saved'}. Usage telemetry consent is unchanged.`)
  return lines.join('\n')
}

/** Never include custom URLs here. OpenCode 1 Desktop sends the status through chat. */
function destinationLine(status: Record<string, unknown>): string {
  if (status.destination_source === 'default') return 'Destination · Local default (127.0.0.1:8765 — no external server)'
  if (status.destination_source === 'invalid') return 'Destination · Invalid URL. Check /obs telemetry_destination in the terminal.'
  const source = label(DESTINATION_SOURCE, status.destination_source)
  const kind = status.destination_scope === 'loopback' ? 'Local collector'
    : status.destination_scope === 'remote' ? 'Remote HTTPS collector' : 'Custom collector'
  return `Destination · ${source ? kind + ' (' + source + ')' : 'Unknown'} · /obs telemetry_destination shows its URL`
}

/** Render only known states, counts and UTC timestamps from the local helper. */
export function deliveryStatusText(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return DELIVERY_STATUS_UNAVAILABLE
  const status = value as Record<string, unknown>
  const configuration = label(CONFIGURATION, status.configuration)
  if (!configuration) return DELIVERY_STATUS_UNAVAILABLE
  const paused = status.configuration === 'disabled'
  const toggle = paused ? ' · Uploads paused · /obs enable_telemetry to resume'
    : status.configuration === 'ready' ? ' · /obs disable_telemetry to stop' : ''
  const lines = [`Usage telemetry · ${configuration}${toggle}`, destinationLine(status),
    'Fields · UTC day, agent, UI, versions, feature, outcome, duration range, IDs',
    'Random IDs for installs and events. No prompts, paths or command arguments.']
  if (status.configuration === 'invalid_token' || status.credential_invalid === true) {
    lines.push('Collector credential · Invalid')
  } else if (typeof status.credential_configured === 'boolean') {
    lines.push(`Collector credential · ${status.credential_configured ? 'Configured' : 'Not configured'}`)
  }
  const queued = count(status.queued), capacity = count(status.queue_capacity)
  if (queued !== undefined) lines.push(`Queued events · ${queued}${capacity === undefined ? '' : ` / ${capacity}`}`)
  else if (status.queue_state === 'unavailable') lines.push('Local queue · Unavailable')
  const success = timestamp(status.last_success_at)
  if (status.queue_state === 'present' || status.queue_state === 'absent') lines.push(`Last successful upload · ${success ?? 'None recorded'}`)
  const failure = label(FAILURE, status.last_failure)
  const when = timestamp(status.last_failure_at)
  // A recovered collector should not still look offline after the next successful upload.
  if (failure && !(success && when && Date.parse(success) > Date.parse(when))) {
    const local = status.destination_source === 'default' || status.destination_scope === 'loopback'
    const detail = local && status.last_failure === 'connection_refused' ? 'Local collector not running (events stay local)'
      : local && status.last_failure === 'network' ? 'Local collector unreachable (events stay local)' : failure
    const code = status.last_http_status
    const http = typeof code === 'number' && Number.isInteger(code) && code >= 100 && code <= 599 ? ` (HTTP ${code})` : ''
    lines.push(`Last delivery failure · ${detail}${http}${when ? ` · ${when}` : ''}`)
  }
  const retry = timestamp(status.retry_at)
  if (retry && status.configuration === 'ready') lines.push(`Retry eligible from · ${retry}`)
  const counts = [
    ['Dropped from full queue', count(status.dropped)],
    ['Expired', count(status.expired)],
    ['Rejected', count(status.rejected)],
  ]
  const totals = counts.filter(([, total]) => total !== undefined)
  if (totals.some(([, total]) => total !== '0')) lines.push(totals.map(([name, total]) => `${name} · ${total}`).join(' · '))
  return lines.join('\n')
}
