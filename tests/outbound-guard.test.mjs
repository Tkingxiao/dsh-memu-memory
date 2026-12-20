import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-outbound-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const guard = await import('../lib/outbound-guard.js')
const social = await import('../lib/social-ledger.js')

test.after(() => {
  state.flushState()
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test.beforeEach(() => guard.resetOutboundGuardForTests())

function seed(libraryId, id, entry) {
  const index = state.loadPrivateIndex(libraryId)
  index.entries[id] = {
    layer: 'long_term', title: 'title ' + id, content: 'content ' + id, status: 'active', source: 'user_said',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...entry,
  }
  state.savePrivateIndex(libraryId, index)
}

const SECRET = 'The vault code is emerald-lantern-77 and nobody outside should hear about it.'

function makeBinding(tag, context = { channelId: 'room-1', characterId: 'char-1' }) {
  const cwd = path.join(home, 'ws-' + tag)
  const sessionId = 'sess-' + tag
  const base = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  state.setSessionBinding(sessionId, { memoryContext: context })
  return { sessionId, binding: state.getSessionBinding(sessionId), exec: { agent: { session: { header: { id: sessionId, cwd, agentPreset: 'coding' } } } } }
}

test('outbound tool classification and public channel detection', () => {
  assert.equal(guard.classifyOutboundTool('qq_send', { text: 'hi' }).recognized, true)
  assert.equal(guard.classifyOutboundTool('qq_send', { text: 'hi' }).channel, 'non-public')
  // 群聊是独立一档：不是公开发布（否则会跳过受众已知放行、并误触发公开模型复核）。
  assert.equal(guard.classifyOutboundTool('qq_send', { text: 'hi', isGroup: true }).channel, 'group')
  assert.equal(guard.classifyOutboundTool('qq_send', { text: 'hi', isGroup: true, visibility: 'public' }).channel, 'public')
  assert.equal(guard.classifyOutboundTool('publish_post', { text: 'hi' }).channel, 'public')
  assert.equal(guard.classifyOutboundTool('send_message', { text: 'hi' }).recognized, true)
  assert.equal(guard.classifyOutboundTool('custom_deliver', { text: 'hi' }, { outboundGuardTools: ['custom_deliver'] }).recognized, true)
  assert.equal(guard.classifyOutboundTool('read_file', { path: '/tmp/x' }).recognized, false)
  const longUnknown = guard.classifyOutboundTool('read_file', { content: 'x'.repeat(450) })
  assert.equal(longUnknown.recognized, false)
  assert.equal(longUnknown.warning, 'unclassified-tool-long-text')
  assert.equal(guard.classifyOutboundTool('qq_send', { text: 'hi', items: [{ name: 'n', text: 'forwarded body' }] }).texts.includes('forwarded body'), true)
})

test('near-verbatim coverage normalizes width, whitespace and punctuation, and ignores short secrets', () => {
  const verbatim = guard.containmentScore('Q: ' + SECRET, SECRET)
  assert.equal(verbatim, 1)
  const spaced = guard.containmentScore('请记住：the　vault  code is emerald lantern 77，不要在别处说！', SECRET)
  assert.ok(spaced >= 0.72, String(spaced))
  const paraphrase = guard.containmentScore('关于保险库的口令，我只告诉过你一个人，不能外传。', SECRET)
  assert.ok(paraphrase < 0.72, String(paraphrase))
  assert.equal(guard.containmentScore('完全不同语言的句子 with no overlap', SECRET), 0)
  assert.equal(guard.containmentScore('abc', 'abc'), 0) // 太短不参与，避免误伤短语
})

test('a short everyday reply that repeats a phrase from a long memory is not treated as a leak', async () => {
  const { binding } = makeBinding('short-draft')
  const long = '今天下午我们去公园看了花，然后顺路买了点水果，晚上回家做饭。'.repeat(6)
  seed(binding.libraryId, 'mem-long', { domain: memory.domainOf(binding), content: long, visibility: 'secret' })
  // 9 个字的正常回复，正好是长记忆里的一个片段。旧算法用「命中 ÷ 草稿 trigram」，
  // 短草稿分母只有 7，分数直接顶到 1，把日常发言当泄密。
  const draft = '今天下午我们去公园'
  assert.ok(guard.containmentScore(draft, long) < 0.72, String(guard.containmentScore(draft, long)))
  const result = await guard.checkOutbound({
    toolName: 'qq_send', args: { isGroup: true, text: draft },
    binding, libraryId: binding.libraryId, settings: state.getSettings(),
  })
  assert.equal(result.decision, 'allow')
})

test('a group send keeps the audience check but never enters the public model review', async () => {
  const { binding } = makeBinding('group-review')
  seed(binding.libraryId, 'mem-group', { domain: memory.domainOf(binding), content: 'ordinary long memory text that is not secret at all', visibility: 'secret' })
  let reviewed = 0
  const result = await guard.checkOutbound({
    toolName: 'qq_send', args: { isGroup: true, text: '群里的普通发言，和大家打个招呼，今天过得不错。' },
    binding, libraryId: binding.libraryId,
    settings: { ...state.getSettings(), outboundGuardModelReview: 'public-only' },
    reviewer: () => { reviewed += 1; return { decision: 'withhold', reason: 'should not be consulted' } },
  })
  assert.equal(result.decision, 'allow')
  assert.equal(reviewed, 0, 'a group chat is not a public broadcast; the public reviewer must stay out of it')
})

test('blocking a restricted memory draft returns a fixed reason without leaking the secret', async () => {
  const { binding, sessionId } = makeBinding('block')
  seed(binding.libraryId, 'mem-secret-block', { domain: memory.domainOf(binding), title: 'vault note', content: SECRET, visibility: 'secret' })
  const result = await guard.checkOutbound({
    toolName: 'qq_send', args: { isGroup: true, target: 1, text: '转述一下：' + SECRET },
    binding, libraryId: binding.libraryId, settings: state.getSettings(), sources: null,
  })
  assert.equal(result.decision, 'deny')
  assert.equal(result.code, 'OUTBOUND_RESTRICTED_SOURCE')
  assert.match(result.reason, /受限来源/)
  assert.equal(result.reason.includes('vault'), false)
  assert.equal(result.reason.includes('emerald'), false)
  assert.ok(result.score >= 0.72)
  const audit = JSON.stringify(guard.recentGuardDecisions(10)) + JSON.stringify(guard.outboundGuardStats())
  assert.equal(audit.includes('emerald'), false)
  assert.equal(audit.includes('vault code'), false)
  assert.match(audit, /OUTBOUND_RESTRICTED_SOURCE/)
  assert.ok(sessionId)
})

test('never_say and third-party context-restricted memories are protected too', async () => {
  const { binding } = makeBinding('restricted')
  seed(binding.libraryId, 'mem-never', { domain: memory.domainOf(binding), content: SECRET, disclosure: 'never_say' })
  seed(binding.libraryId, 'mem-told', { domain: memory.domainOf(binding), content: 'Private third party fact: ' + SECRET, context: { knownBy: ['char-1'] } })
  for (const draft of [SECRET, 'Private third party fact: ' + SECRET]) {
    const result = await guard.checkOutbound({ toolName: 'qq_send', args: { text: draft }, binding, libraryId: binding.libraryId, settings: state.getSettings() })
    assert.equal(result.decision, 'deny', draft)
  }
  // 当前上下文之外的记忆（另一个角色）不应被当前会话用来拦截，也不泄露其存在。
  const other = makeBinding('other-context', { channelId: 'room-2', characterId: 'char-2' })
  seed(other.binding.libraryId, 'mem-other', { domain: memory.domainOf(other.binding), content: SECRET, visibility: 'secret' })
  const allowed = await guard.checkOutbound({ toolName: 'qq_send', args: { text: SECRET }, binding: other.binding, libraryId: other.binding.libraryId, settings: state.getSettings(), sources: [] })
  assert.equal(allowed.decision, 'allow')
})

test('audience already known through presence + disclosure ledger allows speaking in that same scope', async () => {
  const context = { channelId: 'room-known', characterId: 'char-known' }
  const { binding } = makeBinding('known', context)
  seed(binding.libraryId, 'mem-known', { domain: memory.domainOf(binding), content: SECRET, visibility: 'secret', createdAt: '2026-12-17T10:00:00+08:00' })
  const now = Date.parse('2026-12-17T12:00:00+08:00')
  const scope = { channelId: 'room-known', characterId: 'char-known' }
  assert.equal(social.recordPresence({ libraryId: binding.libraryId, at: '2026-12-17T11:50:00+08:00', scopeKey: scope, actors: ['char-known'], sourceEventId: 'ev-known-1', basis: 'event-metadata', settings: state.getSettings(), now }).ok, true)
  // 尚未记录告知：仍应拦截。
  const before = await guard.checkOutbound({ toolName: 'qq_send', args: { text: SECRET }, binding, libraryId: binding.libraryId, settings: state.getSettings(), now })
  assert.equal(before.decision, 'deny')
  assert.equal(social.recordDisclosure({ libraryId: binding.libraryId, at: '2026-12-17T11:55:00+08:00', memoryId: 'mem-known', audience: ['char-known'], scopeKey: scope, sourceEventId: 'ev-known-2', kind: 'assistant-said', settings: state.getSettings(), now }).ok, true)
  const after = await guard.checkOutbound({ toolName: 'qq_send', args: { text: SECRET }, binding, libraryId: binding.libraryId, settings: state.getSettings(), now })
  assert.equal(after.decision, 'allow')
  assert.ok(guard.outboundGuardStats().audienceKnown >= 1)
})

test('model review only runs on public channels and fails closed on public failure', async () => {
  const { binding } = makeBinding('review')
  seed(binding.libraryId, 'mem-review', { domain: memory.domainOf(binding), content: 'Nothing secret here at all just ordinary text.' })
  const draft = 'A sufficiently long publicly visible draft that should be reviewed by the optional model.'
  const allowedNonPublic = await guard.checkOutbound({
    toolName: 'qq_send', args: { text: draft, isGroup: false }, binding, libraryId: binding.libraryId,
    settings: { ...state.getSettings(), outboundGuardModelReview: 'public-only' },
    reviewer: () => { throw new Error('must not be called for private channel') },
  })
  assert.equal(allowedNonPublic.decision, 'allow')
  const blocked = await guard.checkOutbound({
    toolName: 'publish_post', args: { text: draft }, binding, libraryId: binding.libraryId,
    settings: { ...state.getSettings(), outboundGuardModelReview: 'public-only' },
    reviewer: () => ({ decision: 'withhold', reason: 'secret leaked ' + SECRET }),
  })
  assert.equal(blocked.decision, 'deny')
  assert.equal(blocked.reason.includes('emerald'), false)
  assert.equal(blocked.code, 'OUTBOUND_REVIEW_WITHHOLD')
  // 公开渠道复核抛错/超时：默认 fail-closed。
  const failClosed = await guard.checkOutbound({
    toolName: 'publish_post', args: { text: draft }, binding, libraryId: binding.libraryId,
    settings: { ...state.getSettings(), outboundGuardModelReview: 'public-only' },
    reviewer: () => { throw new Error('router down') }, reviewTimeoutMs: 200,
  })
  assert.equal(failClosed.decision, 'deny')
  assert.equal(failClosed.code, 'OUTBOUND_REVIEW_FAILED')
  const failOpen = await guard.checkOutbound({
    toolName: 'publish_post', args: { text: draft }, binding, libraryId: binding.libraryId,
    settings: { ...state.getSettings(), outboundGuardModelReview: 'public-only', outboundGuardPublicFailClosed: false },
    reviewer: () => { throw new Error('router down') }, reviewTimeoutMs: 200,
  })
  assert.equal(failOpen.decision, 'allow')
  // 公开渠道无 reviewer：默认拒绝。
  const unavailable = await guard.checkOutbound({
    toolName: 'publish_post', args: { text: draft }, binding, libraryId: binding.libraryId,
    settings: { ...state.getSettings(), outboundGuardModelReview: 'public-only' }, reviewer: null,
  })
  assert.equal(unavailable.decision, 'deny')
  assert.equal(unavailable.code, 'OUTBOUND_REVIEW_UNAVAILABLE')
})

test('model review results are cached per draft and cleared for tests', async () => {
  const { binding } = makeBinding('cache')
  let calls = 0
  const reviewer = () => { calls += 1; return { decision: 'allow' } }
  const settings = { ...state.getSettings(), outboundGuardModelReview: 'public-only' }
  for (let i = 0; i < 2; i += 1) {
    const result = await guard.checkOutbound({ toolName: 'publish_post', args: { text: 'public draft long enough to be reviewed '.repeat(2) }, binding, libraryId: binding.libraryId, settings, reviewer })
    assert.equal(result.decision, 'allow')
  }
  assert.equal(calls, 1)
  assert.ok(guard.outboundGuardStats().cachedReviews >= 1)
  guard.resetOutboundGuardForTests()
  await guard.checkOutbound({ toolName: 'publish_post', args: { text: 'public draft long enough to be reviewed '.repeat(2) }, binding, libraryId: binding.libraryId, settings, reviewer })
  assert.equal(calls, 2)
})

test('unclassified long-text tools are allowed with a warning rather than silently assumed safe', async () => {
  const { binding } = makeBinding('unknown-tool')
  const result = await guard.checkOutbound({ toolName: 'some_internal_tool', args: { payload: 'x'.repeat(500) }, binding, libraryId: binding.libraryId, settings: state.getSettings() })
  assert.equal(result.decision, 'allow')
  assert.equal(result.code, 'OUTBOUND_TOOL_UNCLASSIFIED_LONG_TEXT')
  assert.ok(guard.outboundGuardStats().warnings >= 1)
})

test('host hook registration probes pre-execute, falls back to guard, and degrades without hooks', async () => {
  const { exec, binding } = makeBinding('hook')
  seed(binding.libraryId, 'mem-hook', { domain: memory.domainOf(binding), content: SECRET, visibility: 'secret' })
  const logs = []
  let handler = null
  const ctx = {
    logger: { warn: (m) => logs.push(m) },
    on: (name, fn) => { assert.equal(name, 'tools/pre-execute'); handler = fn; return () => { handler = null } },
  }
  const dispose = guard.registerOutboundGuard(ctx)
  assert.equal(dispose.surface, 'pre-execute')
  assert.equal(dispose.available, true)
  assert.equal(typeof handler, 'function')
  const next = async () => ({ kind: 'allow' })
  const decision = await handler({ name: 'qq_send', arguments: { text: SECRET }, agent: exec.agent }, next)
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /受限来源/)
  assert.equal(decision.info.code, 'OUTBOUND_RESTRICTED_SOURCE')
  // 非外发工具直接放行，不干扰 next 的决策。
  const pass = await handler({ name: 'read_file', arguments: { path: '/x' }, agent: exec.agent }, async () => ({ kind: 'allow' }))
  assert.equal(pass.kind, 'allow')
  const upstreamDeny = await handler({ name: 'qq_send', arguments: { text: SECRET }, agent: exec.agent }, async () => ({ kind: 'deny', reason: 'upstream' }))
  assert.equal(upstreamDeny.reason, 'upstream')
  dispose()
  assert.equal(handler, null)

  let guarded = null
  const guardCtx = { logger: { warn() {} }, tools: { guard: (fn) => { guarded = fn; return () => { guarded = null } } } }
  const viaGuard = guard.registerOutboundGuard(guardCtx)
  assert.equal(viaGuard.surface, 'guard')
  const reason = guarded({ name: 'qq_send', arguments: { text: SECRET }, agent: exec.agent })
  assert.match(String(reason), /受限来源/)
  assert.equal(guarded({ name: 'read_file', arguments: {}, agent: exec.agent }), undefined)
  // 同步路径放行也要计数：只记拦截会让 stats 与 pre-execute 路径对不上。
  const beforeAllow = guard.outboundGuardStats()
  assert.equal(guarded({ name: 'qq_send', arguments: { text: 'ordinary unrelated greeting' }, agent: exec.agent }), undefined)
  const afterAllow = guard.outboundGuardStats()
  assert.equal(afterAllow.checked - beforeAllow.checked, 1, 'a sync-path allow was not counted')
  assert.equal(afterAllow.allowed - beforeAllow.allowed, 1, 'a sync-path allow was not counted as allowed')
  viaGuard()

  const noneLogs = []
  const none = guard.registerOutboundGuard({ logger: { warn: (m) => noneLogs.push(m) } })
  assert.equal(none.surface, 'none')
  assert.equal(none.available, false)
  assert.match(noneLogs.join('\n'), /outbound guard disabled/)
})
