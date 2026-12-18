import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-quick-wiring-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')
const evidence = await import('../lib/evidence.js')
const quick = await import('../lib/quick-signals.js')
const observer = await import('../lib/session-intelligence.js')

test.after(() => {
  state.flushState()
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test.beforeEach(() => { observer.resetSessionIntelligenceForTests(); quick.resetQuickSignalsForTests() })

function setup(sessionId) {
  const cwd = path.join(home, 'ws-' + sessionId)
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  return { session: { header: { id: sessionId, origin: 'user', cwd } }, binding: state.getSessionBinding(sessionId) }
}

const userEvent = (id, text) => ({ type: 'user/message', data: { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } })

test('quick signals stay off by default and never call the model', async () => {
  const { session, binding } = setup('qs-off')
  let calls = 0
  observer.ingestSessionEvent(session, userEvent('u0', '请记住：以后不要在群里提蓝色钥匙。'))
  const result = await observer.flushQuickSignals('qs-off', { modelCall: () => { calls += 1; return '{}' } })
  // 默认关闭时消息不会入队，因此冲刷返回 empty；无论哪种都不会调用模型。
  assert.ok(['disabled', 'empty'].includes(result.skipped))
  assert.equal(calls, 0)
  assert.equal(quick.getQuickSignalsAnnotation(binding.libraryId, 'qs-off'), null)
})

test('enabled batch annotates with validated quotes, stores sidecar only and respects min interval', async () => {
  const { session, binding } = setup('qs-on')
  state.updateSettings({ quickSignalsEnabled: true, quickSignalsMinIntervalSec: 20 })
  try {
    let calls = 0
    const modelCall = ({ user }) => {
      calls += 1
      assert.match(user, /以后不要在群里提蓝色钥匙/)
      return '```json\n' + JSON.stringify({
        addressee: 'user',
        explicitLimits: [{ text: '不要在群里提蓝色钥匙', quote: '以后不要在群里提蓝色钥匙' }, { text: '伪造', quote: '这句话不在原话里' }],
        ruleClaims: [{ quote: '以后不要在群里提蓝色钥匙' }],
        commitments: [],
        sensitivity: 'private',
      }) + '\n```'
    }
    const now = Date.parse('2026-12-17T12:00:00+08:00')
    observer.ingestSessionEvent(session, userEvent('u1', '请记住：以后不要在群里提蓝色钥匙。'), { now })
    const first = await observer.flushQuickSignals('qs-on', { settings: state.getSettings(), modelCall, now })
    assert.equal(first.skipped, null)
    assert.equal(first.annotation.explicitLimits.length, 1)
    assert.equal(first.annotation.explicitLimits[0].text, '不要在群里提蓝色钥匙')
    assert.equal(first.annotation.explicitLimits[0].quote, '以后不要在群里提蓝色钥匙')
    assert.equal(first.annotation.sensitivity, 'private')
    assert.equal(calls, 1)
    const stored = quick.getQuickSignalsAnnotation(binding.libraryId, 'qs-on')
    assert.equal(stored.explicitLimits[0].quote, '以后不要在群里提蓝色钥匙')
    // 证据层照常记录，但绝不直接创建记忆条目。
    assert.equal(evidence.evidenceStats(binding.libraryId).records, 1)
    assert.equal(Object.keys(state.loadPrivateIndex(binding.libraryId).entries).length, 0)

    // 20 秒内第二批被预算/间隔跳过且保留队列；推进时间后成功并消耗第二批。
    observer.ingestSessionEvent(session, userEvent('u2', '第二条：以后不要在群里提蓝色钥匙。'), { now: now + 1000 })
    const skipped = await observer.flushQuickSignals('qs-on', { settings: state.getSettings(), modelCall, now: now + 5000 })
    assert.equal(skipped.skipped, 'interval')
    assert.equal(calls, 1)
    // 跨过同一分钟窗口（每会话每分钟最多一次）后成功消耗第二批。
    const later = await observer.flushQuickSignals('qs-on', { settings: state.getSettings(), modelCall, now: now + 65_000 })
    assert.equal(later.skipped, null)
    assert.equal(calls, 2)
    assert.equal((await observer.flushQuickSignals('qs-on', { settings: state.getSettings(), modelCall, now: now + 120_000 })).skipped, 'empty')
  } finally {
    state.updateSettings({ quickSignalsEnabled: false })
  }
})

test('turn/end triggers background flush with the injected fake model runner', async () => {
  const { session, binding } = setup('qs-turn')
  state.updateSettings({ quickSignalsEnabled: true, quickSignalsMinIntervalSec: 0 })
  try {
    let calls = 0
    observer.setQuickSignalsModelCall(async () => {
      calls += 1
      return { addressee: 'user', explicitLimits: [{ text: '记住这条', quote: '以后只在这里回复' }], ruleClaims: [], commitments: [] }
    })
    observer.ingestSessionEvent(session, { type: 'turn/start', data: { turn: 1 } })
    observer.ingestSessionEvent(session, userEvent('u-turn', '以后只在这里回复'))
    observer.ingestSessionEvent(session, { type: 'turn/end', data: { turn: 1 } })
    for (let i = 0; i < 40 && calls === 0; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(calls, 1)
    await new Promise(resolve => setTimeout(resolve, 10))
    const stored = quick.getQuickSignalsAnnotation(binding.libraryId, 'qs-turn')
    assert.equal(stored.explicitLimits[0].quote, '以后只在这里回复')
    assert.equal(Object.keys(state.loadPrivateIndex(binding.libraryId).entries).length, 0)
  } finally {
    state.updateSettings({ quickSignalsEnabled: false })
    observer.setQuickSignalsModelCall(null)
  }
})
