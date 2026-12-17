import type { EngineInterface, RenderElement, RenderInput } from 'claude-code'
import { displayText } from '../lib/format'

// Keep the preview only for this dialog's lifetime. In particular, the approval
// token stays with the command that requested the dialog, never in UI state.
type Question = { id: string; message: string; action: string; accepted?: boolean }
let pending: Question | undefined
// A previously opened id can reuse a cached rendering and its old buttons.
let sequence = 0

/** Return undefined where a native pane cannot be shown, false on dismissal. */
export async function confirmAction($: EngineInterface, message: string, action: string, full = false): Promise<boolean | undefined> {
  if (pending) return false
  const question: Question = { id: `obs-confirm-${++sequence}`, message: displayText(message), action }
  pending = question
  try {
    const result = await $.ui.open({
      id: question.id, title: 'Review', focus: true, closeOnEscape: true, holdToasts: true,
      columns: 68, rows: 16, wait: true, ...(full ? { placement: 'full' as const } : {}),
    })
    if (!result.isPlaced) return undefined
    return question.accepted === true && result.origin?.kind === 'plugin' && result.value === true
  } catch {
    return undefined
  } finally {
    pending = undefined
  }
}

export function renderConfirmation($: EngineInterface, e: RenderInput<'Pane'>): RenderElement {
  const { Box, Text, Button } = $.ui.resolve(e)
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
  return <Box flexDirection="column" gap={1}>
    <Text wrap="wrap">{question.message}</Text>
    <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
      <Button key="accept" hotkey="y" autoFocus variant="primary" label={question.action} onPress={() => answer(true)} />
      <Button key="cancel" hotkey="n" label="Cancel" onPress={() => answer(false)} />
    </Box>
    <Text dimColor>Enter or y to confirm · Esc or n to cancel</Text>
  </Box>
}
