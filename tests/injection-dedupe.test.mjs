import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 同一条人类消息在同一回合被投两次（第二条带自己的召回正文）的回归面。
//
// 现场证据：活动日志里同一 session+turn 出现两条 refs>0 的「记忆消息已进入宿主历史」，
// 两次召回的 intent 还不一样（commitment / general）——因为原生首步路径用
// contextualQuery，inbound 路径用批次原文，两条路径各召回一次。
//
// 触发条件是时序：注入被接纳时，宿主的 user/message 事件还没到，inbound 条目因此拿不到
// nativeAdmitted、清不出 pending；而接纳分支又无条件删掉了进程内兜底键，下一步就把它当
// 新批次重投。这个文件钉住「记忆消息先到、人类消息后到」这个顺序。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-dedupe-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const state = await import('../lib/state.js')
const inject = await import('../lib/inject.js')
const inbound = await import('../lib/inbound.js')

const handlers = new Map()
const ctx = {
  on: (topic, handler) => { handlers.set(topic, handler); return () => {} },
  get: () => undefined,
  logger: { warn: () => {}, info: () => {}, error: () => {} },
  effect: (fn) => { try { fn() } catch {} },
  slots: { inject: () => {} },
  webServer: { register: () => {} },
}
inject.registerInjection(ctx)
const preStep = handlers.get('agent/pre-step')
const sessionEvent = handlers.get('session/event')

const textOf = (message) => (typeof message?.content === 'string'
  ? message.content
  : (message?.content || []).map((part) => part?.text || '').join(''))
const pluginBlocks = (messages) => (messages || []).filter((message) => message?.source?.kind === 'plugin:dsh-memu-memory').length
const user = (n, text) => ({ id: `u-${n}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const toolResult = (n, text) => ({ id: `t-${n}`, role: 'tool', content: [{ type: 'text', text }] })

function makeSession(id) {
  const cwd = path.join(home, id)
  const binding = state.ensureSession(id, { cwd, agentPreset: 'coding' })
  state.setSessionBinding(id, { useLibrary: true, useGlobal: false })
  const now = new Date().toISOString()
  state.updatePrivateIndex(binding.libraryId, (index) => {
    for (let i = 1; i <= 4; i += 1) {
      index.entries[`mem-${id}-${i}`] = {
        id: `mem-${id}-${i}`, track: 'memory', layer: 'long_term', status: 'active',
        title: `林眠的相机镜头跑焦维修进度 ${i}`,
        content: `林眠的相机镜头送修，报价与工期记录在第 ${i} 条。`,
        visibility: 'shared', disclosure: 'can_tell', owner: 'me',
        createdAt: now, updatedAt: now,
      }
    }
  })
  return { id, cwd }
}

async function step(session, turn, stepNo, messages) {
  const out = await preStep({
    agent: { session: { header: { id: session.id, cwd: session.cwd, agentPreset: 'coding', origin: 'user' } } },
    turn, step: stepNo, signal: { aborted: false },
  }, async () => ({ kind: 'enter', messages }))
  return out?.messages || messages
}

const header = (session) => ({ header: { id: session.id } })

// 只把插件自己那条记忆消息交给宿主（接纳先发生），人类消息事件留到后面。
async function admitMemoryOnly(session, messages) {
  const history = session.messages ||= []
  for (const message of messages) {
    if (message?.source?.kind !== 'plugin:dsh-memu-memory') continue
    if (history.some(item => item.id === message.id)) continue
    history.push(message)
    await sessionEvent(header(session), { type: 'user/message', data: message })
  }
}

async function admitHuman(session, message) {
  const history = session.messages ||= []
  if (history.some(item => item.id === message.id)) return
  history.push(message)
  await sessionEvent(header(session), { type: 'user/message', data: message })
}

function addMemory(session, id, text) {
  const now = new Date().toISOString()
  state.updatePrivateIndex(state.getSessionBinding(session.id).libraryId, index => {
    index.entries[id] = { id, title: text, content: text, track: 'memory', layer: 'long_term', status: 'active',
      visibility: 'shared', disclosure: 'can_tell', owner: 'me', createdAt: now, updatedAt: now }
  })
}

test('a memory block admitted before the host user/message event does not inject twice on the next step', async () => {
  // 关掉跨回合去重，才能看见真正的缺陷：默认 dedupeTurns=16 会把第二次召回吃空，
  // 于是「投了两次」被伪装成「第二次 0 条」。实测那次两次召回都跑在接纳之前，去重没生效。
  state.updateSettings({ dedupeTurns: 0 })
  const session = makeSession('race-order')
  const human = user(1, '林眠的相机镜头维修到哪一步了？')
  const first = await step(session, 301, 1, [human])
  assert.ok(pluginBlocks(first) > 0, 'the first step injects a memory block')

  // 记忆消息先进转录（接纳），人类消息事件后到——这正是实测里漏投的那条时序。
  await admitMemoryOnly(session, first)
  const afterAdmit = state.getSessionBinding(session.id)
  // 设计上这条批次要等宿主证明人类消息真的进了历史才清账（回滚后不能漏投），
  // 所以 pending 仍在；但它已经被投过一次，下一步不许再投。
  assert.equal(afterAdmit.inbound?.pending?.length, 1, 'the batch waits for the host to prove the human message reached history')

  // 工具调用之后的下一步：同一条人类消息不得再产生第二个记忆块。
  const second = await step(session, 301, 2, [...first, toolResult(1, 'qq_send ok')])
  assert.equal(pluginBlocks(second), pluginBlocks(first), 'the next step must not add a second memory block')

  // 宿主补报人类消息后，批次才真正出队。
  await admitHuman(session, human)
  assert.equal(state.getSessionBinding(session.id).inbound?.pending?.length ?? 0, 0, 'the late human event finally clears the batch')
})

test('a native batch that cannot be finished keeps its process-local served mark', async () => {
  const session = makeSession('keep-mark')
  const human = user(2, '林眠的镜头报价多少？')
  const first = await step(session, 302, 1, [human])
  assert.ok(pluginBlocks(first) > 0)

  // 不接纳记忆消息，只让宿主报告人类消息：提案仍是 proposed，条目不该被当成已清账。
  await admitHuman(session, human)
  const binding = state.getSessionBinding(session.id)
  assert.equal(binding.lastInjectedUserMessageId, undefined, 'the one-pass marker still waits for the host to accept the message')

  const second = await step(session, 302, 2, [...first, toolResult(2, 'qq_send ok')])
  assert.equal(pluginBlocks(second), pluginBlocks(first), 'an unadmitted proposal must not be re-injected')
})

test('an accepted native recall stays served across turns, reloads and a late human event', async () => {
  const previous = state.getSettings()
  state.updateSettings({ dedupeTurns: 0, midTurnRecall: false })
  try {
    const session = makeSession('cross-turn-receipt')
    const oldHuman = user('receipt-old', '夜航回声密码是什么')
    addMemory(session, 'mem-receipt-old', '夜航回声密码是紫色风铃')
    const first = await step(session, 401, 1, [oldHuman])
    assert.ok(first.some(message => textOf(message).includes('[mem-receipt-old]')))
    await admitMemoryOnly(session, first)
    await sessionEvent(header(session), { type: 'turn/end', data: { turn: 401, reason: { kind: 'completed' } } })
    state.clearCaches()
    assert.equal(state.getSessionBinding(session.id).inbound.pending[0].memoryAdmission.outcome.admitted, true,
      'the accepted receipt is durable even while human admission is outstanding')

    addMemory(session, 'mem-receipt-new-evidence', '夜航回声密码新增证据是银色船帆')
    addMemory(session, 'mem-receipt-deploy', '部署脚本位于 tools/deploy.mjs')
    const newHuman = user('receipt-new', '部署脚本在哪里')
    const next = await step(session, 402, 1, [newHuman])
    assert.ok(next.some(message => textOf(message).includes('[mem-receipt-deploy]')))
    assert.ok(!next.some(message => textOf(message).includes('[mem-receipt-new-evidence]')))
    await admitHuman(session, newHuman)
    await admitMemoryOnly(session, next)
    assert.equal(pluginBlocks(await step(session, 402, 2, [toolResult('receipt', 'build ok')])), 0,
      'a later tool step must not replay the previous turn query')

    // lastInboundOutcome now belongs to the new human; the old receipt must still finish.
    await admitHuman(session, oldHuman)
    assert.equal(state.getSessionBinding(session.id).inbound.pending.length, 0)
    assert.equal(pluginBlocks(await step(session, 403, 2, [toolResult('receipt-late', 'build ok')])), 0)
  } finally {
    state.updateSettings({ dedupeTurns: previous.dedupeTurns, midTurnRecall: previous.midTurnRecall })
  }
})

test('legacy unadmitted native backlog cannot start recall from a pure tool step', async () => {
  const session = makeSession('legacy-backlog')
  const stale = user('legacy', '夜航回声密码是什么')
  inbound.ingestInboundBatch({ sessionId: session.id, batch: {
    type: inbound.INBOUND_TYPE, version: 1, producer: 'host.user', batchId: 'old-step',
    messages: [inbound.nativeInboundMessage(stale)],
  } })
  addMemory(session, 'mem-legacy-query', '夜航回声密码是紫色风铃')
  addMemory(session, 'mem-legacy-deploy', '部署脚本位于 tools/deploy.mjs')
  const fresh = user('legacy-fresh', '部署脚本在哪里')
  const first = await step(session, 411, 1, [fresh])
  assert.ok(first.some(message => textOf(message).includes('[mem-legacy-deploy]')))
  await admitHuman(session, fresh)
  await admitMemoryOnly(session, first)
  assert.equal(pluginBlocks(await step(session, 411, 2, [toolResult('legacy-tool', 'build ok')])), 0)
  const pending = state.getSessionBinding(session.id).inbound.pending
  assert.equal(pending.length, 1, 'unproven input remains queued rather than being silently deleted')
  assert.equal(pending[0].id, stale.id)
  assert.equal(pending[0].nativeAdmitted, undefined)
})

test('a rejected native proposal remains retryable when the exact human message returns', async () => {
  const session = makeSession('retry-exact-human')
  const human = user('retry-exact', '林眠的相机镜头维修到哪一步了')
  const first = await step(session, 421, 1, [human])
  assert.ok(first.some(message => textOf(message).includes('[mem-retry-exact-human-1]')))
  await sessionEvent(header(session), { type: 'turn/end', data: { turn: 421, reason: { kind: 'error' } } })
  assert.equal(state.getSessionBinding(session.id).inbound.pending[0].memoryAdmission, undefined)
  const retried = await step(session, 422, 1, [human])
  assert.ok(retried.some(message => textOf(message).includes('[mem-retry-exact-human-1]')))
  await admitHuman(session, human)
  await admitMemoryOnly(session, retried)
  assert.equal(state.getSessionBinding(session.id).inbound.pending.length, 0)
})

for (const stepNo of [1, 2]) {
  for (const limit of ['messages', 'images', 'bytes']) {
    test(`native recall survives a full ${limit} journal on step ${stepNo} without dropping old input`, async () => {
      const session = makeSession(`full-${limit}-${stepNo}`)
      const count = limit === 'messages' ? 32 : limit === 'images' ? 8 : 22
      const image = n => ({ type: 'image', attachment: { attachmentId: `queue-image-${n}`,
        mediaType: 'image/png', bytes: 1, width: 1, height: 1 } })
      const backlog = Array.from({ length: count }, (_, i) => {
        const message = user(`old-${i}`, limit === 'bytes' ? 'x'.repeat(4000) : 'unadmitted old input')
        if (limit === 'images') message.content.push(image(i))
        return inbound.nativeInboundMessage(message)
      })
      inbound.ingestInboundBatch({ sessionId: session.id, batch: {
        type: inbound.INBOUND_TYPE, version: 1, producer: 'host.user', batchId: 'full-journal', messages: backlog,
      } })
      const before = structuredClone(state.getSessionBinding(session.id).inbound.pending)
      const human = user(`current-${limit}-${stepNo}`, '部署脚本位置在哪里？' + (limit === 'bytes' ? 'q'.repeat(3989) : ''))
      if (limit === 'images') human.content.push(image('new'))
      const id = `mem-full-${limit}-${stepNo}`
      addMemory(session, id, '部署脚本位置在 tools/deploy.mjs')
      const out = await step(session, 501, stepNo, [human])
      assert.ok(out.some(message => textOf(message).includes(`[${id}]`)), 'current input must recall the actual saved memory')
      assert.ok(out.includes(human), 'the host human message remains intact')
      assert.match(state.getSessionBinding(session.id).lastInboundError, /journal is full/)
      assert.deepEqual(state.getSessionBinding(session.id).inbound.pending, before, 'no unproven backlog is dropped or admitted')
      await admitMemoryOnly(session, out)
      await admitHuman(session, human)
      assert.deepEqual(state.getSessionBinding(session.id).inbound.pending, before)
      assert.equal(pluginBlocks(await step(session, 501, stepNo + 1, [toolResult('full', 'done')])), 0,
        'tool output cannot replay the stale backlog')
      const repeated = await step(session, 502, 1, [human])
      assert.equal(repeated.filter(message => message.source?.kind === 'plugin:dsh-memu-memory'
        && !textOf(message).startsWith('<memory-guide ')).length, 0,
        'admitted current input remains deduplicated; the independent guide may still be needed')
    })
  }
}

test.after(() => {
  try { state.flushState() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})
