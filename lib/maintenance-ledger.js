import path from 'node:path'
import crypto from 'node:crypto'
import { dataDir, readJson, writeJson, withFileLock, assertJsonShape } from './paths.js'
import { memoryEntryRevision } from './memory.js'

export const MAINTENANCE_LEDGER_VERSION = 1
export const MAINTENANCE_LEASE_MS = 300_000
export const MAINTENANCE_REVIEW_MS = 24 * 60 * 60_000
export const maintenanceLedgerPath = () => path.join(dataDir(), 'maintenance.json')
export const maintenanceKey = (libraryId, memoryId, reason) => JSON.stringify([libraryId, memoryId, reason])
const iso = now => new Date(now).toISOString()
export const maintenanceEntryRevision = memoryEntryRevision
export const maintenanceEffectRevision = entry => memoryEntryRevision({ ...entry, updatedAt: null })
export const evidenceRevision = evidence => crypto.createHash('sha256').update(JSON.stringify(evidence)).digest('hex')

export function loadMaintenanceLedger() {
  const file = maintenanceLedgerPath()
  const raw = readJson(file, null)
  if (raw !== null && !assertJsonShape(file, raw, value => value?.version === 1 && value.items && typeof value.items === 'object' && !Array.isArray(value.items))) throw new Error('invalid maintenance ledger')
  return raw || { version: MAINTENANCE_LEDGER_VERSION, items: {}, libraries: {} }
}

export function mutateMaintenanceLedger(action) {
  return withFileLock(maintenanceLedgerPath(), () => {
    const ledger = loadMaintenanceLedger()
    const result = action(ledger)
    writeJson(maintenanceLedgerPath(), ledger)
    return result
  })
}

// No entry text or source quotes live in this sidecar. Content changes invalidate an
// old review; injection counters do not. A persisted apply intent survives rescans.
export function syncMaintenanceCandidates(candidates, { now, scannedLibraries = [] } = {}) {
  return mutateMaintenanceLedger(ledger => {
    const seen = new Set()
    for (const candidate of candidates) {
      const key = maintenanceKey(candidate.libraryId, candidate.memoryId, candidate.reason)
      seen.add(key)
      let item = ledger.items[key]
      if (!item) item = ledger.items[key] = { ...candidate, key, state: 'pending', attempts: 0, createdAt: iso(now), nextReviewAt: iso(now), lastReviewedAt: null, lastCheckedAt: null, lease: null }
      if (item.entryRevision !== candidate.entryRevision && !item.applyIntent) {
        Object.assign(item, { entryRevision: candidate.entryRevision, state: 'pending', nextReviewAt: iso(now), retryAt: null, attempts: 0, reviewedEvidence: null, result: null, lease: null })
      }
      item.sessionId = candidate.sessionId || null
      const wasQualificationBlocked = item.qualificationBlocked
      item.qualificationBlocked = Boolean(candidate.blockedReason)
      if (candidate.blockedReason) {
        item.blockedReason = candidate.blockedReason
        if (!item.lease) item.state = 'blocked'
      } else if (wasQualificationBlocked) {
        Object.assign(item, { blockedReason: null, state: 'pending', nextReviewAt: iso(now) })
      } else if (item.state === 'settled') {
        Object.assign(item, { blockedReason: null, state: 'pending', nextReviewAt: iso(now) })
      }
    }
    const scanned = new Set(scannedLibraries)
    for (const item of Object.values(ledger.items)) {
      if (scanned.has(item.libraryId) && !seen.has(item.key) && !item.applyIntent) {
        Object.assign(item, { state: 'settled', result: 'no-longer-pending', lease: null, retryAt: null, blockedReason: null })
      }
    }
    return structuredClone(ledger)
  })
}

export function claimMaintenanceItem(key, { now, entryRevision, leaseMs = MAINTENANCE_LEASE_MS } = {}) {
  return mutateMaintenanceLedger(ledger => {
    const item = ledger.items[key]
    if (!item || item.entryRevision !== entryRevision || item.qualificationBlocked || item.state === 'settled') return null
    if (Date.parse(item.retryAt || '') > now || Date.parse(item.nextReviewAt || '') > now || Date.parse(item.lease?.until || '') > now) return null
    const recovered = Boolean(item.lease)
    const jobId = crypto.randomUUID()
    Object.assign(item, { state: 'inflight', blockedReason: null, lastCheckedAt: iso(now), lease: { jobId, until: iso(now + leaseMs) }, recoveredLeases: (item.recoveredLeases || 0) + Number(recovered) })
    ledger.libraries ||= {}
    ledger.libraries[item.libraryId] = { lastCheckedAt: iso(now) }
    return structuredClone(item)
  })
}

export function patchMaintenanceItem(key, jobId, patch) {
  return mutateMaintenanceLedger(ledger => {
    const item = ledger.items[key]
    if (!item || (jobId && item.lease?.jobId !== jobId)) return null
    Object.assign(item, patch)
    return structuredClone(item)
  })
}

export function deferMaintenanceItem(item, { now, result, evidenceHash, blockedReason = null, error = null, retry = false } = {}) {
  const attempts = retry ? (item.attempts || 0) + 1 : 0
  const delay = retry ? Math.min(24 * 60, 2 ** Math.min(attempts, 10)) * 60_000 : MAINTENANCE_REVIEW_MS
  return patchMaintenanceItem(item.key, item.lease?.jobId, {
    state: blockedReason ? 'blocked' : retry ? 'retry' : 'deferred', lease: null,
    lastReviewedAt: retry || blockedReason ? item.lastReviewedAt : iso(now), nextReviewAt: iso(now + delay),
    retryAt: retry ? iso(now + delay) : null, attempts, result: result || null,
    ...(evidenceHash === undefined ? {} : { reviewedEvidence: evidenceHash }),
    blockedReason, lastError: error ? String(error).slice(0, 240) : null,
  })
}

export function fairMaintenanceItems(ledger, { now, limit = 8 } = {}) {
  // Filter retry and live leases BEFORE quota. Persisted last-check clocks rotate
  // unchanged evidence and recovered failures away from the head of every library.
  const groups = new Map()
  for (const item of Object.values(ledger.items)) {
    if (item.state === 'settled' || item.qualificationBlocked || Date.parse(item.nextReviewAt || '') > now || Date.parse(item.retryAt || '') > now || Date.parse(item.lease?.until || '') > now) continue
    if (!groups.has(item.libraryId)) groups.set(item.libraryId, [])
    groups.get(item.libraryId).push(item)
  }
  const at = value => Date.parse(value || '') || 0
  for (const items of groups.values()) items.sort((a, b) => at(a.lastCheckedAt) - at(b.lastCheckedAt) || at(a.nextReviewAt) - at(b.nextReviewAt) || a.key.localeCompare(b.key))
  const libraries = [...groups.keys()].sort((a, b) => at(ledger.libraries?.[a]?.lastCheckedAt) - at(ledger.libraries?.[b]?.lastCheckedAt) || a.localeCompare(b))
  const selected = []
  while (selected.length < limit && libraries.some(id => groups.get(id).length)) {
    for (const id of libraries) {
      if (selected.length >= limit) break
      const item = groups.get(id).shift()
      if (item) selected.push(item)
    }
  }
  return structuredClone(selected)
}

export function maintenanceStatus({ libraryId = null, now = Date.now() } = {}) {
  const out = { total: 0, pending: 0, blocked: 0, inflight: 0, retry: 0, deferred: 0, settled: 0, byReason: {}, blockedReasons: {}, nextReviewAt: null, lastReviewedAt: null }
  for (const item of Object.values(loadMaintenanceLedger().items)) {
    if (libraryId !== null && item.libraryId !== libraryId) continue
    out.total += 1
    const state = item.state === 'inflight' && !(Date.parse(item.lease?.until || '') > now) ? 'pending' : item.state
    if (Object.hasOwn(out, state)) out[state] += 1
    out.byReason[item.reason] = (out.byReason[item.reason] || 0) + 1
    if (item.blockedReason) out.blockedReasons[item.blockedReason] = (out.blockedReasons[item.blockedReason] || 0) + 1
    if (state !== 'settled' && (!out.nextReviewAt || item.nextReviewAt < out.nextReviewAt)) out.nextReviewAt = item.nextReviewAt
    if (item.lastReviewedAt && (!out.lastReviewedAt || item.lastReviewedAt > out.lastReviewedAt)) out.lastReviewedAt = item.lastReviewedAt
  }
  return out
}
