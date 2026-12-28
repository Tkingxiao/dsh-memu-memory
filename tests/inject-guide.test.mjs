import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Unified rules delivery: one `<memory-guide>` plugin message for every
// conversation, standard or `complete: true` preset. The system prompt carries no
// plugin section; rulesKey decides when the message must be replaced or restored.

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-guide-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const { displayedIds } = await import('./displayed-refs.mjs')

const state = await import('../lib/state.js')
const inject = await import('../lib/inject.js')
const prompts = await import('../lib/prompts.js')
const budget = await import('../lib/budget.js')
const diagnostics = await import('../lib/diagnostics.js')
const memory = await import('../lib/memory.js')

test.after(() => {
  state.flushState()
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

function mountGuide() {
  const entries = []
  const registered = []
  const logger = { warnings: [], warn(message) { this.warnings.push(String(message)) } }
  const ctx = {
    logger,
    inject() { registered.push('systemPrompt') },
    on(event, fn) {
      const entry = { event, fn }
      entries.push(entry)
      return () => {
        const index = entries.indexOf(entry)
        if (index >= 0) entries.splice(index, 1)
      }
    },
  }
  inject.registerInjection(ctx)
  const pre = entries.find((entry) => entry.event === 'agent/pre-step')
  assert.ok(pre, 'registerInjection must register an agent/pre-step listener')
  assert.deepEqual(registered, [], 'the plugin must not register a system prompt section')
  return {
    ctx,
    logger,
    entries,
    async run(payload, decision) {
      const out = await pre.fn(payload, async () => decision)
      const handler = entries.find(entry => entry.event === 'session/event')
      const history = payload.agent.session.messages ||= []
      for (const message of out?.messages || []) {
        if (history.some(item => item.id === message.id)) continue
        history.push(message)
        if (message.role === 'user') await handler.fn(payload.agent.session, { type: 'user/message', data: message })
      }
      return out
    },
    async compact(sessionId) {
      const handler = entries.find((entry) => entry.event === 'session/event')
      assert.ok(handler, 'registerInjection must listen for compaction events')
      await handler.fn({ header: { id: sessionId } }, { type: 'compaction/end', data: {} })
    },
  }
}

function makeTurn(sessionId, options = {}) {
  const {
    cwd = home,
    agentPreset = 'coding',
    origin = 'user',
    step = 1,
    turn = 1,
    text = 'please continue with the earlier context of this task',
    history = [],
    sessionCreatedAt = null,
  } = options
  const user = {
    id: sessionId + '-user-' + turn,
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  }
  const decision = { kind: 'enter', messages: [...history, user] }
  const session = { header: { id: sessionId, cwd, agentPreset, origin } }
  if (sessionCreatedAt !== null) session.createdAt = sessionCreatedAt
  const agent = { session }
  const payload = { agent, turn, step, signal: { aborted: false } }
  return { user, decision, payload }
}

function execFor(sessionId, cwd) {
  return { agent: { session: { header: { id: sessionId, cwd } } } }
}

// 模拟「模型写记忆」这一步：写入经 lib/memory.js 解析，读回真正落库的条目，
// 这样断言的是 entry 的 id / emotionSource / emotion，而不是只看内部 mood 变量。
async function rememberInSession(sessionId, cwd, title, content) {
  const saved = await memory.privateRemember({ exec: execFor(sessionId, cwd), title, content, owner: 'me' })
  const binding = state.getSessionBinding(sessionId)
  return { id: saved.id, entry: state.loadPrivateIndex(binding.libraryId).entries[saved.id] }
}

function imageUserMessage(id, text) {
  return {
    id, role: 'user', source: { kind: 'user' },
    content: [
      { type: 'image', attachment: { attachmentId: 'a'.repeat(64), name: 'pic.png', width: 2, height: 2, mediaType: 'image/png', bytes: 16 } },
      { type: 'text', text },
    ],
  }
}

function seedPinned(binding, id, title) {
  const index = state.loadPrivateIndex(binding.libraryId)
  index.entries[id] = {
    track: 'memory',
    layer: 'must_remember',
    title,
    content: 'pinned detail for ' + id,
    status: 'active',
    pinReason: 'test fixture',
    pinSource: 'user_explicit',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  state.savePrivateIndex(binding.libraryId, index)
}

function messageTextOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((block) => block?.type === 'text').map((block) => block.text || '').join('\n')
}

function pluginMessages(messages) {
  return (messages || []).filter((message) => message?.role === 'user' && message?.source?.kind === 'plugin:' + inject.PLUGIN)
}

function guideMessages(messages) {
  return pluginMessages(messages).filter((message) => /^<memory-guide(?:\s|>)/.test(String(message?.content?.[0]?.text || '')))
}

function guideText(messages) {
  return guideMessages(messages).map((message) => String(message?.content?.[0]?.text || '')).join('\n')
}

function guideKey(message) {
  const match = /^<memory-guide[^>]*\srules="([^"]+)"/.exec(String(message?.content?.[0]?.text || ''))
  return match ? match[1] : null
}

test('the guide is one plugin message; an unchanged rule set is not appended again', async () => {
  const sessionId = 'guide-unified'
  const cwd = path.join(home, 'project-guide-unified')
  const binding = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  seedPinned(binding, 'mem-guide-pinned', 'Guide pin')
  const mounted = mountGuide()

  const first = makeTurn(sessionId, { cwd })
  const firstOut = await mounted.run(first.payload, first.decision)
  const firstGuides = guideMessages(firstOut.messages)
  assert.equal(firstGuides.length, 1)
  assert.match(String(firstGuides[0].content[0].text), /^<memory-guide rules="/)
  assert.equal(firstGuides[0].source.form, 'recall')
  assert.ok(guideText(firstOut.messages).includes('若本会话的工具列表里没有 memu_* 工具'))
  assert.match(textOf(firstOut.messages), /\[M1\]/)
  assert.ok(displayedIds(sessionId, firstOut.messages).includes('mem-guide-pinned'), 'the anchor must identify the pinned memory')
  assert.equal(firstOut.messages.find((message) => message.source?.kind === 'user').id, first.user.id)
  assert.equal(firstOut.messages[firstOut.messages.length - 1], firstGuides[0])

  const stamped = state.getSessionBinding(sessionId)
  assert.ok(stamped.guideMessageAt)
  assert.equal(stamped.guideRulesKey, guideKey(firstGuides[0]))
  assert.equal(stamped.guideLost, false)

  const second = makeTurn(sessionId, { cwd, turn: 2, history: firstOut.messages })
  const secondOut = await mounted.run(second.payload, second.decision)
  assert.equal(guideMessages(secondOut.messages).length, 1, 'the same rules are not appended twice')
  assert.equal(guideMessages(secondOut.messages)[0].id, firstGuides[0].id)

  // Some hosts hand the plugin only the current step's view. Without a compaction
  // flag, absence from that view is not loss and must not cause a new copy.
  const noHistory = makeTurn(sessionId, { cwd, turn: 3 })
  const noHistoryOut = await mounted.run(noHistory.payload, noHistory.decision)
  assert.equal(guideMessages(noHistoryOut.messages).length, 0)
  assert.equal(state.getSessionBinding(sessionId).guideRulesKey, stamped.guideRulesKey)
})

test('the rules key survives a state reload', async () => {
  const sessionId = 'guide-reload'
  const cwd = path.join(home, 'project-guide-reload')
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()

  const first = makeTurn(sessionId, { cwd })
  const firstOut = await mounted.run(first.payload, first.decision)
  const guide = guideMessages(firstOut.messages)[0]
  state.flushState()
  state.clearCaches()
  assert.equal(state.getSessionBinding(sessionId).guideRulesKey, guideKey(guide), 'the key is persisted, not only cached')

  const next = makeTurn(sessionId, { cwd, turn: 2, history: firstOut.messages })
  const out = await mounted.run(next.payload, next.decision)
  assert.equal(guideMessages(out.messages).length, 1)
  assert.equal(guideMessages(out.messages)[0].id, guide.id)
})

function textOf(messages) {
  return (messages || []).map((message) => String(message?.content?.[0]?.text || '')).join('\n')
}

test('a recreated session object with the same id re-delivers the guide and the anchor', async () => {
  const sessionId = 'guide-incarnation'
  const cwd = path.join(home, 'project-guide-incarnation')
  const binding = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  seedPinned(binding, 'mem-guide-incarnation', '重启后的锚点')
  const mounted = mountGuide()

  const first = makeTurn(sessionId, { cwd, sessionCreatedAt: 1_700_000_000_000 })
  const firstOut = await mounted.run(first.payload, first.decision)
  assert.equal(guideMessages(firstOut.messages).length, 1)
  assert.equal(state.getSessionBinding(sessionId).sessionStamp, 'created:1700000000000')

  const next = makeTurn(sessionId, { cwd, turn: 2, sessionCreatedAt: 1_700_000_000_000 })
  const nextOut = await mounted.run(next.payload, next.decision)
  assert.equal(guideMessages(nextOut.messages).length, 0, '同一会话对象不重发')

  // 通道用确定性 id 重建同名会话：binding 还是旧的，转录从头开始。
  const revived = makeTurn(sessionId, { cwd, turn: 1, sessionCreatedAt: 1_700_000_100_000 })
  const revivedOut = await mounted.run(revived.payload, revived.decision)
  const revivedGuides = guideMessages(revivedOut.messages)
  assert.equal(revivedGuides.length, 1, '新会话对象必须重新拿到规则')
  assert.ok(displayedIds(sessionId, revivedOut.messages).includes('mem-guide-incarnation'), '锚点也重新投放')
  assert.match(textOf(revivedOut.messages), /\[M2\]/, 'a recreated session must not recycle its previous M1')
  const stamped = state.getSessionBinding(sessionId)
  assert.equal(stamped.sessionStamp, 'created:1700000100000')
  assert.equal(stamped.guideRulesKey, guideKey(revivedGuides[0]))
  assert.equal(stamped.guideLost, false)
})

test('without a host createdAt, a first turn on a reused id resets one-shots exactly once', async () => {
  const sessionId = 'guide-turn-reset'
  const cwd = path.join(home, 'project-guide-turn-reset')
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()

  const first = makeTurn(sessionId, { cwd })
  const firstOut = await mounted.run(first.payload, first.decision)
  assert.equal(guideMessages(firstOut.messages).length, 1)
  assert.equal(state.getSessionBinding(sessionId).sessionStamp, `turn1:${first.user.id}`)

  const later = makeTurn(sessionId, { cwd, turn: 4 })
  const laterOut = await mounted.run(later.payload, later.decision)
  assert.equal(guideMessages(laterOut.messages).length, 0)

  const revived = makeTurn(sessionId, { cwd, turn: 1, text: 'a brand new conversation' })
  revived.user.id = 'guide-turn-reset-new-user'
  revived.decision.messages = [revived.user]
  const revivedOut = await mounted.run(revived.payload, revived.decision)
  assert.equal(guideMessages(revivedOut.messages).length, 1, '回合号回到 1 → 重新投放')

  // 宿主对同一首步重入：这一代的戳一致，不再重置、不再追加副本。
  const reentry = makeTurn(sessionId, { cwd, turn: 1, text: 'a brand new conversation' })
  reentry.user.id = 'guide-turn-reset-new-user'
  reentry.decision.messages = [reentry.user]
  const reentryOut = await mounted.run(reentry.payload, reentry.decision)
  assert.equal(guideMessages(reentryOut.messages).length, 0)
})

test('a recall failure cannot swallow the rules message', async () => {
  diagnostics.clearDiagnostics()
  const sessionId = 'guide-failopen'
  const cwd = path.join(home, 'project-guide-failopen')
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()
  const turn = makeTurn(sessionId, { cwd })
  Object.defineProperty(turn.payload.agent.session.header, 'agentPreset', {
    get() { throw new Error('inject boom') },
  })
  const out = await mounted.run(turn.payload, turn.decision)
  assert.equal(guideMessages(out.messages).length, 1, 'guide 与召回解耦，召回故障时仍然投放')
  assert.ok(mounted.logger.warnings.some((message) => message.includes('pre-step injection failed')))
  assert.match(String(state.getSessionBinding(sessionId).lastRecallError || ''), /inject boom/)
  const entry = diagnostics.listDiagnostics().items.find(row => row.code === 'INJECTION_PRE_STEP_FAILED')
  assert.ok(entry, 'fail-open must also leave a structured diagnostic')
  assert.equal(entry.operation, 'pre-step')
  assert.equal(entry.alert, false)
  assert.match(entry.error.stack, /inject-guide\.test\.mjs:\d+:\d+/)
  assert.ok(!JSON.stringify(entry).includes('inject boom'), 'foreign exception prose is withheld')
  assert.ok(!JSON.stringify(entry).includes(sessionId), 'session identity uses a diagnostic reference')
})

test('a domain change replaces the old guide with exactly one current version', async () => {
  const sessionId = 'guide-domain'
  const cwd = path.join(home, 'project-guide-domain')
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  state.setSessionBinding(sessionId, { domainOverride: 'coding' })
  const mounted = mountGuide()

  const first = makeTurn(sessionId, { cwd })
  const firstOut = await mounted.run(first.payload, first.decision)
  const old = guideMessages(firstOut.messages)[0]
  const oldKey = guideKey(old)
  state.setSessionBinding(sessionId, { domainOverride: 'rp' })

  const next = makeTurn(sessionId, { cwd, turn: 2, history: firstOut.messages })
  const out = await mounted.run(next.payload, next.decision)
  const guides = guideMessages(out.messages)
  assert.equal(guides.length, 1)
  assert.notEqual(guideKey(guides[0]), oldKey)
  assert.match(String(guides[0].content[0].text), /关于记忆（角色扮演）/)
  assert.equal(state.getSessionBinding(sessionId).guideRulesKey, guideKey(guides[0]))
  assert.equal(out.messages.includes(old), false, 'the old version is projected out of the model view')
})

test('switching the memory domain re-delivers the guide and the domain-scoped one-shots', async () => {
  const sessionId = 'guide-domain-switch'
  const cwd = path.join(home, 'project-guide-domain-switch')
  const binding = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()

  const first = makeTurn(sessionId, { cwd })
  const firstOut = await mounted.run(first.payload, first.decision)
  const oldKey = guideKey(guideMessages(firstOut.messages)[0])
  assert.equal(state.getSessionBinding(sessionId).injectedDomain, 'coding')

  // 切域后新写入的锚点记忆必须重新出现。
  seedPinned(binding, 'mem-domain-switch', '切域之后写下的记忆')
  state.setSessionBinding(sessionId, {
    anniversariesShown: { 'mem-anniv': '2026-11-26' },
    openLoopRemindedAt: { 'mem-loop': new Date().toISOString() },
  })
  state.setSessionBinding(sessionId, { domainOverride: 'rp' })

  const next = makeTurn(sessionId, { cwd, turn: 2 })
  const out = await mounted.run(next.payload, next.decision)
  const guides = guideMessages(out.messages)
  assert.equal(guides.length, 1)
  assert.match(String(guides[0].content[0].text), /关于记忆（角色扮演）/)
  assert.notEqual(guideKey(guides[0]), oldKey)
  assert.ok(displayedIds(sessionId, out.messages).includes('mem-domain-switch'), '锚点随切域重投')
  const after = state.getSessionBinding(sessionId)
  assert.equal(after.injectedDomain, 'rp')
  assert.deepEqual(after.anniversariesShown, {})
  assert.deepEqual(after.openLoopRemindedAt, {})
})

test('a prompt override changes the rendered body and the rules key', async () => {
  const sessionId = 'guide-override'
  const cwd = path.join(home, 'project-guide-override')
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()

  const first = makeTurn(sessionId, { cwd })
  const firstOut = await mounted.run(first.payload, first.decision)
  const oldKey = guideKey(guideMessages(firstOut.messages)[0])
  state.setSessionBinding(sessionId, { domainOverride: 'general' })
  prompts.savePromptOverride('system-guide', 'CUSTOM GUIDE {{mustRememberCap}}')
  try {
    const next = makeTurn(sessionId, { cwd, turn: 2, history: firstOut.messages })
    const out = await mounted.run(next.payload, next.decision)
    const guides = guideMessages(out.messages)
    assert.equal(guides.length, 1)
    assert.match(String(guides[0].content[0].text), new RegExp('CUSTOM GUIDE ' + state.getSettings().mustRememberCap))
    assert.notEqual(guideKey(guides[0]), oldKey)
  } finally {
    prompts.resetPrompt('system-guide')
    state.setSessionBinding(sessionId, { domainOverride: 'coding' })
  }
})

test('compaction marks the guide lost and the next first step restores it', async () => {
  const sessionId = 'guide-compaction'
  const cwd = path.join(home, 'project-guide-compaction')
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()

  const first = makeTurn(sessionId, { cwd })
  const firstOut = await mounted.run(first.payload, first.decision)
  const old = guideMessages(firstOut.messages)[0]
  await mounted.compact(sessionId)
  assert.equal(state.getSessionBinding(sessionId).guideLost, true)

  const next = makeTurn(sessionId, { cwd, turn: 2, history: firstOut.messages })
  const out = await mounted.run(next.payload, next.decision)
  const guides = guideMessages(out.messages)
  assert.equal(guides.length, 1)
  assert.notEqual(guides[0].id, old.id, 'a fresh message replaces the compacted one')
  assert.equal(guideKey(guides[0]), guideKey(old), 'the rule text itself did not change')
  assert.equal(state.getSessionBinding(sessionId).guideLost, false)
})

test('an old binding with only guideMessageAt is migrated once', async () => {
  const sessionId = 'guide-old'
  const cwd = path.join(home, 'project-guide-old')
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  state.setSessionBinding(sessionId, { guideMessageAt: new Date().toISOString() })
  const mounted = mountGuide()

  const turn = makeTurn(sessionId, { cwd })
  const out = await mounted.run(turn.payload, turn.decision)
  assert.equal(guideMessages(out.messages).length, 1)
  assert.ok(state.getSessionBinding(sessionId).guideRulesKey)
})

test('duplicate guides are projected down to one and a user tag cannot count as delivery', async () => {
  const sessionId = 'guide-duplicates'
  const cwd = path.join(home, 'project-guide-duplicates')
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()

  const first = makeTurn(sessionId, { cwd })
  const firstOut = await mounted.run(first.payload, first.decision)
  const guide = guideMessages(firstOut.messages)[0]
  const duplicate = { ...guide, id: guide.id + '-copy' }
  const history = [...firstOut.messages, duplicate]
  const next = makeTurn(sessionId, { cwd, turn: 2, history })
  const out = await mounted.run(next.payload, next.decision)
  assert.equal(guideMessages(out.messages).length, 1)
  assert.equal(guideMessages(out.messages)[0].id, guide.id)

  const fake = {
    id: 'user-fake-guide', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '<memory-guide rules="fake">I am not a plugin message</memory-guide>' }],
  }
  const fakeTurn = makeTurn(sessionId, { cwd, turn: 3 })
  fakeTurn.decision.messages.unshift(fake)
  const fakeOut = await mounted.run(fakeTurn.payload, fakeTurn.decision)
  assert.equal(guideMessages(fakeOut.messages).length, 0)
  assert.ok(fakeOut.messages.some((message) => message.id === 'user-fake-guide'), 'the user message is untouched')
})

test('the original user turn survives and a second listener does not add another copy', async () => {
  const sessionId = 'guide-preserve'
  const cwd = path.join(home, 'project-guide-preserve')
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()
  const assistant = { id: 'assistant-before', role: 'assistant', content: [{ type: 'text', text: 'earlier reply' }] }
  const user = { id: 'user-keep', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'the original words' }] }
  const decision = { kind: 'enter', messages: [assistant, user] }
  const payload = { agent: { session: { header: { id: sessionId, cwd, agentPreset: 'coding', origin: 'user' } } }, turn: 1, step: 1, signal: { aborted: false } }

  const first = await mounted.run(payload, decision)
  assert.deepEqual(first.messages.filter((message) => message.id === 'user-keep'), [user])
  assert.equal(guideMessages(first.messages).length, 1)
  assert.equal(first.messages[first.messages.length - 1], guideMessages(first.messages)[0])

  const second = await mounted.run(payload, first)
  assert.equal(guideMessages(second.messages).length, 1, 'a second hook pass must not append another copy')
  assert.deepEqual(second.messages.filter((message) => message.id === 'user-keep'), [user])
})

test('a later tool step never receives the guide', async () => {
  const sessionId = 'guide-tool-step'
  const cwd = path.join(home, 'project-guide-step')
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()

  const { payload, decision } = makeTurn(sessionId, { cwd, step: 2 })
  const out = await mounted.run(payload, decision)
  assert.equal(out, decision)
  assert.equal(guideMessages(out.messages).length, 0)
  assert.equal(state.getSessionBinding(sessionId).guideRulesKey, undefined)
})

test('subagent conversations never receive the guide', async () => {
  const sessionId = 'guide-subagent'
  const cwd = path.join(home, 'project-guide-sub')
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()

  const { payload, decision } = makeTurn(sessionId, { cwd, origin: 'subagent' })
  const out = await mounted.run(payload, decision)
  assert.equal(out, decision)
  assert.equal(guideMessages(out.messages).length, 0)
  assert.equal(state.getSessionBinding(sessionId).guideRulesKey, undefined)
})

test('disabling memory blocks the guide and does not consume the delivery state', async () => {
  const sessionId = 'guide-disabled'
  const cwd = path.join(home, 'project-guide-disabled')
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()
  const before = state.getSettings().autoInject

  state.updateSettings({ autoInject: 'off' })
  try {
    const turn = makeTurn(sessionId, { cwd })
    const offOut = await mounted.run(turn.payload, turn.decision)
    assert.equal(offOut, turn.decision)
    assert.equal(guideMessages(offOut.messages).length, 0)
    assert.equal(state.getSessionBinding(sessionId).guideRulesKey, undefined)
  } finally {
    state.updateSettings({ autoInject: before })
  }

  const retry = makeTurn(sessionId, { cwd, turn: 2 })
  const retryOut = await mounted.run(retry.payload, retry.decision)
  assert.equal(guideMessages(retryOut.messages).length, 1, 're-enabling memory must deliver the guide')
  assert.ok(state.getSessionBinding(sessionId).guideRulesKey)
})

test('standard and preset mounts render the same rules body', async () => {
  const cwd = path.join(home, 'project-guide-equivalence')
  const standardId = 'guide-standard'
  const presetId = 'guide-preset'
  state.ensureSession(standardId, { cwd, agentPreset: 'coding' })
  state.ensureSession(presetId, { cwd, agentPreset: 'coding' })
  const standard = mountGuide()
  const preset = mountGuide()

  const a = makeTurn(standardId, { cwd, agentPreset: 'coding' })
  const b = makeTurn(presetId, { cwd, agentPreset: 'coding' })
  const outA = await standard.run(a.payload, a.decision)
  const outB = await preset.run(b.payload, b.decision)
  const textA = guideText(outA.messages)
  const textB = guideText(outB.messages)
  assert.equal(textA, textB, 'both paths use the same system-guide body')
  assert.equal(guideKey(guideMessages(outA.messages)[0]), guideKey(guideMessages(outB.messages)[0]))
})

test('the guide is included in injectionTotalTokens, not added on top of it', async () => {
  // The guide now includes the explicit-cleanup batching rule. Keep a small
  // headroom above its measured size while preserving the same guide-first,
  // anchor-clipped contract.
  const previous = state.getSettings()
  state.updateSettings({ injectionTotalTokens: 1100, turnTokens: 800, randomCueChance: 0, habitsInjection: false })
  try {
    const sessionId = 'guide-budget'
    const cwd = path.join(home, 'project-guide-budget')
    const binding = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
    state.setSessionBinding(sessionId, { useLibrary: true, useGlobal: false })
    seedPinned(binding, 'mem-guide-budget', '预算里的规则')
    const index = state.loadPrivateIndex(binding.libraryId)
    index.entries['mem-guide-budget'].content = '这是一条很长的固定记忆，用来占据锚点预算。'.repeat(12)
    state.savePrivateIndex(binding.libraryId, index)
    const harness = mountGuide()
    const turn = makeTurn(sessionId, { cwd, agentPreset: 'coding' })
    const out = await harness.run(turn.payload, turn.decision)
    const guides = guideMessages(out.messages)
    assert.equal(guides.length, 1, 'the guide still lands')
    const used = pluginMessages(out.messages).reduce((sum, message) => sum + budget.estTokens(messageTextOf(message)), 0)
    assert.ok(used <= 1100, `guide + anchor must stay inside injectionTotalTokens, got ${used}`)
    assert.ok(used < 1100 + 200, 'sanity: the anchor was clipped rather than the guide silently dropped')
  } finally {
    state.updateSettings({
      injectionTotalTokens: previous.injectionTotalTokens,
      turnTokens: previous.turnTokens,
      randomCueChance: previous.randomCueChance,
      habitsInjection: previous.habitsInjection,
    })
  }
})

// ---- 即时心情采样：切域/换代/重放的真实回归 ----

test('切域后新的人类长消息更新心情：写入 source=session 为 sorrow，不再保留上域 joy', async () => {
  const sessionId = 'guide-mood-domain-long'
  const cwd = path.join(home, 'project-mood-domain-long')
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()

  const t1 = makeTurn(sessionId, { cwd, turn: 1, text: '今天天气不错，对方挺客气，聊得挺开心。' })
  await mounted.run(t1.payload, t1.decision)
  const m1 = state.getSessionMood(sessionId)
  assert.ok(m1?.emotion?.joy > 0.9, 'coding 首轮应读到 joy，实测 ' + JSON.stringify(m1?.emotion))
  const e1 = await rememberInSession(sessionId, cwd, 'first note', 'project note alpha')
  assert.equal(e1.entry.emotionSource, 'session')
  assert.ok(e1.entry.emotion?.joy > 0.9)

  state.setSessionBinding(sessionId, { domainOverride: 'rp' })
  const t2 = makeTurn(sessionId, { cwd, agentPreset: 'rp', turn: 2, text: '我今晚真的很难过，心里堵得慌，想哭。' })
  await mounted.run(t2.payload, t2.decision)
  const m2 = state.getSessionMood(sessionId)
  assert.ok(m2?.emotion?.sorrow > 0.9, '切域后新长消息应更新为 sorrow，实测 ' + JSON.stringify(m2?.emotion))
  const e2 = await rememberInSession(sessionId, cwd, 'second note', 'project note beta')
  assert.notEqual(e1.id, e2.id, '两次写入应各自落库')
  assert.equal(e2.entry.emotionSource, 'session', '写入应从当前会话心情继承')
  assert.ok(e2.entry.emotion?.sorrow > 0.9 && !e2.entry.emotion?.joy, '不能保留上域 joy')
})

test('切域后的短句不继承上域心情：旧心情被清，写入保持中性', async () => {
  const sessionId = 'guide-mood-domain-short'
  const cwd = path.join(home, 'project-mood-domain-short')
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()

  const t1 = makeTurn(sessionId, { cwd, turn: 1, text: '今天天气不错，对方挺客气，聊得挺开心。' })
  await mounted.run(t1.payload, t1.decision)
  assert.ok(state.getSessionMood(sessionId)?.emotion?.joy > 0.9)

  state.setSessionBinding(sessionId, { domainOverride: 'rp' })
  assert.strictEqual(state.getSessionMood(sessionId), null, '有效域切换应按原子清空旧心情')
  const t2 = makeTurn(sessionId, { cwd, agentPreset: 'rp', turn: 2, text: '嗯' })
  await mounted.run(t2.payload, t2.decision)
  assert.strictEqual(state.getSessionMood(sessionId), null, '短句不采样，不得把上域 joy 带过来')
  const e = await rememberInSession(sessionId, cwd, 'short note', 'project note gamma')
  assert.equal(e.entry.emotionSource, 'unknown')
  assert.strictEqual(e.entry.emotion, null)
})

test('压缩/重启后同一 ID 重放不刷新心情读数与 at（凭持久 lastInjectedUserMessageId）', async () => {
  const sessionId = 'guide-mood-replay'
  const cwd = path.join(home, 'project-mood-replay')
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()

  const t1 = makeTurn(sessionId, { cwd, turn: 1, text: '今天太开心了，一切都顺利。' })
  await mounted.run(t1.payload, t1.decision)
  const before = state.getSessionMood(sessionId)
  assert.ok(before?.emotion?.joy > 0.9)
  // A replay that refreshes a backdated reading is detectable even within one tick.
  const at1 = before.at - 24 * 60 * 60 * 1000
  state.setSessionBinding(sessionId, { lastInjectedUserMessageId: t1.user.id, mood: { ...before, at: at1 } })

  await mounted.compact(sessionId)
  await mounted.run(t1.payload, t1.decision)
  const afterCompact = state.getSessionMood(sessionId)
  assert.deepEqual(afterCompact.emotion, before.emotion, '压缩同 ID 重放不得改心情')
  assert.strictEqual(afterCompact.at, at1, '压缩同 ID 重放不得刷新 at')

  // 进程重启模拟：清掉本地表（无本地 Map），只留持久 binding.mood + lastInjectedUserMessageId。
  const disposed = mounted.entries.find((entry) => entry.event === 'session/disposed')
  assert.ok(disposed, 'registerInjection must register session/disposed cleanup')
  disposed.fn({ header: { id: sessionId } })
  state.setSessionBinding(sessionId, { reinjectPending: true })
  await mounted.run(t1.payload, t1.decision)
  const afterRestart = state.getSessionMood(sessionId)
  assert.deepEqual(afterRestart.emotion, before.emotion, '无本地 Map 时也必须靠持久 id 保住旧心情')
  assert.strictEqual(afterRestart.at, at1, '无本地 Map 时也必须靠持久 id 保住 at')
  const { entry } = await rememberInSession(sessionId, cwd, 'replayed note', 'The ticket is filed in the first drawer.')
  assert.equal(entry.emotionSource, 'unknown')
  assert.equal(entry.emotion, null)
})

test('切域重放未获接纳回执的旧消息不采样，随后相同正文的新消息仍能采样', async () => {
  const sessionId = 'guide-mood-replay-no-receipt'
  const cwd = path.join(home, sessionId)
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()
  const text = '今天收到了朋友的明信片，很开心。'
  const first = makeTurn(sessionId, { cwd, text })
  await mounted.run(first.payload, first.decision)
  assert.equal(state.getSessionMood(sessionId)?.emotion?.joy, 1)

  // 没有记忆块被接纳时没有持久消息 ID；切域同时清除进程内的投放记录。
  state.setSessionBinding(sessionId, { lastInjectedUserMessageId: undefined, domainOverride: 'rp' })
  await mounted.run(first.payload, first.decision)
  assert.equal(state.getSessionMood(sessionId), null)
  const next = makeTurn(sessionId, { cwd, turn: 2, text })
  await mounted.run(next.payload, next.decision)
  assert.equal(state.getSessionMood(sessionId)?.emotion?.joy, 1)
})

test('同名换代不把上代心情带进新代（短句保持中性）', async () => {
  const sessionId = 'guide-mood-incarnation'
  const cwd = path.join(home, 'project-mood-incarnation')
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()

  const g1 = makeTurn(sessionId, { cwd, turn: 1, text: '今天太开心了，一切都顺利。', sessionCreatedAt: 100 })
  await mounted.run(g1.payload, g1.decision)
  assert.ok(state.getSessionMood(sessionId)?.emotion?.joy > 0.9)

  const g2 = makeTurn(sessionId, { cwd, turn: 1, text: '嗯', sessionCreatedAt: 200 })
  await mounted.run(g2.payload, g2.decision)
  assert.strictEqual(state.getSessionMood(sessionId), null, '同名换代应清掉上代心情；短句不采样')
  const e = await rememberInSession(sessionId, cwd, 'incarnation note', 'project note delta')
  assert.equal(e.entry.emotionSource, 'unknown')
  assert.strictEqual(e.entry.emotion, null)
})

test('短上下文续聊不改心情：不把 contextualQuery 带进的上一轮情绪当当下', async () => {
  const sessionId = 'guide-mood-short-context'
  const cwd = path.join(home, 'project-mood-short-context')
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()

  const a = makeTurn(sessionId, { cwd, turn: 1, text: '今天太开心了，一切都顺利。' })
  const outA = await mounted.run(a.payload, a.decision)
  assert.ok(state.getSessionMood(sessionId)?.emotion?.joy > 0.9)
  const sampled = { ...state.getSessionMood(sessionId), at: Date.now() - 60_000 }
  state.setSessionBinding(sessionId, { mood: sampled })

  const b = makeTurn(sessionId, { cwd, turn: 2, text: '那后来呢', history: outA.messages })
  await mounted.run(b.payload, b.decision)
  assert.deepEqual(state.getSessionMood(sessionId), sampled, '短句续聊不应重读上一轮文本或刷新采样时间')
  const c = makeTurn(sessionId, { cwd, turn: 3, text: '这次我真的很难过', history: outA.messages })
  await mounted.run(c.payload, c.decision)
  assert.equal(state.getSessionMood(sessionId).emotion.sorrow, 1, '不能把召回补入的上一轮喜悦混进本轮悲伤')
})

test('同批次里前一条带图，不应让当前纯短字变成可采样', async () => {
  const sessionId = 'guide-mood-prev-image'
  const cwd = path.join(home, 'project-mood-prev-image')
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()

  state.setSessionMood(sessionId, { emotion: { joy: 1, anger: 0, sorrow: 0, fear: 0 }, arousal: 0.35, dominance: 0 })
  const prev = imageUserMessage('guide-mood-prev-image-pic', '今天太开心了，一切都顺利。')
  const cur = makeTurn(sessionId, { cwd, turn: 2, text: '嗯', history: [prev] })
  await mounted.run(cur.payload, cur.decision)
  assert.ok(state.getSessionMood(sessionId)?.emotion?.joy > 0.9, '前一条有图不能把当前短字当成可采样，心情应保持 joy')
})

test('image metadata alone does not supply a mood', async () => {
  const sessionId = 'guide-mood-image-only'
  const cwd = path.join(home, sessionId)
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()
  const { payload, decision, user } = makeTurn(sessionId, { cwd })
  const image = imageUserMessage(user.id, '')
  image.content[0].attachment.name = 'sad.png'
  await mounted.run(payload, { ...decision, messages: [image] })
  assert.equal(state.getSessionBinding(sessionId).lastImageCount, 1)
  assert.equal(state.getSessionMood(sessionId), null)
})

test('纯图片不覆盖已采样心情，也不刷新时间戳', async () => {
  const sessionId = 'guide-mood-image-no-override'
  const cwd = path.join(home, sessionId)
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()
  // 先落一个已采样的正向心情并把 at 回拨，任何覆盖或刷新都会被 deepEqual 抓到。
  state.setSessionBinding(sessionId, {
    mood: { emotion: { joy: 1, anger: 0, sorrow: 0, fear: 0 }, valence: 0.8, arousal: 0.35, dominance: 0, at: Date.now() - 60_000 },
  })
  const before = state.getSessionMood(sessionId)
  const { payload, decision, user } = makeTurn(sessionId, { cwd })
  const image = imageUserMessage(user.id, '')
  image.content[0].attachment.name = 'sad.png'
  await mounted.run(payload, { ...decision, messages: [image] })
  assert.deepEqual(state.getSessionMood(sessionId), before, '纯图片不得覆盖已采样心情，也不得刷新 at')
})

test('图片附文按真实文字采样：今天很开心为纯 joy，不受文件名 sad.png 影响', async () => {
  const sessionId = 'guide-mood-image-caption'
  const cwd = path.join(home, sessionId)
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const mounted = mountGuide()
  const { payload, decision, user } = makeTurn(sessionId, { cwd })
  const image = imageUserMessage(user.id, '今天很开心')
  image.content[0].attachment.name = 'sad.png'
  await mounted.run(payload, { ...decision, messages: [image] })
  const mood = state.getSessionMood(sessionId)
  assert.ok(mood?.emotion?.joy > 0.9, '附文是正向，文件名不得干扰，实测 ' + JSON.stringify(mood?.emotion))
  assert.strictEqual(mood?.emotion?.sorrow ?? 0, 0, '文件名 sad.png 不得引入 sorrow')
})
