import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-session-intel-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')
const evidence = await import('../lib/evidence.js')
const social = await import('../lib/social-ledger.js')
const taint = await import('../lib/turn-taint.js')
const observer = await import('../lib/session-intelligence.js')

test.after(() => {
  state.flushState()
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test.beforeEach(() => { observer.resetSessionIntelligenceForTests(); taint.resetTurnTaintForTests() })

function setup(sessionId = 'si-1', extra = {}) {
  const cwd = path.join(home, 'ws-' + sessionId)
  const base = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  if (extra.patch) state.setSessionBinding(sessionId, extra.patch)
  const binding = state.getSessionBinding(sessionId)
  return { cwd, binding, session: { header: { id: sessionId, origin: 'user', cwd } } }
}

const userEvent = (id, text) => ({
  type: 'user/message',
  data: { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
})

test('admitted user, assistant and tool events populate evidence, ledger and turn taint', () => {
  const { binding, session } = setup('si-flow', { patch: { memoryContext: { channelId: 'c1', characterId: 'char1', speakerId: 'alice' } } })
  observer.ingestSessionEvent(session, { type: 'turn/start', data: { turn: 3 } })
  const userResult = observer.ingestSessionEvent(session, userEvent('ev-user-1', '你好，这是原话证据层第一句。'))
  assert.equal(userResult.recorded, true)
  assert.match(userResult.evidence, /^e-[0-9a-f]{16}$/)

  observer.ingestSessionEvent(session, { type: 'tool/call', data: { turn: 3, callId: 'c1', name: 'read_file', arguments: '{}' } })
  const toolResult = observer.ingestSessionEvent(session, {
    type: 'tool/result',
    data: { turn: 3, message: { id: 'tr-1', role: 'tool', toolCallId: 'c1', content: [{ type: 'tool_result', content: [{ type: 'text', text: 'tool output body text for evidence' }] }] } },
  })
  assert.equal(toolResult.recorded, true)
  assert.equal(toolResult.tainted, true)
  assert.equal(taint.turnTaintState('si-flow', { turn: 3 }).tainted, true)
  assert.deepEqual(taint.turnTaintState('si-flow', { turn: 3 }).tools, ['read_file'])

  const assistantResult = observer.ingestSessionEvent(session, {
    type: 'assistant/message',
    data: { turn: 3, step: 1, message: { id: 'am-1', content: [{ type: 'text', text: '助手只把回答写进证据，不存推理。' }, { type: 'tool_use', name: 'x', input: { secret: 'not stored' } }] } },
  })
  assert.equal(assistantResult.recorded, true)

  const listed = evidence.listEvidence(binding.libraryId, { limit: 50 })
  assert.equal(listed.total, 3)
  const roles = listed.items.map(item => item.role)
  assert.deepEqual(roles, ['user', 'tool', 'assistant'])
  const userRow = listed.items.find(item => item.role === 'user')
  assert.equal(userRow.text, '你好，这是原话证据层第一句。')
  assert.equal(userRow.speakerId, 'alice')
  assert.deepEqual(userRow.context, { channelId: 'c1', characterId: 'char1', speakerId: 'alice' })
  const toolRow = listed.items.find(item => item.role === 'tool')
  assert.deepEqual(toolRow.taint, ['tool-output'])
  assert.equal(toolRow.text, 'tool output body text for evidence')
  const assistantRow = listed.items.find(item => item.role === 'assistant')
  assert.equal(assistantRow.text.includes('不存推理'), true)
  assert.equal(JSON.stringify(listed.items).includes('not stored'), false)

  const ledger = social.listSocialLedger(binding.libraryId)
  assert.equal(ledger.presence.length, 1)
  assert.deepEqual(ledger.presence[0].actors, ['alice'])
  assert.deepEqual(ledger.presence[0].scopeKey, { channelId: 'c1', characterId: 'char1' })
  assert.equal(ledger.disclosures.length, 1)
  assert.deepEqual(ledger.disclosures[0].audience, ['alice'])
  assert.equal(ledger.disclosures[0].kind, 'assistant-said')

  // 同一宿主事件重放是幂等的。
  observer.ingestSessionEvent(session, userEvent('ev-user-1', '你好，这是原话证据层第一句。'))
  assert.equal(evidence.listEvidence(binding.libraryId, { limit: 50 }).total, 3)
})

test('plugin/synthetic messages do not enter evidence, and disabled bindings are skipped', () => {
  const { binding, session } = setup('si-filter')
  const before = evidence.evidenceStats(binding.libraryId).records
  observer.ingestSessionEvent(session, { type: 'user/message', data: { id: 'plugin-1', role: 'user', source: { kind: 'plugin:dsh-memu-memory' }, content: [{ type: 'text', text: '注入的记忆规则不该成为证据' }] } })
  observer.ingestSessionEvent(session, { type: 'user/message', data: { id: 'runtime-1', role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'runtime notice' }] } })
  observer.ingestSessionEvent(session, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '' }] } } })
  assert.equal(evidence.evidenceStats(binding.libraryId).records, before)

  state.setSessionBinding('si-filter', { useLibrary: false })
  const disabled = observer.ingestSessionEvent(session, userEvent('ev-off', '库关掉时不应写证据'))
  assert.equal(disabled.recorded, false)
  assert.equal(evidence.evidenceStats(binding.libraryId).records, before)
})

test('malformed or unknown events fail open without throwing', () => {
  const { session } = setup('si-malformed')
  assert.doesNotThrow(() => observer.ingestSessionEvent(session, null))
  assert.doesNotThrow(() => observer.ingestSessionEvent(session, { type: 'unknown/event', data: {} }))
  assert.doesNotThrow(() => observer.ingestSessionEvent({ header: {} }, userEvent('x', 'no session id')))
  assert.doesNotThrow(() => observer.ingestSessionEvent({ header: { id: 'si-malformed', origin: 'subagent' } }, userEvent('y', 'subagent ignored')))
})

test('registerSessionIntelligence subscribes and disposes cleanly', () => {
  const { session } = setup('si-reg')
  const handlers = new Map()
  const ctx = {
    logger: { warn() {} },
    on: (name, fn) => { handlers.set(name, fn); return () => handlers.delete(name) },
  }
  const dispose = observer.registerSessionIntelligence(ctx)
  assert.equal(typeof handlers.get('session/event'), 'function')
  assert.equal(typeof handlers.get('session/disposed'), 'function')
  handlers.get('session/event')(session, { type: 'turn/start', data: { turn: 1 } })
  handlers.get('session/event')(session, userEvent('reg-u1', '通过注册监听器写入证据'))
  assert.equal(evidence.listEvidence(session.header.id ? state.getSessionBinding('si-reg').libraryId : '', { limit: 10 }).total, 1)
  dispose()
  assert.equal(handlers.size, 0)
})
