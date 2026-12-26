import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { dataDir, ensureDir, stamp, setLockEventSink } from './paths.js'
import { diagnosticText, diagnosticValue, diagnosticContext, diagnosticDetail, diagnosticError, diagnosticPolicy, diagnosticRuntime, diagnosticRef } from './diagnostic-context.js'

export { diagnosticRuntime } from './diagnostic-context.js'

// 诊断面（§15）：插件内部的失败从"只有一行 warn"变成一条可检索、可修复的记录。
//
// 刻意与 `logs/activity.jsonl` 分开：activity 是"记忆运行日志"（有 kind/ok/降级语义，
// 展示在 WebUI 日志页）；这里是故障、修复与技术观测档案，独立页面
// 展示、独立清理。manifest 摘要、运行时目录、死锁这类内部报错**不进**日志页——那条
// 通道已经够吵，而诊断需要的是"为什么坏、怎么修、能不能一键修"。
//
// 另一个刻意的取舍：诊断写入永远不抛错、不 warn（会递归），失败就静默放弃。诊断自己
// 坏掉不能连累记忆主路径。
const MAX_BYTES = 2 * 1024 * 1024
const RING_LIMIT = 100
const DEDUPE_WINDOW_MS = 60_000
const MAX_MESSAGE = 2000
const LEVELS = new Set(['error', 'warn', 'info'])
const REPAIRS = new Set(['release-stale-locks', 'resign-vector-profile', 'repoint-runtime-dir', 'reinstall-runtime', 'reinstall-model', 'rebuild-vector-index', 'reinstall-engine', 'merge-entity-fragments', 'repair-maintenance-journal'])
const SCOPES = new Set(['plugin', 'host', 'engine', 'vector', 'state', 'rpc', 'workers', 'store', 'storage', 'graph', 'repair', 'token-budget', 'environment'])
const technicalId = (value, fallback = null) => /^[A-Za-z0-9_.:/-]{1,100}$/.test(String(value || '')) ? String(value) : fallback
const errorCode = value => /^[A-Z][A-Z0-9_]{0,63}$/.test(String(value || '')) ? String(value) : 'MEMU_DIAGNOSTIC'
const retryInfo = (value, policy) => {
  const retryable = typeof value?.retryable === 'boolean' ? value.retryable : policy.retryable
  return { retryable, afterMs: !retryable ? null : Number.isFinite(value?.afterMs) && value.afterMs >= 0 ? Math.min(value.afterMs, 86400000) : policy.afterMs }
}
const persistedLabel = (key, value) => value == null ? null : diagnosticValue({ [key]: value })?.[key] || diagnosticRef(value)

export function diagnosticsDir() {
  return path.join(dataDir(), 'diagnostics')
}

function eventsFile() {
  return path.join(diagnosticsDir(), 'events.jsonl')
}

function rotatedFile() {
  return path.join(diagnosticsDir(), 'events.1.jsonl')
}

function ackFile() {
  return path.join(diagnosticsDir(), 'acknowledged.json')
}

// 进程内环形缓冲：最新在后。落盘是为了跨重启仍能回答"上次为什么坏"，内存是为了
// 页面轮询不必每次读盘。
let ring = []
let loaded = false
let bytesCache = null
const lastByKey = new Map()
const ack = new Map()
let ackLoaded = false
let persistenceFailure = null
let retentionPending = false

function keyOf(entry) {
  return [entry.scope, entry.code, entry.message].join('\u0000')
}

/** 稳定短哈希：确认状态按"同一类问题"记账，不按随机事件 id。 */
export function diagnosticKeyHash(entry) {
  return crypto.createHash('sha256').update([entry?.scope, entry?.code, entry?.message].join('\u0000')).digest('hex').slice(0, 16)
}

/** 只保留可 JSON 化、已脱敏、已限长的 detail。 */
export function shapeDetail(detail, code = null) {
  if (detail === undefined || detail === null) return null
  try {
    const pruned = diagnosticDetail(code, detail)
    return pruned && typeof pruned === 'object' ? pruned : { value: pruned }
  } catch {
    return null
  }
}

function storedDetail(detail, code) {
  if (code !== 'ENTITY_FRAGMENT_SUSPECTED' || !detail || typeof detail !== 'object' || Array.isArray(detail)) {
    return shapeDetail(detail, code)
  }
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined
  return shapeDetail({
    ...(count(detail.similar) !== undefined ? { similar: count(detail.similar) } : {}),
    ...(count(detail.libraries) !== undefined ? { libraries: count(detail.libraries) } : {}),
  }, code)
}

function normalize(input) {
  if (!input || typeof input !== 'object') return null
  let level = LEVELS.has(input.level) ? input.level : 'error'
  let scope = String(input.scope || 'plugin').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40) || 'plugin'
  if (!SCOPES.has(scope)) scope = 'plugin'
  let code = String(input.code || 'MEMU_DIAGNOSTIC').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 64) || 'MEMU_DIAGNOSTIC'
  const rawMessage = String(input.message ?? '').trim()
  if (code === 'MEMU_WARNING') {
    if (/host does not implement connection\.authorizeLibrary/i.test(rawMessage)) {
      level = 'info'
      code = 'HOST_AUTHORIZE_LIBRARY_ABSENT'
    } else if (/manifest metadata moved .*accepting the recorded profile/i.test(rawMessage)) {
      level = 'info'
      code = 'VECTOR_PROFILE_METADATA_DRIFT'
    } else if (/^consolidation freeze expired: .*retrying this window/i.test(rawMessage)) {
      level = 'info'
      code = 'CONSOLIDATION_RETRY_AFTER_COOLDOWN'
    } else {
      const observed = rawMessage.match(/\b(?:LOCAL_VECTOR|VECTOR|RT|MEMU|DSH_MEMU|ENGINE|RPC|HOST)_[A-Z0-9_]+\b/)
      if (observed) code = observed[0]
      if (/no (?:active vector generation|database)|no-database|未建库|首次使用/i.test(rawMessage)) {
        level = 'info'
        code = 'VECTOR_NOT_BUILT'
      }
    }
    scope = diagnosticPolicy(code, scope).layer
  }
  const message = input.source === 'warn-sink'
    ? diagnosticError({ message: rawMessage || code, code }).message
    : diagnosticText(rawMessage || code, MAX_MESSAGE)
  const policy = diagnosticPolicy(code, scope, level)
  const detail = storedDetail(input.detail, code)
  const context = diagnosticContext(code, input.context, detail) || {}
  for (const field of ['sessionId', 'libraryId']) if (input[field] != null) context[field.replace('Id', 'Ref')] = diagnosticRef(input[field])
  const runtime = diagnosticRuntime()
  const at = stamp()
  return {
    formatVersion: 1,
    id: crypto.randomUUID(),
    at,
    lastAt: at,
    level,
    scope,
    code,
    message,
    detail,
    hint: input.hint ? diagnosticText(input.hint, 1000) : null,
    repair: REPAIRS.has(input.repair) ? input.repair : null,
    manual: input.manual === true,
    // 启动弹窗只看 alert 条目：error 默认弹，warn 只有明确要求才弹（避免一开机就一屏）。
    alert: input.alert === undefined ? level === 'error' : input.alert === true,
    count: 1,
    source: technicalId(input.source),
    layer: policy.layer,
    operation: technicalId(input.operation, code === 'MEMU_TOKEN_BUDGET' ? 'accounting' : null),
    correlationId: input.correlationId ? diagnosticRef(input.correlationId) : null,
    context: Object.keys(context).length ? context : null,
    error: input.error ? diagnosticError(input.error) : null,
    retry: retryInfo(input.retry, policy.retry),
    action: input.action ? diagnosticText(input.action, 1000) : policy.action,
    versions: { host: runtime.host.version, plugin: runtime.plugin.version, pluginBuild: runtime.plugin.build || null, node: runtime.node.version },
  }
}

function fileBytes() {
  if (bytesCache !== null) return bytesCache
  try { bytesCache = fs.statSync(eventsFile()).size } catch { bytesCache = 0 }
  return bytesCache
}

function persistRing() {
  ensureDir(diagnosticsDir())
  const temporary = `${eventsFile()}.tmp-${process.pid}-${crypto.randomUUID()}`
  const text = ring.map(({ lastAtMs, ...entry }) => JSON.stringify(entry) + '\n').join('')
  try {
    fs.writeFileSync(temporary, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    fs.renameSync(temporary, eventsFile())
    bytesCache = Buffer.byteLength(text)
    // No rotated archive may retain events beyond the 100-record window.
    fs.rmSync(rotatedFile(), { force: true })
    retentionPending = false
    persistenceFailure = null
  } finally {
    try { fs.rmSync(temporary, { force: true }) } catch {}
  }
}

function trimRing() {
  ensureAckLoaded()
  let changed = false
  while (ring.length > RING_LIMIT) {
    const oldest = ring.shift()
    if (lastByKey.get(keyOf(oldest)) === oldest) lastByKey.delete(keyOf(oldest))
    const hash = diagnosticKeyHash(oldest)
    if (ack.has(hash)) {
      const remaining = Math.max(0, ack.get(hash) - oldest.count)
      if (remaining) ack.set(hash, remaining)
      else ack.delete(hash)
      changed = true
    }
  }
  return changed
}

/** Upgrade retention during plugin startup, never as a side effect of report reads. */
export function maintainDiagnosticRetention() {
  ensureLoaded()
  if (!retentionPending) return
  try { persistRing(); persistAck() } catch (error) { persistenceFailure = diagnosticError(error) }
}

function saveRing() {
  try { persistRing() } catch (error) {
    // Do not warn here: warn-sink itself writes diagnostics.
    persistenceFailure = diagnosticError(error)
  }
}

/**
 * 同一 (scope, code, message) 在 60 秒内合并；内存与原子磁盘快照均只留最近 100 条。
 */
export function recordDiagnostic(input) {
  try {
    ensureLoaded()
    const entry = normalize(input)
    if (!entry) return null
    const key = keyOf(entry)
    const nowMs = Date.now()
    const last = lastByKey.get(key)
    // MEMU_WARNING 与预算观测都按天合并：warn-sink 的消息被脱敏成同一个 hash，
    // 60 秒窗口一过就会另起一条，诊断页于是排满"同一句 × N"。按天合并后只累加 count。
    const windowMs = entry.code === 'MEMU_TOKEN_BUDGET' || entry.code === 'MEMU_WARNING'
      ? 24 * 60 * 60_000
      : DEDUPE_WINDOW_MS
    if (last && nowMs - last.lastAtMs < windowMs) {
      last.count += 1
      last.lastAt = entry.at
      last.lastAtMs = nowMs
      last.context = entry.context || last.context
      last.error = entry.error || last.error
      last.operation = entry.operation || last.operation
      last.correlationId = entry.correlationId || last.correlationId
      last.detail = entry.detail ?? last.detail
      last.hint = entry.hint || last.hint
      last.repair = entry.repair || last.repair
      last.manual = entry.manual || last.manual
      last.source = entry.source || last.source
      last.alert = last.alert || entry.alert
      last.versions = entry.versions
      last.retry = entry.retry
      last.action = entry.action
      ring.splice(ring.indexOf(last), 1)
      ring.push(last)
      saveRing()
      return last
    }
    entry.lastAtMs = nowMs
    ring.push(entry)
    const ackChanged = trimRing()
    lastByKey.set(key, entry)
    saveRing()
    if (ackChanged) persistAck()
    return entry
  } catch {
    return null
  }
}

// ---------------------------------------------------------------- 错误归类

/**
 * 已知故障码 → 诊断语义（范围、修复动作、修复提示）。
 *
 * 这张表是"诊断信息"的核心：同一个错误在日志里只是字符串，在这里才回答
 * "这是哪一层坏了、能不能自动修、修之前会不会丢数据"。
 */
const KNOWN_CODES = Object.freeze({
  INBOUND_QUEUE_FULL: {
    scope: 'plugin',
    hint: 'The inbound journal keeps its pending messages. Current native human input can recall directly; external producers must retry after pending batches are admitted. Inspect delayed host admission before clearing any queue.',
  },
  ENTITY_FRAGMENT_SUSPECTED: {
    scope: 'graph',
    repair: 'merge-entity-fragments',
    manual: true,
    hint: 'Entity names that are merely similar (edit distance / shared name core) are never merged automatically: two nicknames can name two different beings. The repair button only folds provable n-gram windows; review the rest in the graph panel.',
  },
  ENTITY_FRAGMENT_REPAIRED: {
    scope: 'graph',
    hint: 'Provable n-gram fragments were folded into one entity after an upgrade (a graph backup was taken first). Memory bodies and entries were not touched - only entity rows and their links.',
  },
  ENTITY_REPAIR_DEFERRED: {
    scope: 'graph',
    hint: 'Entity fragment planning did not finish (large library or incomplete evidence), so no automatic merge ran and the upgrade marker was not set. Review candidates in the graph panel; unscanned libraries are not proven clean.',
  },
  STATE_ENTITY_SCAN_FAILED: {
    scope: 'state',
    hint: 'The read-only entity fragment scan could not read at least one library entity store. Repair the unreadable store (or run scripts/entity-dedupe.mjs for details) and check again; other libraries are unaffected.',
  },
  CONSOLIDATION_CARRY_DEFERRED: {
    scope: 'workers',
    hint: 'A must-cover consolidation candidate was still uncovered after this window and was carried to the next one with its original event time. Repeated carry entries indicate the worker is not writing or coverage is not matching; inspect the candidate text and existing memory catalog.',
  },
  CONSOLIDATION_CARRY_EXPIRED: {
    scope: 'workers',
    hint: 'A must-cover candidate exceeded the carry window limit and was dropped instead of being forced into every later window. Check whether the fact was already written elsewhere; the dropped candidate is not retried automatically.',
  },
  VECTOR_PROFILE_MANIFEST_CHANGED: {
    scope: 'vector',
    repair: 'resign-vector-profile',
    hint: 'The catalog manifest of the active embedding profile changed after it was recorded. When only mirror metadata (runtime/sources) moved, re-signing keeps existing vectors usable; a real artifact change requires a rebuild.',
  },
  VECTOR_PROFILE_FINGERPRINT_MISMATCH: {
    scope: 'vector',
    repair: 'rebuild-vector-index',
    manual: true,
    hint: 'The vector space itself changed (dimension/pooling/prefixes/files). Existing vectors cannot be reused; rebuild the local vector index from the memory index.',
  },
  VECTOR_PROFILE_UNKNOWN: {
    scope: 'vector',
    repair: 'resign-vector-profile',
    hint: 'The active catalog id is no longer defined by this plugin version. Switch the vector profile or reinstall the embedding model bundle.',
  },
  VECTOR_PROFILE_PENDING: {
    scope: 'vector',
    manual: true,
    hint: 'The catalog entry has no verified artifact yet. Download and verify the model before activating it.',
  },
  VECTOR_ACTIVE_CORRUPT: {
    scope: 'vector',
    repair: 'repoint-runtime-dir',
    manual: true,
    hint: 'index/vector-active.json is not valid JSON. It is never overwritten automatically; restore it from index/vector-active.json.bak-* or delete it to re-activate a profile.',
  },
  LOCAL_VECTOR_RUNTIME_UNAVAILABLE: {
    scope: 'vector',
    repair: 'repoint-runtime-dir',
    hint: 'The recorded runtime directory does not contain the pinned onnxruntime artifacts. Point the profile at a complete runtime directory under downloads/runtime instead of downloading at run time.',
  },
  LOCAL_VECTOR_RUNTIME_ABSENT: {
    scope: 'vector',
    repair: 'reinstall-runtime',
    manual: true,
    hint: 'The startup reuse check found no verified managed runtime. Install the pinned runtime in local vector settings. A successful embedding health check clears this historical alert automatically.',
  },
  LOCAL_VECTOR_MANIFEST_INCOMPLETE: {
    scope: 'vector',
    repair: 'resign-vector-profile',
    hint: 'The active profile lost its stable model id or dimension; re-signing restores both from the catalog.',
  },
  LOCAL_VECTOR_WORKER_EXITED: {
    scope: 'vector',
    repair: 'reinstall-runtime',
    hint: 'The embedding worker process exited before reporting ready. The last stderr lines are captured under detail.stderrTail; a missing or mismatched native module is the usual cause.',
  },
  LOCAL_VECTOR_BAD_READY: {
    scope: 'vector',
    repair: 'reinstall-runtime',
    hint: 'The worker answered but its readiness line did not match the active profile. Reinstall the runtime so the worker and the profile agree.',
  },
  LOCAL_VECTOR_SPAWN_FAILED: {
    scope: 'vector',
    repair: 'reinstall-runtime',
    hint: 'The worker could not be spawned at all (missing interpreter or blocked executable).',
  },
  LOCAL_VECTOR_START_TIMEOUT: {
    scope: 'vector',
    hint: 'The worker never became ready within the boot timeout. Recall falls back to lexical until it does.',
  },
  LOCAL_VECTOR_RESTART_FUSED: {
    scope: 'vector',
    hint: 'The worker crashed repeatedly inside the restart window and the fuse tripped. Wait for the cooldown, then run the environment check to find the cause.',
  },
  DSH_MEMU_STORE_BUSY: {
    scope: 'store',
    repair: 'release-stale-locks',
    hint: 'A *.lock file is held by a process that no longer exists (or holds an unparseable payload). Releasing stale locks is safe: an owner that is still alive is never touched.',
  },
  ENGINE_MISSING: {
    scope: 'engine',
    repair: 'reinstall-engine',
    hint: 'The managed Python engine directory is gone or empty. Reinstalling rebuilds it under engine/<version>/venv.',
  },
  ENGINE_BROKEN: {
    scope: 'engine',
    repair: 'reinstall-engine',
    hint: 'The engine venv exists but cannot import memu. Reinstalling rebuilds the venv and keeps a backup first.',
  },
  ENGINE_VERSION_MISMATCH: {
    scope: 'engine',
    repair: 'reinstall-engine',
    hint: 'The installed engine is not the version this plugin requires; the next bootstrap switches it.',
  },
})

function knownCode(code) {
  if (KNOWN_CODES[code]) return KNOWN_CODES[code]
  if (String(code).startsWith('ENV_')) {
    return {
      scope: 'environment',
      hint: 'Startup environment check reported a non-ok item. Inspect the environment check panel and this entry for the failing check.',
    }
  }
  return null
}

export function classifyError(error) {
  const shaped = diagnosticError(error)
  const code = String(error?.code || error?.name || 'MEMU_ERROR').toUpperCase()
  const known = knownCode(code)
  const message = shaped.message
  const detail = {}
  if (error?.detail && typeof error.detail === 'object') Object.assign(detail, error.detail)
  // VectorStateError 把 extra 摊在自己身上；只挑诊断需要的几个字段，别把整个 error 塞进去。
  for (const field of ['expected', 'actual', 'changedFields', 'catalogId', 'file', 'lockPath', 'owner', 'ageMs', 'libraryId', 'sessionId', 'stderrTail']) {
    if (error?.[field] !== undefined) detail[field] = error[field]
  }
  return {
    scope: known?.scope || diagnosticPolicy(code).layer,
    code,
    message,
    detail: Object.keys(detail).length ? detail : null,
    hint: known?.hint || null,
    repair: known?.repair || null,
    manual: known?.manual === true,
    error: shaped,
  }
}

/** 记一个异常；未知错误也记（诊断页要能看见"没归类"的故障）。 */
export function recordErrorDiagnostic(error, context = {}) {
  try {
    const classified = classifyError(error)
    const sourceScope = /^(?:embedding-worker|vector-bootstrap)$/.test(context.source) ? 'vector' : context.source === 'engine-bootstrap' ? 'engine' : /^rpc(?:[./-]|$)/.test(context.source) ? 'rpc' : classified.scope
    return recordDiagnostic({
      ...classified,
      code: context.code || classified.code,
      scope: context.scope || sourceScope,
      level: context.level || 'error',
      source: context.source || null,
      detail: { ...(classified.detail || {}), ...(context.detail || {}) },
      hint: context.hint || classified.hint,
      repair: context.repair || classified.repair,
      message: context.message || classified.message,
      operation: context.operation,
      correlationId: context.correlationId,
      context: context.context,
      retry: context.retry,
      action: context.action,
      alert: context.alert,
    })
  } catch {
    return recordDiagnostic({ code: 'MEMU_DIAGNOSTIC_UNINSPECTABLE', message: 'Exception could not be inspected safely', alert: false })
  }
}

// ---------------------------------------------------------------- 读取

function parseLine(line) {
  const text = String(line || '').trim()
  if (!text) return null
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== 'object' || !value.code) return null
    const code = errorCode(value.code)
    const scope = SCOPES.has(value.scope) ? value.scope : 'plugin'
    const level = LEVELS.has(value.level) ? value.level : 'error'
    const policy = diagnosticPolicy(code, scope, level)
    const detail = storedDetail(value.detail, code)
    const timestamp = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT[0-9:.+-]+Z?$/.test(value) ? value.slice(0, 40) : stamp()
    const lastAt = timestamp(value.lastAt || value.at)
    // 带 formatVersion:1 的是本模块已投影脱敏后落盘的记录：重载时不再喂给 diagnosticError 二次过滤
    // （否则普通可读 message 会被洗成 Exception text withheld 并回写覆盖磁盘）；
    // 无标记的旧版/外部手写记录仍走原二次投影规则，防不可信旧文本泄露。
    const ownProjected = value.formatVersion === 1
    return {
      id: /^[a-f0-9-]{36}$/.test(value.id) ? value.id : crypto.randomUUID(),
      at: timestamp(value.at),
      lastAt,
      lastAtMs: Number.isFinite(Date.parse(lastAt)) ? Date.parse(lastAt) : 0,
      level,
      scope,
      code,
      message: ownProjected
        ? (typeof value.message === 'string' && value.message ? value.message.slice(0, MAX_MESSAGE) : code)
        : diagnosticError({ message: value.message || code, code }).message,
      detail,
      hint: knownCode(code)?.hint || (code === 'MEMU_WARNING' && /^warn 来源：[\w./-]{1,200}:\d{1,6}$/.test(String(value.hint || ''))
        ? String(value.hint) : null),
      repair: REPAIRS.has(value.repair) ? value.repair : null,
      manual: value.manual === true,
      alert: value.alert === true,
      count: Number.isFinite(value.count) && value.count > 0 ? value.count : 1,
      source: persistedLabel('source', value.source),
      layer: policy.layer,
      operation: persistedLabel('operation', value.operation) || (code === 'MEMU_TOKEN_BUDGET' ? 'accounting' : null),
      correlationId: value.correlationId ? diagnosticRef(value.correlationId) : null,
      context: diagnosticContext(code, value.context, detail),
      error: value.error ? diagnosticError(value.error) : null,
      retry: retryInfo(value.retry, policy.retry),
      action: policy.action,
      versions: diagnosticValue(value.versions || null),
    }
  } catch {
    return null
  }
}

function readTail(file, maxBytes = 512 * 1024) {
  try {
    const stat = fs.statSync(file)
    const start = Math.max(0, stat.size - maxBytes)
    const fd = fs.openSync(file, 'r')
    try {
      const length = stat.size - start
      const buffer = Buffer.alloc(length)
      fs.readSync(fd, buffer, 0, length, start)
      return { text: buffer.toString('utf8'), truncated: start > 0 }
    } finally { fs.closeSync(fd) }
  } catch (error) {
    if (error?.code !== 'ENOENT') persistenceFailure = diagnosticError(error)
    return { text: '', truncated: false }
  }
}

function ensureLoaded() {
  if (loaded) return
  loaded = true
  try {
    const current = readTail(eventsFile(), MAX_BYTES)
    const lines = current.text.split('\n')
    // 只有真的从中间截断时才丢第一行（那半条 JSON 解析不出来，丢了也不冤）。
    // 早先这里无条件 shift：文件小到能整段读进内存时，第一行是完整的记录，
    // 却因为 split 出来的末位空串让 length > 1 而被丢掉——诊断页于是永远空白。
    if (current.truncated && lines.length > 1) lines.shift()
    const parsed = []
    for (const line of lines) {
      const entry = parseLine(line)
      if (entry) parsed.push(entry)
    }
    const rotated = readTail(rotatedFile(), MAX_BYTES).text.split('\n').map(parseLine).filter(Boolean)
    ring = [...rotated, ...parsed]
    retentionPending = current.truncated || ring.length > RING_LIMIT || fs.existsSync(rotatedFile())
    // Loading and support reports are read-only; startup/next write persists the trim.
    trimRing()
    for (const entry of ring) lastByKey.set(keyOf(entry), entry)
  } catch {
    ring = []
  }
}

function ensureAckLoaded() {
  if (ackLoaded) return
  ackLoaded = true
  try {
    const value = JSON.parse(fs.readFileSync(ackFile(), 'utf8'))
    for (const [key, count] of Object.entries(value?.counts || {})) {
      if (Number.isFinite(count)) ack.set(key, Number(count))
    }
  } catch {}
}

function persistAck() {
  try {
    ensureDir(diagnosticsDir())
    const counts = {}
    for (const [key, count] of ack.entries()) counts[key] = count
    fs.writeFileSync(ackFile(), JSON.stringify({ version: 1, counts }, null, 2), { encoding: 'utf8', mode: 0o600 })
  } catch {}
}

/** 最新在前；detail 原样返回（已脱敏、已限长）。 */
export function listDiagnostics(filter = {}) {
  ensureLoaded()
  const limit = Math.max(1, Math.min(RING_LIMIT, Number(filter.limit) || RING_LIMIT))
  const level = LEVELS.has(filter.level) ? filter.level : null
  const scope = filter.scope ? String(filter.scope) : null
  const query = filter.q ? String(filter.q).toLowerCase() : null
  const since = filter.since ? Date.parse(filter.since) : null
  const counts = { error: 0, warn: 0, info: 0 }
  for (const entry of ring) counts[entry.level] = (counts[entry.level] || 0) + 1
  const items = ring
    .filter(entry => (level ? entry.level === level : true))
    .filter(entry => (scope ? entry.scope === scope : true))
    .filter(entry => (since && Number.isFinite(since) ? Date.parse(entry.lastAt || entry.at) >= since : true))
    .filter(entry => (query
      ? [entry.id, entry.code, entry.message, entry.hint, entry.source, entry.scope, entry.operation, entry.correlationId,
        JSON.stringify(entry.error), JSON.stringify(entry.context)].join(' ').toLowerCase().includes(query)
      : true))
    .slice(-limit)
    .reverse()
  return { items, total: items.length, counts, capped: ring.length >= RING_LIMIT }
}

export function diagnosticStats() {
  ensureLoaded()
  const counts = { error: 0, warn: 0, info: 0 }
  for (const entry of ring) counts[entry.level] = (counts[entry.level] || 0) + 1
  return {
    total: ring.length,
    counts,
    bytes: fileBytes(),
    maxBytes: MAX_BYTES,
    maxRecords: RING_LIMIT,
    repaired: ring.filter(entry => entry.repair && entry.code === 'MEMU_DIAGNOSTIC_REPAIRED').length,
    path: diagnosticsDir(),
    persistence: { status: persistenceFailure ? 'failed' : 'observed', error: persistenceFailure },
  }
}

/**
 * 启动弹窗要看的那几条：error 级、alert 未关，且"出现次数比上次确认时更多"。
 * 一条问题修好后不再重复弹，再次出现才弹——否则用户每天开机都要关一次同一个提示。
 */
function groupedDiagnosticAlerts(before = null) {
  ensureLoaded()
  ensureAckLoaded()
  const cutoff = before == null ? null : Date.parse(before)
  const grouped = new Map()
  for (const entry of ring) {
    if (!entry.alert) continue
    if (entry.level !== 'error' && entry.level !== 'warn') continue
    if (Number.isFinite(cutoff) && Date.parse(entry.lastAt || entry.at) > cutoff) continue
    const key = diagnosticKeyHash(entry)
    const current = grouped.get(key)
    if (current) {
      current.count += entry.count
      if (Date.parse(entry.lastAt) > Date.parse(current.lastAt)) current.lastAt = entry.lastAt
      continue
    }
    grouped.set(key, {
      key,
      code: entry.code,
      scope: entry.scope,
      message: entry.message,
      hint: entry.hint,
      repair: entry.repair,
      manual: entry.manual,
      level: entry.level,
      count: entry.count,
      lastAt: entry.lastAt,
      acknowledged: ack.get(key) || 0,
    })
  }
  return [...grouped.values()]
}

export function diagnosticAlerts() {
  const alerts = groupedDiagnosticAlerts().filter(alert => alert.count > alert.acknowledged)
  return { alerts, checkedAt: stamp() }
}

/** 确认（= 知道这件事了）。按同类问题的当前次数记账，不再弹直到它再次出现。 */
export function acknowledgeDiagnostics({ keys = [], codes = [], before = null } = {}) {
  const wantKeys = new Set((Array.isArray(keys) ? keys : []).map(String))
  const wantCodes = new Set((Array.isArray(codes) ? codes : []).map(code => String(code).toUpperCase()))
  let changed = 0
  for (const entry of groupedDiagnosticAlerts(before)) {
    const key = entry.key
    if (wantKeys.size && !wantKeys.has(key)) continue
    if (wantCodes.size && !wantCodes.has(String(entry.code).toUpperCase())) continue
    if (!wantKeys.size && !wantCodes.size) continue
    const previous = ack.get(key) || 0
    if (entry.count > previous) { ack.set(key, entry.count); changed += 1 }
  }
  if (changed) persistAck()
  return { acknowledged: changed, remaining: diagnosticAlerts().alerts.length }
}

/** 记录一次自动修复的结果——修复本身也要留痕，成功失败都算。 */
// detail 允许是字符串（修好/没修好的一句话）或对象；字符串直接展开会碎成字符键。
function detailFields(detail) {
  if (!detail) return {}
  if (typeof detail === 'string') return { message: detail }
  if (typeof detail !== 'object' || Array.isArray(detail)) return { message: String(detail) }
  return detail
}

export function recordRepair({ action, ok, detail, message, error }) {
  const safeAction = REPAIRS.has(action) ? action : 'unknown-action'
  return recordDiagnostic({
    level: ok ? 'info' : 'error',
    scope: 'repair',
    code: ok ? 'MEMU_DIAGNOSTIC_REPAIRED' : 'MEMU_DIAGNOSTIC_REPAIR_FAILED',
    message: REPAIRS.has(action) && message ? diagnosticText(message) : (ok ? `auto repair applied: ${safeAction}` : `auto repair failed: ${safeAction}`),
    detail: { action, ...detailFields(detail) },
    hint: ok ? null : 'The manual repair entry on the diagnostics page runs the same action; a repeated failure usually means a permission or disk problem.',
    repair: ok ? null : safeAction,
    alert: !ok,
    source: 'repair',
    operation: safeAction,
    error: error ? diagnosticError(error) : null,
  })
}

export function clearDiagnostics() {
  ensureLoaded()
  const removed = ring.length
  ring = []
  lastByKey.clear()
  ack.clear()
  ackLoaded = true
  persistAck()
  try { fs.rmSync(eventsFile(), { force: true }) } catch {}
  try { fs.rmSync(rotatedFile(), { force: true }) } catch {}
  bytesCache = 0
  retentionPending = false
  persistenceFailure = null
  return { removed }
}

// ---------------------------------------------------------------- 锁事件接线

// paths.js 不 import 本模块（否则成环），它只把锁事件扔进 sink，方向永远是单向的。
setLockEventSink(event => {
  recordDiagnostic({
    level: event?.level || 'warn',
    scope: 'store',
    code: event?.code || 'MEMU_LOCK_EVENT',
    message: event?.message || 'memory store lock event',
    detail: event?.detail || null,
    hint: event?.hint || null,
    repair: event?.repair || null,
    alert: false,
    source: 'paths.withFileLock',
  })
})
