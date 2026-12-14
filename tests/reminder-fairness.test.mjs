import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memu-reminder-fair-'))
process.env.DSH_MEMU_HOME = home
const state = await import('../lib/state.js')
const { buildAnniversary, buildCommitmentNudge, buildOpenLoopNudge } = await import('../lib/inject.js')
const { dueCommitments, dueOpenLoops, isMemoryEligible } = await import('../lib/memory.js')
const { localCalendarDay } = await import('../lib/temporal.js')
const DAY = 86_400_000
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
    const pack = buildCommitmentNudge(binding, state.getSettings(), id, { now: new Date(NOW) })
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
  assert.equal(buildCommitmentNudge(binding, { ...state.getSettings(), overdueCommitmentRemindDays: 7 }, id, { now: new Date(NOW) }).text, '')
  assert.ok(buildCommitmentNudge(binding, { ...state.getSettings(), overdueCommitmentRemindDays: 1 }, id, { now: new Date(NOW) }).ids.includes('mem-r-0'))
})

test('pre-deadline admission never postpones first overdue, then both reminder paths respect the full 72 hours', () => {
  const { id, binding } = fixture(1)
  const due = new Date(2026, 10, 29, 12).getTime()
  const key = 'mem-r-0'
  state.updatePrivateIndex(binding.libraryId, index => {
    const entry = index.entries[key]
    entry.openLoop = true
    entry.salientDate = localCalendarDay(due)
    entry.commitment.due_at = new Date(due).toISOString()
  })
  const settings = state.getSettings()
  const check = (now, expect) => {
    assert.deepEqual(buildAnniversary(id, binding, new Date(now)).ids, [])
    assert.deepEqual(buildOpenLoopNudge(binding, settings, id, { now }).ids, [])
    assert.deepEqual(buildCommitmentNudge(binding, settings, id, { now }).ids, expect ? [key] : [])
  }
  check(due - 2 * DAY, false)
  check(due - DAY, true)
  binding.openLoopRemindedAt = { [key]: new Date(due - DAY).toISOString() }
  check(due - 3600000, true)
  binding.openLoopRemindedAt[key] = new Date(due - 3600000).toISOString()
  check(due, false)
  check(due + 1, true)
  binding.openLoopRemindedAt[key] = new Date(due + 1).toISOString()
  check(due + 2, false)
  check(due + 3 * DAY, false)
  check(due + 3 * DAY + 1, true)
})

test('calendar deadlines change phase at local midnight, and overdue intervals slow at 15 and 31 days', () => {
  const { id, binding } = fixture(1)
  const key = 'mem-r-0'
  const check = (days, elapsedDays, expect, settings = state.getSettings()) => {
    const now = new Date(2026, 10, 15 + days, 12).getTime()
    binding.openLoopRemindedAt = { [key]: new Date(now - elapsedDays * DAY).toISOString() }
    assert.deepEqual(buildCommitmentNudge(binding, settings, id, { now }).ids, expect ? [key] : [])
  }
  check(1, 1, true)
  check(14, 3, true)
  check(15, 6, false)
  check(15, 7, true)
  check(30, 7, true)
  check(31, 13, false)
  check(31, 14, true)
  check(31, 14, false, { ...state.getSettings(), overdueCommitmentRemindDays: 21 })
})

test('an expired draft only lends its open action to reminders, preserving all visibility and validity gates', () => {
  const { id, binding } = fixture(1)
  state.updatePrivateIndex(binding.libraryId, index => {
    const entry = index.entries['mem-r-0']
    Object.assign(entry, { layer: 'short_term', expiresAt: new Date(NOW).toISOString(), title: 'old-title', content: 'old-body' })
    for (const [key, patch] of Object.entries({
      'mem-swept': { status: 'expired' },
      held: { status: 'pending_review' }, hidden: { context: { characterId: 'other' } }, archived: { status: 'archived' },
      invalid: { valid_to: '2026-11-20' }, suppressed: { status: 'suppressed' }, superseded: { status: 'superseded' },
      silent: { disclosure: 'never_say' }, asked: { disclosure: 'only_if_asked' }, secret: { visibility: 'secret' },
      finished: { commitment: { ...entry.commitment, status: 'done' } },
    })) index.entries[key] = { ...entry, ...patch }
  })
  const options = { sessionId: id, libraryId: binding.libraryId, now: NOW, allCandidates: true, includeOverdueDated: true }
  for (const rows of [dueCommitments(options), dueOpenLoops(options)]) {
    assert.deepEqual(rows.map(item => item.id).sort(), ['mem-r-0', 'mem-swept'])
    assert.doesNotMatch(JSON.stringify(rows), /old-title|old-body/)
  }
  const pack = buildCommitmentNudge(binding, state.getSettings(), id, { now: NOW })
  assert.deepEqual(pack.ids.sort(), ['mem-r-0', 'mem-swept'])
  assert.match(pack.text, /task 0/)
  assert.doesNotMatch(pack.text, /old-title|old-body/)
  const stored = state.loadPrivateIndex(binding.libraryId).entries['mem-swept']
  assert.equal(isMemoryEligible(stored, { now: NOW }), false)
  assert.equal(stored.content, 'old-body')
})

test('an ISO deadline passed within this day is labelled overdue and admission persists its clock', () => {
  const { id, binding } = fixture(1)
  state.updatePrivateIndex(binding.libraryId, index => { index.entries['mem-r-0'].commitment.due_at = '2026-11-29T06:30:00Z' })
  const pack = buildCommitmentNudge(binding, state.getSettings(), id, { now: new Date(NOW) })
  assert.match(pack.text, /已逾期（不足 1 天）/)
  state.markInjectedRefs(id, [], 1, { messageId: 'accepted-reminder', actions: { nudgeIds: pack.ids } })
  assert.ok(state.getSessionBinding(id).openLoopRemindedAt['mem-r-0'])
})
