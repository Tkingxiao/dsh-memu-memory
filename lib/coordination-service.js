import crypto from 'node:crypto'
import { effectiveScope, getSessionBinding, isInternalSessionBinding, revokeAcceptedInjections } from './state.js'
import {
  beginExternalFold, releaseExternalFold, renewExternalFold, scopeGenerationOf, sessionState,
} from './consolidation-ledger.js'
import {
  claimExternalFold, consolidationRunState, releaseExternalFoldClaim, renewExternalFoldClaim,
} from './session-coordination.js'

export const COORDINATION_SERVICE = 'memuCoordination'
export const COORDINATION_PROTOCOL = 'dsh.memu-coordination'
export const COORDINATION_VERSION = 1
export const MIN_EXTERNAL_FOLD_LEASE_MS = 5_000
export const MAX_EXTERNAL_FOLD_LEASE_MS = 30 * 60_000
export const DEFAULT_EXTERNAL_FOLD_LEASE_MS = 5 * 60_000

const EMPTY_RELEASE = Object.freeze({ releasedMessageIds: [], releasedMemoryIds: [] })

function validSessionId(sessionId) {
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null
}

function nonNegativeSafeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function optionsObject(value) {
  if (value == null) return { ok: true, value: {} }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'options must be an object when supplied' }
  }
  return { ok: true, value }
}

function normalizedLeaseMs(value) {
  if (value === undefined) return { ok: true, value: DEFAULT_EXTERNAL_FOLD_LEASE_MS }
  const leaseMs = nonNegativeSafeInt(value)
  if (leaseMs === null || leaseMs < MIN_EXTERNAL_FOLD_LEASE_MS || leaseMs > MAX_EXTERNAL_FOLD_LEASE_MS) {
    return {
      ok: false,
      error: `leaseMs must be an integer between ${MIN_EXTERNAL_FOLD_LEASE_MS} and ${MAX_EXTERNAL_FOLD_LEASE_MS}`,
    }
  }
  return { ok: true, value: leaseMs }
}

function normalizedRange(value) {
  if (value === undefined || value === null) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('foldedRange must be an object')
  const startSeq = nonNegativeSafeInt(value.startSeq)
  const endSeq = nonNegativeSafeInt(value.endSeq)
  if (startSeq === null || endSeq === null || endSeq < startSeq) {
    throw new TypeError('foldedRange requires non-negative integer startSeq <= endSeq')
  }
  return { startSeq, endSeq }
}

function normalizedNotification(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new TypeError('external compaction payload must be an object')
  if (!Array.isArray(payload.foldedMessageIds)) throw new TypeError('foldedMessageIds must be an array')
  if (payload.foldedMessageIds.some(id => typeof id !== 'string' || id.length === 0)) {
    throw new TypeError('foldedMessageIds must contain non-empty strings')
  }
  if (typeof payload.preservedGuide !== 'boolean' || typeof payload.preservedAnchor !== 'boolean') {
    throw new TypeError('preservedGuide and preservedAnchor must be explicit booleans')
  }
  return {
    foldedMessageIds: [...new Set(payload.foldedMessageIds)],
    preservedGuide: payload.preservedGuide,
    preservedAnchor: payload.preservedAnchor,
    foldedRange: normalizedRange(payload.foldedRange),
  }
}

function verifiedCursor(binding, ledger) {
  const checked = ledger?.checked
  if (checked && Number.isSafeInteger(checked.fromSeq) && Number.isSafeInteger(checked.throughSeq)
    && checked.fromSeq >= 0 && checked.throughSeq >= checked.fromSeq
    && (checked.status === 'completed' || (checked.status === 'skipped' && Boolean(checked.reasonCode)))) {
    return { checkedThroughSeq: checked.throughSeq, checkedAt: typeof checked.at === 'string' ? checked.at : null }
  }
  const legacy = nonNegativeSafeInt(binding?.lastSleepSeq)
  if (legacy !== null) {
    return {
      checkedThroughSeq: legacy,
      checkedAt: binding?.lastConsolidationCompletedAt || binding?.lastSleepAt || null,
    }
  }
  return { checkedThroughSeq: null, checkedAt: null }
}

export function getSessionSyncState(sessionId, options = {}) {
  const now = options?.now === undefined ? Date.now() : options.now
  const sid = validSessionId(sessionId)
  if (!sid) return null
  const binding = getSessionBinding(sid)
  if (!binding) {
    return {
      bound: false, internal: false, memoryActive: false, consolidationEligible: false,
      libraryId: null, checkedThroughSeq: null, pendingThroughSeq: null, checkedAt: null,
      consolidating: { active: false, kind: null, leaseUntil: null },
      externalFold: { active: false, leaseUntil: null, throughSeq: null },
    }
  }
  const scope = effectiveScope(binding)
  const internal = isInternalSessionBinding(binding, sid)
  const ledger = sessionState(sid)
  const cursor = verifiedCursor(binding, ledger)
  const pending = nonNegativeSafeInt(ledger.pending?.throughSeq)
  const local = consolidationRunState(sid)
  const leaseUntil = Number(ledger.inflight?.leaseUntil)
  const leaseActive = ledger.inflight && Number.isFinite(leaseUntil) && leaseUntil > now
  const externalUntil = Number(ledger.externalFold?.leaseUntil)
  const externalActive = Boolean(ledger.externalFold && Number.isFinite(externalUntil) && externalUntil > now)
  return {
    bound: true,
    internal,
    memoryActive: scope.enabled,
    // Global recall alone cannot advance the private transcript cursor.
    consolidationEligible: !internal && Boolean(binding.libraryId && scope.useLibrary),
    libraryId: binding.libraryId || null,
    checkedThroughSeq: cursor.checkedThroughSeq,
    pendingThroughSeq: pending,
    checkedAt: cursor.checkedAt,
    consolidating: {
      active: local.active || Boolean(leaseActive),
      kind: leaseActive ? ledger.inflight.kind || 'consolidate' : local.kind,
      leaseUntil: leaseActive ? leaseUntil : null,
    },
    externalFold: {
      active: externalActive,
      leaseUntil: externalActive ? externalUntil : null,
      throughSeq: externalActive ? nonNegativeSafeInt(ledger.externalFold.throughSeq) : null,
    },
  }
}

/**
 * Release the accepted records for messages actually removed by a successful
 * partial surface replacement. Guide and anchor presence are explicit because
 * an omitted value must not suppress the next replacement.
 */
function applyNotification(sid, notice) {
  const binding = sid ? getSessionBinding(sid) : null
  if (!binding) return { ...EMPTY_RELEASE }
  const released = revokeAcceptedInjections(sid, notice.foldedMessageIds, {
    guideLost: !notice.preservedGuide,
    anchorLost: !notice.preservedAnchor,
  })
  return {
    releasedMessageIds: released.releasedMessageIds,
    releasedMemoryIds: released.releasedMemoryIds,
  }
}

export function notifyExternalCompaction(sessionId, payload) {
  const sid = validSessionId(sessionId)
  const notice = normalizedNotification(payload)
  return applyNotification(sid, notice)
}

function publicRefusal(result) {
  return {
    ok: false,
    reasonCode: result?.reasonCode || 'refused',
    ...(result?.leaseUntil ? { leaseUntil: result.leaseUntil } : {}),
    ...(result?.kind ? { kind: result.kind } : {}),
  }
}

export function createCoordinationService({ now = Date.now } = {}) {
  const reservations = new Map()
  // 有界 TTL 的已过期 token 墓碑：即使预约已被其他入口 prune 掉，迟到的 commit 仍能拿到
  // 文档约定的 reservation-expired（触发外部压缩插件补撤销被折叠记忆），而不是 reservation-inactive。
  const expiredTokens = new Map()
  const EXPIRED_TOMBSTONE_TTL_MS = 10 * 60_000
  const EXPIRED_TOMBSTONE_MAX = 256
  let disposed = false

  const rememberExpired = (token, at) => {
    expiredTokens.delete(token)
    expiredTokens.set(token, at)
    while (expiredTokens.size > EXPIRED_TOMBSTONE_MAX) expiredTokens.delete(expiredTokens.keys().next().value)
  }

  const clearLocal = (token, sessionId, { expiredAt = null } = {}) => {
    reservations.delete(token)
    if (expiredAt !== null) rememberExpired(token, expiredAt)
    releaseExternalFoldClaim(sessionId, token)
  }

  // Expired reservations are dead leases; drop them on every service entry so a
  // client that abandons tokens cannot grow the map without bound.
  const pruneExpired = (keepToken = null) => {
    const at = now()
    for (const [token, reservation] of [...reservations]) {
      if (token === keepToken) continue
      if (Number(reservation.leaseUntil) > at) continue
      clearLocal(token, reservation.sessionId, { expiredAt: at })
    }
    for (const [token, expiredAt] of [...expiredTokens]) {
      if (at - expiredAt > EXPIRED_TOMBSTONE_TTL_MS) expiredTokens.delete(token)
    }
  }

  const service = {
    protocol: COORDINATION_PROTOCOL,
    version: COORDINATION_VERSION,

    getSessionSyncState(sessionId) {
      return getSessionSyncState(sessionId, { now: now() })
    },

    beginExternalCompaction(sessionId, options) {
      if (disposed) return { ok: false, reasonCode: 'disposed' }
      pruneExpired()
      const sid = validSessionId(sessionId)
      if (!sid) return { ok: false, reasonCode: 'invalid-session' }
      const normalized = optionsObject(options)
      if (!normalized.ok) return { ok: false, reasonCode: 'invalid-argument', error: normalized.error }
      const { throughSeq = null, leaseMs: requestedLeaseMs } = normalized.value
      const lease = normalizedLeaseMs(requestedLeaseMs)
      if (!lease.ok) return { ok: false, reasonCode: 'invalid-argument', error: lease.error }
      const binding = getSessionBinding(sid)
      if (!binding) return { ok: false, reasonCode: 'unbound' }
      const normalizedThroughSeq = throughSeq === null ? null : nonNegativeSafeInt(throughSeq)
      if (throughSeq !== null && normalizedThroughSeq === null) {
        return { ok: false, reasonCode: 'invalid-argument', error: 'throughSeq must be a non-negative integer when supplied' }
      }
      const leaseMs = lease.value
      const token = crypto.randomUUID()
      const at = now()
      const { checkedThroughSeq } = verifiedCursor(binding, sessionState(sid))
      const local = claimExternalFold(sid, token, at + leaseMs, at)
      if (!local.ok) return publicRefusal(local)
      let begun
      try {
        begun = beginExternalFold({ sessionId: sid, token, throughSeq: normalizedThroughSeq, now: at, leaseMs })
      } catch (error) {
        releaseExternalFoldClaim(sid, token)
        throw error
      }
      if (!begun.ok) {
        releaseExternalFoldClaim(sid, token)
        return publicRefusal(begun)
      }
      reservations.set(token, {
        sessionId: sid,
        leaseUntil: begun.leaseUntil,
        scopeGeneration: scopeGenerationOf(binding),
        libraryId: binding.libraryId || null,
      })
      return {
        ok: true,
        token,
        leaseUntil: begun.leaseUntil,
        checkedThroughSeq,
      }
    },

    renewExternalCompaction(token, options) {
      if (disposed) return { ok: false, reasonCode: 'disposed' }
      pruneExpired(token)
      const reservation = reservations.get(token)
      if (!reservation) return { ok: false, reasonCode: 'reservation-inactive' }
      const normalized = optionsObject(options)
      if (!normalized.ok) return { ok: false, reasonCode: 'invalid-argument', error: normalized.error }
      const { leaseMs: requestedLeaseMs } = normalized.value
      const lease = normalizedLeaseMs(requestedLeaseMs)
      if (!lease.ok) return { ok: false, reasonCode: 'invalid-argument', error: lease.error }
      const leaseMs = lease.value
      const renewed = renewExternalFold({ sessionId: reservation.sessionId, token, now: now(), leaseMs })
      if (!renewed.ok) {
        clearLocal(token, reservation.sessionId)
        return renewed
      }
      reservation.leaseUntil = renewed.leaseUntil
      renewExternalFoldClaim(reservation.sessionId, token, renewed.leaseUntil)
      return { ok: true, leaseUntil: renewed.leaseUntil }
    },

    commitExternalCompaction(token, payload) {
      if (disposed) return { ok: false, reasonCode: 'disposed' }
      pruneExpired(token)
      const reservation = reservations.get(token)
      if (!reservation) {
        const expiredAt = expiredTokens.get(token)
        return { ok: false, reasonCode: expiredAt !== undefined && now() - expiredAt <= EXPIRED_TOMBSTONE_TTL_MS ? 'reservation-expired' : 'reservation-inactive' }
      }
      let notice
      try {
        notice = normalizedNotification(payload)
      } catch (error) {
        return { ok: false, reasonCode: 'invalid-notification', error: String(error?.message || error) }
      }
      const binding = getSessionBinding(reservation.sessionId)
      if (!binding || scopeGenerationOf(binding) !== reservation.scopeGeneration
        || (binding.libraryId || null) !== reservation.libraryId) {
        const finished = releaseExternalFold({ sessionId: reservation.sessionId, token })
        clearLocal(token, reservation.sessionId)
        return { ok: false, reasonCode: 'scope-changed', leaseReleased: finished.ok }
      }
      const current = sessionState(reservation.sessionId).externalFold
      if (!current || current.token !== token || Number(current.leaseUntil) <= now()) {
        clearLocal(token, reservation.sessionId)
        return { ok: false, reasonCode: 'reservation-expired' }
      }
      const released = applyNotification(reservation.sessionId, notice)
      const finished = releaseExternalFold({ sessionId: reservation.sessionId, token })
      clearLocal(token, reservation.sessionId)
      return finished.ok
        ? { ok: true, ...released, leaseReleased: true }
        : { ok: false, reasonCode: finished.reasonCode, ...released, leaseReleased: false }
    },

    abortExternalCompaction(token) {
      if (disposed) return { ok: false, reasonCode: 'disposed' }
      pruneExpired(token)
      const reservation = reservations.get(token)
      if (!reservation) return { ok: false, reasonCode: 'reservation-inactive' }
      const released = releaseExternalFold({ sessionId: reservation.sessionId, token })
      clearLocal(token, reservation.sessionId)
      return released
    },

    notifyExternalCompaction(sessionId, payload) {
      return notifyExternalCompaction(sessionId, payload)
    },

    dispose() {
      if (disposed) return
      disposed = true
      for (const [token, reservation] of reservations) {
        try { releaseExternalFold({ sessionId: reservation.sessionId, token }) } catch {}
        releaseExternalFoldClaim(reservation.sessionId, token)
      }
      reservations.clear()
    },
  }
  return service
}

export function registerCoordinationService(ctx) {
  if (typeof ctx.provide !== 'function') {
    ctx.logger?.warn?.('dsh-memu-memory: optional memuCoordination service unavailable')
    return () => {}
  }
  const service = createCoordinationService()
  ctx.provide(COORDINATION_SERVICE, service)
  return () => service.dispose()
}
