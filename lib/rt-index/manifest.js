import fs from 'node:fs'
import path from 'node:path'
import { FORMAT_VERSION, MAX_FILE_BYTES, invariant, sha256, rtError, fileStamp, readRange } from './format.js'

export const MAX_SEGMENTS = 128
export const MAX_DELTA_SEGMENTS = 7
const counts = new WeakMap()
// Hash the actual shared ruler once per process, including delegated tokenizer code.
export const RULER_FINGERPRINT = sha256(['text-retrieval.js', 'tokenizer-v2.js', 'curator-policy.js']
  .map(name => fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')).join('\n'))

export function memoryDocumentText(entry) {
  const tags = Array.isArray(entry?.tags) ? entry.tags.join(' ') : ''
  const captions = (entry?.attachments || []).map(item => `${item.caption || ''} 图片 ${item.kind || 'image'}`).join(' ')
  return [entry?.content || '', tags, captions].filter(Boolean).join(' ')
}

export function sourceInfo(source) {
  invariant(source?.index?.entries && typeof source.index.entries === 'object' && !Array.isArray(source.index.entries), 'RT_SOURCE_INVALID')
  invariant(typeof source.revision === 'string' && source.revision.length > 0, 'RT_SOURCE_INVALID')
  const fingerprint = source.fingerprint ?? source.revision
  invariant(typeof fingerprint === 'string' && fingerprint.length > 0, 'RT_SOURCE_INVALID')
  // Only frozen P1 views may reuse counts by identity. Mutable caller snapshots
  // must supply count or pay for recounting; neither path hashes hot-query text.
  let count = source.count
  if (count === undefined) {
    count = Object.isFrozen(source.index.entries) ? counts.get(source.index.entries) : undefined
    if (count === undefined) {
      count = Object.keys(source.index.entries).length
      if (Object.isFrozen(source.index.entries)) counts.set(source.index.entries, count)
    }
  }
  invariant(Number.isSafeInteger(count) && count >= 0, 'RT_SOURCE_INVALID')
  return { revision: source.revision, fingerprint, count }
}

export function indexLocation({ directory, libraryId, namespace = 'memory' }) {
  invariant(typeof directory === 'string' && directory.length > 0, 'RT_OPTIONS_INVALID')
  invariant((typeof libraryId === 'string' && libraryId.length > 0) || libraryId === null, 'RT_OPTIONS_INVALID')
  invariant(typeof namespace === 'string' && namespace.length > 0, 'RT_OPTIONS_INVALID')
  const identity = sha256(JSON.stringify([namespace, libraryId]))
  return { identity, namespace, libraryId, root: path.join(path.resolve(directory), identity) }
}

export function readJsonLimited(file, maxBytes = 32 * 1024 * 1024, expectedHash = null) {
  const stamp = fileStamp(file)
  const size = Number(stamp.split(':', 1)[0])
  invariant(size <= maxBytes)
  const bytes = readRange(file, 0, size)
  invariant(fileStamp(file) === stamp, 'RT_CHANGED_DURING_READ')
  if (expectedHash !== null) invariant(sha256(bytes) === expectedHash)
  try { return JSON.parse(bytes.toString('utf8')) } catch (error) {
    if (error instanceof SyntaxError) throw rtError('RT_CORRUPT')
    throw error
  }
}

export const validSegmentId = value => /^s-[0-9a-f-]{36}$/.test(value)
export const validGeneration = value => /^g-[0-9a-f-]{36}$/.test(value)
export const validArtifact = value => ['heads.bin', 'metadata.json', 'postings.bin', 'terms.json', 'terms.bin', 'removed.json'].includes(value)
  || /^bodies\/\d{8}\.bin$/.test(value)

export function readPublished(location, documentVersion, expectedSource = null) {
  invariant(!fs.lstatSync(location.root).isSymbolicLink())
  const pointer = readJsonLimited(path.join(location.root, 'current.json'), 4096)
  invariant(pointer && typeof pointer === 'object' && !Array.isArray(pointer))
  invariant(pointer.version === FORMAT_VERSION, 'RT_VERSION_MISMATCH')
  invariant(validGeneration(pointer.generation) && /^[a-f0-9]{64}$/.test(pointer.sha256))
  const file = path.join(location.root, pointer.generation, 'manifest.json')
  invariant(!fs.lstatSync(path.dirname(file)).isSymbolicLink())
  const manifest = readJsonLimited(file, 1024 * 1024, pointer.sha256)
  invariant(manifest && typeof manifest === 'object' && !Array.isArray(manifest))
  invariant(manifest.version === FORMAT_VERSION, 'RT_VERSION_MISMATCH')
  invariant(manifest.identity === location.identity, 'RT_IDENTITY_MISMATCH')
  invariant(manifest.namespace === location.namespace && manifest.libraryId === location.libraryId, 'RT_IDENTITY_MISMATCH')
  invariant(manifest.generation === pointer.generation && manifest.state === 'ready')
  invariant(manifest.ruler === RULER_FINGERPRINT && manifest.documentVersion === documentVersion, 'RT_RULER_MISMATCH')
  invariant(typeof manifest.source?.revision === 'string' && typeof manifest.source?.fingerprint === 'string')
  invariant(Number.isSafeInteger(manifest.source.count) && manifest.source.count >= 0)
  if (expectedSource) {
    invariant(manifest.source.revision === expectedSource.revision, 'RT_REVISION_MISMATCH')
    invariant(manifest.source.fingerprint === expectedSource.fingerprint, 'RT_FINGERPRINT_MISMATCH')
    invariant(manifest.source.count === expectedSource.count, 'RT_COUNT_MISMATCH')
  }
  invariant(Array.isArray(manifest.segments) && manifest.segments.length > 0 && manifest.segments.length <= MAX_SEGMENTS)
  const seen = new Set()
  for (const segment of manifest.segments) {
    invariant(validSegmentId(segment.id) && !seen.has(segment.id))
    seen.add(segment.id)
    invariant(Number.isSafeInteger(segment.count) && segment.count >= 0 && segment.files && typeof segment.files === 'object')
    const names = Object.keys(segment.files)
    invariant(names.length >= 5 && names.length <= 65536)
    invariant(segment.kind === 'base' || segment.kind === 'delta')
    invariant(['heads.bin', 'metadata.json', 'postings.bin', 'terms.json', 'terms.bin', 'removed.json'].every(name => names.includes(name)))
    for (const [name, descriptor] of Object.entries(segment.files)) {
      invariant(validArtifact(name) && Number.isSafeInteger(descriptor?.size) && descriptor.size >= 0 && descriptor.size <= MAX_FILE_BYTES)
      invariant(/^[a-f0-9]{64}$/.test(descriptor.sha256))
    }
  }
  return { manifest, checksum: pointer.sha256 }
}

export function failureCode(error) {
  return /^RT_[A-Z_]+$/.test(error?.code || '') ? error.code : error?.code === 'ENOENT' ? 'RT_MISSING' : 'RT_IO_ERROR'
}
