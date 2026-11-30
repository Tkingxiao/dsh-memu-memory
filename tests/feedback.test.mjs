import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { feedbackAccessFactor } from '../lib/feedback.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-feedback-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const { registerTools } = await import('../lib/tools.js')
let serial = 0
const fixture = (extra = {}) => {
  const sessionId = 'feedback-' + (++serial)
  const binding = state.ensureSession(sessionId, { cwd: path.join(home, sessionId), agentPreset: 'coding' })
  const exec = { agent: { session: { header: { id: sessionId } } } }
  const entry = { title: '反馈合成条目', content: '仅用于独立回归的合成内容。', status: 'active', layer: 'long_term', source: 'user_said', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...extra }
  state.updatePrivateIndex(binding.libraryId, index => { index.entries['mem-feedback'] = entry })
  return { binding: { ...binding, sessionId }, exec, entry, read: () => state.loadPrivateIndex(binding.libraryId).entries['mem-feedback'] }
}
test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })

test('feedback multiplier applies confirm, deny and access caps in the same unit', () => {
  assert.equal(feedbackAccessFactor({}), 1)
  assert.ok(Math.abs(feedbackAccessFactor({ accessCount: 100, feedback: { confirm: 100, deny: 100 } }) - 1.2) < 1e-12)
  assert.equal(feedbackAccessFactor({ feedback: { confirm: 2 } }), 1.1)
  assert.equal(feedbackAccessFactor({ feedback: { deny: 1 } }), 0.8)
})

test('confirm changes strength without refreshing factual timestamps, and cache sees direct counter changes', () => {
  const f = fixture()
  const before = memory.decayStrength(f.read())
  const result = memory.privateFeedback({ exec: f.exec, id: 'mem-feedback', verdict: 'confirm', reason: '用户明确确认了这条合成事实。' })
  assert.equal(result.entry.feedback.confirm, 1)
  assert.equal(result.entry.updatedAt, f.entry.updatedAt)
  assert.equal(result.entry.content, f.entry.content)
  assert.ok(memory.decayStrength(f.read()) > before)
  const value = { ...f.read(), feedback: { confirm: 0, deny: 0 } }
  const weak = memory.decayStrength(value)
  value.feedback.confirm = 3
  assert.ok(memory.decayStrength(value) > weak)
})

test('two denials marginalize without deleting, archiving, lowering layer or deleting pin evidence', () => {
  const f = fixture({ layer: 'must_remember', pinReason: '有效的合成约束依据', pinSource: 'user_explicit', recallPenalty: 0.2 })
  for (let index = 0; index < 2; index++) memory.privateFeedback({ exec: f.exec, id: 'mem-feedback', verdict: 'deny', reason: '用户明确否认这条合成事实。' })
  const entry = f.read()
  assert.equal(entry.feedback.deny, 2)
  assert.equal(entry.marginalized, true)
  assert.equal(entry.status, 'active')
  assert.equal(entry.layer, 'must_remember')
  assert.equal(entry.pinReason, f.entry.pinReason)
  assert.equal(entry.recallPenalty, undefined)
  assert.equal(memory.decayStrength(entry), 0.2)
  memory.privateFeedback({ exec: f.exec, id: 'mem-feedback', verdict: 'confirm', reason: '用户后来确认，但并未请求撤销边缘化。' })
  assert.equal(f.read().marginalized, true)
})

test('irrelevant records context feedback without claiming the fact was denied', () => {
  const f = fixture()
  memory.privateFeedback({ exec: f.exec, id: 'mem-feedback', verdict: 'irrelevant', reason: '用户表示此刻谈论另一主题。' })
  assert.equal(f.read().feedback.confirm, 0)
  assert.equal(f.read().feedback.deny, 0)
  assert.equal(f.read().feedback.lastVerdict, 'irrelevant')
  assert.equal(f.read().marginalized, undefined)
})

test('feedback validates input, content CAS, visibility and bound-library scope', () => {
  const f = fixture()
  const saved = structuredClone(f.read())
  const revision = memory.memoryEntryRevision(saved)
  assert.throws(() => memory.privateFeedback({ exec: f.exec, id: 'mem-feedback', verdict: 'invented', reason: 'x' }), /verdict/)
  assert.throws(() => memory.privateFeedback({ exec: f.exec, id: 'mem-feedback', verdict: 'confirm', reason: '' }), /reason/)
  state.updatePrivateIndex(f.binding.libraryId, index => { index.entries['mem-feedback'].title += '已修订' })
  assert.throws(() => memory.privateFeedback({ exec: f.exec, id: 'mem-feedback', verdict: 'deny', reason: '明确否认', expectedRevision: revision }), { code: 'MEMORY_CHANGED' })
  assert.equal(f.read().feedback, undefined)
  state.setSessionBinding(f.binding.sessionId, { useLibrary: false })
  assert.throws(() => memory.privateFeedback({ exec: f.exec, id: 'mem-feedback', verdict: 'deny', reason: '明确否认' }), /off|disabled/)
  assert.throws(() => memory.privateFeedback({ id: 'mem-feedback', verdict: 'deny', reason: '明确否认' }), /bound session/)
})

test('feedback tool is registered and exposes no global or foreign-library write option', async () => {
  const tools = []
  const dispose = registerTools({ tools: { register: tool => { tools.push(tool); return () => {} } }, logger: { warn() {} } })
  try {
    const tool = tools.find(row => row.name === 'memu_private_feedback')
    assert.ok(tool)
    assert.equal(tool.parameters.libraryId, undefined)
    assert.deepEqual(tool.parameters.verdict.enum, ['confirm', 'deny', 'irrelevant'])
    const f = fixture()
    assert.match(await tool.execute({ id: 'mem-feedback', verdict: 'confirm', reason: '用户明确确认了。' }, f.exec), /confirm=1/)
  } finally { dispose() }
})
