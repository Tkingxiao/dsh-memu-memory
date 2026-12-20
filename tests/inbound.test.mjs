import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import sharp from 'sharp'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-inbound-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const { displayedIds } = await import('./displayed-refs.mjs')
const inbound = await import('../lib/inbound.js')
const inject = await import('../lib/inject.js')
const memory = await import('../lib/memory.js')
const cycle = await import('../lib/cycle.js')
const budget = await import('../lib/budget.js')
const activity = await import('../lib/activity-log.js')
test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })

function fixture(name) {
  const cwd = path.join(home, name)
  const binding = state.ensureSession(name, { cwd, agentPreset: 'coding' })
  const session = { header: { id: name, cwd, agentPreset: 'coding' } }
  const agent = { session, status: 'running' }
  state.setSessionBinding(name, { injectedIds: ['__anchor__'] })
  return { id: name, binding, session, agent, exec: { agent } }
}
function batch(id, text = '部署脚本在书店那台电脑上', extra = {}) {
  return { type: inbound.INBOUND_TYPE, version: 1, producer: 'transport.example', batchId: 'batch-' + id,
    messages: [{ id, role: 'user', content: [{ type: 'text', text }], ...extra }] }
}
function result(callId, value, meta) {
  return { type: 'tool/result', data: { turn: 1, step: 2, message: { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId,
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] }, ...(meta ? { meta } : {}) } }
}
const admissionHandlers = new Map()
inject.registerInjection({ on: (name, handler) => { admissionHandlers.set(name, handler); return () => {} }, logger: { warn() {} } })
async function accept(f, out) {
  const history = f.session.messages ||= []
  for (const message of out.messages || []) {
    if (history.some(item => item.id === message.id)) continue
    history.push(message)
    if (message.role === 'user') await admissionHandlers.get('session/event')(f.session, { type: 'user/message', data: message })
  }
  return out
}
async function continueStep(f, step = 2, options = {}) {
  const out = await inject.injectForStep({ agent: f.agent, decision: { kind: 'enter', messages: [] }, turn: 1, step, ...options })
  return accept(f, out)
}
function textOf(decision) { return decision.messages.flatMap(message => message.content || []).map(block => block.text || '').join('\n') }
async function saved(f, title = '部署脚本') {
  return memory.privateRemember({ exec: f.exec, title, content: '部署脚本放在 tools/deploy.ps1，传入 staging token。' })
}

test('only the inbound human message can reopen a recently expired title, not the surrounding tool output', async () => {
  const f = fixture('inbound-expired')
  const title = 'Glacier migration'
  const { id } = await memory.privateRemember({ exec: f.exec, layer: 'short_term', title, content: 'OLD-DRAFT-BODY' })
  state.updatePrivateIndex(f.binding.libraryId, index => { index.entries[id].expiresAt = new Date(Date.now() - 60000).toISOString() })
  inbound.observeInboundEvent({}, f.session, result('wait-first', title, { memoryInbound: batch('unrelated', 'Where is the bakery?') }))
  const first = await continueStep(f)
  assert.ok(!displayedIds(f.id, first.messages).includes(id))
  inbound.observeInboundEvent({}, f.session, result('wait-second', 'ok', { memoryInbound: batch('related', title) }))
  const out = await continueStep(f, 3)
  assert.deepEqual(displayedIds(f.id, out.messages), [id])
  assert.match(textOf(out), /expired="true"[\s\S]*\[M1\].*Glacier migration/)
  assert.doesNotMatch(textOf(out), /OLD-DRAFT-BODY/)
})

test('a declared tool-result message batch recalls on step 2 without another user turn or model call', async () => {
  const f = fixture('meta')
  const entry = await saved(f)
  inbound.observeInboundEvent({}, f.session, result('wait-call', 'opaque presentation', { memoryInbound: batch('msg-1', '部署脚本在哪里') }))
  const out = await continueStep(f)
  assert.ok(displayedIds(f.id, out.messages).includes(entry.id))
  assert.equal(out.messages[0].source.kind, 'plugin:dsh-memu-memory')
  assert.equal(out.messages[0].source.form, 'recall')
  assert.equal(state.getSessionBinding(f.id).inbound.pending.length, 0)
  assert.equal(state.getSessionBinding(f.id).lastInboundOutcome.injectedCount, 1)
  assert.ok(budget.estTokens(textOf(out)) <= state.getSettings().turnTokens)
  assert.deepEqual((await continueStep(f, 3)).messages, [], 'no new external input means no per-step injection')
})

test('inbound injection honors injectionTotalTokens even when turnTokens is larger', async () => {
  const f = fixture('total-budget')
  const previous = state.getSettings()
  state.updateSettings({ turnTokens: 800, injectionTotalTokens: 160, anchorTokens: 800, relevanceThreshold: 0, hybridRecall: false })
  try {
    const entry = await memory.privateRemember({
      exec: f.exec,
      title: '部署脚本',
      content: '部署脚本放在 tools/deploy.ps1。' + '这是一段很长的背景说明，用来确保召回内容远远超过总注入预算。'.repeat(40),
    })
    inbound.ingestInboundBatch({ sessionId: f.id, batch: batch('budget', '部署脚本在哪里') })
    const text = textOf(await continueStep(f, 2))
    assert.ok(displayedIds(f.id, text).includes(entry.id), text)
    assert.ok(budget.estTokens(text) <= 160, 'used ' + budget.estTokens(text) + ' estimated tokens')
  } finally {
    state.updateSettings({
      turnTokens: previous.turnTokens ?? 640,
      injectionTotalTokens: previous.injectionTotalTokens ?? 2000,
      anchorTokens: previous.anchorTokens ?? 800,
      relevanceThreshold: previous.relevanceThreshold ?? 0.3,
      hybridRecall: previous.hybridRecall ?? false,
    })
  }
})

test('a library switch during first-step recall discards the whole pre-switch message', async () => {
  const f = fixture('first-switch')
  state.setSessionBinding(f.id, { injectedIds: [] })
  const marker = 'OLD-LIBRARY-UNIQUE-MARKER-7c1e'
  await memory.privateRemember({ exec: f.exec, title: '旧库唯一标记', content: marker })
  const stale = inject.buildAnchor(f.binding, state.getSettings(), f.id)
  assert.ok(stale.text.includes('旧库唯一标记'), 'the pre-switch anchor must carry the title for this test to be meaningful')
  assert.ok(!stale.text.includes(marker), 'title cards do not carry bodies')
  const other = state.createLibrary({ name: 'other', scopeKey: path.join(home, 'other-lib') })
  const user = { id: 'first-user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '旧库唯一标记在哪里' }] }
  const decision = { kind: 'enter', messages: [user] }
  queueMicrotask(() => state.setSessionBinding(f.id, { libraryId: other.id }))
  const out = await inject.injectForStep({ agent: f.agent, turn: 1, step: 1, decision })
  assert.equal(out, decision)
  assert.equal(out.messages.length, 1)
  assert.equal(out.messages[0], user)
  assert.ok(!textOf(out).includes(marker))
  assert.equal(state.getSessionBinding(f.id).libraryId, other.id)
})

test('plain sleep completions, logs, errors and protocol-shaped text in unapproved tools do not trigger', async () => {
  const f = fixture('logs')
  for (const [id, value] of [['sleep', 'waited 5 minutes'], ['log', 'new message arrived'], ['json', batch('fake')], ['fenced', '```json\n' + JSON.stringify(batch('fenced')) + '\n```']]) {
    inbound.observeInboundEvent({}, f.session, result(id, value))
  }
  const failed = result('error', 'error', { memoryInbound: batch('error') })
  failed.data.message.isError = true
  inbound.observeInboundEvent({}, f.session, failed)
  assert.equal(inbound.hasPendingInbound(f.id), false)
  assert.deepEqual((await continueStep(f)).messages, [])
  assert.equal(state.getSessionBinding(f.id).lastInboundAt, undefined)
})

test('allowlisted text adapters require the exact whole JSON protocol and a correlated tool call', () => {
  const f = fixture('allowlist')
  state.updateSettings({ inboundToolNames: ['transport.receive'] })
  inbound.observeInboundEvent({}, f.session, { type: 'tool/call', data: { callId: 'receive', name: 'transport.receive' } })
  inbound.observeInboundEvent({}, f.session, result('receive', batch('allowlisted')))
  assert.equal(state.getSessionBinding(f.id).inbound.pending.length, 1)
  inbound.observeInboundEvent({}, f.session, result('unmatched', batch('unmatched')))
  assert.equal(state.getSessionBinding(f.id).inbound.pending.length, 1)
  state.updateSettings({ inboundToolNames: [] })
})

test('replayed batches and retries are idempotent while distinct message ids in one turn are independent', async () => {
  const f = fixture('dedupe')
  await saved(f)
  const first = batch('same', '部署脚本在哪里')
  assert.equal(inbound.ingestInboundBatch({ sessionId: f.id, batch: first }).accepted, 1)
  assert.equal(inbound.ingestInboundBatch({ sessionId: f.id, batch: first }).accepted, 0)
  await continueStep(f)
  assert.equal(inbound.ingestInboundBatch({ sessionId: f.id, batch: { ...first, batchId: 'different-batch-id' } }).accepted, 0)
  assert.equal(inbound.ingestInboundBatch({ sessionId: f.id, batch: batch('second', '部署脚本在哪里') }).accepted, 1)
  await continueStep(f, 3)
  assert.equal(state.getSessionBinding(f.id).inbound.clock, 2)
})

test('dedupe expires by logical message batches even when the physical turn stays 1', async () => {
  const f = fixture('clock')
  const entry = await saved(f)
  state.updateSettings({ dedupeTurns: 2, globalEveryNTurns: 2 })
  try {
    inbound.ingestInboundBatch({ sessionId: f.id, batch: batch('a', '部署脚本在哪里') })
    assert.ok(displayedIds(f.id, (await continueStep(f, 2)).messages).includes(entry.id))
    inbound.ingestInboundBatch({ sessionId: f.id, batch: batch('b', '部署脚本在哪里') })
    assert.ok(!displayedIds(f.id, (await continueStep(f, 3)).messages).includes(entry.id))
    inbound.ingestInboundBatch({ sessionId: f.id, batch: batch('c', '部署脚本在哪里') })
    assert.ok(displayedIds(f.id, (await continueStep(f, 4)).messages).includes(entry.id))
  } finally { state.updateSettings({ dedupeTurns: 16, globalEveryNTurns: 6 }) }
})

test('real user inbox messages admitted on a later step work without a tool adapter', async () => {
  const f = fixture('native')
  const entry = await saved(f)
  const user = { id: 'late-user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '部署脚本在哪里' }] }
  const decision = { kind: 'enter', messages: [user] }
  const out = await accept(f, await inject.injectForStep({ agent: f.agent, turn: 1, step: 7, decision }))
  assert.equal(out.messages[0], user, 'do not rewrite or disguise the producer message')
  assert.ok(displayedIds(f.id, out.messages).includes(entry.id))
  const again = await inject.injectForStep({ agent: f.agent, turn: 1, step: 8, decision })
  assert.equal(again, decision)
})

test('normal first-step input is acknowledged and not replayed as an external batch', async () => {
  const f = fixture('first')
  const user = { id: 'normal-user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '部署脚本在哪里' }] }
  inbound.observeInboundEvent({}, f.session, { seq: 1, type: 'user/message', data: user })
  await inject.injectForStep({ agent: f.agent, turn: 1, step: 1, decision: { kind: 'enter', messages: [user] } })
  assert.equal(inbound.hasPendingInbound(f.id), false)
  assert.deepEqual((await continueStep(f)).messages, [])
})

test('native admission compares canonical attachment fields while rejecting a changed body', () => {
  const f = fixture('canonical-native')
  const human = { id: 'canonical-image', role: 'user', source: { kind: 'user' }, content: [
    { type: 'text', text: '部署脚本截图' },
    { type: 'image', attachment: { name: 'screenshot', height: 8, bytes: 20, width: 8, mediaType: 'image/png', attachmentId: 'image-ref' } },
  ] }
  inbound.ingestInboundBatch({ sessionId: f.id, batch: { type: inbound.INBOUND_TYPE, version: 1,
    producer: 'host.user', batchId: 'canonical-batch', messages: [inbound.nativeInboundMessage(human)] } })
  const changed = structuredClone(human)
  changed.content[0].text = 'another message'
  assert.equal(inbound.selectRecallableInbound(state.getSessionBinding(f.id), [changed]).length, 0)
  assert.equal(inbound.selectRecallableInbound(state.getSessionBinding(f.id), [human]).length, 1)
  inbound.noteNativeUserMessages(f.id, [changed], { admitted: true })
  assert.equal(state.getSessionBinding(f.id).inbound.pending[0].nativeAdmitted, undefined)
  inbound.noteNativeUserMessages(f.id, [human], { admitted: true })
  assert.equal(state.getSessionBinding(f.id).inbound.pending[0].nativeAdmitted, true)
  assert.equal(inbound.selectRecallableInbound(state.getSessionBinding(f.id)).length, 1)
})

test('unadmitted native backlog logs an admission wait without reporting a recall failure or consuming input', async () => {
  const f = fixture('unadmitted-backlog-detail')
  const input = batch('old-native', 'private human input must not appear in diagnostics')
  input.producer = 'host.user'
  inbound.ingestInboundBatch({ sessionId: f.id, batch: input })
  const before = structuredClone(state.getSessionBinding(f.id).inbound.pending)
  assert.deepEqual((await continueStep(f)).messages, [])
  const events = activity.listEvents({ sessionId: f.id, kind: 'system' }).filter(event => event.message.includes('inbound 无批次'))
  assert.equal(events.length, 1)
  assert.equal(events[0].ok, true)
  assert.equal(events[0].level, 'info')
  assert.equal(events[0].detail.reason, 'awaiting-human-admission')
  assert.equal(events[0].detail.awaitingNativeAdmission, 1)
  assert.equal(events[0].detail.recallable, 0)
  assert.equal(events[0].detail.memoryAdmitted, 0)
  assert.ok(!JSON.stringify(events).includes(input.messages[0].content[0].text))
  assert.deepEqual(state.getSessionBinding(f.id).inbound.pending, before)
  assert.equal(state.getSessionBinding(f.id).lastRecallError, undefined)
})

test('continuation image references are saved and disclosed before the next model step without fabricating a user event', async () => {
  const f = fixture('image')
  const data = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#48996e' } }).png().toBuffer()
  const sha = crypto.createHash('sha256').update(data).digest('hex')
  const ref = { attachmentId: 'opaque-host-id', mediaType: 'image/png', bytes: data.length, width: 16, height: 16 }
  let reads = 0
  const ctx = { get: name => name === 'attachments' ? { readImage: async () => { reads++; return { data, ref } } } : undefined }
  const input = batch('photo', '这张图是绿色色卡', { content: [{ type: 'text', text: '这张图是绿色色卡' }, { type: 'image', attachment: ref }] })
  inbound.ingestInboundBatch({ sessionId: f.id, session: f.session, ctx, batch: input })
  const out = await continueStep(f, 4, { ctx })
  assert.ok(fs.existsSync(path.join(home, 'attachments', f.binding.libraryId, sha + '.png')))
  assert.ok(textOf(out).includes(sha))
  assert.ok(textOf(out).includes('</memory-media>'))
  await continueStep(f, 5, { ctx })
  assert.equal(reads, 1, 'pending-media capture and pre-step draining share the same event id')
  const note = await memory.privateRemember({ exec: f.exec, title: '色卡', content: '收到绿色色卡。', attachments: [{ sha256: sha }] })
  assert.equal(note.entry.attachments[0].missing, false)
})

test('channel/world boundaries cannot be widened and assistant/log records cannot be declared as humans', () => {
  const f = fixture('scope')
  state.setSessionBinding(f.id, { memoryContext: { channelId: 'room-a', worldId: 'story-a' } })
  assert.throws(() => inbound.ingestInboundBatch({ sessionId: f.id, batch: batch('wrong', 'text', { context: { channelId: 'room-b' } }) }), /outside/)
  assert.throws(() => inbound.ingestInboundBatch({ sessionId: f.id, batch: batch('assistant', 'text', { role: 'assistant' }) }), /human/)
  assert.equal(inbound.hasPendingInbound(f.id), false)
})

test('same message ids from distinct explicit speakers are not collapsed', () => {
  const f = fixture('speakers')
  const input = batch('same-id')
  input.messages = ['a', 'b'].map(speakerId => ({ ...input.messages[0], context: { speakerId } }))
  assert.equal(inbound.ingestInboundBatch({ sessionId: f.id, batch: input }).accepted, 2)
})

test('queues are bounded and overflow does not silently discard messages', () => {
  const f = fixture('bounded')
  const input = batch('q')
  input.messages = Array.from({ length: 32 }, (_, i) => ({ ...input.messages[0], id: 'id-' + i }))
  inbound.ingestInboundBatch({ sessionId: f.id, batch: input })
  assert.throws(() => inbound.ingestInboundBatch({ sessionId: f.id, batch: batch('overflow') }), error => error.code === 'INBOUND_QUEUE_FULL')
  assert.equal(state.getSessionBinding(f.id).inbound.pending.length, 32)
  assert.throws(() => inbound.normalizeInboundBatch(batch('long', 'x'.repeat(4001))), /4000/)
})

test('disabled memory does not capture image bytes or inject on continuation steps', async () => {
  const f = fixture('disabled')
  state.setSessionBinding(f.id, { useLibrary: false, useGlobal: false })
  let reads = 0
  const ctx = { get: () => ({ readImage: () => { reads++; throw new Error('must not read') } }) }
  inbound.ingestInboundBatch({ sessionId: f.id, ctx, batch: batch('off', '', { content: [{ type: 'image', attachment: {
    attachmentId: 'disabled-image', mediaType: 'image/png', bytes: 10, width: 8, height: 8,
  } }] }) })
  assert.deepEqual((await continueStep(f, 2, { ctx })).messages, [])
  assert.equal(reads, 0)
  assert.equal(state.getSessionBinding(f.id).inbound.pending.length, 1, 'disabled memory is not Native input acceptance')
  assert.deepEqual(f.session.messages, [], 'nothing entered history')
})

test('retrieval errors stay fail-open, preserve the batch and use a retry delay', async () => {
  const f = fixture('retry')
  state.updateSettings({ memoryBackend: 'api' })
  try {
    inbound.ingestInboundBatch({ sessionId: f.id, batch: batch('retry', '部署脚本在哪里') })
    assert.deepEqual((await continueStep(f)).messages, [])
    assert.equal(state.getSessionBinding(f.id).inbound.pending.length, 1)
    assert.ok(state.getSessionBinding(f.id).lastRecallError)
    assert.equal(inbound.hasPendingInbound(f.id), false)
    state.updateSettings({ memoryBackend: 'agent' })
    const current = state.getSessionBinding(f.id)
    state.setSessionBinding(f.id, { inbound: { ...current.inbound, retryAt: null } })
    const entry = await saved(f)
    const out = await continueStep(f, 3)
    assert.ok(displayedIds(f.id, out.messages).includes(entry.id), 'the retried recall lands as a title card')
    assert.ok(textOf(out).includes('部署脚本'), 'the title is what the block carries')
    assert.ok(!textOf(out).includes('tools/deploy.ps1'), 'the body stays behind memu_private_recall')
    assert.equal(state.getSessionBinding(f.id).inbound.pending.length, 0)
  } finally { state.updateSettings({ memoryBackend: 'agent' }) }
})

test('rejected steps, cancelled requests and subagents leave queued input untouched', async () => {
  const f = fixture('admission')
  inbound.ingestInboundBatch({ sessionId: f.id, batch: batch('pending') })
  const rejected = { kind: 'reject' }
  assert.equal(await inject.injectForStep({ agent: f.agent, decision: rejected, step: 2 }), rejected)
  assert.deepEqual((await continueStep(f, 2, { signal: { aborted: true } })).messages, [])
  const child = { session: { header: { ...f.session.header, origin: 'subagent' } } }
  assert.deepEqual((await inject.injectForStep({ agent: child, decision: { kind: 'enter', messages: [] }, step: 2 })).messages, [])
  assert.equal(state.getSessionBinding(f.id).inbound.pending.length, 1)
})

test('a long-running tool prevents sleep consolidation even after the idle threshold', async () => {
  const f = fixture('waiting')
  state.updateSettings({ sleepConsolidation: true, sleepAfterIdleMinutes: 8 })
  state.setSessionBinding(f.id, { lastTurnAt: new Date(Date.now() - 60 * 60_000).toISOString() })
  const out = await cycle.runSleepPass({ get: name => name === 'agents' ? { get: id => id === f.id ? f.agent : null } : null })
  assert.equal(out.ran, 0)
  assert.equal(state.getSessionBinding(f.id).lastSleepAt, undefined)
  assert.equal(state.getSessionBinding(f.id).sleepAttempts, undefined, 'must not try to fork while the parent is running')
})

test('real inbound activity refreshes the idle clock, but empty polls and replay do not', () => {
  const f = fixture('activity')
  const at = Date.now() - 60_000
  inbound.ingestInboundBatch({ sessionId: f.id, batch: batch('active'), now: at })
  const stamp = state.getSessionBinding(f.id).lastTurnAt
  inbound.ingestInboundBatch({ sessionId: f.id, batch: { ...batch('empty'), messages: [] }, now: at + 1000 })
  inbound.ingestInboundBatch({ sessionId: f.id, batch: batch('active'), now: at + 2000 })
  assert.equal(state.getSessionBinding(f.id).lastTurnAt, stamp)
})

test('different producers may reuse an external message id without losing either message', () => {
  const f = fixture('producers')
  inbound.ingestInboundBatch({ sessionId: f.id, batch: batch('shared-id') })
  assert.equal(inbound.ingestInboundBatch({ sessionId: f.id, batch: { ...batch('shared-id'), producer: 'other.transport' } }).accepted, 1)
})

test('messages received during media draining stay queued for the next admission', async () => {
  const f = fixture('concurrent')
  const data = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#48996e' } }).png().toBuffer()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const ref = { attachmentId: 'concurrent-image', mediaType: 'image/png', bytes: data.length, width: 8, height: 8 }
  const ctx = { get: () => ({ readImage: async () => { await gate; return { data, ref } } }) }
  inbound.ingestInboundBatch({ sessionId: f.id, session: f.session, ctx, batch: batch('first-image', '', { content: [{ type: 'image', attachment: ref }] }) })
  const first = continueStep(f, 2, { ctx })
  inbound.ingestInboundBatch({ sessionId: f.id, batch: batch('later-text') })
  release()
  await first
  assert.deepEqual(state.getSessionBinding(f.id).inbound.pending.map(item => item.id), ['later-text'])
  await continueStep(f, 3, { ctx })
  assert.equal(state.getSessionBinding(f.id).inbound.pending.length, 1, 'no-match is not evidence of input acceptance')
  assert.ok(!f.session.messages.some(message => message.source?.kind === 'user' && message.id === 'later-text'))
})

test('restored pending batches drain on a first step even with no native user message', async () => {
  const f = fixture('restore')
  const entry = await saved(f)
  inbound.ingestInboundBatch({ sessionId: f.id, batch: batch('restored', '部署脚本在哪里') })
  state.flushState()
  state.clearCaches()
  const out = await continueStep(f, 1)
  assert.ok(displayedIds(f.id, out.messages).includes(entry.id))
  assert.equal(state.getSessionBinding(f.id).inbound.pending.length, 0)
})

test('a memory-off conversation drains its native journal instead of filling the queue', async () => {
  const f = fixture('native-off')
  state.setSessionBinding(f.id, { useLibrary: false, useGlobal: false })
  // 关闭记忆后每一步仍会带来一条原生人类消息；它们永远不会被召回，如果一直留在
  // journal 里就会堆到 32 条上限，然后每一步都报 INBOUND_QUEUE_FULL。
  for (let i = 0; i < 40; i++) {
    const out = await inject.injectForStep({ agent: f.agent, turn: i + 1, step: 1,
      decision: { kind: 'enter', messages: [{ id: 'native-' + i, role: 'user', source: { kind: 'user' },
        content: [{ type: 'text', text: '部署脚本在哪里 ' + i }] }] } })
    assert.deepEqual(displayedIds(f.id, out.messages), [], 'a memory-off conversation still injected memory')
  }
  const pending = state.getSessionBinding(f.id).inbound?.pending || []
  assert.equal(pending.filter(item => item.producer === 'host.user').length, 0, 'native journal entries kept piling up')
  // 队列没被撑满：下一批仍然收得进来。
  assert.doesNotThrow(() => inbound.ingestInboundBatch({ sessionId: f.id, batch: batch('after-off') }))
})

test('global cadence advances by external batches and not by tool-loop steps', async () => {
  const f = fixture('global-clock')
  state.setSessionBinding(f.id, { useLibrary: false, domainOverride: 'coding' })
  state.updateSettings({ globalEveryNTurns: 2 })
  state.saveGlobalIndex({ entries: {
    'gmem-transport': { title: 'Unique Neptune Global', content: 'Neptune build convention', domain: 'coding', status: 'active' },
  } })
  try {
    for (const [id, query, step] of [['g1', 'unrelated ordinary words', 2], ['g2', 'Unique Neptune Global', 3]]) {
      inbound.ingestInboundBatch({ sessionId: f.id, batch: batch(id, query) })
      const out = await continueStep(f, step)
      if (step === 3) assert.ok(displayedIds(f.id, out.messages).includes('gmem-transport'))
    }
    assert.equal(state.getSessionBinding(f.id).inbound.clock, 2)
    await continueStep(f, 4)
    assert.equal(state.getSessionBinding(f.id).inbound.clock, 2)
  } finally {
    state.saveGlobalIndex({ entries: {} })
    state.updateSettings({ globalEveryNTurns: 6 })
  }
})

test('public event hooks recognize declared result metadata and record idle transitions', async () => {
  const f = fixture('hooks')
  const entry = await saved(f)
  const handlers = new Map()
  const ctx = { on: (name, handler) => { handlers.set(name, handler); return () => {} }, logger: { warn() {} }, inject() {} }
  const dispose = inject.registerInjection(ctx)
  try {
    await handlers.get('session/event')(f.session, result('hook-tool', 'result', { memoryInbound: batch('hook-message', '部署脚本在哪里') }))
    const decision = { kind: 'enter', messages: [] }
    const out = await handlers.get('agent/pre-step')({ agent: f.agent, turn: 1, step: 2 }, async () => decision)
    assert.ok(displayedIds(f.id, out.messages).includes(entry.id))
    handlers.get('agent/status')({ agent: f.agent, status: 'idle' })
    assert.ok(state.getSessionBinding(f.id).lastAgentIdleAt)
    await handlers.get('session/event')(f.session, result('bad-tool', 'bad', { memoryInbound: { type: inbound.INBOUND_TYPE, version: 1 } }))
    assert.ok(state.getSessionBinding(f.id).lastInboundError, 'a malformed producer contract is visible but does not crash the host')
  } finally { dispose() }
})

test('sidebar snapshots never ship pending human text or the dedupe ledger', async () => {
  const f = fixture('sidebar-projection')
  const { dispatch } = await import('../lib/rpc.js')
  const phrase = 'pending human body must not ship in a sidebar snapshot'
  inbound.ingestInboundBatch({ sessionId: f.id, batch: batch('private-pending', phrase) })
  const result = await dispatch({}, 'getSidebarState', { sessionId: f.id })
  assert.equal(result.binding.inbound.pendingCount, 1)
  assert.equal(result.binding.inbound.pending, undefined)
  assert.equal(result.binding.inbound.seen, undefined)
  assert.ok(!JSON.stringify(result).includes(phrase))
})

test('the UI RPC persists the tool allowlist and rejects invalid names', async () => {
  const { dispatch } = await import('../lib/rpc.js')
  try {
    await dispatch({}, 'setSettings', { patch: { inboundToolNames: ['transport.receive', 'notifications.poll'] } })
    state.flushState()
    state.clearCaches()
    assert.deepEqual(state.getSettings().inboundToolNames, ['transport.receive', 'notifications.poll'])
    await assert.rejects(dispatch({}, 'setSettings', { patch: { inboundToolNames: ['bad tool name'] } }), /invalid inbound tool/)
  } finally { state.updateSettings({ inboundToolNames: [] }) }
})

test('switching libraries while image collection waits cannot publish old-batch memory in the new library', async () => {
  const f = fixture('switch-library')
  const data = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#48996e' } }).png().toBuffer()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const ref = { attachmentId: 'old-library-image', mediaType: 'image/png', bytes: data.length, width: 8, height: 8 }
  const ctx = { get: () => ({ readImage: async () => { await gate; return { data, ref } } }) }
  inbound.ingestInboundBatch({ sessionId: f.id, session: f.session, ctx, batch: batch('old-image', '', { content: [{ type: 'image', attachment: ref }] }) })
  const collecting = continueStep(f, 2, { ctx })
  const other = state.createLibrary({ name: 'other', cwd: path.join(home, 'other-library') })
  state.setSessionBinding(f.id, { libraryId: other.id })
  release()
  assert.deepEqual((await collecting).messages, [])
  assert.ok(!(state.getSessionBinding(f.id).pendingMedia || []).some(item => item.sourceAttachmentId === ref.attachmentId))
  assert.deepEqual((await continueStep(f, 3, { ctx })).messages, [])
  assert.equal(state.getSessionBinding(f.id).lastInboundOutcome.reason, 'scope')
})

test('no-match handling waits for exact Native human admission rather than clearing a proposed inbox', async () => {
  const f = fixture('no-match-native')
  state.setSessionBinding(f.id, { useGlobal: false })
  const human = { id: 'empty-match', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'nothing matches this empty library' }] }
  const decision = { kind: 'enter', messages: [human] }
  const out = await inject.injectForStep({ agent: f.agent, turn: 1, step: 2, decision })
  assert.equal(out, decision)
  assert.equal(state.getSessionBinding(f.id).inbound.pending.length, 1)
  assert.deepEqual(f.session.messages || [], [], 'a returned enter decision is not history')
  inbound.noteNativeUserMessages(f.id, [human])
  assert.equal(state.getSessionBinding(f.id).inbound.pending.length, 1, 'no admission flag is not proof')
  await accept(f, out)
  assert.equal(state.getSessionBinding(f.id).inbound.pending.length, 0, 'the actual append notification acknowledges no-match input')
})

test('unaccepted external no-match batches stay queued and retries do not move their logical clock', async () => {
  const f = fixture('no-match-external')
  state.setSessionBinding(f.id, { useGlobal: false })
  inbound.ingestInboundBatch({ sessionId: f.id, batch: batch('unmatched-external', 'nothing matches this empty library') })
  const out = await continueStep(f, 2)
  assert.deepEqual(out.messages, [])
  assert.deepEqual(f.session.messages, [])
  const before = state.getSessionBinding(f.id)
  assert.equal(before.inbound.pending.length, 1)
  await continueStep(f, 3)
  assert.equal(state.getSessionBinding(f.id).inbound.pending.length, 1)
  assert.equal(state.getSessionBinding(f.id).inbound.clock, before.inbound.clock)
})
