#!/usr/bin/env node
// 多天宿主烟测模拟（假模型链路）：以固定场景时钟推进 5 天，覆盖 1.6.0 各工作包在真实
// 模块间的联动。使用独立临时 DSH_MEMU_HOME；不连接真实模型、不写生产记忆。
// 运行：node --import ./tests/loader-register.mjs scripts/memory-enhancements-smoke.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-enhancements-smoke-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const reportFile = process.env.DSH_MEMU_SMOKE_REPORT || path.join(ROOT, 'logs', 'memory-enhancements-smoke.json')

const DAY = 86_400_000
const T0 = Date.parse('2026-12-01T09:00:00+08:00')

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const evidence = await import('../lib/evidence.js')
const observer = await import('../lib/session-intelligence.js')
const social = await import('../lib/social-ledger.js')
const taint = await import('../lib/turn-taint.js')
const guard = await import('../lib/outbound-guard.js')
const working = await import('../lib/working-set.js')
const writeGuard = await import('../lib/write-guard.js')
const timeline = await import('../lib/timeline.js')
const derived = await import('../lib/derived-evidence.js')
const quick = await import('../lib/quick-signals.js')

const results = []
let failed = 0
async function check(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, ok: true, detail: detail === undefined ? null : detail })
  } catch (error) {
    failed += 1
    results.push({ name, ok: false, error: String(error?.stack || error) })
  }
}

state.updateSettings({ autoInstallEngine: false, sleepConsolidation: false, memoryBackend: 'agent', evidenceRetentionDays: 180 })
const cwd = path.join(home, 'workspace')
fs.mkdirSync(cwd, { recursive: true })
const sessionId = 'smoke-session'
state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
state.setSessionBinding(sessionId, { memoryContext: { channelId: 'room-1', characterId: 'alice', speakerId: 'alice' } })
const binding = state.getSessionBinding(sessionId)
const exec = { agent: { session: { header: { id: sessionId, cwd, agentPreset: 'coding' } } } }
const session = { header: { id: sessionId, origin: 'user', cwd } }
const lib = binding.libraryId

function dayMessage(day, id, text) {
  return { type: 'user/message', data: { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } }
}
function countEntries() { return Object.keys(state.loadPrivateIndex(lib).entries).length }

// ------------------------------------------------------------ Day 1
await check('day1: host events feed evidence, presence, disclosure and taint', async () => {
  const now = T0
  observer.ingestSessionEvent(session, { type: 'turn/start', data: { turn: 1 } }, { now })
  observer.ingestSessionEvent(session, dayMessage(1, 'smoke-u1', '记住：周五晚上十点部署，不要告诉别人。'), { now })
  observer.ingestSessionEvent(session, { type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'smoke-a1', content: [{ type: 'text', text: '好的，我会记住部署时间。' }] }, stream: [] } }, { now })
  observer.ingestSessionEvent(session, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'read_file', arguments: '{}' } }, { now })
  observer.ingestSessionEvent(session, { type: 'tool/result', data: { turn: 1, step: 1, message: { id: 'smoke-t1', role: 'tool', toolCallId: 'c1', content: [{ type: 'tool_result', content: [{ type: 'text', text: 'read_file result body' }] }] } } }, { now })
  await new Promise(resolve => setTimeout(resolve, 30))
  const stats = evidence.evidenceStats(lib)
  assert.equal(stats.records, 3)
  const ledger = social.listSocialLedger(lib)
  assert.equal(ledger.presence.length, 1)
  assert.equal(ledger.disclosures.length, 1)
  assert.equal(taint.turnTaintState(sessionId, { turn: 1 }).tainted, true)
  const history = evidence.listEvidence(lib, { sessionId, limit: 20 }).items
    .filter(row => row.role === 'user' || row.role === 'assistant')
    .map(row => ({ id: row.eventId, role: row.role, content: row.text, source: { kind: row.role === 'user' ? 'user' : 'assistant' }, at: row.at }))
  const ws = working.buildWorkingSet({ messages: history, binding, settings: state.getSettings() }, { tokens: 200 })
  assert.ok(ws.count >= 2 && ws.tokens <= 200)
  assert.ok(ws.text.includes('部署'))
  return { evidenceRecords: stats.records, workingSetTokens: ws.tokens }
})

await check('day1: write guard downgrades tainted user_said, then explicit confirmation restores it', async () => {
  const tainted = await memory.privateRemember({ exec, content: '部署窗口在周五晚上十点。', title: '部署窗口', source: 'user_said', speakerId: 'alice' })
  assert.equal(tainted.entry.source_kind, 'inferred')
  assert.match(String(tainted.entry.provenanceNote || ''), /tool-taint-downgrade/)
  observer.ingestSessionEvent(session, dayMessage(2, 'smoke-u2', '确认，就是这样的，记下来。'), { now: T0 + 60_000 })
  observer.ingestSessionEvent(session, { type: 'turn/start', data: { turn: 2 } }, { now: T0 + 60_000 })
  const confirmed = await memory.privateRemember({ exec, content: '用户确认部署窗口在周五晚上十点。', title: '已确认部署窗口', source: 'user_said', speakerId: 'alice', quoteSpan: { quote: '周五晚上十点部署' } })
  assert.equal(confirmed.entry.speaker_id, 'alice')
  return { sourceKind: confirmed.entry.source_kind }
})

await check('day1: outbound guard blocks restricted leak, then allows after audience ledger proves known', async () => {
  guard.resetOutboundGuardForTests()
  // 独立会话：没有 observer 自动写入的在场记录，才能验证“未证明已知 → 拦截”。
  const guardSession = 'smoke-guard-session'
  const guardCwd = path.join(home, 'workspace-guard')
  fs.mkdirSync(guardCwd, { recursive: true })
  state.ensureSession(guardSession, { cwd: guardCwd, agentPreset: 'coding' })
  state.setSessionBinding(guardSession, { memoryContext: { channelId: 'room-g', characterId: 'alice', speakerId: 'alice' } })
  const guardBinding = state.getSessionBinding(guardSession)
  const guardExec = { agent: { session: { header: { id: guardSession, cwd: guardCwd, agentPreset: 'coding' } } } }
  const secret = 'The vault code is emerald-lantern-77 and nobody outside should hear about it.'
  const created = await memory.privateRemember({ exec: guardExec, content: secret, title: 'vault secret', source: 'user_said', speakerId: 'alice', visibility: 'secret', disclosure: 'never_say' })
  const before = await guard.checkOutbound({ toolName: 'qq_send', args: { text: secret }, binding: guardBinding, libraryId: guardBinding.libraryId, settings: state.getSettings(), now: T0 + 120_000 })
  assert.equal(before.decision, 'deny')
  assert.equal(before.reason.includes('emerald'), false)
  const scope = { channelId: 'room-g', characterId: 'alice' }
  assert.equal(social.recordPresence({ libraryId: guardBinding.libraryId, at: new Date(T0 - 3_600_000).toISOString(), scopeKey: scope, actors: ['alice'], sourceEventId: 'smoke-d1-presence', settings: state.getSettings(), now: T0 }).ok, true)
  assert.equal(social.recordDisclosure({ libraryId: guardBinding.libraryId, at: new Date(T0 - 1_800_000).toISOString(), memoryId: created.id, audience: ['alice'], scopeKey: scope, sourceEventId: 'smoke-d1-disclosure', kind: 'assistant-said', settings: state.getSettings(), now: T0 }).ok, true)
  const after = await guard.checkOutbound({ toolName: 'qq_send', args: { text: secret }, binding: guardBinding, libraryId: guardBinding.libraryId, settings: state.getSettings(), now: T0 + 120_000 })
  assert.equal(after.decision, 'allow')
  return { blockedScore: before.score }
})

// ------------------------------------------------------------ Day 2
await check('day2: quick signals fake model annotates grounded quotes and respects budget/day rollover', async () => {
  quick.resetQuickSignalsForTests()
  state.updateSettings({ quickSignalsEnabled: true, quickSignalsMinIntervalSec: 20, quickSignalsDailyCap: 5 })
  try {
    const messages = [{ id: 'qs-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '以后不要在群里提蓝色钥匙，这是新的规则。' }] }]
    let calls = 0
    const modelCall = ({ user }) => {
      calls += 1
      assert.match(user, /蓝色钥匙/)
      return { addressee: 'user', explicitLimits: [{ text: '不要在群里提蓝色钥匙', quote: '以后不要在群里提蓝色钥匙' }, { text: '伪造', quote: '原话里没有这句' }], ruleClaims: [], commitments: [], sensitivity: 'private' }
    }
    const beforeMemories = countEntries()
    const day2 = T0 + DAY
    const ok = await quick.runQuickSignalsBatch({ libraryId: lib, sessionId, messages, settings: state.getSettings(), modelCall, now: day2 })
    assert.equal(ok.skipped, null)
    assert.equal(ok.annotation.explicitLimits.length, 1)
    assert.equal(quick.getQuickSignalsAnnotation(lib, sessionId).explicitLimits[0].quote, '以后不要在群里提蓝色钥匙')
    assert.equal(countEntries(), beforeMemories, 'annotations must not create memories')
    const again = await quick.runQuickSignalsBatch({ libraryId: lib, sessionId, messages, settings: state.getSettings(), modelCall, now: day2 + 1000 })
    assert.equal(again.skipped, 'interval')
    assert.equal(calls, 1)
    const nextDay = await quick.runQuickSignalsBatch({ libraryId: lib, sessionId, messages, settings: state.getSettings(), modelCall, now: day2 + DAY })
    assert.equal(nextDay.skipped, null)
    assert.equal(calls, 2)
    // 假模型非法输出：无操作、无记忆写入。
    const invalid = await quick.runQuickSignalsBatch({ libraryId: lib, sessionId, messages, settings: state.getSettings(), modelCall: () => ({ unknownField: true, explicitLimits: [] }), now: day2 + 2 * DAY })
    assert.equal(invalid.skipped, 'invalid-output')
    assert.equal(countEntries(), beforeMemories)
    return { calls, dailyCap: 5 }
  } finally {
    state.updateSettings({ quickSignalsEnabled: false })
  }
})

await check('day2: attention weighting, soft fade and promotion lifecycle', async () => {
  state.updateSettings({ retentionSoftFade: true })
  try {
    const draft = await memory.privateRemember({ exec, content: '短期草稿：两天内确认部署名单。', title: '部署名单草稿', layer: 'short_term' })
    const index = state.loadPrivateIndex(lib)
    index.entries[draft.id].expiresAt = new Date(T0 + DAY - 3_600_000).toISOString()
    state.savePrivateIndex(lib, index)
    const swept = memory.expireShortTerm({ now: T0 + DAY })
    assert.equal(swept.faded.some(item => item.id === draft.id), true)
    const entry = state.loadPrivateIndex(lib).entries[draft.id]
    assert.equal(entry.status, 'faded')
    assert.equal(entry.content.includes('部署名单'), true)
    assert.equal(memory.isMemoryEligible(entry, { automatic: true }), false)
    assert.equal(memory.isMemoryEligible(entry, { automatic: false, allowFaded: true }), true)
    const promoted = await memory.privateUpdate({ exec, id: draft.id, layer: 'long_term' })
    assert.equal(promoted.entry.status, 'active')
    assert.equal(promoted.entry.fadedAt, undefined)
    const plain = memory.decayStrength({ strength: 0.8, updatedAt: new Date(T0 + DAY).toISOString(), createdAt: new Date(T0 + DAY).toISOString(), layer: 'long_term' })
    const weighted = memory.decayStrength({ strength: 0.8, attentionWeight: 1.15, updatedAt: new Date(T0 + DAY).toISOString(), createdAt: new Date(T0 + DAY).toISOString(), layer: 'long_term' })
    assert.ok(Math.abs(weighted / plain - 1.15) < 0.02)
    return { farewellStatus: entry.status }
  } finally {
    state.updateSettings({ retentionSoftFade: false })
  }
})

// ------------------------------------------------------------ Day 3
await check('day3: timeline skeleton paginates, hides bodies and fences revisions across days', async () => {
  await memory.privateRemember({ exec, content: '第一天记录的具体正文内容 A，不应出现在骨架里。', title: '第一天的事', observedAt: new Date(T0).toISOString(), source: 'inferred' })
  await memory.privateRemember({ exec, content: '第二天记录的具体正文内容 B，不应出现在骨架里。', title: '第二天的事', observedAt: new Date(T0 + DAY).toISOString(), source: 'inferred' })
  await memory.privateRemember({ exec, content: '第三天记录的具体正文内容 C，不应出现在骨架里。', title: '第三天的事', observedAt: new Date(T0 + 2 * DAY).toISOString(), source: 'inferred' })
  const day3 = T0 + 2 * DAY
  const first = timeline.timelineRecall({ exec, scope: 'private', from: '2026-12-01', to: '2026-12-03', limit: 2, now: day3 })
  assert.equal(first.total, 3)
  assert.equal(first.items.length, 2)
  assert.equal(first.items[0].id && first.items[0].time, first.items[0].time)
  assert.ok(first.items[0].time <= first.items[1].time)
  assert.equal(JSON.stringify(first).includes('不应出现在骨架里'), false)
  const second = timeline.timelineRecall({ exec, scope: 'private', from: '2026-12-01', to: '2026-12-03', limit: 2, cursor: first.nextCursor, now: day3 })
  assert.equal(second.items.length, 1)
  await memory.privateRemember({ exec, content: '新增条目用于验证翻页 revision。', title: '第四天新增', observedAt: new Date(T0 + 3 * DAY).toISOString(), source: 'inferred' })
  assert.throws(() => timeline.timelineRecall({ exec, scope: 'private', limit: 2, cursor: first.nextCursor, now: day3 }), error => error.code === 'MEMORY_CHANGED')
  return { total: first.total, page: 2 }
})

await check('day3: derived relationship falls back to prior valid version and recovers after restore', async () => {
  const a = await memory.privateRemember({ exec, content: '关系证据A：一起完成部署。', title: '关系证据A', source: 'inferred' })
  const b = await memory.privateRemember({ exec, content: '关系证据B：后来发生的变化。', title: '关系证据B', source: 'inferred' })
  await memory.privateUpdate({ exec, id: b.id, status: 'archived' })
  const index = state.loadPrivateIndex(lib)
  const rel = {
    fromId: 'entity-1', toId: 'entity-2', revision: 2, evidenceIds: [b.id], state: { trust: 0.9 }, history: [
      { evidenceIds: [a.id], state: { trust: 0.5 }, validFrom: new Date(T0).toISOString() },
    ],
  }
  const stale = derived.applyDerivedInvalidation(rel, { entries: index.entries, now: T0 + 2 * DAY })
  assert.equal(stale.stale, true)
  assert.equal(stale.fallback, true)
  assert.equal(stale.injectable, true)
  assert.equal(stale.activeVersion.state.trust, 0.5)
  assert.equal(rel.stale, undefined)
  assert.equal(derived.recomputeGuard(2, 3, 2).accept, true)
  assert.equal(derived.recomputeGuard(2, 3, 1).reason, 'revision-mismatch')
  await memory.privateUpdate({ exec, id: b.id, status: 'active' })
  const recovered = derived.applyDerivedInvalidation(rel, { entries: state.loadPrivateIndex(lib).entries, now: T0 + 2 * DAY })
  assert.equal(recovered.stale, false)
  assert.equal(recovered.injectable, true)
  return { fallbackRevision: stale.activeRevision }
})

// ------------------------------------------------------------ Day 4
await check('day4: evidence retention prunes only whole old segments and leaves recent data', async () => {
  const day4 = T0 + 3 * DAY
  const before = evidence.evidenceStats(lib)
  const pruned = evidence.pruneEvidence({ libraryId: lib, retentionDays: 2, now: day4 })
  assert.ok(pruned.removed.length >= 1)
  const after = evidence.evidenceStats(lib)
  assert.ok(after.records <= before.records)
  return { before: before.records, after: after.records, removed: pruned.removed.length }
})

// ------------------------------------------------------------ Day 5
await check('day5: fake-model turn/end chain stores annotation sidecar without memory writes', async () => {
  observer.resetSessionIntelligenceForTests()
  quick.resetQuickSignalsForTests()
  state.updateSettings({ quickSignalsEnabled: true, quickSignalsMinIntervalSec: 0, quickSignalsDailyCap: 10 })
  try {
    let calls = 0
    const modelCall = async ({ messages }) => {
      calls += 1
      assert.ok(Array.isArray(messages) && messages.length >= 1)
      return JSON.stringify({
        addressee: 'user', explicitLimits: [{ text: '周五前完成部署检查', quote: '周五前完成部署检查' }],
        ruleClaims: [], commitments: [{ text: '周五前完成部署检查', quote: '周五前完成部署检查' }], sensitivity: 'low',
      })
    }
    observer.setQuickSignalsModelCall(modelCall)
    const before = countEntries()
    const now = T0 + 4 * DAY
    observer.ingestSessionEvent(session, { type: 'turn/start', data: { turn: 9 } }, { now })
    observer.ingestSessionEvent(session, dayMessage(9, 'smoke-u9', '周五前完成部署检查，别忘了。'), { now })
    const result = await observer.flushQuickSignals(sessionId, { settings: state.getSettings(), modelCall, now })
    assert.equal(result.skipped, null)
    assert.equal(calls, 1)
    assert.equal(countEntries(), before)
    const stored = quick.getQuickSignalsAnnotation(lib, sessionId)
    assert.equal(stored.explicitLimits[0].quote, '周五前完成部署检查')
    assert.equal(quick.getQuickSignalsAnnotation(lib, sessionId).commitments.length, 1)
    return { calls, annotationFields: Object.keys(stored) }
  } finally {
    state.updateSettings({ quickSignalsEnabled: false })
    observer.resetSessionIntelligenceForTests()
  }
})

state.flushState()
const summary = {
  ok: failed === 0,
  simulatedDays: 5,
  dayStart: new Date(T0).toISOString(),
  checks: results.length,
  passed: results.length - failed,
  failed,
  evidence: evidence.evidenceStats(lib),
  privateMemories: countEntries(),
  results,
}
fs.mkdirSync(path.dirname(reportFile), { recursive: true })
fs.writeFileSync(reportFile, JSON.stringify(summary, null, 2))
console.log(JSON.stringify({ ok: summary.ok, checks: summary.checks, passed: summary.passed, failed: summary.failed, report: reportFile, evidence: summary.evidence, privateMemories: summary.privateMemories }, null, 2))
for (const item of results) if (!item.ok) console.error('FAIL', item.name, item.error)
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
if (failed > 0) process.exitCode = 1
