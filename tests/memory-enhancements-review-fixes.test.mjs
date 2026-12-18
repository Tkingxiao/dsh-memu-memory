import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-review-fixes-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const evidence = await import('../lib/evidence.js')
const social = await import('../lib/social-ledger.js')
const guard = await import('../lib/outbound-guard.js')
const inject = await import('../lib/inject.js')
const observer = await import('../lib/session-intelligence.js')
const quick = await import('../lib/quick-signals.js')
const timeline = await import('../lib/timeline.js')

test.after(() => {
  state.flushState()
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

function bindingFor(tag, context = { channelId: 'room-a', characterId: 'char-a' }) {
  const cwd = path.join(home, 'ws-' + tag)
  const sessionId = 'rf-' + tag
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  state.setSessionBinding(sessionId, { memoryContext: context })
  return { sessionId, cwd, binding: state.getSessionBinding(sessionId), exec: { agent: { session: { header: { id: sessionId, cwd, agentPreset: 'coding' } } } } }
}

test('public outbound sends never use the audience-known exception', async () => {
  guard.resetOutboundGuardForTests()
  const { sessionId, binding, exec } = bindingFor('public', { channelId: 'room-pub', characterId: 'char-pub' })
  const secret = 'The launch token is sapphire-otter-91 and must not be posted publicly.'
  const created = await memory.privateRemember({ exec, content: secret, title: 'launch token', visibility: 'secret', disclosure: 'never_say', source: 'user_said', speakerId: 'char-pub' })
  const scope = { channelId: 'room-pub', characterId: 'char-pub' }
  const now = Date.now()
  social.recordPresence({ libraryId: binding.libraryId, at: new Date(now - 60_000).toISOString(), scopeKey: scope, actors: ['char-pub'], sourceEventId: 'rf-pub-presence', settings: state.getSettings(), now })
  social.recordDisclosure({ libraryId: binding.libraryId, at: new Date(now - 30_000).toISOString(), memoryId: created.id, audience: ['char-pub'], scopeKey: scope, sourceEventId: 'rf-pub-disclosure', kind: 'assistant-said', settings: state.getSettings(), now })
  const pub = await guard.checkOutbound({ toolName: 'publish_post', args: { text: secret }, binding, libraryId: binding.libraryId, settings: state.getSettings(), now: now + 1000 })
  assert.equal(pub.decision, 'deny')
  const dm = await guard.checkOutbound({ toolName: 'qq_send', args: { text: secret }, binding, libraryId: binding.libraryId, settings: state.getSettings(), now: now + 1000 })
  assert.equal(dm.decision, 'allow', 'non-public explicit-scope send may use the known-audience exception')
  assert.ok(sessionId)
})

test('model review cache is keyed by library, scope context and channel', async () => {
  guard.resetOutboundGuardForTests()
  const a = bindingFor('cache-a', { channelId: 'safe-room', characterId: 'char-a' })
  const b = bindingFor('cache-b', { channelId: 'restricted-room', characterId: 'char-a' })
  let calls = 0
  const reviewer = () => { calls += 1; return calls === 1 ? { decision: 'allow' } : { decision: 'withhold' } }
  const settings = { ...state.getSettings(), outboundGuardModelReview: 'public-only' }
  const draft = 'A sufficiently long public draft that should be reviewed by the optional model.'
  const first = await guard.checkOutbound({ toolName: 'publish_post', args: { text: draft }, binding: a.binding, libraryId: a.binding.libraryId, settings, reviewer })
  const second = await guard.checkOutbound({ toolName: 'publish_post', args: { text: draft }, binding: b.binding, libraryId: b.binding.libraryId, settings, reviewer })
  assert.equal(first.decision, 'allow')
  assert.equal(calls, 2, 'different context must not reuse a cached verdict')
  assert.equal(second.decision, 'deny')
})

test('working-set evidence only comes from the current context and keeps metadata', async () => {
  const { sessionId, binding } = bindingFor('ws', { channelId: 'room-B', characterId: 'bob' })
  evidence.appendEvidence({
    libraryId: binding.libraryId, sessionId, eventId: 'rf-ws-old', at: new Date().toISOString(), role: 'user',
    speakerId: 'alice', context: { channelId: 'room-A', characterId: 'alice' },
    text: 'OLD_CONTEXT_SECRET_ALPHA', attachments: [], turn: 1, source: 'host.user', taint: [],
  })
  const current = inject.recentEvidenceDialogue({ libraryId: binding.libraryId, sessionId, scopeContext: binding.memoryContext })
  assert.equal(current.some(row => String(row.content).includes('OLD_CONTEXT_SECRET_ALPHA')), false)
  const oldContext = inject.recentEvidenceDialogue({ libraryId: binding.libraryId, sessionId, scopeContext: { channelId: 'room-A', characterId: 'alice' } })
  assert.equal(oldContext.some(row => row.context?.channelId === 'room-A'), true)
})

test('workspace policy opt-out and revoked integration stop all evidence/ledger capture', () => {
  observer.resetSessionIntelligenceForTests()
  const { sessionId, cwd, binding } = bindingFor('policy', { channelId: 'room-pol', characterId: 'char-p' })
  state.setWorkspacePolicy(cwd, { useLibrary: false, useGlobal: false })
  const session = { header: { id: sessionId, origin: 'user', cwd } }
  const user = { type: 'user/message', data: { id: 'rf-pol-u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'policy disabled private text' }] } }
  const assistant = { type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'rf-pol-a1', content: [{ type: 'text', text: 'policy disabled assistant text' }] }, stream: [] } }
  const r1 = observer.ingestSessionEvent(session, user)
  const r2 = observer.ingestSessionEvent(session, assistant)
  assert.equal(r1.recorded, false)
  assert.equal(r2.recorded, false)
  assert.equal(evidence.evidenceStats(binding.libraryId).records, 0)
  assert.equal(social.listSocialLedger(binding.libraryId).presence.length, 0)
  const other = bindingFor('policy-other', { channelId: 'room-pol2', characterId: 'char-p' })
  state.setWorkspacePolicy(other.cwd, { useLibrary: true, useGlobal: true })
  const ok = observer.ingestSessionEvent({ header: { id: other.sessionId, origin: 'user', cwd: other.cwd } }, { type: 'user/message', data: { id: 'rf-pol-u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'policy enabled private text' }] } })
  assert.equal(ok.recorded, true)
})

test('quick-signal queue never carries text across libraries/contexts and concurrent batches do not exceed limits', async () => {
  observer.resetSessionIntelligenceForTests()
  quick.resetQuickSignalsForTests()
  state.updateSettings({ quickSignalsEnabled: true, quickSignalsMinIntervalSec: 0, quickSignalsDailyCap: 20 })
  try {
    const a = bindingFor('qs-a', { channelId: 'room-qa', characterId: 'char-a' })
    const libB = state.createLibrary({ name: 'rf-qs-b', cwd: path.join(home, 'ws-qs-b') })
    const session = { header: { id: a.sessionId, origin: 'user', cwd: a.cwd } }
    observer.ingestSessionEvent(session, { type: 'user/message', data: { id: 'rf-qs-u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'LIBRARY_A_PRIVATE_WORD' }] } })
    state.setSessionBinding(a.sessionId, { libraryId: libB.id, memoryContext: { channelId: 'room-qb', characterId: 'char-b' } })
    observer.ingestSessionEvent(session, { type: 'user/message', data: { id: 'rf-qs-u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'LIBRARY_B_PUBLIC_WORD' }] } })
    const seen = []
    const modelCall = async ({ messages }) => {
      seen.push(...messages.map(item => item.text || String(item.content?.[0]?.text || '')))
      await new Promise(resolve => setTimeout(resolve, 20))
      return { addressee: 'user', explicitLimits: [{ text: 'B word', quote: 'LIBRARY_B_PUBLIC_WORD' }], ruleClaims: [], commitments: [] }
    }
    const flushed = await observer.flushQuickSignals(a.sessionId, { settings: state.getSettings(), modelCall, now: Date.parse('2026-12-17T10:00:00+08:00') })
    assert.equal(flushed.skipped, null)
    assert.equal(seen.some(text => text.includes('LIBRARY_A_PRIVATE_WORD')), false, 'library A text must not reach library B model context')
    assert.equal(seen.some(text => text.includes('LIBRARY_B_PUBLIC_WORD')), true)
    assert.equal(quick.getQuickSignalsAnnotation(a.binding.libraryId, a.sessionId), null)
    assert.ok(quick.getQuickSignalsAnnotation(libB.id, a.sessionId))
  } finally {
    state.updateSettings({ quickSignalsEnabled: false })
  }
  // 并发预算：同一库/会话在同一时刻只允许一个批次调用模型。
  quick.resetQuickSignalsForTests()
  state.updateSettings({ quickSignalsEnabled: true, quickSignalsMinIntervalSec: 0, quickSignalsDailyCap: 20 })
  try {
    const c = bindingFor('qs-conc', { channelId: 'room-qc', characterId: 'char-c' })
    let calls = 0
    const modelCall = async () => {
      calls += 1
      await new Promise(resolve => setTimeout(resolve, 30))
      return { addressee: 'user', explicitLimits: [{ text: 'conc', quote: 'CONCURRENT_BATCH_WORD' }], ruleClaims: [], commitments: [] }
    }
    const messages = [{ id: 'c1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'CONCURRENT_BATCH_WORD' }] }]
    const now = Date.parse('2026-12-17T11:00:00+08:00')
    const [first, second] = await Promise.all([
      quick.runQuickSignalsBatch({ libraryId: c.binding.libraryId, sessionId: c.sessionId, messages, settings: state.getSettings(), modelCall, now }),
      quick.runQuickSignalsBatch({ libraryId: c.binding.libraryId, sessionId: c.sessionId, messages, settings: state.getSettings(), modelCall, now }),
    ])
    assert.equal(calls, 1)
    assert.deepEqual([first.skipped, second.skipped].sort(), ['busy', null])
  } finally {
    state.updateSettings({ quickSignalsEnabled: false })
  }
})

test('soft-faded entries stay faded across repeated expiry sweeps and remain protected by outbound guard', async () => {
  guard.resetOutboundGuardForTests()
  state.updateSettings({ retentionSoftFade: true })
  try {
    const { binding, exec } = bindingFor('fade', { channelId: 'room-fade', characterId: 'char-f' })
    const secret = 'The faded restricted phrase is copper-meadow-403.'
    const draft = await memory.privateRemember({ exec, content: secret, title: 'faded secret', layer: 'short_term', visibility: 'secret', disclosure: 'never_say', source: 'user_said', speakerId: 'char-f' })
    const index = state.loadPrivateIndex(binding.libraryId)
    index.entries[draft.id].expiresAt = new Date(Date.now() - 3_600_000).toISOString()
    state.savePrivateIndex(binding.libraryId, index)
    const first = memory.expireShortTerm({ now: Date.now() })
    assert.equal(first.faded.some(item => item.id === draft.id), true)
    assert.equal(state.loadPrivateIndex(binding.libraryId).entries[draft.id].status, 'faded')
    const second = memory.expireShortTerm({ now: Date.now() + 1000 })
    assert.equal(second.faded.some(item => item.id === draft.id), false)
    assert.equal(state.loadPrivateIndex(binding.libraryId).entries[draft.id].status, 'faded')
    const blocked = await guard.checkOutbound({ toolName: 'publish_post', args: { text: secret }, binding, libraryId: binding.libraryId, settings: state.getSettings() })
    assert.equal(blocked.decision, 'deny')
    const promoted = await memory.privateUpdate({ exec, id: draft.id, layer: 'long_term' })
    assert.equal(promoted.entry.status, 'active')
  } finally {
    state.updateSettings({ retentionSoftFade: false })
  }
})

test('punctuation-only quotes reject, legacy pointers stay neutral and attention is not double counted', async () => {
  const { sessionId, binding, exec } = bindingFor('quote', { channelId: 'room-q', characterId: 'char-q' })
  evidence.appendEvidence({ libraryId: binding.libraryId, sessionId, eventId: 'rf-quote-u', at: new Date().toISOString(), role: 'user', speakerId: 'alice', context: {}, text: '用户原话：部署窗口是周五晚上十点。', attachments: [], turn: 1, source: 'host.user', taint: [] })
  await assert.rejects(memory.privateRemember({ exec, content: '伪造引用标点。', title: '标点引用', source: 'assistant_said', quoteSpan: { quote: '...!!!' } }), (error) => error.code === 'QUOTE_NOT_FOUND')
  const legacy = await memory.privateRemember({ exec, content: '旧指针写入不带文字引用。', title: '旧指针', source: 'user_said', speakerId: 'bob', quoteSpan: { seq: 1, turn: 1, textHash: '0123456789abcdef' } })
  assert.equal(legacy.entry.speaker_id, 'bob')
  assert.equal(String(legacy.entry.provenanceNote || '').includes('speaker-overridden-by-evidence'), false)
  const base = { strength: 0.8, updatedAt: new Date().toISOString(), createdAt: new Date().toISOString(), layer: 'long_term' }
  assert.ok(Math.abs(memory.decayStrength({ ...base, attentionWeight: 1.25 }) / memory.decayStrength(base) - 1.25) < 0.02)
})

test('timeline calendar bounds honor the requested time zone', () => {
  const { binding, exec } = bindingFor('tz', { channelId: 'room-tz', characterId: 'char-tz' })
  const domain = memory.domainOf(binding)
  const index = state.loadPrivateIndex(binding.libraryId)
  index.entries['mem-tz-boundary'] = {
    layer: 'long_term', title: 'tz boundary', content: 'x', status: 'active', domain,
    observed_at: '2026-11-30T20:00:00Z', createdAt: '2026-11-30T20:00:00Z', updatedAt: '2026-11-30T20:00:00Z',
  }
  state.savePrivateIndex(binding.libraryId, index)
  const inShanghai = timeline.timelineRecall({ exec, scope: 'private', from: '2026-12-01', to: '2026-12-01', timeZone: 'Asia/Shanghai' })
  assert.equal(inShanghai.items.some(item => item.id === 'mem-tz-boundary'), true)
  const inUtc = timeline.timelineRecall({ exec, scope: 'private', from: '2026-12-01', to: '2026-12-01', timeZone: 'UTC' })
  assert.equal(inUtc.items.some(item => item.id === 'mem-tz-boundary'), false)
  const shanghaiMidnight = Date.parse('2026-12-01T00:00:00+08:00')
  assert.equal(inShanghai.revision !== inUtc.revision, true, 'timezone affects the fenced result set')
  assert.ok(shanghaiMidnight < Date.parse('2026-11-30T20:00:00Z'))
})

test('evidence backups snapshot named segments/manifest under lock and exclude lock or quarantined files', async () => {
  const backup = await import('../lib/backup.js')
  const paths = await import('../lib/paths.js')
  const { sessionId, binding } = bindingFor('backup', { channelId: 'room-bk', characterId: 'char-bk' })
  evidence.appendEvidence({ libraryId: binding.libraryId, sessionId, eventId: 'rf-bk-1', at: new Date().toISOString(), role: 'user', speakerId: 'user', context: {}, text: 'backup evidence row', attachments: [], turn: 1, source: 'host.user', taint: [] })
  const dir = paths.evidenceDir(binding.libraryId)
  fs.writeFileSync(path.join(dir, 'extra.lock'), 'lock')
  fs.writeFileSync(path.join(dir, '2026-12.corrupt-123.jsonl'), 'broken')
  const created = await backup.createBackup({ keep: 10 })
  const manifest = JSON.parse(fs.readFileSync(path.join(created.dir, 'manifest.json'), 'utf8'))
  const keys = Object.keys(manifest.files || {})
  assert.ok(keys.includes(`evidence/${binding.libraryId}/manifest.json`))
  assert.ok(keys.some(key => key.startsWith(`evidence/${binding.libraryId}/`) && key.endsWith('.jsonl')))
  assert.equal(keys.some(key => key.endsWith('.lock') || key.includes('.corrupt-')), false)
})
