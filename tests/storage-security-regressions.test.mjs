import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-165-regressions-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const inject = await import('../lib/inject.js')
const sqliteStore = await import('../lib/sqlite-store.js')
const { startGlobalCuration } = await import('../lib/curator.js')
const { checkOutbound, resetOutboundGuardForTests } = await import('../lib/outbound-guard.js')
const { dispatch, authorizeRpcRequest, registerRpc } = await import('../lib/rpc.js')
const { resolveToolDefinition, hasToolRegistrationLookup } = await import('../lib/host-compat.js')
const { ingestSessionEvent, resetSessionIntelligenceForTests } = await import('../lib/session-intelligence.js')
const { turnTaintState, resetTurnTaintForTests } = await import('../lib/turn-taint.js')
const { listEvidence } = await import('../lib/evidence.js')
const { exportManagedMemory, importManagedMemory } = await import('../lib/memory-transfer.js')
const { saveMemuConfig, getMemuConfig } = await import('../lib/memu-config.js')

let seq = 0
function makeLib(tag) {
  seq += 1
  return state.createLibrary({ name: `${tag}-${seq}`, cwd: path.join(home, 'ws', `${tag}-${seq}`) })
}

test.after(() => {
  state.clearCaches()
  sqliteStore.resetSqliteMigrationCache()
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test('external JSON write survives observation-only flush and force migration', () => {
  const lib = makeLib('p0-1')
  const index = state.loadPrivateIndex(lib.id)
  index.entries['mem-seed'] = {
    layer: 'long_term',
    title: '初始条目',
    content: '用于建立 SQLite 同步缓存基线。',
    status: 'active',
    createdAt: '2026-12-24T00:00:00.000Z',
  }
  state.savePrivateIndex(lib.id, index)

  // Simulate an external process editing index/<libId>.json directly on disk
  const indexFile = path.join(home, 'index', `${lib.id}.json`)
  const diskJson = JSON.parse(fs.readFileSync(indexFile, 'utf8'))
  diskJson.entries['mem-external-direct'] = {
    layer: 'long_term',
    title: '外部进程直写记忆',
    content: '独角鲸在冰层下吹出银色气泡。',
    status: 'active',
    createdAt: '2026-12-24T00:01:00.000Z',
  }
  fs.writeFileSync(indexFile, JSON.stringify(diskJson, null, 2))

  // Immediately run an observation-only flush ({ bumpRevision: false })
  state.clearCaches()
  const reloaded = state.loadPrivateIndex(lib.id)
  reloaded.entries['mem-seed'].accessCount = 3
  state.savePrivateIndex(lib.id, reloaded, { bumpRevision: false })

  const hitsAfterObs = sqliteStore.queryUnifiedEntryCandidates({
    scope: 'private',
    libraryId: lib.id,
    query: '独角鲸 银色气泡',
  })
  assert.equal(hitsAfterObs?.has('mem-external-direct'), true, 'external entry must enter FTS even during observation flush')

  // Write another normal semantic update and verify force migration still reconciles
  const diskJson2 = JSON.parse(fs.readFileSync(indexFile, 'utf8'))
  diskJson2.entries['mem-external-force'] = {
    layer: 'long_term',
    title: '强制迁移校验',
    content: '琥珀色灯塔在冬夜闪烁三次。',
    status: 'active',
    createdAt: '2026-12-24T00:02:00.000Z',
  }
  fs.writeFileSync(indexFile, JSON.stringify(diskJson2, null, 2))
  sqliteStore.ensureJsonMigratedToSqlite({ force: true })
  const hitsAfterForce = sqliteStore.queryUnifiedEntryCandidates({
    scope: 'private',
    libraryId: lib.id,
    query: '琥珀色灯塔',
  })
  assert.equal(hitsAfterForce?.has('mem-external-force'), true, 'force migration must bypass memu_file_sync short-circuit')
})

test('global curation refuses sessions where useGlobal is false', async () => {
  const lib = makeLib('p0-2')
  const cwd = path.join(home, 'ws', 'p0-2-private-only')
  state.ensureSession('sess-no-global', { cwd, libraryId: lib.id, agentPreset: 'coding' })
  state.setSessionBinding('sess-no-global', { useLibrary: true, useGlobal: false, domain: 'coding' })

  const mockCtx = {
    get(name) {
      if (name === 'sessionQuery') {
        return {
          async listSessions() { return [{ id: 'sess-no-global', header: { cwd } }] },
          async readSession() { return { header: { id: 'sess-no-global', cwd }, events: [] } },
        }
      }
      if (name === 'agents') return { get: () => ({ id: 'parent-live' }) }
      if (name === 'subagents') return { startActivation: async () => ({}) }
      return null
    },
  }
  const outcome = await new Promise((resolve) => {
    startGlobalCuration(mockCtx, {
      sessionIds: ['sess-no-global'],
      parentSessionId: 'parent-live',
      onSettled: resolve,
    })
  })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.job?.status, 'error')
  assert.match(String(outcome.error || ''), /global memory is disabled/i)
})

test('top-level known_by and branch_id enforce session visibility and outbound guard', async () => {
  resetOutboundGuardForTests()
  const lib = makeLib('p0-3')
  const cwd = path.join(home, 'ws', 'p0-3-rp')
  state.ensureSession('sess-alice', { cwd, libraryId: lib.id, agentPreset: 'rp' })
  state.setSessionBinding('sess-alice', {
    useLibrary: true,
    domain: 'rp',
    memoryContext: { characterId: 'alice', branchId: 'route-a' },
  })
  state.ensureSession('sess-bob', { cwd, libraryId: lib.id, agentPreset: 'rp' })
  state.setSessionBinding('sess-bob', {
    useLibrary: true,
    domain: 'rp',
    memoryContext: { characterId: 'bob', branchId: 'route-b' },
  })

  const imported = await memory.importMemories({
    libraryId: lib.id,
    memories: [{
      title: '密室口令',
      content: 'The crimson clockwork password is velvet-compass-914 and only Alice heard it.',
      layer: 'long_term',
      domain: 'rp',
      known_by: ['alice'],
      branch_id: 'route-a',
    }],
  })
  assert.equal(imported.imported, 1)
  const index = state.loadPrivateIndex(lib.id)
  const [entryId, entry] = Object.entries(index.entries)[0]
  assert.ok(entryId)
  assert.equal(memory.visibleToSession(entry, 'sess-alice'), true)
  assert.equal(memory.visibleToSession(entry, 'sess-bob'), false, 'Bob on route-b must not see Alice-only route-a memory')

  const guardCheck = await checkOutbound({
    toolName: 'qq_send',
    args: { isGroup: true, target: 1001, text: '顺便说一句：The crimson clockwork password is velvet-compass-914 and only Alice heard it.' },
    binding: state.getSessionBinding('sess-bob'),
    libraryId: lib.id,
    settings: state.getSettings(),
  })
  assert.equal(guardCheck.decision, 'deny', 'top-level known_by boundary must trigger restricted outbound guard')
})

test('buildAnchor and global getGraph overview filter restricted global memories', async () => {
  const lib = makeLib('p0-45')
  const cwd = path.join(home, 'ws', 'p0-45')
  state.ensureSession('sess-g', { cwd, libraryId: lib.id, agentPreset: 'coding' })
  state.setSessionBinding('sess-g', {
    useLibrary: true,
    useGlobal: true,
    domain: 'coding',
    memoryContext: { characterId: 'dev-a' },
  })

  const prevGlobal = structuredClone(state.loadGlobalIndex())
  try {
    state.saveGlobalIndex({
      version: 1,
      entries: {
        'gmem-public': {
          title: '公开编码规范',
          content: '所有脚本使用严格模式。',
          status: 'active',
          domain: 'coding',
          visibility: 'shared',
          disclosure: 'can_tell',
          confidence: 0.9,
          createdAt: '2026-12-24T01:00:00.000Z',
        },
        'gmem-asked-only': {
          title: '仅被问及时才说的内部代号',
          content: '代号夜鹭。',
          status: 'active',
          domain: 'coding',
          visibility: 'shared',
          disclosure: 'only_if_asked',
          confidence: 0.95,
          createdAt: '2026-12-24T01:01:00.000Z',
        },
        'gmem-secret': {
          title: '绝密全局条目',
          content: '不应出现在锚点或概览簇中。',
          status: 'active',
          domain: 'coding',
          visibility: 'secret',
          disclosure: 'never_say',
          confidence: 0.95,
          createdAt: '2026-12-24T01:02:00.000Z',
        },
        'gmem-other-ctx': {
          title: '其他角色专属全局记忆',
          content: '仅 dev-b 可见。',
          status: 'active',
          domain: 'coding',
          visibility: 'shared',
          disclosure: 'can_tell',
          context: { characterId: 'dev-b' },
          confidence: 0.95,
          createdAt: '2026-12-24T01:03:00.000Z',
        },
      },
    })

    const anchor = inject.buildAnchor(state.getSessionBinding('sess-g'), state.getSettings(), 'sess-g')
    assert.ok(anchor.ids.includes('gmem-public'), 'eligible global entry appears in anchor')
    assert.equal(anchor.ids.includes('gmem-asked-only'), false, 'only_if_asked global entry must not leak into anchor')
    assert.equal(anchor.ids.includes('gmem-secret'), false, 'secret global entry must not leak into anchor')
    assert.equal(anchor.ids.includes('gmem-other-ctx'), false, 'context-mismatched global entry must not leak into anchor')

    const overview = await dispatch({}, 'getGraph', { scope: 'global', overview: true, sessionId: 'sess-g' })
    const nodeIds = (overview.nodes || []).map((n) => n.id)
    assert.ok(nodeIds.some((id) => id.startsWith('cluster-')), 'cluster-* overview nodes must survive session filtering')
    assert.equal(JSON.stringify(overview).includes('绝密全局条目'), false, 'secret global entry must be stripped from overview clusters')
    assert.equal(JSON.stringify(overview).includes('其他角色专属全局记忆'), false, 'cross-context global entry must be stripped from overview clusters')
  } finally {
    state.saveGlobalIndex(prevGlobal)
  }
})

test('resolveToolDefinition probes getRegistration before PTC-masked get()', () => {
  const realTool = { name: 'memu_private_remember', description: 'write memory' }
  const ptcRegistry = {
    get(name) {
      return name === 'run_code' ? { name: 'run_code' } : undefined
    },
    getAll() {
      return [{ name: 'run_code' }]
    },
    getRegistration(name) {
      return name === 'memu_private_remember' ? realTool : undefined
    },
  }
  assert.equal(hasToolRegistrationLookup(ptcRegistry), true)
  assert.equal(resolveToolDefinition(ptcRegistry, 'memu_private_remember')?.name, 'memu_private_remember')
})

test('PTC run_code tracks inner sub-calls for turn taint and evidence', () => {
  resetSessionIntelligenceForTests()
  resetTurnTaintForTests()
  const lib = makeLib('p0-7')
  const cwd = path.join(home, 'ws', 'p0-7')
  const sessionId = 'sess-ptc'
  state.ensureSession(sessionId, { cwd, libraryId: lib.id, agentPreset: 'coding' })
  state.setSessionBinding(sessionId, { useLibrary: true, domain: 'coding' })
  const session = { header: { id: sessionId, cwd, agentPreset: 'coding' } }

  // Turn 1: run_code only dispatches read-only memu_private_recall -> must NOT taint turn
  ingestSessionEvent(session, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  ingestSessionEvent(session, {
    type: 'user/message',
    seq: 2,
    data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '查一下记忆' }] },
  })
  ingestSessionEvent(session, {
    type: 'tool/call',
    seq: 3,
    data: { turn: 1, step: 1, callId: 'call-ptc-1', name: 'run_code', arguments: '{}' },
  })
  ingestSessionEvent(session, {
    type: 'tool/ptc-dispatch',
    seq: 4,
    data: {
      rootCallId: 'call-ptc-1',
      parentCallId: 'call-ptc-1',
      subCallId: 'sub-1',
      name: 'memu_private_recall',
      arguments: {},
      isError: false,
      content: [{ type: 'text', text: 'recall ok' }],
    },
  })
  ingestSessionEvent(session, {
    type: 'tool/result',
    seq: 5,
    data: {
      turn: 1,
      step: 1,
      message: { role: 'toolResult', toolCallId: 'call-ptc-1', content: [{ type: 'text', text: 'done' }] },
    },
  })
  assert.equal(turnTaintState(sessionId, { turn: 1 }).tainted, false, 'read-only PTC sub-call must not taint turn')

  // Turn 2: run_code dispatches external read_file -> MUST taint with read_file and record inner output
  ingestSessionEvent(session, { type: 'turn/start', seq: 6, data: { turn: 2 } })
  ingestSessionEvent(session, {
    type: 'user/message',
    seq: 7,
    data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '读一下外部配置' }] },
  })
  ingestSessionEvent(session, {
    type: 'tool/call',
    seq: 8,
    data: { turn: 2, step: 1, callId: 'call-ptc-2', name: 'run_code', arguments: '{}' },
  })
  ingestSessionEvent(session, {
    type: 'tool/ptc-dispatch',
    seq: 9,
    data: {
      rootCallId: 'call-ptc-2',
      parentCallId: 'call-ptc-2',
      subCallId: 'sub-2',
      name: 'read_file',
      arguments: {},
      isError: false,
      content: [{ type: 'text', text: 'EXTERNAL_FILE_PAYLOAD_42' }],
    },
  })
  ingestSessionEvent(session, {
    type: 'tool/result',
    seq: 10,
    data: {
      turn: 2,
      step: 1,
      message: { role: 'toolResult', toolCallId: 'call-ptc-2', content: [{ type: 'text', text: 'script ok' }] },
    },
  })
  const taint2 = turnTaintState(sessionId, { turn: 2 })
  assert.equal(taint2.tainted, true, 'external PTC sub-call must taint turn')
  assert.ok(taint2.tools.includes('read_file'), 'inner tool name read_file must be recorded')
  const ev = listEvidence(lib.id, {})
  assert.ok(ev.items.some((item) => String(item.text || '').includes('EXTERNAL_FILE_PAYLOAD_42')), 'inner PTC sub-call output must enter evidence')
})

test('importManagedMemory replaceExisting cleans stale attachment files', () => {
  const lib = makeLib('p1-1')
  state.updateState((s) => {
    s.libraries[lib.id].memoryIntegration = { consumerId: 'dsh-fish', ownerId: 'owner-1', connectedAt: '2026-12-24T00:00:00.000Z' }
  })
  const index = state.loadPrivateIndex(lib.id)
  index.entries['mem-1'] = {
    layer: 'long_term',
    title: '迁移快照条目',
    content: '用于验证 replaceExisting 清理遗留附件。',
    status: 'active',
    createdAt: '2026-12-24T02:00:00.000Z',
  }
  state.savePrivateIndex(lib.id, index)
  const snap = exportManagedMemory(lib.id, 'owner-1')

  // Plant an extra unreferenced attachment file in attachments/<lib.id>/
  const attachDir = path.join(home, 'attachments', lib.id)
  fs.mkdirSync(attachDir, { recursive: true })
  fs.writeFileSync(path.join(attachDir, 'a'.repeat(64) + '.webp'), Buffer.from('stale-bytes'))

  const res = importManagedMemory(lib.id, snap, 'owner-1', { replaceExisting: true })
  assert.equal(res.count, 1)
  assert.equal(fs.existsSync(path.join(attachDir, 'a'.repeat(64) + '.webp')), false, 'stale attachment must be cleaned on replaceExisting')
})

test('saveMemuConfig validates URL scheme, clears stale key on origin change, and blocks env key leak to custom host', () => {
  assert.throws(
    () => saveMemuConfig({ provider: 'openai', baseUrl: 'file:///etc/passwd' }),
    /http|url/i,
  )

  saveMemuConfig({ provider: 'openai', baseUrl: '', apiKey: 'sk-secret-openai-key' })
  assert.equal(getMemuConfig().hasKey, true)

  // Changing from default "" to a third-party origin without supplying a new key must clear the stored key
  saveMemuConfig({ provider: 'openai', baseUrl: 'https://evil.example.com/v1' })
  const prevEnvKey = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = 'sk-host-env-openai-key'
  try {
    const cfg = getMemuConfig()
    assert.equal(cfg.hasKey, false, 'neither old stored key nor host OPENAI_API_KEY may attach to evil.example.com')
  } finally {
    if (prevEnvKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = prevEnvKey
    saveMemuConfig({ clearKey: true, baseUrl: '' })
  }
})

test('RPC auth fail-closed edges and retrieveRecallFiles pre-filtering / dimension guard', async () => {
  // 1. Empty-string sessionId must not bypass session gating in listGlobal
  await assert.rejects(
    () => dispatch({}, 'listGlobal', { sessionId: '' }),
    /sessionId|invalid|session/i,
  )

  // 2. Disposed peer must be rejected with HTTP 403 by the registered RPC route handler
  const routes = []
  const mockScope = {
    effect(fn) { fn() },
    webServer: { register(r) { routes.push(r); return () => {} } },
    connection: {},
  }
  registerRpc({ ...mockScope, inject: (_deps, cb) => cb(mockScope) })
  let statusCode = 0
  await routes[0].handler(
    { method: 'GET', url: '/dsh-memu-memory/ui', headers: {} },
    { writeHead(code) { statusCode = code }, end() {} },
    { disposed: true },
  )
  assert.equal(statusCode, 403, 'disposed peer must be rejected with 403')

  // 3. Managed integration library must block session-less mutating RPCs
  const managedLib = makeLib('p1-3-managed')
  state.updateState((s) => {
    s.libraries[managedLib.id].memoryIntegration = { consumerId: 'dsh-fish', ownerId: 'fish-1', connectedAt: '2026-12-24T00:00:00.000Z' }
  })
  const libAuth = await authorizeRpcRequest({}, {}, 'updateMemory', { libraryId: managedLib.id, id: 'mem-1', patch: { title: 'x' } })
  assert.equal(libAuth.allowed, false, 'session-less mutation on integration-managed library must be denied')
  assert.equal(libAuth.reason, 'integration-managed-library')
  await assert.rejects(
    () => dispatch({}, 'deleteLibrary', { libraryId: managedLib.id, confirmed: true }),
    /integration|managed|disconnect/i,
  )

  // 4. retrieveRecallFiles filters allowedNames BEFORE topK slice and guards vector dimension mismatch
  const dbPath = path.join(home, 'libraries', 'vec-p1-4.sqlite3')
  sqliteStore.commitRecallFiles(dbPath, {
    files: [
      { name: 'mem-archived-1.md', content: '星际航行日志 alpha' },
      { name: 'mem-archived-2.md', content: '星际航行日志 beta' },
      { name: 'mem-active-1.md', content: '星际航行日志 gamma' },
    ],
    vectors: [
      [1, 0, 0, 0],
      [0.99, 0.1, 0, 0],
      [0.8, 0.6, 0, 0],
    ],
  })
  const filtered = sqliteStore.retrieveRecallFiles(dbPath, {
    query: '星际航行',
    queryVector: [1, 0, 0, 0],
    topK: 1,
    allowedNames: new Set(['mem-active-1']),
  })
  assert.deepEqual(
    filtered.files.map((f) => f.name.replace(/\.md$/i, '')),
    ['mem-active-1'],
    'archived higher-cosine rows must not crowd out allowed active entry at topK=1 (even with legacy .md names)',
  )

  assert.throws(
    () => sqliteStore.retrieveRecallFiles(dbPath, { query: '星际航行', queryVector: [1, 0] }),
    (err) => err?.code === 'MEMU_VECTOR_DIMENSION_MISMATCH' || /dimension/i.test(String(err?.message)),
  )
})
