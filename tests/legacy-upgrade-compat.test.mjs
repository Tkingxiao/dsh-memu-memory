import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-legacy-compat-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const evidence = await import('../lib/evidence.js')
const observer = await import('../lib/session-intelligence.js')
const timeline = await import('../lib/timeline.js')
const graph = await import('../lib/graph.js')
const derived = await import('../lib/derived-evidence.js')
const inject = await import('../lib/inject.js')

test.after(() => {
  state.flushState()
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

const NEW_SETTING_KEYS = [
  'evidenceEnabled', 'evidenceRetentionDays', 'evidenceMaxTextChars', 'evidenceMaxSegmentMB',
  'workingSetEnabled', 'workingSetTokens', 'socialLedgerEnabled', 'socialLedgerRetentionDays',
  'outboundGuardEnabled', 'outboundGuardCodeGuard', 'outboundGuardThreshold',
  'outboundGuardTools', 'outboundGuardEvidence', 'retentionSoftFade',
  'continuityEnabled', 'referBackEnabled',
]

function setupLegacy(tag) {
  const workspace = path.join(home, 'ws-' + tag)
  fs.mkdirSync(workspace, { recursive: true })
  const lib = state.createLibrary({ name: 'legacy-' + tag, cwd: workspace })
  const sessionId = 'legacy-' + tag
  state.ensureSession(sessionId, { cwd: workspace, libraryId: lib.id, agentPreset: 'coding' })
  state.setSessionBinding(sessionId, { libraryId: lib.id, memoryContext: { channelId: 'room-old', characterId: 'oldchar', speakerId: 'oldchar' } })
  state.flushState()
  const binding = state.getSessionBinding(sessionId)
  const exec = { agent: { session: { header: { id: sessionId, cwd: workspace, agentPreset: 'coding' } } } }
  return { workspace, lib, sessionId, binding, exec }
}

test('legacy state.json without new settings and old index entries load with neutral defaults', async () => {
  const { lib, sessionId, binding, exec } = setupLegacy('index')
  // 模拟 1.5.4 落盘：settings 没有 1.6.0 新键，仅保留旧自定义值。
  const stateFile = path.join(home, 'state.json')
  const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  for (const key of NEW_SETTING_KEYS) delete raw.settings[key]
  raw.settings.turnTokens = 900
  raw.settings.privateTopK = 7
  fs.writeFileSync(stateFile, JSON.stringify(raw, null, 2))
  // 直接写老索引文件：条目没有 attention/attentionWeight、没有 stale/injectable/source_kind。
  const oldId = 'mem-legacy-old'
  const indexFile = path.join(home, 'index', lib.id + '.json')
  fs.mkdirSync(path.dirname(indexFile), { recursive: true })
  fs.writeFileSync(indexFile, JSON.stringify({
    version: 1,
    entries: {
      [oldId]: {
        layer: 'long_term', title: '旧版部署安排', content: '旧版本写入的重要记忆：部署窗口在周五晚上十点。', moodValence: -0.6,
        status: 'active', source: 'user_said', speaker_id: 'user', domain: memory.domainOf(binding),
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      },
    },
  }))
  state.clearCaches()
  const settings = state.getSettings()
  assert.equal(settings.turnTokens, 900)
  assert.equal(settings.privateTopK, 7)
  assert.equal(settings.retentionSoftFade, false)
  assert.equal(settings.referBackEnabled, false)
  assert.equal(settings.outboundGuardEvidence, false)
  assert.equal(settings.continuityEnabled, true)
  const entry = state.loadPrivateIndex(lib.id).entries[oldId]
  assert.equal(entry.attentionWeight, undefined)
  assert.equal(entry.moodValence, -0.6)
  assert.equal(entry.emotion, undefined)
  assert.ok(memory.decayStrength(entry) > 0)
  assert.equal(memory.isMemoryEligible(entry), true)
  const recalled = await memory.privateRecall({ exec, query: oldId, topK: 5, purpose: 'explicit' })
  assert.ok((recalled.files || []).some(file => file.name === oldId))
  const timelinePage = timeline.timelineRecall({ exec, scope: 'private', limit: 50, includeEvidence: true })
  assert.ok(timelinePage.items.some(item => item.id === oldId))
  assert.equal(timelinePage.items.some(item => item.kind === 'evidence'), false)
  assert.equal(inject.recentEvidenceDialogue({ libraryId: lib.id, sessionId, scopeContext: binding.memoryContext }).length, 0)
  const updated = await memory.privateUpdate({ exec, id: oldId, content: '旧版本写入的重要记忆：升级后补充。' })
  assert.equal(updated.entry.status, 'active')
  assert.equal(updated.entry.attentionWeight, undefined)
  const reloaded = state.loadPrivateIndex(lib.id).entries[oldId]
  assert.equal(reloaded.moodValence, -0.6)
  assert.equal(reloaded.emotion, undefined)
  assert.equal(reloaded.emotionSource, undefined)
})

test('legacy entries without new retrieval metadata and old settings still rank under current recall', async () => {
  const { lib, sessionId, binding, exec } = setupLegacy('retrieval')
  const stateFile = path.join(home, 'state.json')
  const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  for (const key of ['adaptiveVectorPolicy', 'rerankMode', 'rerankCandidateK', 'vectorCandidateK', 'explicitConfidenceGate', 'confidenceThreshold']) delete raw.settings[key]
  fs.writeFileSync(stateFile, JSON.stringify(raw, null, 2))
  const indexFile = path.join(home, 'index', lib.id + '.json')
  fs.mkdirSync(path.dirname(indexFile), { recursive: true })
  const oldEntry = (title, content) => ({
    layer: 'long_term', title, content, status: 'active', source: 'user_said', speaker_id: 'user',
    domain: memory.domainOf(binding), createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  })
  fs.writeFileSync(indexFile, JSON.stringify({
    version: 1,
    entries: {
      'mem-legacy-deploy': oldEntry('旧版部署窗口', '旧版部署窗口在周五晚上十点，旧条目没有 tags、fact_key 和 context。'),
      'mem-legacy-other': oldEntry('旧版值班安排', '旧版值班安排由老王负责，和部署无关。'),
    },
  }))
  state.clearCaches()
  const settings = state.getSettings()
  assert.equal(settings.rerankMode, 'bounded')
  assert.equal(settings.adaptiveVectorPolicy, true)
  assert.equal(settings.vectorCandidateK, 24)
  const result = await memory.privateRecall({ exec, query: '旧世界这边，部署窗口是什么时候？', topK: 5, relevanceThreshold: 0, purpose: 'explicit' })
  assert.equal(result.files[0]?.name, 'mem-legacy-deploy')
  const summary = await memory.privateRecall({ exec, query: '部署这组记忆，你还记得哪些？', topK: 5, relevanceThreshold: 0, purpose: 'explicit' })
  assert.ok(Array.isArray(summary.files), 'topic-summary rerank must handle legacy entries without tags/fact_key')
  assert.deepEqual(summary.errors || [], [])
  assert.ok(sessionId)
})

test('legacy global entries with quote-only evidence stay valid and recallable', async () => {
  const { exec, lib } = setupLegacy('global')
  const id = 'gmem-legacy-old-1'
  state.updateGlobalIndex((fresh) => {
    fresh.entries[id] = {
      track: 'memory', domain: 'coding', appliesTo: [], title: '旧版全局摘要', content: '旧版全局记忆：团队周五发布。',
      status: 'active', visibility: 'shared', confidence: 0.8,
      evidence: [{ sessionId: 'legacy-global', quote: '旧版证据引用只有引文没有 id' }],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
    return fresh
  })
  const validity = derived.selectInjectableVersion(state.loadGlobalIndex().entries[id], { entries: state.loadGlobalIndex().entries })
  assert.equal(validity.injectable, true, 'old quote-only evidence is neutral, not stale')
  assert.equal(validity.stale, false)
  const recalled = await memory.globalRecall({ exec, query: '旧版全局摘要', topK: 5 })
  assert.ok((recalled.files || []).some(file => file.name === id || file.entry?.title === '旧版全局摘要'))
  assert.ok(lib.id)
})

test('legacy relationship snapshot with status/shape from 1.5.4 remains readable and stale-safe', async () => {
  const { lib, exec } = setupLegacy('graph')
  const oldId = 'mem-legacy-rel-evidence'
  const file = path.join(home, 'index', lib.id + '.json')
  const rawIndex = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { version: 1, entries: {} }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  rawIndex.entries[oldId] = {
    layer: 'long_term', title: '旧关系证据', content: '旧版本关系所引用的证据。', status: 'active',
    source: 'user_said', speaker_id: 'user', domain: memory.domainOf(state.getSessionBinding('legacy-graph')),
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }
  fs.writeFileSync(file, JSON.stringify(rawIndex))
  state.clearCaches()
  const a = graph.createEntity({ exec, libraryId: lib.id, name: '旧角色甲' })
  const b = graph.createEntity({ exec, libraryId: lib.id, name: '旧角色乙' })
  const { relationship } = graph.updateRelationship({
    exec, libraryId: lib.id, fromId: a.id, toId: b.id,
    state: { trust: 0.6, boundaries: [], callbacks: [], openPromises: [] },
    evidenceIds: [oldId], reason: '旧版本关系快照证据充分',
  })
  assert.equal(relationship.revision, 1)
  const before = graph.getRelationship({ exec, libraryId: lib.id, fromId: a.id, toId: b.id })
  assert.equal(before.relationship.state.trust, 0.6)
  assert.equal(before.relationship.stale, false)
  await memory.privateUpdate({ exec, id: oldId, status: 'archived' })
  assert.equal(graph.getRelationship({ exec, libraryId: lib.id, fromId: a.id, toId: b.id }).relationship, null)
  await memory.privateUpdate({ exec, id: oldId, status: 'active' })
  assert.ok(graph.getRelationship({ exec, libraryId: lib.id, fromId: a.id, toId: b.id }).relationship)
})

test('with evidence active after upgrade, legacy hex textHash pointers stay neutral while new quotes ground', async () => {
  const { lib, sessionId, workspace, exec } = setupLegacy('quote')
  observer.ingestSessionEvent(
    { header: { id: sessionId, origin: 'user', cwd: workspace } },
    { type: 'user/message', data: { id: 'legacy-upgrade-u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '升级后用户说：新的证据层开始记录。' }] } },
  )
  assert.ok(evidence.evidenceStats(lib.id).records >= 1)
  const legacy = await memory.privateRemember({
    exec, content: '升级后旧式指针写入仍然允许。', title: '旧式指针写入', source: 'user_said', speakerId: 'bob',
    quoteSpan: { seq: 1, turn: 1, textHash: '0123456789abcdef' },
  })
  assert.equal(legacy.entry.status, 'active')
  assert.equal(legacy.entry.speaker_id, 'bob')
  assert.equal(String(legacy.entry.provenanceNote || '').includes('speaker-overridden'), false)
  await assert.rejects(memory.privateRemember({
    exec, content: '不存在的旧式伪引用。', title: '伪引用', source: 'user_said',
    quoteSpan: { quote: '这句话不在证据中' },
  }), (error) => error.code === 'QUOTE_NOT_FOUND')
  const grounded = await memory.privateRemember({
    exec, content: '升级后新式引用写入。', title: '新式引用写入', source: 'user_said', speakerId: 'user',
    quoteSpan: { quote: '新的证据层开始记录' },
  })
  assert.equal(grounded.entry.status, 'active')
})

test('legacy state.json with removed setting keys loads cleanly and ignores unknown keys', () => {
  const stateFile = path.join(home, 'state.json')
  const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  raw.settings = {
    ...raw.settings,
    rtIndexMode: 'shadow',
    outboundGuardModelReview: 'public-only',
    outboundGuardPublicFailClosed: true,
    quickSignalsEnabled: true,
    quickSignalsDailyCap: 200,
    quickSignalsMinIntervalSec: 20,
    quickSignalsModel: 'deepseek/deepseek-chat',
    allowWorkerAssertion: true,
    autoInstallEngine: false,
    pipIndexes: ['https://pypi.org/simple'],
    engineSource: 'official',
    engineUvMirror: 'https://mirror.example/uv',
    enginePythonMirror: 'https://mirror.example/python',
    engineAllowUnpinned: false,
  }
  fs.writeFileSync(stateFile, JSON.stringify(raw, null, 2))
  state.clearCaches()
  const loaded = state.getSettings()
  for (const removed of [
    'rtIndexMode', 'outboundGuardModelReview', 'outboundGuardPublicFailClosed',
    'quickSignalsEnabled', 'quickSignalsDailyCap', 'quickSignalsMinIntervalSec',
    'quickSignalsModel', 'allowWorkerAssertion',
    'autoInstallEngine', 'pipIndexes', 'engineSource', 'engineUvMirror', 'enginePythonMirror', 'engineAllowUnpinned',
  ]) {
    assert.equal(Object.hasOwn(loaded, removed), false, `${removed} must be silently ignored`)
  }
})
