import fs from 'node:fs'
import { mergeObservationPatch } from './observation-buffer.js'

export const INDEX_OBSERVATION_FIELDS = new Set([
  'injectCount',
  'lastInjectAt',
  'lastAccessAt',
  'accessCount',
  'vector',
  'vectorPending',
])

export function withoutObservationFields(entry) {
  const copy = { ...entry }
  for (const key of INDEX_OBSERVATION_FIELDS) delete copy[key]
  return copy
}

export function validMemoryIndex(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && value.entries && typeof value.entries === 'object' && !Array.isArray(value.entries)
    && Object.values(value.entries).every((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
}

export function createIndexWriter({
  withFileLock,
  readJson,
  writeJson,
  assertJsonShape,
  assertManagedFile = null,
  rememberIndex = () => {},
} = {}) {
  const baselines = new WeakMap()
  const readOnlyViews = new WeakSet()
  const changedIdsByIndex = new WeakMap()

  function markReadOnly(index) {
    readOnlyViews.add(index)
    return index
  }

  function setBaseline(index, baseline) {
    baselines.set(index, baseline)
    return index
  }

  function copyBaseline(next, previous) {
    if (baselines.has(previous)) baselines.set(next, baselines.get(previous))
    return next
  }

  function baselineOf(index) {
    return baselines.get(index)
  }

  function changedIdsOf(index) {
    return changedIdsByIndex.get(index) || null
  }

  function write(file, index, onPersisted = null) {
    if (readOnlyViews.has(index)) {
      throw new TypeError('read-only index view cannot be saved; load a mutable snapshot')
    }
    // Validate the managed index root/file and the lock's parent directory before
    // taking the lock, so a junctioned index/ never redirects a write (or its lock)
    // outside the managed data root.
    if (typeof assertManagedFile === 'function') assertManagedFile(file)
    return withFileLock(file, () => {
      // Re-validate inside the lock; the path may have been swapped after admission.
      if (typeof assertManagedFile === 'function') assertManagedFile(file)
      let preWriteStat = null
      try {
        const stat = fs.lstatSync(file)
        if (stat.isFile() && !stat.isSymbolicLink()) {
          preWriteStat = { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size }
        }
      } catch {}
      const base = baselines.get(index)
      let next = index
      let changedIds = null
      if (base) {
        changedIds = []
        const fresh = readJson(file, { version: 1, entries: {} })
        if (!validMemoryIndex(fresh)) {
          assertJsonShape(file, fresh, validMemoryIndex)
          throw new Error('memory index changed to an invalid shape; restore it before writing')
        }
        next = { ...fresh, entries: { ...(fresh.entries || {}) } }
        const before = base.entries || {}
        const semantic = (entry) => {
          if (!entry || typeof entry !== 'object') return JSON.stringify(entry)
          return JSON.stringify(withoutObservationFields(entry))
        }
        const observationPatchOf = (entry, baseEntry) => {
          const patch = {}
          if (!entry || typeof entry !== 'object') return patch
          for (const key of INDEX_OBSERVATION_FIELDS) {
            if (Object.hasOwn(entry, key)) patch[key] = entry[key]
            else if (baseEntry && Object.hasOwn(baseEntry, key)) patch[key] = undefined
          }
          return patch
        }
        const observationFieldChanged = (beforeEntry, entry, key) => {
          if (Object.hasOwn(beforeEntry || {}, key) !== Object.hasOwn(entry || {}, key)) return true
          const previous = beforeEntry?.[key] ?? null
          const current = entry?.[key] ?? null
          if (previous === current) return false
          if (previous && current && typeof previous === 'object' && typeof current === 'object') {
            return JSON.stringify(previous) !== JSON.stringify(current)
          }
          return true
        }
        for (const id of new Set([...Object.keys(before), ...Object.keys(index.entries || {})])) {
          const value = Object.hasOwn(index.entries || {}, id) ? index.entries[id] : undefined
          if (JSON.stringify(before[id]) === JSON.stringify(value)) continue
          if (semantic(before[id]) === semantic(value)) {
            const diskEntry = next.entries[id]
            if (diskEntry && value && typeof value === 'object') {
              next.entries[id] = mergeObservationPatch({ ...diskEntry }, observationPatchOf(value, before[id]))
              changedIds.push(id)
            }
            continue
          }
          if (semantic(before[id]) !== semantic(next.entries[id])) {
            const error = new Error(`memory ${id} changed concurrently; reload and retry`)
            error.code = 'DSH_MEMU_CONCURRENT_MODIFICATION'
            throw error
          }
          changedIds.push(id)
          if (value === undefined) delete next.entries[id]
          else {
            const merged = structuredClone(value)
            const diskEntry = next.entries[id]
            if (diskEntry) {
              for (const key of INDEX_OBSERVATION_FIELDS) {
                if (observationFieldChanged(before[id], value, key)) continue
                if (Object.hasOwn(diskEntry, key)) merged[key] = structuredClone(diskEntry[key])
                else delete merged[key]
              }
            }
            next.entries[id] = merged
          }
        }
      }
      writeJson(file, next)
      rememberIndex(file, next)
      if (changedIds !== null) changedIdsByIndex.set(next, changedIds)
      if (typeof onPersisted === 'function') {
        try { onPersisted(next, { changedIds, preWriteStat }) } catch {}
      }
      return next
    })
  }

  return { write, markReadOnly, setBaseline, copyBaseline, baselineOf, changedIdsOf }
}
