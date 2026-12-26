import fs from 'node:fs'
import path from 'node:path'
import sqlite from 'node:sqlite'
import { dataDir, engineDir, logsDir, stamp } from './paths.js'
import { strictDescendant, trustedDirectory } from './path-safety.js'

const { DatabaseSync } = sqlite

export const ENGINE_VERSION = 'builtin-sqlite-fts5'
export const REQUIRED_COMMANDS = Object.freeze(['retrieve', 'list-files', 'commit', 'forget'])
export const OPTIONAL_COMMANDS = Object.freeze(['fts5', 'backup'])

let cachedProbe = null

export function probeBuiltinSqlite({ force = false } = {}) {
  if (!force && cachedProbe?.ok) return cachedProbe
  let db = null
  try {
    db = new DatabaseSync(':memory:')
    const versionRow = db.prepare('SELECT sqlite_version() AS v').get()
    db.exec("CREATE VIRTUAL TABLE __probe_fts USING fts5(body, tokenize = 'unicode61')")
    db.exec("INSERT INTO __probe_fts VALUES ('probe')")
    const hit = db.prepare("SELECT count(*) AS n FROM __probe_fts WHERE __probe_fts MATCH 'probe'").get()
    if (Number(hit?.n) !== 1) throw new Error('FTS5 self-check returned unexpected count')
    cachedProbe = {
      ok: true,
      version: ENGINE_VERSION,
      sqliteVersion: String(versionRow?.v || 'unknown'),
      fts5: true,
      runtime: process.execPath,
    }
    return cachedProbe
  } catch (error) {
    return {
      ok: false,
      version: ENGINE_VERSION,
      sqliteVersion: null,
      fts5: false,
      runtime: process.execPath,
      error: String(error?.message || error),
    }
  } finally {
    if (db) {
      try { db.close() } catch {}
    }
  }
}

// Compare PEP 440-ish / semver strings without a dependency. A plain release is
// newer than a pre-release of the same number (`0.11.0` > `0.11.0b3`).
export function compareVersions(a, b) {
  const split = (value) => {
    const text = String(value || '').trim()
    const match = text.match(/^(\d+)\.(\d+)\.(\d+)(.*)$/)
    if (!match) return { nums: [0, 0, 0], pre: text }
    return { nums: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] || '' }
  }
  const left = split(a)
  const right = split(b)
  for (let i = 0; i < 3; i += 1) {
    if (left.nums[i] !== right.nums[i]) return left.nums[i] - right.nums[i]
  }
  if (left.pre === right.pre) return 0
  if (!left.pre) return 1
  if (!right.pre) return -1
  return left.pre.localeCompare(right.pre, undefined, { numeric: true })
}

export function isVersionDowngrade(target, current) {
  if (!target || !current) return false
  return compareVersions(target, current) < 0
}

function legacyVersionDirs() {
  const root = trustedDirectory(engineDir(), path.dirname(path.resolve(engineDir())))
  if (!root) return []
  try {
    return fs.readdirSync(root.path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink()
        && !entry.name.startsWith('.') && entry.name !== ENGINE_VERSION && entry.name !== 'runtime')
      .map((entry) => {
        const dir = path.join(root.path, entry.name)
        const trusted = trustedDirectory(dir, root.real)
        if (!trusted || !strictDescendant(trusted.real, root.real)) return null
        const isLegacy = fs.existsSync(path.join(trusted.path, 'venv')) || /^\d+\.\d+\.\d+/.test(entry.name)
        return isLegacy ? { version: entry.name, dir: trusted.path } : null
      })
      .filter(Boolean)
      .sort((a, b) => compareVersions(b.version, a.version))
  } catch {
    return []
  }
}

function dirSizeBytes(dir) {
  let total = 0
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      try {
        const stat = fs.lstatSync(full)
        if (stat.isSymbolicLink()) continue
        if (stat.isDirectory()) total += dirSizeBytes(full)
        else if (stat.isFile()) total += stat.size
      } catch {}
    }
  } catch {}
  return total
}

function currentRecord(probe) {
  if (!probe.ok) return null
  return {
    version: ENGINE_VERSION,
    runtime: 'node:sqlite',
    sqliteVersion: probe.sqliteVersion,
    fts5: probe.fts5,
    python: process.execPath,
    venv: null,
    commands: [...REQUIRED_COMMANDS],
    optionalCommands: [...OPTIONAL_COMMANDS],
    mirror: 'builtin',
    installedAt: 'builtin',
  }
}

export function listEngineVersions() {
  const probe = probeBuiltinSqlite()
  const rows = [{
    version: ENGINE_VERSION,
    current: true,
    recommended: true,
    installed: probe.ok,
    installedAt: 'builtin',
    mirror: 'builtin',
    sqliteVersion: probe.sqliteVersion,
  }]
  for (const legacy of legacyVersionDirs()) {
    rows.push({
      version: legacy.version,
      current: false,
      recommended: false,
      installed: true,
      legacy: true,
      installedAt: null,
      mirror: 'legacy-python',
    })
  }
  return rows
}

export function engineStatus() {
  const probe = probeBuiltinSqlite()
  const current = currentRecord(probe)
  return {
    status: probe.ok ? 'ready' : 'error',
    recommendedVersion: ENGINE_VERSION,
    current,
    versions: listEngineVersions(),
    state: {
      status: probe.ok ? 'ready' : 'error',
      step: probe.ok ? 'ready' : 'probe-failed',
      error: probe.ok ? null : probe.error,
      startedAt: null,
      finishedAt: null,
      updatedAt: null,
    },
    log: path.join(logsDir(), 'install.log'),
  }
}

function quarantineInvalidLegacyEngineMetadata() {
  const root = trustedDirectory(engineDir(), dataDir())
  if (!root) return []
  const quarantined = []
  for (const name of ['current.json', 'state.json']) {
    const target = path.join(root.path, name)
    let stat = null
    try { stat = fs.lstatSync(target) } catch { continue }
    if (!stat.isFile() || stat.isSymbolicLink()) continue
    let actual
    try {
      actual = fs.realpathSync.native(target)
      if (!strictDescendant(actual, root.real)) continue
    } catch { continue }
    let keep = false
    try {
      const parsed = JSON.parse(fs.readFileSync(actual, 'utf8'))
      if (name === 'current.json') {
        keep = Boolean(
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          && typeof parsed.python === 'string' && path.isAbsolute(parsed.python)
          && typeof parsed.venv === 'string' && path.isAbsolute(parsed.venv),
        )
      } else {
        keep = Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      }
    } catch {
      keep = false
    }
    if (!keep) {
      const backup = `${actual}.repaired-${Date.now()}`
      try {
        fs.renameSync(actual, backup)
        quarantined.push(path.basename(backup))
      } catch {}
    }
  }
  return quarantined
}

export async function ensureEngine({ force = false, beforeSwitch = null, log } = {}) {
  let repairedLegacy = []
  if (force) {
    if (typeof beforeSwitch === 'function') {
      try { await beforeSwitch() } catch {}
    }
    repairedLegacy = quarantineInvalidLegacyEngineMetadata()
  }
  const probe = probeBuiltinSqlite({ force: true })
  const status = engineStatus()
  if (typeof log === 'function') {
    log(probe.ok
      ? `builtin SQLite ${probe.sqliteVersion} + FTS5 engine ready (${ENGINE_VERSION})`
      : `builtin SQLite probe failed: ${probe.error}`)
  }
  if (!probe.ok) {
    return { ok: false, status: 'error', version: ENGINE_VERSION, error: probe.error, current: null, unchanged: true }
  }
  return {
    ok: true,
    status: 'ready',
    version: ENGINE_VERSION,
    current: status.current,
    unchanged: repairedLegacy.length === 0,
    ...(repairedLegacy.length ? { quarantined: repairedLegacy } : {}),
  }
}

export async function switchEngineVersion(version) {
  const target = String(version || '').trim()
  const probe = probeBuiltinSqlite()
  if (target === ENGINE_VERSION && probe.ok) {
    return { ok: true, current: currentRecord(probe), unchanged: true }
  }
  return { ok: false, error: `version ${target || '(empty)'} is not installed (builtin engine is ${ENGINE_VERSION})` }
}

export async function fetchAvailableVersions() {
  return {
    ok: true,
    package: ENGINE_VERSION,
    source: 'node:sqlite',
    versions: [ENGINE_VERSION],
    latest: ENGINE_VERSION,
    cached: true,
    fetchedAt: stamp(),
  }
}

export function pruneEngineVersions({ keep = 3 } = {}) {
  const legacy = legacyVersionDirs()
  const retain = Math.max(0, Number.isFinite(Number(keep)) ? Math.floor(Number(keep)) : 3)
  const victims = legacy.slice(Math.max(0, retain - 1))
  const removed = []
  const failed = []
  const root = trustedDirectory(engineDir(), path.dirname(path.resolve(engineDir())))
  if (!root) return { removed: [], failed: [], kept: [ENGINE_VERSION] }
  for (const item of victims) {
    const trusted = trustedDirectory(item.dir, root.real)
    if (!trusted || !strictDescendant(trusted.real, root.real)) continue
    try {
      fs.rmSync(trusted.real, { recursive: true, force: false })
      removed.push(item.version)
    } catch (error) {
      failed.push({ version: item.version, error: String(error?.message || error) })
    }
  }
  return {
    removed,
    failed,
    kept: [ENGINE_VERSION, ...legacy.slice(0, Math.max(0, retain - 1)).map((item) => item.version)],
  }
}

export function removeEngineVersion(version) {
  const target = String(version || '').trim()
  if (!target || target === ENGINE_VERSION) {
    return { ok: false, error: `cannot remove builtin engine (${ENGINE_VERSION})` }
  }
  if (target === 'runtime' || target.includes('/') || target.includes('\\') || target === '.' || target === '..') {
    return { ok: false, error: 'invalid engine version name' }
  }
  const legacy = legacyVersionDirs().find(item => item.version === target)
  if (!legacy) return { ok: false, error: 'engine version is not an installed legacy directory' }
  const root = trustedDirectory(engineDir(), path.dirname(path.resolve(engineDir())))
  if (!root) return { ok: false, error: 'engine directory is unavailable or unsafe' }
  const trusted = trustedDirectory(legacy.dir, root.real)
  if (!trusted || !strictDescendant(trusted.real, root.real)) return { ok: false, error: 'engine path escaped or is not a real directory' }
  fs.rmSync(trusted.real, { recursive: true, force: false })
  return { ok: true, removed: target }
}

export function engineVersionSizes() {
  const out = { [ENGINE_VERSION]: 0 }
  for (const item of legacyVersionDirs()) {
    out[item.version] = dirSizeBytes(item.dir)
  }
  return out
}

export function readInstallLogTail(lines = 12) {
  const file = path.join(logsDir(), 'install.log')
  try {
    const raw = fs.readFileSync(file, 'utf8')
    const all = raw.split(/\r?\n/).filter(Boolean)
    return all.slice(-Math.max(1, Number(lines) || 12))
  } catch {
    return []
  }
}
