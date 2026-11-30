// Review-queue builder. Candidate terms and legacy entity grades are
// derived data: they change no entity status and write no edge. The snapshot is
// persisted next to the index so the panel can render without recomputing, and
// it is safe to delete/recreate at any time.

import fs from 'node:fs'
import path from 'node:path'
import { dataDir, indexDir, isSafeId, writeJson } from '../paths.js'
import { indexReadRevision, loadPrivateIndex } from '../state.js'
import { appliesToDomain, isMemoryEligible, peekBinding, resolveLibrary, sessionIdOf, visibleToSession } from '../memory.js'
import { listEntities } from '../graph.js'
import { loadLexicon } from '../lexicon.js'
import { AUTOLINK_POLICY_V3, AUTOLINK_POLICY_VERSION } from './policy.js'
import { eligibleEntries, effectiveEntityStatus } from './decide.js'
import { buildTermStats, rankCandidates } from './terminology.js'
import { normalizeForIndex } from './normalize.js'

const CACHE = new Map()
const SESSION_CACHE = new Map()
// 3: nomination now drops a statistical term that only ever appears as a window of a
// longer, equally attested term (南宫晚 / 宫晚晴 out of 南宫晚晴), so the queues written
// by version 2 must rebuild instead of keeping those rows confirmable.
const CANDIDATE_VERSION = 3

export function candidatesFile(libraryId) {
  if (!isSafeId(libraryId)) throw new Error('invalid library id')
  return path.join(indexDir(), `${libraryId}.anchor-candidates.json`)
}

function statSignature(libraryId) {
  const files = [
    path.join(indexDir(), `${libraryId}.json`),
    path.join(indexDir(), `${libraryId}.entities.json`),
    path.join(dataDir(), 'lexicon', `${libraryId}.json`),
  ]
  return files.map(file => {
    try {
      const stat = fs.statSync(file)
      return `${stat.mtimeMs}:${stat.size}`
    } catch { return '0:0' }
  }).join('|')
}

function lexiconSignals(libraryId) {
  const user = new Set()
  const model = new Set()
  let terms = {}
  try { terms = loadLexicon(libraryId).terms || {} } catch { return { user, model } }
  for (const entry of Object.values(terms)) {
    if (!entry || entry.status !== 'active') continue
    const userOwned = entry.source === 'user' || Boolean(entry.reviewedBy)
    const target = userOwned ? user : (entry.source === 'model-proposal' ? model : null)
    if (!target) continue
    for (const name of [entry.term, ...(Array.isArray(entry.aliases) ? entry.aliases : [])]) {
      const key = normalizeForIndex(name)
      if (key) target.add(key)
    }
  }
  return { user, model }
}

function entitySurfaceMap(entities) {
  const map = new Map()
  for (const entity of entities) {
    for (const name of [entity.name, ...(Array.isArray(entity.aliases) ? entity.aliases : [])]) {
      const key = normalizeForIndex(name)
      if (key && !map.has(key)) map.set(key, entity)
    }
  }
  return map
}

/**
 * Build (or reuse) one library's review queue. The snapshot never contains
 * memory bodies: rows are terms plus statistics, which the UI already shows.
 */
export function generateAnchorCandidates({ exec, libraryId, now = Date.now(), force = false, policy = AUTOLINK_POLICY_V3 } = {}) {
  if (!isSafeId(libraryId)) throw new Error('invalid library id')
  const sessionId = sessionIdOf(exec)
  const binding = sessionId ? peekBinding(exec) : null
  if (sessionId) resolveLibrary({ exec, libraryId, readOnly: true })
  const scopedKey = sessionId ? JSON.stringify([libraryId, sessionId, binding?.memoryContext || null,
    binding?.domainOverride || binding?.domain || 'general']) : null
  const index = loadPrivateIndex(libraryId)
  const signature = sessionId
    ? JSON.stringify([statSignature(libraryId), indexReadRevision(index)])
    : statSignature(libraryId)
  const policyKey = JSON.stringify(Object.entries(policy).sort(([a], [b]) => a.localeCompare(b)))
  const sessionCached = scopedKey ? SESSION_CACHE.get(scopedKey) : null
  const cached = CACHE.get(libraryId)
  const activeCache = scopedKey ? sessionCached : cached
  if (!force && activeCache?.signature === signature && activeCache.policyKey === policyKey) return activeCache.value
  const stored = scopedKey || force ? null : readStored(libraryId)
  if (stored?.candidateVersion === CANDIDATE_VERSION && stored.revision === signature
      && stored.policyKey === policyKey && Array.isArray(stored.tiers?.tier1)) {
    CACHE.set(libraryId, { signature, policyKey, value: stored })
    return stored
  }

  const candidateIndex = sessionId ? { ...index, entries: Object.fromEntries(Object.entries(index.entries || {}).filter(([, entry]) =>
    isMemoryEligible(entry, { automatic: true })
      && visibleToSession(entry, sessionId, binding)
      && appliesToDomain(entry, binding))) } : index
  const rows = eligibleEntries(candidateIndex).map(item => ({
    id: item.id,
    title: String(item.entry?.title || ''),
    text: `${item.entry?.title || ''}\n${item.entry?.content || ''}`,
  }))
  const stats = buildTermStats(rows, policy)
  const { user, model } = lexiconSignals(libraryId)
  const tiers = rankCandidates(rows, stats, { policy, lexiconUser: user, lexiconModel: model })
  const entityItems = listEntities({ exec, libraryId }).items
  const bySurface = entitySurfaceMap(entityItems)
  for (const tier of ['tier1', 'tier2']) {
    for (const row of tiers[tier]) {
      const entity = bySurface.get(normalizeForIndex(row.term))
      if (!entity) continue
      row.entityId = entity.id
      row.entityName = entity.name
      row.entityKind = entity.kind
      row.entityStatus = effectiveEntityStatus(entity)
    }
  }
  const provisional = entityItems
    .filter(entity => effectiveEntityStatus(entity) === 'provisional')
    .map(entity => ({
      id: entity.id, name: entity.name, kind: entity.kind, linked: entity.linked === true,
      origin: entity.origin || null,
      terms: [...tiers.tier1, ...tiers.tier2].filter(row => row.entityId === entity.id).map(row => row.term),
    }))
    .sort((a, b) => (b.terms.length - a.terms.length) || a.name.localeCompare(b.name))
  const confirmed = entityItems
    .filter(entity => effectiveEntityStatus(entity) === 'confirmed')
    .map(entity => ({ id: entity.id, name: entity.name, kind: entity.kind }))
    .sort((a, b) => a.name.localeCompare(b.name))

  const value = {
    version: 1,
    candidateVersion: CANDIDATE_VERSION,
    libraryId,
    revision: signature,
    policyVersion: AUTOLINK_POLICY_VERSION,
    policyKey,
    generatedAt: new Date(now).toISOString(),
    totals: { memories: rows.length, entities: entityItems.length, tier1: tiers.tier1.length, tier2: tiers.tier2.length },
    tiers,
    entities: { provisional, confirmed },
  }
  if (scopedKey) {
    SESSION_CACHE.delete(scopedKey)
    SESSION_CACHE.set(scopedKey, { signature, policyKey, value })
    while (SESSION_CACHE.size > 8) SESSION_CACHE.delete(SESSION_CACHE.keys().next().value)
  } else {
    CACHE.set(libraryId, { signature, policyKey, value })
    try { writeJson(candidatesFile(libraryId), value) } catch {}
  }
  return value
}

function readStored(libraryId) {
  try {
    const raw = fs.readFileSync(candidatesFile(libraryId), 'utf8')
    const value = JSON.parse(raw)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

/** Test/ops helper: drop the in-process cache so the next read recomputes. */
export function resetAnchorCandidatesCache() {
  CACHE.clear()
  SESSION_CACHE.clear()
}

/**
 * The candidate row for one confirmed-able term: the UI either confirms an
 * existing provisional entity or creates a confirmed one. Returns a descriptor;
 * the actual confirm/create stays an explicit user RPC.
 */
export function candidateConfirmationTarget(candidate) {
  if (candidate?.entityId && candidate.entityStatus === 'provisional') return { kind: 'confirm', entityId: candidate.entityId }
  if (candidate?.entityId && candidate.entityStatus === 'confirmed') return { kind: 'already-confirmed', entityId: candidate.entityId }
  return { kind: 'create', name: String(candidate?.term || '') }
}
