// Process-local claims complement the persistent consolidation ledger. A local
// consolidation is claimed before its first await, while an external fold holds
// a local claim only for the duration of its ledger reservation.

const inFlight = new Map()
const externalFolds = new Map()

export function claimConsolidationRun(sessionId, abort, { kind = 'consolidate', now = Date.now() } = {}) {
  if (inFlight.has(sessionId)) return { ok: false, reasonCode: 'consolidating', running: true }
  const external = externalFolds.get(sessionId)
  if (external && external.leaseUntil > now) {
    return { ok: false, reasonCode: 'external-fold-held', running: true, leaseUntil: external.leaseUntil }
  }
  if (external) externalFolds.delete(sessionId)
  inFlight.set(sessionId, { abort, kind })
  return { ok: true }
}

export function finishConsolidationRun(sessionId) {
  inFlight.delete(sessionId)
}

export function isConsolidationRunning(sessionId) {
  return inFlight.has(sessionId)
}

export function consolidationRunState(sessionId) {
  const current = inFlight.get(sessionId)
  return current ? { active: true, kind: current.kind || 'consolidate' } : { active: false, kind: null }
}

export function claimExternalFold(sessionId, token, leaseUntil, now = Date.now()) {
  if (inFlight.has(sessionId)) return { ok: false, reasonCode: 'lease-held', kind: 'consolidating' }
  const current = externalFolds.get(sessionId)
  if (current && current.leaseUntil > now) {
    return { ok: false, reasonCode: 'external-fold-held', leaseUntil: current.leaseUntil }
  }
  externalFolds.set(sessionId, { token, leaseUntil })
  return { ok: true }
}

export function renewExternalFoldClaim(sessionId, token, leaseUntil) {
  const current = externalFolds.get(sessionId)
  if (!current || current.token !== token) return false
  current.leaseUntil = leaseUntil
  return true
}

export function releaseExternalFoldClaim(sessionId, token) {
  const current = externalFolds.get(sessionId)
  if (!current || current.token !== token) return false
  externalFolds.delete(sessionId)
  return true
}
