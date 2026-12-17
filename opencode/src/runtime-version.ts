// Keep all adapters on the same environment contract as bridge/bootstrap.py.
export const ENV_REVISION = 7
export const DEFAULT_SOURCE = 'agent-trajviz==0.7.1'
export const VERSION_PROBE = 'import agent_trajviz; print(agent_trajviz.__version__)'

// Claude Code may persist a manifest default as a user option. Migrate only
// exact former defaults. New manifests use a blank field to follow the plugin.
const OLD_DEFAULTS = [
  'agent-trajviz>=0.2.0,<0.3', 'agent-trajviz==0.3.1', 'agent-trajviz==0.4.1',
  'agent-trajviz==0.4.2', 'agent-trajviz==0.5.0', 'agent-trajviz==0.5.1', 'agent-trajviz==0.7.1',
]

export function configuredSource(value: unknown): string {
  const source = typeof value === 'string' ? value.trim() : ''
  return !source || OLD_DEFAULTS.includes(source) ? DEFAULT_SOURCE : source
}

/** The bridge supports 0.7.1 through the end of the 0.7 series. */
export function runtimeMatches(source: string, version: unknown): boolean {
  if (typeof version !== 'string' || !/^0\.7\.[1-9]\d*(?:\.post\d+)?(?:\+[a-z0-9]+(?:[._-][a-z0-9]+)*)?$/i.test(version)) return false
  const pin = /^agent[-_.]trajviz(?:\[[^\]]*\])?\s*==\s*(\d+\.\d+\.\d+)$/i.exec(source)
  return !pin || version.split('+')[0] === pin[1]
}
