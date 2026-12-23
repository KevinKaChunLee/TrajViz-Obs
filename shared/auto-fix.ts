/** Read a structured auto-fix brief. Never parse display text for the worker prompt. */
const AUTO_FIX_CAP = 8

export function autoFixBrief(doc: Record<string, unknown>) {
  const { prompt, text, issues } = doc
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 24_000) return
  if (!Array.isArray(issues) || issues.length < 1 || issues.length > AUTO_FIX_CAP) return
  for (const issue of issues) {
    if (!issue || typeof issue !== 'object') return
    const row = issue as Record<string, unknown>
    if (typeof row.id !== 'number' || !Number.isSafeInteger(row.id) || row.id < 1) return
    if (typeof row.title !== 'string' || !row.title.trim()) return
  }
  return {
    prompt,
    text: typeof text === 'string' && text.trim() ? text : 'Auto-fix brief ready',
    issues: issues as { id: number; title: string }[],
  }
}
