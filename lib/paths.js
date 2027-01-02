import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

export function dataDir() {
  if (process.env.DSH_MEMU_MEMORY_HOME || process.env.DSH_MEMU_HOME) return process.env.DSH_MEMU_MEMORY_HOME || process.env.DSH_MEMU_HOME
  const legacy = path.join(dshHome(), 'dsh-memu')
  const current = path.join(dshHome(), 'dsh-memu-memory')
  // Existing installations keep their data in place; renaming a package is not a migration.
  return fs.existsSync(path.join(current, 'state.json')) || !fs.existsSync(legacy) ? current : legacy
}

export function engineDir(...parts) {
  return path.join(dataDir(), 'engine', ...parts)
}

export function logsDir() {
  return path.join(dataDir(), 'logs')
}

export function librariesDir() {
  return path.join(dataDir(), 'libraries')
}

export function indexDir() {
  return path.join(dataDir(), 'index')
}

export function downloadsDir() {
  return path.join(dataDir(), 'downloads')
}

// 记忆能力优化新增的旁路存储：证据层按库分目录，账本落在 index/<lib>.social.json。
export function evidenceDir(...parts) {
  return path.join(dataDir(), 'evidence', ...parts)
}

export function socialLedgerPath(libraryId) {
  return path.join(indexDir(), `${libraryId}.social.json`)
}


export function backupsDir() {
  return path.join(dataDir(), 'backups')
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

// A swallow-all read is what turns one transient failure into permanent data
// loss: every writer here does load -> mutate -> save, so returning "empty" for
// "unreadable" makes the next save atomically replace a whole library with
// nothing. Read failures are therefore classified, and a file we could not read
// is never written over. See docs/troubleshooting.md 2.3 (a read failure must never be saved back).
const readFailures = new Map()
let warnSink = null

export function setWarnSink(fn) {
  warnSink = typeof fn === 'function' ? fn : null
}

// 第二条参数是调用点（`file.js:line`）。warn-sink 会把消息脱敏成 hash，
// 光看诊断条目无从定位；带上调用点才能在不泄露正文的前提下找到出处。
export function warn(message) {
  let caller = ''
  try {
    const frames = String(new Error().stack || '').split('\n')
    // frames[0] 是 "Error"，frames[1] 是本函数：取第一个 lib/ 内的调用帧。
    for (const frame of frames.slice(1)) {
      const match = frame.match(/([A-Za-z0-9_.-]+\.(?:mjs|cjs|js)):(\d+):\d+/)
      if (match && !/^paths\.js$/.test(match[1])) { caller = `${match[1]}:${match[2]}`; break }
    }
  } catch {}
  try { warnSink?.(redactSecrets(message), caller) } catch {}
}

export function redactSecrets(value, secrets = []) {
  let text = String(value || '')
  for (const secret of secrets) if (typeof secret === 'string' && secret.length >= 8) text = text.split(secret).join('[REDACTED_KEY]')
  return text.replace(/\bsk-[A-Za-z0-9_-]{8,}\b|sk-[A-Za-z0-9_-]{10,}/g, '[REDACTED_KEY]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED_KEY]')
    .replace(/((?:api[_-]?key|access[_-]?token)\s*["']?\s*[:=]\s*["']?)[^\s"',;&]{8,}/gi, '$1[REDACTED_KEY]')
    .replace(/((?:https?|wss?|postgresql|postgres|mysql|redis|socks5):\/\/)[^/:@\s]*:[^/@\s]+@/gi, '$1[REDACTED]@')
}

export function memoryRefKey({ scope, libraryId = null, id }) {
  return JSON.stringify([scope, libraryId, id])
}

export function memoryContentRevision(entry) {
  const content = {
    title: redactSecrets(entry?.title || ''),
    body: redactSecrets(entry?.content || ''),
    source: entry?.source || 'inferred', sourceKind: entry?.source_kind || null,
    disclosure: entry?.disclosure || 'can_tell', visibility: entry?.visibility || 'shared',
    owner: entry?.owner || null, layer: entry?.layer || 'long_term',
    speakerId: entry?.speaker_id || null, absoluteDate: entry?.absolute_date || null,
    confidence: entry?.confidence ?? null, conflictsWith: entry?.conflicts_with || null,
    context: entry?.context || null, knownBy: entry?.known_by || null,
    links: entry?.links || [],
    attachments: (entry?.attachments || []).map(item => [item.sha256 || null, redactSecrets(item.caption || ''), item.kind || null]),
  }
  return crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex')
}

export function memoryRef({ scope, libraryId = null, id, entry }) {
  return { scope, libraryId: scope === 'global' ? null : libraryId, id, revision: memoryContentRevision(entry) }
}

export function readJsonStrict(file) {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, missing: true }
    return { ok: false, missing: false, kind: 'io', error }
  }
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch (error) {
    return { ok: false, missing: false, kind: 'corrupt', error }
  }
}

// Safe to move a corrupt file aside because every writer uses temp+rename: a
// reader can never observe a torn write, so a parse failure means the bytes on
// disk are genuinely bad rather than mid-write.
function quarantine(file) {
  const dest = `${file}.corrupt-${stamp().replace(/[:.]/g, '-')}`
  try {
    fs.renameSync(file, dest)
    return dest
  } catch {
    return null
  }
}

export function readJson(file, fallback = null) {
  const key = path.resolve(file)
  const result = readJsonStrict(file)
  if (result.ok) {
    readFailures.delete(key)
    return result.value
  }
  if (result.missing) {
    if (readFailures.get(key)?.kind === 'corrupt') return fallback
    readFailures.delete(key)
    return fallback
  }
  if (result.kind === 'corrupt') {
    const dest = quarantine(file)
    if (dest) {
      readFailures.set(key, { at: stamp(), kind: 'corrupt', quarantine: dest, code: 'INVALID_JSON', message: 'quarantined; restore a valid file before writing' })
      warn(`${file} is not valid JSON; kept as ${path.basename(dest)}; writes are blocked until a valid file is restored`)
      return fallback
    }
  }
  readFailures.set(key, { at: stamp(), kind: result.kind, code: result.error?.code || '', message: result.kind === 'corrupt' ? 'invalid JSON; quarantine failed' : String(result.error?.code || 'read failed') })
  warn(`cannot read ${file} (${result.error?.code || result.error}); writes are blocked until it reads cleanly again`)
  return fallback
}

/** Non-null when the file could not be read and is therefore write-protected. */
export function readFailure(file) {
  const key = path.resolve(file)
  if (!readFailures.has(key) && !fs.existsSync(file)) {
    try {
      const prefix = path.basename(file) + '.corrupt-'
      const kept = fs.readdirSync(path.dirname(file)).find(name => name.startsWith(prefix))
      if (kept) readFailures.set(key, { at: stamp(), kind: 'corrupt', code: 'INVALID_JSON', quarantine: path.join(path.dirname(file), kept), message: 'quarantined; restore a valid file before writing' })
    } catch {}
  }
  return readFailures.get(key) || null
}

/** Every file under `dir` currently write-protected by a failed read. */
export function readFailuresUnder(dir) {
  const root = path.resolve(dir) + path.sep
  const out = []
  for (const [file, failure] of readFailures) {
    if (file.startsWith(root)) out.push({ file, ...failure })
  }
  return out
}

export function assertWritable(file) {
  const failure = readFailure(file)
  if (!failure) return
  const error = new Error(`refusing to overwrite ${path.basename(file)}: an earlier read failed (${failure.code || failure.message})`)
  error.code = 'dsh-memu-memory/read-failed'
  throw error
}

export function assertJsonShape(file, value, valid) {
  if (valid(value)) return value
  const dest = quarantine(file)
  readFailures.set(path.resolve(file), { at: stamp(), kind: 'corrupt', code: 'INVALID_SHAPE', quarantine: dest, message: 'invalid JSON schema; restore a valid file before writing' })
  warn(`${path.basename(file)} has an invalid data shape; writes are blocked`)
  return null
}

export function writeJson(file, value) {
  assertWritable(file)
  ensureDir(path.dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    const fd = fs.openSync(tmp, 'r+')
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(tmp, file); break } catch (error) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code) || attempt >= 5) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8 * (attempt + 1))
      }
    }
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }) } catch {}
    throw error
  }
}

const heldLocks = new Set()

// 遗留锁判定阈值。锁内 action 只执行同步文件 IO，不跨 await
// （见 docs/contributing.md 的锁顺序约束），因此可以使用有界的存续时间。
// 进程可能在创建锁后、写入 pid 前退出，空锁也需要按年龄回收，避免永久阻止写入。
// 多个进程同时写 state.json 时，持锁方只做同步文件 IO（读/合并/写/改名），
// 但慢盘与杀软扫描会让单次持锁到几百毫秒；共享 runner 上 4 个进程并发时
// 500ms 预算会被耗尽并误报 busy。2s 预算只影响真实竞争时的等待上限，
// 遗弃锁仍按 LOCK_MAX_AGE_MS/进程存活状态回收。
const LOCK_ACQUIRE_BUDGET_MS = 2_000
const LOCK_EMPTY_STALE_MS = 10_000
const LOCK_MAX_AGE_MS = 60_000

// paths.js 不 import diagnostics.js（否则成环）：锁事件扔给 sink，方向永远单向。
let lockEventSink = null

export function setLockEventSink(fn) {
  lockEventSink = typeof fn === 'function' ? fn : null
}

function lockEvent(event) {
  try { lockEventSink?.(event) } catch {}
}

/** 锁载荷 = `pid\nISO 时间\n`。旧锁只有一行裸 pid，解析器两种都认。 */
function parseLockOwner(raw) {
  const lines = String(raw || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const pid = Number(lines[0])
  const at = lines[1] && Number.isFinite(Date.parse(lines[1])) ? Date.parse(lines[1]) : null
  return { pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null, at, raw: lines[0] || '' }
}

function lockAgeMs(lockPath, now = Date.now()) {
  try { return Math.max(0, now - fs.statSync(lockPath).mtimeMs) } catch { return null }
}

/**
 * 判断一个已存在的锁是不是遗留物；是则返回原因，否则 null（= 真有主，继续等）。
 *
 * 三档判据，都不依赖"锁内容必须像 pid"：
 * - 载荷里没有合法 pid（0 字节、被截断、别的格式）：扛过 LOCK_EMPTY_STALE_MS 就算遗弃，
 *   因为 open 与 write 之间只有毫秒级窗口；
 * - pid 存活探测：ESRCH 即死主，立刻清；
 * - pid 是本进程但当前没有事务持有它（heldLocks 无记录）：说明是上一轮同 pid 进程的残骸；
 * - 任何锁超过 LOCK_MAX_AGE_MS：同步事务不可能持锁这么久，按遗弃处理。
 */
export function inspectLock(lockPath, now = Date.now()) {
  const ageMs = lockAgeMs(lockPath, now)
  if (ageMs === null) return null
  let raw = ''
  try { raw = fs.readFileSync(lockPath, 'utf8') } catch {}
  const owner = parseLockOwner(raw)
  const detail = { lockPath, owner: owner.pid, raw: owner.raw.slice(0, 40), ageMs }
  if (owner.pid === null) {
    return ageMs >= LOCK_EMPTY_STALE_MS ? { reason: 'unparseable-owner', detail } : null
  }
  // 自己 pid 但内存里没有对应事务：可能是本地遗留，也可能是同一进程里的另一个插件
  // 副本正持有它。只有前者可以破，所以再等 LOCK_EMPTY_STALE_MS 才认——立刻破会把
  // 另一个副本正在写的事务拆掉。
  if (owner.pid === process.pid && !heldLocks.has(lockPath)) {
    return ageMs >= LOCK_EMPTY_STALE_MS ? { reason: 'own-pid-without-transaction', detail } : null
  }
  if (owner.pid !== process.pid) {
    try { process.kill(owner.pid, 0) } catch (probe) {
      if (probe?.code === 'ESRCH') return { reason: 'dead-owner', detail }
    }
  }
  if (ageMs >= LOCK_MAX_AGE_MS) return { reason: 'aged-out', detail }
  return null
}

/** 扫描数据目录下的全部 *.lock（深度 3：index/、libraries/ 一层就到）。 */
export function scanMemoryLocks({ root = dataDir(), maxDepth = 3, now = Date.now() } = {}) {
  const found = []
  const walk = (dir, depth) => {
    if (depth > maxDepth) return
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name)
      let isDir = entry.isDirectory()
      // 符号链接按"不跟随"处理：数据目录里没有需要跟进去的锁。
      if (entry.isSymbolicLink()) continue
      if (isDir) { walk(abs, depth + 1); continue }
      if (!entry.name.endsWith('.lock')) continue
      const stale = inspectLock(abs, now)
      const ageMs = lockAgeMs(abs, now)
      let raw = ''
      try { raw = fs.readFileSync(abs, 'utf8') } catch {}
      found.push({
        path: abs,
        rel: path.relative(root, abs),
        bytes: Buffer.byteLength(raw),
        owner: parseLockOwner(raw).pid,
        ageMs,
        stale: Boolean(stale),
        reason: stale?.reason || null,
      })
    }
  }
  walk(root, 1)
  return found
}

/**
 * 释放遗留锁。force=true 时连"看不出遗弃"的锁也一并清（手动修复入口用它，调用方必须
 * 是显式确认过的操作）；默认只清 inspectLock 判定为遗弃的那些。
 */
export function releaseStaleLocks({ force = false, root, now = Date.now() } = {}) {
  const scanned = scanMemoryLocks({ root, now })
  const released = []
  const kept = []
  for (const lock of scanned) {
    if (!lock.stale && !force) { kept.push(lock); continue }
    try {
      fs.unlinkSync(lock.path)
      released.push({ ...lock, reason: lock.reason || 'forced' })
      lockEvent({
        level: 'info',
        code: 'MEMU_LOCK_RELEASED',
        message: `released a stale memory store lock (${lock.reason || 'forced'}): ${lock.rel}`,
        detail: { lockPath: lock.path, reason: lock.reason || 'forced', owner: lock.owner, ageMs: lock.ageMs },
        repair: 'release-stale-locks',
      })
    } catch (error) {
      kept.push({ ...lock, error: error?.code || String(error?.message || error) })
    }
  }
  return { scanned: scanned.length, released, kept }
}

export async function retryStoreWrite(action, attempts = 4) {
  for (let attempt = 0; ; attempt++) {
    try { return action() } catch (error) {
      if (!['DSH_MEMU_STORE_BUSY', 'EPERM', 'EBUSY', 'EACCES'].includes(error?.code) || attempt >= attempts - 1) throw error
      await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)))
    }
  }
}

/** Synchronous transactions never hold this lock across a backend/network await. */
export function withFileLock(file, action) {
  const lock = `${path.resolve(file)}.lock`
  if (heldLocks.has(lock)) return action()
  ensureDir(path.dirname(lock))
  const until = Date.now() + LOCK_ACQUIRE_BUDGET_MS
  let fd
  while (fd === undefined) {
    try {
      fd = fs.openSync(lock, 'wx', 0o600)
      // pid 写在第一行：旧版本只用一行裸 pid，两种载荷的解析器是同一个 parseLockOwner。
      fs.writeFileSync(fd, `${process.pid}\n${new Date().toISOString()}\n`)
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const stale = inspectLock(lock)
      if (stale) {
        // 遗弃锁就地释放并重试：这是"死锁自愈"，不需要调用方重来一遍。
        try { fs.unlinkSync(lock) } catch {}
        lockEvent({
          level: 'warn',
          code: 'MEMU_LOCK_BROKEN',
          reason: stale.reason,
          message: `released a stale memory store lock (${stale.reason}): ${path.basename(lock)}`,
          detail: stale.detail,
          hint: 'A lock whose owner process no longer exists (or whose payload was never written) is abandoned. Releasing it is safe: a live owner is never touched.',
          repair: 'release-stale-locks',
        })
        continue
      }
      if (Date.now() >= until) {
        const busy = new Error(`memory store is busy: ${path.basename(file)}; retry the operation`)
        busy.code = 'DSH_MEMU_STORE_BUSY'
        // 诊断要能回答"谁占着、占了多久"，光有一句 busy 查不动。
        let owner = null
        try { owner = parseLockOwner(fs.readFileSync(lock, 'utf8')).pid } catch {}
        busy.lockPath = lock
        busy.owner = owner
        busy.ageMs = lockAgeMs(lock)
        throw busy
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
    }
  }
  heldLocks.add(lock)
  try { return action() } finally {
    heldLocks.delete(lock)
    fs.closeSync(fd)
    for (let attempt = 0; ; attempt++) {
      try { fs.unlinkSync(lock); break } catch (error) {
        if (error.code === 'ENOENT') break
        if (['EPERM', 'EBUSY', 'EACCES'].includes(error.code) && attempt < 5) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * (attempt + 1))
          continue
        }
        warn(`could not release memory store lock: ${path.basename(lock)} (${error.code || 'IO error'})`)
        break
      }
    }
  }
}

export function stamp() {
  return new Date().toISOString()
}

/**
 * Windows 子进程的系统变量补齐。
 *
 * 宿主在工具化执行里把 `process.env` 清空后（docs/env-and-commands.md §9.1），注入进程的
 * 组件（输入法云缓存、DirectWrite 字体缓存）用 `%SystemDrive%\ProgramData\...` 拼路径时会
 * 展开失败，于是整串被当成相对路径写进**当前工作目录** —— 仓库里出现过字面量
 * `%SystemDrive%/ProgramData/...` 就是这么来的。
 *
 * 只补缺失的键：宿主给了正确的值就绝不覆盖。返回的是 overlay，调用方按
 * `{ ...overlay, ...process.env, ...explicit }` 的顺序合并。
 */
export function windowsSystemEnv(platform = process.platform, env = process.env) {
  if (platform !== 'win32') return {}
  const source = env || {}
  const drive = String(source.SystemDrive || source.HOMEDRIVE || 'C:')
  const root = String(source.SystemRoot || source.windir || source.WINDIR || (drive.replace(/\\$/, '') + '\\Windows')).replace(/\\/g, '/')
  const overlay = {}
  if (!source.SystemDrive) overlay.SystemDrive = drive
  if (!source.SystemRoot) overlay.SystemRoot = root
  if (!source.windir && !source.WINDIR) overlay.windir = root
  if (!source.PATH && !source.Path) overlay.PATH = root + '/system32'
  return overlay
}

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function isSafeId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(value)
    && value !== '.' && value !== '..' && !UNSAFE_OBJECT_KEYS.has(value.toLowerCase())
}

export function libraryIdForScope(scopeKey) {
  let hash = 2166136261
  for (let i = 0; i < scopeKey.length; i++) {
    hash ^= scopeKey.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `lib_${(hash >>> 0).toString(16)}`
}

export function shortHash(value) {
  let hash = 2166136261
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}
