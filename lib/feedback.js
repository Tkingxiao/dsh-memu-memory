// P7.1: approval changes rehearsal strength; supersede remains a fact relation.
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0
export const FEEDBACK_VERDICTS = Object.freeze(['confirm', 'deny', 'irrelevant'])

export function feedbackAccessFactor(entry) {
  return 1 + Math.min(0.5, count(entry?.accessCount) * 0.05)
    + Math.min(0.3, count(entry?.feedback?.confirm) * 0.05)
    - Math.min(0.6, count(entry?.feedback?.deny) * 0.2)
}

export function applyMemoryFeedback(entry, verdict, reason, at) {
  if (!FEEDBACK_VERDICTS.includes(verdict)) throw new Error('verdict must be confirm, deny or irrelevant')
  if (typeof reason !== 'string' || !reason.trim()) throw new Error('feedback needs a reason grounded in observed feedback')
  const previous = entry.feedback || {}
  const feedback = {
    confirm: count(previous.confirm), deny: count(previous.deny),
    lastAt: at, lastVerdict: verdict, reason: reason.trim().slice(0, 500),
  }
  if (verdict !== 'irrelevant') feedback[verdict] = Math.min(Number.MAX_SAFE_INTEGER, feedback[verdict] + 1)
  entry.feedback = feedback
  if (feedback.deny >= 2) entry.marginalized = true
  // A confirm never silently reverses an earlier marginalization or unpins a row.
  delete entry.recallPenalty
  return feedback
}
