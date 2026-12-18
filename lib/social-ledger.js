import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { socialLedgerPath, indexDir, isSafeId, readJsonStrict, writeJson, withFileLock } from './paths.js'
import { normalizeMemoryContext } from './context.js'

// 在场与告知账本（Advisory Social Ledger）。
//
// 设计边界：
// - 这里只记录**事件派生的数据**（谁在场、这条记忆被告知给了谁），不提供“模型声称自己知道/说过”的写入接口。
// - 账本只作提示（advisory）：调用方仍必须走硬鉴权（context/knownBy/visibility/disclosure）。
// - 软模块永不向聊天主链路抛错：参数非法、存储损坏、锁忙都折成 {ok:false,error,...} 返回。
// - 损坏文件只读禁用，不隔离、不覆盖、不修复；`readJson` 会自动改名隔离，所以这里刻意直接用 `readJsonStrict`。
// - 作用域隔离采用**边界四元组精确相等**：channelId/characterId/worldId/branchId 四个键缺失等价于空串，
//   只有规范化后四元组完全一致才可互读；宽会话读不到窄记录，窄会话也读不到宽记录。
// - 不做模块级缓存，每次调用都读盘；外部修复文件后无需清缓存即可恢复。
// - 每个列表写入时自动丢弃超过保留期（默认 90 天，可由 settings.socialLedgerRetentionDays 覆盖）的旧条目，
//   并按 at 取最新 5000 条守住硬上限；超出保留期的新事件直接拒绝（outside-retention-window）。

export const SOCIAL_LEDGER_VERSION = 1
export const SOCIAL_LEDGER_MAX_ENTRIES = 5000
export const SOCIAL_LEDGER_DEFAULT_RETENTION_DAYS = 90
export const SOCIAL_LEDGER_DEFAULT_PRESENCE_WINDOW_MS = 24 * 60 * 60 * 1000

const DAY_MS = 86_400_000
const SCOPE_KEYS = ['channelId', 'characterId', 'worldId', 'branchId']
const PRESENCE_BASES = new Set(['event-metadata', 'inbound-batch'])
const DISCLOSURE_KINDS = new Set(['assistant-said', 'manual-confirm'])
const LIST_KINDS = new Set(['all', 'presence', 'disclosure'])
const CONTROL_RE = /[\u0000-\u001f\u007f]/
// 只接受 ISO 日期/时间（时间可带 Z、时区偏移或省略时区）；下列校验同时拒绝 2 月 30 日这类会被
// Date.parse 自动进位的“语法像 ISO”的字符串。
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:Z|([+-])(\d{2}):?(\d{2}))?)?$/
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
const MAX_ACTORS = 30
const MAX_ACTOR_CHARS = 128
const MAX_SOURCE_EVENT_CHARS = 200
const MAX_REF_ID_CHARS = 200
const MAX_STORED_ID_CHARS = 128

function isRecordObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function compareAscending(a, b) {
  return Date.parse(a.at) - Date.parse(b.at) || compareText(a.id, b.id)
}

function compareNewestFirst(a, b) {
  return Date.parse(b.at) - Date.parse(a.at) || compareText(b.id, a.id)
}

function daysInMonth(year, month) {
  if (month === 2) return 28 + ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 1 : 0)
  return MONTH_DAYS[month - 1]
}

function isValidIsoText(value) {
  if (typeof value !== 'string') return false
  const match = ISO_RE.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return false
  if (match[4] !== undefined) {
    if (Number(match[4]) > 23 || Number(match[5]) > 59) return false
    if (match[6] !== undefined && Number(match[6]) > 59) return false
    if (match[8] !== undefined && (Number(match[9]) > 23 || Number(match[10]) > 59)) return false
  }
  return Number.isFinite(Date.parse(value))
}

// `now` 选项可接受毫秒数、Date 或 ISO 字符串；无效返回 null。
function epochOf(value) {
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (isValidIsoText(value)) {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

// 事件 at 只接受 ISO 字符串，避免把随意数字/相对时间写进账本。
function atEpoch(value) {
  return isValidIsoText(value) ? Date.parse(value) : null
}

function clockMs(value) {
  if (value === undefined) return Date.now()
  return epochOf(value)
}

function cleanText(value, maxChars) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || text.length > maxChars || CONTROL_RE.test(text)) return null
  return text
}

function optionalRefId(value) {
  if (value === undefined || value === null) return { ok: true, value: null }
  if (typeof value !== 'string') return { ok: false }
  const text = value.trim()
  if (!text) return { ok: true, value: null }
  if (text.length > MAX_REF_ID_CHARS || CONTROL_RE.test(text)) return { ok: false }
  return { ok: true, value: text }
}

function identityList(value) {
  if (!Array.isArray(value) || value.length === 0) return { ok: false }
  const unique = new Set()
  for (const item of value) {
    const text = cleanText(item, MAX_ACTOR_CHARS)
    if (!text) return { ok: false }
    unique.add(text)
  }
  if (unique.size === 0 || unique.size > MAX_ACTORS) return { ok: false }
  return { ok: true, items: [...unique].sort(compareText) }
}

function pickScope(normalized) {
  const scope = {}
  for (const key of SCOPE_KEYS) {
    if (typeof normalized?.[key] === 'string' && normalized[key] !== '') scope[key] = normalized[key]
  }
  return scope
}

// 内部严格归一化：非法作用域返回 {ok:false}，由写入/查询接口折成错误或空结果。
function parseScope(value) {
  if (value === undefined || value === null) return { ok: true, scope: {} }
  if (!isRecordObject(value)) return { ok: false }
  const picked = {}
  for (const key of SCOPE_KEYS) {
    if (value[key] !== undefined) picked[key] = value[key]
  }
  try {
    return { ok: true, scope: pickScope(normalizeMemoryContext(picked)) }
  } catch {
    return { ok: false }
  }
}

function canonicalScope(scope) {
  return SCOPE_KEYS.map(key => scope?.[key] || '')
}

function scopeKeyEquals(a, b) {
  return SCOPE_KEYS.every(key => (a?.[key] || '') === (b?.[key] || ''))
}

/**
 * 从上下文里只抽取四个边界键，去掉空值并复用 context.js 的归一化规则。
 * 作为软辅助函数不抛错：非法/缺失上下文返回 {}（只能匹配空作用域，不会读到窄记录）。
 */
export function scopeOf(context) {
  if (!isRecordObject(context)) return {}
  const picked = {}
  for (const key of SCOPE_KEYS) {
    if (context[key] !== undefined) picked[key] = context[key]
  }
  try {
    return pickScope(normalizeMemoryContext(picked))
  } catch {
    return {}
  }
}

/**
 * 作用域兼容判定：仅当 recordScope 与 queryScope 的四个边界键完全相等（缺失 == ''）时为 true。
 *
 * 上下文隔离（宽会话不能读窄记录）：
 * - 窄记录 {channelId:c, characterId:x} 对宽查询 {characterId:x} 返回 false；
 * - 任一键不同（channel/character/world/branch）返回 false；
 * - 宽记录 {} 对窄查询 {channelId:c} 也返回 false——不做“通配继承”，避免跨会话误读。
 */
export function scopeCovers(recordScope, queryScope) {
  const a = parseScope(recordScope)
  const b = parseScope(queryScope)
  if (!a.ok || !b.ok) return false
  return scopeKeyEquals(a.scope, b.scope)
}

export function socialLedgerEnabled(settings) {
  return settings?.socialLedgerEnabled !== false
}

function retentionDaysOf(settings) {
  if (isRecordObject(settings) && typeof settings.socialLedgerRetentionDays === 'number' && Number.isFinite(settings.socialLedgerRetentionDays)) {
    return settings.socialLedgerRetentionDays
  }
  return SOCIAL_LEDGER_DEFAULT_RETENTION_DAYS
}

function deterministicId(prefix, parts) {
  const digest = crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)
  return `${prefix}-${digest}`
}

function recordFailure(error, extra = {}) {
  return { ok: false, id: null, duplicate: false, error, ...extra }
}

function storageErrorOf(error) {
  return error?.code === 'DSH_MEMU_STORE_BUSY' ? 'store-busy' : 'storage-error'
}

// ---- 账本结构校验 ----------------------------------------------------------

function validAtString(value) {
  return isValidIsoText(value)
}

function validStoredText(value, maxChars) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxChars && value.trim().length > 0 && !CONTROL_RE.test(value)
}

function validStoredScope(scope) {
  if (!isRecordObject(scope)) return false
  for (const [key, value] of Object.entries(scope)) {
    if (!SCOPE_KEYS.includes(key)) return false
    if (!validStoredText(value, MAX_ACTOR_CHARS)) return false
  }
  return true
}

function validStoredStringList(list) {
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_ACTORS) return false
  return list.every(item => validStoredText(item, MAX_ACTOR_CHARS))
}

function validStoredPresence(entry) {
  if (!isRecordObject(entry)) return false
  if (!validStoredText(entry.id, MAX_STORED_ID_CHARS)) return false
  if (!validAtString(entry.at)) return false
  if (!validStoredScope(entry.scopeKey)) return false
  if (!validStoredStringList(entry.actors)) return false
  if (!validStoredText(entry.sourceEventId, MAX_SOURCE_EVENT_CHARS)) return false
  return PRESENCE_BASES.has(entry.basis)
}

function validStoredDisclosure(entry) {
  if (!isRecordObject(entry)) return false
  if (!validStoredText(entry.id, MAX_STORED_ID_CHARS)) return false
  if (!validAtString(entry.at)) return false
  if (!validStoredScope(entry.scopeKey)) return false
  if (!validStoredStringList(entry.audience)) return false
  if (!validStoredText(entry.sourceEventId, MAX_SOURCE_EVENT_CHARS)) return false
  if (!DISCLOSURE_KINDS.has(entry.kind)) return false
  for (const key of ['memoryId', 'evidenceId']) {
    const value = entry[key]
    if (value === undefined || value === null) continue
    if (!validStoredText(value, MAX_REF_ID_CHARS)) return false
  }
  return true
}

function validateLedgerShape(value, libraryId) {
  if (!isRecordObject(value)) return { ok: false, error: 'invalid-ledger-shape' }
  if (value.version !== SOCIAL_LEDGER_VERSION) return { ok: false, error: 'unsupported-ledger-version' }
  if (value.libraryId !== libraryId) return { ok: false, error: 'library-id-mismatch' }
  if (!validAtString(value.updatedAt)) return { ok: false, error: 'invalid-ledger-shape' }
  if (!Array.isArray(value.presence) || !value.presence.every(validStoredPresence)) return { ok: false, error: 'invalid-ledger-shape' }
  if (!Array.isArray(value.disclosures) || !value.disclosures.every(validStoredDisclosure)) return { ok: false, error: 'invalid-ledger-shape' }
  return { ok: true }
}

function emptyLedger(libraryId) {
  return { version: SOCIAL_LEDGER_VERSION, libraryId, updatedAt: null, presence: [], disclosures: [] }
}

// 只读加载。损坏/结构非法/IO 错误一律 disabled:true，绝不改名、隔离或覆盖原文件。
function loadLedger(libraryId) {
  if (!isSafeId(libraryId)) return { ok: false, disabled: false, error: 'invalid-library-id' }
  const file = socialLedgerPath(libraryId)
  let read
  try {
    read = readJsonStrict(file)
  } catch {
    return { ok: false, disabled: true, error: 'read-failed:IO', file }
  }
  if (!read.ok) {
    if (read.missing) return { ok: true, exists: false, file, ledger: emptyLedger(libraryId) }
    if (read.kind === 'corrupt') return { ok: false, disabled: true, corrupt: true, error: 'corrupt-json', file }
    return { ok: false, disabled: true, error: `read-failed:${read.error?.code || 'IO'}`, file }
  }
  const checked = validateLedgerShape(read.value, libraryId)
  if (!checked.ok) return { ok: false, disabled: true, corrupt: true, error: checked.error, file }
  return { ok: true, exists: true, file, ledger: read.value }
}

/**
 * 账本健康状态；不修改任何字节。缺失文件视为健康空账本，不创建。
 */
export function ledgerHealth(libraryId) {
  let file = null
  try {
    if (!isSafeId(libraryId)) return { ok: false, corrupt: false, error: 'invalid-library-id' }
    file = socialLedgerPath(libraryId)
    const read = readJsonStrict(file)
    if (!read.ok) {
      if (read.missing) return { ok: true, corrupt: false, exists: false, path: file }
      if (read.kind === 'corrupt') return { ok: false, corrupt: true, exists: true, error: 'corrupt-json', path: file }
      return { ok: false, corrupt: false, error: `read-failed:${read.error?.code || 'IO'}`, path: file }
    }
    const checked = validateLedgerShape(read.value, libraryId)
    if (!checked.ok) return { ok: false, corrupt: true, exists: true, error: checked.error, path: file }
    return {
      ok: true, corrupt: false, exists: true, path: file,
      presence: read.value.presence.length, disclosures: read.value.disclosures.length, updatedAt: read.value.updatedAt,
    }
  } catch {
    return file ? { ok: false, corrupt: false, error: 'health-check-failed', path: file } : { ok: false, corrupt: false, error: 'health-check-failed' }
  }
}

// 写入时同步丢弃过期条目并保留最新 max 条；排序固定按 at 升序、同刻按 id 升序。
function boundList(existing, record, cutoffMs) {
  const kept = []
  for (const item of existing) {
    if (cutoffMs === null || Date.parse(item.at) >= cutoffMs) kept.push(item)
  }
  kept.push(record)
  kept.sort(compareAscending)
  return kept.length > SOCIAL_LEDGER_MAX_ENTRIES ? kept.slice(-SOCIAL_LEDGER_MAX_ENTRIES) : kept
}

function pruneList(list, cutoffMs, maxEntries) {
  let kept = list.filter(item => Date.parse(item.at) >= cutoffMs)
  kept.sort(compareAscending)
  if (kept.length > maxEntries) kept = kept.slice(-maxEntries)
  return kept
}

// ---- 写入 API --------------------------------------------------------------

/**
 * 记录一次在场快照（只接受事件元数据派生的 actors / sourceEventId）。
 * 同一事件重放会得到相同的确定性 id，返回 duplicate:true 且不重复落盘。
 */
export function recordPresence(input = {}) {
  try {
    if (!isRecordObject(input)) return recordFailure('invalid-input')
    const libraryId = input.libraryId
    if (!isSafeId(libraryId)) return recordFailure('invalid-library-id')
    if (!socialLedgerEnabled(input.settings)) return recordFailure('disabled', { disabled: true })
    const sourceEventId = cleanText(input.sourceEventId, MAX_SOURCE_EVENT_CHARS)
    if (!sourceEventId) return recordFailure('invalid-source-event-id')
    const basis = input.basis === undefined ? 'event-metadata' : input.basis
    if (!PRESENCE_BASES.has(basis)) return recordFailure('invalid-basis')
    const scope = parseScope(input.scopeKey)
    if (!scope.ok) return recordFailure('invalid-scope')
    const actors = identityList(input.actors)
    if (!actors.ok) return recordFailure('invalid-actors')
    const nowMs = clockMs(input.now)
    if (nowMs === null) return recordFailure('invalid-now')
    const atMs = input.at === undefined ? nowMs : atEpoch(input.at)
    if (atMs === null) return recordFailure('invalid-at')

    const record = {
      id: deterministicId('p', ['presence', libraryId, sourceEventId, canonicalScope(scope.scope), actors.items, basis]),
      at: new Date(atMs).toISOString(),
      scopeKey: scope.scope,
      actors: actors.items,
      sourceEventId,
      basis,
    }
    const retentionDays = retentionDaysOf(input.settings)
    const cutoffMs = retentionDays > 0 ? nowMs - retentionDays * DAY_MS : null
    const file = socialLedgerPath(libraryId)
    const outcome = withFileLock(file, () => {
      const loaded = loadLedger(libraryId)
      if (!loaded.ok) return { ok: false, error: loaded.error, ...(loaded.disabled ? { disabled: true } : {}) }
      if (loaded.ledger.presence.some(item => item.id === record.id)) return { ok: true, id: record.id, duplicate: true }
      if (cutoffMs !== null && atMs < cutoffMs) return { ok: false, error: 'outside-retention-window' }
      const nextPresence = boundList(loaded.ledger.presence, record, cutoffMs)
      const nextLedger = {
        ...loaded.ledger,
        version: SOCIAL_LEDGER_VERSION,
        libraryId,
        updatedAt: new Date(nowMs).toISOString(),
        presence: nextPresence,
        disclosures: loaded.ledger.disclosures,
      }
      writeJson(loaded.file, nextLedger)
      return { ok: true, id: record.id, duplicate: false }
    })
    if (outcome?.ok) return { ok: true, id: outcome.id, duplicate: Boolean(outcome.duplicate) }
    return recordFailure(outcome?.error || 'storage-error', outcome?.disabled ? { disabled: true } : {})
  } catch (error) {
    return recordFailure(storageErrorOf(error))
  }
}

/**
 * 记录一次告知（事件派生 + 人工确认）。这是告知账本的唯一写入口之一，
 * 不接受“模型自己声称知道”之类的 claim；kind 仅允许 assistant-said / manual-confirm。
 */
export function recordDisclosure(input = {}) {
  try {
    if (!isRecordObject(input)) return recordFailure('invalid-input')
    const libraryId = input.libraryId
    if (!isSafeId(libraryId)) return recordFailure('invalid-library-id')
    if (!socialLedgerEnabled(input.settings)) return recordFailure('disabled', { disabled: true })
    const sourceEventId = cleanText(input.sourceEventId, MAX_SOURCE_EVENT_CHARS)
    if (!sourceEventId) return recordFailure('invalid-source-event-id')
    const kind = input.kind === undefined ? 'assistant-said' : input.kind
    if (!DISCLOSURE_KINDS.has(kind)) return recordFailure('invalid-kind')
    const scope = parseScope(input.scopeKey)
    if (!scope.ok) return recordFailure('invalid-scope')
    const audience = identityList(input.audience)
    if (!audience.ok) return recordFailure('invalid-audience')
    const memoryId = optionalRefId(input.memoryId)
    if (!memoryId.ok) return recordFailure('invalid-memory-id')
    const evidenceId = optionalRefId(input.evidenceId)
    if (!evidenceId.ok) return recordFailure('invalid-evidence-id')
    const nowMs = clockMs(input.now)
    if (nowMs === null) return recordFailure('invalid-now')
    const atMs = input.at === undefined ? nowMs : atEpoch(input.at)
    if (atMs === null) return recordFailure('invalid-at')

    const record = {
      id: deterministicId('d', ['disclosure', libraryId, sourceEventId, canonicalScope(scope.scope), audience.items, kind, memoryId.value, evidenceId.value]),
      at: new Date(atMs).toISOString(),
      memoryId: memoryId.value,
      evidenceId: evidenceId.value,
      audience: audience.items,
      scopeKey: scope.scope,
      sourceEventId,
      kind,
    }
    const retentionDays = retentionDaysOf(input.settings)
    const cutoffMs = retentionDays > 0 ? nowMs - retentionDays * DAY_MS : null
    const file = socialLedgerPath(libraryId)
    const outcome = withFileLock(file, () => {
      const loaded = loadLedger(libraryId)
      if (!loaded.ok) return { ok: false, error: loaded.error, ...(loaded.disabled ? { disabled: true } : {}) }
      if (loaded.ledger.disclosures.some(item => item.id === record.id)) return { ok: true, id: record.id, duplicate: true }
      if (cutoffMs !== null && atMs < cutoffMs) return { ok: false, error: 'outside-retention-window' }
      const nextDisclosures = boundList(loaded.ledger.disclosures, record, cutoffMs)
      const nextLedger = {
        ...loaded.ledger,
        version: SOCIAL_LEDGER_VERSION,
        libraryId,
        updatedAt: new Date(nowMs).toISOString(),
        presence: loaded.ledger.presence,
        disclosures: nextDisclosures,
      }
      writeJson(loaded.file, nextLedger)
      return { ok: true, id: record.id, duplicate: false }
    })
    if (outcome?.ok) return { ok: true, id: outcome.id, duplicate: Boolean(outcome.duplicate) }
    return recordFailure(outcome?.error || 'storage-error', outcome?.disabled ? { disabled: true } : {})
  } catch (error) {
    return recordFailure(storageErrorOf(error))
  }
}

// ---- 读取 API --------------------------------------------------------------

/**
 * 取目标时刻之前（含）最近的一次同作用域在场快照；默认只回看 24 小时。
 * 支持 {windowMs} 或 {withinMs}；无匹配、作用域不精确一致、账本损坏或参数非法时返回 null。
 */
export function presenceAt(libraryId, scopeKey, at, options = {}) {
  try {
    if (!isSafeId(libraryId)) return null
    const scope = parseScope(scopeKey)
    if (!scope.ok) return null
    const targetMs = epochOf(at)
    if (targetMs === null) return null
    const opts = isRecordObject(options) ? options : {}
    const rawWindow = opts.windowMs !== undefined ? opts.windowMs : opts.withinMs
    const windowMs = rawWindow === undefined ? SOCIAL_LEDGER_DEFAULT_PRESENCE_WINDOW_MS : Number(rawWindow)
    if (!Number.isFinite(windowMs) || windowMs < 0) return null
    const loaded = loadLedger(libraryId)
    if (!loaded.ok || !loaded.exists) return null
    let best = null
    let bestMs = -Infinity
    for (const record of loaded.ledger.presence) {
      if (!scopeKeyEquals(record.scopeKey, scope.scope)) continue
      const ms = Date.parse(record.at)
      if (ms > targetMs || targetMs - ms > windowMs) continue
      if (ms > bestMs || (ms === bestMs && (!best || compareText(record.id, best.id) > 0))) {
        best = record
        bestMs = ms
      }
    }
    return best
  } catch {
    return null
  }
}

/**
 * 同作用域在场记录（按 at 升序），可按 before/after（含边界）过滤；仅作调试/对照用。
 * 损坏账本返回 []；需要区分损坏请调用 ledgerHealth 或 listSocialLedger。
 */
export function presenceRecords(libraryId, scopeKey, options = {}) {
  try {
    if (!isSafeId(libraryId)) return []
    const scope = parseScope(scopeKey)
    if (!scope.ok) return []
    const opts = isRecordObject(options) ? options : {}
    let beforeMs = null
    let afterMs = null
    if (opts.before !== undefined && opts.before !== null) {
      beforeMs = epochOf(opts.before)
      if (beforeMs === null) return []
    }
    if (opts.after !== undefined && opts.after !== null) {
      afterMs = epochOf(opts.after)
      if (afterMs === null) return []
    }
    const loaded = loadLedger(libraryId)
    if (!loaded.ok || !loaded.exists) return []
    return loaded.ledger.presence
      .filter(record => {
        if (!scopeKeyEquals(record.scopeKey, scope.scope)) return false
        const ms = Date.parse(record.at)
        if (beforeMs !== null && ms > beforeMs) return false
        if (afterMs !== null && ms < afterMs) return false
        return true
      })
      .slice()
      .sort(compareAscending)
  } catch {
    return []
  }
}

/**
 * 咨询式“谁可能知道这条记忆”：同作用域 presence.actors 与同作用域且同 memoryId 的
 * disclosure.audience 的并集。可选 at 只计入 at <= 目标的记录。
 *
 * 重要：结果仅作提示，不能替代硬鉴权；调用方仍必须应用 context/knownBy/visibility/disclosure。
 * 作用域按边界四元组精确相等；不会把其它作用域或其它 memoryId 的受众混进来。
 */
export function knownTo(libraryId, memoryId, scopeKey, options = {}) {
  const empty = { actors: [], fromPresence: [], fromDisclosure: [], sources: [] }
  try {
    if (!isSafeId(libraryId)) return { ...empty, error: 'invalid-library-id' }
    const mid = cleanText(memoryId, MAX_REF_ID_CHARS)
    if (!mid) return { ...empty, error: 'invalid-memory-id' }
    const scope = parseScope(scopeKey)
    if (!scope.ok) return { ...empty, error: 'invalid-scope' }
    const opts = isRecordObject(options) ? options : {}
    let atMs = null
    if (opts.at !== undefined && opts.at !== null) {
      atMs = epochOf(opts.at)
      if (atMs === null) return { ...empty, error: 'invalid-at' }
    }
    const loaded = loadLedger(libraryId)
    if (!loaded.ok) return { ...empty, error: loaded.error, ...(loaded.disabled ? { disabled: true } : {}) }
    if (!loaded.exists) return empty

    const fromPresence = new Set()
    const fromDisclosure = new Set()
    const sources = []
    for (const record of loaded.ledger.presence) {
      if (!scopeKeyEquals(record.scopeKey, scope.scope)) continue
      if (atMs !== null && Date.parse(record.at) > atMs) continue
      for (const actor of record.actors) fromPresence.add(actor)
      sources.push({ type: 'presence', id: record.id, at: record.at })
    }
    for (const record of loaded.ledger.disclosures) {
      if (record.memoryId !== mid) continue
      if (!scopeKeyEquals(record.scopeKey, scope.scope)) continue
      if (atMs !== null && Date.parse(record.at) > atMs) continue
      for (const actor of record.audience) fromDisclosure.add(actor)
      sources.push({ type: 'disclosure', id: record.id, at: record.at })
    }
    const presenceActors = [...fromPresence].sort(compareText)
    const disclosureActors = [...fromDisclosure].sort(compareText)
    const actors = [...new Set([...presenceActors, ...disclosureActors])].sort(compareText)
    sources.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || compareText(a.type, b.type) || compareText(a.id, b.id))
    return { actors, fromPresence: presenceActors, fromDisclosure: disclosureActors, sources }
  } catch {
    return { ...empty, error: 'storage-error' }
  }
}

/**
 * 跨作用域查询某个角色的活动时间线（给“今天在别处聊过”之类的提示用）：
 * 只返回 {at, kind}（kind 为 presence / disclosure），绝不带 channelId/worldId/branchId/speaker/来源 id。
 * 匹配条件：scope.characterId === characterId，或该角色出现在 actors/audience 中。
 */
export function activityForCharacter(libraryId, characterId, options = {}) {
  const empty = { lastAt: null, records: [] }
  try {
    if (!isSafeId(libraryId)) return { ...empty, error: 'invalid-library-id' }
    if (typeof characterId !== 'string' || !characterId.trim()) return empty
    const cid = characterId.trim()
    if (cid.length > MAX_ACTOR_CHARS || CONTROL_RE.test(cid)) return { ...empty, error: 'invalid-character-id' }
    const opts = isRecordObject(options) ? options : {}
    let beforeMs = null
    let afterMs = null
    if (opts.before !== undefined && opts.before !== null) {
      beforeMs = epochOf(opts.before)
      if (beforeMs === null) return { ...empty, error: 'invalid-before' }
    }
    if (opts.after !== undefined && opts.after !== null) {
      afterMs = epochOf(opts.after)
      if (afterMs === null) return { ...empty, error: 'invalid-after' }
    }
    const loaded = loadLedger(libraryId)
    if (!loaded.ok) return { ...empty, error: loaded.error, ...(loaded.disabled ? { disabled: true } : {}) }
    if (!loaded.exists) return empty

    const inRange = ms => (beforeMs === null || ms <= beforeMs) && (afterMs === null || ms >= afterMs)
    const records = []
    for (const record of loaded.ledger.presence) {
      if (record.scopeKey?.characterId !== cid && !record.actors.includes(cid)) continue
      if (inRange(Date.parse(record.at))) records.push({ at: record.at, kind: 'presence' })
    }
    for (const record of loaded.ledger.disclosures) {
      if (record.scopeKey?.characterId !== cid && !record.audience.includes(cid)) continue
      if (inRange(Date.parse(record.at))) records.push({ at: record.at, kind: 'disclosure' })
    }
    records.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || compareText(a.kind, b.kind))
    return { lastAt: records.length ? records[records.length - 1].at : null, records }
  } catch {
    return { ...empty, error: 'storage-error' }
  }
}

/**
 * 只读分页列表：按 at 降序（新→旧），presence 与 disclosures 各自独立分页（同 offset/limit）。
 * 传入 scopeKey 时只返回规范化后四元组完全相等的记录；totals 也是过滤后的总数。
 */
export function listSocialLedger(libraryId, options = {}) {
  const empty = { presence: [], disclosures: [], totalPresence: 0, totalDisclosure: 0 }
  try {
    if (!isSafeId(libraryId)) return { ...empty, error: 'invalid-library-id' }
    const opts = isRecordObject(options) ? options : {}
    const kind = opts.kind === undefined ? 'all' : opts.kind
    if (!LIST_KINDS.has(kind)) return { ...empty, error: 'invalid-kind' }
    let scopeFilter = null
    if (opts.scopeKey !== undefined && opts.scopeKey !== null) {
      const scope = parseScope(opts.scopeKey)
      if (!scope.ok) return { ...empty, error: 'invalid-scope' }
      scopeFilter = scope.scope
    }
    let limit = Number(opts.limit)
    if (opts.limit === undefined || !Number.isFinite(limit)) limit = 100
    limit = Math.min(SOCIAL_LEDGER_MAX_ENTRIES, Math.max(0, Math.floor(limit)))
    let offset = Number(opts.offset)
    if (opts.offset === undefined || !Number.isFinite(offset) || offset < 0) offset = 0
    offset = Math.floor(offset)

    const loaded = loadLedger(libraryId)
    if (!loaded.ok) return { ...empty, error: loaded.error, ...(loaded.disabled ? { disabled: true } : {}) }
    if (!loaded.exists) return empty
    const matches = scopeFilter ? record => scopeKeyEquals(record.scopeKey, scopeFilter) : () => true
    const allPresence = loaded.ledger.presence.filter(matches).slice().sort(compareNewestFirst)
    const allDisclosures = loaded.ledger.disclosures.filter(matches).slice().sort(compareNewestFirst)
    return {
      presence: kind === 'disclosure' ? [] : allPresence.slice(offset, offset + limit),
      disclosures: kind === 'presence' ? [] : allDisclosures.slice(offset, offset + limit),
      totalPresence: allPresence.length,
      totalDisclosure: allDisclosures.length,
    }
  } catch {
    return { ...empty, error: 'storage-error' }
  }
}

// ---- 人工管理与清理 --------------------------------------------------------

/**
 * 删除单条记录。scopeKey 提供时必须与记录作用域完全一致（否则 scope-mismatch）；
 * actor 提供时还必须出现在该记录的 actors/audience 中（否则 actor-mismatch）。
 * removed 为布尔值：是否真的删掉了一条。
 */
export function deleteSocialRecord(libraryId, options = {}) {
  try {
    if (!isSafeId(libraryId)) return { ok: false, removed: false, error: 'invalid-library-id' }
    if (!isRecordObject(options)) return { ok: false, removed: false, error: 'invalid-input' }
    const kind = options.kind
    if (kind !== 'presence' && kind !== 'disclosure') return { ok: false, removed: false, error: 'invalid-kind' }
    const id = cleanText(options.id, MAX_STORED_ID_CHARS)
    if (!id) return { ok: false, removed: false, error: 'invalid-id' }
    let scopeFilter = null
    if (options.scopeKey !== undefined && options.scopeKey !== null) {
      const scope = parseScope(options.scopeKey)
      if (!scope.ok) return { ok: false, removed: false, error: 'invalid-scope' }
      scopeFilter = scope.scope
    }
    let actor = null
    if (options.actor !== undefined && options.actor !== null) {
      actor = cleanText(options.actor, MAX_ACTOR_CHARS)
      if (!actor) return { ok: false, removed: false, error: 'invalid-actor' }
    }
    const file = socialLedgerPath(libraryId)
    return withFileLock(file, () => {
      const loaded = loadLedger(libraryId)
      if (!loaded.ok) return { ok: false, removed: false, error: loaded.error, ...(loaded.disabled ? { disabled: true } : {}) }
      if (!loaded.exists) return { ok: false, removed: false, error: 'not-found' }
      const listKey = kind === 'presence' ? 'presence' : 'disclosures'
      const list = loaded.ledger[listKey]
      const index = list.findIndex(record => record.id === id)
      if (index < 0) return { ok: false, removed: false, error: 'not-found' }
      const record = list[index]
      if (scopeFilter && !scopeKeyEquals(record.scopeKey, scopeFilter)) return { ok: false, removed: false, error: 'scope-mismatch' }
      if (actor) {
        const members = kind === 'presence' ? record.actors : record.audience
        if (!members.includes(actor)) return { ok: false, removed: false, error: 'actor-mismatch' }
      }
      const nextList = [...list.slice(0, index), ...list.slice(index + 1)]
      writeJson(loaded.file, { ...loaded.ledger, updatedAt: new Date().toISOString(), [listKey]: nextList })
      return { ok: true, removed: true }
    })
  } catch (error) {
    return { ok: false, removed: false, error: storageErrorOf(error) }
  }
}

function listLedgerLibraryIds() {
  try {
    const ids = []
    for (const name of fs.readdirSync(indexDir())) {
      const match = /^(.+)\.social\.json$/.exec(name)
      if (match && isSafeId(match[1]) && !ids.includes(match[1])) ids.push(match[1])
    }
    return ids.sort(compareText)
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

/**
 * 批量清理：删除 at 早于 now - retentionDays 天的条目，并对每个列表只保留最新 maxEntries 条。
 * - retentionDays <= 0：严格 no-op（不读不写，返回 noop:true）。
 * - maxEntries 强制夹在 [1, 5000]；每个列表各自计数，removed 为两类合计删除数。
 * - 损坏/不可读的账本跳过且原字节不动，其 libraryId 列入 disabled，并附 errors 详情。
 * - libraryId 为 null/缺省时扫描 indexDir 下全部 `*.social.json`；libraries 为实际检查到的账本数。
 */
export function pruneSocialLedger(options = {}) {
  const empty = { libraries: 0, removed: 0, disabled: [] }
  try {
    if (!isRecordObject(options)) return { ...empty, error: 'invalid-input' }
    const libraryId = options.libraryId === undefined ? null : options.libraryId
    if (libraryId !== null && !isSafeId(libraryId)) return { ...empty, error: 'invalid-library-id' }
    const rawRetention = options.retentionDays !== undefined ? options.retentionDays : retentionDaysOf(options.settings)
    const retentionDays = typeof rawRetention === 'number' && Number.isFinite(rawRetention) ? rawRetention : SOCIAL_LEDGER_DEFAULT_RETENTION_DAYS
    if (retentionDays <= 0) return { ...empty, noop: true }
    const nowMs = epochOf(options.now === undefined ? Date.now() : options.now)
    if (nowMs === null) return { ...empty, error: 'invalid-now' }
    const maxEntries = typeof options.maxEntries === 'number' && Number.isFinite(options.maxEntries)
      ? Math.max(1, Math.min(SOCIAL_LEDGER_MAX_ENTRIES, Math.floor(options.maxEntries)))
      : SOCIAL_LEDGER_MAX_ENTRIES
    const cutoffMs = nowMs - retentionDays * DAY_MS
    const ids = libraryId === null ? listLedgerLibraryIds() : [libraryId]
    let libraries = 0
    let removed = 0
    const disabled = []
    const errors = []

    for (const id of ids) {
      let outcome
      try {
        outcome = withFileLock(socialLedgerPath(id), () => {
          const loaded = loadLedger(id)
          if (!loaded.ok) return { disabled: true, error: loaded.error }
          if (!loaded.exists) return { missing: true }
          const nextPresence = pruneList(loaded.ledger.presence, cutoffMs, maxEntries)
          const nextDisclosures = pruneList(loaded.ledger.disclosures, cutoffMs, maxEntries)
          const delta = (loaded.ledger.presence.length - nextPresence.length) + (loaded.ledger.disclosures.length - nextDisclosures.length)
          if (delta === 0) return { existed: true, removed: 0 }
          writeJson(loaded.file, {
            ...loaded.ledger,
            updatedAt: new Date(nowMs).toISOString(),
            presence: nextPresence,
            disclosures: nextDisclosures,
          })
          return { existed: true, removed: delta }
        })
      } catch (error) {
        outcome = { failed: true, error: storageErrorOf(error) }
      }
      if (outcome?.existed || outcome?.disabled) libraries += 1
      if (outcome?.disabled || outcome?.failed) {
        disabled.push(id)
        errors.push({ libraryId: id, error: outcome.error || 'storage-error' })
      } else if (outcome?.existed) {
        removed += outcome.removed || 0
      }
    }
    return { libraries, removed, disabled, ...(errors.length ? { errors } : {}) }
  } catch (error) {
    return { ...empty, error: storageErrorOf(error) }
  }
}
