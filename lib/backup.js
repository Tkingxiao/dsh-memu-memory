import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createBoundedCache } from './bounded-cache.js'
import { ENGINE_VERSION } from './builtin-engine.js'
import { snapshotSqliteDatabase } from './sqlite-store.js'
import { strictDescendant, trustedDirectory, trustedEntry, trustedFile } from './path-safety.js'
import {
  backupsDir, dataDir, ensureDir, indexDir, isSafeId, librariesDir, evidenceDir,
  readJson, warn, writeJson, withFileLock,
} from './paths.js'

/**
 * Local-vector backup policy - safe latest-three backup retention.
 *
 * One rule, one place. Every managed backup of the current data root is created
 * by createBackup(), published atomically, and only then may the oldest
 * complete backups beyond BACKUP_KEEP be deleted. Create, delete, restore and
 * prune share a single lock, so the safety backup a restore just made can never
 * collect the very directory that restore is reading from.
 *
 * Invariants:
 *  1. A failed or interrupted creation deletes nothing. The backup is built in
 *     backups/.staging/<name>.<pid>.<rand>, hashed file by file, given its
 *     manifest last (the completion marker) and only then renamed into place.
 *  2. Only directories that prove themselves complete are ever deleted.
 *     Corrupt, half-written, foreign, linked or unknown entries are reported
 *     and left exactly where they are.
 *  3. Ordering is the verified manifest createdAt plus a unique id - never an
 *     mtime that a copy or a clock change can reorder.
 *  4. A lease pins the directory a restore (or migration) is about to read, so
 *     prune cannot remove it mid-flight; going briefly over the limit is
 *     allowed and is reclaimed as soon as the operation finishes.
 *  5. A recursive delete re-checks realpath containment and refuses links
 *     before it removes a single byte.
 *  6. SQLite is snapshotted only by SQLite's own backup API via Node's built-in
 *     node:sqlite. A live db+wal+shm is never copied by hand: if node:sqlite
 *     cannot prove a consistent snapshot, the backup fails instead of publishing
 *     a copy that would restore as silent corruption. Only a zero-byte
 *     placeholder (no page, no WAL frame) may be copied.
 */

export const BACKUP_KEEP = 3
export const BACKUP_SCHEMA = 2

// Timestamp name of a published backup, optionally suffixed for uniqueness
// within the same millisecond. Anything else in backups/ is not a managed
// backup and is never counted or deleted by retention.
const MANAGED_NAME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}Z(-[A-Za-z0-9]+)*$/
const SQLITE_MAGIC = 'SQLite format 3' + String.fromCharCode(0)
const BACKSLASH = String.fromCharCode(92)
const STAGING_TTL_MS = 30 * 60 * 1000
const LEASE_TTL_MS = 15 * 60 * 1000
const RETRY_MS = 8

const stagingRoot = () => path.join(backupsDir(), '.staging')
const leaseFile = () => path.join(backupsDir(), '.leases.json')
const lockAnchor = () => path.join(backupsDir(), '.backup')
const stateFile = () => path.join(dataDir(), 'state.json')
const globalDbFile = () => path.join(dataDir(), 'global.sqlite3')
const unifiedDbFile = () => path.join(dataDir(), 'memu-unified.sqlite3')
const lexiconRoot = () => path.join(dataDir(), 'lexicon')
const vectorActiveFile = () => path.join(indexDir(), 'vector-active.json')

function isoStamp() { return new Date().toISOString() }
function pause(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

function statOrNull(file) {
  try { return fs.lstatSync(file) } catch { return null }
}

function readdirSafe(dir, options) {
  try { return fs.readdirSync(dir, options) } catch { return [] }
}

function realpathOrNull(file) {
  try { return fs.realpathSync.native(file) } catch { return null }
}

function samePath(a, b) {
  const left = path.resolve(String(a))
  const right = path.resolve(String(b))
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

function isBackupDirectoryPath(real, name) {
  // Resolve configured-root aliases (including Windows 8.3 names), but never
  // follow a redirected backups/ directory or a redirected backup entry.
  const root = realpathOrNull(dataDir())
  const parent = statOrNull(backupsDir())
  return Boolean(real && root && parent?.isDirectory() && !parent.isSymbolicLink()
    && samePath(real, path.join(root, 'backups', name)))
}

function managedPath(target, label = 'managed path') {
  const root = path.resolve(dataDir())
  const absolute = path.resolve(String(target))
  if (absolute !== root && !strictDescendant(absolute, root)) {
    throw new Error(`backup refuses ${label}: it is outside the data root`)
  }
  const rootReal = realpathOrNull(root)
  if (!rootReal) throw new Error('backup refuses ' + label + ': the data root is unavailable')
  const parts = path.relative(root, absolute).split(path.sep).filter(Boolean)
  let current = root
  for (let index = 0; index < parts.length - 1; index += 1) {
    current = path.join(current, parts[index])
    const info = statOrNull(current)
    if (!info) break
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error(`backup refuses ${label}: its parent is linked or not a directory`)
    }
    const trusted = trustedDirectory(current, root)
    if (!trusted || !strictDescendant(trusted.real, rootReal)) {
      throw new Error(`backup refuses ${label}: its parent resolves outside the data root`)
    }
  }
  const info = statOrNull(absolute)
  if (info) {
    if (info.isSymbolicLink()) throw new Error(`backup refuses ${label}: it is a symbolic link`)
    const trusted = trustedEntry(absolute, root)
    if (!trusted) throw new Error(`backup refuses ${label}: it resolves outside the data root`)
  }
  return absolute
}

function managedDirectoryOptional(target, label) {
  const absolute = managedPath(target, label)
  const info = statOrNull(absolute)
  if (!info) return null
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`backup refuses ${label}: not a real directory or is a symbolic link`)
  const trusted = trustedDirectory(absolute, dataDir())
  if (!trusted) throw new Error(`backup refuses ${label}: it resolves outside the data root`)
  return trusted
}

function assertManagedTreeNotRedirected(target, label, { allowOrdinaryFile = false } = {}) {
  const absolute = managedPath(target, label)
  const info = statOrNull(absolute)
  if (!info) return 'missing'
  if (info.isSymbolicLink()) throw new Error(`backup refuses ${label}: it is a symbolic link`)
  if (!info.isDirectory()) {
    if (allowOrdinaryFile && info.isFile()) return 'file'
    throw new Error(`backup refuses ${label}: not a real directory or is a symbolic link`)
  }
  const root = trustedDirectory(absolute, dataDir())
  if (!root) throw new Error(`backup refuses ${label}: it resolves outside the data root`)
  const pending = [root.path]
  while (pending.length) {
    const dir = pending.pop()
    for (const item of readdirSafe(dir, { withFileTypes: true })) {
      const child = path.join(dir, item.name)
      const entry = statOrNull(child)
      if (!entry) continue
      if (entry.isSymbolicLink()) throw new Error(`backup refuses ${label}: it contains a nested symbolic link`)
      if (!entry.isDirectory()) continue
      const trusted = trustedDirectory(child, dataDir())
      if (!trusted) throw new Error(`backup refuses ${label}: a nested directory resolves outside the data root`)
      pending.push(trusted.path)
    }
  }
  return 'directory'
}

function optionalBackupDirectory(target, label, allowUnavailableOptionalTrees) {
  const info = statOrNull(target)
  if (!info) return null
  if (allowUnavailableOptionalTrees && info.isFile() && !info.isSymbolicLink()) return null
  return managedDirectoryOptional(target, label)
}

function managedFileOptional(target, label) {
  const absolute = managedPath(target, label)
  const info = statOrNull(absolute)
  if (!info) return null
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`backup refuses ${label}: not a regular file or is a symbolic link`)
  const trusted = trustedFile(absolute, dataDir())
  if (!trusted) throw new Error(`backup refuses ${label}: it resolves outside the data root`)
  return trusted
}

function readJsonQuiet(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

// Retention repeatedly checks the same immutable backup files. Cache only their
// verified digests; live stores, SQLite snapshots and explicit verification never
// use this path. Nanosecond ctime also detects same-size edits with restored mtime.
const retentionDigests = createBoundedCache({ name: 'backupRetentionDigests', maxBytes: 2 * 1024 * 1024, maxEntries: 4096, ttlMs: 120000 })
function retentionChecksum(file) {
  const identity = info => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
  const before = fs.lstatSync(file, { bigint: true })
  if (!before.isFile() || before.isSymbolicLink()) throw new Error('backup refuses non-file or symbolic link')
  // Filesystems without a usable change time or file id take the full hash path.
  const cacheable = before.ino !== 0n && typeof before.ctimeNs === 'bigint' && before.ctimeNs > 0n
  const key = JSON.stringify([file, identity(before)])
  const cached = cacheable ? retentionDigests.get(key) : null
  if (cached) return cached
  const digest = sha256File(file)
  const after = fs.lstatSync(file, { bigint: true })
  if (!after.isFile() || after.isSymbolicLink() || identity(before) !== identity(after)) throw new Error('backup changed during verification')
  if (cacheable) retentionDigests.set(key, digest)
  return digest
}

function fileSize(file) {
  const info = statOrNull(file)
  return info ? info.size : -1
}

function hasSqliteHeader(file) {
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const buffer = Buffer.alloc(SQLITE_MAGIC.length)
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0)
    return read === buffer.length && buffer.toString('latin1') === SQLITE_MAGIC
  } catch {
    return false
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch {} }
  }
}

// ---------------------------------------------------------------- lock & leases

// Reentrancy belongs to one asynchronous operation, never every caller sharing
// its process. Restore's awaited safety backup inherits this ownership context.
const heldBackupLocks = new Map()
const backupLockContext = new AsyncLocalStorage()

function backupBusy() {
  const error = new Error('memory store is busy: backup; retry the operation')
  error.code = 'DSH_MEMU_STORE_BUSY'
  return error
}

function acquireBackupLock() {
  const lock = path.resolve(lockAnchor()) + '.lock'
  if (heldBackupLocks.has(lock)) throw backupBusy()
  ensureDir(backupsDir())
  if (!trustedDirectory(backupsDir(), dataDir())) throw new Error('backup refuses a redirected path: the backups directory is linked or outside the data root')
  const until = Date.now() + 500
  let fd
  while (fd === undefined) {
    try {
      fd = fs.openSync(lock, 'wx', 0o600)
      try { fs.writeFileSync(fd, String(process.pid)) } catch (error) {
        fs.closeSync(fd); fd = undefined
        try { fs.unlinkSync(lock) } catch {}
        throw error
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const stat = fs.lstatSync(lock)
        if (!stat.isFile() || stat.isSymbolicLink()) throw backupBusy()
        const owner = Number(fs.readFileSync(lock, 'utf8'))
        const validOwner = Number.isSafeInteger(owner) && owner > 0
        if ((validOwner && !pidAlive(owner)) || (!validOwner && Date.now() - stat.mtimeMs >= 10_000)) {
          fs.unlinkSync(lock); continue
        }
      } catch {}
      if (Date.now() >= until) throw backupBusy()
      pause(10)
    }
  }
  const owner = Symbol('backup operation')
  heldBackupLocks.set(lock, owner)
  return { lock, owner, release: () => {
    heldBackupLocks.delete(lock)
    try { fs.closeSync(fd) } catch {}
    for (let attempt = 0; ; attempt += 1) {
      try { fs.unlinkSync(lock); break } catch (error) {
        if (error?.code === 'ENOENT') break
        if (['EPERM', 'EBUSY', 'EACCES'].includes(error?.code) && attempt < 5) { pause(RETRY_MS * (attempt + 1)); continue }
        warn('backups: could not release backup lock (' + (error?.code || 'io error') + ')')
        break
      }
    }
  } }
}

/**
 * The one lock that coordinates create/delete/restore/prune. It is reentrant
 * inside one async ownership context, so a restore may create its safety backup and prune
 * while still holding it. A synchronous action returns its value synchronously;
 * an async action returns a Promise and the lock stays held until it settles.
 */
export function withBackupLock(action) {
  const lock = path.resolve(lockAnchor()) + '.lock'
  const parent = backupLockContext.getStore()
  if (heldBackupLocks.has(lock) && parent?.get(lock) === heldBackupLocks.get(lock)) return action()
  const acquired = acquireBackupLock()
  const context = new Map(parent)
  context.set(lock, acquired.owner)
  return backupLockContext.run(context, () => {
    let result
    try { result = action() } catch (error) { acquired.release(); throw error }
    if (result && typeof result.then === 'function') return Promise.resolve(result).finally(acquired.release)
    acquired.release()
    return result
  })
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
}

function readLeases() {
  const raw = readJson(leaseFile(), {})
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
}

/** Leases of operations that are still running right now. */
export function activeLeases() {
  const now = Date.now()
  const live = {}
  for (const [name, lease] of Object.entries(readLeases())) {
    if (!lease || typeof lease !== 'object') continue
    if (now - Number(lease.at || 0) > LEASE_TTL_MS) continue
    if (!pidAlive(Number(lease.pid))) continue
    live[name] = lease
  }
  return live
}

function writeLease(name, lease) {
  const leases = readLeases()
  if (lease) leases[name] = lease
  else delete leases[name]
  writeJson(leaseFile(), leases)
}

// ------------------------------------------------------------- sqlite snapshots
//
// One rule: a live SQLite database is only ever snapshotted by SQLite's own
// online backup API via Node's built-in node:sqlite (folding live WAL frames
// into a self-contained single-file database verified with PRAGMA quick_check).
// Only a zero-byte placeholder (no page, no WAL frame) may be copied verbatim.

/** Retained as a harmless no-op export for callers from legacy Python-engine builds. */
export function resetBackupPythonProbe() {}

function backupRefusal(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function removeQuietly(file) {
  try { fs.rmSync(file, { force: true }) } catch {}
}

/**
 * Produces one consistent copy of a live SQLite database inside the staging
 * directory. Two outcomes only: a snapshot proved consistent by PRAGMA
 * quick_check, or a thrown refusal that aborts the whole backup.
 */
async function snapshotDatabase(from, to, snapshotImpl) {
  const before = statOrNull(from)
  if (!before) return { mode: 'missing' }
  if (before.isSymbolicLink()) throw new Error('backup refuses symbolic links')
  if (!before.isFile()) throw new Error('backup refuses non-file: ' + path.basename(from))
  const name = path.basename(from)
  const walSize = fileSize(from + '-wal')
  const walContent = walSize > 0
  if (before.size === 0 && !walContent) {
    fs.copyFileSync(from, to)
    return { mode: 'empty-placeholder', quickCheck: 'empty' }
  }
  if (!hasSqliteHeader(from)) {
    throw backupRefusal('DSH_MEMU_BACKUP_NOT_SQLITE', 'backup refuses ' + name
      + ': it is neither an empty placeholder nor a SQLite database, so its contents cannot be verified'
      + (walContent ? ' (it has a non-empty WAL)' : ''))
  }
  if (process.env.DSH_MEMU_BACKUP_NO_SQLITE === '1') {
    throw backupRefusal('DSH_MEMU_BACKUP_ENGINE_REQUIRED', 'backup of ' + name
      + ' needs the builtin node:sqlite engine (disabled by DSH_MEMU_BACKUP_NO_SQLITE=1). '
      + 'Nothing was copied: a live database copied by hand can restore as silent corruption.')
  }
  const snapshot = typeof snapshotImpl === 'function'
    ? await snapshotImpl(from, to)
    : await snapshotSqliteDatabase(from, to)
  if (!snapshot || snapshot.ok !== true || snapshot.quickCheck !== 'ok' || !hasSqliteHeader(to) || fileSize(to) <= 0) {
    const reason = snapshot?.ok !== true
      ? String(snapshot?.error || 'sqlite backup returned no result').slice(0, 400)
      : snapshot.quickCheck !== 'ok'
        ? 'snapshot failed pragma quick_check: ' + String(snapshot.quickCheck || 'unknown').slice(0, 200)
        : 'snapshot has no SQLite database header'
    removeQuietly(to)
    removeQuietly(to + '-wal')
    removeQuietly(to + '-shm')
    throw backupRefusal('DSH_MEMU_BACKUP_SNAPSHOT_FAILED', 'backup could not snapshot ' + name
      + ' with builtin node:sqlite (' + ENGINE_VERSION + '): ' + reason)
  }
  return {
    mode: 'sqlite-backup-api',
    engine: snapshot.engine ? String(snapshot.engine) : ENGINE_VERSION,
    via: snapshot.via || 'node:sqlite',
    sqlite: snapshot.sqlite || null,
    quickCheck: snapshot.quickCheck,
  }
}

// ------------------------------------------------------------------- inventory

function copyRegular(from, to) {
  const trusted = managedFileOptional(from, path.basename(from))
  if (!trusted) return false
  ensureDir(path.dirname(to))
  fs.copyFileSync(trusted.path, to)
  return true
}

function copyTree(from, to) {
  const absolute = managedPath(from, path.basename(from))
  const info = statOrNull(absolute)
  if (!info) return
  if (info.isSymbolicLink()) throw new Error('backup refuses symbolic links')
  if (!info.isDirectory()) return
  const trusted = trustedDirectory(absolute, dataDir())
  if (!trusted) throw new Error(`backup refuses ${path.basename(from)}: it resolves outside the data root`)
  const entries = readdirSafe(trusted.path, { withFileTypes: true })
  ensureDir(to)
  for (const item of entries) {
    if (item.isSymbolicLink()) throw new Error('backup refuses symbolic links')
    const source = path.join(trusted.path, item.name)
    const target = path.join(to, item.name)
    if (item.isDirectory()) copyTree(source, target)
    else copyRegular(source, target)
  }
}

function collectFiles(dir, prefix = '', out = {}) {
  for (const item of readdirSafe(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name)
    const rel = prefix ? prefix + '/' + item.name : item.name
    const info = statOrNull(full)
    if (!info) continue
    if (info.isSymbolicLink()) throw new Error('backup refuses symbolic links')
    if (info.isDirectory()) { collectFiles(full, rel, out); continue }
    if (!info.isFile()) continue
    out[rel] = { bytes: info.size, sha256: sha256File(full) }
  }
  return out
}

// --------------------------------------------------------------- backup creation

function nextBackupName() {
  const base = isoStamp().replace(/[:.]/g, '-')
  let name = base
  for (let attempt = 0; fs.existsSync(path.join(backupsDir(), name)); attempt += 1) {
    if (attempt >= 64) throw new Error('cannot allocate a unique backup name')
    name = base + '-' + process.pid.toString(36) + attempt.toString(36)
  }
  return name
}

function vectorSummary() {
  let raw = null
  try {
    const trusted = managedFileOptional(vectorActiveFile(), 'vector-active.json')
    if (trusted) raw = readJsonQuiet(trusted.path)
  } catch {
    throw new Error('backup refuses a linked or redirected vector-active.json')
  }
  if (!raw || typeof raw !== 'object') return { present: false }
  const active = raw.active && typeof raw.active === 'object' ? raw.active : null
  const profile = active && active.profile && typeof active.profile === 'object' ? active.profile : null
  const libraries = active && active.databases && active.databases.libraries && typeof active.databases.libraries === 'object'
    ? Object.keys(active.databases.libraries).length
    : 0
  return {
    present: true,
    generation: Number.isSafeInteger(raw.generation) ? raw.generation : null,
    active: active
      ? {
        generation: Number.isSafeInteger(active.generation) ? active.generation : null,
        fingerprint: typeof active.fingerprint === 'string' ? active.fingerprint : null,
        catalogId: typeof profile?.catalogId === 'string' ? profile.catalogId : null,
        revision: typeof profile?.revision === 'string' ? profile.revision : null,
        dimension: Number.isSafeInteger(profile?.dimension) ? profile.dimension : null,
        libraries,
      }
      : null,
    pending: raw.pending && typeof raw.pending === 'object' ? String(raw.pending.status || '') : null,
  }
}

function engineSummary() {
  return { version: ENGINE_VERSION, schemaVersion: BACKUP_SCHEMA }
}

/**
 * Copies every store a restore needs: plugin state, the global index and the
 * per-library index files, the per-library lexicon files, the active vector
 * profile journal, prompt overrides and their manifest, attachment references,
 * and every managed SQLite database.
 * Deliberately absent: engine/, downloads/, logs/, tmp/ (large and
 * re-downloadable) and any key material - the manifest carries identity, never
 * a credential.
 *
 * `exec` is an optional test seam for SQLite snapshots; the default path uses
 * Node's built-in node:sqlite online backup API.
 */
async function writeStores(staging, exec, checkpointMaintenance, { allowUnavailableOptionalTrees = false } = {}) {
  ensureDir(path.join(staging, 'libraries'))
  ensureDir(path.join(staging, 'index'))
  ensureDir(path.join(staging, 'prompts'))
  copyRegular(stateFile(), path.join(staging, 'state.json'))
  // Consolidation ledger: per-session ranges/operations. It now participates in
  // backup/restore so a restored install does not re-fork work it already did.
  copyRegular(path.join(dataDir(), 'consolidation.json'), path.join(staging, 'consolidation.json'))
  // The snapshot and its journal form one maintenance store. Publish only a
  // complete checkpoint, copied before releasing the same maintenance lock.
  // Dynamic import avoids the state -> backup -> maintenance -> memory cycle.
  const maintenance = await import('./maintenance-ledger.js')
  maintenance.withMaintenanceLock(() => {
    const checkpoint = checkpointMaintenance || maintenance.checkpointMaintenanceLedger
    const result = checkpoint({ ifExists: true })
    if (result && typeof result.then === 'function') throw new Error('maintenance backup checkpoints must be synchronous')
    if (result && !copyRegular(maintenance.maintenanceLedgerPath(), path.join(staging, 'maintenance.json'))) throw new Error('maintenance backup checkpoint is missing')
  })
  const indexRoot = managedDirectoryOptional(indexDir(), 'index directory')
  for (const name of readdirSafe(indexRoot?.path)) {
    // Local deleted-memory stashes are a time-boxed undo buffer, not library
    // data: they must never leak permanently deleted bodies into a backup.
    if (name.endsWith('.json') && !name.endsWith('.deleted.json')) copyRegular(path.join(indexRoot.path, name), path.join(staging, 'index', name))
  }
  // 词典：data/lexicon/<libraryId>.json 与索引同权进备份清单。只收安全 id
  // 命名的 JSON（restore 侧 allowlist 用同一规则拒绝越界）；目录还不存在（这个
  // 数据根从未写过词典）就是空集。
  ensureDir(path.join(staging, 'lexicon'))
  const lexicon = managedDirectoryOptional(lexiconRoot(), 'lexicon directory')
  for (const name of readdirSafe(lexicon?.path)) {
    if (!name.endsWith('.json')) continue
    if (!isSafeId(name.slice(0, -'.json'.length))) continue
    copyRegular(path.join(lexicon.path, name), path.join(staging, 'lexicon', name))
  }
  const promptsRoot = optionalBackupDirectory(path.join(dataDir(), 'prompts'), 'prompts directory', allowUnavailableOptionalTrees)
  if (promptsRoot) {
    copyRegular(path.join(promptsRoot.path, 'manifest.json'), path.join(staging, 'prompts', 'manifest.json'))
    copyTree(promptsRoot.path, path.join(staging, 'prompts'))
  }
  const attachmentsRoot = optionalBackupDirectory(path.join(dataDir(), 'attachments'), 'attachments directory', allowUnavailableOptionalTrees)
  if (attachmentsRoot) copyTree(attachmentsRoot.path, path.join(staging, 'attachments'))
  // 证据层分段与清单随备份走；在证据锁内只复制已验证命名段与 manifest，
  // 不把锁/临时/损坏隔离文件带进包，也避免与并发追加/轮转竞态。
  ensureDir(path.join(staging, 'evidence'))
  const evidenceRoot = optionalBackupDirectory(path.join(dataDir(), 'evidence'), 'evidence directory', allowUnavailableOptionalTrees)
  for (const item of readdirSafe(evidenceRoot?.path, { withFileTypes: true })) {
    if (!isSafeId(item.name)) continue
    if (item.isSymbolicLink()) throw new Error('backup refuses symbolic links')
    if (!item.isDirectory()) continue
    const sourceDir = managedDirectoryOptional(path.join(evidenceRoot.path, item.name), `evidence library ${item.name}`)
    if (!sourceDir) continue
    const targetDir = path.join(staging, 'evidence', item.name)
    withFileLock(path.join(sourceDir.path, 'manifest.json'), () => {
      ensureDir(targetDir)
      for (const name of readdirSafe(sourceDir.path)) {
        if (name !== 'manifest.json' && !/^\d{4}-(0[1-9]|1[0-2])(?:-[1-9]\d*)?\.jsonl$/.test(name)) continue
        copyRegular(path.join(sourceDir.path, name), path.join(targetDir, name))
      }
    })
  }
  const databases = []
  const globalDb = managedFileOptional(globalDbFile(), 'global.sqlite3')
  if (globalDb) databases.push({ src: globalDb.path, rel: 'global.sqlite3' })
  const unifiedDb = managedFileOptional(unifiedDbFile(), 'memu-unified.sqlite3')
  if (unifiedDb) databases.push({ src: unifiedDb.path, rel: 'memu-unified.sqlite3' })
  const libraries = managedDirectoryOptional(librariesDir(), 'libraries directory')
  for (const item of readdirSafe(libraries?.path, { withFileTypes: true })) {
    if (!item.name.endsWith('.sqlite3')) continue
    if (item.isSymbolicLink()) throw new Error('backup refuses symbolic links')
    if (!item.isFile()) continue
    databases.push({ src: path.join(libraries.path, item.name), rel: 'libraries/' + item.name })
  }
  const snapshots = []
  for (const database of databases) {
    const target = path.join(staging, database.rel.split('/').join(path.sep))
    ensureDir(path.dirname(target))
    const result = await snapshotDatabase(database.src, target, exec)
    snapshots.push({
      file: database.rel,
      mode: result.mode,
      engine: result.engine || null,
      quickCheck: result.quickCheck || null,
    })
  }
  return snapshots
}

function publishStaging(staging, name) {
  const dir = path.join(backupsDir(), name)
  if (fs.existsSync(dir)) throw new Error('backup directory already exists: ' + name)
  try {
    fs.renameSync(staging, dir)
  } catch (error) {
    throw new Error('could not publish backup ' + name + ': ' + (error?.code || 'io error'))
  }
  return dir
}

function discardStaging(staging) {
  try { fs.rmSync(staging, { recursive: true, force: true, maxRetries: 3 }) } catch (error) {
    warn('backups: could not discard staging directory (' + (error?.code || 'io error') + ')')
  }
}

/** Staging leftovers of crashed runs are reclaimed; a live sibling is kept. */
function cleanupStaging() {
  const root = stagingRoot()
  const now = Date.now()
  for (const item of readdirSafe(root, { withFileTypes: true })) {
    if (!item.isDirectory()) continue
    const full = path.join(root, item.name)
    const parts = item.name.split('.')
    const pid = Number(parts.length > 1 ? parts[parts.length - 2] : NaN)
    const info = statOrNull(full)
    const age = info ? now - info.mtimeMs : 0
    const mine = Number.isSafeInteger(pid) && pid === process.pid
    const stale = mine ? age > STAGING_TTL_MS : (!Number.isSafeInteger(pid) || !pidAlive(pid) || age > STAGING_TTL_MS)
    if (!stale) continue
    try { fs.rmSync(full, { recursive: true, force: true, maxRetries: 3 }) } catch {}
  }
}

/**
 * Creates one managed backup of the current data root, then keeps the newest
 * BACKUP_KEEP complete ones. Returns a report whose dir is the published
 * directory, so every existing caller that treats the return value as a path
 * keeps working.
 *
 * `sqliteSnapshot` is a test seam for SQLite snapshots (see writeStores).
 * A database that cannot be snapshotted by builtin node:sqlite throws, and the
 * throw happens before anything is published, so no partial or torn backup can
 * ever appear in backups/.
 */
export async function createBackup({ label = 'auto', keep = BACKUP_KEEP, flushState = null, sqliteSnapshot = null, checkpointMaintenance = null, allowUnavailableOptionalTrees = false } = {}) {
  return withBackupLock(async () => {
    ensureDir(backupsDir())
    cleanupStaging()
    const name = nextBackupName()
    const staging = path.join(stagingRoot(), name + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex'))
    ensureDir(staging)
    try {
      // Plugin state is flushed first: a backup must never capture the pending
      // bookkeeping edits that are still only in memory.
      if (typeof flushState === 'function') flushState()
      else {
        try {
          const state = await import('./state.js')
          state.flushState?.()
        } catch {}
      }
      const snapshots = await writeStores(staging, sqliteSnapshot, checkpointMaintenance, { allowUnavailableOptionalTrees })
      const files = collectFiles(staging)
      const totals = { files: 0, bytes: 0 }
      for (const rel of Object.keys(files)) {
        totals.files += 1
        totals.bytes += Number(files[rel].bytes || 0)
      }
      const createdAt = isoStamp()
      const manifest = {
        version: BACKUP_SCHEMA,
        kind: 'dsh-memu-memory/backup',
        name,
        uniqueId: name + '-' + crypto.randomBytes(4).toString('hex'),
        createdAt,
        createdAtMs: Date.parse(createdAt) || Date.now(),
        label: String(label || 'auto'),
        complete: true,
        engine: engineSummary(),
        vector: vectorSummary(),
        snapshot: { databases: snapshots },
        totals,
        files,
      }
      // Written last and atomically: a finished manifest is the completion
      // marker that prune requires before it may delete anything.
      writeJson(path.join(staging, 'manifest.json'), manifest)
      const dir = publishStaging(staging, name)
      const prune = pruneBackups({ keep })
      return {
        name,
        dir,
        createdAt,
        files: totals.files,
        bytes: totals.bytes,
        snapshots: snapshots.map(item => ({ file: item.file, mode: item.mode, engine: item.engine || null })),
        pruned: prune.deleted,
        pruneFailed: prune.failed,
        pendingCleanup: prune.pendingCleanup,
        notice: prune.notice,
      }
    } catch (error) {
      discardStaging(staging)
      throw error
    }
  })
}

// -------------------------------------------------------------- listing / scan

function isManagedName(name) {
  return typeof name === 'string' && isSafeId(name) && MANAGED_NAME.test(name)
}

/** A relative path inside a backup that we are willing to copy back. */
function isSafeRelative(rel) {
  if (typeof rel !== 'string' || !rel) return false
  if (path.isAbsolute(rel)) return false
  if (rel.indexOf(BACKSLASH) !== -1) return false
  for (const part of rel.split('/')) {
    if (!part || part === '.' || part === '..') return false
  }
  return true
}

function inventoryIssues(dir, files) {
  const issues = []
  const rels = Object.keys(files)
  if (!rels.length) return ['manifest lists no files']
  for (const rel of rels) {
    if (!isSafeRelative(rel)) { issues.push('unsafe path in manifest: ' + rel.slice(0, 120)); continue }
    if (issues.length >= 5) { issues.push('and more'); break }
    const full = path.join(dir, rel.split('/').join(path.sep))
    const info = statOrNull(full)
    if (!info) { issues.push('missing: ' + rel); continue }
    if (!info.isFile()) { issues.push('not a file: ' + rel); continue }
    const expected = Number(files[rel]?.bytes)
    if (Number.isFinite(expected) && expected !== info.size) issues.push('size mismatch: ' + rel)
  }
  return issues
}

function buildEntry(name, dir, manifest, status, issues) {
  const files = manifest?.files && typeof manifest.files === 'object' ? manifest.files : null
  let bytes = null
  if (files) {
    bytes = 0
    for (const rel of Object.keys(files)) bytes += Number(files[rel]?.bytes || 0)
  }
  const createdAt = typeof manifest?.createdAt === 'string' ? manifest.createdAt : null
  const info = statOrNull(dir)
  const parsed = Date.parse(createdAt || '')
  return {
    name,
    dir,
    createdAt: createdAt || (info ? new Date(info.mtimeMs).toISOString() : null),
    createdAtMs: Number.isFinite(Number(manifest?.createdAtMs)) ? Number(manifest.createdAtMs) : (Number.isFinite(parsed) ? parsed : (info ? info.mtimeMs : 0)),
    engine: manifest?.engine || null,
    files: files ? Object.keys(files).length : null,
    bytes,
    hasManifest: Boolean(manifest),
    complete: status === 'complete',
    status,
    issues: issues.slice(0, 6),
    uniqueId: typeof manifest?.uniqueId === 'string' ? manifest.uniqueId : null,
    label: typeof manifest?.label === 'string' ? manifest.label : null,
    vector: manifest?.vector || null,
  }
}

/**
 * Reads one directory in backups/ and classifies it. status is 'complete'
 * (only these are counted or deleted), 'incomplete', 'corrupt' or 'unknown'.
 * verify re-hashes every file: cheap listing stays cheap, but retention must
 * never count a backup it has not actually checked.
 */
function scanEntry(name, { verify = false, retention = false } = {}) {
  const dir = path.join(backupsDir(), name)
  const info = statOrNull(dir)
  if (!info) return null
  if (info.isSymbolicLink()) return buildEntry(name, dir, null, 'unknown', ['backups entry is a symbolic link or junction'])
  if (!info.isDirectory()) return buildEntry(name, dir, null, 'unknown', ['backups entry is not a directory'])
  const manifest = readJsonQuiet(path.join(dir, 'manifest.json'))
  const issues = []
  let status = 'complete'
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    status = 'unknown'
    issues.push('manifest.json is missing or unreadable')
  } else if (!isManagedName(name)) {
    status = 'unknown'
    issues.push('not a managed backup name')
  } else if (!manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
    status = 'incomplete'
    issues.push('manifest has no file inventory')
  } else if (manifest.complete !== true) {
    status = 'incomplete'
    issues.push('backup was never completed')
  }
  if (status === 'complete') {
    for (const issue of inventoryIssues(dir, manifest.files)) issues.push(issue)
    if (issues.length) status = 'incomplete'
  }
  if (status === 'complete' && verify) {
    for (const rel of Object.keys(manifest.files)) {
      const expected = manifest.files[rel] || {}
      if (typeof expected.sha256 !== 'string' || !expected.sha256) continue
      const full = path.join(dir, rel.split('/').join(path.sep))
      let actual = null
      try { actual = retention ? retentionChecksum(full) : sha256File(full) } catch { actual = null }
      if (actual === expected.sha256) continue
      status = 'corrupt'
      issues.push('checksum mismatch: ' + rel)
      break
    }
  }
  if (status !== 'unknown') {
    const real = realpathOrNull(dir)
    if (!isBackupDirectoryPath(real, name)) { status = 'unknown'; issues.push('directory resolves somewhere else (link or junction)') }
    else if (!samePath(path.dirname(path.resolve(dir)), path.resolve(backupsDir()))) { status = 'unknown'; issues.push('directory is not a direct child of backups/') }
  }
  return buildEntry(name, dir, manifest, status, issues)
}

function compareEntries(a, b) {
  // createdAt first because mtimes lie, then the name: names are unique inside
  // backups/ and a colliding millisecond appends a monotonic suffix, so the
  // order stays deterministic without trusting the filesystem's clock.
  if (b.createdAtMs !== a.createdAtMs) return b.createdAtMs - a.createdAtMs
  return String(b.name).localeCompare(String(a.name))
}

/** Every entry in backups/, newest first, including incomplete and unknown. */
export function scanBackups({ verify = false } = {}) {
  const out = []
  for (const item of readdirSafe(backupsDir(), { withFileTypes: true })) {
    if (item.name.startsWith('.')) continue
    const scanned = scanEntry(item.name, { verify })
    if (scanned) out.push(scanned)
  }
  return out.sort(compareEntries)
}

/** Public listing used by the UI: newest first, with completeness reported. */
export function listBackupEntries() { return scanBackups() }

export function findBackup(name) {
  if (!isSafeId(name) || name.startsWith('.')) throw new Error('invalid backup name')
  const dir = path.join(backupsDir(), name)
  if (!statOrNull(dir)) throw new Error('backup not found: ' + name)
  const found = scanEntry(name)
  if (!found) throw new Error('backup not found: ' + name)
  return found
}

// ----------------------------------------------------------------------- prune

function assertNoLinks(dir, prefix) {
  for (const item of readdirSafe(dir, { withFileTypes: true })) {
    const rel = prefix ? prefix + '/' + item.name : item.name
    if (item.isSymbolicLink()) throw new Error('refusing to delete: ' + rel + ' is a link')
    if (item.isDirectory()) assertNoLinks(path.join(dir, item.name), rel)
  }
}

/**
 * Every guard a recursive delete needs, re-checked on the resolved path:
 * managed single-segment name, direct child of backups/, realpath unchanged,
 * and no link or junction anywhere inside.
 */
function assertRemovable(found) {
  if (!found || typeof found.name !== 'string' || !isManagedName(found.name)) throw new Error('refusing to delete a backup with an unmanaged name')
  const dir = path.join(backupsDir(), found.name)
  const info = statOrNull(dir)
  if (!info) throw new Error('backup not found: ' + found.name)
  if (info.isSymbolicLink()) throw new Error('refusing to delete a link: ' + found.name)
  if (!info.isDirectory()) throw new Error('refusing to delete a non-directory: ' + found.name)
  if (!samePath(path.dirname(path.resolve(dir)), path.resolve(backupsDir()))) throw new Error('refusing to delete outside backups/: ' + found.name)
  const real = realpathOrNull(dir)
  if (!isBackupDirectoryPath(real, found.name)) throw new Error('refusing to delete a redirected path: ' + found.name)
  assertNoLinks(dir, '')
}

function removeBackupDir(found) {
  assertRemovable(found)
  fs.rmSync(path.join(backupsDir(), found.name), { recursive: true, force: true, maxRetries: 3 })
}

/**
 * Keeps the newest keep complete managed backups and deletes the rest.
 * Incomplete and unknown entries are reported, never counted, never deleted.
 * A leased directory (a restore or migration is reading it) is skipped, as is
 * the safety backup named in protect - retention may briefly exceed the limit,
 * and the next prune reclaims it.
 */
export function pruneBackups({ keep = BACKUP_KEEP, protect = [] } = {}) {
  const notice = 'at most ' + keep + ' complete backups are kept; older ones are cleaned up automatically'
  if (!trustedDirectory(backupsDir(), dataDir())) {
    return {
      keep,
      notice,
      deleted: [],
      failed: [],
      protected: [],
      pendingCleanup: 0,
      kept: [],
      skipped: [],
    }
  }
  return withBackupLock(() => {
    ensureDir(backupsDir())
    cleanupStaging()
    const protectSet = new Set()
    for (const name of protect) if (name) protectSet.add(path.basename(String(name)))
    for (const name of Object.keys(activeLeases())) protectSet.add(name)
    // Every file is checked against its manifest. Only unchanged, previously
    // hashed backup files can reuse a digest; changed/corrupt files never count.
    const all = readdirSafe(backupsDir(), { withFileTypes: true })
      .filter(item => !item.name.startsWith('.'))
      .map(item => scanEntry(item.name, { verify: true, retention: true })).filter(Boolean).sort(compareEntries)
    const complete = all.filter(found => found.status === 'complete')
    const victims = complete.slice(keep).filter(found => !protectSet.has(found.name))
    const deleted = []
    const failed = []
    for (const victim of victims) {
      try {
        removeBackupDir(victim)
        deleted.push(victim.name)
      } catch (error) {
        failed.push({ name: victim.name, error: String(error?.message || error) })
        warn('backups: could not remove ' + victim.name + ' (' + String(error?.message || error) + ')')
      }
    }
    const kept = deleted.length
      ? scanBackups().filter(found => found.status === 'complete')
      : complete.filter(found => !deleted.includes(found.name))
    if (deleted.length) {
      warn('backups: ' + notice + ' (deleted ' + deleted.join(', ') + ')')
      try {
        const marker = path.join(backupsDir(), '.retention-notice.json')
        if (!readJsonQuiet(marker)) writeJson(marker, { at: isoStamp(), policy: 'keep ' + keep, notice })
      } catch {}
    }
    return {
      keep,
      notice,
      deleted,
      failed,
      protected: Array.from(protectSet),
      pendingCleanup: Math.max(0, kept.length - keep),
      kept: kept.map(found => found.name),
      skipped: all.filter(found => found.status !== 'complete').map(found => ({ name: found.name, status: found.status, issues: found.issues })),
    }
  })
}

/** Explicit removal requested by the user. */
export function deleteBackupEntry(name) {
  return withBackupLock(() => {
    const found = findBackup(name)
    if (activeLeases()[found.name]) throw new Error('backup is in use by a running restore: ' + found.name)
    removeBackupDir(found)
    return { deleted: found.name, status: found.status }
  })
}

// --------------------------------------------------------------------- restore

/** Where one relative path inside a backup lands in the live data root. */
function liveTargetFor(rel, { validateCurrentPath = true } = {}) {
  const parts = rel.split('/')
  const head = parts[0]
  const target = (() => {
  if (parts.length === 1) {
    if (head === 'state.json') return stateFile()
    if (head === 'consolidation.json') return path.join(dataDir(), 'consolidation.json')
    if (head === 'maintenance.json') return path.join(dataDir(), 'maintenance.json')
    if (head === 'global.sqlite3') return globalDbFile()
    if (head === 'global.sqlite3-wal') return globalDbFile() + '-wal'
    if (head === 'global.sqlite3-shm') return globalDbFile() + '-shm'
    if (head === 'memu-unified.sqlite3') return unifiedDbFile()
    if (head === 'memu-unified.sqlite3-wal') return unifiedDbFile() + '-wal'
    if (head === 'memu-unified.sqlite3-shm') return unifiedDbFile() + '-shm'
  }
  if ((head === 'index' || head === 'libraries') && parts.length === 2) {
    if (parts[1].endsWith('.deleted.json')) throw new Error('backup contains a deleted-memory stash that must not be restored: ' + rel)
    return path.join(head === 'index' ? indexDir() : librariesDir(), parts[1])
  }
  if (head === 'lexicon' && parts.length === 2) {
    // 词典只接受 <libraryId>.json：isSafeId 挡掉 ..、路径分隔符和任意文件名，
    // 与 writeStores 收录时的同一规则对称。
    const id = parts[1].endsWith('.json') ? parts[1].slice(0, -'.json'.length) : ''
    if (!id || !isSafeId(id)) throw new Error('backup contains an entry this version cannot restore: ' + rel)
    return path.join(lexiconRoot(), parts[1])
  }
  if ((head === 'prompts' || head === 'attachments') && parts.length >= 2) {
    return path.join(dataDir(), parts.join(path.sep))
  }
  if (head === 'evidence' && parts.length === 3) {
    // evidence/<libraryId>/<segment or manifest.json>：库 id 与文件名都过安全字符集，
    // 与 writeStores 收录规则对称。
    if (!isSafeId(parts[1]) || !/^[A-Za-z0-9._-]+$/.test(parts[2]) || parts[2].includes('..')) {
      throw new Error('backup contains an entry this version cannot restore: ' + rel)
    }
    return path.join(evidenceDir(parts[1]), parts[2])
  }
  throw new Error('backup contains an entry this version cannot restore: ' + rel)
  })()
  return validateCurrentPath ? managedPath(target, 'restore target ' + rel) : target
}

function writeAtomicCopy(from, to) {
  managedPath(to, 'restore target')
  ensureDir(path.dirname(to))
  const tmp = to + '.restore-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
  try {
    fs.copyFileSync(from, tmp)
    const fd = fs.openSync(tmp, 'r+')
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    for (let attempt = 0; ; attempt += 1) {
      try { fs.renameSync(tmp, to); return } catch (error) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code) || attempt >= 5) throw error
        pause(RETRY_MS * (attempt + 1))
      }
    }
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }) } catch {}
    throw error
  }
}

/** A restored database must not inherit the WAL of the one it replaces. */
function dropCompanions(target) {
  for (const suffix of ['-wal', '-shm']) {
    const companion = managedPath(target + suffix, 'restore sidecar')
    try { fs.rmSync(companion, { force: true }) } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
}

function isSidecar(rel) {
  return rel.endsWith('-wal') || rel.endsWith('-shm')
}

/** A database file always lands before its sidecars. */
function restoreOrder(rels) {
  return rels.slice().sort((left, right) => {
    const delta = (isSidecar(left) ? 1 : 0) - (isSidecar(right) ? 1 : 0)
    if (delta !== 0) return delta
    return left.localeCompare(right)
  })
}

/**
 * Validates the WHOLE inventory before anything is written, so a restore either
 * has every byte it needs or leaves the live root untouched.
 */
function verifyInventory(found) {
  const manifest = readJsonQuiet(path.join(found.dir, 'manifest.json'))
  if (!manifest || typeof manifest !== 'object' || !manifest.files || typeof manifest.files !== 'object') {
    throw new Error('backup is incomplete: ' + found.name + ' has no file inventory')
  }
  const rels = []
  for (const rel of Object.keys(manifest.files)) {
    if (!isSafeRelative(rel)) throw new Error('invalid backup manifest path')
    // Backups made before stashes were excluded still list them. Skip rather
    // than fail, so restoring an older backup neither breaks nor resurrects
    // permanently deleted text.
    if (/^index\/[^/]+\.deleted\.json$/.test(rel)) continue
    const full = path.join(found.dir, rel.split('/').join(path.sep))
    const info = statOrNull(full)
    if (!info || info.isSymbolicLink() || !info.isFile()) throw new Error('backup is incomplete: ' + rel + ' is missing')
    const expected = manifest.files[rel] || {}
    if (Number.isFinite(Number(expected.bytes)) && Number(expected.bytes) !== info.size) {
      throw new Error('backup is corrupt: ' + rel + ' has the wrong size')
    }
    if (expected.sha256 && sha256File(full) !== expected.sha256) {
      throw new Error('backup is corrupt: ' + rel + ' failed its checksum')
    }
    liveTargetFor(rel, { validateCurrentPath: false })
    rels.push(rel)
  }
  if (!rels.length) throw new Error('backup is incomplete: ' + found.name + ' lists no files')
  return { manifest, rels }
}

function normalizeDbRel(value) {
  if (typeof value !== 'string' || !value) return null
  const rel = value.split(BACKSLASH).join('/').replace(/^\.\//, '')
  if (rel.startsWith('libraries/')) return rel
  if (rel.indexOf('/') === -1) return 'libraries/' + rel
  return rel
}

/**
 * A backup made before the vector journal existed carries no vector-active
 * manifest. Restoring it over a live root that still points at the newer
 * generation would leave recall reading tables the restored text index never
 * saw, so that pointer must be retired, and the same holds for a journal that
 * points at databases the backup does not contain.
 */
function planVectorActive(found, rels) {
  const rel = 'index/vector-active.json'
  if (!rels.includes(rel)) return { action: 'absent', restore: false }
  const raw = readJsonQuiet(path.join(found.dir, 'index', 'vector-active.json'))
  if (!raw || typeof raw !== 'object') return { action: 'unreadable', restore: false }
  const active = raw.active && typeof raw.active === 'object' ? raw.active : null
  if (!active) return { action: 'restore', restore: true }
  const needed = []
  const global = active.databases && active.databases.global
  if (global && typeof global.path === 'string') needed.push(global.path)
  const libraries = active.databases && active.databases.libraries
  if (libraries && typeof libraries === 'object') {
    for (const key of Object.keys(libraries)) {
      const item = libraries[key]
      if (item && typeof item.path === 'string') needed.push(item.path)
    }
  }
  const missing = []
  for (const value of needed) {
    const normalized = normalizeDbRel(value)
    if (!normalized || !rels.includes(normalized)) missing.push(String(value))
  }
  if (missing.length) return { action: 'missing-databases', restore: false, missing: missing.slice(0, 5) }
  return { action: 'restore', restore: true }
}

/** Moves the live vector-active pointer aside so recall falls back to text. */
function retireVectorActive(reason) {
  const live = managedPath(vectorActiveFile(), 'vector-active.json')
  const info = statOrNull(live)
  if (!info) return 'absent'
  if (info.isSymbolicLink()) {
    warn('backups: the live vector-active.json is a link; leaving it alone')
    return 'unreadable'
  }
  const aside = live + '.stale-' + isoStamp().replace(/[:.]/g, '-')
  try { fs.renameSync(live, aside) } catch (error) {
    throw new Error('the restored data has no usable vector-active manifest and the stale pointer could not be retired: ' + String(error?.message || error))
  }
  warn('backups: ' + reason + '; the stale vector-active pointer was moved to ' + path.basename(aside) + ' so recall falls back to lexical text')
  return 'cleared'
}

/**
 * Puts a backup back. The target is leased and fully verified first, the live
 * root is saved as a safety backup second, and only then is anything written.
 * A failure after that point is recoverable: the safety backup holds the state
 * that was replaced, and it is protected from this operation's prune.
 */
export async function restoreFromBackup(name, { beforeRestore = null, flushState = null, clearCaches = null, keep = BACKUP_KEEP } = {}) {
  return withBackupLock(async () => {
    const found = findBackup(name)
    const plan = verifyInventory(found)
    for (const [dir, label] of [
      [indexDir(), 'index directory'],
      [librariesDir(), 'libraries directory'],
      [lexiconRoot(), 'lexicon directory'],
    ]) assertManagedTreeNotRedirected(dir, label)
    for (const [dir, label] of [
      [path.join(dataDir(), 'attachments'), 'attachments directory'],
      [path.join(dataDir(), 'evidence'), 'evidence directory'],
      [path.join(dataDir(), 'prompts'), 'prompts directory'],
    ]) assertManagedTreeNotRedirected(dir, label, { allowOrdinaryFile: true })
    const maintenance = await import('./maintenance-ledger.js')
    const hasMaintenance = plan.rels.includes('maintenance.json')
    const maintenanceSnapshot = hasMaintenance ? readJsonQuiet(path.join(found.dir, 'maintenance.json')) : null
    if (hasMaintenance) maintenance.validateMaintenanceSnapshot(maintenanceSnapshot)
    const vector = planVectorActive(found, plan.rels)
    writeLease(found.name, { pid: process.pid, at: Date.now(), kind: 'restore' })
    let safety = null
    let mutatedLive = false
    try {
      const created = await (typeof beforeRestore === 'function'
        ? beforeRestore()
        : createBackup({ label: 'before-restore', flushState, allowUnavailableOptionalTrees: true }))
      safety = typeof created === 'string' ? created : (created && created.dir ? created.dir : null)
      for (const [dir, label] of [
        [path.join(dataDir(), 'attachments'), 'attachments directory'],
        [path.join(dataDir(), 'evidence'), 'evidence directory'],
        [path.join(dataDir(), 'prompts'), 'prompts directory'],
      ]) assertManagedTreeNotRedirected(dir, label)
      const rels = restoreOrder(plan.rels.filter(rel => rel !== 'index/vector-active.json' || vector.restore))
      // Each operation holds the maintenance lock for its generation switch.
      // Release it before large database copies to bound maintenance contention;
      // restore is recoverable, not a cross-store transaction.
      mutatedLive = true
      if (hasMaintenance) maintenance.restoreMaintenanceSnapshot(maintenanceSnapshot)
      else maintenance.checkpointMaintenanceLedger({ ifExists: true })
      // #29.3 恢复语义一致性：清理不在备份清单内的受管文件（备份后新增的会话状态/词典/实体边/原话证据段），
      // 避免回滚后的记忆与残留的新词典、旧整理游标或新月证据混杂。索引主文件与实体文件一并处理（不动 .deleted.json 与锁/临时文件）。
      const inPlan = new Set(rels)
      const staleRelPaths = []
      const pushDirFiles = (dirRel, filter) => {
        const abs = path.join(dataDir(), dirRel)
        const trusted = managedDirectoryOptional(abs, dirRel + ' directory')
        if (!trusted) return
        let names = []
        try { names = fs.readdirSync(trusted.path) } catch { return }
        for (const name of names) {
          if (filter && !filter(name)) continue
          const rel = `${dirRel}/${name}`
          if (!inPlan.has(rel)) staleRelPaths.push(rel)
        }
      }
      if (fs.existsSync(path.join(dataDir(), 'consolidation.json')) && !inPlan.has('consolidation.json')) staleRelPaths.push('consolidation.json')
      if (fs.existsSync(unifiedDbFile()) && !inPlan.has('memu-unified.sqlite3')) {
        managedFileOptional(unifiedDbFile(), 'memu-unified.sqlite3')
        staleRelPaths.push('memu-unified.sqlite3')
        dropCompanions(unifiedDbFile())
      }
      pushDirFiles('lexicon', (name) => name.endsWith('.json') && isSafeId(name.slice(0, -5)))
      pushDirFiles('index', (name) => name.endsWith('.json') && name !== 'vector-active.json'
        && !name.endsWith('.deleted.json') && !name.endsWith('.link-suppression.json') && !name.endsWith('.imports.json'))
      // 证据目录逐库清理（只碰 evidence/<libId>/<month>.jsonl 或 manifest.json 且不在备份中的文件）。
      try {
        const evRoot = managedDirectoryOptional(path.join(dataDir(), 'evidence'), 'evidence directory')
        if (evRoot) {
          for (const libId of fs.readdirSync(evRoot.path)) {
            if (!isSafeId(libId)) continue
            const libDir = managedDirectoryOptional(path.join(evRoot.path, libId), `evidence library ${libId}`)
            if (!libDir) continue
            for (const fileName of fs.readdirSync(libDir.path)) {
              if (!/^[A-Za-z0-9._-]+\.jsonl$/.test(fileName) && fileName !== 'manifest.json') continue
              const rel = `evidence/${libId}/${fileName}`
              if (!inPlan.has(rel)) staleRelPaths.push(rel)
            }
          }
        }
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      for (const rel of staleRelPaths) {
        try { fs.rmSync(liveTargetFor(rel), { force: true }) } catch (error) { warn(`backups: stale file cleanup deferred for ${rel}: ${error?.message || error}`) }
      }
      for (const rel of rels) {
        if (rel === 'maintenance.json') continue
        const target = liveTargetFor(rel)
        // #75 先把新 .sqlite3 原子落位成功，再清理旧 -wal/-shm：写失败时旧库连同未 checkpoint WAL 一起保留。
        writeAtomicCopy(path.join(found.dir, rel.split('/').join(path.sep)), target)
        if (rel.endsWith('.sqlite3')) dropCompanions(target)
      }
      const vectorActive = vector.restore
        ? 'restored'
        : retireVectorActive(vector.action === 'absent'
          ? 'this backup predates the vector generation journal'
          : 'the vector journal in this backup does not match the databases it contains')
      if (typeof clearCaches === 'function') clearCaches()
      const prune = pruneBackups({ keep, protect: safety ? [path.basename(safety)] : [] })
      return {
        restored: found.name,
        safety,
        files: rels.length,
        vectorActive,
        pruned: prune.deleted,
        pendingCleanup: prune.pendingCleanup,
      }
    } catch (error) {
      const reason = String(error?.message || error)
      warn('backups: restore of ' + found.name + ' failed: ' + reason)
      const wrapped = new Error(safety
        ? 'restore failed (' + reason + '); the live state it replaced is saved as ' + path.basename(safety)
        : 'restore failed (' + reason + ') and no safety backup could be made')
      wrapped.code = 'DSH_MEMU_BACKUP_RESTORE_FAILED'
      wrapped.cause = error
      wrapped.safety = safety ? path.basename(safety) : null
      // Whatever landed on disk is the truth now: cached readers must not keep
      // serving the half-replaced state.
      try { if (typeof clearCaches === 'function') clearCaches() } catch {}
      // #75 中途替换失败同样退场可能已被部分改写的向量代际指针，避免新索引/部分旧库混用旧向量代际。
      if (mutatedLive) {
        try { retireVectorActive('restore failed partway through file replacement') } catch (retireError) {
          try { warn(`backups: vector pointer retirement after failed restore deferred: ${retireError?.message || retireError}`) } catch {}
        }
      }
      throw wrapped
    } finally {
      try { writeLease(found.name, null) } catch {}
    }
  })
}
