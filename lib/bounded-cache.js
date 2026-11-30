// Shared process-local LRU. Byte accounting is an estimate, not an RSS claim.
const registry = new Map()

export function estimateBytes(value) {
  const seen = new WeakSet()
  const stack = [value]
  let bytes = 0
  while (stack.length) {
    const item = stack.pop()
    if (typeof item === 'string') { bytes += item.length * 2 + 16; continue }
    if (item === null || typeof item !== 'object') { bytes += 8; continue }
    if (seen.has(item)) continue
    seen.add(item)
    bytes += 48
    if (ArrayBuffer.isView(item)) bytes += item.byteLength
    else if (item instanceof ArrayBuffer) bytes += item.byteLength
    else if (item instanceof Map) for (const [key, val] of item) { bytes += 24; stack.push(key, val) }
    else if (item instanceof Set) for (const val of item) { bytes += 16; stack.push(val) }
    else for (const [key, val] of Object.entries(item)) { bytes += key.length * 2 + 16; stack.push(val) }
  }
  return bytes
}

export function createBoundedCache({ maxBytes = 32 * 1024 * 1024, maxEntries = 256, ttlMs = 120000, now = Date.now, sizeOf = estimateBytes, onEvict = null, name = null } = {}) {
  if (!(maxBytes >= 0) || !(maxEntries >= 1) || !(ttlMs >= 0)) throw new Error('invalid bounded cache limits')
  const entries = new Map()
  let bytes = 0
  let hits = 0
  let misses = 0
  let evictions = 0
  let expirations = 0
  let oversized = 0
  function remove(key, reason = null) {
    const record = entries.get(key)
    if (!record) return false
    entries.delete(key)
    bytes -= record.bytes
    if (reason) {
      evictions++
      if (reason === 'ttl') expirations++
      onEvict?.(key, record.value, reason)
    }
    return true
  }
  const cache = {
    get size() { return entries.size },
    get(key) {
      const record = entries.get(key)
      if (!record) { misses++; return undefined }
      if (now() >= record.expiresAt) { remove(key, 'ttl'); misses++; return undefined }
      entries.delete(key)
      entries.set(key, record)
      hits++
      return record.value
    },
    set(key, value) {
      const size = Math.max(0, Number(sizeOf(value, key))) + estimateBytes(key)
      if (!Number.isFinite(size)) throw new Error('invalid cache byte estimate')
      remove(key)
      if (size > maxBytes) { oversized++; return cache }
      entries.set(key, { value, bytes: size, expiresAt: now() + ttlMs })
      bytes += size
      while (bytes > maxBytes || entries.size > maxEntries) remove(entries.keys().next().value, 'capacity')
      return cache
    },
    delete: key => remove(key),
    clear() { for (const key of entries.keys()) remove(key, 'clear') },
    keys() { return entries.keys() },
    *entries() { for (const [key, record] of entries) yield [key, record.value] },
    [Symbol.iterator]() { return cache.entries() },
    stats() { return { size: entries.size, bytes, maxBytes, maxEntries, ttlMs, hits, misses, evictions, expirations, oversized, byteAccounting: 'estimate' } },
  }
  if (name) registry.set(name, cache)
  return cache
}

/** Counts/limits only; never returns cache keys, bodies or private library ids. */
export function cacheDiagnostics() {
  return Object.fromEntries([...registry].map(([name, cache]) => [name, cache.stats()]))
}
