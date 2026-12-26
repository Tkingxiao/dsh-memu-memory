export const OBSERVATION_COUNT_FIELDS = new Set(['injectCount', 'accessCount'])

export function mergeObservationPatch(target, patch) {
  for (const [key, value] of Object.entries(patch || {})) {
    if (value === undefined) { delete target[key]; continue }
    if (OBSERVATION_COUNT_FIELDS.has(key)) target[key] = Math.max(Number(target[key]) || 0, Number(value) || 0)
    else if ((key === 'lastInjectAt' || key === 'lastAccessAt') && typeof value === 'string') {
      target[key] = !target[key] || String(value) > String(target[key]) ? value : target[key]
    } else target[key] = value
  }
  return target
}

export function createObservationBuffer({
  persist,
  warn = () => {},
  isRetryable = () => false,
  delayMs = 2000,
} = {}) {
  if (typeof persist !== 'function') throw new TypeError('observation buffer requires a persist callback')
  const pending = new Map()
  const heldFiles = new Map()
  let timer = null
  let pauseCount = 0

  function schedule() {
    if (timer || !pending.size) return
    timer = setTimeout(() => {
      timer = null
      try {
        flush()
      } catch (error) {
        warn(`observation flush failed: ${error?.message || error}`)
        if (pending.size) schedule()
      }
    }, delayMs)
    timer.unref?.()
  }

  function stage({ file, scope = 'private', libraryId = null, updates = {} } = {}) {
    if (pauseCount > 0 || !file) return 0
    const entries = Object.entries(updates || {}).filter(([id, patch]) => id && patch && typeof patch === 'object')
    if (!entries.length) return 0
    let record = pending.get(file)
    if (!record) {
      record = { scope, libraryId: scope === 'global' ? null : libraryId, updates: new Map() }
      pending.set(file, record)
    }
    for (const [id, patch] of entries) {
      const current = record.updates.get(id) || {}
      record.updates.set(id, mergeObservationPatch(current, patch))
    }
    schedule()
    return entries.length
  }

  function flush() {
    if (pauseCount > 0) return 0
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    let flushed = 0
    let retryableRemaining = false
    for (const [file, record] of [...pending]) {
      const count = record.updates.size
      if (!count) { pending.delete(file); continue }
      if ((heldFiles.get(file) || 0) > 0) { retryableRemaining = true; continue }
      try {
        persist(record, { file })
        pending.delete(file)
        flushed += count
      } catch (error) {
        warn(`observation flush failed for ${record.libraryId || 'global'}: ${error?.message || error}`)
        if (isRetryable(error?.code)) retryableRemaining = true
      }
    }
    if (retryableRemaining && pending.size && !timer) schedule()
    return flushed
  }

  function settle(file, saved) {
    const record = pending.get(file)
    if (!record?.updates?.size) return
    for (const [id, patch] of [...record.updates]) {
      const entry = saved?.entries?.[id]
      if (!entry) continue
      const satisfied = Object.entries(patch).every(([key, value]) => {
        if (OBSERVATION_COUNT_FIELDS.has(key)) return (Number(entry[key]) || 0) >= (Number(value) || 0)
        if (key === 'lastInjectAt' || key === 'lastAccessAt') return !entry[key] || String(entry[key]) >= String(value)
        if (value === undefined) return !Object.hasOwn(entry, key)
        return entry[key] === value
      })
      if (satisfied) record.updates.delete(id)
    }
    if (!record.updates.size) pending.delete(file)
  }

  function holdFile(file) {
    heldFiles.set(file, (heldFiles.get(file) || 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (heldFiles.get(file) || 1) - 1
      if (remaining > 0) heldFiles.set(file, remaining)
      else heldFiles.delete(file)
    }
  }

  return {
    stage,
    flush,
    settle,
    holdFile,
    entries: (file) => pending.get(file)?.updates || null,
    discard: (file) => pending.delete(file),
    pause() { pauseCount += 1 },
    resume() {
      pauseCount = Math.max(0, pauseCount - 1)
      if (pauseCount === 0 && pending.size) schedule()
    },
    clear() {
      if (timer) clearTimeout(timer)
      timer = null
      pending.clear()
    },
  }
}
