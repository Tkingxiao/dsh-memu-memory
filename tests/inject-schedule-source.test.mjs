// Regression: host schedule turns are not human turns. A [SCHEDULE REMINDER]
// delivery and a [SCHEDULE CHANGE] notice both arrive as role:user with
// source.kind 'schedule'; on their own they must not trigger memory anchor /
// memory-due / recall nor the standalone memory-guide. Same-batch real human,
// channel-* bridges, an admitted pending inbound batch and non-schedule steps
// keep their behavior. Classification is by source.kind, never by text.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-sched-inject-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const inject = await import('../lib/inject.js')
const inbound = await import('../lib/inbound.js')
const { displayedIds } = await import('./displayed-refs.mjs')

test.after(() => {
  try { state.flushState() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

function mount() {
  const entries = []
  const ctx = {
    logger: { warn() {} },
    inject() {},
    on(event, fn) { const entry = { event, fn }; entries.push(entry); return () => {
      const i = entries.indexOf(entry); if (i >= 0) entries.splice(i, 1)
    } },
  }
  inject.registerInjection(ctx)
  const pre = entries.find((entry) => entry.event === 'agent/pre-step')
  assert.ok(pre, 'registerInjection must register an agent/pre-step listener')
  return async function run(payload, decision) {
    return pre.fn(payload, async () => decision)
  }
}

const SEED = 'mem-sched-seed'
function seedPinned(binding) {
  const index = state.loadPrivateIndex(binding.libraryId)
  index.entries[SEED] = {
    track: 'memory', layer: 'must_remember', title: '发布窗口备忘',
    content: 'deploy token rotates Friday night', status: 'active',
    pinReason: 'test', pinSource: 'user_explicit',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }
  state.savePrivateIndex(binding.libraryId, index)
}

const message = (id, kind, text, form) => ({ id, role: 'user', source: { kind, ...(form ? { form } : {}) }, content: [{ type: 'text', text }] })
const textOf = (m) => String(m?.content?.[0]?.text || '')
const guideCount = (out) => (out.messages || []).filter((m) => String(m?.source?.kind || '') === 'plugin:dsh-memu-memory'
  && textOf(m).startsWith('<memory-guide')).length

function payloadFor(id, cwd) {
  return { agent: { session: { header: { id, cwd, agentPreset: 'coding', origin: 'user' } } }, turn: 1, step: 1, signal: { aborted: false } }
}

test('schedule-only step (REMINDER + CHANGE, source.kind=schedule) injects nothing', async () => {
  const id = 'sched-only'
  const cwd = path.join(home, id)
  const binding = state.ensureSession(id, { cwd, agentPreset: 'coding' })
  seedPinned(binding)
  const run = mount()
  const change = message(id + '-c', 'schedule', '[SCHEDULE CHANGE] build task changed')
  const reminder = message(id + '-r', 'schedule', '[SCHEDULE REMINDER] reminder_prompt_json: "%s"')
  const decision = { kind: 'enter', messages: [change, reminder] }
  const out = await run(payloadFor(id, cwd), decision)
  assert.deepEqual(out.messages.map((m) => m.id), [change.id, reminder.id], 'no message added')
  assert.deepEqual(displayedIds(id, out.messages), [], 'no memory id reaches the model on a schedule-only turn')
  assert.equal(guideCount(out), 0, 'no guide')
  assert.ok(textOf(out.messages[0]).startsWith('[SCHEDULE CHANGE]'), 'schedule text untouched')
  assert.ok(textOf(out.messages[1]).startsWith('[SCHEDULE REMINDER]'), 'schedule text untouched')
})

test('schedule + co-batched harness notices + old recall/guide + form:notice still injects nothing new', async () => {
  const id = 'sched-notices'
  const cwd = path.join(home, id)
  const binding = state.ensureSession(id, { cwd, agentPreset: 'coding' })
  seedPinned(binding)
  const run = mount()
  const schedule = message(id + '-s', 'schedule', '[SCHEDULE CHANGE] notice')
  const runtime = message(id + '-rt', 'runtime-context', 'runtime context line')
  const time = message(id + '-t', 'time-context', 'time context line')
  const skill = message(id + '-sk', 'skill-catalog', 'skill catalog line')
  const oldGuide = message(id + '-g', 'plugin:dsh-memu-memory', '<memory-guide rules="v0">old rules</memory-guide>', 'notice')
  const oldRecall = message(id + '-rc', 'plugin:dsh-memu-memory', '<memory-context scope="private">- [mem-old] old</memory-context>', 'recall')
  const taskNotice = message(id + '-tn', 'plugin:dsh-memu-memory', '[dsh-memu-memory] background task notice', 'notice')
  const decision = { kind: 'enter', messages: [schedule, runtime, time, skill, oldGuide, oldRecall, taskNotice] }
  const out = await run(payloadFor(id, cwd), decision)
  assert.deepEqual(out.messages.map((m) => m.id), decision.messages.map((m) => m.id), 'nothing added or removed')
  assert.ok(!displayedIds(id, out.messages).includes(SEED), 'a pre-existing recall block is not a fresh injection')
  assert.equal(guideCount(out), 1, 'the old guide is left as-is, not replaced')
  assert.ok(textOf(out.messages.find((m) => m.id === oldGuide.id)).startsWith('<memory-guide rules="v0">'), 'old guide unchanged')
})

test('a batch with a real human + schedule notices processes the human and places the block right after it', async () => {
  const id = 'sched-human'
  const cwd = path.join(home, id)
  const binding = state.ensureSession(id, { cwd, agentPreset: 'coding' })
  seedPinned(binding)
  const run = mount()
  const change = message(id + '-c', 'schedule', '[SCHEDULE CHANGE] notice')
  const user = message(id + '-u', 'user', 'please remember the release window is Friday ten pm')
  const reminder = message(id + '-r', 'schedule', '[SCHEDULE REMINDER] reminder')
  const decision = { kind: 'enter', messages: [change, user, reminder] }
  const out = await run(payloadFor(id, cwd), decision)
  const userIdx = out.messages.findIndex((m) => m.id === user.id)
  assert.ok(userIdx >= 0)
  assert.ok(textOf(out.messages[userIdx]).includes('release window is Friday ten pm'), 'human words preserved')
  const after = out.messages[userIdx + 1]
  assert.ok(after && String(after?.source?.kind || '') === 'plugin:dsh-memu-memory'
    && !textOf(after).startsWith('<memory-guide'), 'memory block immediately after the human')
  assert.ok(displayedIds(id, out.messages).includes(SEED), 'real human turn still delivers memory')
  assert.equal(guideCount(out), 1, 'guide delivered on a real human step')
  assert.ok(textOf(out.messages.find((m) => m.id === reminder.id)).startsWith('[SCHEDULE REMINDER]'), 'schedule text preserved')
})

test('schedule + a channel-* bridge in the same batch still treats the bridge as human', async () => {
  const id = 'sched-channel'
  const cwd = path.join(home, id)
  const binding = state.ensureSession(id, { cwd, agentPreset: 'coding' })
  seedPinned(binding)
  const run = mount()
  const schedule = message(id + '-s', 'schedule', '[SCHEDULE REMINDER] reminder')
  const channel = message(id + '-ch', 'channel-qq', 'a bridged human message about the launch plan')
  const decision = { kind: 'enter', messages: [schedule, channel] }
  const out = await run(payloadFor(id, cwd), decision)
  assert.ok(displayedIds(id, out.messages).includes(SEED), 'channel bridge counts as a human turn and delivers memory')
  assert.equal(guideCount(out), 1, 'guide delivered because a human (channel) is present')
})

test('a source.kind=user message whose text starts with [SCHEDULE REMINDER] is still human (no text matching)', async () => {
  const id = 'user-text-schedule'
  const cwd = path.join(home, id)
  const binding = state.ensureSession(id, { cwd, agentPreset: 'coding' })
  seedPinned(binding)
  const run = mount()
  const user = message(id + '-u', 'user', '[SCHEDULE REMINDER] this line is typed by the human, not the host')
  const out = await run(payloadFor(id, cwd), { kind: 'enter', messages: [user] })
  assert.ok(displayedIds(id, out.messages).includes(SEED), 'genuine user text keeps its human treatment')
  assert.equal(guideCount(out), 1, 'guide delivered for the real user turn')
})

test('schedule + admitted pending inbound: inbound recall injects and the fresh guide branch is preserved', async () => {
  const id = 'sched-inbound'
  const cwd = path.join(home, id)
  const binding = state.ensureSession(id, { cwd, agentPreset: 'coding' })
  seedPinned(binding)
  const session = { header: { id, cwd, agentPreset: 'coding', origin: 'user' } }
  const run = mount()
  // Stage an admitted external human batch in the inbound journal (no model call).
  inbound.observeInboundEvent({}, session, {
    type: 'tool/result',
    data: {
      turn: 1, step: 1,
      message: { role: 'tool', source: { kind: 'tool', callId: 'call-1' }, toolCallId: 'call-1', content: [{ type: 'text', text: 'opaque' }] },
      meta: { memoryInbound: {
        type: inbound.INBOUND_TYPE, version: 1, producer: 'transport.example', batchId: 'b-1',
        messages: [{ id: 'inb-1', role: 'user', content: [{ type: 'text', text: '发布窗口 deploy token 在哪里' }] }],
      } },
    },
  })
  assert.ok((state.getSessionBinding(id).inbound.pending || []).length >= 1, 'pending inbound staged')
  const schedule = message(id + '-s', 'schedule', '[SCHEDULE REMINDER] reminder')
  const out = await run(payloadFor(id, cwd), { kind: 'enter', messages: [schedule] })
  assert.ok(displayedIds(id, out.messages).includes(SEED), 'admitted inbound human batch still gets memory')
  assert.equal(guideCount(out), 1, 'guide preserved: a fresh recall block was injected this step')
})

test('a non-schedule harness-only step keeps the original guide behavior', async () => {
  const id = 'harness-only'
  const cwd = path.join(home, id)
  state.ensureSession(id, { cwd, agentPreset: 'coding' })
  const run = mount()
  const runtime = message(id + '-rt', 'runtime-context', 'runtime context line')
  const time = message(id + '-t', 'time-context', 'time context line')
  const out = await run(payloadFor(id, cwd), { kind: 'enter', messages: [runtime, time] })
  assert.deepEqual(displayedIds(id, out.messages), [], 'no human => no memory block')
  assert.equal(guideCount(out), 1, 'guide still delivers without schedule (unchanged behavior)')
})
