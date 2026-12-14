import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 逾期与过时的收尾：过期草稿的保留期归档、逾期承诺的周期提示，
// 以及整理任务书里的欠账清单。三者都只做"标出来"，不替人裁决事实。

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-stale-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const cycle = await import('../lib/cycle.js')
const activity = await import('../lib/activity-log.js')
const privateMod = await import('../lib/private.js')

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

function dayKey(offsetDays) {
  const date = new Date()
  date.setDate(date.getDate() + offsetDays)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function isoDaysAgo(days) {
  return new Date(Date.now() - days * 86_400_000).toISOString()
}

function bindingFor(sessionId, folder) {
  return state.ensureSession(sessionId, { cwd: path.join(home, folder), agentPreset: 'coding' })
}

function putEntry(binding, id, patch = {}) {
  const index = state.loadPrivateIndex(binding.libraryId)
  index.entries[id] = {
    track: 'memory',
    layer: 'long_term',
    title: id,
    content: 'body of ' + id,
    status: 'active',
    createdAt: isoDaysAgo(20),
    updatedAt: isoDaysAgo(20),
    ...patch,
  }
  state.savePrivateIndex(binding.libraryId, index)
}

function entryOf(binding, id) {
  return state.loadPrivateIndex(binding.libraryId).entries[id]
}

test('expired drafts are archived after the retention window, never deleted', () => {
  const binding = bindingFor('stale-archive', 'proj-archive')
  putEntry(binding, 'draft-old', { layer: 'short_term', status: 'expired', expiredAt: isoDaysAgo(40), expiresAt: isoDaysAgo(40) })
  putEntry(binding, 'draft-legacy', { layer: 'short_term', status: 'expired', expiresAt: isoDaysAgo(45) })
  putEntry(binding, 'draft-fresh', { layer: 'short_term', status: 'expired', expiredAt: isoDaysAgo(5), expiresAt: isoDaysAgo(5) })
  putEntry(binding, 'still-active', { layer: 'short_term', expiresAt: isoDaysAgo(1) })

  const sweep = memory.archiveExpiredDrafts()
  const archived = new Set(sweep.archived.map((row) => row.id))
  assert.ok(archived.has('draft-old'), 'past the retention window → archived')
  assert.ok(archived.has('draft-legacy'), 'legacy expired rows fall back to expiresAt')
  assert.equal(archived.has('draft-fresh'), false, 'inside the retention window → left for promotion')
  assert.equal(archived.has('still-active'), false, 'a live draft is not touched')

  const old = entryOf(binding, 'draft-old')
  assert.equal(old.status, 'archived')
  assert.ok(old.archivedAt)
  assert.ok(old.content.includes('body of draft-old'), 'archiving keeps the text')
  assert.equal(entryOf(binding, 'draft-fresh').status, 'expired', 'status is unchanged while inside the window')
})

test('the cycle honors configurable draft retention and records a quiet lifecycle check once per day', () => {
  const binding = bindingFor('stale-config', 'proj-config')
  const now = Date.now()
  putEntry(binding, 'draft-config', { layer: 'short_term', status: 'expired', expiredAt: isoDaysAgo(8), expiresAt: isoDaysAgo(8) })
  state.updateSettings({ expiredDraftRetentionDays: 7 })
  cycle.runShortTermPass(null, { now })
  assert.equal(entryOf(binding, 'draft-config').status, 'archived')
  assert.equal(state.getCycleState().lastLifecycleCheck.retentionDays, 7)
  const first = state.getCycleState().lastLifecycleCheck.at
  cycle.runShortTermPass(null, { now: now + 60_000 })
  assert.equal(state.getCycleState().lastLifecycleCheck.at, first)
  cycle.runShortTermPass(null, { now: now + 25 * 3_600_000 })
  assert.notEqual(state.getCycleState().lastLifecycleCheck.at, first)
  state.updateSettings({ expiredDraftRetentionDays: 30 })
})

test('overdueOpenCommitments only returns open commitments past due by the threshold', () => {
  const binding = bindingFor('stale-overdue', 'proj-overdue')
  putEntry(binding, 'owes-10d', { commitment: { action: '陪复习', counterparty: '主人', due_at: dayKey(-10), status: 'open' } })
  putEntry(binding, 'owes-2d', { commitment: { action: '买猫粮', due_at: dayKey(-2), status: 'open' } })
  putEntry(binding, 'due-tomorrow', { commitment: { action: '交周报', due_at: dayKey(1), status: 'open' } })
  putEntry(binding, 'already-done', { commitment: { action: '回消息', due_at: dayKey(-9), status: 'done' } })
  putEntry(binding, 'marginal', { marginalized: true, commitment: { action: '旧账', due_at: dayKey(-9), status: 'open' } })

  const rows = memory.overdueOpenCommitments({ libraryId: binding.libraryId, minOverdueDays: 7 })
  const ids = rows.map((row) => row.id)
  assert.deepEqual(ids, ['owes-10d'])
  assert.equal(rows[0].daysOverdue, 10)

  const loose = memory.overdueOpenCommitments({ libraryId: binding.libraryId, minOverdueDays: 0 }).map((row) => row.id)
  assert.ok(loose.includes('owes-2d'), 'minOverdueDays=0 lists every overdue promise')
  assert.equal(loose.includes('due-tomorrow'), false)
  assert.equal(loose.includes('already-done'), false)
  assert.equal(loose.includes('marginal'), false)
})

test('the cycle notes open promises from day three and never closes them itself', () => {
  const binding = bindingFor('stale-pass', 'proj-pass')
  putEntry(binding, 'promise-1', { title: '陪主人复习', commitment: { action: '陪复习', counterparty: '主人', due_at: dayKey(-12), status: 'open' } })
  putEntry(binding, 'promise-2', { title: '寄相册', commitment: { action: '寄相册', due_at: dayKey(-8), status: 'open' } })

  putEntry(binding, 'promise-3', { title: '送票', commitment: { action: '送票', due_at: dayKey(-3), status: 'open' } })
  putEntry(binding, 'promise-4', { title: '送书', commitment: { action: '送书', due_at: dayKey(-2), status: 'open' } })
  const start = Date.now()
  const first = cycle.runOverdueReviewPass(null, { now: start })
  assert.deepEqual(first.rows.filter(row => row.libraryId === binding.libraryId).map(row => row.id), ['promise-1', 'promise-2', 'promise-3'])
  assert.ok(first.noted >= 2, 'both promises are past the threshold')
  const entry = activity.listEvents({ kind: 'check', limit: 50 }).find((row) => String(row.message).includes('欠账待结案'))
  assert.ok(entry, 'a check entry is written to the activity log')
  assert.ok(entry.detail.ids.includes('promise-1'))

  const second = cycle.runOverdueReviewPass(null, { now: Date.now() })
  assert.equal(second.noted, 0, 'the same day must not repeat the note')

  const dayFour = cycle.runOverdueReviewPass(null, { now: start + 86_400_000 })
  assert.deepEqual(dayFour.rows.filter(row => row.libraryId === binding.libraryId).map(row => row.id), ['promise-4'])
  const thirdDay = cycle.runOverdueReviewPass(null, { now: start + 3 * 86_400_000 })
  assert.deepEqual(thirdDay.rows.filter(row => row.libraryId === binding.libraryId).map(row => row.id), ['promise-2', 'promise-3'])
  const later = cycle.runOverdueReviewPass(null, { now: start + 8 * 86_400_000 })
  assert.ok(later.noted >= 2, 'after the repeat window it comes back')

  assert.equal(entryOf(binding, 'promise-1').commitment.status, 'open', 'status is evidence-driven, never auto-closed')
})

test('the consolidation catalog lists overdue promises so the worker can close them with evidence', () => {
  const binding = bindingFor('stale-catalog', 'proj-catalog')
  putEntry(binding, 'catalog-owe', {
    title: '答应陪主人复习',
    commitment: { action: '陪复习', counterparty: '主人', due_at: dayKey(-5), status: 'open' },
  })
  const event = privateMod.memoryCatalogEvent({ ...binding, sessionId: 'stale-catalog' })
  assert.ok(event, 'the catalog event is produced')
  const text = String(event.data?.content?.[0]?.text || '')
  assert.ok(text.includes('欠账'), 'the catalog carries an overdue section')
  assert.ok(text.includes('[catalog-owe]'))
  assert.ok(text.includes('已逾期 5 天'))
  assert.ok(text.includes('对 主人：陪复习'))
  assert.ok(text.includes('done'), 'the instruction names the closing statuses')

  // The library-wide scan is context-free, so the catalog must pass the binding's
  // session or context-scoped promises silently drop out of the brief.
  state.setSessionBinding('stale-catalog', { memoryContext: { characterId: 'stale-catalog' }, scopeKey: 'stale-catalog' })
  putEntry(binding, 'catalog-scoped', {
    title: '频道里的约定',
    context: { characterId: 'stale-catalog' },
    commitment: { action: '频道约定', due_at: dayKey(-3), status: 'open' },
  })
  const scoped = privateMod.memoryCatalogEvent({ ...state.getSessionBinding('stale-catalog'), sessionId: 'stale-catalog' })
  const scopedText = String(scoped.data?.content?.[0]?.text || '')
  assert.ok(scopedText.includes('[catalog-scoped]'), 'context-scoped overdue entries stay in the catalog')
})

test('expired-draft retention never archives another layer or a held business state', () => {
  const binding = bindingFor('stale-layers', 'proj-layers')
  const now = Date.parse('2026-11-06T12:00:00Z')
  for (const [id, patch] of Object.entries({
    'expired-long': { layer: 'long_term', status: 'expired' },
    'expired-pin': { layer: 'must_remember', status: 'expired' },
    'held-short': { layer: 'short_term', status: 'pending_review' },
    'replaced-short': { layer: 'short_term', status: 'superseded' },
    'retained-short': { layer: 'short_term', status: 'expired' },
  })) putEntry(binding, id, { ...patch, expiredAt: '2026-09-01T00:00:00Z', expiresAt: '2026-09-01T00:00:00Z' })
  const rows = memory.archiveExpiredDrafts({ now }).archived.filter(row => row.libraryId === binding.libraryId)
  assert.deepEqual(rows.map(row => row.id), ['retained-short'])
  assert.equal(entryOf(binding, 'retained-short').archivedAt, new Date(now).toISOString())
  assert.equal(entryOf(binding, 'expired-long').status, 'expired')
  assert.equal(entryOf(binding, 'expired-pin').status, 'expired')
  assert.equal(entryOf(binding, 'held-short').status, 'pending_review')
  assert.equal(entryOf(binding, 'replaced-short').status, 'superseded')
})

test('maintenance sees expired windows and drafts while recall and protected boundaries remain closed', () => {
  const now = Date.parse('2026-11-06T12:00:00Z')
  const entry = { layer: 'short_term', status: 'active', valid_from: '2026-10-01', valid_to: '2026-11-01', expiresAt: '2026-11-02T00:00:00Z' }
  assert.equal(memory.isMemoryEligible(entry, { now }), false)
  assert.equal(memory.isMaintenanceEligible(entry, { now }), true)
  assert.equal(memory.isMaintenanceEligible({ ...entry, status: 'expired' }, { now }), true)
  assert.equal(memory.isMaintenanceEligible({ ...entry, status: 'fragment' }, { now }), true)
  for (const patch of [
    ...['pending_review', 'superseded', 'archived', 'suppressed'].map(status => ({ status })),
    { status: 'expired', layer: 'long_term' }, { visibility: 'secret' },
    { disclosure: 'never_say' }, { disclosure: 'only_if_asked' }, { valid_from: '2026-11-07' },
  ]) assert.equal(memory.isMaintenanceEligible({ ...entry, ...patch }, { now }), false, JSON.stringify(patch))
  const scoped = { ...entry, context: { characterId: 'someone-else' } }
  assert.equal(memory.visibleToSession(scoped, null), false, 'context is a separate mandatory caller gate')
})

test('candidate selectors can exclude reviewed rows before limit and return the complete pool', () => {
  const binding = bindingFor('stale-fair', 'proj-fair')
  const now = Date.parse('2026-11-06T12:00:00Z')
  for (let i = 0; i < 25; i += 1) putEntry(binding, 'candidate-' + String(i).padStart(2, '0'), {
    commitment: { action: '复查第' + i + '件事', due_at: '2026-10-01', status: 'open' },
  })
  putEntry(binding, 'window-ended', { valid_to: '2026-10-01', commitment: { action: '过时窗口', due_at: '2026-10-01', status: 'open' } })
  putEntry(binding, 'scoped', { context: { characterId: 'elsewhere' }, commitment: { action: '别处的事', due_at: '2026-10-01', status: 'open' } })
  putEntry(binding, 'private-boundary', { disclosure: 'only_if_asked', commitment: { action: '等待明确询问', due_at: '2026-10-01', status: 'open' } })
  const opts = { libraryId: binding.libraryId, now, minOverdueDays: 0 }
  const defaultRows = memory.overdueOpenCommitments(opts)
  assert.equal(defaultRows.length, 20)
  assert.equal(memory.overdueOpenCommitments({ ...opts, allCandidates: true }).length, 25)
  assert.equal(memory.overdueOpenCommitments({ ...opts, limit: Infinity }).length, 25)
  const reviewed = defaultRows.map(row => row.id)
  const rest = memory.overdueOpenCommitments({ ...opts, excludeIds: reviewed, limit: 1 })
  assert.equal(rest.length, 1)
  assert.equal(reviewed.includes(rest[0].id), false)
  const maintenance = memory.overdueOpenCommitments({ ...opts, maintenance: true, allCandidates: true })
  assert.equal(maintenance.length, 26)
  assert.equal(maintenance.some(row => row.id === 'window-ended'), true)
  assert.equal(maintenance.some(row => row.id === 'scoped'), false)
  assert.equal(maintenance.some(row => row.id === 'private-boundary'), false)
  const due = memory.dueCommitments({ ...opts, allCandidates: true })
  assert.equal(due.length, 25)
  assert.equal(memory.dueCommitments({ ...opts, excludeIds: due.slice(0, 24).map(row => row.id), limit: 1 })[0].id, due[24].id)
})
