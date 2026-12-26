import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  evidenceDir,
  ensureDir,
  writeJson,
  readJsonStrict,
  withFileLock,
  isSafeId,
  warn,
} from './paths.js'
import { strictDescendant, trustedDirectory } from './path-safety.js'
import { normalizeMemoryContext, contextVisible } from './context.js'
import { getSettings } from './state.js'

// 原话证据层（Evidence Layer）。
//
// 定位：旁路、只追加的证据账本。每库一个目录，按月分文件（JSONL），单段超过
// evidenceMaxSegmentMB 后轮转到 -2 / -3 …，旧段永远不重写。manifest.json 记录每段
// 的起止时间、条数、字节数与 sha256，是读取、分页 revision 与清理的共同依据。
//
// 约束：
// - 任何写入/修复都在 `<library>/manifest.json.lock`（withFileLock）内同步完成，
//   进程内可重入；跨进程靠文件锁 + 锁内重新核对 manifest/磁盘尺寸保证幂等。
// - 追加顺序：先写段并 fsync，再原子写 manifest。如果写 manifest 失败，旧 manifest
//   不声称新条数，调用方收到 EVIDENCE_WRITE_FAILED；下次访问发现磁盘尺寸不一致会
//   自动从有效段重建 manifest，不会丢已经落盘的行。
// - 损坏段（有坏行或非法记录）整段隔离为 `<file>.corrupt-<timestamp>`，绝不因为
//   一个坏段让整库不可读；单纯缺失的文件不会被隔离。
// - 所有失败抛带 `.code` 的 Error，不静默返回成功。

export const EVIDENCE_FORMAT_VERSION = 1

const ROLES = new Set(['user', 'assistant', 'tool'])
const DEFAULT_MAX_TEXT_CHARS = 12000
const DEFAULT_MAX_SEGMENT_MB = 32
const BYTES_PER_MB = 1024 * 1024
const DAY_MS = 86_400_000
const SEGMENT_RE = /^(\d{4})-(0[1-9]|1[0-2])(?:-([1-9]\d*))?\.jsonl$/
const EV_RE = /^e-[0-9a-f]{16}$/
const SHA256_RE = /^[0-9a-f]{64}$/
const MAX_SEGMENT_ALLOCATE_ATTEMPTS = 64
const SNIPPET_MAX_CHARS = 400

// 进程内去重缓存：库目录绝对路径 -> { signature, ids:Set, hashes:Map<file, Hash> }。
// signature 是 manifest 中「排序后的段文件名 + 字节数」的 sha256；签名变了就重扫。
// hashes 保存活动段的增量 SHA-256 状态，避免每次追加都整段重读。
const libraryCache = new Map()
// 已解析段的有界 LRU：键为段绝对路径，命中要求库、字节数与 sha256 全部一致。
// 活动段追加时同步把新记录接到缓存尾部，避免每轮把整个活动段重新 JSON.parse。
const segmentCache = new Map()
const SEGMENT_CACHE_MAX_ENTRIES = 8
const SEGMENT_CACHE_MAX_RECORDS = 50_000
let segmentCacheRecords = 0

function segmentCacheKey(dir, file) {
  return path.resolve(dir, file)
}

function segmentCacheGet(dir, segment, libraryId) {
  const key = segmentCacheKey(dir, segment.file)
  const hit = segmentCache.get(key)
  if (!hit) return null
  if (hit.libraryId !== libraryId || hit.bytes !== segment.bytes || hit.sha256 !== segment.sha256) {
    segmentCache.delete(key)
    segmentCacheRecords -= hit.records.length
    return null
  }
  segmentCache.delete(key)
  segmentCache.set(key, hit)
  return hit.records
}

function segmentCacheSet(dir, segment, libraryId, records) {
  const key = segmentCacheKey(dir, segment.file)
  const previous = segmentCache.get(key)
  if (previous) {
    segmentCache.delete(key)
    segmentCacheRecords -= previous.records.length
  }
  if (records.length > SEGMENT_CACHE_MAX_RECORDS) {
    segmentCacheRecords = Math.max(0, segmentCacheRecords)
    return
  }
  segmentCache.set(key, { libraryId, bytes: segment.bytes, sha256: segment.sha256, records })
  segmentCacheRecords += records.length
  while (segmentCache.size > SEGMENT_CACHE_MAX_ENTRIES || segmentCacheRecords > SEGMENT_CACHE_MAX_RECORDS) {
    const oldest = segmentCache.keys().next().value
    if (oldest === key) break
    const evicted = segmentCache.get(oldest)
    segmentCache.delete(oldest)
    segmentCacheRecords -= evicted?.records?.length || 0
  }
}

function clearSegmentCache(libraryId = null) {
  if (libraryId === null) {
    segmentCache.clear()
    segmentCacheRecords = 0
    return
  }
  const prefix = path.resolve(evidenceDir(libraryId)) + path.sep
  for (const key of [...segmentCache.keys()]) {
    if (!key.startsWith(prefix)) continue
    const hit = segmentCache.get(key)
    segmentCache.delete(key)
    segmentCacheRecords -= hit?.records?.length || 0
  }
  segmentCacheRecords = Math.max(0, segmentCacheRecords)
}

function evidenceError(code, message, cause) {
  const error = cause === undefined ? new Error(message) : new Error(message, { cause })
  error.code = code
  return error
}

function wrapEvidenceError(error, code, message) {
  if (typeof error?.code === 'string' && error.code.startsWith('EVIDENCE_')) return error
  return evidenceError(code, `${message}: ${error?.message || error}`, error)
}

function assertLibraryId(libraryId) {
  if (!isSafeId(libraryId)) {
    throw evidenceError('EVIDENCE_INVALID_INPUT', 'invalid evidence libraryId')
  }
  return libraryId
}

function lstatExists(target) {
  try { fs.lstatSync(target); return true } catch (error) { return error?.code !== 'ENOENT' }
}

/**
 * 把某库的证据目录解析成受管数据根之下的真实、非链接目录。
 * - 目录缺失：create=false 返回 null，create=true 时创建后再校验；
 * - 已存在却是符号链接/junction 或越界：抛 EVIDENCE_UNSAFE_ROOT / EVIDENCE_UNSAFE_DIR，
 *   任何读写、隔离、重建、manifest 写入都不得跟随链接落到受管根之外。
 */
function resolveLibraryDir(libraryId, { create = false } = {}) {
  assertLibraryId(libraryId)
  const dataRoot = path.dirname(path.resolve(evidenceDir()))
  const rootPath = path.resolve(evidenceDir())
  let root = trustedDirectory(rootPath, dataRoot)
  if (!root) {
    if (lstatExists(rootPath)) throw evidenceError('EVIDENCE_UNSAFE_ROOT', 'evidence root is linked or resolves outside the managed data root')
    if (!create) return null
    ensureDir(rootPath)
    root = trustedDirectory(rootPath, dataRoot)
    if (!root) throw evidenceError('EVIDENCE_UNSAFE_ROOT', 'evidence root is linked or resolves outside the managed data root')
  }
  const libraryPath = path.join(root.real, libraryId)
  let lib = trustedDirectory(libraryPath, root.real)
  if (!lib) {
    if (lstatExists(libraryPath)) throw evidenceError('EVIDENCE_UNSAFE_DIR', `evidence directory for ${libraryId} is linked or resolves outside the managed root`)
    if (!create) return null
    ensureDir(libraryPath)
    lib = trustedDirectory(libraryPath, root.real)
    if (!lib) throw evidenceError('EVIDENCE_UNSAFE_DIR', `evidence directory for ${libraryId} is linked or resolves outside the managed root`)
  }
  return lib.real
}

function assertIdentity(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw evidenceError('EVIDENCE_INVALID_INPUT', `evidence ${name} must be a non-empty string`)
  }
  return value
}

function parseNowMs(value) {
  if (value === undefined || value === null) return Date.now()
  let ms
  if (value instanceof Date) ms = value.getTime()
  else if (typeof value === 'number') ms = value
  else if (typeof value === 'string') ms = Date.parse(value)
  else ms = NaN
  if (!Number.isFinite(ms)) {
    throw evidenceError('EVIDENCE_INVALID_INPUT', 'evidence time must be a finite timestamp, Date or ISO string')
  }
  return ms
}

function toIsoTime(value, label) {
  let ms
  if (value instanceof Date) ms = value.getTime()
  else if (typeof value === 'number') ms = value
  else if (typeof value === 'string') ms = Date.parse(value)
  else ms = NaN
  if (!Number.isFinite(ms)) throw evidenceError('EVIDENCE_INVALID_INPUT', `invalid evidence ${label}`)
  return new Date(ms).toISOString()
}

function parseFilterMs(value, label) {
  if (value === null || value === undefined) return null
  return Date.parse(toIsoTime(value, label))
}

function positiveFinite(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  }
  return null
}

function safeSettings(options) {
  if (options && options.settings && typeof options.settings === 'object') return options.settings
  try { return getSettings() || {} } catch { return {} }
}

// 选项 maxSegmentMB 的单位是 MB（例如 0.001 ≈ 1048 字节）；options 优先于 settings，
// settings 优先于内置缺省值。maxTextChars 按 UTF-16 字符数截断。
function resolveLimits(options = {}) {
  const settings = safeSettings(options)
  const maxTextChars = Math.max(1, Math.floor(
    positiveFinite(options.maxTextChars, settings.evidenceMaxTextChars) ?? DEFAULT_MAX_TEXT_CHARS,
  ))
  const maxSegmentMB = positiveFinite(options.maxSegmentMB, settings.evidenceMaxSegmentMB) ?? DEFAULT_MAX_SEGMENT_MB
  const maxSegmentBytes = Math.max(1, Math.floor(maxSegmentMB * BYTES_PER_MB))
  return { maxTextChars, maxSegmentMB, maxSegmentBytes }
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function cacheKey(libraryId) {
  return path.resolve(evidenceDir(libraryId))
}

function cacheGet(libraryId) {
  return libraryCache.get(cacheKey(libraryId))
}

function cacheSet(libraryId, value) {
  if (value) libraryCache.set(cacheKey(libraryId), value)
  else libraryCache.delete(cacheKey(libraryId))
}

/**
 * 证据 id：sha256(libraryId + NUL + sessionId + NUL + eventId) 的前 16 位十六进制。
 * 同一事件在任意进程、任意时刻重复追加都得到同一个 id。
 */
export function deriveEvidenceId({ libraryId, sessionId, eventId } = {}) {
  assertLibraryId(libraryId)
  assertIdentity(sessionId, 'sessionId')
  assertIdentity(eventId, 'eventId')
  const digest = crypto.createHash('sha256')
    .update(libraryId + '\0' + sessionId + '\0' + eventId, 'utf8')
    .digest('hex')
  return `e-${digest.slice(0, 16)}`
}

function buildEvidenceRecord(input, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw evidenceError('EVIDENCE_INVALID_INPUT', 'evidence input must be an object')
  }
  const libraryId = assertLibraryId(input.libraryId)
  const sessionId = assertIdentity(input.sessionId, 'sessionId')
  const eventId = assertIdentity(input.eventId, 'eventId')
  if (!ROLES.has(input.role)) {
    throw evidenceError('EVIDENCE_INVALID_INPUT', 'evidence role must be user, assistant or tool')
  }
  if (typeof input.text !== 'string') {
    throw evidenceError('EVIDENCE_INVALID_INPUT', 'evidence text must be a non-empty string')
  }
  // 保留原始换行与空白，只清掉 NUL；JSON.stringify 会把换行转义，不会破坏 JSONL 单行结构。
  const cleaned = input.text.replace(/\u0000/g, '')
  if (cleaned.length === 0) {
    throw evidenceError('EVIDENCE_INVALID_INPUT', 'evidence text must be a non-empty string')
  }
  const { maxTextChars } = resolveLimits(options)
  const nowMs = parseNowMs(options.now)
  const at = input.at === undefined || input.at === null
    ? new Date(nowMs).toISOString()
    : toIsoTime(input.at, 'at')
  if (input.attachments !== undefined && input.attachments !== null && !Array.isArray(input.attachments)) {
    throw evidenceError('EVIDENCE_INVALID_INPUT', 'evidence attachments must be an array')
  }
  let context
  try {
    context = normalizeMemoryContext(input.context ?? {})
  } catch (error) {
    throw evidenceError('EVIDENCE_INVALID_INPUT', `invalid evidence context: ${error?.message || error}`, error)
  }
  let text = cleaned
  let truncated = false
  if (text.length > maxTextChars) {
    text = text.slice(0, maxTextChars)
    truncated = true
  }
  const attachments = Array.isArray(input.attachments) ? [...input.attachments] : []
  const taint = Array.isArray(input.taint)
    ? [...new Set(input.taint.filter(item => typeof item === 'string' && item.length > 0))]
    : []
  const record = {
    ev: deriveEvidenceId({ libraryId, sessionId, eventId }),
    libraryId,
    sessionId,
    eventId,
    at,
    role: input.role,
    speakerId: typeof input.speakerId === 'string' && input.speakerId.length > 0 ? input.speakerId : null,
    context,
    text,
    attachments,
    turn: typeof input.turn === 'number' && Number.isFinite(input.turn) ? input.turn : null,
    source: typeof input.source === 'string' && input.source.length > 0 ? input.source : 'unknown',
    taint,
    hidden: false,
    rev: 1,
    format: EVIDENCE_FORMAT_VERSION,
  }
  if (truncated) record.truncated = true
  return record
}

function validRecord(record, libraryId) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false
  if (record.format !== EVIDENCE_FORMAT_VERSION || record.rev !== 1) return false
  if (typeof record.ev !== 'string' || !EV_RE.test(record.ev)) return false
  if (record.libraryId !== libraryId) return false
  if (typeof record.sessionId !== 'string' || !record.sessionId) return false
  if (typeof record.eventId !== 'string' || !record.eventId) return false
  if (typeof record.at !== 'string' || !Number.isFinite(Date.parse(record.at))) return false
  if (!ROLES.has(record.role)) return false
  if (!(record.speakerId === null || typeof record.speakerId === 'string')) return false
  if (!record.context || typeof record.context !== 'object' || Array.isArray(record.context)) return false
  try { normalizeMemoryContext(record.context) } catch { return false }
  if (typeof record.text !== 'string' || record.text.length === 0) return false
  if (!Array.isArray(record.attachments)) return false
  if (!(record.turn === null || (typeof record.turn === 'number' && Number.isFinite(record.turn)))) return false
  if (typeof record.source !== 'string') return false
  if (!Array.isArray(record.taint) || record.taint.some(item => typeof item !== 'string')) return false
  if (typeof record.hidden !== 'boolean') return false
  if (record.truncated !== undefined && typeof record.truncated !== 'boolean') return false
  let expected
  try { expected = deriveEvidenceId(record) } catch { return false }
  return record.ev === expected
}

function parseSegment(raw, libraryId) {
  const text = raw.toString('utf8')
  const lines = text.split('\n')
  const records = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    // 文件尾的换行会切出一个空串；容忍空行，但不容忍坏 JSON 或非法记录。
    if (!line.trim()) continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      return { ok: false, reason: `line ${index + 1}: invalid JSON` }
    }
    if (!validRecord(record, libraryId)) {
      return { ok: false, reason: `line ${index + 1}: invalid record` }
    }
    records.push(record)
  }
  return { ok: true, records }
}

function readSegmentSafe(dir, file, libraryId) {
  let raw
  try {
    raw = fs.readFileSync(path.join(dir, file))
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, missing: true, reason: 'file missing' }
    return { ok: false, missing: false, reason: `read failed: ${error?.code || error?.message || error}` }
  }
  return parseSegment(raw, libraryId)
}

function readSegmentCached(dir, segment, libraryId) {
  const cached = segmentCacheGet(dir, segment, libraryId)
  if (cached) return { ok: true, records: cached }
  const parsed = readSegmentSafe(dir, segment.file, libraryId)
  if (parsed.ok) segmentCacheSet(dir, segment, libraryId, parsed.records)
  return parsed
}

function segmentMatch(file) {
  return SEGMENT_RE.exec(file)
}

function segmentMonth(file) {
  const match = segmentMatch(file)
  return match ? `${match[1]}-${match[2]}` : null
}

function segmentSuffix(file) {
  const match = segmentMatch(file)
  return match && match[3] ? Number(match[3]) : 1
}

function segmentFileName(month, suffix) {
  return suffix <= 1 ? `${month}.jsonl` : `${month}-${suffix}.jsonl`
}

function compareSegmentFiles(a, b) {
  const ma = segmentMatch(a)
  const mb = segmentMatch(b)
  if (ma && mb) {
    const monthA = `${ma[1]}-${ma[2]}`
    const monthB = `${mb[1]}-${mb[2]}`
    if (monthA !== monthB) return monthA < monthB ? -1 : 1
    const suffixA = ma[3] ? Number(ma[3]) : 1
    const suffixB = mb[3] ? Number(mb[3]) : 1
    if (suffixA !== suffixB) return suffixA - suffixB
  }
  return a < b ? -1 : a > b ? 1 : 0
}

function compareSegmentEntries(a, b) {
  return compareSegmentFiles(a.file, b.file)
}

// 分页/状态签名：排序后的段文件名 + 字节数 + mtimeMs + ctimeMs 的 sha256。
// 纳入 mtime/ctime 后，同尺寸外部覆写或同步替换也会令缓存与磁盘一致性判定失效。
function revisionOfSegments(segments, dir = null) {
  const rows = segments
    .map(segment => {
      if (dir) {
        try {
          const st = fs.statSync(path.join(dir, segment.file))
          return [segment.file, segment.bytes, st.mtimeMs, st.ctimeMs]
        } catch { return [segment.file, segment.bytes, -1, -1] }
      }
      return [segment.file, segment.bytes]
    })
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex')
}

function validManifest(manifest, libraryId) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return false
  if (manifest.formatVersion !== EVIDENCE_FORMAT_VERSION) return false
  if (manifest.libraryId !== libraryId) return false
  if (typeof manifest.updatedAt !== 'string' || !Number.isFinite(Date.parse(manifest.updatedAt))) return false
  if (!Array.isArray(manifest.segments)) return false
  const seen = new Set()
  for (const segment of manifest.segments) {
    if (!segment || typeof segment !== 'object' || Array.isArray(segment)) return false
    if (typeof segment.file !== 'string' || !SEGMENT_RE.test(segment.file) || seen.has(segment.file)) return false
    seen.add(segment.file)
    if (typeof segment.start !== 'string' || !Number.isFinite(Date.parse(segment.start))) return false
    if (typeof segment.end !== 'string' || !Number.isFinite(Date.parse(segment.end))) return false
    if (!Number.isSafeInteger(segment.count) || segment.count < 1) return false
    if (!Number.isSafeInteger(segment.bytes) || segment.bytes < 1) return false
    if (typeof segment.sha256 !== 'string' || !SHA256_RE.test(segment.sha256)) return false
  }
  return true
}

function diskMatchesManifest(dir, manifest) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return manifest.segments.length === 0
    throw error
  }
  const actual = new Map()
  for (const entry of entries) {
    if (!entry.isFile() || !SEGMENT_RE.test(entry.name)) continue
    try {
      actual.set(entry.name, fs.statSync(path.join(dir, entry.name)).size)
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
  }
  if (actual.size !== manifest.segments.length) return false
  for (const segment of manifest.segments) {
    if (actual.get(segment.file) !== segment.bytes) return false
  }
  return true
}

function quarantineSegment(abs, nowMs) {
  const ts = new Date(nowMs).toISOString().replace(/[:.]/g, '-')
  let dest = `${abs}.corrupt-${ts}`
  let index = 2
  while (fs.existsSync(dest)) {
    dest = `${abs}.corrupt-${ts}-${index}`
    index += 1
  }
  try {
    fs.renameSync(abs, dest)
    return dest
  } catch {
    return null
  }
}

// 全目录扫描（重建/修复用）。坏段整段隔离后跳过；缺失文件直接跳过、不隔离。
function scanSegmentsLocked(libraryId, dir, nowMs) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') entries = []
    else throw error
  }
  const names = entries
    .filter(entry => entry.isFile() && SEGMENT_RE.test(entry.name))
    .map(entry => entry.name)
    .sort(compareSegmentFiles)
  const segments = []
  const ids = new Set()
  const hashes = new Map()
  const errors = []
  const quarantined = []
  for (const name of names) {
    const abs = path.join(dir, name)
    let raw
    try {
      raw = fs.readFileSync(abs)
    } catch (error) {
      if (error?.code === 'ENOENT') continue // 只是缺失：不隔离、不报损坏
      errors.push({ file: name, reason: `read failed: ${error?.code || error?.message || error}` })
      continue
    }
    const parsed = parseSegment(raw, libraryId)
    if (!parsed.ok) {
      const dest = quarantineSegment(abs, nowMs)
      if (dest) {
        errors.push({ file: name, reason: parsed.reason })
        quarantined.push({ file: name, dest: path.basename(dest), reason: parsed.reason })
      } else {
        errors.push({ file: name, reason: `${parsed.reason}; quarantine failed` })
      }
      continue
    }
    if (parsed.records.length === 0) continue // 空段不进 manifest，也不隔离
    let startMs = Infinity
    let endMs = -Infinity
    for (const record of parsed.records) {
      ids.add(record.ev)
      const ms = Date.parse(record.at)
      if (ms < startMs) startMs = ms
      if (ms > endMs) endMs = ms
    }
    segments.push({
      file: name,
      start: new Date(startMs).toISOString(),
      end: new Date(endMs).toISOString(),
      count: parsed.records.length,
      bytes: raw.length,
      sha256: sha256Hex(raw),
    })
    hashes.set(name, crypto.createHash('sha256').update(raw))
  }
  return { segments, ids, hashes, errors, quarantined }
}

// 必须在持有该库 manifest 锁时调用。
function rebuildLocked(libraryId, nowMs, dirOverride = null) {
  const dir = dirOverride || evidenceDir(libraryId)
  ensureDir(dir)
  const scanned = scanSegmentsLocked(libraryId, dir, nowMs)
  const manifest = {
    formatVersion: EVIDENCE_FORMAT_VERSION,
    libraryId,
    updatedAt: new Date(nowMs).toISOString(),
    segments: scanned.segments,
  }
  try {
    writeJson(path.join(dir, 'manifest.json'), manifest)
  } catch (error) {
    throw evidenceError('EVIDENCE_WRITE_FAILED', `cannot write evidence manifest for ${libraryId}: ${error?.message || error}`, error)
  }
  cacheSet(libraryId, { signature: revisionOfSegments(scanned.segments, dir), ids: scanned.ids, hashes: scanned.hashes })
  return {
    manifest,
    ids: scanned.ids,
    hashes: scanned.hashes,
    errors: scanned.errors,
    quarantined: scanned.quarantined,
    rebuilt: true,
  }
}

// 读取当前可信状态（锁内调用）。manifest 合法且磁盘尺寸一致时复用/重建缓存；
// 缺失、损坏、形状非法或磁盘不一致时从有效段重建并原子写回 manifest。
function loadStateLocked(libraryId, nowMs, dirOverride = null) {
  const dir = dirOverride || evidenceDir(libraryId)
  const manifestPath = path.join(dir, 'manifest.json')
  const stored = readJsonStrict(manifestPath)
  if (!stored.ok && !stored.missing && stored.kind !== 'corrupt') {
    throw evidenceError('EVIDENCE_READ_FAILED', `cannot read evidence manifest for ${libraryId}: ${stored.error?.code || stored.error?.message || stored.kind}`, stored.error)
  }
  const manifest = stored.ok && validManifest(stored.value, libraryId) ? stored.value : null
  if (manifest) {
    let matches
    try {
      matches = diskMatchesManifest(dir, manifest)
    } catch (error) {
      throw evidenceError('EVIDENCE_READ_FAILED', `cannot inspect evidence segments for ${libraryId}: ${error?.message || error}`, error)
    }
    if (matches) {
      const signature = revisionOfSegments(manifest.segments, dir)
      const cached = cacheGet(libraryId)
      if (cached && cached.signature === signature) {
        return { manifest, ids: cached.ids, hashes: cached.hashes, errors: [], quarantined: [], rebuilt: false }
      }
      // 缓存未命中：按 manifest 扫一遍建立 id 集与增量哈希状态，同时核对段元数据。
      const ids = new Set()
      const hashes = new Map()
      let ok = true
      for (const segment of manifest.segments) {
        let raw
        try {
          raw = fs.readFileSync(path.join(dir, segment.file))
        } catch (error) {
          if (error?.code === 'ENOENT') { ok = false; break }
          throw evidenceError('EVIDENCE_READ_FAILED', `cannot read evidence segment ${segment.file}: ${error?.message || error}`, error)
        }
        const parsed = parseSegment(raw, libraryId)
        if (!parsed.ok || parsed.records.length !== segment.count || raw.length !== segment.bytes) { ok = false; break }
        const hash = crypto.createHash('sha256').update(raw)
        if (hash.copy().digest('hex') !== segment.sha256) { ok = false; break }
        for (const record of parsed.records) ids.add(record.ev)
        hashes.set(segment.file, hash)
      }
      if (ok) {
        cacheSet(libraryId, { signature, ids, hashes })
        return { manifest, ids, hashes, errors: [], quarantined: [], rebuilt: false }
      }
    }
  }
  return rebuildLocked(libraryId, nowMs, dir)
}

function findRecordLocked(dir, manifest, libraryId, evId) {
  for (const segment of manifest.segments) {
    const parsed = readSegmentCached(dir, segment, libraryId)
    if (!parsed.ok) continue
    for (const record of parsed.records) if (record.ev === evId) return record
  }
  return null
}

function appendLineFile(file, buffer, { exclusive = false } = {}) {
  ensureDir(path.dirname(file))
  const fd = fs.openSync(file, exclusive ? 'ax' : 'a', 0o600)
  try {
    try { fs.fchmodSync(fd, 0o600) } catch {}
    fs.writeFileSync(fd, buffer)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

function appendLocked(record, { dir, manifestPath, nowMs, maxSegmentBytes }) {
  const libraryId = record.libraryId
  let state = loadStateLocked(libraryId, nowMs, dir)
  if (state.ids.has(record.ev)) {
    let existing = findRecordLocked(dir, state.manifest, libraryId, record.ev)
    if (!existing) {
      // id 集与段内容不一致（极端损坏/外部改动）：强制重建一次再查。
      state = rebuildLocked(libraryId, nowMs, dir)
      existing = findRecordLocked(dir, state.manifest, libraryId, record.ev)
    }
    if (existing) return { ok: true, record: existing, duplicate: true }
  }
  const month = record.at.slice(0, 7)
  const lineBuffer = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8')
  const monthSegments = state.manifest.segments
    .filter(segment => segmentMonth(segment.file) === month)
    .sort((a, b) => segmentSuffix(b.file) - segmentSuffix(a.file))
  let segments = state.manifest.segments
  let target = null
  if (monthSegments.length > 0) {
    const latest = monthSegments[0]
    // 只有「加入这一行仍不超过上限」才复用最新段；单行本身超大时也单独成段。
    if (latest.bytes + lineBuffer.length <= maxSegmentBytes) target = latest
  }
  if (target) {
    const abs = path.join(dir, target.file)
    const cachedBefore = segmentCacheGet(dir, target, libraryId)
    appendLineFile(abs, lineBuffer)
    let hash = state.hashes.get(target.file)
    if (hash) {
      hash.update(lineBuffer)
    } else {
      // 理论不会走到；兜底从磁盘重新建立该段的哈希状态。
      const raw = fs.readFileSync(abs)
      hash = crypto.createHash('sha256').update(raw)
      state.hashes.set(target.file, hash)
    }
    const atMs = Date.parse(record.at)
    const updated = {
      ...target,
      start: atMs < Date.parse(target.start) ? record.at : target.start,
      end: atMs > Date.parse(target.end) ? record.at : target.end,
      count: target.count + 1,
      bytes: target.bytes + lineBuffer.length,
      sha256: hash.copy().digest('hex'),
    }
    segments = segments.map(segment => (segment.file === target.file ? updated : segment))
    if (cachedBefore) segmentCacheSet(dir, updated, libraryId, [...cachedBefore, record])
  } else {
    let suffix = monthSegments.length > 0 ? segmentSuffix(monthSegments[0].file) + 1 : 1
    let fileName = null
    for (let attempt = 0; attempt < MAX_SEGMENT_ALLOCATE_ATTEMPTS; attempt += 1) {
      const candidate = segmentFileName(month, suffix)
      try {
        appendLineFile(path.join(dir, candidate), lineBuffer, { exclusive: true })
        fileName = candidate
        break
      } catch (error) {
        if (error?.code === 'EEXIST') { suffix += 1; continue }
        throw error
      }
    }
    if (!fileName) throw new Error(`could not allocate an evidence segment for ${month}`)
    const hash = crypto.createHash('sha256').update(lineBuffer)
    state.hashes.set(fileName, hash)
    const entry = {
      file: fileName,
      start: record.at,
      end: record.at,
      count: 1,
      bytes: lineBuffer.length,
      sha256: hash.copy().digest('hex'),
    }
    segmentCacheSet(dir, entry, libraryId, [record])
    // 新段插到时间/轮转顺序中的正确位置（同月段后缀递增，跨月按月份）。
    segments = [...segments, entry].sort(compareSegmentEntries)
  }
  const manifest = {
    formatVersion: EVIDENCE_FORMAT_VERSION,
    libraryId,
    updatedAt: new Date(nowMs).toISOString(),
    segments,
  }
  // 段已落盘后再更新 manifest；失败时由外层清缓存并抛 EVIDENCE_WRITE_FAILED，
  // manifest 仍保持旧条数，下次访问会按磁盘尺寸重建并补回这一行。
  writeJson(manifestPath, manifest)
  state.ids.add(record.ev)
  cacheSet(libraryId, { signature: revisionOfSegments(segments, dir), ids: state.ids, hashes: state.hashes })
  return { ok: true, record, duplicate: false }
}

/**
 * 追加一条原话证据。同步执行、按库串行；同一 libraryId+sessionId+eventId 重复追加
 * 返回已有的那条记录且不写第二行。
 *
 * options: { now, maxTextChars, maxSegmentMB（单位 MB）, settings }
 */
export function appendEvidence(input, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const record = buildEvidenceRecord(input, opts)
  const limits = resolveLimits(opts)
  const nowMs = parseNowMs(opts.now)
  const libraryId = record.libraryId
  try {
    const dir = resolveLibraryDir(libraryId, { create: true })
    const manifestPath = path.join(dir, 'manifest.json')
    const out = withFileLock(manifestPath, () => appendLocked(record, {
      dir,
      manifestPath,
      nowMs,
      maxSegmentBytes: limits.maxSegmentBytes,
    }))
    return out && out.record ? { ...out, record: structuredClone(out.record) } : out
  } catch (error) {
    cacheSet(libraryId, null)
    clearSegmentCache(libraryId)
    throw wrapEvidenceError(error, 'EVIDENCE_WRITE_FAILED', `evidence append failed for ${libraryId}`)
  }
}

/**
 * 按 id 读取一条证据。includeHidden 默认 true（内部裁决需要看到隐藏行）；
 * manifest 缺失/损坏时自动从有效段重建。
 */
export function getEvidence(libraryId, evId, { includeHidden = true } = {}) {
  assertLibraryId(libraryId)
  if (typeof evId !== 'string' || evId.length === 0) return null
  try {
    const dir = resolveLibraryDir(libraryId)
    if (!dir) return null
    return withFileLock(path.join(dir, 'manifest.json'), () => {
      const state = loadStateLocked(libraryId, Date.now(), dir)
      for (const segment of state.manifest.segments) {
        const parsed = readSegmentCached(dir, segment, libraryId)
        if (!parsed.ok) continue
        for (const record of parsed.records) {
          if (record.ev !== evId) continue
          return includeHidden || record.hidden !== true ? structuredClone(record) : null
        }
      }
      return null
    })
  } catch (error) {
    throw wrapEvidenceError(error, 'EVIDENCE_READ_FAILED', `cannot read evidence from ${libraryId}`)
  }
}

function normalizeLimit(limit, fallback) {
  const value = typeof limit === 'string' ? Number(limit) : limit
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}

function encodeCursor(offset, revision) {
  return Buffer.from(JSON.stringify({ offset, revision }), 'utf8').toString('base64url')
}

function decodeCursor(cursor) {
  if (typeof cursor !== 'string' || cursor.length === 0) {
    throw evidenceError('EVIDENCE_INVALID_CURSOR', 'invalid evidence cursor')
  }
  let value
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    throw evidenceError('EVIDENCE_INVALID_CURSOR', 'invalid evidence cursor')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !Number.isSafeInteger(value.offset) || value.offset < 0
    || typeof value.revision !== 'string' || !SHA256_RE.test(value.revision)) {
    throw evidenceError('EVIDENCE_INVALID_CURSOR', 'invalid evidence cursor')
  }
  return { offset: value.offset, revision: value.revision }
}

/**
 * 按日期（含边界）、会话与上下文可见性列出证据，稳定游标分页。
 * cursor 的 revision 与当前段集合不一致时返回 {changed:true}，由调用方映射为
 * MEMORY_CHANGED 并重新拉第一页。
 */
export function listEvidence(libraryId, {
  from = null,
  to = null,
  sessionId = null,
  limit = 100,
  cursor = null,
  scopeContext = null,
  includeHidden = false,
} = {}) {
  assertLibraryId(libraryId)
  const fromMs = parseFilterMs(from, 'from')
  const toMs = parseFilterMs(to, 'to')
  const pageSize = normalizeLimit(limit, 100)
  const cursorState = cursor === null || cursor === undefined || cursor === '' ? null : decodeCursor(cursor)
  try {
    const dir = resolveLibraryDir(libraryId)
    if (!dir) return { items: [], total: 0, nextCursor: null, errors: [] }
    return withFileLock(path.join(dir, 'manifest.json'), () => {
      const state = loadStateLocked(libraryId, Date.now(), dir)
      const errors = [...state.errors]
      const revision = revisionOfSegments(state.manifest.segments, dir)
      if (cursorState && cursorState.revision !== revision) {
        return { items: [], total: 0, nextCursor: null, changed: true, errors }
      }
      const filtered = []
      for (const segment of state.manifest.segments) {
        const parsed = readSegmentCached(dir, segment, libraryId)
        if (!parsed.ok) {
          if (!parsed.missing) errors.push({ file: segment.file, reason: parsed.reason })
          continue
        }
        for (const record of parsed.records) {
          if (!includeHidden && record.hidden === true) continue
          if (sessionId !== null && sessionId !== undefined && record.sessionId !== sessionId) continue
          const atMs = Date.parse(record.at)
          if (fromMs !== null && atMs < fromMs) continue
          if (toMs !== null && atMs > toMs) continue
          if (scopeContext !== null && scopeContext !== undefined && !contextVisible(record.context, scopeContext)) continue
          filtered.push(record)
        }
      }
      const total = filtered.length
      const offset = cursorState ? cursorState.offset : 0
      const items = filtered.slice(offset, offset + pageSize).map(record => structuredClone(record))
      const nextOffset = offset + items.length
      const nextCursor = nextOffset < total ? encodeCursor(nextOffset, revision) : null
      return { items, total, nextCursor, errors }
    })
  } catch (error) {
    throw wrapEvidenceError(error, 'EVIDENCE_READ_FAILED', `cannot list evidence from ${libraryId}`)
  }
}

/**
 * 从最新段尾部向前读取最近证据，取够 limit 条即停，不遍历旧段、不计算全库 total。
 * items 按「最新在前」返回；过滤条件与 listEvidence 同口径（隐藏默认排除）。
 */
export function listRecentEvidence(libraryId, {
  from = null,
  to = null,
  sessionId = null,
  limit = 100,
  scopeContext = null,
  includeHidden = false,
  roles = null,
} = {}) {
  assertLibraryId(libraryId)
  const fromMs = parseFilterMs(from, 'from')
  const toMs = parseFilterMs(to, 'to')
  const max = normalizeLimit(limit, 100)
  let roleSet = null
  if (roles !== null && roles !== undefined) {
    if (!Array.isArray(roles) || roles.some(role => !ROLES.has(role))) {
      throw evidenceError('EVIDENCE_INVALID_INPUT', 'evidence roles must be an array of user, assistant or tool')
    }
    roleSet = new Set(roles)
  }
  try {
    const dir = resolveLibraryDir(libraryId)
    if (!dir) return { items: [], errors: [] }
    return withFileLock(path.join(dir, 'manifest.json'), () => {
      const state = loadStateLocked(libraryId, Date.now(), dir)
      const errors = [...state.errors]
      const candidates = []
      // 补录/时钟回拨会让物理追加顺序 ≠ at 时间顺序：先收集足够大的候选窗口，再按 at 降序截 limit。
      const windowCap = Math.max(max * 8, 256)
      for (let segmentIndex = state.manifest.segments.length - 1; segmentIndex >= 0 && candidates.length < windowCap; segmentIndex -= 1) {
        const segment = state.manifest.segments[segmentIndex]
        const parsed = readSegmentCached(dir, segment, libraryId)
        if (!parsed.ok) {
          if (!parsed.missing) errors.push({ file: segment.file, reason: parsed.reason })
          continue
        }
        for (let recordIndex = parsed.records.length - 1; recordIndex >= 0 && candidates.length < windowCap; recordIndex -= 1) {
          const record = parsed.records[recordIndex]
          if (!includeHidden && record.hidden === true) continue
          if (roleSet && !roleSet.has(record.role)) continue
          if (sessionId !== null && sessionId !== undefined && record.sessionId !== sessionId) continue
          const atMs = Date.parse(record.at)
          if (fromMs !== null && atMs < fromMs) continue
          if (toMs !== null && atMs > toMs) continue
          if (scopeContext !== null && scopeContext !== undefined && !contextVisible(record.context, scopeContext)) continue
          candidates.push({ record, atMs: Number.isFinite(atMs) ? atMs : 0 })
        }
      }
      candidates.sort((a, b) => b.atMs - a.atMs || (a.record.ev < b.record.ev ? 1 : a.record.ev > b.record.ev ? -1 : 0))
      const items = candidates.slice(0, max).map(({ record }) => structuredClone(record))
      return { items, errors }
    })
  } catch (error) {
    throw wrapEvidenceError(error, 'EVIDENCE_READ_FAILED', `cannot read recent evidence from ${libraryId}`)
  }
}

// 词法兜底分词：CJK 连续段取相邻二元组（单字查询保留单字），其余字母/数字段
// 转小写作为整词 token。刻意保持简单、确定、无外部依赖。
function tokenizeSearch(value) {
  const tokens = new Set()
  if (typeof value !== 'string' || !value) return tokens
  const text = value.toLowerCase()
  const pattern = /[\p{Script=Han}]+|[\p{L}\p{N}]+/gu
  for (const match of text.matchAll(pattern)) {
    const chunk = match[0]
    if (/^\p{Script=Han}+$/u.test(chunk)) {
      const chars = [...chunk]
      if (chars.length === 1) tokens.add(chars[0])
      else for (let index = 0; index + 1 < chars.length; index += 1) tokens.add(chars[index] + chars[index + 1])
    } else {
      tokens.add(chunk)
    }
  }
  return tokens
}

function buildSnippet(text, queryTokens) {
  if (text.length <= SNIPPET_MAX_CHARS) return text
  const lowerText = text.toLowerCase()
  let hit = -1
  if (lowerText.length === text.length) {
    for (const token of queryTokens) {
      const index = lowerText.indexOf(token)
      if (index >= 0 && (hit < 0 || index < hit)) hit = index
    }
  }
  if (hit < 0) hit = 0
  const inner = SNIPPET_MAX_CHARS - 2 // 预留两侧省略号
  let start = Math.max(0, hit - 120)
  let end = Math.min(text.length, start + inner)
  if (end - start < inner) start = Math.max(0, end - inner)
  if (hit < start) start = Math.max(0, hit)
  if (hit >= end) end = Math.min(text.length, hit + 1)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  let snippet = `${prefix}${text.slice(start, end)}${suffix}`
  if (snippet.length > SNIPPET_MAX_CHARS) snippet = snippet.slice(0, SNIPPET_MAX_CHARS)
  return snippet
}

/**
 * 确定性词法检索（无标题，仅正文）：按查询 token 与正文 token 的重叠数打分，
 * 只返回 score>0 的可见（非 hidden、上下文可见）证据。同一查询同序。
 */
export function searchEvidence({
  libraryId,
  query,
  scopeContext = null,
  limit = 10,
  from = null,
  to = null,
} = {}) {
  assertLibraryId(libraryId)
  const fromMs = parseFilterMs(from, 'from')
  const toMs = parseFilterMs(to, 'to')
  const max = normalizeLimit(limit, 10)
  const queryTokens = tokenizeSearch(query)
  if (queryTokens.size === 0) return { items: [], errors: [] }
  try {
    const dir = resolveLibraryDir(libraryId)
    if (!dir) return { items: [], errors: [] }
    return withFileLock(path.join(dir, 'manifest.json'), () => {
      const state = loadStateLocked(libraryId, Date.now(), dir)
      const errors = [...state.errors]
      const hits = []
      for (const segment of state.manifest.segments) {
        const parsed = readSegmentCached(dir, segment, libraryId)
        if (!parsed.ok) {
          if (!parsed.missing) errors.push({ file: segment.file, reason: parsed.reason })
          continue
        }
        for (const record of parsed.records) {
          if (record.hidden === true) continue
          if (scopeContext !== null && scopeContext !== undefined && !contextVisible(record.context, scopeContext)) continue
          const atMs = Date.parse(record.at)
          if (fromMs !== null && atMs < fromMs) continue
          if (toMs !== null && atMs > toMs) continue
          const documentTokens = tokenizeSearch(record.text)
          let score = 0
          for (const token of queryTokens) if (documentTokens.has(token)) score += 1
          if (score <= 0) continue
          hits.push({ record, score, atMs })
        }
      }
      hits.sort((a, b) => b.score - a.score || b.atMs - a.atMs
        || (a.record.ev < b.record.ev ? -1 : a.record.ev > b.record.ev ? 1 : 0))
      const items = hits.slice(0, max).map(({ record, score }) => ({
        ev: record.ev,
        at: record.at,
        sessionId: record.sessionId,
        speakerId: record.speakerId,
        role: record.role,
        text: buildSnippet(record.text, queryTokens),
        score,
      }))
      return { items, errors }
    })
  } catch (error) {
    throw wrapEvidenceError(error, 'EVIDENCE_READ_FAILED', `cannot search evidence in ${libraryId}`)
  }
}

/** 仅读取 manifest；文件不存在、损坏或形状非法时返回 null。不创建任何文件、不修复。 */
export function getEvidenceManifest(libraryId) {
  if (!isSafeId(libraryId)) return null
  let dir
  try { dir = resolveLibraryDir(libraryId) } catch (error) {
    warn(`evidence manifest read skipped for ${libraryId}: ${error?.message || error}`)
    return null
  }
  if (!dir) return null
  const stored = readJsonStrict(path.join(dir, 'manifest.json'))
  if (!stored.ok || !validManifest(stored.value, libraryId)) return null
  return stored.value
}

/**
 * 扫描该库全部 `<YYYY-MM>*.jsonl` 段重建 manifest。有坏行/非法记录的整段隔离后跳过，
 * 其余有效段保留并写入 manifest；单个坏段不会让重建抛错。缺失文件不会被隔离。
 * 返回 { manifest, errors:[{file, reason}], quarantined:[{file, dest, reason}] }。
 */
export function rebuildEvidenceManifest(libraryId, { now = Date.now() } = {}) {
  assertLibraryId(libraryId)
  const nowMs = parseNowMs(now)
  try {
    const dir = resolveLibraryDir(libraryId, { create: true })
    return withFileLock(path.join(dir, 'manifest.json'), () => {
      const state = rebuildLocked(libraryId, nowMs, dir)
      return { manifest: state.manifest, errors: state.errors, quarantined: state.quarantined }
    })
  } catch (error) {
    throw wrapEvidenceError(error, 'EVIDENCE_WRITE_FAILED', `cannot rebuild evidence manifest for ${libraryId}`)
  }
}

function pruneLibraryLocked(libraryId, { nowMs, cutoffMs, result, dir: trustedDir }) {
  const dir = trustedDir
  if (!fs.existsSync(dir)) return
  const state = loadStateLocked(libraryId, nowMs, dir)
  for (const error of state.errors) result.errors.push({ libraryId, ...error })
  const kept = []
  let dirty = false
  for (const segment of state.manifest.segments) {
    const abs = path.join(dir, segment.file)
    let stat
    try {
      stat = fs.lstatSync(abs)
      if (!stat.isFile() || stat.isSymbolicLink()) throw Object.assign(new Error('segment is not a regular file'), { code: 'EVIDENCE_UNSAFE_SEGMENT' })
      const real = fs.realpathSync.native(abs)
      if (!strictDescendant(real, fs.realpathSync.native(dir))) throw Object.assign(new Error('segment escaped its evidence directory'), { code: 'EVIDENCE_UNSAFE_SEGMENT' })
    } catch (error) {
      if (error?.code === 'ENOENT') {
        // 段文件已不存在：不隔离、不计入 removed，只把它从 manifest 里对账掉。
        dirty = true
        continue
      }
      result.errors.push({ libraryId, file: segment.file, reason: `stat failed: ${error?.code || error?.message || error}` })
      kept.push(segment)
      continue
    }
    const endMs = Number.isFinite(Date.parse(segment.end)) ? Date.parse(segment.end) : stat.mtimeMs
    if (endMs < cutoffMs) {
      try {
        fs.unlinkSync(abs)
        result.removed.push(segment.file)
        result.bytes += stat.size
        dirty = true
      } catch (error) {
        if (error?.code === 'ENOENT') {
          dirty = true
          continue
        }
        result.errors.push({ libraryId, file: segment.file, reason: `delete failed: ${error?.code || error?.message || error}` })
        kept.push(segment)
      }
    } else {
      kept.push(segment)
    }
  }
  if (!dirty) return
  const manifest = {
    formatVersion: EVIDENCE_FORMAT_VERSION,
    libraryId,
    updatedAt: new Date(nowMs).toISOString(),
    segments: kept,
  }
  writeJson(path.join(dir, 'manifest.json'), manifest)
  cacheSet(libraryId, null)
}

/**
 * 证据保留期清理：只删除「整段」end（缺失时用文件 mtime）早于 cutoff 的段。
 * retentionDays===0、非法、非正数、非有限值均 no-op。libraryId=null 时遍历 evidence
 * 目录下所有安全命名的库目录。返回 { removed:[file...], bytes, errors:[] }。
 */
export function pruneEvidence({ libraryId = null, retentionDays = 180, now = Date.now() } = {}) {
  const result = { removed: [], bytes: 0, errors: [] }
  if (typeof retentionDays !== 'number' || !Number.isFinite(retentionDays) || retentionDays <= 0) return result
  const nowMs = parseNowMs(now)
  const cutoffMs = nowMs - retentionDays * DAY_MS
  const root = trustedDirectory(evidenceDir(), path.dirname(path.resolve(evidenceDir())))
  if (!root) {
    if (fs.existsSync(evidenceDir())) result.errors.push({ libraryId: null, reason: 'evidence root is redirected or not a real directory' })
    return result
  }
  let libraries
  if (libraryId !== null && libraryId !== undefined) {
    libraries = [assertLibraryId(libraryId)]
  } else {
    let entries
    try {
      entries = fs.readdirSync(root.path, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return result
      throw evidenceError('EVIDENCE_READ_FAILED', `cannot scan evidence directory: ${error?.message || error}`, error)
    }
    libraries = entries
      .filter(entry => entry.isDirectory() && isSafeId(entry.name))
      .map(entry => entry.name)
      .sort()
  }
  for (const library of libraries) {
    const candidate = trustedDirectory(evidenceDir(library), root.real)
    if (!candidate) {
      if (fs.existsSync(evidenceDir(library))) {
        result.errors.push({ libraryId: library, reason: 'evidence library directory is redirected or not a real directory' })
      }
      continue
    }
    const dir = candidate.real
    try {
      withFileLock(path.join(dir, 'manifest.json'), () => {
        pruneLibraryLocked(library, { nowMs, cutoffMs, result, dir })
      })
    } catch (error) {
      result.errors.push({ libraryId: library, reason: `${error?.code || 'ERROR'}: ${error?.message || error}` })
    }
  }
  return result
}

/** 从 manifest 汇总该库的段数、记录数、字节数；manifest 不存在时为 0。不创建文件。 */
export function evidenceStats(libraryId) {
  const manifest = getEvidenceManifest(libraryId)
  if (!manifest) return { segments: 0, records: 0, bytes: 0 }
  let records = 0
  let bytes = 0
  for (const segment of manifest.segments) {
    records += segment.count
    bytes += segment.bytes
  }
  return { segments: manifest.segments.length, records, bytes }
}
