/**
 * Pure pairing checker for the live-turns host check.
 * `replies` are in arrival order: [{ quote, text }, ...].
 * If the model did not follow the 甲/乙 instruction we report inconclusive instead of
 * manufacturing a failure; a valid pair whose quote target is swapped is a failure.
 */
export function evaluateTurnPairing({ firstId, secondId, replies }) {
  if (!Array.isArray(replies) || replies.length < 2) {
    return { status: 'fail', detail: `expected two replies, got ${Array.isArray(replies) ? replies.length : 0}` }
  }
  const first = replies[0] ?? {}
  const second = replies[1] ?? {}
  const a = String(first.text ?? '')
  const b = String(second.text ?? '')
  if (!a.includes('甲') || a.includes('乙') || !b.includes('乙') || b.includes('甲')) {
    return { status: 'inconclusive', detail: 'model text did not follow the 甲-then-乙 instruction; pairing cannot be judged' }
  }
  const label = (quote) => quote === String(firstId) ? 'first' : quote === String(secondId) ? 'second' : quote ? 'other' : 'none'
  if (String(first.quote ?? '') !== String(firstId) || String(second.quote ?? '') !== String(secondId)) {
    return { status: 'fail', detail: `quote pairing mismatch: text甲→${label(first.quote)}, text乙→${label(second.quote)}` }
  }
  return { status: 'pass', detail: 'two sequential replies; pairing=甲→first,乙→second; quotes=first,second' }
}
