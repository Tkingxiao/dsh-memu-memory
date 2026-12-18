import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-softfade-int-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')

test.after(() => {
  state.flushState()
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

function setup(tag, context = {}) {
  const cwd = path.join(home, 'ws-' + tag)
  const sessionId = 'sf-' + tag
  state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  if (Object.keys(context).length) state.setSessionBinding(sessionId, { memoryContext: context })
  return { sessionId, exec: { agent: { session: { header: { id: sessionId, cwd, agentPreset: 'coding' } } } }, binding: state.getSessionBinding(sessionId) }
}

test('attention weight is written at creation, defaults neutral and multiplies decay base', async () => {
  const { exec, binding } = setup('attention', { characterId: 'char-alice' })
  const plain = await memory.privateRemember({ exec, content: '普通的项目记录，没有提到任何角色名字。', title: '普通记录', source: 'inferred' })
  assert.equal(typeof plain.entry.attentionWeight, 'number')
  assert.ok(plain.entry.attentionWeight >= 0.8 && plain.entry.attentionWeight <= 1.25)
  const mentioned = await memory.privateRemember({ exec, content: 'char-alice 说下周要交设计稿，这是冲她来的事。', title: '设计稿截止', source: 'user_said', speakerId: 'char-alice' })
  assert.equal(mentioned.entry.attention, 'mentioned')
  assert.equal(mentioned.entry.attentionWeight, 1.15)
  // Legacy entries without attentionWeight behave as 1.0: compare decay strengths.
  const base = memory.decayStrength({ strength: 0.8, updatedAt: new Date().toISOString(), createdAt: new Date().toISOString(), layer: 'long_term' })
  const weighted = memory.decayStrength({ strength: 0.8, attentionWeight: 1.15, updatedAt: new Date().toISOString(), createdAt: new Date().toISOString(), layer: 'long_term' })
  assert.ok(Math.abs(weighted / base - 1.15) < 0.02, `${weighted} vs ${base}`)
  const bad = memory.decayStrength({ strength: 0.8, attentionWeight: 0, updatedAt: new Date().toISOString(), createdAt: new Date().toISOString(), layer: 'long_term' })
  assert.ok(Math.abs(bad / base - 0.8) < 0.02)
  assert.equal(memory.isMemoryEligible({ status: 'active', layer: 'long_term' }), true)
  assert.ok(binding.libraryId)
})

test('retentionSoftFade off keeps hard expiry; on fades instead of expiring and preserves body', async () => {
  const { exec, binding } = setup('fade-default')
  const past = new Date(Date.now() - 3_600_000).toISOString()
  const created = await memory.privateRemember({ exec, content: '短期草稿：明天记得问一下部署进度。', title: '短期待办', layer: 'short_term' })
  const setPast = () => {
    const index = state.loadPrivateIndex(binding.libraryId)
    index.entries[created.id].expiresAt = past
    state.savePrivateIndex(binding.libraryId, index)
  }
  setPast()
  const off = memory.expireShortTerm({ now: Date.now() })
  assert.equal(off.expired.some(item => item.id === created.id), true)
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries[created.id].status, 'expired')

  state.updateSettings({ retentionSoftFade: true })
  try {
    const draft = await memory.privateRemember({ exec, content: '第二条短期草稿：后天要交报告。', title: '第二草稿', layer: 'short_term' })
    const index = state.loadPrivateIndex(binding.libraryId)
    index.entries[draft.id].expiresAt = past
    state.savePrivateIndex(binding.libraryId, index)
    const on = memory.expireShortTerm({ now: Date.now() })
    assert.equal(on.faded.some(item => item.id === draft.id), true)
    assert.equal(on.expired.some(item => item.id === draft.id), false)
    const entry = state.loadPrivateIndex(binding.libraryId).entries[draft.id]
    assert.equal(entry.status, 'faded')
    assert.equal(entry.fadeReason, 'short-term-expired-soft')
    assert.equal(entry.content, '第二条短期草稿：后天要交报告。')
    assert.equal(memory.isMemoryEligible(entry, { automatic: true }), false)
    assert.equal(memory.isMemoryEligible(entry, { automatic: false }), false)
    assert.equal(memory.isMemoryEligible(entry, { automatic: false, allowFaded: true }), true)
    assert.equal(entry.layer, 'short_term')
    // 晋升/再激活恢复为 active 并清除淡化元数据。
    const promoted = await memory.privateUpdate({ exec, id: draft.id, layer: 'long_term' })
    assert.equal(promoted.entry.status, 'active')
    assert.equal(promoted.entry.layer, 'long_term')
    assert.equal(promoted.entry.fadedAt, undefined)
    assert.equal(promoted.entry.fadeReason, undefined)
  } finally {
    state.updateSettings({ retentionSoftFade: false })
  }
})

test('protected open-loop short-term entries are not soft-faded', async () => {
  const { exec, binding } = setup('fade-protected')
  state.updateSettings({ retentionSoftFade: true })
  try {
    const created = await memory.privateRemember({
      exec, content: '答应下周帮对方修好构建脚本，还没做完。', title: '未结承诺', layer: 'short_term', openLoop: true,
      commitment: { counterparty: 'team', action: 'fix build script', due_at: '2099-01-01', status: 'open' },
    })
    const index = state.loadPrivateIndex(binding.libraryId)
    index.entries[created.id].expiresAt = new Date(Date.now() - 3_600_000).toISOString()
    state.savePrivateIndex(binding.libraryId, index)
    memory.expireShortTerm({ now: Date.now() })
    assert.notEqual(state.loadPrivateIndex(binding.libraryId).entries[created.id].status, 'faded')
  } finally {
    state.updateSettings({ retentionSoftFade: false })
  }
})
