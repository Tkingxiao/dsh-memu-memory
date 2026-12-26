// 环境自检与修复动作的回归测试。
// 这套代码的价值全在"故障可见 + 修得动"：检查项漏报等于故障继续静默，
// 修复动作乱进安全名单等于半夜动用户数据。所以两条都要钉住。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-envcheck-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const env = await import('../lib/environment-check.js')
const diag = await import('../lib/diagnostics.js')
const paths = await import('../lib/paths.js')

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test.beforeEach(() => {
  diag.clearDiagnostics()
  paths.setLockEventSink(null)
  paths.setWarnSink(null)
  // 上一个用例留下的锁文件会被"整个数据目录"的扫描看见，先清干净再断言。
  try { fs.rmSync(path.join(home, 'locks'), { recursive: true, force: true }) } catch {}
})

test('只有当前版本、最近 7 天的告警才算需要处理', () => {
  const now = Date.parse('2026-12-20T00:00:00Z')
  const rows = [
    { at: '2026-12-19T00:00:00Z', versions: { plugin: '1.6.4' } },   // 今天，当前版本 → 要处理
    { at: '2026-12-01T00:00:00Z', versions: { plugin: '1.6.4' } },   // 当前版本但太旧 → 不算
    { at: '2026-12-19T00:00:00Z', versions: { plugin: '1.5.4' } },   // 旧版本的历史条目 → 不算
    { at: '2026-12-19T00:00:00Z' },                                   // 没记版本 → 保守算上
  ]
  const kept = env.attentionErrorsOf(rows, { now, pluginVersion: '1.6.4' })
  assert.equal(kept.length, 2)
  assert.equal(kept.includes(rows[0]), true, '当前版本的近期告警应点亮红点')
  assert.equal(kept.includes(rows[3]), true, '没记版本的条目要保守算上')
})

test('同一版本号的旧实现构建不会点亮当前告警', () => {
  const now = Date.parse('2026-12-20T00:00:00Z')
  const build = 'aaaaaaaaaaaaaaaa'
  const rows = [
    { at: '2026-12-19T00:00:00Z', versions: { plugin: '1.6.4', pluginBuild: build } },
    { at: '2026-12-19T00:00:00Z', versions: { plugin: '1.6.4', pluginBuild: 'bbbbbbbbbbbbbbbb' } },
    { at: '2026-12-19T00:00:00Z', versions: { plugin: '1.6.4' } },
    { at: '2026-12-19T00:00:00Z' },
  ]
  const kept = env.attentionErrorsOf(rows, { now, pluginVersion: '1.6.4', pluginBuild: build })
  assert.equal(kept.length, 2)
  assert.equal(kept.includes(rows[0]), true, '当前实现构建的近期告警要处理')
  assert.equal(kept.includes(rows[3]), true, '完全没记版本的条目继续保守算上')
  assert.equal(kept.includes(rows[1]), false, '同版本号的旧构建不算当前告警')
  assert.equal(kept.includes(rows[2]), false, '同版本号但没有构建凭据的旧记录不算当前告警')
})

test('RPC 健康只按当前插件实现与最近 24 小时失败降级', () => {
  const now = Date.parse('2026-12-20T12:00:00Z')
  const recent = '2026-12-20T11:00:00Z'
  const expired = '2026-12-18T11:00:00Z'
  const build = 'aaaaaaaaaaaaaaaa'
  const snapshot = env.rpcHealthFailuresOf([
    { layer: 'rpc', lastAt: recent, versions: { plugin: '1.6.4', pluginBuild: build } },
    { layer: 'rpc', lastAt: recent, versions: { plugin: '1.6.4', pluginBuild: 'bbbbbbbbbbbbbbbb' } },
    { layer: 'rpc', lastAt: recent, versions: { plugin: '1.6.4' } },
    { layer: 'rpc', lastAt: recent, versions: { plugin: '1.6.3', pluginBuild: build } },
    { layer: 'rpc', lastAt: recent },
    { layer: 'rpc', lastAt: expired, versions: { plugin: '1.6.4', pluginBuild: build } },
    { layer: 'vector', lastAt: recent, versions: { plugin: '1.6.4', pluginBuild: build } },
  ], { now, pluginVersion: '1.6.4', pluginBuild: build })
  assert.equal(snapshot.recentFailures, 1, '当前版本近期失败才降级')
  assert.equal(snapshot.historicalFailures, 5, '旧版本、旧构建、无构建和过期记录只进入历史')
  assert.equal(snapshot.otherVersionFailures, 1)
  assert.equal(snapshot.unattributedFailures, 3)
  assert.equal(snapshot.expiredFailures, 1)
  assert.equal(snapshot.currentVersion, '1.6.4')
  assert.equal(snapshot.currentBuild, build)
})

function lockFile(name, payload, ageMs = 0) {
  const dir = path.join(home, 'locks')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${name}.lock`)
  fs.writeFileSync(file, payload)
  if (ageMs) {
    const when = new Date(Date.now() - ageMs)
    fs.utimesSync(file, when, when)
  }
  return file
}

// ---------------------------------------------------------------- 检查项

test('every item carries the shape the diagnostics page renders', () => {
  const report = env.runEnvironmentCheck()
  assert.ok(Array.isArray(report.items) && report.items.length > 0, 'a check must produce items')
  for (const entry of report.items) {
    assert.ok(entry.id, 'item without id')
    assert.ok(typeof entry.title === 'string' && entry.title.length > 0, `${entry.id} has no title`)
    assert.ok(['ok', 'warn', 'error', 'skipped'].includes(entry.level), `${entry.id} has level ${entry.level}`)
    assert.equal(typeof entry.ok, 'boolean')
  }
  assert.equal(typeof report.ok, 'boolean')
  assert.equal(typeof report.checkedAt, 'string')
  assert.ok(report.counts && typeof report.counts.ok === 'number')
})

test('a writable data dir is reported ok, so the check itself is not the alarm', () => {
  const report = env.runEnvironmentCheck()
  const dataDir = report.items.find(entry => entry.id === 'data-dir')
  assert.ok(dataDir, 'data-dir must always be checked first')
  assert.equal(dataDir.ok, true)
})

test('an abandoned lock is reported with the repair that clears it', () => {
  lockFile('abandoned', '', 30_000)
  const report = env.runEnvironmentCheck()
  const locks = report.items.find(entry => entry.id === 'locks')
  assert.ok(locks, 'locks must be checked')
  assert.equal(locks.ok, false)
  assert.equal(locks.level, 'warn')
  assert.equal(locks.repair, 'release-stale-locks')
  assert.equal(locks.auto, true, 'clearing provably abandoned locks is safe enough to run at startup')
  assert.match(locks.detail, /abandoned\.lock/)
  assert.ok(report.repairs.includes('release-stale-locks'))
})

test('a healthy live lock is not reported as a problem', () => {
  lockFile('live', `${process.ppid}\n` + new Date().toISOString())
  const report = env.runEnvironmentCheck()
  const locks = report.items.find(entry => entry.id === 'locks')
  assert.ok(locks)
  assert.equal(locks.ok, true)
})

// ---------------------------------------------------------------- 修复门禁

test('repairEnvironment refuses to run without an explicit confirmation', async () => {
  await assert.rejects(
    () => env.repairEnvironment({ actions: ['release-stale-locks'] }),
    /confirmed === true/,
  )
})

test('a repair that runs is recorded, and the report reflects the new state', async () => {
  const abandoned = lockFile('abandoned', '', 30_000)
  const outcome = await env.repairEnvironment({ actions: ['release-stale-locks'], confirmed: true })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.results.length, 1)
  assert.equal(fs.existsSync(abandoned), false, 'the repair must actually remove the lock')
  const repaired = diag.listDiagnostics({}).items.find(row => row.code === 'MEMU_DIAGNOSTIC_REPAIRED')
  assert.ok(repaired, 'a successful repair is recorded in diagnostics')
  assert.equal(repaired.detail.action, 'release-stale-locks')
  const locks = outcome.after.items.find(entry => entry.id === 'locks')
  assert.equal(locks.ok, true, 'the post-repair check must show the fix')
})

test('a repair that fails is still recorded, with the error', async () => {
  const outcome = await env.repairEnvironment({ actions: ['not-a-real-action'], confirmed: true })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.results[0].ok, false)
  assert.match(outcome.results[0].detail, /unknown repair action/)
  const failed = diag.listDiagnostics({}).items.find(row => row.code === 'MEMU_DIAGNOSTIC_REPAIR_FAILED')
  assert.ok(failed, 'a failed repair must not disappear')
  assert.equal(failed.level, 'error')
  assert.match(failed.detail.action, /value withheld/, 'unknown caller-supplied actions are not exported as raw text')
})

test('startup auto-repair only touches the safe list', async () => {
  assert.deepEqual([...env.SAFE_REPAIRS].sort(), ['release-stale-locks', 'repoint-runtime-dir', 'resign-vector-profile'])
  for (const action of env.MANUAL_REPAIRS) {
    assert.ok(!env.SAFE_REPAIRS.includes(action), `${action} must never run automatically`)
  }
  const blocked = await env.autoRepairEnvironment({ actions: ['reinstall-engine'] })
  assert.equal(blocked.changed, false)
  assert.deepEqual(blocked.results, [], 'a manual action asked for by mistake must be ignored, not run')
})

test('every repair action has a label, so the page never shows a bare slug', () => {
  for (const action of [...env.SAFE_REPAIRS, ...env.MANUAL_REPAIRS]) {
    assert.ok(env.REPAIR_LABELS[action], `${action} has no label`)
  }
})

// ---------------------------------------------------------------- 实体碎片
test('the fragment finding reports, offers a confirmed-only repair, and is idempotent', async () => {
  const state = await import('../lib/state.js')
  const graph = await import('../lib/graph.js')
  const libraryId = state.createLibrary({ name: 'envcheck-fragments', cwd: path.join(home, 'fragments') }).id
  for (const name of ['南宫晚', '宫晚晴']) graph.createEntity({ libraryId, name, kind: 'person', status: 'confirmed' })
  state.savePrivateIndex(libraryId, { entries: {
    'mem-1': { title: '南宫晚晴的午后', content: '南宫晚晴坐在窗边讲这件事。', status: 'active', visibility: 'shared', layer: 'long_term' },
  } })

  const report = env.runEnvironmentCheck()
  const entry = report.items.find((row) => row.id === 'entity-fragments')
  assert.ok(entry, 'the check reports the fragment finding instead of staying silent')
  assert.equal(entry.repair, 'merge-entity-fragments')
  assert.equal(entry.manual, true, 'merging entity identity is never an unattended auto-repair')
  assert.equal(entry.auto, false)
  assert.ok(!env.SAFE_REPAIRS.includes('merge-entity-fragments'), 'and it is absent from the safe list')

  const outcome = await env.repairEnvironment({ actions: ['merge-entity-fragments'], confirmed: true })
  assert.equal(outcome.results[0].ok, true, JSON.stringify(outcome.results[0]))
  assert.match(outcome.results[0].detail, /合并 1 组/)
  assert.ok(graph.listEntities({ libraryId }).items.some((entity) => entity.name === '南宫晚晴'))

  const again = env.runEnvironmentCheck().items.find((row) => row.id === 'entity-fragments')
  assert.equal(again.ok, true, 'after the repair the finding clears instead of nagging')
  assert.equal(graph.listEntities({ libraryId }).items.length, 1)
})

test('large entity planning remains visibly deferred in both the check and confirmed manual repair', async (t) => {
  const state = await import('../lib/state.js')
  const libraryId = state.createLibrary({ name: 'envcheck-large-fragments', cwd: path.join(home, 'large-fragments') }).id
  const file = path.join(paths.indexDir(), `${libraryId}.entities.json`)
  const corpusFile = path.join(paths.indexDir(), `${libraryId}.json`)
  const entities = Object.fromEntries(Array.from({ length: 257 }, (_, i) => {
    const id = `ent-env-large-${i}`
    return [id, { id, name: `Person ${String(i).padStart(4, '0')}`, kind: 'person', status: 'confirmed' }]
  }))
  fs.writeFileSync(file, JSON.stringify({ version: 1, entities, relationships: {} }))
  state.savePrivateIndex(libraryId, { entries: {} })
  const before = fs.readFileSync(file, 'utf8')
  const read = fs.readFileSync.bind(fs)
  let corpusReads = 0
  t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (typeof target === 'string' && path.resolve(target) === path.resolve(corpusFile)) { corpusReads++; assert.fail('large checks must not traverse the corpus') }
    return read(target, ...args)
  })
  try {
    const finding = env.runEnvironmentCheck().items.find(row => row.id === 'entity-fragments')
    assert.equal(finding.ok, false)
    assert.equal(finding.code, 'ENTITY_REPAIR_DEFERRED')
    assert.equal(finding.partial, true)
    assert.equal(finding.deferred, true)
    assert.ok(finding.totalEntities >= 257)
    assert.equal(finding.entityLimit, 256)
    assert.match(finding.hint, /图管理/)
    assert.equal(finding.repair, null, 'a deferred scan must not advertise a bulk-merge fix')

    diag.clearDiagnostics()
    const outcome = await env.repairEnvironment({ actions: ['merge-entity-fragments'], confirmed: true })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.results[0].ok, false)
    assert.equal(outcome.results[0].code, 'ENTITY_REPAIR_DEFERRED')
    assert.equal(outcome.results[0].partial, true)
    assert.equal(outcome.results[0].deferred, true)
    assert.ok(outcome.results[0].totalEntities >= 257)
    assert.equal(outcome.results[0].entityLimit, 256)
    assert.match(outcome.results[0].detail, /未完成/)
    assert.match(outcome.results[0].detail, /图管理/)
    const deferred = diag.listDiagnostics().items.find(row => row.code === 'ENTITY_REPAIR_DEFERRED')
    assert.ok(deferred, 'deferred manual planning must remain observable')
    assert.match(deferred.hint, /图管理/)
    assert.ok(!diag.listDiagnostics().items.some(row => row.code === 'MEMU_DIAGNOSTIC_REPAIRED'), 'no false successful-repair event')
    assert.equal(outcome.after.items.find(row => row.id === 'entity-fragments').partial, true)
    assert.equal(fs.readFileSync(file, 'utf8'), before)
    assert.equal(corpusReads, 0)
  } finally { state.archiveLibrary(libraryId) }
})

test('an unreadable entity store records a per-library diagnostic with code, hint and context', async () => {
  const state = await import('../lib/state.js')
  const libraryId = state.createLibrary({ name: 'envcheck-corrupt-scan', cwd: path.join(home, 'corrupt-scan') }).id
  fs.writeFileSync(path.join(paths.indexDir(), `${libraryId}.entities.json`), '{ not json')
  try {
    diag.clearDiagnostics()
    const finding = env.runEnvironmentCheck().items.find(row => row.id === 'entity-fragments')
    assert.equal(finding.code, 'STATE_ENTITY_SCAN_FAILED')
    assert.match(finding.detail, /entity store|实体档案/)
    const entry = diag.listDiagnostics().items.find(row => row.code === 'STATE_ENTITY_SCAN_FAILED')
    assert.ok(entry, 'the per-library scan failure is recorded')
    assert.match(entry.message, /^实体碎片检查失败：ref:/)
    assert.match(entry.context.libraryId, /^ref:/)
    assert.match(entry.hint, /entity-dedupe|档案/)
    assert.ok(entry.error, 'the original error classification is preserved')
  } finally {
    state.archiveLibrary(libraryId)
  }
})

test('folder-disabled libraries are skipped instead of failing the entity scan', async () => {
  const state = await import('../lib/state.js')
  const graph = await import('../lib/graph.js')
  const cwd = path.join(home, 'disabled-folder')
  const libraryId = state.createLibrary({ name: 'envcheck-disabled', cwd }).id
  for (const name of ['南宫晚', '宫晚晴']) graph.createEntity({ libraryId, name, kind: 'person', status: 'confirmed' })
  state.setWorkspacePolicy(cwd, { useLibrary: false })
  try {
    diag.clearDiagnostics()
    const finding = env.runEnvironmentCheck().items.find(row => row.id === 'entity-fragments')
    assert.equal(finding.ok, true, 'a disabled folder is not a scan failure')
    assert.doesNotMatch(finding.title, /失败/)
    assert.match(finding.detail, /^ref:[a-f0-9]{16}（folder-private-disabled）$/)
    assert.ok(!diag.listDiagnostics().items.some(row => row.code === 'STATE_ENTITY_SCAN_FAILED'))
  } finally {
    state.setWorkspacePolicy(cwd, { useLibrary: true })
    state.archiveLibrary(libraryId)
  }
})

test('integration-managed libraries are scanned and repaired by internal maintenance without a grant', async () => {
  const state = await import('../lib/state.js')
  const graph = await import('../lib/graph.js')
  const cwd = path.join(home, 'integration-folder')
  const libraryId = state.createLibrary({ name: 'envcheck-integration', cwd }).id
  for (const name of ['南宫晚', '宫晚晴']) graph.createEntity({ libraryId, name, kind: 'person', status: 'confirmed' })
  state.savePrivateIndex(libraryId, { entries: {
    'mem-int-1': { title: '南宫晚晴的午后', content: '南宫晚晴坐在窗边讲这件事。', status: 'active', visibility: 'shared', layer: 'long_term' },
  } })
  state.updateState((value) => {
    value.libraries[libraryId].memoryIntegration = { consumerId: 'fish', ownerId: 'owner-1' }
    return value
  })
  try {
    diag.clearDiagnostics()
    const finding = env.runEnvironmentCheck().items.find(row => row.id === 'entity-fragments')
    assert.equal(finding.code, undefined, 'no STATE_ENTITY_SCAN_FAILED for an integration-managed library')
    assert.ok(!diag.listDiagnostics().items.some(row => row.code === 'STATE_ENTITY_SCAN_FAILED'))
    assert.equal(finding.repair, 'merge-entity-fragments')
    const outcome = await env.repairEnvironment({ actions: ['merge-entity-fragments'], confirmed: true })
    assert.equal(outcome.results[0].ok, true, JSON.stringify(outcome.results[0]))
    assert.match(outcome.results[0].detail, /合并 1 组/)
  } finally {
    state.archiveLibrary(libraryId)
  }
})

test('a migration-frozen integration library defers entity repair instead of writing or warning', async () => {
  const state = await import('../lib/state.js')
  const graph = await import('../lib/graph.js')
  const repair = await import('../lib/entity-repair.js')
  const cwd = path.join(home, 'integration-frozen-folder')
  const libraryId = state.createLibrary({ name: 'envcheck-frozen', cwd }).id
  for (const name of ['南宫晚', '宫晚晴']) graph.createEntity({ libraryId, name, kind: 'person', status: 'confirmed' })
  state.savePrivateIndex(libraryId, { entries: {
    'mem-frozen-1': { title: '南宫晚晴的午后', content: '南宫晚晴坐在窗边讲这件事。', status: 'active', visibility: 'shared', layer: 'long_term' },
  } })
  state.updateState((value) => {
    value.libraries[libraryId].memoryIntegration = { consumerId: 'fish', ownerId: 'owner-1' }
    value.memoryIntegrations ||= {}
    value.memoryIntegrations.fish = { consumerId: 'fish', ownerId: 'owner-1', libraryId, connectionId: 'conn-1', enabled: false, frozen: true }
    return value
  })
  try {
    const plan = repair.planLibraryRepair(libraryId)
    assert.equal(plan.deferred, true)
    assert.equal(plan.reason, 'integration-not-ready')
    const applied = repair.applyRepairGroups(libraryId, [{ target: { id: 'x' }, sources: [], creates: false }])
    assert.equal(applied.skipped, true)
    assert.equal(applied.reason, 'integration-not-ready')
    const finding = env.runEnvironmentCheck().items.find(row => row.id === 'entity-fragments')
    assert.equal(finding.ok, true)
    assert.equal(finding.code, undefined)
    assert.match(finding.title, /顺延/)
    assert.ok(!diag.listDiagnostics().items.some(row => row.code === 'STATE_ENTITY_SCAN_FAILED'))
    assert.equal(Object.keys(graph.maintenanceGraphExport(libraryId).entities || {}).length, 2, 'frozen managed library keeps every entity untouched')
  } finally {
    state.updateState((value) => {
      delete value.memoryIntegrations?.fish
      return value
    })
    state.archiveLibrary(libraryId)
  }
})

// ---------------------------------------------------------------- 运行时目录发现

test('the managed runtime root is discovered where the service actually installs it', async () => {
  // 真实布局是 downloads/embeddings/runtime/<key>（与模型同级）。早先这里只看
  // downloads/runtime，于是"运行时明明装着"也会报"没有安装"，把用户推去重下 40MB。
  const vp = await import('../lib/vector-profile.js')
  const managed = path.join(home, 'downloads', 'embeddings', 'runtime', 'onnxruntime-node@test@napi-v6@win32-x64-abc')
  const legacy = path.join(home, 'downloads', 'runtime', 'onnxruntime-node@test@napi-v6@win32-x64-def')
  for (const dir of [managed, legacy]) {
    fs.mkdirSync(path.join(dir, 'node_modules', 'onnxruntime-node'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'node_modules', 'onnxruntime-node', 'package.json'), '{"name":"onnxruntime-node"}')
  }
  const candidates = vp.runtimeDirCandidates().map(entry => path.resolve(entry.dir))
  assert.ok(candidates.includes(path.resolve(managed)), 'the managed root must be scanned')
  assert.ok(candidates.includes(path.resolve(legacy)), 'the legacy root keeps working')
})

test('a runtime directory without its package.json is not offered as a candidate', async () => {
  // 运行时目录缺少 package.json 或 lib/ 时，重指向仍必须报告 MODULE_NOT_FOUND。
  const vp = await import('../lib/vector-profile.js')
  const hollow = path.join(home, 'downloads', 'embeddings', 'runtime', 'hollow-key')
  fs.mkdirSync(path.join(hollow, 'node_modules', 'onnxruntime-node', 'bin'), { recursive: true })
  const candidates = vp.runtimeDirCandidates().map(entry => path.resolve(entry.dir))
  assert.ok(!candidates.includes(path.resolve(hollow)))
})
