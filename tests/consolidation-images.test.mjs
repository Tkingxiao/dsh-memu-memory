import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import sharp from 'sharp'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-consolidation-images-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
process.env.DSH_HOME = home

const { dispatchConsolidation, requestHistoricalConsolidation, assessConsolidationValue, selectConsolidationImageWindow } = await import('../lib/private.js')
const { nudgePreamble } = await import('../lib/inject.js')
const state = await import('../lib/state.js')
const media = await import('../lib/media.js')
const { privateRemember } = await import('../lib/memory.js')
const { retireWorker } = await import('../lib/worker-pool.js')
const { sessionState } = await import('../lib/consolidation-ledger.js')
const { collectEvidence, assessWake } = await import('../lib/active-memory.js')
const { dataDir } = await import('../lib/paths.js')

test.after(() => { try { fs.rmSync(home, { recursive: true, force: true }) } catch {} })

function fakeHandle() {
  const sent = []
  return { sent, agent: { followup: async (message) => { sent.push(message) } } }
}

const IMAGE = { type: 'image', mediaType: 'image/jpeg', data: 'AA==' }

test('missing attachment admission retains image work instead of dispatching text as success', async () => {
  const handle = fakeHandle()
  await assert.rejects(dispatchConsolidation({}, handle, '任务书', '整理', [IMAGE]), { code: 'consolidation-image-admission' })
  assert.equal(handle.sent.length, 0)
  assert.equal(await dispatchConsolidation({}, handle, '任务书', '整理', []), 0)
  assert.deepEqual(handle.sent[0].content, [{ type: 'text', text: '任务书' }])
})

test('dispatch sends admitted image parts together with the brief', async () => {
  const handle = fakeHandle()
  const admitted = []
  const ctx = { attachments: { admitPromptContent: async (parts) => {
    admitted.push(...parts)
    return parts.map((part) => part.type === 'image' ? { type: 'image', attachment: { attachmentId: 'att-1' } } : part)
  } } }
  const attached = await dispatchConsolidation(ctx, handle, '任务书', '整理', [IMAGE])
  assert.equal(attached, 1)
  assert.equal(admitted.length, 2)
  assert.equal(admitted[0].type, 'text')
  assert.equal(admitted[1].mediaType, 'image/jpeg')
  assert.equal(handle.sent[0].content.length, 2)
  assert.deepEqual(handle.sent[0].content[1], { type: 'image', attachment: { attachmentId: 'att-1' } })
})

test('dispatch falls back to get when the lazy attachment property is not injected', async () => {
  const handle = fakeHandle()
  const attachments = { admitPromptContent: async parts => parts.map(part => part.type === 'image'
    ? { type: 'image', attachment: { attachmentId: 'att-from-get' } } : part) }
  const ctx = { get: name => name === 'attachments' ? attachments : null }
  Object.defineProperty(ctx, 'attachments', { get() { throw new Error('cannot get property "attachments" without inject') } })

  const attached = await dispatchConsolidation(ctx, handle, '任务书', '整理', [IMAGE])
  assert.equal(attached, 1)
  assert.equal(handle.sent[0].content[1].attachment.attachmentId, 'att-from-get')
})

test('refused or partially admitted images cannot start a supposedly complete pass', async () => {
  const handle = fakeHandle()
  const ctx = { attachments: { admitPromptContent: async () => { throw new Error('image too large') } } }
  await assert.rejects(dispatchConsolidation(ctx, handle, '任务书', '整理', [IMAGE]), { code: 'consolidation-image-admission' })
  ctx.attachments.admitPromptContent = async parts => parts.filter(part => part.type === 'text')
  await assert.rejects(dispatchConsolidation(ctx, handle, '任务书', '整理', [IMAGE]), { code: 'consolidation-image-admission' })
  assert.equal(handle.sent.length, 0)
})

test('a followup failure is propagated once without a duplicate text retry', async () => {
  let attempts = 0
  const handle = { agent: { followup: async () => { attempts++; throw new Error('queue failed') } } }
  const ctx = { attachments: { admitPromptContent: async parts => parts.map(part => part.type === 'image'
    ? { type: 'image', attachment: { attachmentId: 'admitted-image' } } : part) } }
  await assert.rejects(dispatchConsolidation(ctx, handle, 'brief', 'summary', [IMAGE]), /queue failed/)
  assert.equal(attempts, 1)
})

test('open loop keeps unfinished facts without the unwanted role-play preamble in any domain', () => {
  for (const domain of ['coding', 'rp', 'general', 'mixed']) {
    assert.match(nudgePreamble({ domain }, 'openLoop'), /未收尾的事项/)
    assert.doesNotMatch(nudgePreamble({ domain }, 'openLoop'), /没放下|自己提一句/)
  }
  assert.doesNotMatch(nudgePreamble({ domain: 'coding' }, 'commitment'), /主动提一句/)
  assert.doesNotMatch(nudgePreamble({ domain: 'coding' }, 'due'), /主动提一句/)
  assert.match(nudgePreamble({ domain: 'general' }, 'due'), /主动提一句/)
})

test('pure images count as human evidence and cannot become terminal small-talk skips', () => {
  const event = { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'image', attachment: { attachmentId: 'a' } }] } }
  assert.equal(assessConsolidationValue([event]).worth, true)
  const evidence = collectEvidence([event])
  assert.equal(evidence.humanTurns, 1)
  assert.equal(assessWake({ evidence, starved: true }).wake, true)
  const notice = { ...event, data: { ...event.data, source: { kind: 'plugin:dsh-memu-memory' } } }
  assert.equal(assessConsolidationValue([notice]).worth, false)
  assert.equal(collectEvidence([notice]).humanTurns, 0)
})

async function imageFixture(runner, scenario, count = 5) {
  state.updateSettings({ consolidationRunner: runner, consolidationModelMode: 'inherit', consolidationReasoningEffort: 'inherit', memoryBackend: 'agent' })
  const id = `images-${runner}-${scenario}`
  const cwd = path.join(home, id)
  fs.mkdirSync(cwd)
  const session = { header: { id, cwd } }
  state.ensureSession(id, { cwd, agentPreset: 'coding' })
  const images = await Promise.all(Array.from({ length: count }, async (_, n) => {
    const bytes = await sharp({ create: { width: 24, height: 16, channels: 3, background: { r: n * 20, g: 100, b: 150 } } }).png().toBuffer()
    return { bytes, ref: { attachmentId: crypto.createHash('sha256').update(bytes).digest('hex'), mediaType: 'image/png', bytes: bytes.length, width: 24, height: 16, name: `error-${n}.png` } }
  }))
  const transcript = [{ seq: 0, type: 'turn/start', data: { turn: 1 } },
    ...images.map(({ ref }, n) => ({ seq: n + 1, type: 'user/message', data: { id: `${id}-human-${n}`, source: { kind: 'user' },
      content: [{ type: 'image', attachment: ref }] } })),
    { seq: count + 1, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }]
  const handlers = new Set(), children = new Map(), sent = [], written = [], specs = []
  const parent = { options: { provider: 'fixture', model: 'multimodal' }, session: { requestHeader: () => ({ tools: [{ name: 'memu_private_remember' }, { name: 'memu_private_update' }] }) } }
  const attachments = {
    readImage: async ref => ({ data: images.find(image => image.ref.attachmentId === ref.attachmentId).bytes }),
    admitPromptContent: async parts => {
      if (scenario === 'refused') throw new Error('fixture rejected image admission')
      return parts.map(part => part.type === 'image' ? { type: 'image', attachment: {
        attachmentId: crypto.createHash('sha256').update(Buffer.from(part.data, 'base64')).digest('hex'), mediaType: part.mediaType,
      } } : part).filter(part => scenario !== 'partial' || part.type === 'text')
    },
  }
  if (scenario === 'no-service') delete attachments.admitPromptContent
  const agents = {
    get: key => key === id ? parent : children.get(key)?.agent,
    create: async spec => {
      specs.push(spec)
      const childSession = { id: spec.sessionId, header: { id: spec.sessionId, cwd }, append() {} }
      const childEvents = []
      const handle = { events: childEvents, agent: { session: childSession, options: spec.agentOptions, ctx: {},
        followup: async message => {
          sent.push(message)
          const binding = state.getSessionBinding(spec.sessionId)
          const rows = media.windowImageOccurrences({ ...state.getSessionBinding(id), sessionId: id }, transcript
            .filter(event => event.seq >= binding.snapshotFromSeq && event.seq <= binding.snapshotThroughSeq))
          if (scenario === 'write') {
            const saved = await privateRemember({ exec: { agent: { session: childSession } }, title: 'Screenshot error evidence',
              content: 'User supplied screenshots with distinct errors for this investigation.', source: 'user_said', attachments: rows.map(({ item }) => ({ sha256: item.sha256 })) })
            written.push(saved.id)
          }
          const events = [
            { seq: childEvents.length, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'no_value' }] } } },
            { seq: childEvents.length + 1, type: 'turn/end', data: { turn: sent.length, reason: { kind: 'completed' } } },
          ]
          childEvents.push(...events)
          for (const event of events) for (const handler of handlers) handler(childSession, event)
        }, whenIdle: async () => {}, dispose: async () => {} }, dispose: async () => {} }
      children.set(spec.sessionId, handle)
      const transaction = await spec.setup?.(handle.agent.ctx, handle.agent)
      transaction?.commit()
      return handle
    },
  }
  const ctx = { attachments, logger: { warn() {} }, get: key => ({ agents, attachments,
    sessionQuery: { readSession: async key => ({ events: children.get(key)?.events || transcript, session: { cwd } }) } })[key],
  on: (_name, fn) => { handlers.add(fn); return () => handlers.delete(fn) } }
  for (const event of transcript) if (event.type === 'user/message') await media.captureMediaEvent(ctx, session, event)
  return { id, ctx, sent, written, specs, images, transcript, binding: () => ({ ...state.getSessionBinding(id), sessionId: id }),
    cleanup: async () => {
      const workerId = state.getSessionBinding(id)?.workerEpoch?.forkSessionId
      if (workerId) await retireWorker(ctx, workerId, 'test-cleanup', { handoff: false })
    } }
}

for (const runner of ['fork', 'worker']) {
  test(`${runner}: automatic pure-image entry dispatches all five images and can write their attachments`, async () => {
    const f = await imageFixture(runner, 'write')
    try {
      const result = await requestHistoricalConsolidation(f.ctx, f.id, { maxWaitMs: 5000 })
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(result.settled, true)
      assert.equal(f.sent[0].content.filter(part => part.type === 'image').length, 5)
      assert.equal(f.binding().lastSleepSeq, 6)
      assert.equal(f.written.length, 1)
      assert.equal(state.loadPrivateIndex(f.binding().libraryId).entries[f.written[0]].attachments.length, 5)
    } finally { await f.cleanup() }
  })

  test(`${runner}: a ninth image stays pending and is delivered by the following window`, async () => {
    const f = await imageFixture(runner, 'split', 9)
    try {
      const first = await requestHistoricalConsolidation(f.ctx, f.id, { force: true, maxWaitMs: 5000 })
      assert.equal(first.ok, true, JSON.stringify(first))
      assert.equal(first.remaining, 2)
      assert.equal(f.binding().lastSleepSeq, 8)
      assert.equal(f.sent[0].content.filter(part => part.type === 'image').length, 8)
      const second = await requestHistoricalConsolidation(f.ctx, f.id, { force: true, maxWaitMs: 5000 })
      assert.equal(second.ok, true, JSON.stringify(second))
      assert.equal(f.sent[1].content.filter(part => part.type === 'image').length, 1)
      assert.equal(f.binding().lastSleepSeq, 10)
    } finally { await f.cleanup() }
  })

  for (const scenario of ['refused', 'partial', 'no-service']) test(`${runner}: ${scenario} admission never credits unseen image work`, async () => {
    const f = await imageFixture(runner, scenario)
    try {
      const result = await requestHistoricalConsolidation(f.ctx, f.id, { force: true, maxWaitMs: 5000 })
      assert.equal(result.ok, false)
      assert.equal(result.settled, false)
      assert.equal(result.reasonCode, 'consolidation-image-admission')
      assert.equal(f.sent.length, 0, 'no false attached-images claim reaches a model')
      assert.ok(!Number.isInteger(f.binding().lastSleepSeq) || f.binding().lastSleepSeq < 1)
      assert.notEqual(sessionState(f.id).checked?.throughSeq, 6)
    } finally { await f.cleanup() }
  })
}

test('image byte limits are observable failures rather than silent omissions', async () => {
  const f = await imageFixture('fork', 'bytes')
  try {
    await assert.rejects(media.consolidationImageParts(f.binding(), f.transcript, { maxBytes: 1 }), { code: 'consolidation-image-limit' })
  } finally { await f.cleanup() }
})

test('one oversized image message is never split or silently marked checked', () => {
  const events = [{ seq: 0, type: 'turn/start', data: { turn: 1 } }, { seq: 1, type: 'user/message', data: {
    source: { kind: 'user' }, content: Array.from({ length: 9 }, (_, n) => ({ type: 'image', attachment: { attachmentId: 'image-' + n } })),
  } }, { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }]
  assert.throws(() => selectConsolidationImageWindow({ events, fromSeq: 0, throughSeq: 2, remaining: 0 }),
    { code: 'consolidation-image-limit' })
})

for (const runner of ['fork', 'worker']) {
  test(`${runner}: missing historical image receipts degrade to explicit placeholders instead of blocking forever`, async () => {
    const f = await imageFixture(runner, `missing-receipt-${runner}`)
    try {
      state.setSessionBinding(f.id, { pendingMedia: [], acceptedMemoryMessages: [] })
      assert.deepEqual(await media.consolidationImageParts(f.binding(), f.transcript), [])
      assert.match(media.consolidationMediaContext(f.binding(), f.transcript), /图片接收回执缺失/)
      const result = await requestHistoricalConsolidation(f.ctx, f.id, { force: true, maxWaitMs: 5000 })
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(result.settled, true)
      assert.equal(f.sent.length, 1)
      assert.equal(f.sent[0].content.filter(part => part.type === 'image').length, 0)
      if (runner === 'fork') assert.match(JSON.stringify(f.specs[0].seed), /图片接收回执缺失/)
      else assert.match(JSON.stringify(f.sent[0].content), /图片接收回执缺失/)
      assert.equal(f.binding().lastSleepSeq, 6)
    } finally { await f.cleanup() }
  })
}

test('a received image whose stored file disappeared still keeps the range pending', async () => {
  const f = await imageFixture('fork', 'missing-file')
  try {
    const item = f.binding().pendingMedia[0]
    fs.unlinkSync(path.join(dataDir(), 'attachments', f.binding().libraryId, `${item.sha256}.${item.ext}`))
    const result = await requestHistoricalConsolidation(f.ctx, f.id, { force: true, maxWaitMs: 5000 })
    assert.equal(result.ok, false)
    assert.equal(result.settled, false)
    assert.equal(result.reasonCode, 'consolidation-image-unavailable')
    assert.equal(f.sent.length, 0)
    assert.ok(!Number.isInteger(f.binding().lastSleepSeq) || f.binding().lastSleepSeq < 1)
  } finally { await f.cleanup() }
})
