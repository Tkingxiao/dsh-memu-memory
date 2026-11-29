import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-commitment-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const inject = await import('../lib/inject.js')
const commitment = await import('../lib/commitment.js')

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

const NOW = new Date('2026-11-06T12:00:00+08:00')

let seq = 0
function session(name, sceneTime = '2026-11-06T04:00:00.000Z') {
  seq += 1
  const cwd = path.join(home, 'ws', `${name}-${seq}`)
  const sessionId = `${name}-${seq}`
  state.ensureSession(sessionId, { cwd, agentPreset: 'rp' })
  state.setSessionBinding(sessionId, { sceneTime })
  return {
    sessionId,
    exec: { agent: { session: { header: { id: sessionId, cwd, agentPreset: 'rp' } } } },
  }
}

test('an explicit commitment is normalized and kept in sync with open_loop', async () => {
  const { exec } = session('commit-write')
  const result = await memory.privateRemember({
    exec, title: '答应帮林查机票', content: '我答应明天帮林查去冰岛的机票。',
    sourceKind: 'assistant_said',
    commitment: { counterparty: 'character:lin', action: '查去冰岛的机票', due_at: '2026-11-07', status: 'open' },
  })
  assert.equal(result.entry.openLoop, true)
  assert.deepEqual(result.entry.commitment, {
    counterparty: 'character:lin', action: '查去冰岛的机票', due_at: '2026-11-07',
    status: 'open', closed_by: null, evidence_seq: null,
  })

  const done = await memory.privateUpdate({
    exec, id: result.id,
    commitment: { ...result.entry.commitment, status: 'done', closed_by: 'turn:12', evidence_seq: 12 },
  })
  assert.equal(done.entry.openLoop, false)
  assert.equal(done.entry.commitment.status, 'done')
  assert.equal(done.entry.commitment.closed_by, 'turn:12')
})

test('open_loop marks unfinished work without inventing a promise or borrowing its event date', async () => {
  const { exec } = session('commit-unfinished')
  const opened = await memory.privateRemember({
    exec, title: '讨论还没有结束', content: '昨天讨论的方案还有一个未决问题。', openLoop: true,
    salientDate: '2026-11-05', absoluteDate: '2026-11-05',
  })
  assert.equal(opened.entry.openLoop, true)
  assert.equal(opened.entry.commitment, undefined)
  const closed = await memory.privateUpdate({ exec, id: opened.id, openLoop: false })
  assert.equal(closed.entry.commitment, undefined)
  assert.equal(closed.entry.openLoop, false)
  const reopened = await memory.privateUpdate({ exec, id: opened.id, openLoop: true })
  assert.equal(reopened.entry.commitment, undefined)

  const explicit = await memory.privateRemember({
    exec, title: '承诺还没有期限', content: '昨天答应核对那份名单，但没有约好期限。',
    absoluteDate: '2026-11-05', salientDate: '2026-11-05',
    commitment: { action: '核对名单' },
  })
  assert.equal(explicit.entry.commitment.due_at, null)
})

test('invalid commitments are refused before anything is written', async () => {
  const { exec } = session('commit-invalid')
  await assert.rejects(
    () => memory.privateRemember({ exec, title: '坏承诺', content: '测试。', commitment: { action: 'x', status: 'later' } }),
    /commitment\.status/,
  )
  await assert.rejects(
    () => memory.privateRemember({ exec, title: '坏日期', content: '测试。', commitment: { action: 'x', due_at: '2026-02-30' } }),
    /commitment\.due_at/,
  )
  await assert.rejects(
    () => memory.privateRemember({ exec, title: '没动作', content: '测试。', commitment: { due_at: '2026-11-07' } }),
    /commitment\.action/,
  )
})

test('dueCommitments returns overdue, today and tomorrow only, ordered by due date', async () => {
  const { exec, sessionId } = session('commit-due')
  const overdue = await memory.privateRemember({
    exec, title: '逾期的事', content: '欠着一件事。',
    commitment: { counterparty: 'user', action: '回电话', due_at: '2026-11-04', status: 'open' },
  })
  const today = await memory.privateRemember({
    exec, title: '今天到期', content: '今天要交周报。',
    commitment: { counterparty: 'user', action: '交周报', due_at: '2026-11-06', status: 'open' },
  })
  const tomorrow = await memory.privateRemember({
    exec, title: '明天到期', content: '明天要带伞。',
    commitment: { counterparty: 'user', action: '带伞', due_at: '2026-11-07', status: 'open' },
  })
  const distant = await memory.privateRemember({
    exec, title: '远期约定', content: '下个月再说。',
    commitment: { counterparty: 'user', action: '下月见面', due_at: '2026-12-20', status: 'open' },
  })
  const done = await memory.privateRemember({
    exec, title: '已经兑现', content: '已经做完了。',
    commitment: { counterparty: 'user', action: '已经做完', due_at: '2026-11-04', status: 'done' },
  })
  const binding = state.getSessionBinding(sessionId)
  const due = memory.dueCommitments({ libraryId: binding.libraryId, now: NOW.getTime(), sessionId, limit: 3 })
  assert.deepEqual(due.map((item) => item.id), [overdue.id, today.id, tomorrow.id])
  assert.deepEqual(due.map((item) => item.daysUntil), [-2, 0, 1])
  assert.ok(!due.some((item) => item.id === distant.id), 'a distant promise does not spend the per-turn budget')
  assert.ok(!due.some((item) => item.id === done.id), 'a done commitment is not a reminder')

  const nudge = inject.buildCommitmentNudge(binding, state.getSettings(), sessionId, { now: NOW })
  assert.match(nudge.text, /\[commitment\]/)
  assert.match(nudge.text, /已逾期 2 天/)
  assert.match(nudge.text, /今天到期/)
  assert.match(nudge.text, /明天到期/)
  assert.equal(nudge.ids.length, 3)
  assert.equal(nudge.text.includes(distant.id), false)
})

test('commitment.status outranks the legacy open_loop flag in dueOpenLoops', async () => {
  const { exec, sessionId } = session('commit-authority')
  const { id } = await memory.privateRemember({
    exec, title: '旧布尔值', content: '答应过的事。', openLoop: true, salientDate: '2026-11-01',
  })
  const binding = state.getSessionBinding(sessionId)
  state.updatePrivateIndex(binding.libraryId, (index) => {
    index.entries[id].openLoop = true
    index.entries[id].commitment = {
      counterparty: null, action: '答应过的事', due_at: '2026-11-01',
      status: 'done', closed_by: 'turn:9', evidence_seq: 9,
    }
  })
  const due = memory.dueOpenLoops({
    libraryId: binding.libraryId, now: NOW.getTime(), days: 1, limit: 5,
    includeOverdueDated: true, sessionId,
  })
  assert.equal(due.some((item) => item.id === id), false, 'a done commitment must not resurface as an overdue loop')
  assert.equal(commitment.isOpenThread(state.loadPrivateIndex(binding.libraryId).entries[id]), false)
})

test('commitment patches preserve omitted fields and explicit null clears only the deadline', async () => {
  const { exec } = session('commit-patch')
  const written = await memory.privateRemember({ exec, title: '确认借书归还', content: '承诺替友人确认借书归还的进度。',
    commitment: { action: '归还借书', counterparty: 'friend', due_at: '2026-11-07', status: 'open' } })
  const unchanged = await memory.privateUpdate({ exec, id: written.id, tags: ['repair'] })
  assert.deepEqual(unchanged.entry.commitment, written.entry.commitment)
  const done = await memory.privateUpdate({ exec, id: written.id, commitment: { status: 'done', closed_by: 'turn:8', evidence_seq: 8 } })
  assert.equal(done.entry.commitment.action, '归还借书')
  assert.equal(done.entry.commitment.counterparty, 'friend')
  assert.equal(done.entry.commitment.due_at, '2026-11-07')
  const noDue = await memory.privateUpdate({ exec, id: written.id, commitment: { due_at: null } })
  assert.equal(noDue.entry.commitment.due_at, null)
  assert.equal(noDue.entry.commitment.status, 'done')
  assert.equal(noDue.entry.commitment.closed_by, 'turn:8')
  const clear = await memory.privateUpdate({ exec, id: written.id, commitment: null, openLoop: true })
  assert.equal(clear.entry.commitment, undefined)
  assert.equal(clear.entry.openLoop, false, 'clearing the authoritative object cannot leave a ghost loop')
})

test('reopening either way clears closure evidence and requires a fresh explicit deadline', async () => {
  for (const legacy of [false, true]) {
    const { exec } = session('commit-reopen-' + legacy)
    const written = await memory.privateRemember({ exec, title: '重新承诺整理相册', content: '重新答应把旅行相册整理好。',
      commitment: { action: '整理相册', due_at: '2026-11-01', status: 'done', closed_by: 'turn:2', evidence_seq: 2 } })
    const reopened = await memory.privateUpdate({ exec, id: written.id, ...(legacy ? { openLoop: true } : { commitment: { status: 'open' } }) })
    assert.equal(reopened.entry.commitment.status, 'open')
    assert.equal(reopened.entry.commitment.due_at, null)
    assert.equal(reopened.entry.commitment.closed_by, null)
    assert.equal(reopened.entry.commitment.evidence_seq, null)
    await memory.privateUpdate({ exec, id: written.id, commitment: { status: 'done', closed_by: 'turn:5', evidence_seq: 5 } })
    const redated = await memory.privateUpdate({ exec, id: written.id, commitment: { status: 'open', due_at: '2026-12-01', closed_by: 'stale', evidence_seq: 5 } })
    assert.equal(redated.entry.commitment.due_at, '2026-12-01')
    assert.equal(redated.entry.commitment.closed_by, null)
    assert.equal(redated.entry.commitment.evidence_seq, null)
  }
})

test('stored legacy commitments are read without historical repairs', () => {
  const entry = { openLoop: true, absolute_date: '2026-01-01', commitment: { action: '旧承诺', status: 'open' } }
  const before = JSON.stringify(entry)
  assert.equal(commitment.commitmentOf(entry).due_at, null)
  assert.equal(JSON.stringify(entry), before)
  assert.equal(commitment.normalizeCommitment({ action: 'x', due_at: null }, { fallbackDueAt: '2026-11-01' }).due_at, null)
})

test('maintenance revisions ignore observation bookkeeping and reject stale or concurrent business writes', async () => {
  const { exec, sessionId } = session('commit-cas')
  const written = await memory.privateRemember({ exec, title: '承诺核对采购', content: '承诺核对采购的清单并记录结果。', commitment: { action: '核对采购' } })
  const revision = memory.memoryEntryRevision(written.entry)
  const observed = { ...written.entry, injectCount: 9, lastInjectAt: '2026-01-01', accessCount: 8, lastAccessAt: '2026-01-02', vector: { generation: 'v2' }, vectorPending: true }
  assert.equal(memory.memoryEntryRevision(observed), revision)
  assert.equal(memory.memoryEntryRevision(Object.fromEntries(Object.entries(written.entry).reverse())), revision)
  for (const patch of [{ status: 'archived' }, { openLoop: false }, { commitment: { action: 'changed' } }, { valid_to: '2026-01-01' }, { expiresAt: '2026-01-01' }]) {
    assert.notEqual(memory.memoryEntryRevision({ ...written.entry, ...patch }), revision)
  }
  const both = await Promise.allSettled([
    memory.privateUpdate({ exec, id: written.id, expectedRevision: revision, tags: ['winner-a'] }),
    memory.privateUpdate({ exec, id: written.id, expectedRevision: revision, tags: ['winner-b'] }),
  ])
  assert.equal(both.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(both.find(result => result.status === 'rejected').reason.code, 'MEMORY_CHANGED')
  const binding = state.getSessionBinding(sessionId)
  const current = state.loadPrivateIndex(binding.libraryId).entries[written.id]
  const latestRevision = memory.memoryEntryRevision(current)
  state.updatePrivateIndex(binding.libraryId, index => { index.entries[written.id].status = 'pending_review' })
  await assert.rejects(() => memory.privateUpdate({ exec, id: written.id, expectedRevision: latestRevision, commitment: { status: 'done' } }), { code: 'MEMORY_CHANGED' })
  for (const status of ['active', 'fragment', 'expired', 'archived']) {
    await assert.rejects(() => memory.privateUpdate({ exec, id: written.id, status }), /require review/)
  }
})


test('legacy reminder selection honors ISO instants, does not borrow dates, and returns unique full candidates', () => {
  const { sessionId } = session('commit-loop-iso')
  const binding = state.getSessionBinding(sessionId)
  const now = Date.parse('2026-11-06T12:00:00+08:00')
  state.updatePrivateIndex(binding.libraryId, index => {
    const common = { status: 'active', openLoop: true, title: '比较实际瞬间', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z' }
    index.entries.past = { ...common, commitment: { action: '上午核对', status: 'open', due_at: '2026-11-06T11:00:00+08:00' } }
    index.entries.future = { ...common, createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), commitment: { action: '下午核对', status: 'open', due_at: '2026-11-06T13:00:00+08:00' } }
    index.entries.undated = { ...common, createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), salientDate: '2026-11-01', commitment: { action: '尚未定期', status: 'open', due_at: null } }
    index.entries.hidden = { ...common, context: { characterId: 'other' }, commitment: { action: '另一个角色', status: 'open', due_at: '2026-11-01' } }
  })
  const opts = { libraryId: binding.libraryId, sessionId, now, includeOverdueDated: true, timeZone: 'Asia/Shanghai', allCandidates: true }
  const rows = memory.dueOpenLoops(opts)
  assert.deepEqual(rows.map(row => row.id), ['past'])
  assert.equal(rows[0].recurring, true)
  assert.deepEqual(memory.dueOpenLoops({ ...opts, excludeIds: ['past'] }), [])
  assert.deepEqual(memory.dueOpenLoops({ ...opts, now: Date.parse('2026-11-06T10:00:00+08:00'), skipIds: ['past'] }), [])
  assert.deepEqual(memory.overdueOpenCommitments({ libraryId: binding.libraryId, sessionId, now, minOverdueDays: 0, timeZone: 'Asia/Shanghai' }).map(row => row.id), ['past'])
})
