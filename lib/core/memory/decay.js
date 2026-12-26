import { negativityBias, selfReferenceBias } from '../recall/scoring.js'

const HALF_LIFE_DAYS = 14
// A short-term entry is meant to live for the length of a conversation, not a
// season, so it fades on its own short half-life: by the time it reaches the
// anchor as a pointer it is already weak, and it never outranks a durable memory
// of the same age. Anything worth keeping has to be promoted before it expires.
const SHORT_TERM_HALF_LIFE_DAYS = 1

// A pinned memory still fades — just slowly enough that it never becomes noise.
// Without a half-life it stayed at 1.0 forever, which made "permanent" mean
// "verbatim forever"; the floor is what keeps the tip-of-the-tongue effect
// (below) from eating details of things that must not be forgotten.
const MUST_REMEMBER_HALF_LIFE_DAYS = 365
const MUST_REMEMBER_FLOOR = 0.35

const strengthCache = new WeakMap()

// Mirrors lib/attention.js normalizeAttentionWeight so core does not import the
// outer pure module across the core boundary. Keep the formulas byte-for-byte equal.
function normalizeAttentionWeight(value) {
  if (value === undefined || value === null) return 1
  if (typeof value !== 'number' && typeof value !== 'string') return 1
  if (typeof value === 'string' && !value.trim()) return 1
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 1
  return Math.min(1.25, Math.max(0.8, parsed))
}

// Mirrors lib/feedback.js feedbackAccessFactor for the same boundary reason.
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0
function feedbackAccessFactor(entry) {
  return 1 + Math.min(0.5, count(entry?.accessCount) * 0.05)
    + Math.min(0.3, count(entry?.feedback?.confirm) * 0.05)
    - Math.min(0.6, count(entry?.feedback?.deny) * 0.2)
}

export function decayStrength(entry) {
  if (!entry || typeof entry !== 'object') return 1
  const now = Date.now()
  const bucket = Math.floor(now / 3_600_000)
  // Frozen entry identity is its revision. Mutable writer snapshots also need a
  // scalar signature so same-timestamp edits cannot reuse an old derived value.
  const revision = Object.isFrozen(entry) ? entry : JSON.stringify([
    entry.updatedAt, entry.createdAt, entry.strength, entry.accessCount, entry.layer,
    entry.owner, entry.moodValence, entry.marginalized, entry.feedback?.confirm, entry.feedback?.deny, entry.attentionWeight,
  ])
  const cached = strengthCache.get(entry)
  if (cached?.revision === revision && cached.bucket === bucket) return cached.value
  const updated = cached?.revision === revision ? cached.updated : (Date.parse(entry.updatedAt || entry.createdAt || '') || null)
  const value = computeDecayStrength(entry, now, updated ?? now)
  strengthCache.set(entry, { revision, bucket, updated, value })
  return value
}

export function computeDecayStrength(entry, now, updated) {
  if (entry.marginalized) return 0.2
  // 注意力权重只乘入 base（旧条目缺省 1.0，公式结构不改）。
  const base = (typeof entry.strength === 'number' ? entry.strength : 1) * normalizeAttentionWeight(entry.attentionWeight)
  const days = Math.max(0, (now - updated) / 86_400_000)
  const access = feedbackAccessFactor(entry)
  if (entry.layer === 'must_remember') {
    const decay = Math.pow(0.5, days / MUST_REMEMBER_HALF_LIFE_DAYS)
    return Math.max(MUST_REMEMBER_FLOOR, Math.min(1.5, base * decay * access))
  }
  const halfLife = entry.layer === 'short_term' ? SHORT_TERM_HALF_LIFE_DAYS : HALF_LIFE_DAYS
  const biased = halfLife * negativityBias(entry) * selfReferenceBias(entry)
  const decay = Math.pow(0.5, days / biased)
  return Math.max(0.05, Math.min(1.5, base * decay * access))
}

/**
 * Tip of the tongue: the memory is reachable but the wording is not. True for
 * anything we are unsure of, and for anything old enough to have worn down — but
 * never for must_remember, whose whole point is that the wording survives.
 */
export function isTipOfTongue(entry) {
  if (!entry) return false
  if (entry.layer === 'must_remember') return false
  if (entry.marginalized) return true
  const confidence = Number(entry.confidence)
  if (Number.isFinite(confidence) && confidence < 0.5) return true
  return decayStrength(entry) < 0.4
}
