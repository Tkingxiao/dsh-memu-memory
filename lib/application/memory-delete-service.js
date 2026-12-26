const DELETED_KEEP = 50
const DELETED_TTL_MS = 7 * 24 * 60 * 60 * 1000
const UNPIN_MIN_REASON = 20

/**
 * Application boundary for previewing, restoring and permanently deleting
 * memories, plus model-initiated unpin. Storage, permissions, vector calls and
 * side-effect sinks stay injected so this module never imports memory.js or
 * state.js.
 */
export function createMemoryDeleteService(dependencies = {}) {
  const {
    resolveLibrary,
    assertScopeEnabled,
    sessionIdOf,
    getSessionBinding,
    setSessionBinding,
    getSettings,
    resolveEntryId,
    assertEntryAccess,
    readPrivateIndex,
    loadPrivateIndex,
    updatePrivateIndex,
    loadGlobalIndex,
    updateGlobalIndex,
    sweepMemoryReferences,
    memoryEntryRevision,
    memoryDbPath,
    globalDbPath,
    withManagedPrivateWrite,
    commitPrivatePayload,
    engineRoute,
    forget,
    activeEntryStamp,
    clampText,
    prepareMemoryAttachmentDeletion,
    deleteMemoryAttachments,
    pruneOrphanEntities,
    record,
    warn,
    stamp,
    retryStoreWrite,
    fs,
    path,
    indexDir,
    readJson,
    writeJson,
    now = Date.now,
  } = dependencies

  const requiredFunctions = {
    resolveLibrary,
    assertScopeEnabled,
    sessionIdOf,
    getSessionBinding,
    setSessionBinding,
    getSettings,
    resolveEntryId,
    assertEntryAccess,
    readPrivateIndex,
    loadPrivateIndex,
    updatePrivateIndex,
    loadGlobalIndex,
    updateGlobalIndex,
    sweepMemoryReferences,
    memoryEntryRevision,
    memoryDbPath,
    globalDbPath,
    withManagedPrivateWrite,
    commitPrivatePayload,
    engineRoute,
    forget,
    activeEntryStamp,
    clampText,
    prepareMemoryAttachmentDeletion,
    deleteMemoryAttachments,
    pruneOrphanEntities,
    record,
    warn,
    stamp,
    retryStoreWrite,
    indexDir,
    readJson,
    writeJson,
  }
  for (const [name, value] of Object.entries(requiredFunctions)) {
    if (typeof value !== 'function') throw new TypeError(`createMemoryDeleteService requires ${name}`)
  }
  if (!fs || typeof fs.readdirSync !== 'function') {
    throw new TypeError('createMemoryDeleteService requires fs')
  }
  if (!path || typeof path.join !== 'function') {
    throw new TypeError('createMemoryDeleteService requires path')
  }
  if (typeof now !== 'function') throw new TypeError('createMemoryDeleteService requires now')

  function liveDeletedItems(items, at = now()) {
    return Object.fromEntries(Object.entries(items || {}).filter(([, item]) => {
      const deletedAt = Date.parse(item?.deletedAt || '')
      return Number.isFinite(deletedAt) && at - deletedAt < DELETED_TTL_MS && item?.entry
    }))
  }

  function deletedStorePath(libraryId) {
    return path.join(indexDir(), `${libraryId}.deleted.json`)
  }

  function readDeletedStore(libraryId) {
    try {
      const value = readJson(deletedStorePath(libraryId), { items: {} })
      if (!value?.items || typeof value.items !== 'object' || Array.isArray(value.items)) return { items: {} }
      return { items: liveDeletedItems(value.items) }
    } catch {
      return { items: {} }
    }
  }

  function writeDeletedStore(libraryId, store) {
    const kept = Object.entries(liveDeletedItems(store.items))
      .sort((a, b) => String(a[1]?.deletedAt || '').localeCompare(String(b[1]?.deletedAt || '')) || a[0].localeCompare(b[0]))
      .slice(-DELETED_KEEP)
    writeJson(deletedStorePath(libraryId), { items: Object.fromEntries(kept) })
  }

  function pruneDeletedStores({ now: cutoff = now() } = {}) {
    const result = { scanned: 0, removed: 0, failed: [] }
    let names = []
    try { names = fs.readdirSync(indexDir()).filter(name => name.endsWith('.deleted.json')) } catch { return result }
    for (const name of names) {
      const id = name.slice(0, -'.deleted.json'.length)
      try {
        const file = path.join(indexDir(), name)
        const raw = readJson(file, { items: {} })
        const before = Object.keys(raw?.items || {}).length
        const items = liveDeletedItems(raw?.items, cutoff)
        result.scanned += 1
        result.removed += before - Object.keys(items).length
        if (before !== Object.keys(items).length) writeJson(file, { items })
      } catch (error) {
        result.failed.push({ libraryId: id, error: String(error?.message || error) })
      }
    }
    return result
  }

  function previewDelete({ exec, libraryId, id }) {
    const scope = resolveLibrary({ exec, libraryId, readOnly: true })
    const index = readPrivateIndex(scope.libraryId)
    const id_ = resolveEntryId(index, id)
    const entry = index.entries[id_]
    if (!entry) throw new Error(`unknown memory: ${id_}`)
    if (sessionIdOf(exec)) assertEntryAccess(entry, exec)
    const inboundLinks = Object.values(index.entries).filter((other) => other
      && (other.links || []).some((link) => link?.to === id_)).length
    const deletable = ['archived', 'suppressed', 'expired'].includes(entry.status)
    return {
      id: id_, libraryId: scope.libraryId, title: entry.title || '', status: entry.status,
      deletable,
      reason: deletable ? null : 'only archived memories can be deleted permanently; archive it first',
      attachments: Array.isArray(entry.attachments) ? entry.attachments.length : 0,
      inboundLinks,
      plan: { deleteFromIndex: true, forgetFromVector: engineRoute() !== 'lexical', cascadeLinks: inboundLinks },
    }
  }

  async function restoreDeleted({ exec, libraryId, id }) {
    const scope = resolveLibrary({ exec, libraryId })
    if (scope.binding) assertScopeEnabled(scope.binding)
    const id_ = String(id || '').trim()
    if (!id_) throw new Error('memory id is required')
    return withManagedPrivateWrite(scope.libraryId, async () => {
      const store = readDeletedStore(scope.libraryId)
      const item = store.items[id_]
      if (!item?.entry) throw new Error('no deleted memory with that id')
      // A restore is a write: the body must be re-authorized against the live
      // session's branch/character scope before it is put back into the index.
      // Without this, a session could restore a deleted memory it can no longer
      // see and receive its body in the response. No session (management plane)
      // leaves exec empty and assertEntryAccess is a no-op.
      assertEntryAccess(item.entry, exec)
      const index = loadPrivateIndex(scope.libraryId)
      if (index.entries[id_]) throw new Error('a memory with that id already exists')
      const route = engineRoute()
      const expiresAt = item.entry.expiresAt && Date.parse(item.entry.expiresAt) <= now()
        ? new Date(now() + Number(getSettings().shortTermTtlHours || 72) * 3_600_000).toISOString()
        : item.entry.expiresAt
      const restored = {
        ...item.entry,
        ...(expiresAt ? { expiresAt } : {}),
        status: 'active',
        restoredAt: stamp(),
        updatedAt: stamp(),
        ...(route !== 'lexical' ? { vectorPending: true } : {}),
      }
      await retryStoreWrite(() => updatePrivateIndex(scope.libraryId, (fresh) => {
        if (fresh.entries[id_]) throw new Error('memory id was restored concurrently; retry')
        fresh.entries[id_] = restored
      }))
      if (route !== 'lexical') {
        const outcome = await commitPrivatePayload({
          payload: {
            recall_files: [{ name: id_, track: 'memory', description: clampText(restored.title, 180), content: restored.content }],
            resource: [], user: {},
          },
          route, db: memoryDbPath(scope.libraryId), libraryId: scope.libraryId, id: id_,
        })
        await retryStoreWrite(() => updatePrivateIndex(scope.libraryId, (fresh) => {
          const target = fresh.entries[id_]
          if (!target) return
          if (outcome.warning) target.vectorPending = true
          else {
            delete target.vectorPending
            const vector = activeEntryStamp(route)
            if (vector) target.vector = vector
          }
        }))
      }
      delete store.items[id_]
      try { writeDeletedStore(scope.libraryId, store) } catch (error) { warn(`restore deleted: stash rewrite skipped: ${error?.message || error}`) }
      record({ kind: 'write', scope: 'private', libraryId: scope.libraryId, message: '恢复已删除记忆 ' + id_, detail: { id: id_ }, refs: [id_] })
      return { id: id_, libraryId: scope.libraryId, entry: loadPrivateIndex(scope.libraryId).entries[id_] || restored }
    })
  }

  async function privateDeleteImpl({ exec, libraryId, id }) {
    const scope = resolveLibrary({ exec, libraryId })
    if (scope.binding) assertScopeEnabled(scope.binding)
    const index = readPrivateIndex(scope.libraryId)
    const id_ = resolveEntryId(index, id)
    const entry = index.entries[id_]
    assertEntryAccess(entry, exec)
    if (!entry) throw new Error(`unknown memory: ${id}`)
    if (!['archived', 'suppressed', 'expired'].includes(entry.status)) {
      throw new Error('only archived memories can be deleted permanently; archive it first')
    }
    const backend = engineRoute()
    let engine = null
    if (backend !== 'lexical') {
      engine = await forget({ route: backend, db: memoryDbPath(scope.libraryId), name: id_ })
    }
    prepareMemoryAttachmentDeletion(scope.libraryId, entry.attachments || [])
    await retryStoreWrite(() => updatePrivateIndex(scope.libraryId, (fresh) => {
      if (memoryEntryRevision(fresh.entries[id_] ?? null) !== memoryEntryRevision(entry ?? null)) throw new Error('memory changed during deletion; reload and retry')
      delete fresh.entries[id_]
      sweepMemoryReferences(fresh.entries, [id_])
    }))
    const store = readDeletedStore(scope.libraryId)
    if (store.items[id_]) {
      delete store.items[id_]
      writeDeletedStore(scope.libraryId, store)
    }
    const attachments = deleteMemoryAttachments(scope.libraryId, entry.attachments || [])
    try {
      pruneOrphanEntities(scope.libraryId)
    } catch (error) {
      warn(`orphan entity prune after permanent delete skipped: ${error?.message || error}`)
    }
    return { id: id_, libraryId: scope.libraryId, deleted: true, backend, engine, attachments }
  }

  function privateUnpin({ exec, id, exactId = false, reason }) {
    const sessionId = sessionIdOf(exec)
    const binding = sessionId ? getSessionBinding(sessionId) : null
    if (!binding) throw new Error('no bound session')
    assertScopeEnabled(binding)

    const text = String(reason || '').trim()
    if (text.replace(/\s/g, '').length < UNPIN_MIN_REASON) {
      throw new Error(`unpin needs a first-person reason of at least ${UNPIN_MIN_REASON} characters: what the blow was and why it can be let go now`)
    }

    const settings = getSettings()
    const budget = Math.max(1, Number(settings.unpinBudgetPerSession ?? 2))
    const cooldownMs = Math.max(0, Number(settings.unpinCooldownMinutes ?? 3)) * 60 * 1000
    const used = Number(binding.unpinCount || 0)
    if (used >= budget) {
      throw new Error(`unpin quota for this conversation is used up (${used}/${budget}); memories stay permanent`)
    }
    const lastAt = Date.parse(binding.lastUnpinAt || '') || 0
    const waitMs = lastAt + cooldownMs - now()
    if (lastAt > 0 && waitMs > 0) {
      throw new Error(`unpin is on cooldown for another ${Math.ceil(waitMs / 1000)}s; do not reach for it in the middle of the same feeling`)
    }

    let resolvedId = id
    const updated = updatePrivateIndex(binding.libraryId, (index) => {
      const entryId = resolveEntryId(index, id, exactId)
      resolvedId = entryId
      const entry = index.entries[entryId]
      assertEntryAccess(entry, exec)
      if (entry.layer !== 'must_remember') throw new Error('memory is not in must_remember')
      entry.layer = 'long_term'
      entry.marginalized = true
      entry.marginalReason = text.slice(0, 500)
      entry.originalPinReason = entry.pinReason
      entry.originalPinSource = entry.pinSource
      entry.pinReason = null
      entry.pinSource = null
      entry.sideEventId = null
      entry.strength = Math.max(0.05, (entry.strength || 1) * 0.2)
      delete entry.recallPenalty
      entry.unpinnedBy = 'model'
      entry.unpinnedAt = stamp()
      entry.updatedAt = entry.unpinnedAt
    })

    setSessionBinding(sessionId, {
      unpinCount: used + 1,
      lastUnpinAt: stamp(),
    })
    return { id: resolvedId, entry: updated.entries[resolvedId], remaining: Math.max(0, budget - used - 1) }
  }

  async function privateDelete(args) {
    const libraryId = resolveLibrary(args).libraryId
    const result = await withManagedPrivateWrite(libraryId, () => privateDeleteImpl({ ...args, libraryId }))
    record({
      kind: 'write',
      scope: 'private',
      sessionId: sessionIdOf(args.exec) || null,
      libraryId,
      message: '删除 ' + (args.id || '?'),
      detail: { id: args.id || null, deleted: result?.deleted !== false },
      refs: args.id ? [args.id] : [],
    })
    return result
  }

  async function globalDelete({ id }) {
    const target = String(id || '').trim()
    if (!target) throw new Error('memory id is required')
    const index = loadGlobalIndex()
    const entry = index.entries[target]
    if (!entry) throw new Error(`unknown global memory: ${target}`)
    if (!['archived', 'suppressed', 'expired'].includes(entry.status)) {
      throw new Error('only archived memories can be deleted permanently; archive it first')
    }
    if (Array.isArray(entry.absorbedFrom) && entry.absorbedFrom.length) {
      throw new Error('this merged memory still carries its absorb snapshot; undo the merge first')
    }
    const merged = Object.entries(index.entries).find(([otherId, other]) => otherId !== target
      && other?.status === 'active' && Array.isArray(other.absorbedFrom) && other.absorbedFrom.includes(target))
    if (merged) throw new Error(`this memory is a source of merged memory ${merged[0]}; undo the merge first`)
    const backend = engineRoute()
    let engine = null
    if (backend !== 'lexical') {
      engine = await forget({ route: backend, db: globalDbPath(), name: target })
    }
    await retryStoreWrite(() => updateGlobalIndex((fresh) => {
      if (memoryEntryRevision(fresh.entries[target] ?? null) !== memoryEntryRevision(entry ?? null)) throw new Error('memory changed during deletion; reload and retry')
      delete fresh.entries[target]
      sweepMemoryReferences(fresh.entries, [target])
    }))
    record({
      kind: 'write', scope: 'global', libraryId: null,
      message: '全局记忆永久删除（管理面）',
      detail: { id: target, backend }, refs: [target],
    })
    return { id: target, libraryId: null, deleted: true, backend, engine }
  }

  return Object.freeze({
    pruneDeletedStores,
    previewDelete,
    restoreDeleted,
    privateUnpin,
    privateDelete,
    globalDelete,
  })
}
