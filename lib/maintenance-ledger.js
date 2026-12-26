import path from 'node:path'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { dataDir, ensureDir, readJson, readFailure, writeJson, assertJsonShape, assertWritable, warn } from './paths.js'
import { memoryEntryRevision } from './memory.js'
import { listLibrariesAll } from './state.js'

export const MAINTENANCE_LEDGER_VERSION = 1
export const MAINTENANCE_LEASE_MS = 300_000
export const MAINTENANCE_REVIEW_MS = 24 * 60 * 60_000
export const MAINTENANCE_CHECKPOINT_RECORDS = 128
export const MAINTENANCE_CHECKPOINT_BYTES = 1_048_576
export const maintenanceLedgerPath = () => path.join(dataDir(), 'maintenance.json')
export const maintenanceJournalPath = () => path.join(dataDir(), 'maintenance.journal.jsonl')
export const maintenanceKey = (libraryId, memoryId, reason) => JSON.stringify([libraryId, memoryId, reason])
const iso = now => new Date(now).toISOString()
export const maintenanceEntryRevision = memoryEntryRevision
export const maintenanceEffectRevision = entry => memoryEntryRevision({ ...entry, updatedAt: null })
export const evidenceRevision = evidence => crypto.createHash('sha256').update(JSON.stringify(evidence)).digest('hex')

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const validLedger = value => isObject(value) && value.version === 1 && isObject(value.items)
  && (value.libraries === undefined || isObject(value.libraries))
const hashPattern = /^[a-f0-9]{64}$/
const generationPattern = /^[a-f0-9-]{36}$/
const reservedRoots = new Set(['version', 'items', 'libraries', '_journal'])
const activeMutations = new Set()
const maintenanceLocks = new Map()

function maintenanceBusy() {
  const error = new Error('memory store is busy: maintenance; retry the operation')
  error.code = 'DSH_MEMU_STORE_BUSY'
  return error
}

function assertMaintenanceLock() {
  const lock = path.resolve(maintenanceLedgerPath()) + '.lock'
  const owner = maintenanceLocks.get(lock)
  try {
    if (owner && fs.readFileSync(lock, 'utf8') === owner.payload) return
  } catch {}
  warn('maintenance persistence: lock ownership changed; refusing a stale store write')
  throw maintenanceBusy()
}

/** Same-path synchronous lock; elapsed time alone never evicts a live owner. */
export function withMaintenanceLock(action) {
  const lock = path.resolve(maintenanceLedgerPath()) + '.lock'
  if (maintenanceLocks.has(lock)) { assertMaintenanceLock(); return action() }
  ensureDir(path.dirname(lock))
  const until = Date.now() + 500
  const payload = `${process.pid}\n${new Date().toISOString()}\n${crypto.randomUUID()}\n`
  let fd
  while (fd === undefined) {
    try {
      fd = fs.openSync(lock, 'wx', 0o600)
      try { fs.writeFileSync(fd, payload) } catch (error) {
        fs.closeSync(fd); fd = undefined
        try { fs.unlinkSync(lock) } catch {}
        throw error
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const stat = fs.lstatSync(lock)
        if (!stat.isFile() || stat.isSymbolicLink()) throw maintenanceBusy()
        const owner = Number(fs.readFileSync(lock, 'utf8').split(/\r?\n/)[0])
        let abandoned = false
        if (Number.isSafeInteger(owner) && owner > 0) {
          try { process.kill(owner, 0) } catch (probe) { abandoned = probe.code === 'ESRCH' }
        } else abandoned = Date.now() - stat.mtimeMs >= 10_000
        if (abandoned) { fs.unlinkSync(lock); continue }
      } catch (probe) {
        if (probe.code === 'ENOENT') continue
        if (probe.code === 'DSH_MEMU_STORE_BUSY') throw probe
      }
      if (Date.now() >= until) throw maintenanceBusy()
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
    }
  }
  maintenanceLocks.set(lock, { payload })
  try {
    const result = action()
    if (result && typeof result.then === 'function') throw new Error('maintenance lock callbacks must be synchronous')
    return result
  } finally {
    maintenanceLocks.delete(lock)
    fs.closeSync(fd)
    // A resumed stale owner must not unlink the replacement owner's lock.
    for (let attempt = 0; ; attempt++) {
      try {
        if (fs.readFileSync(lock, 'utf8') === payload) fs.unlinkSync(lock)
        break
      } catch (error) {
        if (error.code === 'ENOENT') break
        if (['EPERM', 'EBUSY', 'EACCES'].includes(error.code) && attempt < 5) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * (attempt + 1)); continue
        }
        warn(`maintenance persistence: could not release lock (${error.code || 'IO_ERROR'})`)
        break
      }
    }
  }
}

function assertNoMutation() {
  if (activeMutations.has(path.resolve(maintenanceLedgerPath()))) throw new Error('maintenance mutations cannot nest writes or checkpoints')
}

function digest(value) {
  const json = JSON.stringify(value, (_, item) => isObject(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
  return crypto.createHash('sha256').update(json).digest('hex')
}

function journalError(reason, code = 'DSH_MEMU_MAINTENANCE_JOURNAL_INVALID') {
  warn(`maintenance persistence ${code}: ${reason}; writes are blocked until the store is repaired or restored`)
  const error = new Error(`maintenance persistence: ${reason}`)
  error.code = code
  return error
}

function validToken(value) {
  return isObject(value) && generationPattern.test(value.generation) && hashPattern.test(value.baseHash)
    && Number.isSafeInteger(value.sequence) && value.sequence > 0 && hashPattern.test(value.headHash)
}

function baselineIdentity() {
  const stat = fs.statSync(maintenanceLedgerPath(), { bigint: true })
  return digest([stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.size].map(String))
}

function snapshotData(raw) {
  if (!validLedger(raw)) throw journalError('invalid maintenance snapshot shape')
  const { _journal: meta, ...data } = raw
  data.libraries ||= {}
  if (meta !== undefined) {
    if (!isObject(meta)) throw journalError('invalid maintenance snapshot anchor')
    const { checksum, ...payload } = meta
    if (payload.version !== 1 || !generationPattern.test(payload.generation) || !hashPattern.test(payload.baseHash)
      || (payload.previous !== null && !validToken(payload.previous)) || checksum !== digest(payload)
      || payload.baseHash !== digest(data)) throw journalError('maintenance snapshot anchor checksum mismatch')
  }
  return { data, meta: meta || null }
}

function validatePatch(patch) {
  if (!Array.isArray(patch) || patch.length === 0) throw journalError('invalid journal patch')
  const seen = new Set()
  for (const op of patch) {
    if (!isObject(op) || !['items', 'libraries', 'root'].includes(op.scope) || typeof op.key !== 'string'
      || !['set', 'delete'].includes(op.op) || (op.scope === 'root' && reservedRoots.has(op.key))
      || (op.op === 'set' && !Object.hasOwn(op, 'value'))
      || Object.keys(op).some(key => !['scope', 'key', 'op', ...(op.op === 'set' ? ['value'] : [])].includes(key))) throw journalError('invalid journal patch operation')
    const key = JSON.stringify([op.scope, op.key])
    if (seen.has(key)) throw journalError('duplicate journal patch operation')
    seen.add(key)
  }
}

function readJournal() {
  const file = maintenanceJournalPath()
  assertWritable(file)
  let bytes
  try { bytes = fs.readFileSync(file) } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, count: 0, validBytes: 0, bytes: 0, tailBytes: 0, records: [] }
    throw journalError('journal read failed', 'DSH_MEMU_MAINTENANCE_JOURNAL_IO')
  }
  const validBytes = bytes.lastIndexOf(10) + 1
  const tailBytes = bytes.length - validBytes
  let text
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, validBytes)) } catch {
    throw journalError('journal contains invalid UTF-8')
  }
  const records = []
  let generation, baseHash, baseIdentity, headHash, legacyIdentity = false
  for (const line of text ? text.slice(0, -1).split('\n') : []) {
    let record
    try { record = JSON.parse(line) } catch { throw journalError(`invalid committed journal line ${records.length + 1}`) }
    if (!isObject(record)) throw journalError('invalid journal record shape')
    const { checksum, ...payload } = record
    // Records written before the baseIdentity field existed carry six keys. A new
    // build must keep reading them, otherwise every upgrade bricks a live store
    // on "journal sequence or checksum mismatch" — the exact failure users hit on
    // a version bump. The identity guard is simply skipped for such records.
    const keys = Object.keys(payload)
    const legacyRecord = !Object.hasOwn(payload, 'baseIdentity') && keys.length === 6
    if (legacyRecord) legacyIdentity = true
    if (!(keys.length === 7 || legacyRecord) || payload.version !== 1
      || !generationPattern.test(payload.generation) || !hashPattern.test(payload.baseHash)
      || (!legacyRecord && !hashPattern.test(payload.baseIdentity))
      || payload.sequence !== records.length + 1 || !hashPattern.test(payload.parentHash)
      || checksum !== digest(payload)) throw journalError(`journal sequence or checksum mismatch at line ${records.length + 1}`)
    if (!records.length) { generation = payload.generation; baseHash = payload.baseHash; headHash = baseHash }
    // An older build could append identity-bearing records to a legacy prefix.
    // Adopt the first identity, then require every later identity to match it.
    // Checksums, sequence and parent hashes still validate the entire chain.
    if (!legacyRecord && baseIdentity === undefined) baseIdentity = payload.baseIdentity
    if (generation !== payload.generation || baseHash !== payload.baseHash
      || (!legacyRecord && baseIdentity !== payload.baseIdentity)
      || payload.parentHash !== headHash) throw journalError(`journal parent mismatch at line ${records.length + 1}`)
    validatePatch(payload.patch)
    records.push(record)
    headHash = checksum
  }
  if (tailBytes) warn(`maintenance persistence: ignoring ${tailBytes} uncommitted journal tail byte(s)`)
  return { exists: true, count: records.length, validBytes, bytes: bytes.length, tailBytes, records, generation, baseHash, baseIdentity, headHash, legacyIdentity }
}

function applyPatch(data, patch) {
  for (const op of patch) {
    const target = op.scope === 'root' ? data : data[op.scope]
    if (op.op === 'delete') delete target[op.key]
    else Object.defineProperty(target, op.key, { value: op.value, writable: true, configurable: true, enumerable: true })
  }
}

function tokenOf(journal) {
  return journal.count ? { generation: journal.generation, baseHash: journal.baseHash, sequence: journal.count, headHash: journal.headHash } : null
}

/**
 * Explicit repair for a store whose snapshot anchor and journal can no longer be
 * reconciled — typically left that way by an older, journal-less writer that kept
 * rewriting the snapshot while carrying a stale `_journal`.
 *
 * Deliberately NOT automatic: an anchor that no longer matches its data is
 * indistinguishable from tampering, and the store's contract is to fail closed
 * before replaying patches. Both originals are copied aside first; nothing is
 * deleted, so a wrong call is recoverable.
 */
export function repairMaintenanceStore() {
  return withMaintenanceLock(() => {
    assertNoMutation()
    return repairMaintenanceStoreLocked()
  })
}

function repairMaintenanceStoreLocked(reason = 'explicit repair') {
  const lock = path.resolve(maintenanceLedgerPath()) + '.lock'
  if (!maintenanceLocks.has(lock)) return false
  try { assertMaintenanceLock() } catch { return false }
  const file = maintenanceLedgerPath()
  if (!fs.existsSync(file)) return false
  let raw
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return false }
  if (!isObject(raw)) return false
  const { _journal, ...rest } = raw
  const data = { ...rest }
  data.libraries ||= {}
  if (!validLedger(data)) return false
  const stamp = crypto.randomUUID()
  let copied = false
  try {
    fs.copyFileSync(file, `${file}.repaired-${stamp}`, fs.constants.COPYFILE_EXCL)
    copied = true
  } catch {}
  if (!copied) return false
  const journal = maintenanceJournalPath()
  try {
    if (fs.existsSync(journal)) {
      fs.copyFileSync(journal, `${journal}.superseded-${stamp}`, fs.constants.COPYFILE_EXCL)
      fs.rmSync(journal, { force: true })
    }
  } catch { return false }
  try {
    writeCheckpoint({ data, journal: { exists: false, count: 0 }, legacyReplacement: false, meta: null }, data)
  } catch { return false }
  warn(`maintenance persistence: healed an unusable journal (${reason}); snapshot kept as maintenance.json.repaired-${stamp}`
    + (fs.existsSync(`${journal}.superseded-${stamp}`) ? `, journal kept as maintenance.journal.jsonl.superseded-${stamp}` : ''))
  return true
}

function readStoreLocked() {
  const file = maintenanceLedgerPath()
  const raw = readJson(file, null)
  if (readFailure(file)) throw new Error('maintenance ledger could not be read reliably')
  const exists = fs.existsSync(file)
  if (exists && !assertJsonShape(file, raw, validLedger)) throw new Error('invalid maintenance ledger')
  let snapshot
  try {
    snapshot = snapshotData(raw || { version: MAINTENANCE_LEDGER_VERSION, items: {}, libraries: {} })
  } catch (error) {
    if (error?.code !== 'DSH_MEMU_MAINTENANCE_JOURNAL_INVALID') throw error
    // With an empty journal there is nothing to replay, so an anchor that no
    // longer matches its data cannot cost anything: accept what is on disk and
    // re-anchor. A writer that ignores the protocol (an older build) rewrites the
    // snapshot on every cycle; without this the store flipped into a permanent
    // 5-minute error loop after any downgrade. A non-empty journal still refuses,
    // because there the anchor decides which base the patches belong to.
    const pending = readJournal()
    if (pending.count > 0) throw error
    if (!repairMaintenanceStoreLocked('anchor no longer matched its data while the journal was empty')) throw error
    return readStoreLocked()
  }
  const { data, meta } = snapshot
  const journal = readJournal()
  if (!exists && journal.exists) throw journalError('journal baseline is missing')
  if (meta && !journal.exists) throw journalError('anchored snapshot journal is missing')
  let covered = false
  let legacyReplacement = false
  if (journal.count) {
    if (!exists) throw journalError('journal baseline is missing')
    if (!meta) {
      // A complete old-format JSON image is an explicit legacy import. Never
      // replay a newer journal over it; keep the old bytes for manual recovery.
      legacyReplacement = true
      warn('maintenance persistence: legacy JSON image replaced the journal baseline; preserving the superseded journal on next write')
    } else if (meta.generation === journal.generation && meta.baseHash === journal.baseHash) {
      if (!journal.baseIdentity) {
        warn('maintenance persistence: journal predates the baseIdentity field; applying it without the file-identity guard')
      } else if (journal.baseIdentity !== baselineIdentity()) {
        // The snapshot is not the file these patches were appended to, so an
        // outside restore wins over the write-ahead log: never replay onto it.
        // Park the journal as a recovery artifact and re-anchor instead of
        // blocking the store forever (that turned every copy/reinstall/legacy
        // write into a permanent 5-minute error loop).
        if (!repairMaintenanceStoreLocked('checkpoint file was replaced outside the store')) {
          throw journalError('snapshot file was replaced; restore a complete image through the restore API')
        }
        return readStoreLocked()
      }
      for (const record of journal.records) applyPatch(data, record.patch)
    } else if (meta.previous && digest(meta.previous) === digest(tokenOf(journal))) {
      // Snapshot rename committed, but rotation did not. Its fresh generation
      // supersedes exactly this verified journal, never a merely similar one.
      covered = true
    } else throw journalError('journal does not match the snapshot generation or base hash')
  }
  return { data, meta, journal, covered, legacyReplacement, exists }
}

function syncDirectory() {
  let fd
  try { fd = fs.openSync(dataDir(), 'r'); fs.fsyncSync(fd) } catch (error) {
    if (!['EPERM', 'EACCES', 'EINVAL', 'ENOTSUP', 'EISDIR', 'EBADF'].includes(error?.code)) throw error
  } finally { if (fd !== undefined) fs.closeSync(fd) }
}

function rotateJournal() {
  assertMaintenanceLock()
  const file = maintenanceJournalPath()
  assertWritable(file)
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600)
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    fs.renameSync(tmp, file)
    syncDirectory()
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch {}
    throw error
  }
}

function writeCheckpoint(store, data = store.data) {
  assertMaintenanceLock()
  if (store.legacyReplacement) {
    const aside = `${maintenanceJournalPath()}.superseded-${crypto.randomUUID()}`
    fs.copyFileSync(maintenanceJournalPath(), aside, fs.constants.COPYFILE_EXCL)
    const fd = fs.openSync(aside, 'r+')
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    syncDirectory()
  }
  const anchor = { version: 1, generation: crypto.randomUUID(), baseHash: digest(data), previous: tokenOf(store.journal) }
  const snapshot = { ...data, _journal: { ...anchor, checksum: digest(anchor) } }
  // Create and sync the initial journal before publishing an anchored snapshot.
  // Thereafter a missing journal is data loss, never an empty pending queue.
  if (!store.journal.exists) rotateJournal()
  writeJson(maintenanceLedgerPath(), snapshot)
  syncDirectory()
  rotateJournal()
  return { generation: anchor.generation, checkpointedRecords: store.journal.count, pendingRecords: 0 }
}

/** Legacy readers/exporters must checkpoint before consuming maintenance.json. */
export function checkpointMaintenanceLedger({ ifExists = false } = {}) {
  return withMaintenanceLock(() => {
    assertNoMutation()
    const store = readStoreLocked()
    if (ifExists && !store.exists) return null
    return writeCheckpoint(store)
  })
}

/** Validate backup input without modifying either the backup or the live store. */
export function validateMaintenanceSnapshot(raw) {
  return snapshotData(raw).data
}

/** An explicit restore starts a fresh generation, even for identical JSON data. */
export function restoreMaintenanceSnapshot(raw) {
  const data = validateMaintenanceSnapshot(raw)
  return withMaintenanceLock(() => {
    assertNoMutation()
    return writeCheckpoint(readStoreLocked(), data)
  })
}

export function loadMaintenanceLedger() {
  return withMaintenanceLock(() => readStoreLocked().data)
}

function serializeParts(data) {
  return Object.fromEntries(['items', 'libraries', 'root'].map(scope => {
    const object = scope === 'root' ? data : data[scope] || {}
    return [scope, new Map(Object.keys(object).filter(key => scope !== 'root' || !reservedRoots.has(key))
      .map(key => [key, JSON.stringify(object[key])]).filter(([, value]) => value !== undefined))]
  }))
}

function diffParts(before, data) {
  const after = serializeParts(data)
  const patch = []
  for (const scope of ['items', 'libraries', 'root']) {
    for (const key of before[scope].keys()) if (!after[scope].has(key)) patch.push({ scope, key, op: 'delete' })
    for (const [key, value] of after[scope]) {
      if (before[scope].get(key) !== value) patch.push({ scope, key, op: 'set', value: JSON.parse(value) })
    }
  }
  return patch
}

function appendPatch(store, patch) {
  assertMaintenanceLock()
  const payload = { version: 1, generation: store.meta.generation, baseHash: store.meta.baseHash,
    baseIdentity: baselineIdentity(),
    sequence: store.journal.count + 1, parentHash: store.journal.headHash || store.meta.baseHash, patch }
  const record = { ...payload, checksum: digest(payload) }
  const bytes = Buffer.from(JSON.stringify(record) + '\n', 'utf8')
  const file = maintenanceJournalPath()
  assertWritable(file)
  // Windows append-only handles cannot truncate a torn suffix. The same-path
  // lock makes an explicit verified append offset safe on a read/write handle.
  const fd = fs.openSync(file, 'r+')
  try {
    // Only a suffix lacking the newline commit marker may be discarded. Every
    // complete line has already passed checksum/sequence/parent verification.
    if (store.journal.tailBytes) { fs.ftruncateSync(fd, store.journal.validBytes); fs.fsyncSync(fd) }
    let written = 0
    while (written < bytes.length) {
      assertMaintenanceLock()
      const count = fs.writeSync(fd, bytes, written, bytes.length - written, store.journal.validBytes + written)
      if (count <= 0) throw new Error('maintenance journal append made no progress')
      written += count
    }
    fs.fsyncSync(fd)
  } catch (error) {
    try { assertMaintenanceLock(); fs.ftruncateSync(fd, store.journal.validBytes); fs.fsyncSync(fd) } catch {
      warn('maintenance persistence: append outcome is uncertain; recovery must verify the journal before any write')
    }
    throw error
  } finally { fs.closeSync(fd) }
  syncDirectory()
  return { ...store.journal, count: payload.sequence, generation: payload.generation, baseHash: payload.baseHash,
    headHash: record.checksum, validBytes: store.journal.validBytes + bytes.length, bytes: store.journal.validBytes + bytes.length, tailBytes: 0 }
}

const checkpointDue = journal => journal.count >= MAINTENANCE_CHECKPOINT_RECORDS || journal.bytes >= MAINTENANCE_CHECKPOINT_BYTES

function mutateLocked(store, action) {
  assertNoMutation()
  const target = path.resolve(maintenanceLedgerPath())
  activeMutations.add(target)
  try {
    if (!store.meta || store.covered || store.legacyReplacement || store.journal.legacyIdentity || checkpointDue(store.journal)) {
      writeCheckpoint(store)
      store = readStoreLocked()
    }
    const before = serializeParts(store.data)
    const result = action(store.data)
    if (result && typeof result.then === 'function') throw new Error('maintenance mutations must be synchronous')
    if (!validLedger(store.data) || Object.hasOwn(store.data, '_journal')) throw new Error('invalid maintenance mutation shape')
    const patch = diffParts(before, store.data)
    if (patch.length) {
      store.journal = appendPatch(store, patch)
      if (checkpointDue(store.journal)) {
        // The patch is already durable. Report compaction failure without lying
        // about that commit; the next mutation must checkpoint before appending.
        try { writeCheckpoint(store) } catch (error) {
          warn(`maintenance persistence: checkpoint deferred after durable append (${error?.code || 'IO_ERROR'})`)
        }
      }
    }
    return result
  } finally { activeMutations.delete(target) }
}

export function mutateMaintenanceLedger(action) {
  return withMaintenanceLock(() => mutateLocked(readStoreLocked(), action))
}

// No entry text or source quotes live in this sidecar. Content changes invalidate an
// old review; injection counters do not. A persisted apply intent survives rescans.
export function syncMaintenanceCandidates(candidates, { now, scannedLibraries = [] } = {}) {
  return mutateMaintenanceLedger(ledger => {
    const seen = new Set()
    for (const candidate of candidates) {
      const key = maintenanceKey(candidate.libraryId, candidate.memoryId, candidate.reason)
      seen.add(key)
      let item = ledger.items[key]
      if (!item) item = ledger.items[key] = { ...candidate, key, state: 'pending', attempts: 0, createdAt: iso(now), nextReviewAt: iso(now), lastReviewedAt: null, lastCheckedAt: null, lease: null }
      if (item.entryRevision !== candidate.entryRevision && !item.applyIntent) {
        Object.assign(item, { entryRevision: candidate.entryRevision, state: 'pending', nextReviewAt: iso(now), retryAt: null, attempts: 0, reviewedEvidence: null, result: null, lease: null })
      }
      const sessionId = candidate.sessionId || null
      if (!item.applyIntent && !(Date.parse(item.lease?.until || '') > now)) {
        if (item.sessionId !== sessionId && (item.blockedReason === 'no-inherited-route' || item.result === 'snapshot-unavailable')) {
          Object.assign(item, { state: 'pending', nextReviewAt: iso(now), retryAt: null, attempts: 0, blockedReason: null, lastError: null, result: null })
        }
        item.sessionId = sessionId
      }
      const wasQualificationBlocked = item.qualificationBlocked
      item.qualificationBlocked = Boolean(candidate.blockedReason)
      if (candidate.blockedReason) {
        item.blockedReason = candidate.blockedReason
        if (!item.lease) item.state = 'blocked'
      } else if (wasQualificationBlocked) {
        Object.assign(item, { blockedReason: null, state: 'pending', nextReviewAt: iso(now) })
      } else if (item.state === 'settled') {
        Object.assign(item, { blockedReason: null, state: 'pending', nextReviewAt: iso(now) })
      }
      if (item.state !== 'settled') delete item.settledAt
    }
    const scanned = new Set(scannedLibraries)
    for (const item of Object.values(ledger.items)) {
      if (scanned.has(item.libraryId) && !seen.has(item.key) && !item.applyIntent && !(Date.parse(item.lease?.until || '') > now)) {
        // A rescan must neither backdate a new settlement nor invent a date for
        // legacy rows already settled without evidence of when that happened.
        if (item.state !== 'settled') item.settledAt = iso(now)
        Object.assign(item, { state: 'settled', result: 'no-longer-pending', lease: null, retryAt: null, blockedReason: null })
      }
    }
    return structuredClone(ledger)
  })
}

export function claimMaintenanceItem(key, { now, entryRevision, leaseMs = MAINTENANCE_LEASE_MS } = {}) {
  return mutateMaintenanceLedger(ledger => {
    const item = ledger.items[key]
    if (!item || item.entryRevision !== entryRevision || item.qualificationBlocked || item.state === 'settled') return null
    if (Date.parse(item.retryAt || '') > now || Date.parse(item.nextReviewAt || '') > now || Date.parse(item.lease?.until || '') > now) return null
    const recovered = Boolean(item.lease)
    const jobId = crypto.randomUUID()
    Object.assign(item, { state: 'inflight', blockedReason: null, lastCheckedAt: iso(now), lease: { jobId, until: iso(now + leaseMs) }, recoveredLeases: (item.recoveredLeases || 0) + Number(recovered) })
    delete item.settledAt
    ledger.libraries ||= {}
    ledger.libraries[item.libraryId] = { lastCheckedAt: iso(now) }
    return structuredClone(item)
  })
}

export function patchMaintenanceItem(key, jobId, patch, { now = Date.now() } = {}) {
  return mutateMaintenanceLedger(ledger => {
    const item = ledger.items[key]
    if (!item || (jobId && item.lease?.jobId !== jobId)) return null
    const settling = patch.state === 'settled' && item.state !== 'settled'
    Object.assign(item, patch)
    if (settling) item.settledAt = patch.settledAt || patch.lastReviewedAt || iso(now)
    else if (item.state !== 'settled') delete item.settledAt
    return structuredClone(item)
  })
}

export function deferMaintenanceItem(item, { now, result, evidenceHash, blockedReason = null, error = null, retry = false, intervalMs = MAINTENANCE_REVIEW_MS, modelReviewed = false } = {}) {
  const attempts = retry ? (item.attempts || 0) + 1 : 0
  // 非重试的延后按设置里的复核间隔（默认 12 小时）排下一次，而不是写死的 24 小时；
  // 重试仍是短退避，因为那条路说明这次没拿到结论，不是"下次再说"。
  const delay = retry ? Math.min(24 * 60, 2 ** Math.min(attempts, 10)) * 60_000 : Math.max(60_000, Number(intervalMs) || MAINTENANCE_REVIEW_MS)
  return patchMaintenanceItem(item.key, item.lease?.jobId, {
    state: blockedReason ? 'blocked' : retry ? 'retry' : 'deferred', lease: null,
    // 未调模型的本地 defer（证据不足/无变化）不刷新 lastReviewedAt，避免污染全局攒批闸门。
    lastReviewedAt: retry || blockedReason || !modelReviewed ? item.lastReviewedAt : iso(now), nextReviewAt: iso(now + delay),
    retryAt: retry ? iso(now + delay) : null, attempts, result: result || null,
    ...(evidenceHash === undefined ? {} : { reviewedEvidence: evidenceHash }),
    blockedReason, lastError: error ? String(error).slice(0, 240) : null,
  })
}

export function fairMaintenanceItems(ledger, { now, limit = 8 } = {}) {
  // Filter retry and live leases BEFORE quota. Persisted last-check clocks rotate
  // unchanged evidence and recovered failures away from the head of every library.
  const groups = new Map()
  for (const item of Object.values(ledger.items)) {
    if (item.state === 'settled' || item.qualificationBlocked || Date.parse(item.nextReviewAt || '') > now || Date.parse(item.retryAt || '') > now || Date.parse(item.lease?.until || '') > now) continue
    if (!groups.has(item.libraryId)) groups.set(item.libraryId, [])
    groups.get(item.libraryId).push(item)
  }
  const at = value => Date.parse(value || '') || 0
  for (const items of groups.values()) items.sort((a, b) => at(a.lastCheckedAt) - at(b.lastCheckedAt) || at(a.nextReviewAt) - at(b.nextReviewAt) || a.key.localeCompare(b.key))
  const libraries = [...groups.keys()].sort((a, b) => at(ledger.libraries?.[a]?.lastCheckedAt) - at(ledger.libraries?.[b]?.lastCheckedAt) || a.localeCompare(b))
  const selected = []
  while (selected.length < limit && libraries.some(id => groups.get(id).length)) {
    for (const id of libraries) {
      if (selected.length >= limit) break
      const item = groups.get(id).shift()
      if (item) selected.push(item)
    }
  }
  return structuredClone(selected)
}

export function maintenanceStatus({ libraryId = null, now = Date.now() } = {}) {
  const out = { total: 0, pending: 0, blocked: 0, inflight: 0, retry: 0, deferred: 0, settled: 0, byReason: {}, blockedReasons: {}, nextReviewAt: null, lastReviewedAt: null }
  for (const item of Object.values(loadMaintenanceLedger().items)) {
    if (libraryId !== null && item.libraryId !== libraryId) continue
    out.total += 1
    const state = item.state === 'inflight' && !(Date.parse(item.lease?.until || '') > now) ? 'pending' : item.state
    if (Object.hasOwn(out, state)) out[state] += 1
    out.byReason[item.reason] = (out.byReason[item.reason] || 0) + 1
    if (item.blockedReason) out.blockedReasons[item.blockedReason] = (out.blockedReasons[item.blockedReason] || 0) + 1
    if (state !== 'settled' && (!out.nextReviewAt || item.nextReviewAt < out.nextReviewAt)) out.nextReviewAt = item.nextReviewAt
    if (item.lastReviewedAt && (!out.lastReviewedAt || item.lastReviewedAt > out.lastReviewedAt)) out.lastReviewedAt = item.lastReviewedAt
  }
  return out
}

function maintenanceItemTimestamp(item) {
  // Old creation/review clocks are not evidence of a settlement date. Unknown
  // legacy dates fail safe: a newly settled old item gets a full retention term.
  const value = item?.settledAt
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return null
  const at = Date.parse(value)
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 19) === value.slice(0, 19) ? at : null
}

function settledRetentionCandidate(item, { cutoff, now }) {
  if (!item || item.state !== 'settled' || item.applyIntent) return false
  if (Date.parse(item.lease?.until || '') > now) return false
  const at = maintenanceItemTimestamp(item)
  return at !== null && at < cutoff
}

function registeredLibraryIds(listLibraries) {
  const libraries = listLibraries()
  // The registry's read-failure fallback is useful for UI reads, but is not
  // evidence that every library has been deleted. Archived libraries still exist.
  if (readFailure(path.join(dataDir(), 'state.json'))) throw new Error('library registry could not be read reliably')
  if (!Array.isArray(libraries) || libraries.some(item => !item || typeof item.id !== 'string' || !item.id)) throw new Error('invalid library registry')
  return new Set(libraries.map(item => item.id))
}

/** Remove only aged, settled maintenance metadata; never memory entries or apply intents. */
export function pruneSettledMaintenanceItems({ olderThanDays = 180, dryRun = true, now = Date.now(), listLibraries = listLibrariesAll } = {}) {
  const days = Number(olderThanDays)
  const current = Number(now)
  if (!Number.isFinite(days) || days <= 0) throw new Error('olderThanDays must be a positive number of days')
  if (!Number.isFinite(current)) throw new Error('now must be a finite timestamp')
  const cutoff = current - days * 86_400_000
  const registered = registeredLibraryIds(listLibraries)
  const initial = loadMaintenanceLedger()
  const candidates = Object.entries(initial.items)
    .filter(([, item]) => settledRetentionCandidate(item, { cutoff, now: current }))
    .map(([key, item]) => ({ key, revision: evidenceRevision(item), orphaned: !registered.has(item.libraryId) }))
  const orphanedCandidates = candidates.filter(item => item.orphaned).map(item => item.key)
  const base = { dryRun: dryRun !== false, olderThanDays: days, candidates: candidates.map(item => item.key), orphanedCandidates, orphanedCandidateCount: orphanedCandidates.length }
  if (dryRun !== false || candidates.length === 0) return { ...base, removed: [], revalidated: [], orphanedRemoved: [], orphanedRemovedCount: 0 }
  const removed = []
  const revalidated = []
  const orphanedRemoved = []
  withMaintenanceLock(() => {
    const store = readStoreLocked()
    const ledger = store.data
    const currentRegistered = registeredLibraryIds(listLibraries)
    for (const candidate of candidates) {
      const item = ledger.items[candidate.key]
      if (!settledRetentionCandidate(item, { cutoff, now: current })
        || evidenceRevision(item) !== candidate.revision
        || (!currentRegistered.has(item.libraryId)) !== candidate.orphaned) {
        revalidated.push(candidate.key)
        continue
      }
      removed.push(candidate.key)
      if (candidate.orphaned) orphanedRemoved.push(candidate.key)
    }
    if (removed.length > 0) mutateLocked(store, data => {
      for (const key of removed) delete data.items[key]
    })
  })
  return { ...base, removed, revalidated, orphanedRemoved, orphanedRemovedCount: orphanedRemoved.length }
}
