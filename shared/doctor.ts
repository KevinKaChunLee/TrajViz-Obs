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

const LABEL_WIDTH = 14
export const doctorRow = (label: string, value: string): string => `  ${label.padEnd(LABEL_WIDTH)}${value}`

/** Only the env model client needs the project's .env file. */
export function doctorArgs(llmMode: string, cwd?: string): string[] {
  return ['doctor', ...(cwd ? ['--cwd', cwd] : []), ...(llmMode === 'env' ? [] : ['--skip-llm-env'])]
}

/** A check can report a cold or stale installation without launching the installer. */
export function doctorUnavailable(options: { host: string; setup?: string; detail?: string }): string {
  return [
    'obs doctor', '', '! Core · Setup needed',
    doctorRow('host', options.host),
    doctorRow('runtime', options.detail ?? 'No compatible runtime found.'),
    'No packages were installed.',
    'Next: ' + (options.setup ?? '/obs setup'),
  ].join('\n')
}

/** Readiness applies to local session analysis. A provider, dashboard and reference data are optional. */
export function doctorText(doc: DoctorDoc, options: {
  environment?: string; llmMode: string; host: string; dashboard?: string; mismatch?: boolean
}): string {
  const broken = options.mismatch || doc.plugins.error !== null
  const plugins = doc.plugins.error !== null ? `error · ${doc.plugins.error}` : doc.plugins.loaded.join(', ') || 'none'
  const extras = ['llm', 'charts', 'app', ...Object.keys(doc.extras).filter(name => !['llm', 'charts', 'app'].includes(name))]
  const installed = extras.filter(name => doc.extras[name])
  const env = doc.llm_env
  const envStatus = env.ready ? 'ready' : env.reason || (env.missing.length ? `Set ${env.missing.join(', ')}` : 'Check provider settings.')
  return [
    'obs doctor', '', broken ? '× Core · Needs attention' : 'Core · ✓ Ready',
    doctorRow('host', options.host),
    doctorRow('python', doc.python),
    doctorRow('trajviz', `${doc.trajviz.version} at ${doc.trajviz.path}`),
    ...(options.environment ? [doctorRow('environment', options.environment)] : []),
    doctorRow('plugins', plugins),
    ...(options.mismatch ? [doctorRow('repair', 'The cached version changed. Run /obs setup.')] : []),
    '', 'Optional',
    doctorRow('llm mode', options.llmMode),
    ...(options.llmMode.startsWith('env') ? [doctorRow('llm env', envStatus)] : []),
    doctorRow('dashboard', doc.extras.app ? 'Installed' : `On demand · ${options.dashboard ?? '/obs dashboard'}`),
    doctorRow('extras', installed.length ? installed.join(', ') : 'none'),
    doctorRow('attribution', doc.attribution.available ? 'available' : 'Reference diagnosis is off'),
    ...(doc.reference_root ? [doctorRow('reference', doc.reference_root)] : []),
  ].join('\n')
}
