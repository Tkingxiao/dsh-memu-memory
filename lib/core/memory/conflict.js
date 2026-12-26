import { similarityDetail } from '../retrieval/text-similarity.js'
import { longestSharedToken, negationPolarity, polarityAt } from '../retrieval/text-retrieval.js'
import { effectiveEntryContext, sameFactContext } from '../semantics/context.js'

// ---- Contradiction detection (appendix B-14) ----
// Not semantic entailment: two bigram sets and a negation test. It only has to be
// good enough to stop "he likes tea" and "he hates tea" from sitting side by side
// as equally true, and quiet enough that ordinary rewordings do not trip it.
// The bigrams/dice measure lives in lib/text-similarity.js so recall-side folding
// and the write-side duplicate gate measure with the exact same ruler.
/**
 * Same subject, opposite claim. Returns the entry it collides with, or null.
 * Two tests, in order of confidence:
 *   1. same normalised title and clearly different body → conflict
 *   2. similar body but only one side carries a negation → conflict
 */
export function findConflict(entries, candidate) {
  const title = String(candidate?.title || '').trim().toLowerCase()
  const body = String(candidate?.content || '')
  const candidateNegated = negationPolarity(body)
  for (const [id, entry] of Object.entries(entries || {})) {
    if (!entry || entry.status === 'archived' || entry.status === 'suppressed') continue
    if (!sameFactContext(effectiveEntryContext(entry), effectiveEntryContext(candidate))) continue
    if (entry.status === 'pending_review' || entry.status === 'superseded') continue
    const otherTitle = String(entry.title || '').trim().toLowerCase()
    const otherBody = String(entry.content || '')
    // A bare dice() was wrong in both directions. A short claim and the 200-character
    // rewrite of it share almost no bigrams once the lengths diverge — the gate prunes
    // that pair to 0 by design — so a genuine contradiction went unnoticed; and a
    // negation marker anywhere in the body, even in an unrelated trailing clause
    // ("他喜欢喝茶，别忘了"), flipped one side's polarity and turned a plain restatement
    // into a conflict. similarityDetail adds the containment probes and the slot test;
    // polarityAt narrows the negation test to the clause that actually carries the
    // shared claim. These are the same rulers the curator's global pre-screen uses, so
    // a write and a later sweep cannot disagree about whether two memories contradict.
    const detail = similarityDetail(body, otherBody)
    const similarity = detail.raw
    if (title && title === otherTitle) {
      // A same-title memory that only changed a number/date/time is a correction,
      // not a duplicate: hold it for review instead of letting the duplicate gate
      // swallow it. Non-slot rewrites keep the original 0.95 behaviour.
      if (detail.slotConflict) return { id, entry, reason: 'slot_conflict' }
      if (similarity < 0.95) return { id, entry, reason: 'same_title' }
      continue
    }
    if (similarity < 0.55) continue
    // No shared anchor means nothing to scope the negation to; fall back to the whole
    // body, which is the old behaviour and stays conservative there.
    const anchor = longestSharedToken(body, otherBody)
    const differs = anchor
      ? polarityAt(body, anchor) !== polarityAt(otherBody, anchor)
      : candidateNegated !== negationPolarity(otherBody)
    if (differs) return { id, entry, reason: 'negation' }
  }
  return null
}
