import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memu-reminder-fair-'))
process.env.DSH_MEMU_HOME = home
const state = await import('../lib/state.js')
const { buildCommitmentNudge } = await import('../lib/inject.js')
const NOW = Date.parse('2026-11-29T07:00:00Z')
let serial = 0
function fixture(count) {
  const id = 'reminder-' + serial++
  const binding = state.ensureSession(id, { cwd: path.join(home, id), agentPreset: 'coding' })
  state.updatePrivateIndex(binding.libraryId, index => {
    for (let i = 0; i < count; i++) index.entries['mem-r-' + i] = {
      title: 'task ' + i, content: 'synthetic task', status: 'active', layer: 'long_term',
      createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
      commitment: { action: 'task ' + i, status: 'open', due_at: '2026-11-15' },
    }
  })
  return { id, binding: state.getSessionBinding(id) }
}
test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })

test('reminder quota rotates beyond the oldest three and only displayed IDs cool down', () => {
  const { id, binding } = fixture(25)
  const seen = new Set()
  for (let round = 0; round < 25; round++) {
    const pack = buildCommitmentNudge(binding, { ...state.getSettings(), openLoopRemindDays: 7 }, id, { now: new Date(NOW) })
    for (const key of pack.ids) {
      assert.equal(seen.has(key), false)
      seen.add(key)
      binding.openLoopRemindedAt = { ...(binding.openLoopRemindedAt || {}), [key]: new Date(NOW).toISOString() }
    }
  }
  assert.equal(seen.size, 25)
  assert.equal(buildCommitmentNudge(binding, state.getSettings(), id, { now: new Date(NOW) }).text, '')
})

test('overdue reminders respect the configured interval while unseen entries remain eligible', () => {
  const { id, binding } = fixture(1)
  binding.openLoopRemindedAt = { 'mem-r-0': '2026-11-28T07:00:00Z' }
  assert.equal(buildCommitmentNudge(binding, { ...state.getSettings(), openLoopRemindDays: 7 }, id, { now: new Date(NOW) }).text, '')
  assert.ok(buildCommitmentNudge(binding, { ...state.getSettings(), openLoopRemindDays: 0 }, id, { now: new Date(NOW) }).ids.includes('mem-r-0'))
})

test('an ISO deadline passed within this day is labelled overdue and admission persists its clock', () => {
  const { id, binding } = fixture(1)
  state.updatePrivateIndex(binding.libraryId, index => { index.entries['mem-r-0'].commitment.due_at = '2026-11-29T06:30:00Z' })
  const pack = buildCommitmentNudge(binding, state.getSettings(), id, { now: new Date(NOW) })
  assert.match(pack.text, /已逾期（不足 1 天）/)
  state.markInjectedRefs(id, [], 1, { messageId: 'accepted-reminder', actions: { nudgeIds: pack.ids } })
  assert.ok(state.getSessionBinding(id).openLoopRemindedAt['mem-r-0'])
})
