import fs from 'node:fs'

export const RETRYABLE_FLUSH_CODES = Object.freeze(['DSH_MEMU_STORE_BUSY', 'EPERM', 'EBUSY', 'EACCES'])

function ownGet(object, key) {
  return object && key != null && Object.hasOwn(object, key) ? object[key] : undefined
}

function ownSet(object, key, value) {
  Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true })
}

function mergeChanges(base, local, disk) {
  if (JSON.stringify(base) === JSON.stringify(local)) return structuredClone(disk)
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  if (!object(base) || !object(local) || !object(disk)) return structuredClone(local)
  const next = { ...disk }
  for (const key of new Set([...Object.keys(base), ...Object.keys(local)])) {
    if (JSON.stringify(ownGet(base, key)) === JSON.stringify(ownGet(local, key))) continue
    if (!Object.hasOwn(local, key)) delete next[key]
    else ownSet(next, key, mergeChanges(ownGet(base, key), local[key], ownGet(disk, key)))
  }
  return next
}

function isStateDocument(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && ['libraries', 'sessions', 'settings', 'workspacePolicies'].every(key => value[key] === undefined
      || value[key] && typeof value[key] === 'object' && !Array.isArray(value[key]))
}

export function createStateStore({
  stateFile,
  stateDir,
  readJson,
  readFailure,
  writeJson,
  withFileLock,
  assertJsonShape,
  mergeState,
  defaultSettings,
  stripFishProjectionEvidence = () => false,
  ensureJsonMigratedToSqlite = () => {},
  syncStateToSqlite = () => {},
  flushObservations = () => {},
  warn = () => {},
  bumpMemoryRevision = () => {},
  noteMemoryWrite = () => {},
  statOf = file => {
    try { return fs.statSync(file) } catch { return null }
  },
  scheduleTimer = globalThis.setTimeout,
  cancelTimer = globalThis.clearTimeout,
  flushMs = 50,
  retryableCodes = RETRYABLE_FLUSH_CODES,
} = {}) {
  const required = {
    stateFile, stateDir, readJson, readFailure, writeJson, withFileLock, assertJsonShape, mergeState,
  }
  for (const [name, value] of Object.entries(required)) {
    if (typeof value !== 'function') throw new TypeError(`state store requires ${name}`)
  }
  if (typeof stripFishProjectionEvidence !== 'function' || typeof ensureJsonMigratedToSqlite !== 'function'
    || typeof syncStateToSqlite !== 'function' || typeof flushObservations !== 'function'
    || typeof warn !== 'function' || typeof bumpMemoryRevision !== 'function' || typeof noteMemoryWrite !== 'function'
    || typeof statOf !== 'function' || typeof scheduleTimer !== 'function' || typeof cancelTimer !== 'function') {
    throw new TypeError('state store dependencies must be functions')
  }
  if (!Number.isFinite(flushMs) || flushMs < 0) throw new TypeError('state store flushMs must be a non-negative number')

  const retryable = new Set(retryableCodes)
  let cache = null
  let dirty = false
  let flushTimer = null

  function readStateFile() {
    const file = stateFile()
    const raw = readJson(file, null)
    if (raw === null) return null
    return assertJsonShape(file, raw, isStateDocument)
  }

  function adoptCache(state, fromReadFailure = false, base = null) {
    const stat = statOf(stateFile())
    cache = {
      dir: stateDir(),
      state,
      base: structuredClone(base || state),
      // True when this cache is a fallback built from defaults because the file
      // could not be read. A fallback must never be written back over real data.
      fromReadFailure,
      mtimeMs: stat ? stat.mtimeMs : 0,
      size: stat ? stat.size : -1,
    }
    return state
  }

  function cancelScheduledFlush() {
    if (!flushTimer) return
    cancelTimer(flushTimer)
    flushTimer = null
  }

  function scheduleFlush() {
    if (flushTimer) return
    flushTimer = scheduleTimer(() => {
      flushTimer = null
      try {
        flushState()
      } catch (error) {
        warn(`state flush failed: ${error?.message || error}`)
        if (retryable.has(error?.code)) scheduleFlush()
      }
    }, flushMs)
    flushTimer?.unref?.()
  }

  function flushStateLocked() {
    const file = stateFile()
    if (!cache.fromReadFailure) {
      // A read can race another process's rename before its post-read stat.
      // Always merge disk truth under the lock; mtime/size is not a transaction.
      const disk = readStateFile()
      if (readFailure(file)) throw new Error('state.json changed but could not be read; pending changes retained')
      // A vanished file is not authoritative empty state: keep the in-memory
      // copy and write it back. Read failures were rejected immediately above.
      const diskState = disk === null ? structuredClone(cache.state) : mergeState(disk, defaultSettings)
      cache.state = mergeChanges(cache.base, cache.state, diskState)
      // Another process can still have old prompt snapshots in its copy on disk.
      stripFishProjectionEvidence(cache.state)
    }
    try {
      writeJson(file, cache.state)
    } catch (error) {
      if (error?.code !== 'dsh-memu-memory/read-failed') throw error
      // The write barrier is set only while the file is unreadable. Re-probe so
      // a transient EBUSY does not freeze the plugin until restart.
      const diskRaw = readStateFile()
      if (readFailure(file) !== null) throw error
      if (cache.fromReadFailure) {
        // The pending write was built on top of a fallback, not the real state.
        // Adopt disk truth and drop the pending fallback write.
        warn('state.json read failed earlier; discarding changes made against the fallback state to avoid overwriting real data')
        dirty = stripFishProjectionEvidence(diskRaw)
        adoptCache(mergeState(diskRaw, defaultSettings), false)
        if (dirty) scheduleFlush()
        return
      }
      writeJson(file, cache.state)
    }
    dirty = false
    try { syncStateToSqlite(cache.state) } catch {}
    noteMemoryWrite('state', null)
    const stat = statOf(file)
    cache.mtimeMs = stat ? stat.mtimeMs : 0
    cache.size = stat ? stat.size : -1
    cache.base = structuredClone(cache.state)
  }

  function loadState() {
    const dir = stateDir()
    if (cache && cache.dir === dir) {
      if (dirty) return cache.state
      const stat = statOf(stateFile())
      if (!stat) {
        // Gone from disk while we hold a good copy: keep it and put it back.
        dirty = true
        scheduleFlush()
        return cache.state
      }
      // A fallback cache never satisfies the mtime check: it is not disk truth,
      // so keep re-reading until the file reads cleanly again.
      if (!cache.fromReadFailure && stat.mtimeMs === cache.mtimeMs && stat.size === cache.size) return cache.state
    }
    dirty = false
    const raw = readStateFile()
    const strippedTransientProjection = stripFishProjectionEvidence(raw)
    // Distinguish "no file yet" (writing defaults is harmless) from "read failed"
    // (writing defaults would destroy the real state still on disk).
    const failed = readFailure(stateFile()) !== null
    const state = adoptCache(mergeState(raw, defaultSettings), failed)
    if (strippedTransientProjection && !failed) {
      dirty = true
      scheduleFlush()
    }
    if (!failed) {
      try { ensureJsonMigratedToSqlite() } catch {}
    }
    return state
  }

  function saveState(state) {
    // Carry the fallback marker over: saving new content does not make a
    // previously failed read trustworthy.
    const previous = cache?.dir === stateDir() ? cache : null
    adoptCache(state, previous?.fromReadFailure === true, previous?.base)
    if (previous) {
      cache.mtimeMs = previous.mtimeMs
      cache.size = previous.size
    }
    dirty = true
    bumpMemoryRevision()
    flushState()
    return state
  }

  function updateState(fn) {
    if (typeof fn !== 'function') throw new TypeError('updateState requires a function')
    const state = structuredClone(loadState())
    const next = fn(state) || state
    if (cache) cache.state = next
    dirty = true
    scheduleFlush()
    return next
  }

  /** Writes any pending bookkeeping change now. Safe to call when clean. */
  function flushState() {
    cancelScheduledFlush()
    try { flushObservations() } catch (error) { warn(`observation flush failed: ${error?.message || error}`) }
    if (!dirty || !cache) return
    try {
      return withFileLock(stateFile(), flushStateLocked)
    } catch (error) {
      // Re-arm after a busy failure so pending bookkeeping is never stranded in
      // memory until an unrelated write or restart. Callers still see the error.
      warn(`state flush failed: ${error?.message || error}`)
      if (retryable.has(error?.code)) scheduleFlush()
      throw error
    }
  }

  function clearCaches() {
    cache = null
    dirty = false
    cancelScheduledFlush()
  }

  function isReadFailureFallback() {
    return cache?.fromReadFailure === true
  }

  function pendingCacheExternallyChanged() {
    if (!cache || !dirty || cache.fromReadFailure) return false
    const stat = statOf(stateFile())
    return Boolean(stat && (cache.mtimeMs !== stat.mtimeMs || cache.size !== stat.size))
  }

  /**
   * Runs a synchronous transaction under the state lock after merging pending
   * local changes into disk truth. Used by durable reservations that must stay
   * atomic across independent host processes.
   */
  function updateMergedLocked(mutator, { readFailureMessage = 'state.json changed but could not be read; pending changes retained' } = {}) {
    if (typeof mutator !== 'function') throw new TypeError('updateMergedLocked requires a function')
    return withFileLock(stateFile(), () => {
      const diskRaw = readStateFile()
      if (readFailure(stateFile())) throw new Error(readFailureMessage)
      const diskState = diskRaw === null
        ? (cache ? structuredClone(cache.state) : mergeState(null, defaultSettings))
        : mergeState(diskRaw, defaultSettings)
      const state = mergeChanges(cache?.base, cache?.state, diskState)
      stripFishProjectionEvidence(state)
      const result = mutator(state)
      writeJson(stateFile(), state)
      try { syncStateToSqlite(state) } catch {}
      noteMemoryWrite('state', null)
      adoptCache(state)
      dirty = false
      return result
    })
  }

  return {
    loadState,
    saveState,
    updateState,
    flushState,
    clearCaches,
    isReadFailureFallback,
    pendingCacheExternallyChanged,
    updateMergedLocked,
  }
}
