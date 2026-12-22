import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { indexDir, readJsonStrict, readFailure, writeJson, withFileLock, stamp, warn, redactSecrets } from './paths.js'
import { loadPrivateIndex, readPrivateIndex, indexReadRevision, updatePrivateIndex, newMemoryId, listLibraries, getLibrary } from './state.js'
import { resolveLibrary, sessionIdOf, visibleToSession, isMemoryEligible, decayStrength } from './memory.js'
import { record } from './activity-log.js'
// Entity merge suggestions reuse the exact folding rule auto-linking already
// uses (NFKC / case / whitespace / punctuation). This is a deliberate module
// cycle: private-links.js imports the entity writers from here, but both sides
// only touch each other's bindings in function bodies, and ESM hoists the
// function declarations before either module body runs.
import { normalizeEntityName } from './private-links.js'
import { refreshEntityMentions } from './auto-link/apply.js'
import { addSuppression, suppressionSet } from './auto-link/suppression.js'
import { ENTITY_STATUS } from './auto-link/policy.js'
import { cachedGraphOverview, cachedGraphRelations } from './graph-overview.js'
import { getGraphAdjacency } from './graph-adjacency-index.js'
import { selectInjectableVersion } from './derived-evidence.js'

export const LINK_KINDS = ['relation', 'commitment', 'event', 'person', 'conflict', 'supersede']
const ENTITY_KINDS = ['person', 'place', 'thing', 'org']
// Relationship revisions are audit history, not an ever-growing data store. A
// long-lived role-play can update one relation hundreds of times; keeping all of
// it made every recall re-parse a multi-MB sidecar. The current state and its
// evidence stay intact; only the old snapshots are capped.
const RELATIONSHIP_HISTORY_LIMIT = 50
// Relationship retention is metadata, not structure: the edge stays, only its
// confidence in the sidebar/recall can fade, freeze or revive. Parameters follow
// the local, wall-clock policy used by the audit comparison; no LLM, no text.
const RELATIONSHIP_HALF_LIFE_HOURS = 24
const RELATIONSHIP_ACCESS_ALPHA = 0.05
const RELATIONSHIP_ACCESS_COOLDOWN_MS = 3_600_000

function hoursBetween(from, to) {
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

function entitiesPath(libraryId) { return path.join(indexDir(), `${libraryId}.entities.json`) }

function readEntities(libraryId) {
  const result = readJsonStrict(entitiesPath(libraryId))
  if (result.ok) {
    if (!result.value?.entities || typeof result.value.entities !== 'object' || Array.isArray(result.value.entities)) throw new Error('invalid entity store')
    return { relationships: {}, ...result.value }
  }
  if (result.missing) return { version: 1, entities: {}, relationships: {} }
  throw new Error(`cannot read entity store: ${result.error?.message || 'invalid data'}`)
}

function scopeFor(args) { return resolveLibrary({ ...args, readOnly: true }) }

// 插件自己的后台维护（实体碎片扫描/修复、启动清扫）没有会话 binding，也不携带
// 集成 grant；它们只按库 id 读写本机库，不走面向会话/工具调用的授权路径。
function maintenanceScope(libraryId) {
  const lib = getLibrary(libraryId)
  if (!lib) throw new Error(`unknown library: ${libraryId}`)
  return { libraryId: lib.id, binding: undefined }
}
function allowed(entry, exec, binding = undefined) {
  return !sessionIdOf(exec) || (isMemoryEligible(entry, { automatic: true }) && visibleToSession(entry, sessionIdOf(exec), binding))
}

function visibleEntityIds({ exec, sessionId = sessionIdOf(exec), binding, index, entities, relationships = {} }) {
  if (!sessionId) return new Set(Object.keys(entities || {}))
  const visible = new Set(Object.values(entities || {}).filter(entity => entity?.createdBySession === sessionId).map(entity => entity.id))
  const hiddenReferences = new Set()
  for (const entry of Object.values(index?.entries || {})) {
    const canRead = allowed(entry, exec, binding)
    for (const link of entry.links || []) {
      if (!Object.hasOwn(entities || {}, link?.to)) continue
      if (canRead) visible.add(link.to)
      else hiddenReferences.add(link.to)
    }
  }
  for (const relationship of Object.values(relationships || {})) {
    if (!Array.isArray(relationship?.evidenceIds) || !relationship.evidenceIds.length
      || relationship.evidenceIds.some(id => !index?.entries?.[id] || !allowed(index.entries[id], exec, binding))) continue
    const endpoints = [relationship.fromId, relationship.toId]
    if (endpoints.some(id => hiddenReferences.has(id) && !visible.has(id))) continue
    for (const id of endpoints) if (Object.hasOwn(entities || {}, id)) visible.add(id)
  }
  return visible
}

function requireVisibleEntities({ exec, binding, index, entities, relationships, ids }) {
  if (!sessionIdOf(exec)) return
  const visible = visibleEntityIds({ exec, binding, index, entities, relationships })
  if (ids.some(id => !visible.has(id))) throw new Error('unknown or inaccessible entity')
}

function relationshipVisible(relationship, { exec, binding, index, entities, relationships, visibleEntities = null }) {
  if (!relationship) return false
  if (!sessionIdOf(exec)) return true
  if (!Array.isArray(relationship.evidenceIds) || !relationship.evidenceIds.length) return false
  if (relationship.evidenceIds.some(id => !index.entries[id] || !allowed(index.entries[id], exec, binding))) return false
  const visible = visibleEntities || visibleEntityIds({ exec, binding, index, entities, relationships })
  return visible.has(relationship.fromId) && visible.has(relationship.toId)
}

function relationshipForSession(relationship, { exec, binding, index, entities, relationships }) {
  const visibleEntities = visibleEntityIds({ exec, binding, index, entities, relationships })
  const history = (Array.isArray(relationship.history) ? relationship.history : []).filter(item => {
    if (!Array.isArray(item?.evidenceIds) || !item.evidenceIds.length
      || !item.evidenceIds.every(id => index.entries[id] && allowed(index.entries[id], exec, binding))) return false
    const fromId = item.fromId ?? relationship.fromId
    const toId = item.toId ?? relationship.toId
    return visibleEntities.has(fromId) && visibleEntities.has(toId)
  })
  const selection = selectInjectableVersion({ ...relationship, versions: history }, { entries: index.entries, automatic: true })
  if (!selection.injectable) return null
  const effective = selection.fallback && selection.activeVersion
    ? { ...relationship, ...selection.activeVersion, evidenceIds: selection.activeVersion.evidenceIds || relationship.evidenceIds }
    : relationship
  return {
    ...effective, history,
    stale: selection.stale === true,
    fallback: selection.fallback === true,
    activeRevision: selection.activeRevision,
    ...(selection.reason ? { staleReason: selection.reason } : {}),
  }
}

/**
 * Entity listing with the derived `linked` flag. The visibility rule
 * is unchanged: management without a session can see every entity; a session
 * sees entities linked from visible memories or supported by visible-evidence
 * relationship snapshots, unless hidden memories also reference that entity.
 * What is new is the classification:
 *   * `linked` = referenced by an entry's links[] OR by a relationship snapshot.
 *     A snapshot counts — an entity with only a relationship and no memory link
 *     is history, not an orphan, and must not be misjudged as one.
 *   * With a session, a snapshot only counts when its evidenceIds include a
 *     memory visible in this conversation; without a session every snapshot
 *     counts (there is nobody to hide it from).
 * `linked` is derived on the fly and never written back to the entities file —
 * the startup prune (pruneOrphanEntitiesAll) stays the sole collector.
 * Optional entityId limits the response to one exact authorized row. It never
 * bypasses reference visibility or broadens the caller's library scope.
 */
export function listEntities(args) {
  const scope = scopeFor(args)
  const entityId = args?.entityId
  if (entityId !== undefined && (typeof entityId !== 'string' || !entityId.trim() || entityId.length > 256)) throw new Error('entityId must contain 1-256 characters')
  const store = readEntities(scope.libraryId)
  const index = loadPrivateIndex(scope.libraryId)
  const sessionId = sessionIdOf(args.exec)
  const visibleEntities = visibleEntityIds({ exec: args.exec, binding: scope.binding, index, entities: store.entities, relationships: store.relationships })
  const linked = new Set()
  for (const entry of Object.values(index.entries)) {
    if (!allowed(entry, args.exec)) continue
    for (const link of entry.links || []) if (Object.hasOwn(store.entities, link?.to)) linked.add(link.to)
  }
  for (const rel of Object.values(store.relationships || {})) {
    if (sessionId && !relationshipVisible(rel, { exec: args.exec, binding: scope.binding, index, entities: store.entities, relationships: store.relationships, visibleEntities })) continue
    if (rel?.fromId) linked.add(rel.fromId)
    if (rel?.toId) linked.add(rel.toId)
  }
  const selected = entityId === undefined ? Object.values(store.entities)
    : Object.hasOwn(store.entities, entityId) ? [store.entities[entityId]] : []
  const items = selected
    .filter(entity => !sessionId || visibleEntities.has(entity.id))
    .map(entity => ({
      ...entity,
      // Legacy rows have no status; they read as provisional, never confirmed.
      status: ENTITY_STATUS.includes(entity.status) ? entity.status : 'provisional',
      linked: linked.has(entity.id),
    }))
  return { items, total: items.length }
}

export function graphExport(libraryId) {
  return exportedGraph(scopeFor({ libraryId }).libraryId)
}

export function maintenanceGraphExport(libraryId) {
  return exportedGraph(maintenanceScope(libraryId).libraryId)
}

function exportedGraph(libraryId) {
  const { mergeRejections, mergeHolds, mergeReceipts, ...graph } = readEntities(libraryId)
  // Review decisions belong to this library; whole-home backups preserve them.
  return graph
}

/**
 * Rebuild the entity/relationship store a memory package came with.
 *
 * Returns the ids of entities this call actually created, tagged with `origin` (the
 * import batch). A revert needs that list: it is the difference between "remove what
 * the package brought" and "remove a person the user already knew".
 */
export function restoreGraphData(libraryId, data, memoryIdMap, { origin = null } = {}) {
  if (!data?.entities) return { createdEntityIds: [] }
  const scope = scopeFor({ libraryId })
  const entityMap = {}
  const createdEntityIds = []
  const entities = Object.entries(data.entities)
  if (entities.length > 2000) {
    // Import's existing cap remains; report counts without entity names/bodies.
    const detail = { code: 'GRAPH_IMPORT_TRUNCATED', received: entities.length, limit: 2000, dropped: entities.length - 2000 }
    warn(`graph import truncated: ${detail.received} entities exceed limit ${detail.limit}; ${detail.dropped} skipped`)
    record({ kind: 'system', level: 'warn', ok: false, scope: 'private', libraryId: scope.libraryId,
      message: '图谱导入超过实体上限，部分实体未导入', detail })
  }
  for (const [oldId, entity] of entities.slice(0, 2000)) {
    if (!/^ent[-_][a-z0-9_-]+$/i.test(oldId)) continue
    // An import is a user action: rows without a status come back confirmed, and
    // an explicit status travels with the backup unchanged.
    const restored = createEntity({
      libraryId: scope.libraryId, name: entity.name, kind: entity.kind, aliases: entity.aliases || [], origin,
      status: ENTITY_STATUS.includes(entity.status) ? entity.status : 'confirmed',
      confirmedBy: entity.confirmedBy || 'user',
    })
    entityMap[oldId] = restored.id
    if (origin && restored.origin === origin) createdEntityIds.push(restored.id)
  }
  const remap = { ...entityMap, ...memoryIdMap }
  updatePrivateIndex(libraryId, index => {
    for (const id of Object.values(memoryIdMap)) {
      const entry = index.entries[id]
      if (!entry) continue
      entry.links = (entry.links || []).map(link => ({ ...link, to: remap[link.to] || link.to }))
    }
  })
  for (const relationship of Object.values(data.relationships || {})) {
    if (!entityMap[relationship.fromId] || !entityMap[relationship.toId]) continue
    const evidenceIds = (relationship.evidenceIds || []).map(id => memoryIdMap[id]).filter(Boolean)
    if (!evidenceIds.length) continue
    updateRelationship({ libraryId, fromId: entityMap[relationship.fromId], toId: entityMap[relationship.toId], state: relationship.state, evidenceIds, reason: relationship.reason || 'Imported relationship with explicit evidence.' })
  }
  // A backup carries the whole entity store, but only the memories that made it
  // through the export/import mapping come back, so entities nothing points at
  // any more would sit in the file forever as invisible weight. Collect them
  // once the remap is done; a prune failure must not fail a restore that
  // already succeeded, and the startup sweep would catch it on the next launch.
  try {
    pruneOrphanEntities(scope.libraryId)
  } catch (error) {
    warn(`orphan entity prune after graph restore skipped: ${error?.message || error}`)
  }
  return { createdEntityIds }
}

/**
 * Undo `restoreGraphData` for one import batch: delete exactly the entities that call
 * created. Relationships hang off those entities, so `deleteEntity` cascades them; an
 * entity the user already had is untagged and therefore untouched. A failure is
 * reported per id rather than thrown, because a revert that removed the memories has
 * already done its job and half a graph is still better than an exception the caller
 * cannot act on.
 */
export function revertGraphData({ libraryId, entityIds = [] }) {
  const removed = []
  const failed = []
  for (const entityId of entityIds) {
    try {
      deleteEntity({ libraryId, entityId, force: true })
      removed.push(entityId)
    } catch (error) {
      failed.push({ entityId, error: String(error?.message || error) })
    }
  }
  return { removed, failed }
}

/**
 * `origin` tags an entity that somebody else created on this user's behalf — an
 * imported memory package, say. It exists so the import can be undone: an entity
 * that already existed before the import is returned as-is and stays untagged, so a
 * revert can never delete a person the user had added themselves.
 *
 * `status` is the auto-link assertion state. The default is
 * `provisional`: creation alone never proves a name is real, so a new row
 * produces no mention edges until a user / agent / worker confirms it. Explicit
 * creation paths (UI, import) pass `confirmed`; worker tools keep provisional
 * and let the review queue decide.
 */
export function createEntity(args) {
  return createEntityInScope(scopeFor(args), args)
}

export function maintenanceCreateEntity(args) {
  return createEntityInScope(maintenanceScope(args?.libraryId), args)
}

function createEntityInScope(scope, { exec, libraryId, name, kind = 'person', aliases = [], origin = null, status = 'provisional', confirmedBy = null }) {
  if (!ENTITY_KINDS.includes(kind)) throw new Error(`entity kind must be ${ENTITY_KINDS.join(', ')}`)
  if (!ENTITY_STATUS.includes(status)) throw new Error(`entity status must be ${ENTITY_STATUS.join(', ')}`)
  const clean = String(name || '').trim()
  if (!clean || clean.length > 120) throw new Error('entity name must contain 1-120 characters')
  const file = entitiesPath(scope.libraryId)
  return withFileLock(file, () => {
    const store = readEntities(scope.libraryId)
    const sessionId = sessionIdOf(exec)
    const index = sessionId ? loadPrivateIndex(scope.libraryId) : null
    const visible = sessionId ? visibleEntityIds({ exec, binding: scope.binding, index, entities: store.entities, relationships: store.relationships }) : null
    const existing = Object.values(store.entities).find(entity => entity.name === clean && entity.kind === kind
      && (!visible || visible.has(entity.id)))
    if (existing) return existing
    const id = newMemoryId('ent')
    const at = stamp()
    const entity = {
      id, name: clean, kind, aliases: normalizeAliases(aliases), status,
      createdAt: at, updatedAt: at,
      ...(sessionId ? { createdBySession: sessionId } : {}),
      ...(origin ? { origin: String(origin) } : {}),
      ...(status === 'confirmed' ? { confirmedAt: at, confirmedBy: String(confirmedBy || 'user') } : {}),
    }
    store.entities[id] = entity
    writeJson(file, store)
    return entity
  })
}

/**
 * Explicit confirmation is the only way an entity becomes `confirmed`. The write
 * is followed by one incremental mention pass for that entity, so existing
 * memories gain their edges immediately instead of waiting for the next
 * consolidation.
 */
export function confirmEntities({ exec, libraryId, entityIds, by = 'user', assertCurrent } = {}) {
  const scope = scopeFor({ exec, libraryId })
  const ids = [...new Set((Array.isArray(entityIds) ? entityIds : []).map(id => String(id || '').trim()).filter(Boolean))]
  if (!ids.length) throw new Error('entityIds must name at least one entity')
  if (!['user', 'agent', 'worker'].includes(by)) throw new Error('confirmation actor must be user, agent or worker')
  const file = entitiesPath(scope.libraryId)
  const confirmed = []
  // Already-confirmed rows are refreshed too: if they were confirmed while the
  // mode was 'off', status changed but no edge was written. Re-confirming (or the
  // deterministic switch below) must be able to backfill, idempotently.
  const refreshTargets = []
  withFileLock(file, () => {
    const store = readEntities(scope.libraryId)
    const index = loadPrivateIndex(scope.libraryId)
    requireVisibleEntities({ exec, binding: scope.binding, index, entities: store.entities, relationships: store.relationships, ids })
    assertCurrent?.()
    const at = stamp()
    for (const id of ids) {
      const entity = store.entities[id]
      if (!entity || typeof entity !== 'object') throw new Error(`unknown entity: ${id}`)
      if (entity.status === 'archived') continue
      if (entity.status === 'confirmed') { refreshTargets.push(entity); continue }
      entity.status = 'confirmed'
      entity.origin = by
      entity.confirmedAt = at
      entity.confirmedBy = by
      entity.updatedAt = at
      confirmed.push(entity)
      refreshTargets.push(entity)
    }
    if (confirmed.length) writeJson(file, store)
  })
  let suppression = null
  try { suppression = suppressionSet(scope.libraryId) } catch {}
  let entities = 0
  for (const entity of refreshTargets) {
    try {
      const result = refreshEntityMentions({ libraryId: scope.libraryId, entity, suppression, sessionId: sessionIdOf(exec) })
      entities += result.added + result.updated
    } catch (error) {
      warn(`mention refresh after entity confirmation skipped: ${error?.message || error}`)
    }
  }
  return { confirmed: confirmed.map(entity => entity.id), skipped: ids.length - confirmed.length, entities }
}

/**
 * One-time grading of pre-status entity rows. It never confirms on
 * statistical evidence: an old row is `confirmed` only when somebody had already
 * asserted it (origin user/agent/worker, or a non-auto link points at it), and
 * everything else becomes `provisional`. Callers pass `apply:false` for dry runs.
 */
export function gradeLegacyEntities({ libraryId, apply = false } = {}) {
  const scope = scopeFor({ libraryId })
  const file = entitiesPath(scope.libraryId)
  return withFileLock(file, () => {
    const store = readEntities(scope.libraryId)
    const asserted = new Set()
    try {
      for (const entry of Object.values(loadPrivateIndex(scope.libraryId).entries || {})) {
        for (const link of entry.links || []) {
          if (link?.to && link.source !== 'auto') asserted.add(link.to)
        }
      }
    } catch {}
    const result = { scanned: 0, changed: 0, provisional: 0, confirmed: 0, applied: apply === true }
    const at = stamp()
    for (const entity of Object.values(store.entities || {})) {
      result.scanned += 1
      if (!ENTITY_STATUS.includes(entity.status)) {
        const protectedRow = ['user', 'agent', 'worker'].includes(entity.origin) || asserted.has(entity.id)
        const status = protectedRow ? 'confirmed' : 'provisional'
        result[status] += 1
        if (apply) {
          entity.status = status
          if (status === 'confirmed') {
            entity.confirmedAt = entity.confirmedAt || at
            entity.confirmedBy = entity.confirmedBy || (['user', 'agent', 'worker'].includes(entity.origin) ? entity.origin : 'user')
          }
          entity.updatedAt = at
          result.changed += 1
        }
        continue
      }
      if (entity.status === 'confirmed') result.confirmed += 1
      if (entity.status === 'provisional') result.provisional += 1
    }
    if (apply && result.changed) writeJson(file, store)
    return result
  })
}

function normalizeAliases(aliases) {
  if (!Array.isArray(aliases) || aliases.some(alias => typeof alias !== 'string')) throw new Error('aliases must be an array of strings')
  return [...new Set(aliases.map(alias => alias.trim()).filter(Boolean))].slice(0, 30).map(alias => alias.slice(0, 120))
}

export function renameEntity({ exec, libraryId, entityId, name, aliases = [], kind, expectedUpdatedAt }) {
  const scope = scopeFor({ exec, libraryId })
  const clean = String(name || '').trim()
  if (!clean || clean.length > 120) throw new Error('entity name must contain 1-120 characters')
  const file = entitiesPath(scope.libraryId)
  const entity = withFileLock(file, () => {
    const store = readEntities(scope.libraryId)
    const index = loadPrivateIndex(scope.libraryId)
    requireVisibleEntities({ exec, binding: scope.binding, index, entities: store.entities, relationships: store.relationships, ids: [entityId] })
    const row = store.entities[entityId]
    if (!row) throw new Error('unknown entity')
    if (expectedUpdatedAt !== undefined && row.updatedAt !== expectedUpdatedAt) throw new Error('entity changed; refresh before editing')
    const cleanAliases = normalizeAliases(aliases)
    if (kind !== undefined && !ENTITY_KINDS.includes(kind)) throw new Error('invalid entity kind')
    if (kind !== undefined && kind !== row.kind) {
      if (row.status === 'confirmed' || row.status === 'archived') throw new Error('only provisional entity types can be changed')
      if (sessionIdOf(exec) && Object.values(index.entries).some(entry => (entry.links || []).some(link => link.to === entityId) && !allowed(entry, exec, scope.binding))) {
        throw new Error('entity has inaccessible references')
      }
      if (kind !== 'person') updatePrivateIndex(scope.libraryId, fresh => {
        for (const entry of Object.values(fresh.entries)) for (const link of entry.links || []) {
          if (link.to === entityId && link.kind === 'person') link.kind = 'relation'
        }
      })
      row.kind = kind
    }
    row.name = clean
    row.aliases = cleanAliases
    row.updatedAt = stamp()
    writeJson(file, store)
    return row
  })
  // A confirmed entity's mention edges cite surfaces by name; rename/alias edits
  // must collect the stale ones and attach the new ones immediately.
  if (entity.status === 'confirmed') {
    let suppression = null
    try { suppression = suppressionSet(scope.libraryId) } catch {}
    try {
      refreshEntityMentions({ libraryId: scope.libraryId, entity, suppression, sessionId: sessionIdOf(exec), operation: 'auto-link-rename' })
    } catch (error) {
      warn(`mention refresh after entity rename skipped: ${error?.message || error}`)
    }
  }
  return entity
}

// What keeps an entity alive. Edges only live in one direction: an entry's
// links[] names the entity, the entity stores nothing back. On top of that,
// relationship snapshots (same file, keyed by the endpoint pair) describe the
// pair with history and evidence that outlive the individual entries — deleting
// an endpoint would leave a snapshot whose endpoints no longer resolve, so a
// snapshot counts as a reference too. An entity referenced by neither is an
// *orphan*: unreachable except as a graph placeholder, and safe to collect.
// Orphans come from old builds whose permanent delete dropped the memory row
// without cascading, and from partial backups.

/**
 * Remove every entity in one library that no entry links to and no relationship
 * snapshot references. Idempotent: on healthy data it writes nothing. Returns
 * `{ removed, total }` with the removed entity ids.
 *
 * `keep` names ids that must survive even while unreferenced — a merge passes
 * its target, because folding sources into a row and then collecting that row
 * would silently undo the merge when the pair had no edges yet.
 */
export function pruneOrphanEntities(libraryId, keep = []) {
  // 启动清扫与删除/合并后的级联都是内部维护：没有会话 binding，也不该因
  // 文件夹开关或集成 grant 被挡在门外。
  const scope = maintenanceScope(libraryId)
  const file = entitiesPath(scope.libraryId)
  const protectedIds = new Set(Array.isArray(keep) ? keep : [])
  return withFileLock(file, () => {
    const store = readEntities(scope.libraryId)
    const ids = Object.keys(store.entities)
    if (!ids.length) return { removed: [], total: 0 }
    const referenced = new Set()
    for (const entry of Object.values(readPrivateIndex(scope.libraryId).entries || {})) {
      for (const link of entry.links || []) referenced.add(link.to)
    }
    for (const relationship of Object.values(store.relationships || {})) {
      referenced.add(relationship.fromId)
      referenced.add(relationship.toId)
    }
    const removed = ids.filter(id => !referenced.has(id) && !protectedIds.has(id))
    // Write only when something actually goes, so the common case never touches
    // the file (mtime-based caches, backups and concurrent readers all benefit).
    if (removed.length) {
      for (const id of removed) delete store.entities[id]
      writeJson(file, store)
    }
    return { removed, total: ids.length }
  })
}

/**
 * The startup sweep: run pruneOrphanEntities over every active library. One
 * corrupt store must not stop the rest, so per-library failures are collected
 * instead of thrown; the caller decides how to log them. Archived libraries are
 * deliberately left alone (frozen user data — restoring one runs the prune via
 * restoreGraphData anyway). Returns `{ scanned, removed, failed }`.
 */
export function pruneOrphanEntitiesAll() {
  const libraries = listLibraries()
  const result = { scanned: libraries.length, removed: 0, failed: [] }
  for (const library of libraries) {
    try {
      result.removed += pruneOrphanEntities(library.id).removed.length
    } catch (error) {
      result.failed.push({ libraryId: library.id, error: String(error?.message || error) })
    }
  }
  return result
}

/**
 * Delete an entity. This is graph bookkeeping, not a memory write: the entity
 * row goes, no memory text is touched. An entity still referenced by links or
 * relationship snapshots is refused by default — silently deleting it would
 * turn every one of those edges into a `[deleted]` placeholder and rewrite what
 * those memories are *about*. `force` deletes through that: inbound links are
 * removed from every entry (not session-filtered — a link left behind in an
 * entry this conversation cannot see would dangle exactly the way this guard
 * exists to prevent, and the entry text itself is untouched) and relationship
 * snapshots on the endpoints are dropped with their history, which is the loss
 * `force` is asking for. Index links are cleaned before the entity row so a
 * crash between the two writes leaves at worst a collectable orphan, never a
 * link to an entity that is already gone.
 */
export function deleteEntity({ exec, libraryId, entityId, force = false }) {
  const scope = scopeFor({ exec, libraryId })
  if (!entityId || typeof entityId !== 'string') throw new Error('entityId is required')
  const file = entitiesPath(scope.libraryId)
  const removedAuto = []
  const result = withFileLock(file, () => withFileLock(path.join(indexDir(), `${scope.libraryId}.json`), () => {
    const store = readEntities(scope.libraryId)
    const index = loadPrivateIndex(scope.libraryId)
    requireVisibleEntities({ exec, binding: scope.binding, index, entities: store.entities, relationships: store.relationships, ids: [entityId] })
    if (!store.entities[entityId]) throw new Error(sessionIdOf(exec) ? 'unknown or inaccessible entity' : 'unknown entity')
    let inbound = 0
    let inaccessibleInbound = false
    for (const entry of Object.values(index.entries || {})) {
      for (const link of entry.links || []) if (link.to === entityId) {
        inbound += 1
        if (sessionIdOf(exec) && !allowed(entry, exec, scope.binding)) inaccessibleInbound = true
      }
    }
    // 关系快照的 key 是 JSON.stringify([fromId, toId])。旧数据、备份恢复或手写
    // 导入都可能带非 JSON key——这里必须和 mergeEntities 同口径地跳过损坏 key，
    // 否则一个坏 key 会让整次删除抛 SyntaxError（RPC 直接失败），而它本来只是
    // 一条读不懂的历史。跳过 = 保留：损坏 key 不参与删除，也就不会被静默丢掉。
    const relationshipKeys = Object.keys(store.relationships || {})
      .filter(key => {
        let endpoints
        try { endpoints = JSON.parse(key) } catch { return false }
        if (!Array.isArray(endpoints) || endpoints.length !== 2) return false
        const [from, to] = endpoints
        return from === entityId || to === entityId
      })
    if (sessionIdOf(exec)) {
      if (inaccessibleInbound || relationshipKeys.some(key => !relationshipVisible(store.relationships[key], {
        exec, binding: scope.binding, index, entities: store.entities, relationships: store.relationships,
      }))) throw new Error('entity has inaccessible references')
    }
    if ((inbound || relationshipKeys.length) && !force) {
      const parts = []
      if (inbound) parts.push(`${inbound} link(s) point at it`)
      if (relationshipKeys.length) parts.push(`${relationshipKeys.length} relationship snapshot(s) reference it`)
      throw new Error(`entity is still referenced: ${parts.join(' and ')}; remove the links first or pass force to delete the entity with them`)
    }
    let removedLinks = 0
    if (inbound) {
      updatePrivateIndex(scope.libraryId, fresh => {
        for (const [fromId, entry] of Object.entries(fresh.entries)) {
          if (!Array.isArray(entry.links) || !entry.links.some(link => link.to === entityId)) continue
          if (sessionIdOf(exec) && !allowed(entry, exec, scope.binding)) throw new Error('entity has inaccessible references')
          const kept = entry.links.filter(link => {
            if (link.to !== entityId) return true
            if (link.source === 'auto') {
              removedAuto.push({
                from: fromId, to: entityId, kind: link.kind,
                rule: link.evidence?.rule || 'auto',
              })
            }
            return false
          })
          removedLinks += entry.links.length - kept.length
          entry.links = kept
        }
      })
    }
    for (const key of relationshipKeys) delete store.relationships[key]
    delete store.entities[entityId]
    writeJson(file, store)
    return { entityId, deleted: true, removedLinks, removedRelationships: relationshipKeys.length }
  }))
  // Revoking an entity must not let the next consolidation resurrect its auto
  // edges; the exact edge keys go into the suppression table.
  if (removedAuto.length) {
    try { addSuppression(scope.libraryId, removedAuto, { by: 'user' }) } catch (error) {
      warn(`link suppression after entity delete skipped: ${error?.message || error}`)
    }
  }
  return result
}

/**
 * Merge one or more source entities into a target entity inside the same
 * library. This is graph bookkeeping, not a memory write: no memory text or
 * vector is touched, links only change the entity id they point at.
 *
 * Lock order follows deleteEntity exactly: the entity file lock is taken first
 * and the private index lock is nested inside it (withFileLock is re-entrant,
 * and no path takes the index lock before the entity lock, so this order cannot
 * deadlock). The index remap is written *before* the source rows are deleted:
 * a crash between the two writes leaves at worst collectable entities behind,
 * never a surviving link that points at an entity that is already gone.
 *
 * Dedupe after remapping keeps the edge that already pointed at the target (or,
 * with no such edge, the first remapped one), and carries an `auto` marker over
 * from a dropped duplicate so the graph view keeps its badge. Relationship
 * snapshots are re-keyed on the target; an existing target-side snapshot wins
 * and the discarded source key is reported in `relationships.conflicts`.
 */
export function mergeEntities(args) {
  return mergeEntitiesInScope(scopeFor(args), args)
}

export function maintenanceMergeEntities(args) {
  return mergeEntitiesInScope(maintenanceScope(args?.libraryId), args)
}

function mergeEntitiesInScope(scope, { exec, libraryId, targetId, sourceIds, reviewToken } = {}) {
  if (typeof targetId !== 'string' || !targetId.trim()) throw new Error('targetId is required')
  const target = targetId.trim()
  if (!Array.isArray(sourceIds) || !sourceIds.length) throw new Error('sourceIds must be a non-empty array of entity ids')
  const sources = []
  const seen = new Set()
  for (const raw of sourceIds) {
    if (typeof raw !== 'string' || !raw.trim()) throw new Error('sourceIds must contain entity ids')
    const id = raw.trim()
    if (id === target) throw new Error('target entity cannot be one of its own sources')
    if (seen.has(id)) continue
    seen.add(id)
    sources.push(id)
  }
  if (!sources.length) throw new Error('sourceIds must name at least one entity')
  const file = entitiesPath(scope.libraryId)
  let targetName = target
  let mergedEntity = null
  const result = withFileLock(file, () => withFileLock(path.join(indexDir(), `${scope.libraryId}.json`), () => {
    const store = readEntities(scope.libraryId)
    const index = loadPrivateIndex(scope.libraryId)
    requireVisibleEntities({ exec, binding: scope.binding, index, entities: store.entities, relationships: store.relationships, ids: [target, ...sources] })
    const targetEntity = store.entities[target]
    if (!targetEntity || typeof targetEntity !== 'object') throw new Error(sessionIdOf(exec) ? 'unknown or inaccessible entity' : `unknown entity: ${target}`)
    targetName = String(targetEntity.name || target)
    const sourceEntities = []
    for (const id of sources) {
      const entity = store.entities[id]
      if (!entity || typeof entity !== 'object') throw new Error(sessionIdOf(exec) ? 'unknown or inaccessible entity' : `unknown entity: ${id}`)
      if (entity.kind !== targetEntity.kind) {
        throw new Error(`cannot merge entities of different kinds: ${targetEntity.kind || 'unknown'} vs ${entity.kind || 'unknown'}`)
      }
      sourceEntities.push(entity)
    }
    if (sessionIdOf(exec)) {
      const sourceSet = new Set(sources)
      if (Object.values(index.entries || {}).some(entry =>
        (entry.links || []).some(link => sourceSet.has(link?.to)) && !allowed(entry, exec, scope.binding))) {
        throw new Error('entities have inaccessible references')
      }
      if (Object.values(store.relationships || {}).some(relationship =>
        (sourceSet.has(relationship?.fromId) || sourceSet.has(relationship?.toId))
          && !relationshipVisible(relationship, { exec, binding: scope.binding, index, entities: store.entities, relationships: store.relationships }))) {
        throw new Error('entities have inaccessible references')
      }
      for (const [key, relationship] of Object.entries(store.relationships || {})) {
        if (!relationship || typeof relationship !== 'object') continue
        let endpoints
        try { endpoints = JSON.parse(key) } catch { continue }
        if (!Array.isArray(endpoints) || endpoints.length !== 2 || !endpoints.some(id => sourceSet.has(id))) continue
        const next = endpoints.map(id => sourceSet.has(id) ? target : id)
        if (next[0] === next[1]) continue
        const existing = store.relationships[JSON.stringify(next)]
        if (existing && !relationshipVisible(existing, {
          exec, binding: scope.binding, index, entities: store.entities, relationships: store.relationships,
        })) throw new Error('entities have inaccessible references')
      }
    }
    if (reviewToken !== undefined) {
      if (sourceEntities.length !== 1) throw new Error('a candidate review token requires exactly one source entity')
      assertMergeReviewToken(scope.libraryId, mergeReviewRow(sourceEntities[0]), mergeReviewRow(targetEntity), reviewToken)
    }

    // Union of names: the target's own name stays the display name, every
    // source name becomes an alias, and the shared normalizer trims, dedupes
    // and caps at 30. Anything beyond the cap is reported, not silently lost.
    const rawAliases = [
      ...(Array.isArray(targetEntity.aliases) ? targetEntity.aliases : []),
      ...sourceEntities.flatMap(entity => [entity.name, ...(Array.isArray(entity.aliases) ? entity.aliases : [])]),
    ].filter(alias => typeof alias === 'string')
    const aliasUnion = [...new Set(rawAliases.map(alias => alias.trim()).filter(Boolean))]
    const aliases = normalizeAliases(aliasUnion)
    const droppedAliases = aliasUnion.slice(aliases.length)

    const sourceSet = new Set(sources)
    let remappedLinks = 0
    let duplicateLinks = 0
    updatePrivateIndex(scope.libraryId, index => {
      if (sessionIdOf(exec) && Object.values(index.entries || {}).some(entry =>
        (entry.links || []).some(link => sourceSet.has(link?.to)) && !allowed(entry, exec, scope.binding))) {
        throw new Error('entities have inaccessible references')
      }
      for (const entry of Object.values(index.entries || {})) {
        const links = Array.isArray(entry.links) ? entry.links : null
        if (!links || !links.some(link => link && sourceSet.has(link.to))) continue
        // Kinds already present on the target win the dedupe; every remapped
        // edge of such a kind is a duplicate, and an `auto` marker survives on
        // the retained edge even when the dropped copy was the auto one.
        const targetKinds = new Set()
        for (const link of links) if (link && link.to === target) targetKinds.add(link.kind)
        const autoKinds = new Set()
        const nextLinks = []
        for (const link of links) {
          if (!link || !sourceSet.has(link.to)) { nextLinks.push(link); continue }
          remappedLinks += 1
          if (targetKinds.has(link.kind)) {
            duplicateLinks += 1
            if (link.source === 'auto') autoKinds.add(link.kind)
            continue
          }
          targetKinds.add(link.kind)
          // An auto mention edge cites the entity it was built for; the merged
          // row inherits those citations so a later refresh can find them.
          const remapped = { ...link, to: target }
          if (remapped.evidence && sourceSet.has(remapped.evidence.entityId)) {
            remapped.evidence = { ...remapped.evidence, entityId: target }
          }
          nextLinks.push(remapped)
        }
        for (const kind of autoKinds) {
          const at = nextLinks.findIndex(item => item && item.to === target && item.kind === kind)
          if (at >= 0 && !nextLinks[at].source) nextLinks[at] = { ...nextLinks[at], source: 'auto' }
        }
        entry.links = nextLinks
      }
    })

    // Re-key snapshots: replace source endpoints with the target, keep an
    // existing target-side snapshot untouched (it is the history written under
    // the real pair), and drop self-loops a merge would create. The whole
    // snapshot object, history included, moves unchanged.
    const relationships = { moved: 0, conflicts: [] }
    for (const key of Object.keys(store.relationships || {})) {
      const snapshot = store.relationships[key]
      if (!snapshot || typeof snapshot !== 'object') continue
      let endpoints
      try { endpoints = JSON.parse(key) } catch { continue }
      if (!Array.isArray(endpoints) || endpoints.length !== 2) continue
      const [fromId, toId] = endpoints
      if (!sourceSet.has(fromId) && !sourceSet.has(toId)) continue
      const nextFrom = sourceSet.has(fromId) ? target : fromId
      const nextTo = sourceSet.has(toId) ? target : toId
      if (nextFrom === nextTo) {
        delete store.relationships[key]
        relationships.conflicts.push({ key, reason: 'self' })
        continue
      }
      const nextKey = JSON.stringify([nextFrom, nextTo])
      if (store.relationships[nextKey]) {
        delete store.relationships[key]
        relationships.conflicts.push({ key, reason: 'existing-target', keptKey: nextKey })
        continue
      }
      delete store.relationships[key]
      store.relationships[nextKey] = { ...snapshot, fromId: nextFrom, toId: nextTo }
      relationships.moved += 1
    }

    targetEntity.aliases = aliases
    // A merge is an assertion union: folding a confirmed source into a
    // provisional target confirms the surviving row. An archived target keeps
    // its archived state — the user retired that identity on purpose.
    const confirmedSource = sourceEntities.find(entity => entity.status === 'confirmed')
    if (confirmedSource && (!targetEntity.status || targetEntity.status === 'provisional')) {
      targetEntity.status = 'confirmed'
      targetEntity.confirmedAt = confirmedSource.confirmedAt || stamp()
      targetEntity.confirmedBy = confirmedSource.confirmedBy || 'user'
      if (!targetEntity.origin) targetEntity.origin = confirmedSource.origin || 'user'
    } else if (!ENTITY_STATUS.includes(targetEntity.status)) {
      targetEntity.status = 'provisional'
    }
    targetEntity.updatedAt = stamp()
    for (const id of sources) delete store.entities[id]
    // The source disappears on merge. Only an exact receipt written in the
    // same transaction distinguishes this from a rename, deletion or lost view.
    if (reviewToken !== undefined) {
      const receipts = Array.isArray(store.mergeReceipts) ? store.mergeReceipts : []
      store.mergeReceipts = [...receipts.slice(-999), { sourceId: sources[0], targetId: target, reviewToken }]
    }
    writeJson(file, store)
    // Safety net: a source may have been kept alive only by a snapshot that the
    // merge dropped. The same lock is re-entered, so this cannot race the write
    // above; a prune failure must not turn a completed merge into an error. The
    // target is protected — an unreferenced pair is still a legitimate merge and
    // collecting the row it just merged into would undo it.
    try { pruneOrphanEntities(scope.libraryId, [target]) } catch (error) {
      warn(`orphan entity prune after entity merge skipped: ${error?.message || error}`)
    }
    mergedEntity = targetEntity
    return { targetId: target, merged: sources, aliases, droppedAliases, remappedLinks, duplicateLinks, relationships }
  }))

  // The merged row now owns the union of names; recompute its mention edges so
  // citations point at the surviving entity and new aliases take effect.
  if (mergedEntity?.status === 'confirmed') {
    let suppression = null
    try { suppression = suppressionSet(scope.libraryId) } catch {}
    try {
      result.mentionRefresh = refreshEntityMentions({
        libraryId: scope.libraryId, entity: mergedEntity, suppression, sessionId: sessionIdOf(exec), operation: 'auto-link-merge',
      })
    } catch (error) {
      warn(`mention refresh after entity merge skipped: ${error?.message || error}`)
    }
  }
  // The merge is already durable; the activity log is diagnostics and is
  // fail-open by design, so it must never decide the result.
  try {
    record({
      kind: 'write', scope: 'private', libraryId: scope.libraryId, ok: true,
      message: `实体合并：「${targetName}」并入完成（${sources.length} 个来源）`,
      detail: {
        op: 'entity-merge', targetId: target, merged: sources,
        remappedLinks: result.remappedLinks, duplicateLinks: result.duplicateLinks,
        movedRelationships: result.relationships.moved,
        relationshipConflicts: result.relationships.conflicts.length,
        aliases: result.aliases.length, droppedAliases: result.droppedAliases.length,
      },
      refs: [target, ...sources],
    })
  } catch {}
  return result
}

const SUGGEST_LIMIT = 20

function compareText(a, b) { return a < b ? -1 : a > b ? 1 : 0 }

// Bounded Levenshtein. Row minima never decrease, so once a row's best cell is
// already above the budget the remaining rows cannot recover; scanning stops.
function withinEditDistance(a, b, max) {
  if (a === b) return true
  if (Math.abs(a.length - b.length) > max) return false
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i]
    let best = i
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      const value = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost)
      current[j] = value
      if (value < best) best = value
    }
    if (best > max) return false
    previous = current
  }
  return previous[b.length] <= max
}

/** Pure-read helper: does this CJK pair look like one name written two ways? */
// 同一个人常被写成全称、昵称和单字称呼（顾清欢 / 欢欢 / 晴），三种表面互不包含、
// 编辑距离又太远，于是各自成节点。只在「一端收尾、另一端起头」的共享字串上提议合并，
// 并要求较长一侧去掉重叠后还剩两个字——空气/气候这种共用一个字的词对不提议。
// 永远是候选，由用户点两次确认，绝不自动合并。
function isNameCorePair(shorter, longer) {
  const cjkOnly = value => /^[\u3400-\u9fff\uf900-\ufaff]+$/u.test(value)
  if (!cjkOnly(shorter) || !cjkOnly(longer)) return false
  if (longer.length > 5) return false
  if (shorter.length === 1) return longer.includes(shorter)
  const overlap = (first, second) => {
    for (let size = Math.min(first.length, second.length); size >= 1; size -= 1) {
      if (first.slice(-size) === second.slice(0, size)) return size
    }
    return 0
  }
  const shared = Math.max(overlap(shorter, longer), overlap(longer, shorter))
  return shared >= 1 && longer.length - shared >= 2
}

const MERGE_REASON_ORDER = { containment: 0, 'edit-distance': 1, 'name-core': 2 }
const MERGE_REJECTION_LIMIT = 1000
export const MERGE_SCAN_PAIR_LIMIT = 4096

function entityMergePair(a, b) {
  if (a.kind !== b.kind || a.key === b.key) return null
  const aIsLonger = a.key.length > b.key.length || (a.key.length === b.key.length && a.id < b.id)
  const longer = aIsLonger ? a : b
  const shorter = aIsLonger ? b : a
  let reason = null
  if (shorter.key.length >= 2 && longer.key.includes(shorter.key)) reason = 'containment'
  else if (shorter.key.length >= 3 && longer.key.length - shorter.key.length <= 2
    && withinEditDistance(shorter.key, longer.key, 2)) reason = 'edit-distance'
  else if (isNameCorePair(shorter.key, longer.key)) reason = 'name-core'
  return reason ? { sourceId: shorter.id, targetId: longer.id, reason, sourceKey: shorter.key, targetKey: longer.key } : null
}

function mergeReviewIdentity(a, b) {
  const rows = [a, b].sort((x, y) => compareText(x.id, y.id))
  return {
    key: JSON.stringify(rows.map(row => row.id)),
    signature: createHash('sha256').update(JSON.stringify(rows.map(row => [row.id, row.kind, row.key]))).digest('hex'),
  }
}

function mergeReviewToken(libraryId, signature) {
  return createHash('sha256').update(JSON.stringify([libraryId, signature])).digest('hex')
}

function assertMergeReviewToken(libraryId, a, b, token) {
  if (!a || !b || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)
    || token !== mergeReviewToken(libraryId, mergeReviewIdentity(a, b).signature)) {
    throw Object.assign(new Error('entity merge candidate changed; refresh before confirming'), { code: 'ENTITY_MERGE_CANDIDATE_CHANGED' })
  }
}

function mergeReviewRow(entity) {
  if (!entity || typeof entity !== 'object' || typeof entity.id !== 'string') return null
  const key = normalizeEntityName(entity.name)
  return key ? { id: entity.id, kind: String(entity.kind || ''), key } : null
}

function currentMergeRejections(store) {
  const valid = Object.create(null)
  if (!store.mergeRejections || typeof store.mergeRejections !== 'object' || Array.isArray(store.mergeRejections)) return valid
  for (const [key, record] of Object.entries(store.mergeRejections)) {
    if (!record || typeof record !== 'object') continue
    const a = Object.hasOwn(store.entities, record.sourceId) ? mergeReviewRow(store.entities[record.sourceId]) : null
    const b = Object.hasOwn(store.entities, record.targetId) ? mergeReviewRow(store.entities[record.targetId]) : null
    if (!a || !b || a.id === b.id || !entityMergePair(a, b)) continue
    const identity = mergeReviewIdentity(a, b)
    if (identity.key === key && identity.signature === record.signature) valid[key] = record
  }
  return valid
}

// Hash linked evidence once per snapshot so a hold expires when its evidence
// changes, without comparing every held pair against every memory again.
function mergeHoldEvidence(index, store) {
  const byEntity = new Map()
  const add = (id, row) => {
    if (!byEntity.has(id)) byEntity.set(id, [])
    byEntity.get(id).push(row)
  }
  for (const [id, entry] of Object.entries(index.entries || {})) {
    const entities = [...new Set((entry.links || []).map(link => link?.to).filter(to => store.entities[to]))]
    if (!entities.length) continue
    const { title, content, status, domain, visibility, context, storyline_id, branch_id, known_by, links } = entry
    const hash = createHash('sha256').update(JSON.stringify({ title, content, status, domain, visibility,
      context, storyline_id, branch_id, known_by, links })).digest('hex')
    for (const to of entities) add(to, ['memory', id, hash])
  }
  for (const [id, relation] of Object.entries(store.relationships || {})) {
    const { fromId, toId, state, reason, evidenceIds, status } = relation
    const hash = createHash('sha256').update(JSON.stringify({ fromId, toId, state, reason, evidenceIds, status })).digest('hex')
    for (const to of new Set([relation.fromId, relation.toId])) add(to, ['relationship', id, hash])
  }
  return ids => {
    const rows = new Map()
    for (const id of ids) for (const row of byEntity.get(id) || []) rows.set(JSON.stringify(row.slice(0, 2)), row)
    const evidence = [...rows.values()].sort((a, b) => compareText(JSON.stringify(a), JSON.stringify(b)))
    const entities = ids.slice().sort(compareText).map(id => {
      const entity = store.entities[id]
      return [id, entity?.name, entity?.kind, entity?.aliases, entity?.status]
    })
    return { signature: createHash('sha256').update(JSON.stringify([entities, evidence])).digest('hex'),
      evidenceIds: [...new Set([...evidence.filter(row => row[0] === 'memory').map(row => row[1]),
        ...evidence.filter(row => row[0] === 'relationship').flatMap(row => store.relationships[row[1]]?.evidenceIds || [])])] }
  }
}

function currentMergeHolds(store, index, exec, binding) {
  const valid = Object.create(null)
  if (!store.mergeHolds || typeof store.mergeHolds !== 'object' || Array.isArray(store.mergeHolds)) return valid
  const fingerprint = mergeHoldEvidence(index, store)
  for (const [key, hold] of Object.entries(store.mergeHolds)) {
    if (!hold || !Array.isArray(hold.evidenceIds)) continue
    const rows = [hold.sourceId, hold.targetId].map(id => Object.hasOwn(store.entities, id) ? mergeReviewRow(store.entities[id]) : null)
    if (rows.some(row => !row) || !entityMergePair(...rows)) continue
    const identity = mergeReviewIdentity(...rows)
    if (identity.key !== key || identity.signature !== hold.signature
      || fingerprint([hold.sourceId, hold.targetId]).signature !== hold.evidenceSignature) continue
    // A reason written in another context is visible only while all evidence
    // used there is also visible here. Management may inspect all local holds.
    if (sessionIdOf(exec) && hold.evidenceIds.some(id => !index.entries[id] || !allowed(index.entries[id], exec, binding))) continue
    valid[key] = hold
  }
  return valid
}

export function holdEntityMergeReview({ exec, libraryId, sourceId, targetId, reviewToken, reason, confidence } = {}) {
  const scope = scopeFor({ exec, libraryId })
  const file = entitiesPath(scope.libraryId)
  return withFileLock(file, () => {
    const store = readEntities(scope.libraryId), index = loadPrivateIndex(scope.libraryId)
    const ids = [sourceId, targetId]
    requireVisibleEntities({ exec, binding: scope.binding, index, entities: store.entities, relationships: store.relationships, ids })
    const rows = ids.map(id => Object.hasOwn(store.entities, id) ? mergeReviewRow(store.entities[id]) : null)
    assertMergeReviewToken(scope.libraryId, ...rows, reviewToken)
    if (!entityMergePair(...rows)) throw new Error('entities are no longer a merge candidate; refresh the graph')
    const identity = mergeReviewIdentity(...rows)
    const holds = currentMergeHolds(store, index)
    if (!holds[identity.key] && Object.keys(holds).length >= MERGE_REJECTION_LIMIT) throw new Error('entity review holds reached the 1000-pair limit')
    const evidence = mergeHoldEvidence(index, store)(ids)
    holds[identity.key] = { sourceId, targetId, signature: identity.signature, evidenceSignature: evidence.signature,
      evidenceIds: evidence.evidenceIds.filter(id => index.entries[id] && allowed(index.entries[id], exec, scope.binding)),
      reason: redactSecrets(String(reason || '')).slice(0, 500), confidence, updatedAt: stamp() }
    store.mergeHolds = holds
    writeJson(file, store)
    return { ok: true, decision: 'hold', pendingUserReview: true, sourceId, targetId }
  })
}

export function pendingEntityReviewPairs({ exec, libraryId, pairs = [], verify = false } = {}) {
  const scope = scopeFor({ exec, libraryId }), store = readEntities(scope.libraryId), index = loadPrivateIndex(scope.libraryId)
  const visible = visibleEntityIds({ exec, binding: scope.binding, index, entities: store.entities, relationships: store.relationships })
  const holds = currentMergeHolds(store, index, exec, scope.binding), rejected = currentMergeRejections(store)
  return pairs.filter(pair => {
    const rows = [pair.sourceId, pair.targetId].map(id => visible.has(id) ? mergeReviewRow(store.entities[id]) : null)
    if (rows.some(row => !row) || !entityMergePair(...rows)) {
      if (!verify) return false
      return Boolean(store.entities[pair.sourceId]) || !Array.isArray(store.mergeReceipts)
        || !store.mergeReceipts.some(receipt => receipt?.sourceId === pair.sourceId && receipt.targetId === pair.targetId
          && pair.reviewToken && receipt.reviewToken === pair.reviewToken)
    }
    const { key, signature } = mergeReviewIdentity(...rows)
    if (verify && pair.reviewToken !== mergeReviewToken(scope.libraryId, signature)) return true
    return !holds[key] && !rejected[key]
  })
}

/** A reversible user decision about one pair, never a merge or memory deletion. */
export function setEntityMergeRejection({ exec, libraryId, sourceId, targetId, rejected, confirmed, reviewToken } = {}) {
  if (confirmed !== true) throw new Error('reviewing an entity merge candidate requires explicit confirmation')
  if (typeof rejected !== 'boolean') throw new Error('rejected must be a boolean')
  if (typeof reviewToken !== 'string' || !/^[a-f0-9]{64}$/.test(reviewToken)) throw new Error('reviewToken is required; refresh the entity merge candidates')
  const ids = [sourceId, targetId].map(id => typeof id === 'string' ? id.trim() : '')
  if (ids.some(id => !/^ent[-_][a-z0-9_-]{1,150}$/i.test(id)) || ids[0] === ids[1]) throw new Error('two distinct entity ids are required')
  const scope = scopeFor({ exec, libraryId })
  const file = entitiesPath(scope.libraryId)
  return withFileLock(file, () => {
    const store = readEntities(scope.libraryId)
    const index = loadPrivateIndex(scope.libraryId)
    requireVisibleEntities({ exec, binding: scope.binding, index, entities: store.entities, relationships: store.relationships, ids })
    const rows = ids.map(id => Object.hasOwn(store.entities, id) ? mergeReviewRow(store.entities[id]) : null)
    if (rows.some(row => !row)) throw new Error('unknown entity merge candidate')
    if (rejected && !entityMergePair(...rows)) throw new Error('entities are no longer a merge candidate; refresh the graph')
    const identity = mergeReviewIdentity(...rows)
    assertMergeReviewToken(scope.libraryId, ...rows, reviewToken)
    const reviews = currentMergeRejections(store)
    const existed = Object.hasOwn(reviews, identity.key)
    if (rejected && !existed && Object.keys(reviews).length >= MERGE_REJECTION_LIMIT) {
      throw new Error('entity merge exclusions reached the 1000-pair limit; restore an exclusion before adding another')
    }
    if (rejected) reviews[identity.key] = { sourceId: ids[0], targetId: ids[1], signature: identity.signature, updatedAt: stamp() }
    else delete reviews[identity.key]
    if (rejected !== existed || Object.keys(reviews).length !== Object.keys(store.mergeRejections || {}).length) {
      store.mergeRejections = reviews
      writeJson(file, store)
    }
    return { ok: true, sourceId: ids[0], targetId: ids[1], rejected }
  })
}

/**
 * Pure read: candidate entity merges inside one library. Never writes and never
 * merges — the caller shows the pair and the user confirms.
 * Names are folded with normalizeEntityName (NFKC / case / whitespace /
 * punctuation), identical folded names are skipped (that duplicate is handled by
 * createEntity or an explicit merge), and only same-kind pairs qualify. A pair
 * is a candidate when the shorter normalized name is contained in the longer one
 * and has >= 2 characters, when both names have >= 3 characters and sit at most
 * 2 edits apart, or (CJK only) when they look like the same name written in full
 * and in short — see isNameCorePair. The longer name is the target (the hub the
 * shorter one folds into); on equal length the older id wins, which keeps the
 * direction stable across calls. Small scans sort the complete candidate set;
 * large scans compare at most 4096 pairs and return a continuation after at most
 * 20 matches. A partial traversal never claims an exact library-wide total.
 */
export function suggestEntityMerges(args = {}) {
  return suggestEntityMergesInScope(scopeFor(args), args)
}

export function maintenanceSuggestEntityMerges(args = {}) {
  return suggestEntityMergesInScope(maintenanceScope(args?.libraryId), args)
}

function suggestEntityMergesInScope(scope, { exec, libraryId, cursor, reviewState = 'all', blockedReviewKeys } = {}) {
  if (!['all', 'model', 'human'].includes(reviewState)) throw new Error('reviewState must be all, model or human')
  const store = readEntities(scope.libraryId)
  const index = loadPrivateIndex(scope.libraryId)
  const visibleEntities = visibleEntityIds({ exec, binding: scope.binding, index, entities: store.entities, relationships: store.relationships })
  const rows = Object.values(store.entities || {}).filter(entity => visibleEntities.has(entity?.id))
    .map(mergeReviewRow).filter(Boolean).sort((a, b) => compareText(a.id, b.id))
  const allRejections = currentMergeRejections(store)
  const rowsById = new Map(rows.map(row => [row.id, row]))
  const rejections = Object.fromEntries(Object.entries(allRejections)
    .filter(([, record]) => rowsById.has(record.sourceId) && rowsById.has(record.targetId)))
  const holds = reviewState === 'all' ? {} : currentMergeHolds(store, index, exec, scope.binding)
  // Only the automatic scheduler requests these opaque keys. Compute evidence
  // once per scan. Skipping before the page limit lets newer candidates progress.
  let evidence
  const scheduling = reviewState === 'model' && blockedReviewKeys instanceof Set
  // A visible entity may also have references outside this session. Those
  // references preclude a verified automatic decision. Leave manual review
  // available and let a different scope within this library claim the pair.
  const inaccessible = new Set()
  if (scheduling && sessionIdOf(exec)) {
    for (const entry of Object.values(index.entries || {})) {
      if (!entry.links?.length || allowed(entry, exec, scope.binding)) continue
      for (const link of entry.links) inaccessible.add(link?.to)
    }
    for (const relation of Object.values(store.relationships || {})) {
      if (relation && !relationshipVisible(relation, { exec, binding: scope.binding, index, visibleEntities })) {
        inaccessible.add(relation.fromId)
        inaccessible.add(relation.toId)
      }
    }
  }
  const revision = createHash('sha256').update(JSON.stringify([scope.libraryId, rows,
    Object.keys(rejections).sort().map(key => [key, rejections[key].signature]),
    reviewState, Object.keys(holds).sort().map(key => [key, holds[key].evidenceSignature])])).digest('hex')
  const pairSpace = rows.length * (rows.length - 1) / 2
  let i = 0
  let j = 1
  if (cursor !== undefined && cursor !== null && cursor !== '') {
    const match = typeof cursor === 'string' && cursor.length <= 180 ? cursor.match(/^m1\.([a-f0-9]{64})\.(\d{1,9})\.(\d{1,9})$/) : null
    if (!match || match[1] !== revision || Number(match[2]) >= rows.length - 1
      || Number(match[3]) <= Number(match[2]) || Number(match[3]) >= rows.length) {
      throw Object.assign(new Error('entity merge scan changed or cursor is invalid; restart the scan'), { code: 'ENTITY_MERGE_SCAN_STALE' })
    }
    i = Number(match[2]); j = Number(match[3])
  }
  const scanStart = i * (2 * rows.length - i - 1) / 2 + Math.max(0, j - i - 1)
  const found = []
  const rejected = []
  let total = 0
  const comparePairs = (x, y) => (MERGE_REASON_ORDER[x.reason] - MERGE_REASON_ORDER[y.reason])
    || compareText(x.targetKey, y.targetKey) || compareText(x.sourceKey, y.sourceKey)
    || compareText(x.targetId, y.targetId) || compareText(x.sourceId, y.sourceId)
  const retain = (list, pair) => {
    if (list.length === SUGGEST_LIMIT && comparePairs(pair, list.at(-1)) >= 0) return
    list.push(pair)
    list.sort(comparePairs)
    if (list.length > SUGGEST_LIMIT) list.pop()
  }
  for (const record of Object.values(rejections)) {
    retain(rejected, entityMergePair(rowsById.get(record.sourceId), rowsById.get(record.targetId)))
  }
  let batchComparisons = 0
  // Large reviews are traversal batches, not an unbounded global sort. Every
  // returned cursor resumes after the last compared pair in this exact snapshot.
  while (i < rows.length - 1 && batchComparisons < MERGE_SCAN_PAIR_LIMIT) {
    const a = rows[i]
    const b = rows[j]
    batchComparisons += 1
    j += 1
    if (j >= rows.length) { i += 1; j = i + 1 }
    const pair = entityMergePair(a, b)
    if (!pair) continue
    const key = JSON.stringify([a.id, b.id].sort(compareText))
    if (Object.hasOwn(rejections, key)) continue
    if (reviewState === 'human' && !Object.hasOwn(holds, key) || reviewState === 'model' && Object.hasOwn(holds, key)) continue
    if (scheduling) {
      if (inaccessible.has(a.id) || inaccessible.has(b.id)) continue
      evidence ??= mergeHoldEvidence(index, store)
      pair.reviewKey = evidence([a.id, b.id]).signature
      if (blockedReviewKeys.has(pair.reviewKey)) continue
    }
    total += 1
    retain(found, pair)
    if (pairSpace > MERGE_SCAN_PAIR_LIMIT && total >= SUGGEST_LIMIT) break
  }
  const scanComplete = i >= rows.length - 1
  const totalExact = scanStart === 0 && scanComplete
  const rejectedTotal = Object.keys(rejections).length
  const project = item => ({ sourceId: item.sourceId, targetId: item.targetId, reason: item.reason,
    ...(item.reviewKey ? { reviewKey: item.reviewKey } : {}),
    reviewToken: mergeReviewToken(scope.libraryId, mergeReviewIdentity(rowsById.get(item.sourceId), rowsById.get(item.targetId)).signature) })
  return { items: found.map(project), total: totalExact ? total : null, totalExact, discoveredTotal: total,
    scanComplete, nextCursor: scanComplete ? null : `m1.${revision}.${i}.${j}`,
    scanStart, scannedPairs: scanStart + batchComparisons, batchComparisons, pairSpace,
    truncated: total > SUGGEST_LIMIT,
    rejectedItems: rejected.map(project), rejectedTotal,
    rejectedTruncated: rejectedTotal > SUGGEST_LIMIT, limit: SUGGEST_LIMIT }
}

const MERGE_REVIEW_MEMORY_LIMIT = 6
const MERGE_REVIEW_PREVIEW_CHARS = 180

function reviewMemory(entry, id) {
  if (!entry || typeof entry !== 'object') return null
  const content = String(entry.content || '').replace(/\s+/gu, ' ').trim()
  return {
    id,
    title: redactSecrets(String(entry.title || '').trim() || '(untitled)'),
    preview: redactSecrets(content.length > MERGE_REVIEW_PREVIEW_CHARS
      ? content.slice(0, MERGE_REVIEW_PREVIEW_CHARS - 1) + '…'
      : content),
    domain: graphDomain(entry.domain) || 'general',
    observedAt: entry.observedAt || entry.createdAt || null,
  }
}

function mergeReviewEvidence({ exec, binding, index, store, entityId }) {
  const rows = []
  for (const [id, entry] of Object.entries(index.entries || {})) {
    if (!allowed(entry, exec, binding)) continue
    if (!(entry.links || []).some(link => link?.to === entityId)) continue
    const row = reviewMemory(entry, id)
    if (row) rows.push({ ...row, _updatedAt: entry.updatedAt || entry.createdAt || '' })
  }
  rows.sort((a, b) => String(b._updatedAt).localeCompare(String(a._updatedAt)) || compareText(a.id, b.id))
  return { total: rows.length, items: rows.slice(0, MERGE_REVIEW_MEMORY_LIMIT).map(({ _updatedAt, ...row }) => row) }
}

function mergeReviewRelationships({ exec, binding, index, store, entityId, visibleEntities }) {
  const rows = []
  for (const relationship of Object.values(store.relationships || {})) {
    if (!relationship || (relationship.fromId !== entityId && relationship.toId !== entityId)) continue
    if (!relationshipVisible(relationship, { exec, binding, index, entities: store.entities,
      relationships: store.relationships, visibleEntities })) continue
    const otherId = relationship.fromId === entityId ? relationship.toId : relationship.fromId
    const other = store.entities[otherId]
    if (!other) continue
    const evidence = (Array.isArray(relationship.evidenceIds) ? relationship.evidenceIds : [])
      .slice(0, MERGE_REVIEW_MEMORY_LIMIT)
      .map(id => reviewMemory(index.entries[id], id)).filter(Boolean)
    const state = relationship.state && typeof relationship.state === 'object' ? relationship.state : {}
    rows.push({ kind: 'relationship', otherEntityId: otherId, otherName: redactSecrets(String(other.name || otherId)),
      reason: redactSecrets(String(relationship.reason || '')).slice(0, MERGE_REVIEW_PREVIEW_CHARS),
      dimensions: ['familiarity', 'trust', 'warmth'].filter(key => state[key] !== null && state[key] !== undefined),
      evidence, evidenceCount: Array.isArray(relationship.evidenceIds) ? relationship.evidenceIds.length : 0 })
  }
  return rows.slice(0, MERGE_REVIEW_MEMORY_LIMIT)
}

function detailedMergeEntity(entity, { exec, binding, index, store, visibleEntities }) {
  const evidence = mergeReviewEvidence({ exec, binding, index, store, entityId: entity.id })
  const relationships = mergeReviewRelationships({ exec, binding, index, store, entityId: entity.id, visibleEntities })
  return {
    id: entity.id,
    name: String(store.entities[entity.id]?.name || entity.key),
    kind: entity.kind,
    status: ENTITY_STATUS.includes(store.entities[entity.id]?.status) ? store.entities[entity.id].status : 'provisional',
    aliases: Array.isArray(store.entities[entity.id]?.aliases) ? store.entities[entity.id].aliases.slice(0, 30) : [],
    memories: evidence.items,
    memoryCount: evidence.total,
    memoriesTruncated: evidence.total > evidence.items.length,
    relationships,
    relationshipCount: relationships.length,
  }
}

/**
 * Read-only, evidence-rich entity merge reviews for the memory page and the
 * consolidation worker. It deliberately builds on the bounded candidate scan;
 * names remain a discovery signal, while memory and relationship evidence are
 * shown to the caller so an AI or user can make the actual identity decision.
 */
export function suggestEntityMergeReviews({ exec, libraryId, cursor, reviewState = 'all', pairs } = {}) {
  const scope = scopeFor({ exec, libraryId })
  // Frozen maintenance batches must remain readable after an earlier decision
  // changes the scan order. Only still-visible, undecided pairs are projected.
  const scheduled = Array.isArray(pairs)
    ? pendingEntityReviewPairs({ exec, libraryId: scope.libraryId, pairs: pairs.slice(0, SUGGEST_LIMIT) }) : null
  const base = scheduled ? { items: scheduled, rejectedItems: [], total: scheduled.length, totalExact: true,
    scanComplete: true, nextCursor: null, limit: SUGGEST_LIMIT }
    : suggestEntityMerges({ exec, libraryId: scope.libraryId, cursor, reviewState })
  const store = readEntities(scope.libraryId)
  const index = loadPrivateIndex(scope.libraryId)
  const holds = currentMergeHolds(store, index, exec, scope.binding)
  const visibleEntities = visibleEntityIds({ exec, binding: scope.binding, index,
    entities: store.entities, relationships: store.relationships })
  const byId = new Map(Object.values(store.entities || {}).map(entity => [entity.id, entity]))
  const detail = (pair) => {
    const source = byId.get(pair.sourceId)
    const target = byId.get(pair.targetId)
    if (!source || !target) return null
    const currentPair = entityMergePair(mergeReviewRow(source), mergeReviewRow(target))
    const currentToken = currentPair && mergeReviewToken(scope.libraryId,
      mergeReviewIdentity(mergeReviewRow(source), mergeReviewRow(target)).signature)
    if (!currentPair || currentToken !== pair.reviewToken) {
      throw Object.assign(new Error('entity merge candidate changed while reading evidence; retry the review list'),
        { code: 'ENTITY_MERGE_SCAN_STALE' })
    }
    const hold = holds[mergeReviewIdentity(mergeReviewRow(source), mergeReviewRow(target)).key]
    return {
      libraryId: scope.libraryId,
      source: detailedMergeEntity(mergeReviewRow(source), { exec, binding: scope.binding, index, store, visibleEntities }),
      target: detailedMergeEntity(mergeReviewRow(target), { exec, binding: scope.binding, index, store, visibleEntities }),
      reason: pair.reason,
      reviewToken: pair.reviewToken,
      reviewState: hold ? 'human' : 'model',
      reviewReason: hold?.reason || '',
      risk: pair.reason === 'edit-distance' || pair.reason === 'name-core' ? 'identity-sensitive' : 'review-required',
    }
  }
  return {
    ...base,
    items: base.items.map(detail).filter(Boolean),
    rejectedItems: base.rejectedItems.map(detail).filter(Boolean),
    evidenceLimited: true,
    memoryLimit: MERGE_REVIEW_MEMORY_LIMIT,
    previewChars: MERGE_REVIEW_PREVIEW_CHARS,
  }
}

// Unknown names need a complete source surface. Existing, asserted entities use
// the broader mention matcher; guessing Chinese word boundaries here would turn
// title n-grams into identities again. An evidence note is not source evidence.
export function hasCompleteEntityName(name, text) {
  const term = String(name || '').normalize('NFKC').toLowerCase().trim()
  const source = String(text || '').normalize('NFKC').toLowerCase()
  if (!term) return false
  const quoted = /「([^」\n]+)」|『([^』\n]+)』|“([^”\n]+)”|‘([^’\n]+)’|"([^"\n]+)"|'([^'\n]+)'|《([^》\n]+)》/gu
  for (const match of source.matchAll(quoted)) {
    if (match.slice(1).some(value => value !== undefined && value.trim() === term)) return true
  }
  const word = /[\p{L}\p{N}\p{M}_.’'-]/u
  for (let at = source.indexOf(term); at !== -1; at = source.indexOf(term, at + term.length)) {
    const left = source.slice(0, at)
    const right = source.slice(at + term.length)
    const rightBoundary = !right || !word.test([...right][0])
    const leftBoundary = !left || !word.test([...left].at(-1))
    if (leftBoundary && rightBoundary) return true
    if (rightBoundary && /(?:名叫|名字(?:是|叫|为)?|称呼(?:是|叫|为)?|自称|叫|username|nickname)\s*[:：=]?\s*$/u.test(left)) return true
  }
  return false
}

function validateLinkArguments(kind, note, confidence) {
  if (!LINK_KINDS.includes(kind)) throw new Error(`link kind must be ${LINK_KINDS.join(', ')}`)
  const reason = String(note || '').trim()
  if (reason.replace(/\s/g, '').length < 8 || reason.length > 500) throw new Error('link note must contain 8-500 characters explaining the evidence')
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw new Error('link confidence must be between 0 and 1')
  return reason
}

/** Model-named entities stay provisional; manual UI creation is unchanged. */
export function linkNamedEntity({ exec, libraryId, fromId, entity, kind, note, confidence = 0.7 }) {
  const scope = scopeFor({ exec, libraryId })
  validateLinkArguments(kind, note, confidence)
  const name = String(entity?.name || '').trim()
  const entityKind = entity?.kind || 'person'
  if (!ENTITY_KINDS.includes(entityKind)) throw new Error('invalid entity kind')
  if (!name || name.length > 120 || !normalizeEntityName(name)) throw new Error('entity name must contain 1-120 identifying characters')
  const origin = loadPrivateIndex(scope.libraryId).entries[fromId]
  if (!origin || !allowed(origin, exec)) throw new Error('unknown or inaccessible memory')
  const normalized = normalizeEntityName(name)
  const existing = listEntities({ exec, libraryId: scope.libraryId }).items.find(item => normalizeEntityName(item.name) === normalized
    || (Array.isArray(item.aliases) && item.aliases.some(alias => normalizeEntityName(alias) === normalized)))
  if (existing && existing.kind !== entityKind) throw new Error('entity already exists with a different kind')
  if (kind === 'person' && entityKind !== 'person') throw new Error('person links must target a person entity')
  if (!existing) {
    if ((origin.links || []).length >= 100) throw new Error('memory already has 100 links; review the existing connections first')
    if (!hasCompleteEntityName(name, origin.title) && !hasCompleteEntityName(name, origin.content)) {
      throw new Error('新实体需要来源记忆中的完整名称（complete name）；不能用词语碎片、代词推测或关联理由代替。请引用完整称呼，或在界面中手动确认实体。')
    }
  }
  const target = existing || createEntity({ exec, libraryId: scope.libraryId, name, kind: entityKind, status: 'provisional', origin: 'worker' })
  return linkEntriesWithTrustedEntity({ exec, libraryId: scope.libraryId, fromId, toId: target.id, kind, note, confidence },
    existing ? null : target.id)
}

/**
 * Write one directed link from a memory to a memory or entity.
 *
 * `source` records who made the edge: 'auto' (private auto-association / entity
 * hub, §5.3–5.5) or 'user'. Anything else is omitted rather than stored, so the
 * field never turns into a free-form label and an old link without it keeps
 * reading as a model/user link. Replacement stays idempotent: the same
 * (to, kind) pair is overwritten in place instead of appended.
 */
export function linkEntries(args) { return linkEntriesWithTrustedEntity(args) }

function linkEntriesWithTrustedEntity({ exec, libraryId, fromId, toId, kind, note, confidence = 0.7, source }, trustedEntityId = null) {
  const scope = scopeFor({ exec, libraryId })
  const reason = validateLinkArguments(kind, note, confidence)
  if (fromId === toId) throw new Error('a memory cannot link to itself')
  const linkSource = source === 'auto' || source === 'user' ? source : null
  const entityStore = readEntities(scope.libraryId)
  const entities = entityStore.entities
  let result
  updatePrivateIndex(scope.libraryId, index => {
    const origin = index.entries[fromId]
    const target = index.entries[toId]
    if (!origin || !allowed(origin, exec) || target && !allowed(target, exec)) throw new Error('unknown or inaccessible memory')
    if (!target && !entities[toId]) throw new Error(sessionIdOf(exec) ? 'unknown or inaccessible memory' : 'link target must be an existing memory or entity')
    if (!target && sessionIdOf(exec) && trustedEntityId !== toId
      && !visibleEntityIds({ exec, binding: scope.binding, index, entities, relationships: entityStore.relationships }).has(toId)) {
      throw new Error('unknown or inaccessible memory')
    }
    if (kind === 'person' && entities[toId]?.kind !== 'person') throw new Error('person links must target a person entity')
    const links = Array.isArray(origin.links) ? origin.links : []
    result = { to: toId, kind, note: reason, confidence, createdAt: stamp() }
    if (linkSource) result.source = linkSource
    const found = links.findIndex(link => link.to === toId && link.kind === kind)
    if (found >= 0) links[found] = result
    else {
      if (links.length >= 100) throw new Error('memory already has 100 links; review the existing connections first')
      links.push(result)
    }
    origin.links = links
  })
  return { from: fromId, ...result }
}

/**
 * Remove every automatic edge in one library. Manual / worker edges are kept
 * byte-for-byte, and each removed (from,to,kind) is suppressed so the
 * deterministic layer cannot recreate it (P6). Used by the graph page's
 * "remove all auto edges" action and by operators cleaning a legacy library.
 */
export function purgeAutoLinks({ exec, libraryId } = {}) {
  const scope = scopeFor({ exec, libraryId })
  if (sessionIdOf(exec)) throw new Error('whole-library link maintenance requires explicit management access')
  const removed = []
  updatePrivateIndex(scope.libraryId, index => {
    for (const [fromId, entry] of Object.entries(index.entries || {})) {
      if (!Array.isArray(entry.links)) continue
      const kept = []
      for (const link of entry.links) {
        if (link && link.source === 'auto') {
          removed.push({ from: fromId, to: link.to, kind: link.kind, rule: link.evidence?.rule || 'auto' })
          continue
        }
        kept.push(link)
      }
      if (kept.length !== entry.links.length) entry.links = kept
    }
  })
  if (removed.length) {
    try { addSuppression(scope.libraryId, removed, { by: 'user' }) } catch (error) {
      warn(`link suppression after auto purge skipped: ${error?.message || error}`)
    }
  }
  try {
    record({
      kind: 'write', scope: 'private', libraryId: scope.libraryId, ok: true,
      message: `批量删除自动边：${removed.length} 条`,
      detail: { op: 'auto-link-purge', removed: removed.length },
      refs: [...new Set(removed.map(edge => edge.from))].slice(0, 20),
    })
  } catch {}
  return { removed: removed.length }
}

export function unlinkEntry({ exec, libraryId, fromId, toId, kind }) {
  const scope = scopeFor({ exec, libraryId })
  const entityStore = readEntities(scope.libraryId)
  const entities = entityStore.entities
  let removed = 0
  const removedAuto = []
  updatePrivateIndex(scope.libraryId, index => {
    const entry = index.entries[fromId]
    if (!entry || !allowed(entry, exec)) throw new Error('unknown or inaccessible memory')
    if (sessionIdOf(exec)) {
      const visibleEntities = visibleEntityIds({ exec, binding: scope.binding, index, entities, relationships: entityStore.relationships })
      if (index.entries[toId] ? !allowed(index.entries[toId], exec) : entities[toId] ? !visibleEntities.has(toId) : true) {
        throw new Error('unknown or inaccessible memory')
      }
    } else if (index.entries[toId] && !allowed(index.entries[toId], exec)) {
      throw new Error('unknown or inaccessible memory')
    }
    entry.links = (entry.links || []).filter(link => {
      const drop = link.to === toId && (!kind || link.kind === kind)
      if (drop) {
        removed += 1
        if (link.source === 'auto') {
          removedAuto.push({ from: fromId, to: toId, kind: link.kind, rule: link.evidence?.rule || 'auto' })
        }
      }
      return !drop
    })
  })
  // Deleting an auto edge is a negative label: the deterministic layer must not
  // add it back on the next consolidation.
  if (removedAuto.length) {
    try { addSuppression(scope.libraryId, removedAuto, { by: 'user' }) } catch (error) {
      warn(`link suppression after auto edge removal skipped: ${error?.message || error}`)
    }
  }
  return { removed }
}

// Graph filtering is read-only: normalize legacy stamps without rewriting them.
// Shared with the global graph so both sides agree on what "same domain" means.
export function graphDomain(value) { return String(value ?? '').normalize('NFKC').trim().toLowerCase() }
const GRAPH_HIDDEN_STATUS = new Set(['archived', 'suppressed', 'expired', 'pending_review', 'superseded'])
const graphMemoryVisible = entry => entry && !GRAPH_HIDDEN_STATUS.has(entry.status)

export function getGraphOverview(args = {}) {
  const { exec, domain, includeOrphans = false } = args
  const scope = scopeFor(args)
  const index = readPrivateIndex(scope.libraryId)
  if (readFailure(path.join(indexDir(), `${scope.libraryId}.json`))) throw new Error('cannot read graph index; restore it before reading')
  const entityStamp = () => {
    try {
      const stat = fs.statSync(entitiesPath(scope.libraryId), { bigint: true })
      return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`
    } catch (error) { if (error.code !== 'ENOENT') throw error; return 'missing' }
  }
  const entityRevision = entityStamp()
  const sourceRevision = indexReadRevision(index)
  const revision = sourceRevision ? `${sourceRevision}:active-memories-v2` : null
  const domainFilter = graphDomain(domain)
  const key = [indexDir(), scope.libraryId, sessionIdOf(exec) || null, scope.binding?.memoryContext || null, domainFilter, includeOrphans]
  return cachedGraphOverview({
    key,
    revision: revision ? `${revision}:${entityRevision}` : null,
    adjacency: revision ? build => getGraphAdjacency({ scope: 'private', libraryId: scope.libraryId,
      key, revision, entityRevision, build }) : null,
    onAdjacencyError: () => warn('graph adjacency read failed; using canonical graph topology'),
    build: () => {
      const entityStore = readEntities(scope.libraryId)
      const entities = entityStore.entities
      if (entityStamp() !== entityRevision) throw new Error('graph entity store changed during read; retry the request')
      const visibleEntities = visibleEntityIds({ exec, binding: scope.binding, index, entities, relationships: entityStore.relationships })
      const visible = new Map(), domains = new Set(), nodes = new Map(), edges = []
      for (const [id, entry] of Object.entries(index.entries)) {
        if (!graphMemoryVisible(entry) || !allowed(entry, exec, scope.binding)) continue
        const normalized = graphDomain(entry?.domain) || 'general'
        domains.add(normalized)
        if (!domainFilter || normalized === domainFilter) visible.set(id, normalized)
      }
      const add = id => {
        if (nodes.has(id)) return
        const entry = index.entries[id], entity = entities[id]
        nodes.set(id, { id, title: entry?.title || entity?.name || '[deleted]', layer: entry?.layer || null,
          kind: entity?.kind || 'memory', strength: entry ? decayStrength(entry) : .5,
          degree: 0, missing: !entry && !entity,
          ...(entry ? { status: entry.status || 'active' } : {}),
          ...(entry ? { domain: visible.get(id) } : {}),
          ...(entity ? { status: ENTITY_STATUS.includes(entity.status) ? entity.status : 'provisional' } : {}) })
      }
      for (const from of visible.keys()) {
        add(from)
        for (const link of index.entries[from].links || []) {
          if (!LINK_KINDS.includes(link?.kind) || !link.to || (index.entries[link.to] && !visible.has(link.to))) continue
          if (entities[link.to] && sessionIdOf(exec) && !visibleEntities.has(link.to)) continue
          add(link.to)
          nodes.get(from).degree++; nodes.get(link.to).degree++
          edges.push({ from, to: link.to, kind: link.kind, note: link.note, confidence: link.confidence ?? .7,
            source: link.source || null, rule: link.evidence?.rule || (link.source === 'auto' ? 'auto' : null), evidence: link.evidence || null })
        }
      }
      if (includeOrphans && !sessionIdOf(exec) && !domainFilter) for (const id of Object.keys(entities)) add(id)
      return { nodes: [...nodes.values()], edges, domains: [...domains].sort() }
    },
  }, { ...args, scope: 'private' })
}

export function getGraph({ exec, libraryId, focusId = null, depth = 1, limit = 200, includeOrphans = false, offset, domain }) {
  const scope = scopeFor({ exec, libraryId })
  const index = loadPrivateIndex(scope.libraryId)
  if (readFailure(path.join(indexDir(), `${scope.libraryId}.json`))) throw new Error('cannot read graph index; restore it before reading')
  const entityStore = readEntities(scope.libraryId)
  const entities = entityStore.entities
  const visibleEntities = visibleEntityIds({ exec, binding: scope.binding, index, entities, relationships: entityStore.relationships })
  const cap = Math.max(1, Math.min(200, Math.floor(Number(limit) || 200)))
  const hops = Math.max(0, Math.min(2, Math.floor(Number(depth) || 0)))
  const domainFilter = graphDomain(domain)
  const domains = new Set()
  const visible = new Map()
  for (const [id, entry] of Object.entries(index.entries)) {
    if (!graphMemoryVisible(entry) || !allowed(entry, exec)) continue
    const normalized = graphDomain(entry?.domain) || 'general'
    domains.add(normalized)
    if (!domainFilter || normalized === domainFilter) visible.set(id, normalized)
  }
  const paged = !focusId && offset !== undefined
  const start = paged ? Number(offset) : 0
  const pageStart = Number.isFinite(start) ? Math.max(0, Math.floor(start)) : 0
  const edges = []
  const adjacency = new Map()
  for (const from of visible.keys()) {
    for (const link of index.entries[from].links || []) {
      if (!LINK_KINDS.includes(link.kind)) continue
      // A deleted target gets a placeholder; an inaccessible or other-domain
      // memory gets no hint. Filter before building either edges or adjacency.
      if (index.entries[link.to] && !visible.has(link.to)) continue
      if (entities[link.to] && sessionIdOf(exec) && !visibleEntities.has(link.to)) continue
      // source is display metadata only ('auto' edges get a badge in the graph
      // view); an older link without the field reports null instead of undefined.
      // evidence.rule / surface / field let the graph say WHY an edge exists.
      // Legacy auto edges written before the rule schema carry no evidence.rule:
      // report them under the stable 'auto' bucket so the WebUI rule filter still
      // works on old data. New writes always record the real rule
      // (auto-link/apply.js) — this fallback is read-only display metadata.
      const edge = {
        from, to: link.to, kind: link.kind, note: link.note,
        confidence: link.confidence ?? 0.7, source: link.source || null,
        rule: link.evidence?.rule || (link.source === 'auto' ? 'auto' : null),
        evidence: link.evidence || null,
      }
      edges.push(edge)
      for (const [a, b] of [[from, link.to], [link.to, from]]) {
        if (!adjacency.has(a)) adjacency.set(a, new Set())
        adjacency.get(a).add(b)
      }
    }
  }
  if (focusId && !visible.has(focusId) && !adjacency.has(focusId)
    && (!entities[focusId] || (sessionIdOf(exec) && !visibleEntities.has(focusId)) || domainFilter)) {
    throw new Error('unknown or inaccessible graph focus')
  }
  const selected = new Set()
  const candidates = new Set()
  if (focusId) {
    let frontier = [focusId]
    for (let hop = 0; hop <= hops; hop += 1) {
      const next = []
      for (const id of frontier) {
        if (selected.size >= cap || selected.has(id)) continue
        selected.add(id)
        if (hop < hops) next.push(...(adjacency.get(id) || []))
      }
      frontier = next
    }
  } else {
    // Build every qualifying candidate before slicing. Memories retain their
    // original order, but later entities can no longer starve across pages.
    // A domain never includes unrelated orphan entities, even on explicit opt-in.
    for (const id of [...visible.keys(), ...Object.keys(entities), ...adjacency.keys()]) {
      if (sessionIdOf(exec) && !visible.has(id) && !adjacency.has(id) && !visibleEntities.has(id)) continue
      if ((!includeOrphans || domainFilter) && entities[id] && !adjacency.has(id)) continue
      candidates.add(id)
    }
    for (const id of [...candidates].slice(pageStart, pageStart + cap)) selected.add(id)
  }
  const nodes = [...selected].map(id => {
    const entry = index.entries[id]
    const entity = entities[id]
    return { id, title: entry?.title || entity?.name || '[deleted]', layer: entry?.layer || null,
      kind: entity?.kind || 'memory', strength: entry ? decayStrength(entry) : 0.5,
      degree: adjacency.get(id)?.size || 0, missing: !entry && !entity,
      ...(entry ? { status: entry.status || 'active' } : {}),
      ...(entry ? { domain: visible.get(id) } : {}),
      ...(entity ? { status: ENTITY_STATUS.includes(entity.status) ? entity.status : 'provisional' } : {}) }
  })
  const remaining = pageStart + selected.size < candidates.size
  return {
    nodes, edges: edges.filter(edge => selected.has(edge.from) && (paged ? candidates.has(edge.to) : selected.has(edge.to))),
    limit: cap, truncated: paged ? remaining : selected.size >= cap, focusId, domains: [...domains].sort(),
    ...(paged ? { total: candidates.size, nextOffset: remaining ? pageStart + selected.size : null } : {}),
  }
}

// recallRelations 只需要与指定记忆相连的边，避免每次全库扫描
// entries × links。只按经过校验的完整索引 revision 复用；同长外改、恢复
// mtime 也必须失效。与 overview 共用 48MiB 总预算，纯内存快照不缓存。
function relationInvertedIndex(libraryId, index) {
  return cachedGraphRelations({ key: [indexDir(), libraryId], revision: indexReadRevision(index), build: () => {
    const inverted = new Map()
    const push = (key, row) => {
      if (!key) return
      let rows = inverted.get(key)
      if (!rows) inverted.set(key, rows = [])
      rows.push(row)
    }
    for (const [from, entry] of Object.entries(index?.entries || {})) {
      for (const link of entry?.links || []) {
        if (!link || !link.to) continue
        const row = { from, link }
        push(from, row)
        // 自环（link.to === from）只存一份，避免查询看到同一行两次。
        if (link.to !== from) push(link.to, row)
      }
    }
    return inverted
  } })
}

export function recallRelations(libraryId, index, id, sessionId) {
  const store = readEntities(libraryId)
  const entities = store.entities
  const exec = sessionId ? { agent: { session: { header: { id: sessionId } } } } : null
  const visibleEntities = visibleEntityIds({ exec, sessionId, index, entities, relationships: store.relationships })
  // 关系衰减是写入侧算的（updateRelationship 每次更新都把 retention_strength 折一次），
  // 但读取侧从来没用过它——一条半年没人碰过的关系，和一条昨天刚更新的关系，扩展
  // 时的分量完全一样。这里把「这个实体背后最强的活跃关系还剩多少」带出去，让调用方
  // 能按它排序和过滤。记忆型目标不归关系衰减管，retention 留 null。
  const retentionOf = new Map()
  for (const relationship of Object.values(store.relationships || {})) {
    if (!relationshipVisible(relationship, { exec, index, entities, relationships: store.relationships, visibleEntities })) continue
    const value = Number.isFinite(Number(relationship?.retention_strength)) ? Number(relationship.retention_strength) : 1
    for (const entityId of [relationship?.fromId, relationship?.toId]) {
      if (!entityId) continue
      const current = retentionOf.get(entityId)
      if (current === undefined || value > current) retentionOf.set(entityId, value)
    }
  }
  const out = []
  // 倒排只含与 id 相连的行（出边来自 id 自己，入边来自别的条目）。行顺序与旧实现
  // 的 entries 遍历顺序一致：入边按来源条目顺序、出边在 id 自己的位置。
  for (const { from, link } of relationInvertedIndex(libraryId, index).get(id) || []) {
    if (from !== id && link.to !== id) continue
    const entry = index.entries?.[from]
    if (!entry) continue
    if (!isMemoryEligible(entry, { automatic: true }) || !visibleToSession(entry, sessionId)) continue
    // entity-mention is a fact index, not a relationship: its confidence is 1.0
    // by construction, and letting it into the top-2 would crowd out the manual /
    // field-evidence edges this expansion exists to surface.
    if (link.evidence?.rule === 'entity-mention') continue
    const to = from === id ? link.to : from
    const target = index.entries[to]
    if (target && (!isMemoryEligible(target, { automatic: true }) || !visibleToSession(target, sessionId))) continue
    if (entities[to] && sessionId && !visibleEntities.has(to)) continue
    // A dangling edge (entry and entity both gone) used to be dropped here
    // while getGraph rendered the same disk state as a [deleted] placeholder —
    // the two views disagreed. Both now report the edge and mark it `missing`;
    // the caller filters if it wants the old silence back.
    const missing = !target && !entities[to]
    out.push({
      id: to,
      title: target?.title || entities[to]?.name || '[deleted]',
      kind: link.kind,
      note: String(link.note || '').slice(0, 80),
      confidence: link.confidence ?? 0.7,
      missing,
      retention: target ? null : (retentionOf.has(to) ? retentionOf.get(to) : 1),
    })
  }
  // Confidence is the write-time claim; retention is how much of it survived. An
  // entity link pays both, a memory link only pays confidence.
  const weightOf = (link) => (link.retention == null ? 1 : link.retention) * (Number(link.confidence) || 0)
  return out.sort((a, b) => weightOf(b) - weightOf(a) || b.confidence - a.confidence).slice(0, 2)
}

export function getRelationship({ exec, libraryId, fromId, toId }) {
  const scope = scopeFor({ exec, libraryId })
  const store = readEntities(scope.libraryId)
  const relationship = store.relationships[JSON.stringify([fromId, toId])]
  if (!relationship) return { relationship: null }
  const index = loadPrivateIndex(scope.libraryId)
  if (sessionIdOf(exec)) {
    const projected = relationshipForSession(relationship, { exec, binding: scope.binding, index, entities: store.entities, relationships: store.relationships })
    if (!projected) return { relationship: null }
    if (!relationshipVisible(projected, { exec, binding: scope.binding, index, entities: store.entities, relationships: store.relationships })) return { relationship: null }
    return { relationship: projected }
  }
  if (!relationshipVisible(relationship, { exec, binding: scope.binding, index, entities: store.entities, relationships: store.relationships })) return { relationship: null }
  return { relationship }
}

export function updateRelationship({ exec, libraryId, fromId, toId, state, evidenceIds, reason }) {
  const scope = scopeFor({ exec, libraryId })
  if (fromId === toId) throw new Error('relationship needs two distinct entities')
  if (!Array.isArray(evidenceIds) || !evidenceIds.length || evidenceIds.length > 20) throw new Error('relationship needs 1-20 evidence memory ids')
  if (String(reason || '').trim().length < 8) throw new Error('relationship update needs an evidence-based reason')
  if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('relationship state must be an object')
  const snapshot = {}
  for (const key of ['familiarity', 'trust', 'warmth']) {
    if (state[key] === undefined || state[key] === null) { snapshot[key] = null; continue }
    if (!Number.isFinite(state[key]) || state[key] < 0 || state[key] > 1) throw new Error(`relationship ${key} must be 0-1 or null (unknown)`)
    snapshot[key] = state[key]
  }
  for (const key of ['boundaries', 'callbacks', 'openPromises']) {
    const values = state[key] || []
    if (!Array.isArray(values) || values.length > 20 || values.some(value => typeof value !== 'string' || value.length > 300)) throw new Error(`invalid relationship ${key}`)
    snapshot[key] = values.slice()
  }
  const index = loadPrivateIndex(scope.libraryId)
  if (evidenceIds.some(id => !index.entries[id] || !allowed(index.entries[id], exec))) throw new Error('relationship evidence is not visible in this conversation')
  const entityStore = readEntities(scope.libraryId)
  const entities = entityStore.entities
  requireVisibleEntities({ exec, binding: scope.binding, index, entities, relationships: entityStore.relationships, ids: [fromId, toId] })
  const file = entitiesPath(scope.libraryId)
  return withFileLock(file, () => {
    const store = readEntities(scope.libraryId)
    if (!store.entities[fromId] || !store.entities[toId]) throw new Error('relationship endpoints must be existing entities')
    const currentIndex = loadPrivateIndex(scope.libraryId)
    requireVisibleEntities({ exec, binding: scope.binding, index: currentIndex, entities: store.entities, relationships: store.relationships, ids: [fromId, toId] })
    if (evidenceIds.some(id => !currentIndex.entries[id] || !allowed(currentIndex.entries[id], exec, scope.binding))) {
      throw new Error('relationship evidence is not visible in this conversation')
    }
    const key = JSON.stringify([fromId, toId])
    const previous = store.relationships[key]
    const at = stamp()
    const history = [...(previous?.history || [])]
    if (previous) {
      history.push({
        state: previous.state, evidenceIds: previous.evidenceIds, reason: previous.reason,
        validFrom: previous.validFrom, validTo: at,
        retention_strength: previous.retention_strength ?? 1,
      })
    }
    if (history.length > RELATIONSHIP_HISTORY_LIMIT) history.splice(0, history.length - RELATIONSHIP_HISTORY_LIMIT)
    const decayed = relationshipRetentionAt(
      previous?.retention_strength ?? 1,
      hoursBetween(previous?.last_access_at || previous?.validFrom, at),
    )
    const retention = previous
      ? accessRelationship(decayed, { lastAccessAt: previous.last_access_at, now: Date.parse(at) })
      : 1
    const relationship = {
      fromId, toId, state: snapshot, evidenceIds: [...new Set(evidenceIds)],
      reason: String(reason).trim().slice(0, 1000), validFrom: previous?.validFrom || at, revision: (previous?.revision || 0) + 1,
      retention_strength: retention,
      last_access_at: at,
      next_review_at: new Date(Date.parse(at) + RELATIONSHIP_HALF_LIFE_HOURS * 3_600_000).toISOString(),
      history,
    }
    store.relationships[key] = relationship
    writeJson(file, store)
    return { relationship }
  })
}
