// 诊断体系（lib/diagnostics.js / lib/environment-check.js / lib/paths.js 的锁判据）的回归测试。
// 这些代码的失败方式是"静默"：写盘失败被吞、锁永远不释放、摘要判定把好档案判废。
// 所以每个断言都盯着"它有没有发出可见信号"，而不是只看返回值。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-diagnostics-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const diag = await import('../lib/diagnostics.js')
const paths = await import('../lib/paths.js')
const vp = await import('../lib/vector-profile.js')

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test.beforeEach(() => {
  diag.clearDiagnostics()
  paths.setLockEventSink(null)
  paths.setWarnSink(null)
})

// ---------------------------------------------------------------- 记录与去重

test('the same fault inside the dedupe window bumps a counter instead of adding rows', () => {
  const first = diag.recordDiagnostic({ level: 'error', scope: 'vector', code: 'VECTOR_PROFILE_MANIFEST_CHANGED', message: 'manifest moved' })
  const second = diag.recordDiagnostic({ level: 'error', scope: 'vector', code: 'VECTOR_PROFILE_MANIFEST_CHANGED', message: 'manifest moved' })
  assert.equal(second.count, 2)
  assert.equal(second.id, first.id, 'a repeat must keep the same row id')
  const { items, total, counts } = diag.listDiagnostics({})
  assert.equal(total, 1)
  assert.equal(items[0].count, 2)
  assert.equal(counts.error, 1)
})

test('warn-sink rows merge across hours instead of filling the page with the same hash', t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const warn = () => diag.recordDiagnostic({ level: 'warn', scope: 'plugin', code: 'MEMU_WARNING', source: 'warn-sink',
    message: 'activity log could not be read: ENOENT', hint: 'warn 来源：activity-log.js:86' })
  const first = warn()
  now += 3 * 60 * 60_000
  const second = warn()
  // 60 秒窗口一过就另起一条，会让诊断页排满「同一句 × N」；按天合并只累加 count。
  assert.equal(second.id, first.id)
  assert.equal(second.count, 2)
  assert.equal(diag.listDiagnostics({}).total, 1)
  assert.match(String(second.hint), /activity-log\.js:86/)
})

test('a plugin warning carries its call site so a redacted row stays locatable', () => {
  const seen = []
  paths.setWarnSink((message, caller) => seen.push({ message, caller }))
  paths.warn('activity log could not be read: fixture')
  assert.equal(seen.length, 1)
  assert.match(seen[0].message, /fixture/)
  assert.match(String(seen[0].caller), /\.[a-z]*js:\d+$/)
})

test('a different message with the same code stays a separate row', () => {
  diag.recordDiagnostic({ level: 'error', scope: 'vector', code: 'LOCAL_VECTOR_WORKER_EXITED', message: 'worker died: a' })
  diag.recordDiagnostic({ level: 'error', scope: 'vector', code: 'LOCAL_VECTOR_WORKER_EXITED', message: 'worker died: b' })
  assert.equal(diag.listDiagnostics({}).total, 2)
})

test('token observations hours apart update one daily record without crowding out faults', t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const fault = diag.recordDiagnostic({ level: 'warn', code: 'INCIDENT_FIXTURE', message: 'worker failed' })
  const first = diag.recordDiagnostic({ level: 'info', code: 'MEMU_TOKEN_BUDGET', message: 'Memory token budget observation', detail: { schemaVersion: 1, turn: 1 } })
  now += 2 * 60 * 60_000
  diag.recordDiagnostic({ level: 'info', code: 'MEMU_TOKEN_BUDGET', message: 'Memory token budget observation', detail: { schemaVersion: 1, turn: 2 } })
  const listing = diag.listDiagnostics({})
  assert.equal(listing.total, 2)
  assert.equal(listing.items[0].id, first.id)
  assert.equal(listing.items[0].count, 2)
  assert.equal(listing.items[0].detail.turn, 2)
  assert.equal(listing.items[1].id, fault.id)
})

test('diagnostics land in their own file, not in the activity log', () => {
  diag.recordDiagnostic({ level: 'warn', scope: 'engine', code: 'ENGINE_MISSING', message: 'no python' })
  const csv = path.join(home, 'diagnostics', 'events.jsonl')
  assert.ok(fs.existsSync(csv), 'diagnostics/events.jsonl must exist')
  const lines = fs.readFileSync(csv, 'utf8').trim().split(/\r?\n/)
  assert.equal(lines.length, 1)
  assert.equal(JSON.parse(lines[0]).code, 'ENGINE_MISSING')
  assert.equal(fs.existsSync(path.join(home, 'logs', 'activity.jsonl')), false,
    'nothing may leak into the regular activity log')
})

test('filters by level and by free text, newest first', () => {
  diag.recordDiagnostic({ level: 'error', scope: 'vector', code: 'E1', message: 'alpha failed' })
  diag.recordDiagnostic({ level: 'info', scope: 'store', code: 'I1', message: 'beta repaired' })
  assert.equal(diag.listDiagnostics({ level: 'error' }).total, 1)
  assert.equal(diag.listDiagnostics({ q: 'beta' }).items[0].code, 'I1')
  assert.equal(diag.listDiagnostics({ q: 'nothing-matches-this' }).total, 0)
  assert.equal(diag.listDiagnostics({}).items[0].code, 'I1', 'newest first')
})

test('only the latest 100 records remain in memory and on disk, including after restart', () => {
  for (let i = 0; i < 135; i++) diag.recordDiagnostic({ level: 'warn', code: 'RETENTION_' + i, message: 'retention fixture ' + i })
  const listing = diag.listDiagnostics({ limit: 500 })
  assert.equal(listing.total, 100)
  assert.equal(listing.items[0].code, 'RETENTION_134')
  assert.equal(listing.items.at(-1).code, 'RETENTION_35')
  const file = path.join(home, 'diagnostics', 'events.jsonl')
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 100)
  assert.equal(fs.existsSync(path.join(home, 'diagnostics', 'events.1.jsonl')), false)
  const script = `const d = await import(${JSON.stringify(pathToFileURL(path.resolve('lib/diagnostics.js')).href)}); console.log(JSON.stringify(d.listDiagnostics({limit:1000})))`
  const restarted = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, DSH_MEMU_HOME: home, DSH_MEMU_MEMORY_HOME: home }, encoding: 'utf8',
  }))
  assert.equal(restarted.total, 100)
  assert.deepEqual(restarted.items.map(item => item.id), listing.items.map(item => item.id))
  assert.equal(diag.diagnosticStats().maxRecords, 100)
})

test('startup trims legacy and rotated logs while ordinary reads remain read-only', () => {
  const seed = diag.recordDiagnostic({ code: 'RETENTION_SEED', message: 'retention fixture' })
  const entries = Array.from({ length: 150 }, (_, index) => ({ ...seed, code: 'LEGACY_' + index }))
  const current = path.join(home, 'diagnostics', 'events.jsonl')
  const rotated = path.join(home, 'diagnostics', 'events.1.jsonl')
  fs.writeFileSync(rotated, entries.slice(0, 80).map(item => JSON.stringify(item) + '\n').join(''))
  fs.writeFileSync(current, entries.slice(80).map(item => JSON.stringify(item) + '\n').join(''))
  const before = fs.readFileSync(current, 'utf8')
  const script = `const d = await import(${JSON.stringify(pathToFileURL(path.resolve('lib/diagnostics.js')).href)});
    const before = d.listDiagnostics({});
    if (process.env.RETENTION_MAINTAIN) d.maintainDiagnosticRetention();
    console.log(JSON.stringify(before.items.map(item => item.code)))`
  const run = maintain => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, DSH_MEMU_HOME: home, DSH_MEMU_MEMORY_HOME: home, RETENTION_MAINTAIN: maintain ? '1' : '' }, encoding: 'utf8',
  }))
  assert.deepEqual(run(false), entries.slice(-100).map(item => item.code).reverse())
  assert.equal(fs.readFileSync(current, 'utf8'), before)
  assert.equal(fs.existsSync(rotated), true)
  assert.equal(run(true).length, 100)
  assert.equal(fs.readFileSync(current, 'utf8').trim().split('\n').length, 100)
  assert.equal(fs.existsSync(rotated), false)
})

test('a repeated event moves to the latest position and persists its newest details and count', () => {
  const first = diag.recordDiagnostic({ level: 'info', code: 'MEMU_TOKEN_BUDGET', message: 'Memory token budget observation',
    detail: { schemaVersion: 1, turn: 1, limit: 2000, estimated: 500, remaining: 1500 } })
  diag.recordDiagnostic({ code: 'BETWEEN', message: 'another event' })
  diag.recordDiagnostic({ level: 'info', code: 'MEMU_TOKEN_BUDGET', message: 'Memory token budget observation',
    detail: { schemaVersion: 1, turn: 2, limit: 2000, estimated: 925, remaining: 1075 } })
  const last = diag.listDiagnostics({}).items[0]
  assert.equal(last.id, first.id)
  assert.equal(last.count, 2)
  assert.equal(last.detail.turn, 2)
  assert.equal(last.context.estimated, 925)
  const stored = fs.readFileSync(path.join(home, 'diagnostics', 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(stored.at(-1).count, 2)
  assert.equal(stored.at(-1).detail.turn, 2)
})

test('evicted acknowledgements never silence a later occurrence of the same fault', () => {
  diag.recordDiagnostic({ code: 'EVICTED_FAULT', message: 'failed worker' })
  diag.acknowledgeDiagnostics({ codes: ['EVICTED_FAULT'] })
  for (let i = 0; i < 100; i++) diag.recordDiagnostic({ level: 'info', code: 'FILL_' + i, message: 'observation ' + i })
  diag.recordDiagnostic({ code: 'EVICTED_FAULT', message: 'failed worker' })
  assert.deepEqual(diag.diagnosticAlerts().alerts.map(item => item.code), ['EVICTED_FAULT'])
})

test('detail is captured for repair but secrets are redacted', () => {
  diag.recordDiagnostic({
    level: 'error',
    scope: 'vector',
    code: 'LOCAL_VECTOR_WORKER_EXITED',
    message: 'worker exited',
    detail: { stderrTail: 'OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz 0123' },
  })
  const row = diag.listDiagnostics({}).items[0]
  assert.match(row.detail.stderrTail, /^OPENAI_API_KEY=/)
  assert.doesNotMatch(row.detail.stderrTail, /sk-abcdefghijklmnopqrstuvwxyz/)
})

// ---------------------------------------------------------------- 启动告警

test('alerts only carry unacknowledged error/warn rows and stop after acknowledgement', () => {
  diag.recordDiagnostic({ level: 'info', scope: 'store', code: 'I1', message: 'just information' })
  diag.recordDiagnostic({ level: 'error', scope: 'vector', code: 'E1', message: 'broken' })
  const first = diag.diagnosticAlerts()
  assert.deepEqual(first.alerts.map(alert => alert.code), ['E1'], 'info rows never raise a popup')
  diag.acknowledgeDiagnostics({ codes: ['E1'] })
  assert.equal(diag.diagnosticAlerts().alerts.length, 0, 'an acknowledged fault is not re-announced')
  // 同一个故障再次出现：出现次数超过已确认次数，必须重新提醒一次。
  diag.recordDiagnostic({ level: 'error', scope: 'vector', code: 'E1', message: 'broken' })
  assert.deepEqual(diag.diagnosticAlerts().alerts.map(alert => alert.code), ['E1'])
})

// ---------------------------------------------------------------- 修复记账

test('acknowledgement covers the cumulative count across separate fault events', () => {
  for (let i = 0; i < 21; i++) {
    const event = diag.recordDiagnostic({ scope: 'vector', code: 'LOCAL_VECTOR_RUNTIME_ABSENT', message: 'runtime missing' })
    event.lastAtMs = 0
  }
  const alert = diag.diagnosticAlerts().alerts[0]
  assert.equal(alert.count, 21)
  assert.equal(diag.acknowledgeDiagnostics({ keys: [alert.key] }).remaining, 0)
  assert.equal(diag.listDiagnostics().total, 21, 'acknowledging must preserve diagnostic evidence')
  diag.recordDiagnostic({ scope: 'vector', code: 'LOCAL_VECTOR_RUNTIME_ABSENT', message: 'runtime missing' })
  assert.equal(diag.diagnosticAlerts().alerts[0].count, 22, 'a new failure after recovery must alert again')
})

test('a successful probe only clears failures observed before that probe started', () => {
  const startedAt = new Date().toISOString()
  const old = diag.recordDiagnostic({ scope: 'vector', code: 'LOCAL_VECTOR_RUNTIME_ABSENT', message: 'runtime missing' })
  old.lastAt = new Date(Date.parse(startedAt) - 1000).toISOString()
  old.lastAtMs = 0
  const newer = diag.recordDiagnostic({ scope: 'vector', code: 'LOCAL_VECTOR_RUNTIME_ABSENT', message: 'runtime missing' })
  newer.lastAt = new Date(Date.parse(startedAt) + 1000).toISOString()
  diag.recordDiagnostic({ scope: 'vector', code: 'LOCAL_VECTOR_HEALTH_FAILED', message: 'worker failed' })
  diag.acknowledgeDiagnostics({ codes: ['LOCAL_VECTOR_RUNTIME_ABSENT'], before: startedAt })
  const alerts = diag.diagnosticAlerts().alerts
  assert.equal(alerts.length, 2, 'new absence failures and unrelated worker failures remain visible')
  assert.equal(alerts.find(alert => alert.code === 'LOCAL_VECTOR_RUNTIME_ABSENT').acknowledged, 1)
})

test('repair outcomes are recorded either way, so a failed repair is still diagnosable', () => {
  diag.recordRepair({ action: 'release-stale-locks', ok: true, detail: { released: 2 } })
  diag.recordRepair({ action: 'reinstall-engine', ok: false, detail: { stage: 'download' } })
  const rows = diag.listDiagnostics({}).items
  const ok = rows.find(row => row.code === 'MEMU_DIAGNOSTIC_REPAIRED')
  const failed = rows.find(row => row.code === 'MEMU_DIAGNOSTIC_REPAIR_FAILED')
  assert.ok(ok, 'a successful repair is recorded')
  assert.ok(failed, 'a failed repair is recorded too')
  assert.equal(failed.level, 'error')
  assert.equal(failed.detail.action, 'reinstall-engine')
  assert.equal(failed.detail.stage, 'download')
})

test('clearDiagnostics empties the ring and the file', () => {
  diag.recordDiagnostic({ level: 'error', scope: 'vector', code: 'E1', message: 'x' })
  diag.clearDiagnostics()
  assert.equal(diag.listDiagnostics({}).total, 0)
  assert.equal(fs.existsSync(path.join(home, 'diagnostics', 'events.jsonl')), false,
    'clearing must not leave a file that is re-read on the next start')
})

// ---------------------------------------------------------------- 锁判据

const lockFile = (name, body, ageMs = 0) => {
  const file = path.join(home, 'locks', name + '.lock')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
  if (ageMs) {
    const when = new Date(Date.now() - ageMs)
    fs.utimesSync(file, when, when)
  }
  return file
}

test('an empty lock file is stale only after the grace window', () => {
  const fresh = lockFile('fresh-empty', '')
  assert.equal(paths.inspectLock(fresh), null, 'a lock being created right now is not stale')
  const old = lockFile('old-empty', '', 30_000)
  assert.equal(paths.inspectLock(old)?.reason, 'unparseable-owner')
})

test('a lock owned by a dead pid is stale immediately', () => {
  // pid 2^22 以上在这两个平台都远超 pid_max，kill(pid, 0) 必然 ESRCH。
  const dead = lockFile('dead', '4194303\n' + new Date().toISOString())
  assert.equal(paths.inspectLock(dead)?.reason, 'dead-owner')
})

test('a live foreign owner keeps the lock, and a very old one ages out', () => {
  const live = lockFile('live', `${process.ppid}\n` + new Date().toISOString())
  assert.equal(paths.inspectLock(live), null, 'pid 1 exists; the lock must be respected')
  const aged = lockFile('aged', `${process.ppid}\n` + new Date().toISOString(), 5 * 60_000)
  assert.equal(paths.inspectLock(aged)?.reason, 'aged-out')
})

test('a lock naming our own pid without a held transaction waits for the grace window', () => {
  const own = lockFile('own', String(process.pid))
  assert.equal(paths.inspectLock(own), null, 'another copy of the plugin may hold it')
  const old = lockFile('own-old', String(process.pid), 30_000)
  assert.equal(paths.inspectLock(old)?.reason, 'own-pid-without-transaction')
})

test('releaseStaleLocks only removes the ones it can prove are abandoned', () => {
  const abandoned = lockFile('abandoned', '', 30_000)
  const healthy = lockFile('healthy', `${process.ppid}\n` + new Date().toISOString())
  const report = paths.releaseStaleLocks()
  // 同一份 home 里前面的用例也留了遗弃锁，所以只核对"这一个被清掉、健康的没被动"。
  assert.ok(report.released.some(item => path.resolve(item.path) === path.resolve(abandoned)))
  assert.equal(fs.existsSync(abandoned), false)
  assert.equal(fs.existsSync(healthy), true)
})

test('breaking a stale lock reports an event so the diagnostics page can show it', () => {
  const seen = []
  paths.setLockEventSink(event => seen.push(event))
  const lock = path.join(home, 'store.json.lock')
  fs.writeFileSync(lock, '')
  const when = new Date(Date.now() - 30_000)
  fs.utimesSync(lock, when, when)
  // withFileLock 会先发现遗弃锁、清掉、再正常执行。
  const value = paths.withFileLock(path.join(home, 'store.json'), () => 'ok')
  assert.equal(value, 'ok')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].code, 'MEMU_LOCK_BROKEN')
  assert.equal(seen[0].reason, 'unparseable-owner')
})

test('a live lock still fails the write instead of being broken', () => {
  const target = path.join(home, 'busy.json')
  const lock = target + '.lock'
  fs.writeFileSync(lock, `${process.ppid}\n` + new Date().toISOString())
  try {
    assert.throws(() => paths.withFileLock(target, () => 'never'), /busy/i)
    assert.ok(fs.existsSync(lock), 'a live lock must survive the failure')
  } finally {
    fs.rmSync(lock, { force: true })
  }
})

// ---------------------------------------------------------------- 摘要兼容

test('all three digest algorithms are still accepted, so upgrades do not invalidate a profile', () => {
  const manifest = {
    id: 'm', dimension: 512, tokenizer: { vocab: 21128 },
    runtime: { engine: 'onnxruntime-node', version: '1.31.1' },
    files: [{ name: 'model.onnx', bytes: 10, sha256: 'c'.repeat(64) }],
  }
  const current = vp.manifestDigest(manifest)
  const raw = vp.rawManifestDigest(manifest)
  const legacy = vp.legacyManifestDigest(manifest)
  assert.ok(vp.manifestDigestAccepted(current, manifest))
  assert.ok(vp.manifestDigestAccepted(raw, manifest), '1.3.x digests stay valid')
  assert.ok(vp.manifestDigestAccepted(legacy, manifest), 'pre-1.3 digests stay valid')
  assert.equal(vp.manifestDigestAccepted('d'.repeat(64), manifest), false)
})

test('a mirror-only artifact change is metadata drift, not an identity change', () => {
  const artifact = { name: 'onnxruntime-node', version: '1.31.1', bytes: 10, sha256: 'e'.repeat(64) }
  const recorded = { id: 'm', dimension: 512, runtime: { engine: 'onnxruntime-node', artifacts: { 'win32-x64': artifact } } }
  const current = {
    id: 'm',
    dimension: 512,
    runtime: {
      engine: 'onnxruntime-node',
      artifacts: {
        'win32-x64': {
          ...artifact,
          sources: [{ id: 'npmjs', url: 'https://registry.npmjs.org' }, { id: 'npmmirror', label: '国内镜像' }],
        },
      },
    },
  }
  const drift = vp.manifestDrift(recorded, current)
  assert.deepEqual(drift.metadataOnly, ['runtime'])
  assert.deepEqual(drift.identityChanged, [], 'mirror metadata must not force a rebuild')
  assert.equal(vp.manifestDigest(recorded), vp.manifestDigest(current), 'the identity digest ignores mirrors')
})

test('a version or hash change inside an artifact is an identity change', () => {
  const recorded = { id: 'm', runtime: { engine: 'onnxruntime-node', artifacts: { 'win32-x64': { version: '1.31.1', sha256: 'a'.repeat(64) } } } }
  const current = { id: 'm', runtime: { engine: 'onnxruntime-node', artifacts: { 'win32-x64': { version: '1.32.0', sha256: 'a'.repeat(64) } } } }
  assert.deepEqual(vp.manifestDrift(recorded, current).identityChanged, ['runtime'])
})

test('environment diagnostics keep their scope, structured counts and safe hints across restart', () => {
  const entry = diag.recordDiagnostic({
    level: 'warn', scope: 'environment', code: 'ENV_ENTITY_FRAGMENTS',
    message: '实体碎片规划未完成，不能判定为干净：已进入规划 0 个实体',
    detail: { code: 'ENTITY_REPAIR_DEFERRED', partial: true, deferred: true, totalEntities: 3, totalEntitiesExact: true, scanned: 0, entityLimit: 256 },
    hint: '请到「图管理」按批核对候选', source: 'startup-check',
  })
  assert.equal(entry.detail.totalEntities, 3)
  const script = `const d = await import(${JSON.stringify(pathToFileURL(path.resolve('lib/diagnostics.js')).href)}); console.log(JSON.stringify(d.listDiagnostics({})))`
  const restarted = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, DSH_MEMU_HOME: home, DSH_MEMU_MEMORY_HOME: home }, encoding: 'utf8',
  }))
  const row = restarted.items.find(item => item.code === 'ENV_ENTITY_FRAGMENTS')
  assert.ok(row, 'environment rows survive restart')
  assert.equal(row.scope, 'environment')
  assert.equal(row.detail.code, 'ENTITY_REPAIR_DEFERRED')
  assert.equal(row.detail.partial, true)
  assert.equal(row.detail.totalEntities, 3)
  assert.equal(row.detail.scanned, 0)
  assert.match(row.hint, /environment check/i)
})

test('warn-sink call sites survive a restart while arbitrary legacy hints stay withheld', () => {
  diag.recordDiagnostic({ level: 'warn', scope: 'plugin', code: 'MEMU_WARNING', source: 'warn-sink',
    message: 'activity log could not be read: ENOENT', hint: 'warn 来源：activity-log.js:86' })
  diag.recordDiagnostic({ level: 'warn', scope: 'plugin', code: 'LEGACY_HINT', message: 'legacy hint fixture', hint: 'original-dialogue-value' })
  const script = `const d = await import(${JSON.stringify(pathToFileURL(path.resolve('lib/diagnostics.js')).href)}); console.log(JSON.stringify(d.listDiagnostics({})))`
  const restarted = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, DSH_MEMU_HOME: home, DSH_MEMU_MEMORY_HOME: home }, encoding: 'utf8',
  }))
  assert.match(restarted.items.find(item => item.code === 'MEMU_WARNING').hint, /activity-log\.js:86/)
  assert.equal(restarted.items.find(item => item.code === 'LEGACY_HINT').hint, null)
  assert.ok(!JSON.stringify(restarted).includes('original-dialogue-value'))
})

test('rows on disk survive a restart, so the page is not empty after a reload', () => {
  // 读盘不得无条件丢掉第一行，否则会出现"落盘了但重启后永远看不见"。
  diag.recordDiagnostic({ level: 'error', scope: 'vector', code: 'PERSISTED_ROW', message: 'survive me' })
  const entry = pathToFileURL(path.resolve('lib/diagnostics.js')).href
  const script = [
    "const diag = await import(process.env.MEMU_CHECK_ENTRY)",
    'const list = diag.listDiagnostics({})',
    'console.log(JSON.stringify({ total: list.total, code: list.items[0] && list.items[0].code }))',
  ].join('\n')
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, DSH_MEMU_HOME: home, DSH_MEMU_MEMORY_HOME: home, MEMU_CHECK_ENTRY: entry },
    encoding: 'utf8',
  }).trim()
  const parsed = JSON.parse(out.split('\n').pop())
  assert.equal(parsed.total >= 1, true, 'a fresh process must read the persisted rows')
  assert.equal(parsed.code, 'PERSISTED_ROW')
})

// docs/host-versions.md §13.6：台账指纹的运行时对应物。它不判断、不比版本号，
// 只是把已经发生过的结构探测结果聚合成一行——所以断言盯着"记下了什么"。
test('host surface records probe verdicts and refuses unregistered keys', async () => {
  const surface = await import('../lib/host-surface.js')
  const before = surface.hostSurface()
  assert.deepEqual(Object.keys(before).sort(), [...surface.HOST_SURFACES].sort())

  surface.noteHostSurface('rpcGuard', 'admit')
  assert.equal(surface.hostSurface().rpcGuard, 'admit')
  surface.noteHostSurface('rpcGuard', '')
  assert.equal(surface.hostSurface().rpcGuard, 'admit', 'an empty verdict never erases a known one')
  surface.noteHostSurface('semver', '0.2.3-alpha.1')
  assert.equal('semver' in surface.hostSurface(), false, 'a stale call site cannot invent a ledger key')

  const line = surface.hostSurfaceLine()
  assert.match(line, /rpcGuard=admit/)
  assert.equal(line.split(' ').length, surface.HOST_SURFACES.length)
  for (const part of line.split(' ')) assert.match(part, /^[a-zA-Z]+=\S+$/, 'every surface prints key=value: ' + line)
  surface.noteHostSurface('rpcGuard', before.rpcGuard)
})
