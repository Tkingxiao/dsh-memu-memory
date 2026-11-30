import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { buildCorpus } from '../text-retrieval.js'
import { withFileLock, writeJson } from '../paths.js'
import {
  FORMAT_VERSION, HEAD_BYTES, fileDigest, fileStamp, headFromEntry, encodeHeads, writePostings,
  invariant, rtError, sha256, writeDurable, syncDirectory,
} from './format.js'
import { MAX_SEGMENTS, MAX_DELTA_SEGMENTS, RULER_FINGERPRINT, memoryDocumentText, sourceInfo, indexLocation, readPublished } from './manifest.js'

function removeStaging(root, stage) {
  const absoluteRoot = path.resolve(root)
  const absoluteStage = path.resolve(stage)
  invariant(path.dirname(absoluteStage) === absoluteRoot && /^\.build-[sg]-[a-f0-9-]{36}$/.test(path.basename(absoluteStage)), 'RT_UNSAFE_PATH')
  if (fs.existsSync(absoluteStage) && !fs.lstatSync(absoluteStage).isSymbolicLink()) fs.rmSync(absoluteStage, { recursive: true, force: true })
}

function buildSegments(root, rows, removedIds, { documentText, shardBytes, maxBuildBytes, segmentDocs }, kind, stages) {
  const segments = []
  const budget = Math.min(maxBuildBytes, 96 * 1024 * 1024)
  let id, stage, records, inverted
  let estimatedBytes = 0
  let shard = -1
  let shardLength = 0
  let bodyFd = null
  let bodyFiles
  const closeBody = () => {
    if (bodyFd === null) return
    const fd = bodyFd
    bodyFd = null
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  }
  const start = () => {
    invariant(segments.length < MAX_SEGMENTS, 'RT_BUILD_LIMIT')
    id = `s-${crypto.randomUUID()}`
    stage = path.join(root, `.build-${id}`)
    stages.push(stage)
    fs.mkdirSync(path.join(stage, 'bodies'), { recursive: true, mode: 0o700 })
    records = []
    inverted = new Map()
    estimatedBytes = 0
    shard = -1
    shardLength = 0
    bodyFiles = []
  }
  const flush = () => {
    closeBody()
    const heads = encodeHeads(records)
    const terms = writePostings(stage, inverted)
    const artifacts = {
      'heads.bin': heads.buffer, 'metadata.json': JSON.stringify(heads.metadata),
      'terms.json': JSON.stringify(terms), 'removed.json': JSON.stringify(segments.length === 0 ? removedIds : []),
    }
    for (const [name, bytes] of Object.entries(artifacts)) {
      invariant(Buffer.byteLength(bytes) <= (name.endsWith('.json') ? 32 * 1024 * 1024 : 256 * 1024 * 1024), 'RT_BUILD_LIMIT')
      writeDurable(path.join(stage, name), bytes)
    }
    const files = Object.fromEntries([...Object.keys(artifacts), 'postings.bin', 'terms.bin', ...bodyFiles].map(name => [name, fileDigest(path.join(stage, name))]))
    syncDirectory(path.join(stage, 'bodies'))
    syncDirectory(stage)
    segments.push({ id, kind, count: records.length, files })
  }
  start()
  try {
    for (const [entryId, entry] of rows) {
      invariant(entry && typeof entry === 'object', 'RT_SOURCE_INVALID')
      const body = Buffer.from(String(entry.content || ''), 'utf8')
      invariant(body.length <= 16 * 1024 * 1024, 'RT_BUILD_LIMIT')
      const text = documentText(entry)
      invariant(Buffer.byteLength(String(entry.title || '')) + Buffer.byteLength(text) <= 16 * 1024 * 1024, 'RT_BUILD_LIMIT')
      const doc = buildCorpus([{ id: entryId, title: entry.title || '', content: text }]).docs.get(entryId)
      const estimate = () => {
        let bytes = HEAD_BYTES + entryId.length * 2 + 192 + doc.tf.size * 32
        for (const term of doc.tf.keys()) if (!inverted.has(term)) bytes += term.length * 2 + 160
        return bytes
      }
      let nextBytes = estimate()
      if (records.length && (estimatedBytes + nextBytes > budget || records.length >= segmentDocs)) {
        flush()
        start()
        nextBytes = estimate()
      }
      invariant(nextBytes + body.length <= maxBuildBytes, 'RT_BUILD_LIMIT')
      estimatedBytes += nextBytes
      if (bodyFd === null || shardLength + body.length > shardBytes) {
        closeBody()
        shard++
        shardLength = 0
        const name = `bodies/${String(shard).padStart(8, '0')}.bin`
        bodyFiles.push(name)
        bodyFd = fs.openSync(path.join(stage, name), 'wx', 0o600)
      }
      fs.writeFileSync(bodyFd, body)
      const slot = records.length
      records.push(headFromEntry(entryId, entry, { shard, offset: shardLength, length: body.length }, doc.len))
      shardLength += body.length
      for (const [term, tf] of doc.tf) {
        invariant(tf <= 65535, 'RT_TF_OVERFLOW')
        if (!inverted.has(term)) inverted.set(term, [])
        inverted.get(term).push(slot, tf)
      }
    }
    flush()
    return segments
  } finally {
    closeBody()
  }
}

function publish(location, source, segments, documentVersion, stages) {
  const generation = `g-${crypto.randomUUID()}`
  const stage = path.join(location.root, `.build-${generation}`)
  fs.mkdirSync(stage, { mode: 0o700 })
  try {
    const manifest = {
      version: FORMAT_VERSION, identity: location.identity, namespace: location.namespace,
      libraryId: location.libraryId, generation, state: 'ready',
      ruler: RULER_FINGERPRINT, documentVersion, source,
      createdAt: new Date().toISOString(), segments,
    }
    const bytes = JSON.stringify(manifest)
    invariant(Buffer.byteLength(bytes) <= 1024 * 1024, 'RT_BUILD_LIMIT')
    writeDurable(path.join(stage, 'manifest.json'), bytes)
    syncDirectory(stage)
    const segmentRoot = path.join(location.root, 'segments')
    fs.mkdirSync(segmentRoot, { recursive: true, mode: 0o700 })
    invariant(!fs.lstatSync(segmentRoot).isSymbolicLink(), 'RT_UNSAFE_PATH')
    // Publication holds current.json's lock; retention never sees unpublished
    // segments until they can be referenced by the same atomic publication.
    for (const staged of stages) fs.renameSync(staged, path.join(segmentRoot, path.basename(staged).slice(7)))
    syncDirectory(segmentRoot)
    fs.renameSync(stage, path.join(location.root, generation))
    syncDirectory(location.root)
    writeJson(path.join(location.root, 'current.json'), { version: FORMAT_VERSION, generation, sha256: sha256(bytes) })
    syncDirectory(location.root)
    return { ok: true, generation, revision: source.revision, count: source.count, segments: segments.length }
  } finally {
    removeStaging(location.root, stage)
  }
}

function settings(options) {
  const config = {
    documentText: options.documentText ?? memoryDocumentText,
    documentVersion: options.documentVersion ?? 'memory-title-body-tags-captions-v1',
    shardBytes: options.shardBytes ?? 16 * 1024 * 1024,
    maxBuildBytes: options.maxBuildBytes ?? 192 * 1024 * 1024,
    segmentDocs: options.segmentDocs ?? 8192,
  }
  invariant(typeof config.documentText === 'function' && typeof config.documentVersion === 'string' && config.documentVersion.length > 0, 'RT_OPTIONS_INVALID')
  invariant(Number.isSafeInteger(config.shardBytes) && config.shardBytes > 0 && config.shardBytes <= 16 * 1024 * 1024, 'RT_OPTIONS_INVALID')
  invariant(Number.isSafeInteger(config.maxBuildBytes) && config.maxBuildBytes > 0, 'RT_OPTIONS_INVALID')
  invariant(Number.isSafeInteger(config.segmentDocs) && config.segmentDocs > 0 && config.segmentDocs <= 65536, 'RT_OPTIONS_INVALID')
  return config
}

/** Synchronous, caller-scheduled build. Never opens or writes the JSON truth store. */
export function rebuildRtIndex(options, source) {
  const location = indexLocation(options)
  const config = settings(options)
  const info = sourceInfo(source)
  fs.mkdirSync(location.root, { recursive: true, mode: 0o700 })
  invariant(!fs.lstatSync(location.root).isSymbolicLink(), 'RT_UNSAFE_PATH')
  const pointer = path.join(location.root, 'current.json')
  const stamp = () => { try { return fileStamp(pointer) } catch (error) { if (error.code === 'ENOENT') return null; throw error } }
  const before = stamp()
  const stages = []
  try {
    const entries = Object.entries(source.index.entries)
    invariant(entries.length === info.count, 'RT_COUNT_MISMATCH')
    const segments = buildSegments(location.root, entries, [], config, 'base', stages)
    return withFileLock(pointer, () => {
      invariant(stamp() === before, 'RT_BUILD_STALE')
      return { ...publish(location, info, segments, config.documentVersion, stages), changed: entries.length, removed: 0 }
    })
  } finally { for (const stage of stages) removeStaging(location.root, stage) }
}

/** The caller supplies a complete, already-committed delta, serialized per library. */
export function updateRtIndex(options, { source, previousRevision, previousFingerprint, changedIds, removedIds }) {
  const location = indexLocation(options)
  const config = settings(options)
  const info = sourceInfo(source)
  invariant(typeof previousRevision === 'string' && Array.isArray(changedIds) && Array.isArray(removedIds), 'RT_DELTA_INVALID')
  invariant(changedIds.every(id => typeof id === 'string') && removedIds.every(id => typeof id === 'string'), 'RT_DELTA_INVALID')
  const changed = new Set(changedIds)
  const removed = new Set(removedIds)
  for (const id of changed) invariant(!removed.has(id) && Object.hasOwn(source.index.entries, id), 'RT_DELTA_INVALID')
  for (const id of removed) invariant(!Object.hasOwn(source.index.entries, id), 'RT_DELTA_INVALID')
  if (!fs.existsSync(location.root)) throw rtError('RT_MISSING')
  const pointer = path.join(location.root, 'current.json')
  const { manifest, checksum } = readPublished(location, config.documentVersion)
  invariant(manifest.source.revision === previousRevision, 'RT_REVISION_MISMATCH')
  if (previousFingerprint !== undefined) invariant(manifest.source.fingerprint === previousFingerprint, 'RT_FINGERPRINT_MISMATCH')
  invariant(manifest.segments.filter(segment => segment.kind === 'delta').length < MAX_DELTA_SEGMENTS, 'RT_COMPACTION_REQUIRED')
  invariant(info.revision !== previousRevision || info.fingerprint !== manifest.source.fingerprint, 'RT_DELTA_INVALID')
  invariant(info.count >= manifest.source.count - removed.size && info.count <= manifest.source.count + changed.size - removed.size, 'RT_DELTA_INVALID')
  const stages = []
  try {
    const additions = buildSegments(location.root, [...changed].map(id => [id, source.index.entries[id]]), [...removed], config, 'delta', stages)
    invariant(manifest.segments.length + additions.length <= MAX_SEGMENTS, 'RT_COMPACTION_REQUIRED')
    invariant(manifest.segments.filter(segment => segment.kind === 'delta').length + additions.length <= MAX_DELTA_SEGMENTS, 'RT_COMPACTION_REQUIRED')
    return withFileLock(pointer, () => {
      invariant(readPublished(location, config.documentVersion).checksum === checksum, 'RT_BUILD_STALE')
      return { ...publish(location, info, [...manifest.segments, ...additions], config.documentVersion, stages), changed: changed.size, removed: removed.size }
    })
  } finally { for (const stage of stages) removeStaging(location.root, stage) }
}
