import { DEFAULT_SOURCE, ENV_REVISION, VERSION_PROBE } from '../../opencode/src/runtime-version'
import type { EnvState } from '../lib/python'

const version = DEFAULT_SOURCE.split('==')[1]!

export function runtimeState(python: string, overrides: Partial<EnvState> = {}): EnvState {
  return { revision: ENV_REVISION, python, trajviz: version, extras: ['llm', 'charts', 'zstd'], source: DEFAULT_SOURCE, createdAt: 1, ...overrides }
}

export const isRuntimeProbe = (argv: readonly string[]) => argv[1] === '-I' && argv[2] === '-c' && argv[3] === VERSION_PROBE
export const runtimeReply = { exitCode: 0, stdout: version + '\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
