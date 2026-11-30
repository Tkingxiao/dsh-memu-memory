import fs from 'node:fs'
import path from 'node:path'
import { buildCorpus, bm25, tokenize } from '../text-retrieval.js'
import { createBoundedCache } from '../bounded-cache.js'
import {
  HEADER_BYTES, HEAD_BYTES, POSTING_BYTES, TERM_BLOCK_ROWS, fileDigest, fileStamp, validateBinary, validateBinaryHeader,
  decodeHead, headFromEntry, invariant, rtError, readRange,
} from './format.js'
import {
  indexLocation, sourceInfo, readPublished, readJsonLimited, memoryDocumentText, failureCode,
  validGeneration, validSegmentId,
} from './manifest.js'
import { rebuildRtIndex, updateRtIndex } from './builder.js'

// Only compact derived data enter this process-wide LRU, never source indexes,
// entries, bodies or permission predicates. Limits cover all controller instances.
const snapshots = createBoundedCache({ name: 'rtIndex', maxBytes: 96 * 1024 * 1024, maxEntries: 16, ttlMs: 60000 })
const termBlocks = createBoundedCache({ name: 'rtTermBlocks', maxBytes: 8 * 1024 * 1024, maxEntries: 512, ttlMs: 60000 })
const io = { admittedBytes: 0, postingBytes: 0, dictionaryBytes: 0 }
export const rtIndexCacheStats = () => ({ ...snapshots.stats(), termBlocks: termBlocks.stats(), io: { ...io } })
export const clearRtIndexCaches = () => { snapshots.clear(); termBlocks.clear() }

function termSpan(segment, term) {
  const { anchors, bytes, postings, count } = segment.terms
  let lo = 0
  let hi = anchors.length - 1
  let block = -1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (anchors[mid][0] <= term) { block = mid; lo = mid + 1 } else hi = mid - 1
  }
  if (block < 0) return null
  const key = `${segment.directory}:${segment.descriptor.files['terms.bin'].sha256}:${block}`
  let rows = termBlocks.get(key)
  if (!rows) {
    const offset = anchors[block][1]
    const end = anchors[block + 1]?.[1] ?? bytes
    const length = end - offset
    invariant(length > 0 && length <= 16 * 1024 * 1024)
    const data = readRange(path.join(segment.directory, 'terms.bin'), offset, length)
    const file = path.join(segment.directory, 'terms.bin')
    invariant(fileStamp(file) === segment.stamps.find(row => row[0] === file)?.[1], 'RT_CHANGED_DURING_READ')
    io.dictionaryBytes += length
    invariant(data[data.length - 1] === 10)
    try { rows = data.toString('utf8').trimEnd().split('\n').map(row => JSON.parse(row)) } catch { throw rtError('RT_CORRUPT') }
    invariant(rows.length === Math.min(TERM_BLOCK_ROWS, count - block * TERM_BLOCK_ROWS))
    let cursor = anchors[block][2]
    let previous = null
    for (const row of rows) {
      invariant(Array.isArray(row) && row.length === 3)
      invariant(typeof row[0] === 'string' && (previous === null || previous < row[0]))
      invariant(row[1] === cursor && Number.isSafeInteger(row[2]) && row[2] > 0)
      cursor += row[2]
      previous = row[0]
    }
    invariant(rows[0][0] === anchors[block][0] && cursor === (anchors[block + 1]?.[2] ?? postings))
    invariant(block + 1 === anchors.length || previous < anchors[block + 1][0])
    termBlocks.set(key, rows)
  }
  lo = 0
  hi = rows.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (rows[mid][0] === term) return rows[mid].slice(1)
    if (rows[mid][0] < term) lo = mid + 1
    else hi = mid - 1
  }
  return null
}

function loadSegment(root, descriptor) {
  const directory = path.join(root, 'segments', descriptor.id)
  invariant(!fs.lstatSync(path.join(root, 'segments')).isSymbolicLink())
  invariant(!fs.lstatSync(directory).isSymbolicLink())
  const stamps = []
  for (const [name, expected] of Object.entries(descriptor.files)) {
    const file = path.join(directory, name)
    if (name.startsWith('bodies/')) invariant(!fs.lstatSync(path.join(directory, 'bodies')).isSymbolicLink())
    const before = fileStamp(file)
    const actual = fileDigest(file)
    io.admittedBytes += actual.size
    invariant(actual.size === expected.size && actual.sha256 === expected.sha256)
    invariant(fileStamp(file) === before, 'RT_CHANGED_DURING_READ')
    stamps.push([file, before])
  }
  const metadata = readJsonLimited(path.join(directory, 'metadata.json'))
  invariant(Array.isArray(metadata?.ids) && metadata.ids.length === descriptor.count)
  const segmentIds = new Set(metadata.ids)
  invariant(metadata.ids.every(id => typeof id === 'string') && segmentIds.size === metadata.ids.length)
  for (const key of ['domains', 'layers', 'statuses', 'visibilities']) {
    invariant(Array.isArray(metadata[key]) && metadata[key].every(value => typeof value === 'string'))
  }
  const heads = fs.readFileSync(path.join(directory, 'heads.bin'))
  validateBinary(heads, 'DMRH', HEAD_BYTES, descriptor.count)
  const totalPostings = validateBinaryHeader(readRange(path.join(directory, 'postings.bin'), 0, HEADER_BYTES), descriptor.files['postings.bin'].size, 'DMRP', POSTING_BYTES)
  const terms = readJsonLimited(path.join(directory, 'terms.json'))
  const removed = readJsonLimited(path.join(directory, 'removed.json'))
  invariant(Array.isArray(removed) && removed.every(id => typeof id === 'string') && new Set(removed).size === removed.length)
  invariant(!removed.some(id => segmentIds.has(id)))
  invariant(Number.isSafeInteger(terms?.count) && terms.count >= 0)
  invariant(terms.bytes === descriptor.files['terms.bin'].size && terms.postings === totalPostings)
  invariant(Array.isArray(terms.anchors) && terms.anchors.length === Math.ceil(terms.count / TERM_BLOCK_ROWS))
  let byteCursor = -1
  let postingCursor = -1
  let previous = null
  for (const row of terms.anchors) {
    invariant(Array.isArray(row) && row.length === 3)
    const [term, offset, cursor] = row
    invariant(typeof term === 'string' && (previous === null || previous < term))
    invariant(Number.isSafeInteger(offset) && offset > byteCursor && offset < terms.bytes)
    invariant(Number.isSafeInteger(cursor) && cursor > postingCursor && cursor < totalPostings)
    if (previous === null) invariant(offset === 0 && cursor === 0)
    byteCursor = offset
    postingCursor = cursor
    previous = term
  }
  if (!terms.count) invariant(terms.bytes === 0 && totalPostings === 0)
  // Validate body ranges before exposing even a head; truncated shards are not
  // interpreted as absent/empty source memories.
  for (let slot = 0; slot < descriptor.count; slot++) {
    const head = decodeHead(heads, metadata, slot)
    const body = descriptor.files[`bodies/${String(head.bodyShard).padStart(8, '0')}.bin`]
    invariant(body && head.bodyOffset + head.bodyLength <= body.size)
  }
  for (const [file, stamp] of stamps) invariant(fileStamp(file) === stamp, 'RT_CHANGED_DURING_READ')
  return { directory, descriptor, metadata, heads, terms, removed, stamps }
}

/** IO boundary. The returned snapshot is read-only by contract and contains no source entries. */
export function openRtIndex(options, source) {
  const location = indexLocation(options)
  const documentVersion = options.documentVersion ?? 'memory-title-body-tags-captions-v1'
  const { manifest, checksum } = readPublished(location, documentVersion, sourceInfo(source))
  const key = `${location.root}:${checksum}`
  let snapshot = snapshots.get(key)
  if (snapshot) {
    try {
      for (const segment of snapshot.segments) for (const [file, stamp] of segment.stamps) {
        invariant(fileStamp(file) === stamp, 'RT_ARTIFACT_CHANGED')
      }
      return snapshot
    } catch (error) { snapshots.delete(key); throw error }
  }
  // Refuse pathological cold working sets before allocating heads/JSON/maps.
  // An LRU rejection alone would happen too late to protect admission memory.
  const admissionBytes = manifest.segments.reduce((sum, segment) => sum + segment.files['heads.bin'].size
    + (segment.files['metadata.json'].size + segment.files['terms.json'].size) * 6
    + segment.files['removed.json'].size * 4 + segment.count * 320, 0)
  invariant(Number.isSafeInteger(admissionBytes) && admissionBytes <= 128 * 1024 * 1024, 'RT_READ_LIMIT')
  const segments = manifest.segments.map(segment => loadSegment(location.root, segment))
  const active = new Map()
  for (const segment of segments) {
    for (const id of segment.removed) active.delete(id)
    segment.metadata.ids.forEach((id, slot) => {
      active.set(id, { segment, slot, len: segment.heads.readUInt32LE(HEADER_BYTES + slot * HEAD_BYTES) })
    })
  }
  invariant(active.size === manifest.source.count, 'RT_COUNT_MISMATCH')
  snapshot = { manifest, segments, active }
  snapshots.set(key, snapshot)
  return snapshot
}

function visibleSelection(source, { visibleIds, isVisible } = {}) {
  invariant(visibleIds !== undefined || typeof isVisible === 'function', 'RT_VISIBILITY_REQUIRED')
  invariant(isVisible === undefined || typeof isVisible === 'function', 'RT_VISIBILITY_INVALID')
  invariant(visibleIds === undefined || (typeof visibleIds !== 'string' && typeof visibleIds?.[Symbol.iterator] === 'function'), 'RT_VISIBILITY_INVALID')
  const ids = []
  const seen = new Set()
  const entries = source.index.entries
  const input = visibleIds ?? Object.keys(entries)
  for (const id of input) {
    invariant(typeof id === 'string', 'RT_VISIBILITY_INVALID')
    if (seen.has(id)) continue
    seen.add(id)
    if (!Object.hasOwn(entries, id)) continue
    if (!isVisible || isVisible(entries[id], id)) ids.push(id)
  }
  return ids
}

function normalizeTokens(tokens) {
  const result = typeof tokens === 'string' ? tokenize(tokens) : tokens
  invariant(Array.isArray(result) && result.every(token => typeof token === 'string'), 'RT_QUERY_INVALID')
  return result
}

function applyLimit(rows, limit = Infinity, offset = 0) {
  invariant((limit === Infinity || (Number.isSafeInteger(limit) && limit >= 0)) && Number.isSafeInteger(offset) && offset >= 0, 'RT_QUERY_INVALID')
  return rows.slice(offset, limit === Infinity ? undefined : offset + limit)
}

function sortHits(hits, entries) {
  return hits.sort((a, b) => b.score - a.score
    || String(entries[b.id]?.updatedAt || entries[b.id]?.createdAt || '').localeCompare(String(entries[a.id]?.updatedAt || entries[a.id]?.createdAt || '')))
}

const HEAD_FIELDS = new Set(['id', 'tokenCount', 'bodyShard', 'bodyOffset', 'bodyLength', 'attachmentMissing', 'layer', 'status', 'visibility', 'domain', 'createdAt', 'updatedAt', 'strengthBase', 'strengthAt'])

/**
 * Pure in-memory query view. isVisible(entry, id) runs once, before N/df/avgdl.
 * snapshot is optional: without it the same API is the source-truth oracle.
 * Views are caller-scoped and must not survive a source revision or permission change.
 */
export function createQueryView(source, { snapshot = null, documentText = memoryDocumentText, ...visibility } = {}) {
  const info = sourceInfo(source)
  if (snapshot) {
    invariant(snapshot.manifest.source.revision === info.revision, 'RT_REVISION_MISMATCH')
    invariant(snapshot.manifest.source.fingerprint === info.fingerprint, 'RT_FINGERPRINT_MISMATCH')
    invariant(snapshot.manifest.source.count === info.count, 'RT_COUNT_MISMATCH')
  }
  const ids = visibleSelection(source, visibility)
  const order = new Map(ids.map((id, index) => [id, index]))
  const entries = source.index.entries
  const selected = new Map()
  let totalLen = 0
  if (snapshot) for (const id of ids) {
    const ref = snapshot.active.get(id)
    invariant(ref, 'RT_SOURCE_ID_MISMATCH')
    selected.set(id, ref)
    totalLen += ref.len
  }
  function postingsFor(queryTokens, scoreOnly = false) {
    const df = new Map()
    const docs = new Map()
    const union = scoreOnly ? new Uint8Array(Math.ceil(ids.length / 8)) : null
    let candidateCount = 0
    let visited = 0
    const touched = new Set()
    for (const term of new Set(queryTokens)) {
      const spans = []
      let upperBound = 0
      for (const segment of snapshot.segments) {
        const span = termSpan(segment, term)
        if (!span) continue
        touched.add(segment)
        spans.push({ segment, offset: span[0], count: span[1] })
        upperBound += span[1]
      }
      // Use the shared scorer as the gate oracle; no duplicated df thresholds
      // or query-term policy. Raw df only decides whether to count first.
      const canScore = frequency => bm25([term], { len: 1, tf: new Map([[term, 1]]) },
        { size: ids.length, avgdl: ids.length ? totalLen / ids.length : 0, df: new Map([[term, frequency]]) }) > 0
      const countFirst = scoreOnly && upperBound > 0 && !canScore(upperBound)
      function scan(materialize, countUnion) {
        let frequency = 0
        for (const { segment, offset, count } of spans) {
          // No posting buffers or file descriptors survive this bounded scan.
          let previousSlot = -1
          for (let start = 0; start < count; start += 8192) {
            const length = Math.min(8192, count - start) * POSTING_BYTES
            const postings = readRange(path.join(segment.directory, 'postings.bin'), HEADER_BYTES + (offset + start) * POSTING_BYTES, length)
            io.postingBytes += length
            for (let at = 0; at < length; at += POSTING_BYTES) {
              visited++
              const slot = postings.readUInt32LE(at)
              const tf = postings.readUInt16LE(at + 4)
              invariant(slot > previousSlot && slot < segment.descriptor.count && tf > 0)
              previousSlot = slot
              const id = segment.metadata.ids[slot]
              const ref = selected.get(id)
              if (!ref || ref.segment !== segment || ref.slot !== slot) continue
              frequency++
              if (scoreOnly && countUnion) {
                const position = order.get(id)
                const byte = position >>> 3
                const mask = 1 << (position & 7)
                if (!(union[byte] & mask)) { union[byte] |= mask; candidateCount++ }
              }
              if (!materialize) continue
              let doc = docs.get(id)
              if (!doc) {
                doc = { id, len: ref.len, tf: new Map(), shared: 0, order: order.get(id) }
                docs.set(id, doc)
              }
              doc.tf.set(term, tf)
              doc.shared++
            }
          }
        }
        return frequency
      }
      const frequency = scan(!countFirst, true)
      if (frequency) df.set(term, frequency)
      // Permissions and superseded segments can lower df beneath the gate.
      // Re-read only those potentially gated terms that actually contribute.
      if (countFirst && frequency && canScore(frequency)) invariant(scan(true, false) === frequency, 'RT_CHANGED_DURING_READ')
    }
    for (const segment of touched) for (const [file, stamp] of segment.stamps) {
      if (file.endsWith('postings.bin') || file.endsWith('terms.bin')) invariant(fileStamp(file) === stamp, 'RT_CHANGED_DURING_READ')
    }
    return { corpus: { size: ids.length, avgdl: ids.length ? totalLen / ids.length : 0, df }, totalLen, docs, visited,
      ...(scoreOnly ? { candidateCount } : {}) }
  }
  function queryPostings(tokens) {
    const queryTokens = normalizeTokens(tokens)
    if (snapshot) return postingsFor(queryTokens)
    const wanted = new Set(queryTokens)
    const df = new Map()
    const docs = new Map()
    let length = 0
    // A source fallback never materializes or retains a second whole corpus.
    // Tokenize one source document at a time; keep only requested-term candidates.
    for (const id of ids) {
      const doc = buildCorpus([{ id, title: entries[id].title || '', content: documentText(entries[id]) }]).docs.get(id)
      length += doc.len
      const tf = new Map()
      for (const term of wanted) if (doc.tf.has(term)) {
        tf.set(term, doc.tf.get(term))
        df.set(term, (df.get(term) || 0) + 1)
      }
      if (tf.size) docs.set(id, { id, len: doc.len, tf, order: order.get(id) })
    }
    return { corpus: { size: ids.length, avgdl: ids.length ? length / ids.length : 0, df }, totalLen: length, docs, visited: 0 }
  }
  function candidates(tokens, { dfCap = Infinity, minShared = 1 } = {}) {
    const queryTokens = normalizeTokens(tokens)
    invariant(typeof dfCap === 'number' && dfCap >= 0 && Number.isSafeInteger(minShared) && minShared >= 1, 'RT_QUERY_INVALID')
    const data = queryPostings(queryTokens)
    const wanted = new Set(queryTokens.filter(term => (data.corpus.df.get(term) || 0) <= dfCap))
    const matches = []
    for (const [id, doc] of data.docs) {
      let shared = 0
      for (const term of wanted) if (doc.tf.has(term)) shared++
      if (shared >= minShared) matches.push(id)
    }
    return matches.sort((a, b) => order.get(a) - order.get(b))
  }
  function score(tokens, { limit = Infinity } = {}) {
    const queryTokens = normalizeTokens(tokens)
    const data = snapshot ? postingsFor(queryTokens, true) : queryPostings(queryTokens)
    // Count every matching posting; only the shared BM25 gate may avoid maps.
    // Iterate source selection order so complete score/date ties retain parity.
    const hits = []
    for (const [id, doc] of data.docs) {
      const value = bm25(queryTokens, doc, data.corpus)
      if (value > 0) hits.push({ id, score: value })
    }
    // Posting order differs from source order after incremental replacements.
    // Stable sorting below must start in the source's original tie order.
    hits.sort((a, b) => order.get(a.id) - order.get(b.id))
    const df = new Map()
    for (const token of new Set(queryTokens)) if (data.corpus.df.has(token)) df.set(token, data.corpus.df.get(token))
    return {
      hits: applyLimit(sortHits(hits, entries), limit),
      corpus: { size: data.corpus.size, avgdl: data.corpus.avgdl, df },
      stats: { candidates: data.candidateCount ?? data.docs.size, materialized: data.docs.size, postingsVisited: data.visited },
    }
  }
  function getSortedHeads({ sortBy = 'updatedAt', descending = true, offset = 0, limit = Infinity, fields = ['id', 'updatedAt', 'createdAt'] } = {}) {
    invariant(['updatedAt', 'createdAt', 'id', 'strengthBase'].includes(sortBy) && typeof descending === 'boolean', 'RT_QUERY_INVALID')
    invariant(Array.isArray(fields) && fields.every(field => HEAD_FIELDS.has(field)), 'RT_QUERY_INVALID')
    const rows = ids.map(id => {
      let value = id
      if (sortBy !== 'id') {
        if (snapshot) {
          const ref = selected.get(id)
          const offset = HEADER_BYTES + ref.slot * HEAD_BYTES
          value = ref.segment.heads.readDoubleLE(offset + (sortBy === 'updatedAt' ? 40 : sortBy === 'createdAt' ? 32 : 48))
          if (sortBy === 'updatedAt' && !value) value = ref.segment.heads.readDoubleLE(offset + 32)
        } else {
          value = sortBy === 'strengthBase' ? Number(entries[id].strengthBase) || 0
            : Date.parse(sortBy === 'updatedAt' ? entries[id].updatedAt || entries[id].createdAt : entries[id].createdAt) || 0
        }
      }
      return { id, value }
    })
    rows.sort((a, b) => {
      const av = a.value
      const bv = b.value
      const order = typeof av === 'string' ? av.localeCompare(bv) : av - bv
      return (descending ? -order : order) || a.id.localeCompare(b.id)
    })
    return {
      heads: applyLimit(rows, limit, offset).map(({ id }) => {
        const ref = selected.get(id)
        const head = snapshot ? decodeHead(ref.segment.heads, ref.segment.metadata, ref.slot) : headFromEntry(id, entries[id])
        if (!snapshot) {
          if (fields.includes('tokenCount')) head.tokenCount = buildCorpus([{ id, title: entries[id].title || '', content: documentText(entries[id]) }]).docs.get(id).len
          for (const field of ['bodyShard', 'bodyOffset', 'bodyLength']) head[field] = null
        }
        return Object.fromEntries(fields.map(field => [field, head[field]]))
      }),
      total: rows.length, snapshotRevision: info.revision,
    }
  }
  return { ids: ids.slice(), size: ids.length, orderOf: id => order.get(id), backend: snapshot ? 'rt' : 'source', score, queryPostings, candidates, getSortedHeads }
}

/** Optional blocking parameters never affect the default recall union. */
export function candidatesFromPostings(view, tokens, options = {}) {
  return view.candidates(tokens, options)
}

function compareScores(expected, actual) {
  const oldIds = new Set(expected.hits.map(hit => hit.id))
  const newIds = new Set(actual.hits.map(hit => hit.id))
  let shared = 0
  let scoreDifferences = 0
  const byId = new Map(actual.hits.map(hit => [hit.id, hit.score]))
  for (const hit of expected.hits) {
    if (newIds.has(hit.id)) shared++
    if (byId.has(hit.id) && byId.get(hit.id) !== hit.score) scoreDifferences++
  }
  const union = oldIds.size + newIds.size - shared
  return {
    expected: oldIds.size, actual: newIds.size, missing: oldIds.size - shared, extra: newIds.size - shared,
    agreement: union ? shared / union : 1, scoreDifferences,
    orderEqual: expected.hits.length === actual.hits.length && expected.hits.every((hit, index) => hit.id === actual.hits[index].id),
  }
}

export function createRtIndex(options) {
  const location = indexLocation(options)
  const mode = options.mode ?? process.env.DSH_MEMU_RT_INDEX ?? 'shadow'
  invariant(['off', 'shadow', 'on'].includes(mode), 'RT_MODE_INVALID')
  const logger = options.logger ?? console
  const documentText = options.documentText ?? memoryDocumentText
  const counters = { queries: 0, validations: 0, fallbacks: 0, builds: 0, deltas: 0, shadowQueries: 0, shadowMismatches: 0, lastError: null }
  let quarantinedGeneration = null
  const warn = code => {
    try { logger.warn?.(`[rt-index] ${code}; source fallback required`) } catch { console.warn(`[rt-index] ${code}`) }
  }
  function signal(error, operation) {
    const code = failureCode(error)
    counters.lastError = code
    warn(code)
    try { options.onSignal?.({ code, operation, fallback: true, rebuildRequired: true, action: 'schedule-rebuild' }) } catch { warn('RT_SIGNAL_FAILED') }
    return code
  }
  function checkedSnapshot(source) {
    counters.validations++
    const snapshot = openRtIndex(options, source)
    invariant(quarantinedGeneration !== snapshot.manifest.generation, 'RT_QUARANTINED')
    return snapshot
  }
  function validate(source) {
    if (mode === 'off') return { ok: false, disabled: true }
    try {
      const snapshot = checkedSnapshot(source)
      return { ok: true, generation: snapshot.manifest.generation, revision: snapshot.manifest.source.revision }
    } catch (error) { return { ok: false, code: signal(error, 'validate') } }
  }
  function invalidate(code = 'RT_INVALIDATED') {
    for (const key of [...snapshots.keys()]) if (key.startsWith(`${location.root}:`)) snapshots.delete(key)
    for (const key of [...termBlocks.keys()]) if (key.startsWith(`${location.root}${path.sep}`)) termBlocks.delete(key)
    // Logical quarantine only: no source or derived directory is moved/deleted.
    try { quarantinedGeneration = readPublished(location, options.documentVersion ?? 'memory-title-body-tags-captions-v1').manifest.generation } catch { quarantinedGeneration = null }
    return { ok: true, code: signal(rtError(code), 'invalidate'), quarantined: quarantinedGeneration !== null }
  }
  function createView(source, visibility) {
    counters.queries++
    sourceInfo(source)
    // Freeze the caller's eligibility decision once; shadow/fallback reuse IDs
    // without re-running predicates or constructing rich file objects.
    let currentSource = source
    let ids = visibleSelection(source, visibility)
    let order = new Map(ids.map((id, position) => [id, position]))
    const selected = () => ({ visibleIds: ids, documentText })
    // The bounded process cache owns binary snapshots. Cached controller views
    // retain only WeakRefs, so evicting a snapshot can actually release it.
    let derivedRef = null
    let snapshotRef = null
    let fallback = null
    let oracle = null
    const sourceView = () => oracle ??= createQueryView(currentSource, selected())
    function validateView(freshSource = currentSource) {
      const before = sourceInfo(currentSource)
      const after = sourceInfo(freshSource)
      if (freshSource !== currentSource) {
        currentSource = freshSource
        oracle = null
        derivedRef = null
        if (before.revision !== after.revision || before.fingerprint !== after.fingerprint || before.count !== after.count) {
          ids = visibleSelection(freshSource, visibility)
          order = new Map(ids.map((id, position) => [id, position]))
          snapshotRef = null
        }
      }
      if (mode === 'off') return { ok: false, disabled: true, backend: 'source' }
      try {
        const snapshot = checkedSnapshot(currentSource)
        if (!derivedRef?.deref() || snapshotRef?.deref() !== snapshot) {
          snapshotRef = new WeakRef(snapshot)
          derivedRef = new WeakRef(createQueryView(currentSource, { ...selected(), snapshot }))
        }
        fallback = null
        return { ok: true, backend: mode === 'on' ? 'rt' : 'source', generation: snapshot.manifest.generation }
      } catch (error) {
        derivedRef = null
        snapshotRef = null
        fallback = signal(error, 'validate-view')
        counters.fallbacks++
        return { ok: false, backend: 'source', code: fallback }
      }
    }
    return {
      get ids() { return ids.slice() },
      get size() { return ids.length },
      orderOf: id => order.get(id),
      get backend() { return mode === 'on' && derivedRef?.deref() ? 'rt' : 'source' },
      get fallback() { return fallback },
      mode,
      validate: validateView,
      candidates(tokens, settings) {
        validateView()
        const derived = derivedRef?.deref()
        if (mode === 'on' && derived) try { return derived.candidates(tokens, settings) } catch (error) {
          fallback = signal(error, 'candidates')
          counters.fallbacks++
          derivedRef = null
        }
        return sourceView().candidates(tokens, settings)
      },
      getSortedHeads(settings) {
        validateView()
        const derived = derivedRef?.deref()
        return (mode === 'on' && derived ? derived : sourceView()).getSortedHeads(settings)
      },
      queryPostings(tokens) {
        validateView()
        const derived = derivedRef?.deref()
        let actual = null
        if (derived) try { actual = derived.queryPostings(tokens) } catch (error) {
          fallback = signal(error, 'query-postings')
          counters.fallbacks++
          derivedRef = null
        }
        const data = mode === 'on' && actual ? actual : sourceView().queryPostings(tokens)
        return { ...data, backend: mode === 'on' && actual ? 'rt' : 'source', mode, fallback, shadow: mode === 'shadow' ? actual : null }
      },
      score(tokens, settings) {
        validateView()
        const derived = derivedRef?.deref()
        let actual = null
        if (derived) {
          try { actual = derived.score(tokens, settings) } catch (error) {
            fallback = signal(error, 'score')
            counters.fallbacks++
            derivedRef = null
          }
        }
        const result = mode === 'on' && actual ? actual : sourceView().score(tokens, settings)
        let comparison = null
        if (mode === 'shadow' && actual) {
          counters.shadowQueries++
          comparison = compareScores(result, actual)
          if (comparison.agreement !== 1 || comparison.scoreDifferences || !comparison.orderEqual) {
            counters.shadowMismatches++
            signal(rtError('RT_SHADOW_MISMATCH'), 'shadow')
          }
          try { options.onCompare?.({ ...comparison }) } catch { warn('RT_COMPARE_FAILED') }
        }
        return { ...result, mode, backend: mode === 'on' && actual ? 'rt' : 'source', fallback, comparison }
      },
    }
  }
  return {
    mode,
    createView,
    validate,
    invalidate,
    quarantine: invalidate,
    compareFinal(expectedHits, actualHits) {
      const comparison = compareScores({ hits: expectedHits }, { hits: actualHits })
      counters.shadowQueries++
      if (comparison.agreement !== 1 || comparison.scoreDifferences || !comparison.orderEqual) {
        counters.shadowMismatches++
        signal(rtError('RT_SHADOW_MISMATCH'), 'shadow-final')
      }
      try { options.onCompare?.({ ...comparison }) } catch { warn('RT_COMPARE_FAILED') }
      return comparison
    },
    open(source) {
      if (mode === 'off') return { ok: false, disabled: true, snapshot: null, validate: () => validate(source) }
      try { return { ok: true, snapshot: checkedSnapshot(source), validate: () => validate(source) } } catch (error) {
        return { ok: false, snapshot: null, code: signal(error, 'open'), validate: () => validate(source) }
      }
    },
    search: (source, query, settings = {}) => createView(source, settings).score(query, settings),
    getSortedHeads(source, settings = {}) {
      const view = createView(source, settings)
      return { ...view.getSortedHeads(settings), backend: view.backend, fallback: view.fallback }
    },
    readBody(source, id, visibility) {
      // This is a body lookup: callers should pass visibleIds:[id] + isVisible,
      // or a prequalified visible set. Denied IDs never reach derived IO.
      const ids = visibleSelection(source, visibility)
      if (!ids.includes(id)) return { body: null, backend: 'source', fallback: null }
      if (mode !== 'off') try {
        const snapshot = checkedSnapshot(source)
        const ref = snapshot.active.get(id)
        invariant(ref, 'RT_SOURCE_ID_MISMATCH')
        const head = decodeHead(ref.segment.heads, ref.segment.metadata, ref.slot)
        const file = path.join(ref.segment.directory, 'bodies', `${String(head.bodyShard).padStart(8, '0')}.bin`)
        // File checksums are revalidated at the IO boundary above; only this
        // body's range is allocated, and no body cache is retained.
        const bytes = Buffer.alloc(head.bodyLength)
        const before = fileStamp(file)
        invariant(before === ref.segment.stamps.find(row => row[0] === file)?.[1], 'RT_CHANGED_DURING_READ')
        const fd = fs.openSync(file, 'r')
        try {
          let read = 0
          while (read < bytes.length) {
            const got = fs.readSync(fd, bytes, read, bytes.length - read, head.bodyOffset + read)
            invariant(got > 0)
            read += got
          }
        } finally { fs.closeSync(fd) }
        invariant(fileStamp(file) === before, 'RT_CHANGED_DURING_READ')
        if (mode === 'on') return { body: bytes.toString('utf8'), backend: 'rt', fallback: null }
        invariant(bytes.toString('utf8') === String(source.index.entries[id].content || ''), 'RT_SHADOW_MISMATCH')
      } catch (error) {
        counters.fallbacks++
        return { body: String(source.index.entries[id].content || ''), backend: 'source', fallback: signal(error, 'body') }
      }
      return { body: String(source.index.entries[id].content || ''), backend: 'source', fallback: null }
    },
    rebuild(source) {
      if (mode === 'off') return { ok: false, disabled: true }
      try { const result = rebuildRtIndex(options, source); counters.builds++; quarantinedGeneration = null; return result } catch (error) {
        return { ok: false, code: signal(error, 'rebuild'), needsRebuild: true }
      }
    },
    afterCommit(delta) {
      if (mode === 'off') return { ok: false, disabled: true }
      try { const result = updateRtIndex(options, delta); counters.deltas++; return result } catch (error) {
        return { ok: false, code: signal(error, 'afterCommit'), needsRebuild: true }
      }
    },
    listArtifacts: () => listArtifacts(options),
    diagnostics: () => ({ ...counters, cache: rtIndexCacheStats() }),
  }
}

/** Read-only retention inventory. referenced:null means deletion cannot be inferred. */
export function listArtifacts(options) {
  const location = indexLocation(options)
  if (!fs.existsSync(location.root)) return { identity: location.identity, root: location.root, state: 'missing', artifacts: [] }
  const rootStat = fs.lstatSync(location.root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return { identity: location.identity, root: location.root, state: 'RT_UNSAFE_PATH', artifacts: [] }
  let manifest = null
  let state = 'ready'
  try { manifest = readPublished(location, options.documentVersion ?? 'memory-title-body-tags-captions-v1').manifest } catch (error) { state = failureCode(error) }
  const activeSegments = new Set(manifest?.segments.map(segment => segment.id))
  const artifacts = []
  const append = (kind, file, name, referenced) => {
    let stat
    try { stat = fs.lstatSync(file) } catch (error) { if (error.code === 'ENOENT') return; throw error }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return
    artifacts.push({ kind, name, path: file, referenced, mtimeMs: stat.mtimeMs })
  }
  for (const name of fs.readdirSync(location.root)) if (validGeneration(name)) {
    append('generation', path.join(location.root, name), name, manifest ? manifest.generation === name : null)
  }
  const segmentRoot = path.join(location.root, 'segments')
  if (fs.existsSync(segmentRoot)) {
    const stat = fs.lstatSync(segmentRoot)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      state = 'RT_UNSAFE_PATH'
      for (const artifact of artifacts) artifact.referenced = null
    } else for (const name of fs.readdirSync(segmentRoot)) if (validSegmentId(name)) {
      append('segment', path.join(segmentRoot, name), name, manifest ? activeSegments.has(name) : null)
    }
  }
  return {
    identity: location.identity, root: location.root, state,
    generation: manifest?.generation ?? null, source: manifest ? { ...manifest.source } : null,
    artifacts,
  }
}

export { memoryDocumentText, indexLocation } from './manifest.js'
