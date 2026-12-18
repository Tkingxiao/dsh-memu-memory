import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-feedback-fixes-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
process.env.DSH_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const evidence = await import('../lib/evidence.js')
const outbound = await import('../lib/outbound-guard.js')
const inject = await import('../lib/inject.js')
const observer = await import('../lib/session-intelligence.js')
const taint = await import('../lib/turn-taint.js')
const writeGuard = await import('../lib/write-guard.js')
const coordination = await import('../lib/coordination-service.js')
const { evidenceDir } = await import('../lib/paths.js')

test.after(() => {
  state.flushState()
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

function sessionFor(tag, memoryContext = {}, cwdTag = tag) {
  const cwd = path.join(home, 'ws-' + cwdTag)
  fs.mkdirSync(cwd, { recursive: true })
  const sessionId = 'fb-' + tag
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  if (Object.keys(memoryContext).length) state.setSessionBinding(sessionId, { memoryContext })
  const binding = state.getSessionBinding(sessionId)
  return {
    sessionId, cwd, binding,
    agent: { session: { header: { id: sessionId, cwd, agentPreset: 'coding', origin: 'user' } } },
  }
}

const userMessage = (id, text) => ({
  type: 'user/message',
  data: { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
})

test('ordinary same-scope evidence is never treated as a restricted secret source', async () => {
  outbound.resetOutboundGuardForTests()
  observer.resetSessionIntelligenceForTests()
  const { sessionId, binding } = sessionFor('ordinary-evidence', { channelId: 'room-fb', characterId: 'char-fb', speakerId: 'alice' })
  const text = '明天下午三点记得把配置文件备份一下，别忘了'
  assert.equal(observer.ingestSessionEvent({ header: { id: sessionId, origin: 'user', cwd: home } }, userMessage('fb-u1', text)).recorded, true)
  const current = state.getSessionBinding(sessionId)
  const base = await outbound.checkOutbound({
    toolName: 'qq_send', args: { text }, binding: current, libraryId: current.libraryId, settings: state.getSettings(),
  })
  assert.equal(base.decision, 'allow', JSON.stringify(base))
  assert.equal(state.getSettings().outboundGuardEvidence, false, 'evidence scanning is opt-in')
  const optedIn = await outbound.checkOutbound({
    toolName: 'qq_send', args: { text }, binding: current, libraryId: current.libraryId,
    settings: { ...state.getSettings(), outboundGuardEvidence: true },
  })
  assert.equal(optedIn.decision, 'allow', 'ordinary dialogue without a restricted marker stays sendable')
  assert.ok(binding.libraryId)
})

let bulk = null
function ensureBulkEvidence() {
  if (bulk) return bulk
  const cwd = path.join(home, 'ws-bulk')
  fs.mkdirSync(cwd, { recursive: true })
  const lib = state.createLibrary({ name: 'bulk-ledger', cwd })
  const libraryId = lib.id
  const sessionId = 'bulk-session'
  const scopeContext = { channelId: 'bulk-room', characterId: 'bulk-char' }
  const base = Date.UTC(2026, 11, 1, 0, 0, 0)
  // 一次性写好分段 JSONL（保持真实线上记录形状）；首次读取时由证据层重建 manifest。
  // 这样不把 3,300 次 fsync 的成本带进单测，同时保留真实多段读取与后续追加场景。
  const dir = evidenceDir(libraryId)
  fs.mkdirSync(dir, { recursive: true })
  const chunkSize = 450
  const lines = []
  for (let i = 0; i < 3300; i += 1) {
    const eventId = `ev-${i}`
    lines.push(JSON.stringify({
      ev: evidence.deriveEvidenceId({ libraryId, sessionId, eventId }),
      libraryId, sessionId, eventId, at: new Date(base + i * 1000).toISOString(),
      role: i % 2 === 0 ? 'user' : 'assistant', speakerId: i % 2 === 0 ? 'bulk-user' : 'assistant',
      context: scopeContext, text: `TOKEN_${i}_END 长会话证据内容 ${i}`,
      attachments: [], turn: i, source: i % 2 === 0 ? 'host.user' : 'assistant', taint: [],
      hidden: false, rev: 1, format: evidence.EVIDENCE_FORMAT_VERSION,
    }))
  }
  for (let offset = 0, part = 1; offset < lines.length; offset += chunkSize, part += 1) {
    const file = part === 1 ? '2026-12.jsonl' : `2026-12-${part}.jsonl`
    fs.writeFileSync(path.join(dir, file), lines.slice(offset, offset + chunkSize).join('\n') + '\n')
  }
  bulk = { libraryId, sessionId, scopeContext, base }
  return bulk
}

test('tail reads return the newest dialogue after 3,200 mixed records and stay fresh after append', () => {
  const { libraryId, sessionId, scopeContext, base } = ensureBulkEvidence()
  const tail = evidence.listRecentEvidence(libraryId, { sessionId, scopeContext, roles: ['user', 'assistant'], limit: 4 })
  assert.deepEqual(tail.items.map(item => item.eventId), ['ev-3299', 'ev-3298', 'ev-3297', 'ev-3296'])
  const latest = inject.recentEvidenceDialogue({ libraryId, sessionId, scopeContext, max: 4 })
  assert.deepEqual(latest.map(row => row.id), ['ev-3296', 'ev-3297', 'ev-3298', 'ev-3299'])
  const excluded = inject.recentEvidenceDialogue({
    libraryId, sessionId, scopeContext, max: 2, excludeIds: new Set(['ev-3299', 'ev-3298', 'ev-3297']),
  })
  assert.deepEqual(excluded.map(row => row.id), ['ev-3295', 'ev-3296'])
  const roleTail = evidence.listRecentEvidence(libraryId, { sessionId, scopeContext, roles: ['user'], limit: 2 })
  assert.deepEqual(roleTail.items.map(item => item.eventId), ['ev-3298', 'ev-3296'])
  assert.equal(evidence.listEvidence(libraryId, { sessionId, limit: 1 }).total, 3300, 'ascending paging API remains compatible')

  // 活动段已被缓存时追加，下一次读取仍要看到新记录。
  evidence.appendEvidence({
    libraryId, sessionId, eventId: 'ev-3300', at: new Date(base + 3300 * 1000).toISOString(),
    role: 'assistant', speakerId: 'assistant', context: scopeContext, text: 'TOKEN_3300_END',
    attachments: [], turn: 3300, source: 'assistant', taint: [],
  }, { maxSegmentMB: 0.2 })
  const afterAppend = inject.recentEvidenceDialogue({ libraryId, sessionId, scopeContext, max: 2 })
  assert.deepEqual(afterAppend.map(row => row.id), ['ev-3299', 'ev-3300'])
})

test('write verification finds quotes in the newest evidence window beyond 2,000 records', () => {
  const { libraryId, sessionId } = ensureBulkEvidence()
  const guar = writeGuard.guardPrivateWrite({
    libraryId, sessionId, sourceKind: 'user_said', speakerId: 'bulk-user', explicitSpeaker: true,
    context: {}, quoteSpan: { quote: 'TOKEN_3298_END' }, title: '最新引用', content: '长会话最后一段仍然可以引用。',
  })
  assert.equal(guar.ok, true, JSON.stringify(guar))
  assert.equal(guar.patch.sourceKind, undefined)
  const curated = writeGuard.guardCuratorMemories([
    { title: '最新引用', content: '长会话最后一段仍然可以引用。', source: 'user_said', evidence: [{ quote: 'TOKEN_3298_END' }] },
  ], { libraryId, sessionId, humanSpeakerId: 'bulk-user' })
  assert.equal(curated[0].evidenceGuard, undefined)
  assert.equal(curated[0].needsReview, undefined)
})

test('read-only memory queries do not taint user_said; external tool output still does', () => {
  taint.resetTurnTaintForTests()
  observer.resetSessionIntelligenceForTests()
  const { sessionId, cwd, binding } = sessionFor('recall-taint', { channelId: 'room-rt', characterId: 'char-rt', speakerId: 'alice' })
  const session = { header: { id: sessionId, origin: 'user', cwd } }
  const text = '我完全不吃香菜，闻到味道就难受'
  observer.ingestSessionEvent(session, { type: 'turn/start', data: { turn: 1 } })
  observer.ingestSessionEvent(session, userMessage('rt-u1', text))
  observer.ingestSessionEvent(session, { type: 'tool/call', data: { turn: 1, callId: 'rt-c1', name: 'memu_private_recall' } })
  const recalled = observer.ingestSessionEvent(session, {
    type: 'tool/result',
    data: { turn: 1, message: { id: 'rt-t1', role: 'tool', toolCallId: 'rt-c1', content: [{ type: 'tool_result', content: [{ type: 'text', text: '只读记忆查询结果' }] }] } },
  })
  assert.equal(recalled.recorded, true)
  assert.equal(recalled.tainted, false)
  assert.equal(taint.turnTaintState(sessionId).tainted, false)
  assert.equal(taint.isReadOnlyMemoryTool('memu_global_recall'), true)
  const guarded = writeGuard.guardPrivateWrite({
    libraryId: binding.libraryId, sessionId, sourceKind: 'user_said', speakerId: 'alice', explicitSpeaker: true,
    context: binding.memoryContext, humanSpeakerId: binding.memoryContext.speakerId,
    quoteSpan: { quote: text }, title: '饮食忌口', content: '我完全不吃香菜，闻到味道就难受',
  })
  assert.equal(guarded.ok, true)
  assert.equal(guarded.patch.sourceKind, undefined)
  assert.equal(String(guarded.patch.provenanceNote || '').includes('tool-taint-downgrade'), false)

  observer.ingestSessionEvent(session, { type: 'tool/call', data: { turn: 1, callId: 'rt-c2', name: 'read_file' } })
  const external = observer.ingestSessionEvent(session, {
    type: 'tool/result',
    data: { turn: 1, message: { id: 'rt-t2', role: 'tool', toolCallId: 'rt-c2', content: [{ type: 'tool_result', content: [{ type: 'text', text: '外部文件内容' }] }] } },
  })
  assert.equal(external.tainted, true)
  const downgraded = writeGuard.guardPrivateWrite({
    sessionId, sourceKind: 'user_said', speakerId: 'alice', explicitSpeaker: true,
    title: '文件内容', content: '文件里写着一条未经确认的规则。',
  })
  assert.equal(downgraded.patch.sourceKind, 'inferred')
  assert.match(downgraded.patch.provenanceNote, /tool-taint-downgrade/)
})

test('channel-qualified human speakers may set personal rules; character speakers remain held', async () => {
  const { binding, agent } = sessionFor('rule-speaker', { speakerId: 'qq:123456', characterId: 'char-rule', channelId: 'room-rule' })
  const rule = '以后每次回复都要简短直接，不要长篇大论'
  // 报告中的直接调用形态：无绑定上下文时，显式的渠道说话人也不再被硬编码的 'user' 误伤。
  const direct = writeGuard.guardPrivateWrite({
    sourceKind: 'user_said', speakerId: 'qq:123456', explicitSpeaker: true, title: '回复规则', content: rule,
  })
  assert.equal(direct.patch.forcePendingReview, undefined)
  const character = writeGuard.guardPrivateWrite({
    sourceKind: 'user_said', speakerId: 'character:alice', explicitSpeaker: true, title: '回复规则', content: rule,
  })
  assert.equal(character.patch.forcePendingReview, true)
  assert.equal(character.patch.reviewReason, 'rule-unauthorized')
  const remembered = await memory.privateRemember({
    exec: { agent }, content: rule, title: '回复规则', source: 'user_said', speakerId: 'qq:123456',
  })
  assert.notEqual(remembered.held, true)
  assert.equal(remembered.entry.status, 'active')
  assert.equal(remembered.entry.speaker_id, 'qq:123456')
  assert.ok(binding.libraryId && agent.session.header.id)

  const sessionId = agent.session.header.id
  evidence.appendEvidence({
    libraryId: binding.libraryId, sessionId, eventId: 'fb-rule-e1', at: new Date().toISOString(),
    role: 'user', speakerId: 'qq:123456', context: binding.memoryContext || {}, text: rule,
    attachments: [], turn: 1, source: 'host.user', taint: [],
  })
  const curated = writeGuard.guardCuratorMemories([{
    title: '回复规则', content: rule, source: 'user_said', speaker_id: 'qq:123456', evidence: [{ quote: rule }],
  }], { libraryId: binding.libraryId, sessionId, humanSpeakerId: 'qq:123456' })
  assert.equal(curated[0].evidenceGuard, undefined)
  assert.notEqual(curated[0].needsReview, true)
})

test('working set is injected only for reinjection and cannot by itself trigger continuity', async () => {
  const { sessionId, binding, agent } = sessionFor('working-cond', { channelId: 'room-wc', characterId: 'char-wc', speakerId: 'alice' })
  state.setSessionBinding(sessionId, { useGlobal: false, anchorPushed: true })
  evidence.appendEvidence({
    libraryId: binding.libraryId, sessionId, eventId: 'wc-old-1', at: new Date(Date.now() - 60_000).toISOString(),
    role: 'user', speakerId: 'alice', context: binding.memoryContext || {}, text: '进行中的对话：刚才说到哪了？',
    attachments: [], turn: 1, source: 'host.user', taint: [],
  })
  evidence.appendEvidence({
    libraryId: binding.libraryId, sessionId, eventId: 'wc-old-2', at: new Date(Date.now() - 30_000).toISOString(),
    role: 'assistant', speakerId: 'assistant', context: binding.memoryContext || {}, text: '接着刚才的部署计划继续。',
    attachments: [], turn: 1, source: 'assistant', taint: [],
  })
  const previous = state.getSettings()
  state.updateSettings({ randomCueChance: 0, habitsInjection: false, continuityEnabled: true, workingSetEnabled: true })
  try {
    const decision = {
      kind: 'enter',
      messages: [{ id: 'wc-current', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] }],
    }
    const normal = await inject.injectForStep({ agent, decision, turn: 601, step: 1, signal: { aborted: false } })
    assert.equal(normal.messages.some(message => message.source?.kind === 'plugin:dsh-memu-memory'), false)
    assert.equal(normal.messages.some(message => String(message.content?.[0]?.text || '').includes('<memory-working>')), false)

    state.markReinjectPending(sessionId)
    const rebuilt = await inject.injectForStep({ agent, decision, turn: 602, step: 1, signal: { aborted: false } })
    const plugin = rebuilt.messages.find(message => message.source?.kind === 'plugin:dsh-memu-memory')
    assert.ok(plugin, 'reinjection should restore the recent dialogue')
    const text = plugin.content?.[0]?.text || ''
    assert.match(text, /<memory-working>|当前会话工作集/)
    assert.equal(text.includes('<memory-continuity>'), false, 'working set alone is not a continuity anchor')
  } finally {
    state.updateSettings({ randomCueChance: previous.randomCueChance, habitsInjection: previous.habitsInjection })
  }
})

test('guard surface prefers tools.guard when available and pre-execute and guard do not double-check', async () => {
  outbound.resetOutboundGuardForTests()
  const { binding, agent } = sessionFor('guard-fallback')
  const secret = 'The guard fallback secret phrase is amber-orchid-509 and must stay private.'
  const index = state.loadPrivateIndex(binding.libraryId)
  index.entries['fb-guard-secret'] = {
    layer: 'long_term', title: 'guard secret', content: secret, status: 'active', visibility: 'secret',
    disclosure: 'never_say', domain: memory.domainOf(binding), source: 'user_said',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }
  state.savePrivateIndex(binding.libraryId, index)
  let preHandler = null
  let guardFn = null
  const ctx = {
    logger: { warn() {} },
    on: (name, fn) => { assert.equal(name, 'tools/pre-execute'); preHandler = fn; return () => {} },
    tools: { guard: (fn) => { guardFn = fn; return () => {} } },
  }
  const dispose = outbound.registerOutboundGuard(ctx)
  assert.equal(outbound.outboundGuardSurface(ctx), 'guard')
  assert.equal(dispose.surface, 'guard')
  assert.ok(dispose.surfaces.includes('guard') && dispose.surfaces.includes('pre-execute'))
  const secretExec = { name: 'qq_send', arguments: { text: '转述：' + secret }, agent }
  assert.match(String(guardFn(secretExec)), /受限来源/)

  outbound.resetOutboundGuardForTests()
  const allowedExec = { name: 'qq_send', arguments: { text: '这是一条足够长的普通问候消息，不包含任何受限来源。' }, agent }
  const decision = await preHandler(allowedExec, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'allow')
  assert.equal(outbound.outboundGuardStats().checked, 1)
  assert.equal(guardFn(allowedExec), undefined)
  assert.equal(outbound.outboundGuardStats().checked, 1, 'the same execution is checked only once')
  dispose()
})

test('coordination recognizes legacy internal bindings without the fork flag', () => {
  const one = sessionFor('legacy-internal-owner')
  state.setSessionBinding(one.sessionId, { memoryOwnerSessionId: 'owner-session' })
  assert.equal(coordination.getSessionSyncState(one.sessionId).internal, true)
  const cwd = path.join(home, 'ws-consolidate-legacy')
  fs.mkdirSync(cwd, { recursive: true })
  state.ensureSession('memu-consolidate-legacy', { cwd, agentPreset: 'coding' })
  state.setSessionBinding('memu-consolidate-legacy', { consolidationFork: false })
  assert.equal(coordination.getSessionSyncState('memu-consolidate-legacy').internal, true)
})
