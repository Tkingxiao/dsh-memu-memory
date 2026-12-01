import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memu-media-effects-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const media = await import('../lib/media.js')
const inbound = await import('../lib/inbound.js')
const inject = await import('../lib/inject.js')
const { estTokens } = await import('../lib/budget.js')
const handlers = new Map()
const ctx = { on: (name, fn) => { handlers.set(name, fn); return () => {} }, logger: { warn() {} },
  get: name => name === 'attachments' ? { readImage: async ref => ({ data: Buffer.from(ref.attachmentId) }) } : undefined }
inject.registerInjection(ctx)
state.updateSettings({ autoInject: 'anchor-only', cueEnabled: false, textureEnabled: false })
test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })
function fixture(id) {
  const cwd = path.join(home, id)
  state.ensureSession(id, { cwd, agentPreset: 'coding' })
  state.setSessionBinding(id, { anchorPushed: true, useGlobal: false })
  const session = { header: { id, cwd }, createdAt: '2026-11-29T00:00:00Z' }
  return { id, session, agent: { session } }
}
function user(id, names = ['A', 'A', 'B'], text = '') {
  return { id, role: 'user', source: { kind: 'user' }, content: [
    ...(text ? [{ type: 'text', text }] : []), ...names.map(name => ({ type: 'image', attachment: {
      attachmentId: name, bytes: 1, width: 1, height: 1, mediaType: 'image/png', name,
    } }))] }
}
const textOf = out => out.messages.flatMap(m => m.content || []).map(b => b.text || '').join('\n')
const sha = name => crypto.createHash('sha256').update(name).digest('hex')
const pluginOf = out => out.messages.find(m => m.source?.kind === 'plugin:dsh-memu-memory' && textOf({ messages: [m] }).includes('<memory-media>'))
async function propose(f, humans, step = 1, turn = 1, extra = {}) {
  return inject.injectForStep({ agent: f.agent, decision: { kind: 'enter', messages: humans }, step, turn, ctx, ...extra })
}
async function admit(f, message) { await handlers.get('session/event')(f.session, { type: 'user/message', data: message }) }
async function capture(f, message, eventKey = 'id:' + message.id) { return media.captureMessageMedia(ctx, f.session, message, { eventKey }) }
function queue(f) { return state.getSessionBinding(f.id).pendingMedia || [] }
function batch(id, messages) { return { type: inbound.INBOUND_TYPE, version: 1, producer: 'transport', batchId: id, messages: messages.map(m => ({ ...m, source: undefined })) } }

test('normal A/A/B keeps three occurrences but displays two rows and consumes only after exact admission', async () => {
  const f = fixture('normal-aab'), human = user('u-normal')
  await capture(f, human)
  assert.equal(queue(f).length, 3)
  assert.equal(new Set(queue(f).map(x => x.occurrenceId)).size, 3)
  const out = await propose(f, [human])
  const plugin = pluginOf(out)
  assert.ok(plugin)
  assert.equal(textOf(out).split(sha('A')).length - 1, 1)
  assert.equal(textOf(out).split(sha('B')).length - 1, 1)
  assert.equal(queue(f).length, 3, 'proposal is not consumption')
  const cred = state.getSessionBinding(f.id).pendingInjections.find(x => x.messageId === plugin.id)
  assert.equal(cred.actions.media.occurrenceIds.length, 3)
  const retry = await propose(f, [human], 1, 2)
  assert.equal(pluginOf(retry).id, plugin.id, 'an unadmitted proposal is reused')
  await admit(f, { ...plugin, content: [{ type: 'text', text: 'different body' }] })
  assert.equal(queue(f).length, 3)
  const later = user('later-normal', ['A'])
  await capture(f, later)
  const concurrentId = queue(f).at(-1).occurrenceId
  await admit(f, plugin)
  assert.deepEqual(queue(f).map(x => x.occurrenceId), [concurrentId])
  await admit(f, plugin)
  assert.deepEqual(queue(f).map(x => x.occurrenceId), [concurrentId])
  await admit(f, human)
  const next = await propose(f, [later], 1, 3)
  assert.ok(pluginOf(next), 'the same image in a new message still injects')
})

test('inbound A/A/B shares formatting and ignores old pending with reused attachment IDs', async () => {
  const f = fixture('inbound-aab')
  await capture(f, user('old', ['A'], 'OLD DESCRIPTION'))
  const old = queue(f)[0].occurrenceId
  inbound.ingestInboundBatch({ sessionId: f.id, session: f.session, ctx, batch: batch('batch-aab', [user('current')]) })
  const out = await propose(f, [], 2)
  assert.equal(textOf(out).split(sha('A')).length - 1, 1)
  assert.equal(textOf(out).split(sha('B')).length - 1, 1)
  assert.ok(!textOf(out).includes('OLD DESCRIPTION'))
  await admit(f, pluginOf(out))
  assert.deepEqual(queue(f).map(x => x.occurrenceId), [old])
})

test('normal old pending is isolated and same SHA with different descriptions remains separate', async () => {
  const f = fixture('descriptions')
  await capture(f, user('old', ['A'], 'OLD'))
  const a = user('one', ['A'], 'FIRST'), b = user('two', ['A'], 'SECOND')
  await capture(f, a); await capture(f, b)
  const out = await propose(f, [a, b])
  assert.ok(!textOf(out).includes(': OLD'))
  assert.ok(textOf(out).includes('FIRST'))
  assert.ok(textOf(out).includes('SECOND'))
  assert.equal(textOf(out).split(sha('A')).length - 1, 2)
})

test('whole-line budget returns only represented IDs, retains omissions and later retries them', async () => {
  const f = fixture('budget'), human = user('budget-user', ['A', 'B'], '本次图片独立描述'.repeat(10))
  await capture(f, human)
  const all = queue(f)
  const single = media.buildMediaInjection([all[0]], 1000)
  const cap = estTokens(single.text)
  const packed = media.buildMediaInjection(all, cap)
  assert.deepEqual(packed.occurrenceIds, [all[0].occurrenceId])
  assert.ok(!packed.text.includes(sha('B')))
  assert.deepEqual(media.buildMediaInjection(all, 1).occurrenceIds, [])
  const prev = state.getSettings()
  state.updateSettings({ injectionTotalTokens: 160 })
  try {
    const out = await propose(f, [human])
    await admit(f, pluginOf(out))
    await admit(f, human)
    assert.deepEqual(queue(f).map(x => x.occurrenceId), [all[1].occurrenceId])
    assert.equal(state.getSessionBinding(f.id).inbound.pending.length, 1)
  } finally { state.updateSettings({ injectionTotalTokens: prev.injectionTotalTokens }) }
  const next = await propose(f, [], 2, 2)
  assert.ok(pluginOf(next))
  assert.ok(textOf(next).includes(sha('B')))
  await admit(f, pluginOf(next))
  assert.equal(queue(f).length, 0)
})

for (const route of ['native', 'inbound']) test(`${route}: a text-only next human turn can admit the previously omitted image reference`, async () => {
  const f = fixture('next-human-' + route)
  const human = user('first-' + route, ['A', 'B'], 'Please retain both screenshots and their complete error messages. '.repeat(10))
  await capture(f, human)
  const prior = state.getSettings().injectionTotalTokens
  state.updateSettings({ injectionTotalTokens: 160 })
  try {
    const first = await propose(f, [human])
    assert.ok(pluginOf(first))
    await admit(f, pluginOf(first))
    await admit(f, human)
    assert.equal(queue(f).length, 1)
    const omitted = queue(f)[0].sha256
    const nextHuman = user('second-' + route, [], 'Keep the other screenshot too.')
    if (route === 'inbound') inbound.ingestInboundBatch({ sessionId: f.id, session: f.session, ctx,
      batch: batch('second-batch-' + route, [nextHuman]) })
    const second = await propose(f, route === 'native' ? [nextHuman] : [], route === 'native' ? 1 : 2, 2)
    assert.ok(pluginOf(second), textOf(second))
    assert.ok(textOf(second).includes(omitted))
    await admit(f, pluginOf(second))
    assert.equal(queue(f).length, 0)
  } finally { state.updateSettings({ injectionTotalTokens: prior }) }
})

test('cancelled and unadmitted closed-turn proposals retain all occurrences for retry', async () => {
  const f = fixture('cancel'), human = user('cancel-user', ['A'])
  await capture(f, human)
  const cancelled = await propose(f, [human], 1, 1, { signal: { aborted: true } })
  assert.equal(pluginOf(cancelled), undefined)
  assert.equal(queue(f).length, 1)
  const out = await propose(f, [human])
  await handlers.get('session/event')(f.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(queue(f).length, 1)
  assert.ok(pluginOf(await propose(f, [human], 1, 2)))
  assert.ok(pluginOf(out))
})

test('incarnation and context changes isolate previous occurrences and event replay remains scoped', async () => {
  const f = fixture('scope'), human = user('same-id', ['A'])
  await capture(f, human, 'seq:1'); await capture(f, human, 'seq:1')
  assert.equal(queue(f).length, 1)
  f.session.createdAt = '2026-11-30T00:00:00Z'
  await capture(f, human, 'seq:1')
  assert.equal(queue(f).length, 2)
  state.setSessionBinding(f.id, { memoryContext: { channelId: 'new' } })
  await capture(f, human, 'seq:1')
  assert.equal(queue(f).length, 3)
  const scope = media.mediaSessionScope(f.session)
  assert.deepEqual(media.selectMediaOccurrences(queue(f), [human], scope).map(x => x.occurrenceId), [queue(f)[2].occurrenceId])
})

test('cross-process media credentials require exact id and rollback merges consumed IDs with new arrivals', async () => {
  const f = fixture('store'), human = user('store-user', ['A'])
  await capture(f, human)
  const ids = queue(f).map(x => x.occurrenceId)
  const scope = media.mediaSessionScope(f.session)
  const message = { id: 'other-process-media', role: 'user', source: { kind: 'plugin:dsh-memu-memory' }, content: [{ type: 'text', text: media.buildMediaInjection(queue(f), 1000).text }] }
  const digest = crypto.createHash('sha256').update(JSON.stringify(message.content)).digest('hex')
  state.rememberPendingInjection(f.id, { digest, messageId: message.id, turn: 4, clock: 4,
    generation: Number(state.getSessionBinding(f.id).scopeGeneration || 0),
    epoch: Number(state.getSessionBinding(f.id).injectionEpoch || 0), actions: { media: { scope, occurrenceIds: ids } } })
  state.flushState(); state.clearCaches()
  await admit(f, { ...message, id: 'wrong-message-id' })
  assert.equal(queue(f).length, 1)
  await capture(f, user('new-arrival', ['A']))
  const later = queue(f).at(-1).occurrenceId
  await admit(f, message)
  assert.deepEqual(queue(f).map(x => x.occurrenceId), [later])
  await admit(f, message)
  assert.equal(state.getSessionBinding(f.id).acceptedMemoryMessages.length, 1)
  state.rollbackInjectionForTurn(f.id, 4, { messageIds: [message.id] })
  assert.deepEqual(new Set(queue(f).map(x => x.occurrenceId)), new Set([...ids, later]))
  state.rollbackInjectionForTurn(f.id, 4, { messageIds: [message.id] })
  assert.equal(queue(f).length, 2)
})


test('160 Chinese caption keeps a full SHA and exact represented ownership inside 150 tokens', async () => {
  const f = fixture('long-caption'), human = user('long-user', ['A'], '长描述'.repeat(54).slice(0, 160))
  await capture(f, human)
  const row = queue(f)[0]
  const packed = media.buildMediaInjection(queue(f), 150)
  assert.ok(estTokens(packed.text) <= 150)
  assert.ok(packed.text.includes(sha('A')))
  assert.deepEqual(packed.occurrenceIds, [row.occurrenceId])
  assert.deepEqual(packed.omittedOccurrenceIds, [])
  const out = await propose(f, [human])
  assert.ok(pluginOf(out))
  assert.ok(textOf(out).includes(sha('A')))
  assert.equal(state.getSessionBinding(f.id).pendingInjections.find(x => x.messageId === pluginOf(out).id).actions.media.occurrenceIds[0], row.occurrenceId)
})

test('a context or incarnation change while bytes await cannot append stale occurrences', async () => {
  const f = fixture('async-scope'), human = user('async-user', ['A'])
  let release, started
  const gate = new Promise(resolve => { release = resolve })
  const reading = new Promise(resolve => { started = resolve })
  const delayed = { get: () => ({ readImage: async () => { started(); await gate; return { data: Buffer.from('A') } } }) }
  const capture = media.captureMessageMedia(delayed, f.session, human, { eventKey: 'seq:1' })
  await reading
  state.setSessionBinding(f.id, { mediaIncarnation: 'replacement-incarnation', memoryContext: { channelId: 'changed' } })
  release()
  assert.deepEqual(await capture, [])
  assert.deepEqual(queue(f), [])
  assert.equal(state.getSessionBinding(f.id).mediaIncarnation, 'replacement-incarnation')
})


test('same external message id from different speakers and description suffixes keep separate occurrences', async () => {
  const f = fixture('speaker-description')
  const prefix = '同一段开头'.repeat(40)
  inbound.ingestInboundBatch({ sessionId: f.id, session: f.session, ctx, batch: batch('speakers', [
    { ...user('same-id', ['A'], prefix + '甲'), context: { speakerId: 'one' } },
    { ...user('same-id', ['A'], prefix + '乙'), context: { speakerId: 'two' } },
  ]) })
  await inbound.pendingInbound(f.id, ctx, f.session)
  const received = queue(f)
  assert.equal(received.length, 2)
  assert.notEqual(received[0].context.speakerId, received[1].context.speakerId)
  assert.notEqual(received[0].contextText, received[1].contextText)
  const formatted = media.buildMediaInjection(received, 1000)
  assert.equal(formatted.text.split(sha('A')).length - 1, 2, 'different full descriptions are not merged after clipping')
  assert.equal(formatted.occurrenceIds.length, 2)
})
