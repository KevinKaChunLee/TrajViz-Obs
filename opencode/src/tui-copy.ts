import { canReopen, fixCopyAction, modelCopyAction, safeText } from './tui-model.js'

type Result = { args: string; text: string; data?: unknown; pending?: boolean; url?: string }

/** Both terminal hosts copy through OSC 52. Never fall back to hidden JSON,
 * a private retry, or an unreviewed approval command. */
export function terminalCopyAction(job: Result | undefined) {
  if (!job || job.pending) return
  const { url, text } = job
  if (url && text.includes(url) && safeText(url) === url &&
      /^https?:\/\/[^\s\u202a-\u202e\u2066-\u2069]+$/i.test(url) && URL.canParse(url))
    return { label: 'c Copy URL', value: url }
  const model = modelCopyAction(job)
  if (model) return { label: model.label === 'Labels command' ? 'c Copy labels command' : 'c Copy', value: model.value }
  const fix = fixCopyAction({ ...job, pending: false })
  if (fix) return { label: 'c Copy ' + fix.label.toLowerCase(), value: fix.value }
  if (canReopen(job.args, job.data) && text.trim()) return { label: 'c Copy', value: safeText(text) }
}
