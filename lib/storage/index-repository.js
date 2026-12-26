import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export function createIndexRepository({
  stateFile,
  globalIndexFile,
  indexDir,
  createBoundedCache,
  createIndexWriter,
  assertManagedFile = () => {},
  INDEX_OBSERVATION_FIELDS,
  withoutObservationFields,
  validMemoryIndex,
  mergeObservationPatch,
  observationBuffer,
  localCalendarDay,
  migrateIndexVisibility,
  isSafeId,
  readJson,
  writeJson,
  assertJsonShape,
  readFailure,
  withFileLock,
  retryStoreWrite,
  syncIndexToSqlite,
  resetSqliteMigrationCache,
  stamp,
  warn = () => {},
} = {}) {
  const requiredFunctions = {
    stateFile, globalIndexFile, indexDir, createBoundedCache, createIndexWriter,
    withoutObservationFields, validMemoryIndex, mergeObservationPatch, localCalendarDay,
    migrateIndexVisibility, isSafeId, readJson, writeJson, assertJsonShape, readFailure,
    withFileLock, retryStoreWrite, syncIndexToSqlite, resetSqliteMigrationCache, stamp, warn,
  }
  for (const [name, value] of Object.entries(requiredFunctions)) {
    if (typeof value !== 'function') throw new TypeError(`index repository requires ${name}`)
  }
  if (!INDEX_OBSERVATION_FIELDS || typeof INDEX_OBSERVATION_FIELDS.has !== 'function') {
    throw new TypeError('index repository requires INDEX_OBSERVATION_FIELDS')
  }
  if (!observationBuffer || typeof observationBuffer.entries !== 'function'
    || typeof observationBuffer.settle !== 'function' || typeof observationBuffer.holdFile !== 'function'
    || typeof observationBuffer.flush !== 'function' || typeof observationBuffer.clear !== 'function') {
    throw new TypeError('index repository requires an observation buffer')
  }

  // Index files are parsed on every folder in the sidebar, and the parse (full
  // memory text) is the expensive part. Validity is mtime+size, so an external
  // change is always picked up. Callers mutate the returned object and save it
  // straight away -- that is the shape every writer already had.
  const indexCache = createBoundedCache({ name: 'index', maxBytes: 256 * 1024 * 1024, maxEntries: 64, ttlMs: 300000 })
  const indexRevisions = new WeakMap()
  const indexExpiryTimes = new WeakMap()
  const indexRevisionWindows = new WeakMap()

  /** Canonical business-content fingerprint shared by CAS, curator and receipts. */
  function memoryEntrySemanticHash(entry) {
    const canonical = (value, root = false) => {
      if (Array.isArray(value)) return value.map(item => canonical(item))
      if (!value || typeof value !== 'object') return value
      return Object.fromEntries(Object.keys(value).sort()
        .filter(key => !root || !INDEX_OBSERVATION_FIELDS.has(key))
        .map(key => [key, canonical(value[key])]))
    }
    return crypto.createHash('sha256').update(JSON.stringify(canonical(entry ?? null, true))).digest('hex')
  }

  function sameEntrySemantics(a, b) {
    if (a === b) return true
    if (!a || !b) return a === b
    return JSON.stringify(withoutObservationFields(a)) === JSON.stringify(withoutObservationFields(b))
  }

  function indexCacheStats() { return indexCache.stats() }
  function indexDataRevision(index) { return indexRevisions.get(index) || null }
  function indexReadRevision(index) {
    const revision = indexRevisions.get(index)
    if (!revision) return null
    const now = Date.now()
    const day = localCalendarDay(new Date(now))
    const cached = indexRevisionWindows.get(index)
    // Hot reads are O(1); only an exact expiry crossing or clock rollback searches.
    if (cached && cached.day === day && now >= cached.start && now < cached.end) return cached.key
    const times = indexExpiryTimes.get(index) || []
    let lo = 0, hi = times.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (times[mid] <= now) lo = mid + 1
      else hi = mid
    }
    // valid_from/valid_to use the host calendar day, independent of decay buckets.
    const key = `${revision}:${day}:${lo}`
    indexRevisionWindows.set(index, { day, start: lo ? times[lo - 1] : -Infinity, end: times[lo] ?? Infinity, key })
    return key
  }

  function freezeIndex(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
    for (const child of Object.values(value)) freezeIndex(child)
    return Object.freeze(value)
  }

  // O(N) content/qualification hashing belongs to cold admission and successful
  // writes, never hot query hits. Observational writes retain the same corpus key.
  function indexContentRevision(index) {
    const hash = crypto.createHash('sha256')
    for (const [id, entry] of Object.entries(index.entries || {})) {
      const semantic = { ...entry }
      for (const key of INDEX_OBSERVATION_FIELDS) delete semantic[key]
      hash.update(id).update('\u0000').update(JSON.stringify(semantic)).update('\u0000')
    }
    return hash.digest('hex')
  }

  function indexStat(file) {
    try {
      const stat = fs.statSync(file, { bigint: true })
      return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`
    } catch { return null }
  }

  function indexRecord(index, stat) {
    const revision = indexContentRevision(index)
    freezeIndex(index)
    const expiries = Object.values(index.entries || {}).filter(entry => entry.expiresAt)
      .map(entry => Date.parse(entry.expiresAt) || 0).sort((a, b) => a - b)
    indexRevisions.set(index, revision)
    indexExpiryTimes.set(index, expiries)
    return { stat, index, revision, expiries, view: null }
  }

  // The sidebar paints a snapshot of both indexes, and nothing used to tell it when
  // that snapshot had gone stale: a memory written by a tool call, or from the
  // settings pane, stayed invisible until the tab was remounted. Readers poll this
  // counter and refetch only when it moves, so the cheap path is a single number --
  // no entry bodies, no disk read. In-process only; it resets on restart, and that
  // is fine because readers compare it against the number they last painted.
  let sidebarRevision = 0

  function bumpMemoryRevision() {
    sidebarRevision += 1
    return sidebarRevision
  }

  /** Monotonic within this process; see bumpMemoryRevision. */
  function memoryRevision() {
    return sidebarRevision
  }

  // Task E observability. A heartbeat is a client poll; a write event is a save that
  // actually reached disk. Both are in-process timestamps (they reset with the host),
  // and `memu_status` prints them so "the pane is stale" can be told apart from
  // "nothing was written" and from "the pane never polled".
  let lastBeatAt = null
  let lastWriteEvent = null

  function noteMemoryBeat() {
    lastBeatAt = Date.now()
  }

  function noteMemoryWrite(kind, libraryId) {
    lastWriteEvent = { kind, libraryId: libraryId || null, at: Date.now() }
  }

  function syncActivity() {
    return { lastBeatAt, lastWrite: lastWriteEvent }
  }

  // The counter above is per-process, and not every write happens in this process:
  // a tool call served by another module instance, a curator job, or a second window
  // can save an index while this counter stays put. That is exactly how the sidebar
  // ended up needing a manual Refresh -- the heartbeat compared a number only the
  // writer's process could move. This fingerprint is the half both processes share:
  // size and mtime of every file a memory write touches. A handful of statSync calls
  // is cheaper than parsing one index, and it cannot go stale.
  function memoryStamp() {
    const parts = []
    const add = (file, label) => {
      try {
        const info = fs.statSync(file)
        parts.push(label + ":" + info.size + ":" + Math.round(info.mtimeMs))
      } catch {
        parts.push(label + ":-")
      }
    }
    add(stateFile(), "state")
    add(globalIndexFile(), "global")
    let names = []
    try { names = fs.readdirSync(indexDir()).filter((name) => name.endsWith(".json")).sort() } catch {}
    for (const name of names) add(path.join(indexDir(), name), name)
    return parts.join("|")
  }

  function cachedIndex(file, loader, normalize, readOnly = false) {
    const stat = indexStat(file)
    let record = indexCache.get(file)
    if (!record || !stat || record.stat !== stat) {
      const index = loader()
      record = indexRecord(index, stat)
      // A failed-read fallback must never shadow a recovered real file.
      if (stat && !readFailure(file)) indexCache.set(file, record)
    }
    if (readOnly && process.env.DSH_MEMU_INDEX_COW !== '0') {
      if (!record.view) {
        let view = record.index
        if (normalize && Object.values(view.entries).some(entry => entry.visibility === 'session' || 'sessionId' in entry)) {
          view = structuredClone(view)
          normalize(view)
          freezeIndex(view)
        }
        indexRevisions.set(view, record.revision)
        indexExpiryTimes.set(view, record.expiries)
        indexWriter.markReadOnly(view)
        record.view = view
        // A migrated view has separate retained bodies and must be accounted too.
        if (view !== record.index && stat && !readFailure(file)) indexCache.set(file, record)
      }
      return record.view
    }
    return indexSnapshot(record.index, normalize)
  }

  // Writers keep an isolated mutable clone and the exact raw baseline for CAS.
  // Pure readers explicitly opt into the frozen view; migration only changes it.
  function indexSnapshot(index, normalize) {
    const baseline = process.env.DSH_MEMU_INDEX_COW === '0' ? structuredClone(index) : index
    const copy = structuredClone(index)
    if (normalize) normalize(copy)
    indexWriter.setBaseline(copy, baseline)
    indexRevisions.set(copy, indexRevisions.get(index))
    indexExpiryTimes.set(copy, indexExpiryTimes.get(index))
    return copy
  }

  function rememberIndex(file, index) {
    const stat = indexStat(file)
    if (stat) indexCache.set(file, indexRecord(structuredClone(index), stat))
  }

  const indexWriter = createIndexWriter({
    withFileLock,
    readJson,
    writeJson,
    assertJsonShape,
    assertManagedFile,
    rememberIndex,
  })

  const indexWriteListeners = new Set()
  function onPrivateIndexWrite(listener) {
    indexWriteListeners.add(listener)
    return () => indexWriteListeners.delete(listener)
  }

  const cacheResetListeners = new Set()

  /** Modules holding derived caches subscribe here instead of state importing them. */
  function onClearCaches(listener) {
    cacheResetListeners.add(listener)
    return () => cacheResetListeners.delete(listener)
  }

  function observationFile(scope, libraryId) {
    return scope === 'global' ? globalIndexFile() : path.join(indexDir(), `${libraryId}.json`)
  }

  function pendingObservationEntries(file) {
    return observationBuffer.entries(file)
  }

  function applyPendingObservations(index, updates) {
    if (!updates?.size || !index?.entries) return index
    for (const [id, patch] of updates) {
      const entry = index.entries[id]
      if (entry) mergeObservationPatch(entry, patch)
    }
    return index
  }

  function persistObservation(record) {
    const apply = index => applyPendingObservations(index, record.updates)
    if (record.scope === 'global') updateGlobalIndex(apply, { bumpRevision: false })
    else updatePrivateIndex(record.libraryId, apply, { bumpRevision: false })
  }

  // Observation overlay view: shallow-copy the entries shell and only the changed
  // entries, retaining revision/expiry registration for the frozen index.
  function pendingObservationView(index, pending) {
    const entries = { ...index.entries }
    for (const [id, patch] of pending) {
      const entry = entries[id]
      if (!entry) continue
      entries[id] = mergeObservationPatch({ ...entry }, patch)
    }
    const view = { ...index, entries }
    indexRevisions.set(view, indexRevisions.get(index))
    indexExpiryTimes.set(view, indexExpiryTimes.get(index))
    indexWriter.markReadOnly(view)
    return freezeIndex(view)
  }

  function stageIndexObservation({ scope = 'private', libraryId = null, updates = {} } = {}) {
    const entries = Object.entries(updates || {}).filter(([id, patch]) => id && patch && typeof patch === 'object')
    if (!entries.length) return 0
    if (scope !== 'global' && !isSafeId(libraryId)) return 0
    const file = observationFile(scope, libraryId)
    return observationBuffer.stage({ file, scope, libraryId, updates: Object.fromEntries(entries) })
  }

  /** Force all pending observation overlays to disk now (backup/export/dispose/tests). */
  function flushIndexObservations() {
    return observationBuffer.flush()
  }

  function settleObservations(file, saved) {
    observationBuffer.settle(file, saved)
  }

  const activeIndexBatches = new Map()
  function activeBatchFor(file, token) {
    if (!token) return null
    const batch = activeIndexBatches.get(token)
    return batch && batch.file === file && !batch.aborted ? batch : null
  }

  function batchAbortedError() {
    const error = new Error('memory index batch was aborted before commit')
    error.code = 'BATCH_ABORTED'
    return error
  }

  /** Read the in-flight batch snapshot for privateRemember's dedupe checks. */
  function privateIndexBatchSnapshot(batchToken) {
    const batch = batchToken ? activeIndexBatches.get(batchToken) : null
    return batch ? structuredClone(batch.index) : null
  }

  /** Defer a side effect until the batch index has actually been persisted. */
  function deferIndexBatchEffect(batchToken, effect) {
    const batch = batchToken ? activeIndexBatches.get(batchToken) : null
    if (!batch || batch.aborted || typeof effect !== 'function') return false
    batch.effects.push(effect)
    return true
  }

  /** Coalesce several private index writes into one disk commit (remember_batch). */
  async function withPrivateIndexBatch(libraryId, fn) {
    if (!isSafeId(libraryId)) throw new Error('invalid library id')
    const file = path.join(indexDir(), `${libraryId}.json`)
    assertManagedFile(file)
    const token = crypto.randomUUID()
    const working = loadPrivateIndex(libraryId)
    const batch = { token, libraryId, file, index: working, baseline: indexWriter.baselineOf(working) || null, dirty: false, bumpRevision: false, aborted: false, effects: [] }
    activeIndexBatches.set(token, batch)
    const releaseObservationHold = observationBuffer.holdFile(file)
    let fnFailed = false
    try {
      const result = await fn(token)
      if (batch.aborted) throw batchAbortedError()
      return result
    } catch (error) {
      fnFailed = true
      batch.aborted = true
      throw error
    } finally {
      if (activeIndexBatches.get(token) === batch) activeIndexBatches.delete(token)
      releaseObservationHold()
      if (!batch.aborted && batch.dirty) {
        if (batch.baseline) indexWriter.setBaseline(batch.index, batch.baseline)
        try {
          await retryStoreWrite(() => savePrivateIndex(libraryId, batch.index, { bumpRevision: batch.bumpRevision }))
          for (const effect of batch.effects.splice(0)) {
            try { effect() } catch (effectError) { warn(`batch side effect failed: ${effectError?.message || effectError}`) }
          }
        } catch (error) {
          if (!fnFailed) throw error
        }
      }
    }
  }

  function loadPrivateIndex(libraryId, { readOnly = false } = {}) {
    if (!isSafeId(libraryId)) throw new Error('invalid library id')
    const file = path.join(indexDir(), `${libraryId}.json`)
    assertManagedFile(file)
    const index = cachedIndex(file, () => {
      let raw = readJson(file, null)
      if (raw !== null) raw = assertJsonShape(file, raw, validMemoryIndex)
      return raw && typeof raw === 'object' ? { version: 1, entries: raw.entries || {} } : { version: 1, entries: {} }
    }, (index) => {
      // An older version stored `visibility: 'session'` (a lease on one conversation).
      // That level is gone; libraries written by it are read as `shared` here -- the one
      // chokepoint every reader and writer passes through -- so no consumer has to know
      // the level ever existed. Only the view is upgraded; the baseline stays the raw file
      // so the next ordinary write persists the conversion (see `indexSnapshot`).
      migrateIndexVisibility(index, stamp())
    }, readOnly)
    const pending = pendingObservationEntries(file)
    if (!pending) return index
    return readOnly
      ? pendingObservationView(index, pending)
      : applyPendingObservations(index, pending)
  }

  function readPrivateIndex(libraryId) {
    return loadPrivateIndex(libraryId, { readOnly: true })
  }

  /**
   * Persist one library index.
   *
   * `bumpRevision: false` exists for writes that cannot change what recall would find:
   * the injector's own bookkeeping (injectCount / lastInjectAt) runs *after* every
   * successful injection, so bumping the revision there guaranteed that the next turn's
   * recall and BM25 corpus both missed. The write still happens, still notifies
   * listeners and still records the write event -- only the "something a cached result
   * depends on changed" claim is withheld, because it is not true.
   */
  function savePrivateIndex(libraryId, index, { bumpRevision = true } = {}) {
    if (!isSafeId(libraryId)) throw new Error('invalid library id')
    if (!validMemoryIndex(index)) throw new Error('invalid memory index shape')
    const file = path.join(indexDir(), `${libraryId}.json`)
    assertManagedFile(file)
    const saved = indexWriter.write(file, index, (persisted, { changedIds, preWriteStat }) => {
      syncIndexToSqlite('private', libraryId, persisted, {
        relPath: `index/${libraryId}.json`,
        observationOnly: !bumpRevision,
        changedIds,
        preWriteStat,
      })
    })
    settleObservations(file, saved)
    if (bumpRevision) bumpMemoryRevision()
    noteMemoryWrite('private', libraryId)
    for (const listener of indexWriteListeners) {
      try { listener(libraryId, saved) } catch (error) { warn(`memory sidecar update failed: ${error?.message || error}`) }
    }
  }

  function loadGlobalIndex({ readOnly = false } = {}) {
    const file = globalIndexFile()
    assertManagedFile(file)
    const index = cachedIndex(file, () => {
      let raw = readJson(file, null)
      if (raw !== null) raw = assertJsonShape(file, raw, validMemoryIndex)
      return raw && typeof raw === 'object' ? { version: 1, entries: raw.entries || {} } : { version: 1, entries: {} }
    }, undefined, readOnly)
    const pending = pendingObservationEntries(file)
    if (!pending) return index
    return readOnly
      ? pendingObservationView(index, pending)
      : applyPendingObservations(index, pending)
  }

  function readGlobalIndex() {
    return loadGlobalIndex({ readOnly: true })
  }

  function saveGlobalIndex(index, { bumpRevision = true } = {}) {
    if (!validMemoryIndex(index)) throw new Error('invalid memory index shape')
    const file = globalIndexFile()
    assertManagedFile(file)
    const saved = indexWriter.write(file, index, (persisted, { changedIds, preWriteStat }) => {
      syncIndexToSqlite('global', '', persisted, {
        relPath: 'index/global.json',
        observationOnly: !bumpRevision,
        changedIds,
        preWriteStat,
      })
    })
    settleObservations(globalIndexFile(), saved)
    if (bumpRevision) bumpMemoryRevision()
    noteMemoryWrite('global', null)
  }

  /** Counts only -- no titles, no text. Cheap enough to call per folder. */
  function summarizeIndex(index) {
    const entries = Object.values(index?.entries || {})
    const live = entries.filter((e) => e && !['archived', 'suppressed', 'expired', 'pending_review', 'superseded'].includes(e.status)
      && (!e.expiresAt || Date.parse(e.expiresAt) > Date.now()))
    return {
      total: entries.length,
      active: live.length,
      pinned: live.filter((e) => e.layer === 'must_remember').length,
      marginalized: entries.filter((e) => e.marginalized === true).length,
      openLoop: live.filter((e) => e.openLoop === true).length,
      archived: entries.filter((e) => e.status === 'archived').length,
    }
  }

  /**
   * Read-modify-write of one library index. The mutator is synchronous, so two
   * calls can never interleave. Callers that await a backend write (MemU commit,
   * a consolidation job) must reach for this *after* the await -- reading before it
   * and saving afterward leaves a lost-update window this lock closes.
   */
  function updatePrivateIndex(libraryId, mutator, { bumpRevision = true, batchToken = null } = {}) {
    if (!isSafeId(libraryId)) throw new Error('invalid library id')
    const file = path.join(indexDir(), `${libraryId}.json`)
    assertManagedFile(file)
    if (batchToken) {
      const batch = activeBatchFor(file, batchToken)
      if (!batch) throw batchAbortedError()
      // Run every mutator on a private copy so a throw leaves no half-applied
      // changes in the batch that would still be committed in its finally block.
      const draft = structuredClone(batch.index)
      const next = mutator(draft) || draft
      if (next?.then) throw new Error('index mutators must be synchronous')
      batch.index = next
      if (batch.baseline) indexWriter.setBaseline(next, batch.baseline)
      batch.dirty = true
      batch.bumpRevision = batch.bumpRevision || bumpRevision
      return next
    }
    return withFileLock(file, () => {
      indexCache.delete(file)
      const index = loadPrivateIndex(libraryId)
      const next = mutator(index) || index
      if (next?.then) throw new Error('index mutators must be synchronous')
      if (next !== index) indexWriter.copyBaseline(next, index)
      savePrivateIndex(libraryId, next, { bumpRevision })
      return next
    })
  }

  /** A synchronous single-entry transaction. Unchanged frozen bodies are shared
   *  while preparing the write; the file lock protects the complete snapshot. */
  function updatePrivateEntry(libraryId, id, mutator, { batchToken = null } = {}) {
    if (!isSafeId(libraryId)) throw new Error('invalid library id')
    const file = path.join(indexDir(), `${libraryId}.json`)
    assertManagedFile(file)
    const batch = batchToken ? activeBatchFor(file, batchToken) : null
    if (batchToken && !batch) throw batchAbortedError()
    if (batch) {
      if (!Object.hasOwn(batch.index.entries, id)) throw new Error(`unknown memory: ${id}`)
      const entry = structuredClone(batch.index.entries[id])
      const result = mutator(entry)
      if (result?.then) throw new Error('index mutators must be synchronous')
      if (result !== false) {
        batch.index.entries[id] = entry
        batch.dirty = true
        batch.bumpRevision = true
      }
      return entry
    }
    return withFileLock(file, () => {
      const current = readPrivateIndex(libraryId)
      if (!Object.hasOwn(current.entries, id)) throw new Error(`unknown memory: ${id}`)
      const entry = structuredClone(current.entries[id])
      const result = mutator(entry)
      if (result?.then) throw new Error('index mutators must be synchronous')
      if (result !== false) {
        // No await or external work may separate the locked read and publication.
        savePrivateIndex(libraryId, { ...current, entries: { ...current.entries, [id]: entry } })
      }
      return entry
    })
  }

  function updateGlobalIndex(mutator, { bumpRevision = true } = {}) {
    const file = globalIndexFile()
    assertManagedFile(file)
    return withFileLock(file, () => {
      indexCache.delete(file)
      const index = loadGlobalIndex()
      const next = mutator(index) || index
      if (next?.then) throw new Error('index mutators must be synchronous')
      if (next !== index) indexWriter.copyBaseline(next, index)
      saveGlobalIndex(next, { bumpRevision })
      return next
    })
  }

  function newMemoryId(prefix = 'mem') {
    return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`
  }

  const RELATION_POINTER_FIELDS = ['duplicateOf', 'conflictingWith', 'relatedTo', 'supersededBy', 'supersedes', 'conflicts_with', 'absorbedBy']

  /** Remove rows for removedIds plus every inbound link/relation pointer to them (in place). */
  function sweepMemoryReferences(entries, removedIds) {
    const removed = new Set(removedIds || [])
    for (const other of Object.values(entries || {})) {
      if (!other || typeof other !== 'object') continue
      if (Array.isArray(other.links) && other.links.some(link => removed.has(link?.to))) {
        other.links = other.links.filter(link => !removed.has(link?.to))
      }
      for (const key of RELATION_POINTER_FIELDS) {
        if (Array.isArray(other[key])) {
          if (other[key].some(value => removed.has(value))) other[key] = other[key].filter(value => !removed.has(value))
        } else if (removed.has(other[key])) delete other[key]
      }
    }
  }

  function clearCaches() {
    observationBuffer.clear()
    // Abort live batches logically without wiping per-file refcounts: each batch's
    // own finally block releases exactly one registration, so a new batch started
    // after clearCaches is never under-counted by an older batch's exit.
    for (const batch of activeIndexBatches.values()) { batch.aborted = true; batch.dirty = false }
    indexCache.clear()
    resetSqliteMigrationCache()
    for (const listener of cacheResetListeners) {
      try { listener() } catch {}
    }
    // A restore or an external edit replaced the files under us; the sidebar must
    // not keep painting what it read before.
    bumpMemoryRevision()
    noteMemoryWrite('restore', null)
  }

  return {
    memoryEntrySemanticHash,
    sameEntrySemantics,
    indexCacheStats,
    indexDataRevision,
    indexReadRevision,
    bumpMemoryRevision,
    memoryRevision,
    noteMemoryBeat,
    noteMemoryWrite,
    syncActivity,
    memoryStamp,
    onPrivateIndexWrite,
    onClearCaches,
    persistObservation,
    stageIndexObservation,
    flushIndexObservations,
    privateIndexBatchSnapshot,
    deferIndexBatchEffect,
    withPrivateIndexBatch,
    loadPrivateIndex,
    readPrivateIndex,
    savePrivateIndex,
    loadGlobalIndex,
    readGlobalIndex,
    saveGlobalIndex,
    summarizeIndex,
    updatePrivateIndex,
    updatePrivateEntry,
    updateGlobalIndex,
    newMemoryId,
    sweepMemoryReferences,
    clearCaches,
  }
}
