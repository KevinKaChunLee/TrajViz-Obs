import manifest from '../package.json' with { type: 'json' }
import type { LocalUpdatePlan, LocalUpdateResult } from './shared/local-update.js'
import { safeText } from './tui-model.js'

export const display = (value: string): string => safeText(value)
  .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
  .replace(/([a-z][a-z0-9+.-]*:\/\/[^?#\s]+)\?[^#\s]*/gi, '$1?[redacted]')
export const clean = (value: string): string => display(value).replace(/\n/g, ' ')

export function localSummary(result: LocalUpdateResult, status?: { version: string; loadedAt: number }) {
  const expected = result.installedVersion ?? result.plan?.currentVersion
  const matching = expected !== undefined && manifest.version === expected && status?.version === expected
  const loaded = matching ? '' : status?.version === manifest.version
    ? `Loaded UI and server: ${manifest.version}\n`
    : `Loaded UI: ${manifest.version} · server: ${status ? clean(status.version) : '—'}\n`
  const sameVersionReceipt = result.finishedAt !== undefined && (result.previousVersion === undefined || result.previousVersion === expected)
  const verified = matching && !sameVersionReceipt
  const serverAfterBuild = result.finishedAt !== undefined && status !== undefined && status.loadedAt >= result.finishedAt
  const guidance: string[] = []
  if (result.state === 'available') {
    guidance.push('Run /obs update to review and apply this revision.')
  } else if (verified) {
    guidance.push('The loaded UI and server match the checked version.')
  } else if (sameVersionReceipt && matching && serverAfterBuild && !result.restartRequired) {
    guidance.push('The server started after the recorded build.', 'Reopen the interface if you still see earlier behavior.')
  } else if (expected && (result.state === 'current' || result.state === 'updated')) {
    guidance.push(
      sameVersionReceipt && matching
        ? 'Both builds have the same version. Activation is unverified.'
        : 'The UI and server have not both confirmed the installed version.',
      'If the old version is still active, follow these steps.',
      '1. Finish tasks and restart the connected server.',
      '   Use its matching CLI and original launch environment.',
      '2. Reopen the terminal or Desktop.',
      result.state === 'updated' ? '3. Verify activation again.' : '3. Run /obs update --check.',
    )
  }
  return { state: result.state,
    text: loaded + [display(result.text), ...guidance].join('\n'),
    ...(!verified && result.restartRequired ? { restartRequired: true as const } : {}),
  }
}

export function localQuestion(plan: LocalUpdatePlan, server: string, directory: string) {
  const transport = plan.effectiveRemote && plan.effectiveRemote !== plan.remote ? `\nTransport: ${clean(plan.effectiveRemote)}` : ''
  return {
    title: 'Update TrajViz Obs?',
    message: `Server: ${server}\nProject: ${clean(directory)}\nCheckout: ${clean(plan.root)}\nBranch: ${clean(plan.branch)}\nRemote: ${clean(plan.remote)}${transport}\nRevision: ${clean(plan.current).slice(0, 12)} → ${clean(plan.available).slice(0, 12)}\nVersion: ${clean(plan.currentVersion)}${plan.currentVersion === plan.availableVersion ? '' : ' → ' + clean(plan.availableVersion)}\n\n${plan.steps.map((step, index) => `${index + 1}. ${clean(step)}`).join('\n')}\n\nShared files and built plugins will change for all clients of this checkout.\nSettings and telemetry preferences stay in place.\nOpenCode may reload during the build. Wait for it to finish before restarting.`,
  }
}
