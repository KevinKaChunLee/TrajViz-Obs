import type { EngineInterface, RenderElement, RenderInput } from 'claude-code'
import { CANCELLED, displayText } from '../lib/display'

type Question = { id: string; message: string; action: string; accepted?: boolean; update?: boolean }
let pending: Question | undefined
// A previously opened id can reuse a cached rendering and its old buttons.
let sequence = 0

/** Cancel has focus on open. Tab advances to the adjacent action. */
export function confirmKeys(action: string): string {
  const verb = action === 'Update' ? 'update' : 'run'
  return `y or Tab then Enter to ${verb} · Esc/n cancel`
}

/** Return undefined where a native pane cannot be shown, false on dismissal. */
export async function confirmAction($: EngineInterface, message: string, action: string, full = false): Promise<boolean | undefined> {
  return review($, { id: `obs-confirm-${++sequence}`, message: displayText(message), action }, full)
}

/** An update changes installed files. Require a deliberate choice, with Cancel focused. */
export async function confirmUpdate($: EngineInterface, message: string, full = false): Promise<boolean> {
  const question = { id: `obs-confirm-${++sequence}`, message: displayText(message), action: 'Update', update: true }
  const approved = await review($, question, full)
  if (approved !== undefined) return approved
  // A remote surface may have a native question dialog but no local pane.
  return confirmChoice($, question.message, question.action)
}

// Use the same feedback when the host only supports a native question.
export async function confirmChoice($: EngineInterface, message: string, action: string): Promise<boolean> {
  try {
    if (await $.ui.ask(message, ['Cancel', action]) === action) return true
    $.ui.toast(CANCELLED)
  } catch { /* No question surface. Leave the action unapproved. */ }
  return false
}

async function review($: EngineInterface, question: Question, full: boolean): Promise<boolean | undefined> {
  if (pending) return false
  pending = question
  try {
    const result = await $.ui.open({
      id: question.id, title: 'Review', focus: true, closeOnEscape: true, holdToasts: true,
      columns: 68, rows: 16, wait: true, ...(full ? { placement: 'full' as const } : {}),
    })
    if (pending !== question) return false
    if (!result.isPlaced) return undefined
    const approved = question.accepted === true && result.origin?.kind === 'plugin' && result.value === true
    if (!approved) $.ui.toast(CANCELLED)
    return approved
  } catch {
    return question.update ? false : undefined
  } finally {
    if (pending === question) pending = undefined
  }
}

/** A session switch ends a pending consent request. */
export async function dismissReview($: EngineInterface): Promise<void> {
  const question = pending
  if (!question) return
  pending = undefined
  question.accepted = false
  $.ui.invalidate('ui.render')
  await $.ui.close({ id: question.id, value: false }).catch(() => {})
}

export function renderConfirmation($: EngineInterface, e: RenderInput<'Pane'>): RenderElement {
  const els = $.ui.resolve(e)
  const { Box, Text, Button } = els
  const question = pending
  if (!question || e.requestId !== question.id) return <Text dimColor>This request has ended.</Text>
  const answer = async (accept: boolean) => {
    if (pending !== question || question.accepted !== undefined) return
    question.accepted = accept
    try {
      await $.ui.close({ id: question.id, value: accept })
    } catch {
      question.accepted = undefined
    }
  }
  // Enter must be harmless when a review opens, including paid model calls.
  return <Box flexDirection="column" gap={1}>
    <Text wrap="wrap">{question.message}</Text>
    <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
      <Button key="cancel" hotkey="n" autoFocus label="Cancel" onPress={() => answer(false)} />
      <Button key="accept" hotkey="y" label={question.action} onPress={() => answer(true)} />
    </Box>
    <Text dimColor>{confirmKeys(question.action)}</Text>
  </Box>
}
