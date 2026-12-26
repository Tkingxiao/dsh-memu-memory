import path from 'node:path'
import { dataDir, readJson, writeJson, withFileLock, stamp, shortHash } from './paths.js'

// Persistent consolidation state is stored separately from state.json.
// Keep received work (pending), verified work (checked), and an active snapshot
// with its lease (inflight) distinct: failures must not advance checked, and
// completed work must not be mistaken for unprocessed work.
// Store one JSON file and write through withFileLock plus tmp/rename. A malformed
// file is never overwritten.

export const CONSOLIDATION_LEDGER_VERSION = 1
export const DEFAULT_LEASE_MS = 15 * 60_000
export const DEFAULT_EXTERNAL_FOLD_LEASE_MS = 5 * 60_000
export const HISTORY_LIMIT = 12
export const OPERATION_LIMIT = 200
const LEDGER_FILE = 'consolidation.json'

export function ledgerPath() {
  return path.join(dataDir(), LEDGER_FILE)
}

function emptyLedger() {
  return { version: CONSOLIDATION_LEDGER_VERSION, sessions: {} }
}

export function loadLedger() {
  const raw = readJson(ledgerPath(), null)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyLedger()
  const sessions = raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions) ? raw.sessions : {}
  return { version: CONSOLIDATION_LEDGER_VERSION, sessions }
}

function writeLedger(ledger) {
  writeJson(ledgerPath(), ledger)
  return ledger
}

// 读-改-写必须在锁里完成：两个会话同时整理会各写一份完整文件，
// 后写的会把前一个的 inflight 抹掉，于是「同一段转录被 fork 两次」。
function mutateLedger(fn) {
  const box = { result: null }
  withFileLock(ledgerPath(), () => {
    const ledger = loadLedger()
    box.result = fn(ledger)
    writeLedger(ledger)
  })
  return box.result
}

function ensureEntry(ledger, sessionId) {
  const key = String(sessionId || '')
  const existing = ledger.sessions[key]
  const entry = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {}
  entry.pending = entry.pending || null
  entry.checked = entry.checked || null
  entry.inflight = entry.inflight || null
  entry.history = Array.isArray(entry.history) ? entry.history : []
  entry.operations = entry.operations && typeof entry.operations === 'object' && !Array.isArray(entry.operations) ? entry.operations : {}
  entry.attempts = Number(entry.attempts) || 0
  entry.carry = Array.isArray(entry.carry) ? entry.carry : []
  ledger.sessions[key] = entry
  return entry
}

function clampText(value, max = 300) {
  const text = String(value || '')
  return text.length > max ? text.slice(0, max) : text
}

/**
 * 父授权指纹：库、文件夹、领域、开关、记忆上下文、记忆归属会话。
 * 任何一项变了，进行中的任务就不再代表父会话当下的授权，必须作废。
 */
export function scopeGenerationOf(binding) {
  if (!binding) return null
  const parts = [
    binding.scopeKey || '', binding.libraryId || '', binding.domainOverride || binding.domain || '',
    binding.useLibrary === false ? '0' : '1', binding.useGlobal === true ? 'g1' : 'g0',
    binding.memoryOwnerSessionId || '', JSON.stringify(binding.memoryContext || {}),
    JSON.stringify(binding.memoryIntegration || null), String(binding.globalCurationAllowed !== false),
  ]
  return shortHash(parts.join('|'))
}

function pushHistory(entry, record) {
  entry.history.push(record)
  if (entry.history.length > HISTORY_LIMIT) entry.history = entry.history.slice(-HISTORY_LIMIT)
}

function retryAtFrom(now, attempts) {
  const minutes = Math.min(60, 2 ** Math.min(Math.max(1, attempts), 6))
  return new Date(now + minutes * 60_000).toISOString()
}

/** 只读视图：调用方拿不到可变对象，避免绕过锁改账本。 */
export function sessionState(sessionId, ledger = loadLedger()) {
  const entry = ledger.sessions?.[String(sessionId || '')]
  if (!entry) {
    return { sessionId: String(sessionId || ''), pending: null, checked: null, inflight: null, externalFold: null, externalFoldVersion: 0, attempts: 0, retryAt: null, lastError: null, lastReasonCode: null, history: [] }
  }
  return structuredClone({
    sessionId: String(sessionId || ''),
    pending: entry.pending || null,
    checked: entry.checked || null,
    inflight: entry.inflight || null,
    externalFold: entry.externalFold || null,
    externalFoldVersion: Number(entry.externalFoldVersion) || 0,
    attempts: Number(entry.attempts) || 0,
    retryAt: entry.retryAt || null,
    lastError: entry.lastError || null,
    lastReasonCode: entry.lastReasonCode || null,
    history: Array.isArray(entry.history) ? entry.history : [],
  })
}

/** 有新的事件批次到达：只前进 received/pending 边界，不碰 checked。 */
export function noteEvidence({ sessionId, throughSeq, fromSeq = null, at = Date.now() }) {
  const seq = Number(throughSeq)
  if (!Number.isSafeInteger(seq) || seq < 0) return null
  // 每次空闲扫描都会经过这里；边界没动就不要写盘（一个会话一次多余写盘在扫描里没有意义）。
  const seen = Number(loadLedger().sessions?.[String(sessionId || '')]?.pending?.throughSeq)
  if (Number.isSafeInteger(seen) && seen >= seq) {
    return { changed: false, pending: loadLedger().sessions?.[String(sessionId || '')]?.pending || null }
  }
  return mutateLedger((ledger) => {
    const entry = ensureEntry(ledger, sessionId)
    const checkedThrough = Number(entry.checked?.throughSeq)
    const floor = Number.isSafeInteger(checkedThrough) && checkedThrough >= 0 ? checkedThrough + 1 : 0
    const start = Number.isSafeInteger(Number(fromSeq)) && Number(fromSeq) >= 0 ? Math.max(Number(fromSeq), floor) : floor
    const previous = Number(entry.pending?.throughSeq)
    if (Number.isSafeInteger(previous) && previous >= seq) return { changed: false, pending: entry.pending }
    entry.pending = { fromSeq: start, throughSeq: seq, at: new Date(at).toISOString() }
    entry.updatedAt = stamp()
    return { changed: true, pending: entry.pending }
  })
}

/**
 * 开始一个任务。租约没到期就拒绝：这是「同一会话只有一个进行中任务」的持久化版本，
 * 进程重启后仍然有效（in-memory 的 inFlight Map 重启就没了）。
 */
export function beginJob({ sessionId, jobId, snapshot, binding, now = Date.now(), leaseMs = DEFAULT_LEASE_MS, kind = 'consolidate', expectedExternalFoldVersion = null }) {
  return mutateLedger((ledger) => {
    const entry = ensureEntry(ledger, sessionId)
    const externalUntil = Number(entry.externalFold?.leaseUntil) || 0
    if (entry.externalFold && externalUntil > now) {
      return { ok: false, reasonCode: 'external-fold-held', leaseUntil: externalUntil }
    }
    if (entry.externalFold && externalUntil <= now) delete entry.externalFold
    const externalFoldVersion = Number(entry.externalFoldVersion) || 0
    if (expectedExternalFoldVersion !== null && Number(expectedExternalFoldVersion) !== externalFoldVersion) {
      return {
        ok: false,
        reasonCode: 'external-fold-changed',
        expectedExternalFoldVersion: Number(expectedExternalFoldVersion),
        externalFoldVersion,
      }
    }
    const leaseUntil = Number(entry.inflight?.leaseUntil) || 0
    if (entry.inflight && leaseUntil > now && entry.inflight.jobId !== jobId) {
      return { ok: false, reasonCode: 'lease-held', jobId: entry.inflight.jobId, leaseUntil }
    }
    const generation = scopeGenerationOf(binding)
    entry.inflight = {
      jobId,
      kind,
      snapshot: snapshot || null,
      startedAt: now,
      leaseUntil: now + leaseMs,
      scopeGeneration: generation,
      checkedVersion: JSON.stringify(entry.checked),
      libraryId: binding?.libraryId || null,
      scopeKey: binding?.scopeKey || null,
    }
    entry.updatedAt = stamp()
    return { ok: true, job: { ...entry.inflight } }
  })
}

/**
 * Reserve a short external history fold so a consolidation cannot begin until
 * the caller commits or cancels the replacement. This is separate from the
 * consolidation inflight record and never advances transcript cursors.
 */
export function beginExternalFold({ sessionId, token, throughSeq = null, now = Date.now(), leaseMs = DEFAULT_EXTERNAL_FOLD_LEASE_MS }) {
  return mutateLedger((ledger) => {
    const entry = ensureEntry(ledger, sessionId)
    const leaseUntil = Number(entry.inflight?.leaseUntil) || 0
    if (entry.inflight && leaseUntil > now) {
      return { ok: false, reasonCode: 'lease-held', jobId: entry.inflight.jobId, kind: entry.inflight.kind || null, leaseUntil }
    }
    const externalUntil = Number(entry.externalFold?.leaseUntil) || 0
    if (entry.externalFold && externalUntil > now) {
      return { ok: false, reasonCode: 'external-fold-held', leaseUntil: externalUntil }
    }
    const normalizedThroughSeq = typeof throughSeq === 'number' && Number.isSafeInteger(throughSeq) && throughSeq >= 0
      ? throughSeq : null
    entry.externalFold = {
      token: String(token),
      throughSeq: normalizedThroughSeq,
      startedAt: now,
      leaseUntil: now + leaseMs,
    }
    entry.externalFoldVersion = (Number(entry.externalFoldVersion) || 0) + 1
    entry.updatedAt = stamp()
    return { ok: true, leaseUntil: entry.externalFold.leaseUntil, throughSeq: entry.externalFold.throughSeq }
  })
}

export function renewExternalFold({ sessionId, token, now = Date.now(), leaseMs = DEFAULT_EXTERNAL_FOLD_LEASE_MS }) {
  return mutateLedger((ledger) => {
    const entry = ledger.sessions?.[String(sessionId || '')]
    const external = entry?.externalFold
    if (!external || external.token !== token || Number(external.leaseUntil) <= now) return { ok: false, reasonCode: 'reservation-inactive' }
    external.leaseUntil = now + leaseMs
    entry.updatedAt = stamp()
    return { ok: true, leaseUntil: external.leaseUntil }
  })
}

export function releaseExternalFold({ sessionId, token }) {
  return mutateLedger((ledger) => {
    const entry = ledger.sessions?.[String(sessionId || '')]
    if (!entry?.externalFold || entry.externalFold.token !== token) return { ok: false, reasonCode: 'reservation-inactive' }
    delete entry.externalFold
    entry.updatedAt = stamp()
    return { ok: true }
  })
}

// Entity-only maintenance shares the session lease, never its transcript cursor.
export function releaseEntityReviewJob({ sessionId, jobId }) {
  return mutateLedger(ledger => {
    const entry = ensureEntry(ledger, sessionId)
    if (entry.inflight?.jobId !== jobId || entry.inflight.kind !== 'entity-review') return false
    entry.inflight = null
    entry.updatedAt = stamp()
    return true
  })
}

export function renewLease({ sessionId, jobId, now = Date.now(), leaseMs = DEFAULT_LEASE_MS }) {
  return mutateLedger((ledger) => {
    const entry = ensureEntry(ledger, sessionId)
    if (!entry.inflight || entry.inflight.jobId !== jobId) return false
    entry.inflight.leaseUntil = now + leaseMs
    entry.updatedAt = stamp()
    return true
  })
}

function pendingFromSnapshot(snapshot, checked, pending) {
  const through = Number(snapshot?.throughSeq)
  if (!Number.isSafeInteger(through) || through < 0) return pending || null
  const checkedThrough = Number(checked?.throughSeq)
  const floor = Number.isSafeInteger(checkedThrough) && checkedThrough >= 0 ? checkedThrough + 1 : 0
  const from = Number.isSafeInteger(Number(snapshot?.fromSeq)) ? Math.max(Number(snapshot.fromSeq), floor) : floor
  const pendingThrough = Number(pending?.throughSeq)
  const finalThrough = Number.isSafeInteger(pendingThrough) ? Math.max(through, pendingThrough) : through
  if (from > finalThrough) return null
  return { fromSeq: from, throughSeq: finalThrough, at: stamp() }
}

function coveredRangeOf(covered, snapshot) {
  if (!covered || !snapshot || !Number.isSafeInteger(covered.fromSeq) || !Number.isSafeInteger(covered.throughSeq)) return null
  if (covered.fromSeq !== snapshot.fromSeq || covered.throughSeq !== snapshot.throughSeq) return null
  return { fromSeq: covered.fromSeq, throughSeq: covered.throughSeq }
}

/**
 * 结束一个任务。只有带凭证的 completed / 带 reasonCode 的 skipped 才推进 checked；
 * 其余（failed / deferred / 格式错误 / 工具不可用）保留 pending，等下一次。
 */
export function completeJob({
  sessionId, jobId, snapshot, covered = null, status, outcome = null,
  reasonCode = null, retryable = false, counts = null, receipt = null, now = Date.now(),
}) {
  return mutateLedger((ledger) => {
    const entry = ensureEntry(ledger, sessionId)
    const job = entry.inflight && entry.inflight.jobId === jobId ? entry.inflight : null
    if (!job || job.kind === 'entity-review' || job.leaseUntil <= now || job.checkedVersion !== JSON.stringify(entry.checked)
      || (snapshot && (snapshot.hash !== job.snapshot?.hash || snapshot.fromSeq !== job.snapshot?.fromSeq || snapshot.throughSeq !== job.snapshot?.throughSeq))) {
      // 属于自己的租约即使已判 stale 也立即释放（不推进 checked），否则后续 beginJob 被 lease-held 卡住到自然过期。
      if (job && job.kind !== 'entity-review') {
        entry.inflight = null
        entry.updatedAt = stamp()
      }
      return { advanced: false, reasonCode: 'stale-job', checked: entry.checked, pending: entry.pending }
    }
    const jobSnapshot = job.snapshot
    const terminal = status === 'completed' || (status === 'skipped' && Boolean(reasonCode))
    if (job) entry.inflight = null
    entry.lastReasonCode = reasonCode || null
    if (terminal) {
      const range = coveredRangeOf(covered, jobSnapshot)
      const snapshotFrom = Number(jobSnapshot?.fromSeq)
      const snapshotThrough = Number(jobSnapshot?.throughSeq)
      const fullCoverage = range && Number.isSafeInteger(snapshotFrom) && Number.isSafeInteger(snapshotThrough)
        && range.fromSeq === snapshotFrom && range.throughSeq === snapshotThrough
      if (!fullCoverage) {
        entry.pending = pendingFromSnapshot(jobSnapshot, entry.checked, entry.pending)
        entry.lastError = 'a terminal receipt without a covered range cannot advance the checked cursor'
        pushHistory(entry, { jobId, status: 'failed', outcome, reasonCode: 'no-covered-range', at: stamp(), counts })
        entry.updatedAt = stamp()
        return { advanced: false, checked: entry.checked, pending: entry.pending }
      }
      if (Number.isSafeInteger(Number(entry.checked?.throughSeq)) && Number(entry.checked.throughSeq) > range.throughSeq) {
        entry.pending = pendingFromSnapshot(jobSnapshot, entry.checked, entry.pending)
        entry.lastError = 'stale completion range cannot move checked cursor backwards'
        entry.updatedAt = stamp()
        return { advanced: false, reasonCode: 'stale-cursor', checked: entry.checked, pending: entry.pending }
      }
      entry.checked = {
        fromSeq: range.fromSeq,
        throughSeq: range.throughSeq,
        at: stamp(),
        status,
        outcome: outcome || 'no_value',
        jobId,
        reasonCode: reasonCode || null,
        snapshotHash: jobSnapshot?.hash || null,
        eventCount: jobSnapshot?.eventCount ?? null,
        receipt: receipt ? { status: receipt.status, outcome: receipt.outcome, reasonCode: receipt.reasonCode || null } : null,
      }
      const pendingThrough = Number(entry.pending?.throughSeq)
      if (entry.pending && (!Number.isSafeInteger(pendingThrough) || pendingThrough <= range.throughSeq)) entry.pending = null
      else if (entry.pending) entry.pending = { fromSeq: range.throughSeq + 1, throughSeq: pendingThrough, at: entry.pending.at }
      entry.attempts = 0
      entry.retryAt = null
      entry.lastError = null
      pushHistory(entry, { jobId, status, outcome: outcome || 'no_value', reasonCode: reasonCode || null, at: stamp(), counts })
      entry.updatedAt = stamp()
      return { advanced: true, checked: entry.checked, pending: entry.pending }
    }
    entry.pending = pendingFromSnapshot(jobSnapshot, entry.checked, entry.pending)
    entry.attempts = Number(entry.attempts) || 0
    if (retryable) {
      entry.attempts += 1
      entry.retryAt = retryAtFrom(now, entry.attempts)
    }
    entry.lastError = clampText(reasonCode || 'not advanced')
    pushHistory(entry, { jobId, status: status || 'failed', outcome, reasonCode, at: stamp(), counts })
    entry.updatedAt = stamp()
    return { advanced: false, checked: entry.checked, pending: entry.pending, retryAt: entry.retryAt || null }
  })
}

/** 失败：清掉 inflight、把范围退回 pending、按尝试次数退避。 */
export function failJob({ sessionId, jobId, reasonCode = 'failed', retryable = true, error = null, executionKey = null, executionSettingsKey = null, executionDefaultsComparable = true, now = Date.now() }) {
  return mutateLedger((ledger) => {
    const entry = ensureEntry(ledger, sessionId)
    const job = entry.inflight && entry.inflight.jobId === jobId ? entry.inflight : null
    if (!job) return { stale: true, reasonCode: 'stale-job', pending: entry.pending, retryAt: entry.retryAt || null, attempts: entry.attempts }
    entry.inflight = null
    if (job.kind === 'entity-review') return { entityReview: true, reasonCode }
    entry.pending = pendingFromSnapshot(job.snapshot, entry.checked, entry.pending)
    if (retryable) {
      entry.attempts = (Number(entry.attempts) || 0) + 1
      entry.retryAt = retryAtFrom(now, entry.attempts)
    } else {
      // 重试也不会变好（父授权变了、工具面不存在）。这里仍然要写一个退避，只是
      // 取上限而不是从 1 分钟起：null 在 cycle 的读侧等于「随时可以再试」，于是
      // 「不要每小时再试一次」变成了「每 5 分钟再试一次」。一小时是同一个上界，
      // 语义却是真的「别再急着试」。
      entry.retryAt = retryAtFrom(now, 6)
    }
    entry.lastReasonCode = reasonCode
    entry.lastError = clampText(error || reasonCode)
    // 同一快照的失败次数单独记：窗口已经很小，但同一段转录不该无限重跑。
    // 新事件会改变 snapshotHash，自然得到一份新的操作键与新的机会。
    if (job.snapshot?.hash) {
      const key = operationKey({ sessionId, libraryId: job.libraryId, snapshotHash: job.snapshot.hash, scopeGeneration: job.scopeGeneration })
      const prior = entry.operations[key]
      const effectiveExecutionKey = executionKey && !executionDefaultsComparable && executionSettingsKey === prior?.executionSettingsKey
        ? prior?.executionKey || executionKey : executionKey
      entry.operations[key] = {
        outcome: 'failed',
        ids: Array.isArray(prior?.ids) ? prior.ids : [],
        at: stamp(),
        failures: (effectiveExecutionKey && prior?.executionKey && effectiveExecutionKey !== prior.executionKey ? 0 : Number(prior?.failures) || 0) + 1,
        firstFailedAt: prior?.firstFailedAt || stamp(),
        ...(effectiveExecutionKey ? { executionKey: effectiveExecutionKey, executionSettingsKey } : {}),
        reasonCode,
      }
    }
    pushHistory(entry, { jobId, status: 'failed', reasonCode, at: stamp() })
    entry.updatedAt = stamp()
    return { pending: entry.pending, retryAt: entry.retryAt || null, attempts: entry.attempts }
  })
}

/**
 * 僵尸清理：进程被杀之后 inflight 会留在账本里。租约到期就当成失败回收，
 * 把快照范围退回 pending，绝不假装那一段已经整理过。
 */
export function recoverStaleJobs({ now = Date.now(), leaseMs = DEFAULT_LEASE_MS } = {}) {
  return mutateLedger((ledger) => {
    const recovered = []
    for (const [sessionId, entry] of Object.entries(ledger.sessions || {})) {
      if (!entry || typeof entry !== 'object') continue
      const leaseUntil = Number(entry.inflight?.leaseUntil)
      if (!entry.inflight) continue
      if (Number.isSafeInteger(leaseUntil) && leaseUntil > now) continue
      const job = entry.inflight
      entry.inflight = null
      if (job.kind === 'entity-review') {
        recovered.push({ sessionId, jobId: job.jobId, entityReview: true, leaseUntil })
        continue
      }
      entry.pending = pendingFromSnapshot(job?.snapshot || null, entry.checked, entry.pending)
      entry.attempts = (Number(entry.attempts) || 0) + 1
      entry.retryAt = retryAtFrom(now, entry.attempts)
      entry.lastReasonCode = 'lease-expired'
      entry.lastError = 'a consolidation job was interrupted before it finished; its range is pending again'
      pushHistory(entry, { jobId: job?.jobId || null, status: 'failed', reasonCode: 'lease-expired', at: stamp() })
      entry.updatedAt = stamp()
      recovered.push({ sessionId, jobId: job?.jobId || null, leaseUntil: leaseUntil > 0 ? leaseUntil : null })
    }
    return recovered
  })
}

/**
 * 幂等键：同一份固定快照在同一库里只应当被结算一次。
 * 失败的部分写入靠这个键判同再试，而不是靠「同一个主题就跳过」。
 */
export function operationKey({ sessionId, libraryId = null, snapshotHash, scopeGeneration = '', kind = 'consolidate' }) {
  return shortHash([sessionId, libraryId || '', snapshotHash || '', scopeGeneration, kind].join('|'))
}

export function findOperation(sessionId, key, ledger = loadLedger()) {
  const entry = ledger.sessions?.[String(sessionId || '')]
  const found = entry?.operations?.[String(key || '')]
  return found && typeof found === 'object' ? structuredClone(found) : null
}

export function recordOperation({ sessionId, key, outcome, ids = [], at = Date.now() }) {
  return mutateLedger((ledger) => {
    const entry = ensureEntry(ledger, sessionId)
    // A later success clears the same-snapshot failure streak.
    entry.operations[String(key)] = { outcome, ids: Array.isArray(ids) ? ids.slice(0, 50) : [], at: new Date(at).toISOString(), failures: 0 }
    const keys = Object.keys(entry.operations)
    if (keys.length > OPERATION_LIMIT) {
      for (const stale of keys.slice(0, keys.length - OPERATION_LIMIT)) delete entry.operations[stale]
    }
    entry.updatedAt = stamp()
    return entry.operations[String(key)]
  })
}

/**
 * 政策跳过：评估结论是「这段本来就不值得写」（寒暄 / 没有真人回合），
 * 不是失败也不是 worker 回执。把 checked 推进到这段快照，pending 同步裁剪，
 * 否则 pending 会一直把同一段寒暄当成 backlog，扫描每 5 分钟重读一次。
 */
/** 显式延后（非失败）：释放租约、写退避 retryAt，保留 pending，不增失败连击也不写 failed operation。 */
export function deferJob({ sessionId, jobId, reasonCode = 'window-deferred', error = null, now = Date.now(), backoffMs = 5 * 60_000 }) {
  return mutateLedger((ledger) => {
    const entry = ensureEntry(ledger, sessionId)
    const job = entry.inflight && entry.inflight.jobId === jobId ? entry.inflight : null
    if (job) {
      entry.inflight = null
      if (job.kind !== 'entity-review') entry.pending = pendingFromSnapshot(job.snapshot, entry.checked, entry.pending)
    }
    const safeBackoff = Math.max(30_000, Number(backoffMs) || 5 * 60_000)
    entry.retryAt = new Date(now + safeBackoff).toISOString()
    entry.lastReasonCode = reasonCode || 'window-deferred'
    entry.lastError = clampText(error || reasonCode || 'deferred')
    pushHistory(entry, { jobId, status: 'deferred', outcome: null, reasonCode: entry.lastReasonCode, at: stamp() })
    entry.updatedAt = stamp()
    return { deferred: true, pending: entry.pending, retryAt: entry.retryAt, attempts: entry.attempts }
  })
}

export function skipRange({ sessionId, snapshot, reasonCode = 'no-value', now = Date.now() }) {
  return mutateLedger((ledger) => {
    const entry = ensureEntry(ledger, sessionId)
    const from = Number(snapshot?.fromSeq)
    const through = Number(snapshot?.throughSeq)
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(through) || through < from) {
      return { advanced: false, checked: entry.checked, pending: entry.pending }
    }
    if (entry.inflight && Number(entry.inflight.leaseUntil) > now) {
      return { advanced: false, reasonCode: 'lease-held', checked: entry.checked, pending: entry.pending }
    }
    if (Number.isSafeInteger(Number(entry.checked?.throughSeq)) && through <= Number(entry.checked.throughSeq)) {
      return { advanced: false, reasonCode: 'stale-cursor', checked: entry.checked, pending: entry.pending }
    }
    entry.checked = {
      fromSeq: from, throughSeq: through, at: stamp(), status: 'skipped',
      outcome: 'no_value', jobId: null, reasonCode, snapshotHash: snapshot?.hash || null,
      eventCount: snapshot?.eventCount ?? null, receipt: null,
    }
    const pendingThrough = Number(entry.pending?.throughSeq)
    if (entry.pending && (!Number.isSafeInteger(pendingThrough) || pendingThrough <= through)) entry.pending = null
    else if (entry.pending) entry.pending = { fromSeq: through + 1, throughSeq: pendingThrough, at: entry.pending.at }
    entry.attempts = 0
    entry.retryAt = null
    entry.lastReasonCode = reasonCode
    entry.lastError = null
    pushHistory(entry, { jobId: null, status: 'skipped', outcome: 'no_value', reasonCode, at: stamp() })
    entry.updatedAt = stamp()
    return { advanced: true, checked: entry.checked, pending: entry.pending }
  })
}

export function clearSessionState(sessionId) {
  return mutateLedger((ledger) => {
    delete ledger.sessions[String(sessionId || '')]
    return true
  })
}

// 必写候选的跨窗顺延：本窗没写进库的候选，下一窗继续带着走；最后一窗也在同一份
// brief 里见到它们，不需要为补写再开一次整窗 fork。纯本地状态，零 Token。
export const CARRY_LIMIT = 8
// 同一候选最多顺延两个后续窗口；超过仍未被覆盖就丢弃并留诊断，避免旧候选永久占位。
export const CARRY_MAX_WINDOWS = 2

export function readCarryCandidates(sessionId) {
  const entry = loadLedger().sessions[String(sessionId || '')]
  const rows = Array.isArray(entry?.carry) ? entry.carry : []
  return rows
    .map((row) => ({
      fromSeq: Number(row?.fromSeq) || 0,
      throughSeq: Number(row?.throughSeq) || 0,
      score: Number(row?.score) || 0,
      tag: String(row?.tag || '事实').slice(0, 20),
      text: String(row?.text || '').slice(0, 120),
      observedAt: typeof row?.observedAt === 'string' && row.observedAt ? row.observedAt.slice(0, 40) : null,
      ...(Number(row?.carriedWindows) > 0 ? { carriedWindows: Math.min(99, Number(row.carriedWindows)) } : {}),
    }))
    .filter((row) => row.text)
    .slice(0, CARRY_LIMIT)
}

export function setCarryCandidates(sessionId, rows) {
  return mutateLedger((ledger) => {
    const entry = ensureEntry(ledger, sessionId)
    entry.carry = (Array.isArray(rows) ? rows : [])
      .map((row) => ({
        fromSeq: Number(row?.fromSeq) || 0,
        throughSeq: Number(row?.throughSeq) || 0,
        score: Number(row?.score) || 0,
        tag: String(row?.tag || '事实').slice(0, 20),
        text: String(row?.text || '').slice(0, 120),
        observedAt: typeof row?.observedAt === 'string' && row.observedAt ? row.observedAt.slice(0, 40) : null,
        ...(Number(row?.carriedWindows) > 0 ? { carriedWindows: Math.min(99, Number(row.carriedWindows)) } : {}),
      }))
      .filter((row) => row.text)
      .slice(0, CARRY_LIMIT)
    entry.updatedAt = stamp()
    return entry.carry.length
  })
}

export default {
  CONSOLIDATION_LEDGER_VERSION, DEFAULT_LEASE_MS, ledgerPath, loadLedger, sessionState, scopeGenerationOf,
  noteEvidence, beginJob, renewLease, completeJob, failJob, recoverStaleJobs, operationKey, findOperation,
  recordOperation, releaseEntityReviewJob, clearSessionState, readCarryCandidates, setCarryCandidates,
}
