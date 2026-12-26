// Review-queue builder. Candidate terms and legacy entity grades are
// derived data: they change no entity status and write no edge. The snapshot is
// persisted next to the index so the panel can render without recomputing, and
// it is safe to delete/recreate at any time.

import fs from 'node:fs'
import path from 'node:path'
import { dataDir, indexDir, isSafeId, writeJson, warn, redactSecrets } from '../paths.js'
import { indexReadRevision, readPrivateIndex, getSettings, onClearCaches } from '../state.js'
import { isMemoryEligible, peekBinding, resolveLibrary, sessionIdOf, visibleToSession, privateDomainFilter } from '../memory.js'
import { listEntities } from '../graph.js'
import { loadLexicon } from '../lexicon.js'
import { AUTOLINK_POLICY_V3, AUTOLINK_POLICY_VERSION } from './policy.js'
import { eligibleEntries, effectiveEntityStatus } from './decide.js'
import { buildTermStats, rankCandidates } from './terminology.js'
import { normalizeForIndex } from './normalize.js'
import { record } from '../activity-log.js'
import { readAnchorReviews, anchorReviewSnapshot, prepareAnchorReviewRows, anchorReviewResult, saveAnchorReview, anchorReviewDraft } from './review-state.js'

const CACHE = new Map()
const SESSION_CACHE = new Map()
const TERM_CACHE = new Map()
// 3: nomination now drops a statistical term that only ever appears as a window of a
// longer, equally attested term (南宫晚 / 宫晚晴 out of 南宫晚晴), so the queues written
// by version 2 must rebuild instead of keeping those rows confirmable.
const CANDIDATE_VERSION = 4

export function candidatesFile(libraryId) {
  if (!isSafeId(libraryId)) throw new Error('invalid library id')
  return path.join(indexDir(), `${libraryId}.anchor-candidates.json`)
}

function statSignature(libraryId) {
  const files = [
    path.join(indexDir(), `${libraryId}.json`),
    path.join(indexDir(), `${libraryId}.entities.json`),
    path.join(dataDir(), 'lexicon', `${libraryId}.json`),
    path.join(indexDir(), `${libraryId}.anchor-reviews.json`),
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
  const index = readPrivateIndex(libraryId)
  const automationSettings = getSettings()
  const settingsKey = [automationSettings.sleepConsolidation, automationSettings.autoReviewAnchors, automationSettings.autoLinkMode]
  const filesKey = statSignature(libraryId)
  const signature = JSON.stringify([filesKey, indexReadRevision(index), settingsKey])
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

  // 私库候选域过滤用私库口径（无 domain 存量私库按通用处理），不能拿全局 appliesToDomain 把无 domain 条目全判 false。
  const inPrivateDomain = privateDomainFilter({ binding, libraryId, primary: true })
  const candidateIndex = sessionId ? { ...index, entries: Object.fromEntries(Object.entries(index.entries || {}).filter(([, entry]) =>
    isMemoryEligible(entry, { automatic: true })
      && visibleToSession(entry, sessionId, binding)
      && inPrivateDomain(entry))) } : index
  const rows = eligibleEntries(candidateIndex).map(item => ({
    id: item.id,
    title: String(item.entry?.title || ''),
    text: `${item.entry?.title || ''}\n${item.entry?.content || ''}`,
  }))
  const termKey = JSON.stringify([scopedKey || libraryId, indexReadRevision(index), filesKey.split('|')[2], policyKey])
  let ranked = force ? null : TERM_CACHE.get(termKey)
  if (!ranked) {
    const stats = buildTermStats(rows, policy)
    const { user, model } = lexiconSignals(libraryId)
    ranked = rankCandidates(rows, stats, { policy, lexiconUser: user, lexiconModel: model })
    TERM_CACHE.set(termKey, ranked)
    while (TERM_CACHE.size > 16) TERM_CACHE.delete(TERM_CACHE.keys().next().value)
  }
  // Entity/review writes do not change corpus statistics. Decorate copies so
  // draft edits and confirmations cannot leak into the cached ranking.
  const tiers = { ...ranked, tier1: ranked.tier1.map(row => ({ ...row })), tier2: ranked.tier2.map(row => ({ ...row })) }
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
      origin: entity.origin || null, aliases: entity.aliases || [],
      terms: [...tiers.tier1, ...tiers.tier2].filter(row => row.entityId === entity.id).map(row => row.term),
    }))
    .sort((a, b) => (b.terms.length - a.terms.length) || a.name.localeCompare(b.name))
  const confirmed = entityItems
    .filter(entity => effectiveEntityStatus(entity) === 'confirmed')
    .map(entity => ({ id: entity.id, name: entity.name, kind: entity.kind }))
    .sort((a, b) => a.name.localeCompare(b.name))

  let reviews = { items: {} }
  try { reviews = readAnchorReviews(libraryId) } catch (error) { warn('entity review display degraded: ' + error.message) }
  const hasReviews = Object.keys(reviews.items).length > 0
  const preparedRows = hasReviews ? prepareAnchorReviewRows({ index, binding, sessionId }) : null
  const snapshots = new Map()
  const snapshotFor = (term, entity) => {
    const key = JSON.stringify([entity?.id || null, term])
    if (!snapshots.has(key)) snapshots.set(key, anchorReviewSnapshot({ index, term, entity, binding, sessionId, preparedRows }))
    return snapshots.get(key)
  }
  const reviewResult = (term, entity) => hasReviews ? anchorReviewResult(reviews, snapshotFor(term, entity)) : null
  const byId = new Map(entityItems.map(entity => [entity.id, entity]))
  for (const row of provisional) row.reviewResult = reviewResult(row.name, byId.get(row.id))
  for (const row of [...tiers.tier1, ...tiers.tier2]) {
    row.reviewResult = reviewResult(row.term, byId.get(row.entityId))
    if (hasReviews && !row.entityId) row.draft = anchorReviewDraft(reviews, snapshotFor(row.term))
  }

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
    automation: { enabled: getSettings().sleepConsolidation === true && getSettings().autoReviewAnchors !== false && getSettings().autoLinkMode !== 'off' },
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
onClearCaches(() => { try { resetAnchorCandidatesCache() } catch {} })

function candidateSnapshot({ exec, libraryId, entityId, term } = {}) {
  if (!isSafeId(libraryId)) throw new Error('invalid library id')
  const sessionId = sessionIdOf(exec)
  const binding = sessionId ? peekBinding(exec) : null
  resolveLibrary({ exec, libraryId, readOnly: true })
  const allEntities = listEntities({ exec, libraryId }).items
  const bySurface = entitySurfaceMap(allEntities)
  // term 命中实体名称/别名时与列表一样关联同一 entity；实体级裁决保留传入的提名 surface term。
  const entity = entityId
    ? allEntities.find((item) => item.id === entityId) || null
    : (term ? bySurface.get(normalizeForIndex(term)) || null : null)
  if (entityId && !entity) throw new Error('unknown or inaccessible entity')
  let resolvedTerm = term
  if (!entity) {
    const candidates = generateAnchorCandidates({ exec, libraryId })
    if (![...candidates.tiers.tier1, ...candidates.tiers.tier2].some((row) => row.term === term)) {
      throw new Error('unknown or changed name candidate; refresh the review')
    }
  } else if (!resolvedTerm) {
    if (effectiveEntityStatus(entity) === 'provisional') {
      resolvedTerm = entity.name
    } else {
      const candidates = generateAnchorCandidates({ exec, libraryId })
      resolvedTerm = [...candidates.tiers.tier1, ...candidates.tiers.tier2].find((row) => row.entityId === entity.id)?.term || entity.name
    }
  }
  return anchorReviewSnapshot({ index: readPrivateIndex(libraryId), entity, term: resolvedTerm, binding, sessionId })
}

export function getAnchorCandidateEvidence(args) {
  const snapshot = candidateSnapshot(args)
  return { reviewToken: snapshot.signature, total: snapshot.rows.length, truncated: snapshot.rows.length > 6,
    items: snapshot.rows.slice(0, 6).map(row => ({ id: row.id, title: redactSecrets(row.title),
      preview: redactSecrets(row.content).slice(0, 360), source: row.source })) }
}

export function resolveAnchorReview({ result, reviewToken, confirmed, draft, ...args } = {}) {
  if (confirmed !== true || !['dismiss', 'hold', 'restore', 'edit'].includes(result)) throw new Error('explicit entity review decision is required')
  let cleanDraft
  if (result === 'edit') {
    if (args.entityId || !draft || typeof draft.name !== 'string' || !draft.name.trim() || draft.name.length > 120
      || !['person', 'place', 'thing', 'org'].includes(draft.kind) || !Array.isArray(draft.aliases)
      || draft.aliases.length > 30 || draft.aliases.some(alias => typeof alias !== 'string' || alias.length > 120)) throw new Error('invalid candidate draft')
    cleanDraft = { name: draft.name.trim(), kind: draft.kind, aliases: draft.aliases.map(alias => alias.trim()).filter(Boolean) }
  }
  const snapshot = candidateSnapshot(args)
  const assertCurrent = () => {
    if (typeof reviewToken !== 'string' || snapshot.signature !== reviewToken || candidateSnapshot(args).signature !== reviewToken) {
      throw Object.assign(new Error('entity review evidence changed; refresh before deciding'), { code: 'ANCHOR_REVIEW_CHANGED' })
    }
  }
  assertCurrent()
  saveAnchorReview(args.libraryId, snapshot, result, Date.now(), assertCurrent, cleanDraft)
  record({ kind: 'check', scope: 'private', libraryId: args.libraryId, sessionId: sessionIdOf(args.exec), ok: true,
    message: '实体名称人工复核 · ' + result, detail: { entityId: args.entityId || null, term: args.term || null, result } })
  resetAnchorCandidatesCache()
  return { ok: true, result }
}

/**
 * The candidate row for one confirmed-able term: the UI either confirms an
 * existing provisional entity or creates a confirmed one. Returns a descriptor;
 * the actual confirm/create stays an explicit user RPC.
 */
