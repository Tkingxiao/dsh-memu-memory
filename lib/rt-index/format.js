import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const FORMAT_VERSION = 2
export const HEADER_BYTES = 16
export const HEAD_BYTES = 64
export const POSTING_BYTES = 8
export const MAX_FILE_BYTES = 256 * 1024 * 1024
export const TERM_BLOCK_ROWS = 128

export function rtError(code) {
  const error = new Error(code)
  error.code = code
  return error
}

export function invariant(value, code = 'RT_CORRUPT') {
  if (!value) throw rtError(code)
}

export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

export function fileDigest(file) {
  const hash = crypto.createHash('sha256')
  const buffer = Buffer.allocUnsafe(64 * 1024)
  const fd = fs.openSync(file, 'r')
  let size = 0
  try {
    for (;;) {
      const length = fs.readSync(fd, buffer, 0, buffer.length, null)
      if (!length) break
      hash.update(buffer.subarray(0, length))
      size += length
    }
  } finally { fs.closeSync(fd) }
  return { size, sha256: hash.digest('hex') }
}

export function fileStamp(file) {
  const stat = fs.lstatSync(file, { bigint: true })
  invariant(stat.isFile() && !stat.isSymbolicLink())
  return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`
}

function header(magic, count, stride) {
  invariant(Number.isSafeInteger(count) && count >= 0 && count <= 0xffffffff, 'RT_BUILD_LIMIT')
  invariant(HEADER_BYTES + count * stride <= MAX_FILE_BYTES, 'RT_BUILD_LIMIT')
  const buffer = Buffer.alloc(HEADER_BYTES + count * stride)
  buffer.write(magic, 0, 'ascii')
  buffer.writeUInt32LE(FORMAT_VERSION, 4)
  buffer.writeUInt32LE(count, 8)
  buffer.writeUInt32LE(stride, 12)
  return buffer
}

export function validateBinary(buffer, magic, stride, count = null) {
  return validateBinaryHeader(buffer, buffer.length, magic, stride, count)
}

export function validateBinaryHeader(buffer, byteLength, magic, stride, count = null) {
  invariant(buffer.length >= HEADER_BYTES && buffer.toString('ascii', 0, 4) === magic)
  invariant(buffer.readUInt32LE(4) === FORMAT_VERSION, 'RT_VERSION_MISMATCH')
  const size = buffer.readUInt32LE(8)
  invariant(buffer.readUInt32LE(12) === stride && byteLength === HEADER_BYTES + size * stride)
  invariant(count === null || count === size)
  return size
}

/** Stream a bounded builder batch, retaining only sparse dictionary anchors. */
export function writePostings(directory, inverted) {
  const postingsFile = path.join(directory, 'postings.bin')
  const dictionaryFile = path.join(directory, 'terms.bin')
  let count = 0
  for (const rows of inverted.values()) count += rows.length / 2
  const binaryHeader = header('DMRP', 0, POSTING_BYTES)
  invariant(HEADER_BYTES + count * POSTING_BYTES <= MAX_FILE_BYTES, 'RT_BUILD_LIMIT')
  binaryHeader.writeUInt32LE(count, 8)
  const anchors = []
  let cursor = 0
  let bytes = 0
  let index = 0
  const buffer = Buffer.alloc(64 * 1024)
  let used = 0
  const termBuffer = Buffer.allocUnsafe(64 * 1024)
  let termUsed = 0
  const postingFd = fs.openSync(postingsFile, 'wx', 0o600)
  let termFd = null
  try {
    termFd = fs.openSync(dictionaryFile, 'wx', 0o600)
    fs.writeFileSync(postingFd, binaryHeader)
    for (const term of [...inverted.keys()].sort()) {
      const rows = inverted.get(term)
      if (index++ % TERM_BLOCK_ROWS === 0) anchors.push([term, bytes, cursor])
      const row = Buffer.from(JSON.stringify([term, cursor, rows.length / 2]) + '\n')
      invariant(bytes + row.length <= MAX_FILE_BYTES && row.length <= 1024 * 1024, 'RT_BUILD_LIMIT')
      if (termUsed + row.length > termBuffer.length) {
        if (termUsed) fs.writeFileSync(termFd, termBuffer.subarray(0, termUsed))
        termUsed = 0
      }
      if (row.length > termBuffer.length) fs.writeFileSync(termFd, row)
      else { row.copy(termBuffer, termUsed); termUsed += row.length }
      bytes += row.length
      for (let i = 0; i < rows.length; i += 2) {
        invariant(Number.isInteger(rows[i + 1]) && rows[i + 1] > 0 && rows[i + 1] <= 65535, 'RT_TF_OVERFLOW')
        if (used === buffer.length) { fs.writeFileSync(postingFd, buffer); used = 0 }
        buffer.writeUInt32LE(rows[i], used)
        buffer.writeUInt16LE(rows[i + 1], used + 4)
        used += POSTING_BYTES
        cursor++
      }
    }
    if (used) fs.writeFileSync(postingFd, buffer.subarray(0, used))
    if (termUsed) fs.writeFileSync(termFd, termBuffer.subarray(0, termUsed))
    fs.fsyncSync(postingFd)
    fs.fsyncSync(termFd)
    return { count: inverted.size, bytes, postings: count, anchors }
  } finally {
    try { if (termFd !== null) fs.closeSync(termFd) } finally { fs.closeSync(postingFd) }
  }
}

const time = value => Number.isFinite(Date.parse(value)) ? Date.parse(value) : 0

export function headFromEntry(id, entry, bodyRef = {}, tokenCount = 0) {
  return {
    id, tokenCount, bodyShard: bodyRef.shard ?? 0, bodyOffset: bodyRef.offset ?? 0,
    bodyLength: bodyRef.length ?? 0, attachmentMissing: entry.attachmentMissing === true,
    layer: String(entry.layer || ''), status: String(entry.status || ''),
    visibility: String(entry.visibility || ''), domain: String(entry.domain || ''),
    createdAt: time(entry.createdAt), updatedAt: time(entry.updatedAt),
    strengthBase: Number.isFinite(entry.strengthBase) ? entry.strengthBase : 0,
    strengthAt: time(entry.strengthAt),
  }
}

export function encodeHeads(records) {
  const metadata = { ids: [], domains: [], layers: [], statuses: [], visibilities: [] }
  const dictionaries = Object.fromEntries(['domains', 'layers', 'statuses', 'visibilities'].map(key => [key, new Map()]))
  const intern = (key, value) => {
    const dict = dictionaries[key]
    if (!dict.has(value)) { dict.set(value, dict.size); metadata[key].push(value) }
    invariant(dict.size <= 65535, 'RT_BUILD_LIMIT')
    return dict.get(value)
  }
  const buffer = header('DMRH', records.length, HEAD_BYTES)
  records.forEach((record, slot) => {
    const offset = HEADER_BYTES + slot * HEAD_BYTES
    metadata.ids.push(record.id)
    for (const [position, value] of [[0, record.tokenCount], [4, record.bodyShard], [8, record.bodyOffset], [12, record.bodyLength]]) {
      invariant(Number.isInteger(value) && value >= 0 && value <= 0xffffffff, 'RT_BUILD_LIMIT')
      buffer.writeUInt32LE(value, offset + position)
    }
    buffer.writeUInt32LE(record.attachmentMissing ? 1 : 0, offset + 16)
    buffer.writeUInt16LE(intern('layers', record.layer), offset + 20)
    buffer.writeUInt16LE(intern('statuses', record.status), offset + 22)
    buffer.writeUInt16LE(intern('visibilities', record.visibility), offset + 24)
    buffer.writeUInt32LE(intern('domains', record.domain), offset + 28)
    for (const [position, value] of [[32, record.createdAt], [40, record.updatedAt], [48, record.strengthBase], [56, record.strengthAt]]) {
      buffer.writeDoubleLE(value, offset + position)
    }
  })
  return { buffer, metadata }
}

export function decodeHead(buffer, metadata, slot) {
  invariant(Number.isInteger(slot) && slot >= 0 && slot < metadata.ids.length)
  const offset = HEADER_BYTES + slot * HEAD_BYTES
  const head = {
    id: metadata.ids[slot], tokenCount: buffer.readUInt32LE(offset),
    bodyShard: buffer.readUInt32LE(offset + 4), bodyOffset: buffer.readUInt32LE(offset + 8),
    bodyLength: buffer.readUInt32LE(offset + 12), attachmentMissing: Boolean(buffer.readUInt32LE(offset + 16) & 1),
    layer: metadata.layers[buffer.readUInt16LE(offset + 20)],
    status: metadata.statuses[buffer.readUInt16LE(offset + 22)],
    visibility: metadata.visibilities[buffer.readUInt16LE(offset + 24)],
    domain: metadata.domains[buffer.readUInt32LE(offset + 28)],
    createdAt: buffer.readDoubleLE(offset + 32), updatedAt: buffer.readDoubleLE(offset + 40),
    strengthBase: buffer.readDoubleLE(offset + 48), strengthAt: buffer.readDoubleLE(offset + 56),
  }
  invariant([head.layer, head.status, head.visibility, head.domain].every(value => typeof value === 'string'))
  invariant([head.createdAt, head.updatedAt, head.strengthBase, head.strengthAt].every(Number.isFinite))
  return head
}

export function encodePostings(inverted) {
  let count = 0
  for (const rows of inverted.values()) count += rows.length / 2
  const buffer = header('DMRP', count, POSTING_BYTES)
  const terms = []
  let cursor = 0
  for (const term of [...inverted.keys()].sort()) {
    const rows = inverted.get(term)
    terms.push([term, cursor, rows.length / 2])
    for (let i = 0; i < rows.length; i += 2) {
      invariant(Number.isInteger(rows[i + 1]) && rows[i + 1] > 0 && rows[i + 1] <= 65535, 'RT_TF_OVERFLOW')
      const offset = HEADER_BYTES + cursor++ * POSTING_BYTES
      buffer.writeUInt32LE(rows[i], offset)
      buffer.writeUInt16LE(rows[i + 1], offset + 4)
    }
  }
  return { buffer, terms }
}

export function readRange(file, offset, length) {
  invariant(Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(length) && length >= 0 && length <= MAX_FILE_BYTES)
  const buffer = Buffer.allocUnsafe(length)
  const fd = fs.openSync(file, 'r')
  let read = 0
  try {
    while (read < length) {
      const got = fs.readSync(fd, buffer, read, length - read, offset + read)
      invariant(got > 0)
      read += got
    }
  } finally { fs.closeSync(fd) }
  return buffer
}

export function writeDurable(file, value) {
  const fd = fs.openSync(file, 'wx', 0o600)
  try { fs.writeFileSync(fd, value); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}

export function syncDirectory(directory) {
  // Windows cannot open directories for fsync; file fsync + atomic rename remain.
  if (process.platform === 'win32') return
  const fd = fs.openSync(directory, 'r')
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}
