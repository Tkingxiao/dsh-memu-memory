// Relationship retention is metadata, not structure: the edge stays, only its
// confidence in the sidebar/recall can fade, freeze or revive. Parameters follow
// the local, wall-clock policy used by the audit comparison; no LLM, no text.
export const RELATIONSHIP_HALF_LIFE_HOURS = 24
export const RELATIONSHIP_ACCESS_ALPHA = 0.05
export const RELATIONSHIP_ACCESS_COOLDOWN_MS = 3_600_000

export function hoursBetween(from, to) {
  const start = Date.parse(String(from || ''))
  const end = Date.parse(String(to || ''))
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0
  return Math.max(0, (end - start) / 3_600_000)
}

/** Exponential retention at a wall-clock instant; clock rollback never boosts it. */
export function relationshipRetentionAt(strength, elapsedHours, halfLifeHours = RELATIONSHIP_HALF_LIFE_HOURS) {
  const base = Number(strength)
  const hours = Number(elapsedHours)
  const halfLife = Number(halfLifeHours)
  if (!Number.isFinite(base) || base <= 0) return 0
  if (!Number.isFinite(hours) || hours <= 0 || !Number.isFinite(halfLife) || halfLife <= 0) return Math.min(1, base)
  return Math.min(1, base * Math.pow(0.5, hours / halfLife))
}

/** A recall/access reinforces without jumping to 1. */
export function accessRelationship(strength, { cooldownMs = RELATIONSHIP_ACCESS_COOLDOWN_MS, lastAccessAt = null, now = Date.now() } = {}) {
  const base = Math.min(1, Math.max(0, Number(strength) || 0))
  const last = Date.parse(String(lastAccessAt || ''))
  if (Number.isFinite(last) && Number(now) - last < cooldownMs) return base
  return Math.min(1, base + (1 - base) * RELATIONSHIP_ACCESS_ALPHA)
}
