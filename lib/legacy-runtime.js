import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { dataDir, engineDir } from './paths.js'
import { ENGINE_VERSION } from './builtin-engine.js'
import { directoryTreeMtime, strictDescendant, trustedDirectory } from './path-safety.js'

const pending = new Map()
const TOKEN_TTL_MS = 5 * 60 * 1000
const MAX_PENDING_TOKENS = 32
const STATUS_CACHE_TTL_MS = 15_000
let statusCache = null

function directorySize(dir) {
  let bytes = 0
  try {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name)
      try {
        const stat = fs.lstatSync(full)
        if (stat.isSymbolicLink()) continue
        bytes += stat.isDirectory() ? directorySize(full) : stat.size
      } catch {}
    }
  } catch {}
  return bytes
}

// Only real directories directly inside root are candidates; never follow or delete
// symlinks/junctions that could point into live vector runtimes or memory stores.
function candidate(dir, kind, version, rootReal) {
  const trusted = trustedDirectory(dir, rootReal)
  if (!trusted || !strictDescendant(trusted.real, rootReal)) return null
  return {
    id: crypto.createHash('sha256').update(`${kind}:${trusted.real}`).digest('hex').slice(0, 16),
    kind,
    ...(version ? { version } : {}),
    path: trusted.path,
    bytes: directorySize(trusted.path),
  }
}

function trustedEngineRoot() {
  return trustedDirectory(engineDir(), path.resolve(dataDir()))
}

// Legacy Python/uv locations created by the retired engine.js and managed-runtime.js:
// - engine/<version>/ (contains venv, or looks like a version directory)
// - engine/runtime/uv and engine/runtime/python
// Deliberately NEVER touch downloads/runtime or downloads/embeddings: vector-profile.js
// still scans both as live onnxruntime-node runtime locations.
export function legacyRuntimeCandidates() {
  const out = []
  const engine = trustedEngineRoot()
  if (!engine) return out
  const root = engine.path
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === ENGINE_VERSION || entry.name === 'runtime' || entry.name.startsWith('.')) continue
      const dir = path.join(root, entry.name)
      const isLegacyEngine = fs.existsSync(path.join(dir, 'venv')) || /^\d+\.\d+\.\d+/.test(entry.name)
      if (!isLegacyEngine) continue
      const item = candidate(dir, 'legacy-engine', entry.name, engine.real)
      if (item) out.push(item)
    }
  } catch {}
  const runtime = trustedDirectory(path.join(root, 'runtime'), engine.real)
  if (!runtime) return out
  for (const [sub, kind] of [
    ['uv', 'legacy-uv'],
    ['python', 'legacy-python'],
  ]) {
    const item = candidate(path.join(runtime.path, sub), kind, null, runtime.real)
    if (item) out.push(item)
  }
  return out
}

function statusFromCandidates(candidates) {
  return {
    available: candidates.length > 0,
    candidates: candidates.map(({ path: _path, ...item }) => item),
    totalBytes: candidates.reduce((sum, item) => sum + item.bytes, 0),
  }
}

export function legacyRuntimeStatus({ force = false } = {}) {
  const enginePath = path.resolve(engineDir())
  const engine = trustedEngineRoot()
  const runtime = engine ? path.join(engine.path, 'runtime') : null
  const key = [
    enginePath,
    engine?.real || 'unsafe',
    directoryTreeMtime(enginePath),
    directoryTreeMtime(runtime),
  ].join('|')
  const now = Date.now()
  if (!force && statusCache && statusCache.key === key && now - statusCache.at < STATUS_CACHE_TTL_MS) {
    return statusFromCandidates(statusCache.candidates)
  }
  const candidates = legacyRuntimeCandidates()
  statusCache = { key, at: now, candidates }
  return statusFromCandidates(candidates)
}

function issueToken(candidates) {
  const now = Date.now()
  for (const [key, value] of pending) if (value.expiresAt < now) pending.delete(key)
  while (pending.size >= MAX_PENDING_TOKENS) pending.delete(pending.keys().next().value)
  const token = crypto.randomBytes(24).toString('hex')
  pending.set(token, { expiresAt: now + TOKEN_TTL_MS, ids: new Set(candidates.map(item => item.id)) })
  return token
}

export function removeLegacyRuntime({ confirmed = false, token = '' } = {}) {
  const candidates = legacyRuntimeCandidates()
  if (!confirmed) {
    const status = statusFromCandidates(candidates)
    return { confirmationRequired: candidates.length > 0, token: candidates.length ? issueToken(candidates) : null, ...status }
  }
  const record = pending.get(String(token || ''))
  pending.delete(String(token || ''))
  if (!record || record.expiresAt < Date.now()) {
    const error = new Error('legacy runtime removal requires a fresh second confirmation')
    error.code = 'LEGACY_RUNTIME_CONFIRMATION_REQUIRED'
    throw error
  }
  const removed = []
  const failed = []
  const engine = trustedEngineRoot()
  const runtime = engine ? trustedDirectory(path.join(engine.path, 'runtime'), engine.real) : null
  for (const item of candidates) {
    if (!record.ids.has(item.id)) continue
    try {
      if (!engine) throw new Error('legacy runtime root is unavailable or unsafe')
      const boundary = item.kind === 'legacy-engine' ? engine.real : runtime?.real
      const trusted = boundary ? trustedDirectory(item.path, boundary) : null
      if (!trusted || !strictDescendant(trusted.real, engine.real)) {
        throw new Error('legacy runtime path is no longer a trusted directory')
      }
      fs.rmSync(trusted.real, { recursive: true, force: false })
      removed.push(item)
    } catch (error) {
      failed.push({ id: item.id, error: String(error?.message || error) })
    }
  }
  statusCache = null
  const status = legacyRuntimeStatus({ force: true })
  return { ok: failed.length === 0, removed: removed.map(({ path: _path, ...item }) => item), failed, remaining: status.candidates, totalBytes: status.totalBytes }
}
