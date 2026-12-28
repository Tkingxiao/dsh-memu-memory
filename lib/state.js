import fs from 'node:fs'
import path from 'node:path'
import {
  dataDir, librariesDir, indexDir, memoryRefKey,
  ensureDir, readJson, readFailure, readFailuresUnder, writeJson, withFileLock, assertJsonShape, warn, stamp, shortHash, libraryIdForScope, isSafeId,
  retryStoreWrite,
} from './paths.js'
import {
  createBackup, deleteBackupEntry, listBackupEntries, restoreFromBackup,
} from './backup.js'
import { createBoundedCache } from './bounded-cache.js'
import { migrateIndexVisibility } from './visibility.js'
import { memuDbFor, memuGlobalDbFor, removeActiveLibrary } from './vector-profile.js'
import { BASE_AROUSAL, normalizeEmotion, derivedValence } from './mood.js'
import { localCalendarDay } from './temporal.js'
import { normalizeMemoryContext } from './context.js'
import { libraryAccessible } from './integration-access.js'
import { scopeGenerationOf } from './consolidation-ledger.js'
import { assertTrustedEntry } from './path-safety.js'
import { buildDefaultSettings, REMOVED_LEGACY_SETTING_KEYS } from './settings-schema.js'
import {
  ensureJsonMigratedToSqlite,
  syncIndexToSqlite,
  syncStateToSqlite,
  removeLibraryFromSqlite,
  resetSqliteMigrationCache,
} from './sqlite-store.js'
import {
  createObservationBuffer, mergeObservationPatch, INDEX_OBSERVATION_FIELDS, createIndexWriter,
  validMemoryIndex, withoutObservationFields, mergeState, stripFishProjectionEvidence,
  createPolicyStore, DEFAULT_FOLDER_POLICY, normalizeCwd, policyFor, createSessionStateStore,
  createStateStore, createIndexRepository,
  createLibraryFileStore, createBackupStore, messageChannelOf, detectDomain,
  RETRYABLE_FLUSH_CODES,
} from './storage/index.js'
import { createLibraryService, ARCHIVE_REVIVE_FRESH_MS } from './application/library-service.js'

export { INDEX_OBSERVATION_FIELDS, messageChannelOf, detectDomain }
export { ARCHIVE_REVIVE_FRESH_MS, DEFAULT_FOLDER_POLICY, normalizeCwd }

const STATE_FILE = () => path.join(dataDir(), 'state.json')
const GLOBAL_DB = () => path.join(dataDir(), 'global.sqlite3')
const GLOBAL_INDEX = () => path.join(indexDir(), 'global.json')

// Guard the memory index tree against junction/symlink redirection. Absent
// index/ or files are allowed (they are created by the normal write path);
// an existing linked root or target that resolves outside the data root throws.
function assertManagedIndexFile(file) {
  const root = path.resolve(dataDir())
  const indexRoot = assertTrustedEntry(indexDir(), root, { kind: 'directory', label: 'memory index directory' })
  const boundary = indexRoot ? indexRoot.real : root
  // kind 'any': wrong-type entries (e.g. a directory simulating EISDIR) must
  // still reach the normal read/repair path; only links/escapes are rejected.
  assertTrustedEntry(file, boundary, { label: 'memory index file' })
}

const libraryFileStore = createLibraryFileStore({ dataDir, librariesDir, indexDir })

export { REMOVED_LEGACY_SETTING_KEYS }

export const DEFAULT_SETTINGS = buildDefaultSettings()

// Bookkeeping writes are coalesced to avoid repeated full state.json rewrites.
// Memory indexes deliberately bypass this cache; the store validates mtime/size
// and merges pending books under the file lock so other processes are preserved.
const stateStore = createStateStore({
  stateFile: STATE_FILE,
  stateDir: dataDir,
  readJson,
  readFailure,
  writeJson,
  withFileLock,
  assertJsonShape,
  mergeState,
  defaultSettings: DEFAULT_SETTINGS,
  stripFishProjectionEvidence,
  ensureJsonMigratedToSqlite,
  syncStateToSqlite,
  flushObservations: flushIndexObservations,
  warn,
  bumpMemoryRevision,
  noteMemoryWrite,
})

export function loadState() {
  return stateStore.loadState()
}

export function saveState(state) {
  return stateStore.saveState(state)
}

export function updateState(fn) {
  return stateStore.updateState(fn)
}

const policyStore = createPolicyStore({ loadState, updateState, stamp, defaultSettings: DEFAULT_SETTINGS })
const sessionStateStore = createSessionStateStore({
  loadState,
  saveState,
  updateState,
  flushState,
  pendingCacheExternallyChanged: () => stateStore.pendingCacheExternallyChanged(),
  isReadFailureFallback: () => stateStore.isReadFailureFallback(),
  updateMergedLocked: (mutator, options) => stateStore.updateMergedLocked(mutator, options),
  stamp,
  warn,
  memoryRefKey,
  scopeGenerationOf,
  normalizeCwd,
  policyFor,
  libraryAccessible,
  detectDomain,
  messageChannelOf,
  restoreLibrary,
  adoptDefaultLibrary,
  ensureLibraryForCwd,
  normalizeMemoryContext,
  normalizeEmotion,
  derivedValence,
  baseArousal: BASE_AROUSAL,
  localCalendarDay,
})

/** Writes any pending bookkeeping change now. Safe to call when clean. */
export function flushState() {
  return stateStore.flushState()
}

export function getSettings() {
  return policyStore.getSettings()
}

/**
 * Files that failed to read and are now write-protected, plus quarantined
 * copies left behind. Surfaced by `memu_status` so a silent storage fault is
 * visible instead of becoming "my memories vanished".
 */
export function storageHealth() {
  const issues = readFailuresUnder(dataDir()).map((failure) => {
    const relative = path.relative(dataDir(), failure.file).replace(/\\/g, '/')
    const { file, ...rest } = failure
    return { file: relative, ...rest }
  })
  const quarantined = []
  for (const [dir, prefix] of [[dataDir(), ''], [indexDir(), 'index/']]) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (name.includes('.corrupt-')) quarantined.push(`${prefix}${name}`)
      }
    } catch {}
  }
  return { issues, quarantined }
}

// The default is deliberately the self-contained path: a fresh install must be
// able to remember without MemU, Ollama, or any vendor key.
export function getMemoryBackend() {
  return loadState().settings?.memoryBackend === 'api' ? 'api' : 'agent'
}

// Single route authority for automatic memory reads and writes.
export function effectiveVectorRoute(settings = loadState().settings) {
  if (settings?.memoryBackend !== 'api') return 'lexical'
  return settings?.vectorSource === 'api' ? 'remote-api' : 'managed-local'
}

export function vectorBackendEnabled(settings = loadState().settings) {
  return effectiveVectorRoute(settings) !== 'lexical'
}

/** 后台复核节奏：小时 → 毫秒；缺省/非法值回到 12 小时。 */
export function reviewIntervalMs(settings = loadState().settings) {
  const hours = Number(settings?.reviewIntervalHours)
  return Math.max(1, Number.isFinite(hours) ? hours : 12) * 3_600_000
}

/** 每批复核条目数；缺省/非法值回到 8，不设上限。 */
export function reviewBatchSize(settings = loadState().settings) {
  const size = Number(settings?.reviewBatchSize)
  return Math.max(1, Math.floor(Number.isFinite(size) ? size : 8))
}

export function updateSettings(patch) {
  return policyStore.updateSettings(patch)
}

/**
 * The prompt pages a user can edit and assign. Ids are used as file suffixes and
 * as session domains, so they are restricted to a slug alphabet; `general` is
 * implicit (the base prompt) and never appears here.
 */
export function getPromptDomains() {
  return policyStore.getPromptDomains()
}

export function addPromptDomain(id) {
  return policyStore.addPromptDomain(id)
}

export function removePromptDomain(id) {
  return policyStore.removePromptDomain(id)
}

export function getWorkspacePolicy(scopeKey) {
  return policyStore.getWorkspacePolicy(scopeKey)
}

/**
 * The folder policy is a ceiling, not an initial value. `sessions[].useLibrary`
 * records what the user chose for that conversation; the folder decides how far
 * that choice can go. Storing the wish and computing the effect separately is
 * what lets re-enabling a folder restore each conversation's own choice instead
 * of flipping everything back on.
 */
export function effectiveScope(binding, policy = null) {
  return policyStore.effectiveScope(binding, policy)
}

export function listWorkspacePolicies() {
  return policyStore.listWorkspacePolicies()
}

export function setWorkspacePolicy(scopeKey, patch = {}) {
  return policyStore.setWorkspacePolicy(scopeKey, patch)
}

const libraryService = createLibraryService({
  loadState,
  saveState,
  normalizeCwd,
  libraryIdForScope,
  shortHash,
  isSafeId,
  stamp,
  now: Date.now,
  pathExists: path => fs.existsSync(path),
  ensureLibraryDirectory: () => ensureDir(librariesDir()),
  removeActiveLibrary,
  discardIndexObservation: id => observationBuffer.discard(path.join(indexDir(), `${id}.json`)),
  removeLibraryFiles,
  removeLibraryFromSqlite,
})

export function listLibraries() {
  return libraryService.listLibraries()
}

export function listLibrariesAll() {
  return libraryService.listLibrariesAll()
}

export function listArchivedLibraries() {
  return libraryService.listArchivedLibraries()
}

export function libraryScopeMissing(lib) {
  return libraryService.libraryScopeMissing(lib)
}

export function deleteLibrary(id, { force = false } = {}) {
  return libraryService.deleteLibrary(id, { force })
}

function removeLibraryFiles(id, { activeVectorDb } = {}) {
  return libraryFileStore.removeLibraryFiles(id, { activeVectorDb })
}

export function getLibrary(id) {
  return libraryService.getLibrary(id)
}

function uniqueLibraryId(state, scopeKey) {
  return libraryService.uniqueLibraryId(state, scopeKey)
}

export function createLibrary({ name, scopeKey, cwd } = {}) {
  return libraryService.createLibrary({ name, scopeKey, cwd })
}

export function ensureLibraryForCwd(cwd) {
  return libraryService.ensureLibraryForCwd(cwd)
}

export function renameLibrary(id, name) {
  return libraryService.renameLibrary(id, name)
}

export function adoptDefaultLibrary(libraryId, cwd) {
  return libraryService.adoptDefaultLibrary(libraryId, cwd)
}

export function inUseLibraryIds(state = null) {
  return libraryService.inUseLibraryIds(state)
}

export function archivedWhileInUse(lib, { inUse = false, now = Date.now() } = {}) {
  return libraryService.archivedWhileInUse(lib, { inUse, now })
}

export function archiveLibrary(id, { by = 'user' } = {}) {
  return libraryService.archiveLibrary(id, { by })
}

export function restoreLibrary(id) {
  return libraryService.restoreLibrary(id)
}

export function getSessionBinding(sessionId) {
  return sessionStateStore.getSessionBinding(sessionId)
}

export function setSessionBinding(sessionId, patch) {
  return sessionStateStore.setSessionBinding(sessionId, patch)
}

export function sessionMemoryRefAt(sessionId, number) {
  return sessionStateStore.sessionMemoryRefAt(sessionId, number)
}

export function registerSessionMemoryRefs(sessionId, refs) {
  return sessionStateStore.registerSessionMemoryRefs(sessionId, refs)
}

export function ensureSession(sessionId, { cwd, agentPreset, messageSource, libraryId = null, createLibrary = true } = {}) {
  return sessionStateStore.ensureSession(sessionId, { cwd, agentPreset, messageSource, libraryId, createLibrary })
}

export function deleteSessionBinding(sessionId) {
  return sessionStateStore.deleteSessionBinding(sessionId)
}

export function recentMemoryRefs(binding, memoryClock, dedupeTurns) {
  return sessionStateStore.recentMemoryRefs(binding, memoryClock, dedupeTurns)
}

export function markInjectedRefs(sessionId, refs, memoryClock, options = {}) {
  return sessionStateStore.markInjectedRefs(sessionId, refs, memoryClock, options)
}

export function rememberPendingInjection(sessionId, record = {}) {
  return sessionStateStore.rememberPendingInjection(sessionId, record)
}

export function findPendingInjection(sessionId, digest, messageId = null) {
  return sessionStateStore.findPendingInjection(sessionId, digest, messageId)
}

export function forgetPendingInjection(sessionId, messageId) {
  return sessionStateStore.forgetPendingInjection(sessionId, messageId)
}

export function markInjected(sessionId, ids, turn) {
  return sessionStateStore.markInjected(sessionId, ids, turn)
}

export function setRecallError(sessionId, message) {
  return sessionStateStore.setRecallError(sessionId, message)
}

export function setInboundError(sessionId, message) {
  return sessionStateStore.setInboundError(sessionId, message)
}

export function releaseInjected(sessionId) {
  return sessionStateStore.releaseInjected(sessionId)
}

export function markReinjectPending(sessionId) {
  return sessionStateStore.markReinjectPending(sessionId)
}

export function clearReinjectPending(sessionId) {
  return sessionStateStore.clearReinjectPending(sessionId)
}

export function getActiveCue(sessionId) {
  return sessionStateStore.getActiveCue(sessionId)
}

export function armCue(sessionId, cue) {
  return sessionStateStore.armCue(sessionId, cue)
}

export function consumeCue(sessionId, cueId) {
  return sessionStateStore.consumeCue(sessionId, cueId)
}

export function setSessionMood(sessionId, mood) {
  return sessionStateStore.setSessionMood(sessionId, mood)
}

export function getSessionMood(sessionId) {
  return sessionStateStore.getSessionMood(sessionId)
}

export function setLastSleepAt(sessionId, at) {
  return sessionStateStore.setLastSleepAt(sessionId, at)
}

export function getLastSleepAt(sessionId) {
  return sessionStateStore.getLastSleepAt(sessionId)
}

export function listSessionBindings() {
  return sessionStateStore.listSessionBindings()
}

export function isInternalSessionBinding(binding, sessionId = '') {
  return sessionStateStore.isInternalSessionBinding(binding, sessionId)
}

export function touchSession(sessionId) {
  return sessionStateStore.touchSession(sessionId)
}

export function getCycleState() {
  return loadState().cycle || {}
}

export function setCycleState(patch) {
  return updateState((state) => {
    state.cycle = { ...(state.cycle || {}), ...(patch || {}) }
    return state
  }).cycle
}

export function wasAnniversaryShown(sessionId, memoryId, dayKey) {
  return sessionStateStore.wasAnniversaryShown(sessionId, memoryId, dayKey)
}

export function markAnniversaryShown(sessionId, memoryId, dayKey) {
  return sessionStateStore.markAnniversaryShown(sessionId, memoryId, dayKey)
}

export function wasOpenLoopRemindedToday(sessionId, memoryId, now = new Date()) {
  return sessionStateStore.wasOpenLoopRemindedToday(sessionId, memoryId, now)
}

export function markOpenLoopReminded(sessionId, memoryId, at = new Date()) {
  return sessionStateStore.markOpenLoopReminded(sessionId, memoryId, at)
}

export function recordInjectionRollback(sessionId, { hostTurn, ids = [], guideKey = null, nudgeIds = [], anniversaryIds = [] } = {}) {
  return sessionStateStore.recordInjectionRollback(sessionId, { hostTurn, ids, guideKey, nudgeIds, anniversaryIds })
}

export function rollbackInjectionForTurn(sessionId, hostTurn, { messageIds = [], epoch = null } = {}) {
  return sessionStateStore.rollbackInjectionForTurn(sessionId, hostTurn, { messageIds, epoch })
}

export function revokeAcceptedInjections(sessionId, messageIds, { guideLost = false, anchorLost = false } = {}) {
  return sessionStateStore.revokeAcceptedInjections(sessionId, messageIds, { guideLost, anchorLost })
}

export function consumeInjectionRollback(sessionId, hostTurn) {
  return sessionStateStore.consumeInjectionRollback(sessionId, hostTurn)
}

export function memoryDbPath(libraryId) {
  ensureDir(librariesDir())
  return effectiveVectorRoute() === 'managed-local' ? memuDbFor(libraryId) : path.join(librariesDir(), `${libraryId}.sqlite3`)
}

export function globalDbPath() {
  ensureDir(dataDir())
  return effectiveVectorRoute() === 'managed-local' ? memuGlobalDbFor() : GLOBAL_DB()
}

// 纯观测字段（injectCount / lastInjectAt / accessCount / lastAccessAt）不改变召回
// 结果，但每轮注入都整库写盘会在数千条规模上产生数 MB 的同步序列化。缓冲器持有
// overlay、防抖定时器、暂停与批次引用；state 只负责索引路径、缓存和持久化回调。
const observationBuffer = createObservationBuffer({
  persist(record) {
    indexRepository.persistObservation(record)
  },
  warn,
  isRetryable: code => RETRYABLE_FLUSH_CODES.includes(code),
})

const indexRepository = createIndexRepository({
  stateFile: STATE_FILE,
  globalIndexFile: GLOBAL_INDEX,
  indexDir,
  createBoundedCache,
  createIndexWriter,
  assertManagedFile: assertManagedIndexFile,
  INDEX_OBSERVATION_FIELDS,
  withoutObservationFields,
  validMemoryIndex,
  mergeObservationPatch,
  observationBuffer,
  localCalendarDay,
  migrateIndexVisibility,
  isSafeId,
  readJson,
  writeJson,
  assertJsonShape,
  readFailure,
  withFileLock,
  retryStoreWrite,
  syncIndexToSqlite,
  resetSqliteMigrationCache,
  stamp,
  warn,
})

const backupStore = createBackupStore({
  createBackup,
  restoreFromBackup,
  listBackupEntries,
  deleteBackupEntry,
  flushState,
  flushIndexObservations,
  clearCaches,
  observationBuffer,
  stamp,
})

function noteMemoryWrite(kind, libraryId) {
  return indexRepository.noteMemoryWrite(kind, libraryId)
}

export function memoryEntrySemanticHash(entry) { return indexRepository.memoryEntrySemanticHash(entry) }
export function sameEntrySemantics(a, b) { return indexRepository.sameEntrySemantics(a, b) }
export function indexCacheStats() { return indexRepository.indexCacheStats() }
export function indexDataRevision(index) { return indexRepository.indexDataRevision(index) }
export function indexReadRevision(index) { return indexRepository.indexReadRevision(index) }
export function bumpMemoryRevision() { return indexRepository.bumpMemoryRevision() }
export function memoryRevision() { return indexRepository.memoryRevision() }
export function noteMemoryBeat() { return indexRepository.noteMemoryBeat() }
export function syncActivity() { return indexRepository.syncActivity() }
export function memoryStamp() { return indexRepository.memoryStamp() }
export function onPrivateIndexWrite(listener) { return indexRepository.onPrivateIndexWrite(listener) }
export function onClearCaches(listener) { return indexRepository.onClearCaches(listener) }
export function stageIndexObservation(options = {}) { return indexRepository.stageIndexObservation(options) }
export function flushIndexObservations() { return indexRepository.flushIndexObservations() }
export function privateIndexBatchSnapshot(batchToken) { return indexRepository.privateIndexBatchSnapshot(batchToken) }
export function deferIndexBatchEffect(batchToken, effect) { return indexRepository.deferIndexBatchEffect(batchToken, effect) }
export async function withPrivateIndexBatch(libraryId, fn) { return indexRepository.withPrivateIndexBatch(libraryId, fn) }
export function loadPrivateIndex(libraryId, options = {}) { return indexRepository.loadPrivateIndex(libraryId, options) }
export function readPrivateIndex(libraryId) { return indexRepository.readPrivateIndex(libraryId) }
export function savePrivateIndex(libraryId, index, options = {}) { return indexRepository.savePrivateIndex(libraryId, index, options) }
export function loadGlobalIndex(options = {}) { return indexRepository.loadGlobalIndex(options) }
export function readGlobalIndex() { return indexRepository.readGlobalIndex() }
export function saveGlobalIndex(index, options = {}) { return indexRepository.saveGlobalIndex(index, options) }
export function summarizeIndex(index) { return indexRepository.summarizeIndex(index) }
export function updatePrivateIndex(libraryId, mutator, options = {}) { return indexRepository.updatePrivateIndex(libraryId, mutator, options) }
export function updatePrivateEntry(libraryId, id, mutator, options = {}) { return indexRepository.updatePrivateEntry(libraryId, id, mutator, options) }
export function updateGlobalIndex(mutator, options = {}) { return indexRepository.updateGlobalIndex(mutator, options) }
export function newMemoryId(prefix = 'mem') { return indexRepository.newMemoryId(prefix) }
export function sweepMemoryReferences(entries, removedIds) { return indexRepository.sweepMemoryReferences(entries, removedIds) }

/**
 * Creates a managed backup of the local memory stores (plugin state, indexes,
 * prompts, attachments, the vector journal and every MemU database), then keeps
 * the newest BACKUP_KEEP complete ones. Retention, staging, checksums, atomic
 * publish and the shared lock all live in lib/backup.js so there is exactly one
 * place that decides what a backup is and which backup may be deleted.
 *
 * Returns the published directory: callers (engine switch, library delete,
 * scripts) treat the return value as a path.
 */
export async function backupDatabases(options = {}) {
  return backupStore.backupDatabases(options)
}

/** What the last backup/restore/prune did, so the outcome stays observable. */
export function lastBackupReportView() {
  return backupStore.lastBackupReportView()
}

/** Newest first, including entries that failed to complete (reported, never deleted). */
export function listBackups() {
  return backupStore.listBackups()
}

/** Removes one backup directory. The name is validated, never used as a path. */
export function deleteBackup(name) {
  return backupStore.deleteBackup(name)
}

/**
 * Puts a backup back. The target is leased and its whole inventory is verified
 * before anything is written; the live root is saved as a safety backup next;
 * only then are files replaced. Failure leaves a recovery path: the safety
 * backup holds the state that was replaced and retention may not delete it.
 * A backup that predates the vector journal also retires the stale live
 * vector-active pointer, so recall falls back to text instead of querying
 * databases that no longer match the restored index.
 */
export async function restoreBackup(name, { beforeRestore = null, keep = undefined } = {}) {
  return backupStore.restoreBackup(name, { beforeRestore, keep })
}

/** Drops the in-memory mirrors so the next read comes from disk. */
export function clearCaches() {
  stateStore.clearCaches()
  indexRepository.clearCaches()
}

/**
 * Explicit session-binding cleanup. Idle time is not an automatic deletion trigger;
 * this is a dry-run-first maintenance call. A binding with no parseable lastTurnAt
 * is never a candidate.
 */
/**
 * Session-binding garbage collection.
 *
 * This deletes bindings, which is not recoverable. Three guards, because the old
 * version had none and a `--days 0` invocation wiped every binding in the store:
 *
 *   · `olderThanDays` must be strictly positive. Zero/negative is a mistake, not a
 *     "clean everything" request, so it throws instead of quietly becoming one.
 *   · `isBusy(sessionId)` lets the caller veto a candidate: a session with a live
 *     consolidation lease is in the middle of writing, and lastTurnAt is not the only
 *     clock that matters.
 *   · the apply pass re-reads each candidate inside `updateState`. A dry-run and an
 *     apply are two separate loads, and a conversation that woke up in between must
 *     not be deleted on the strength of the earlier snapshot.
 */
export function pruneSessionBindings({ olderThanDays = 30, dryRun = true, now = Date.now(), isBusy = null } = {}) {
  return sessionStateStore.pruneSessionBindings({ olderThanDays, dryRun, now, isBusy })
}
