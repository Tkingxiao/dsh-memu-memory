import test from 'node:test'
import assert from 'node:assert/strict'
import { commitmentDueDate, commitmentDueState, normalizeCommitment, patchCommitment } from '../lib/commitment.js'
import { freshnessSignals, validitySignals } from '../lib/freshness.js'
import { localCalendarDay } from '../lib/temporal.js'

const promise = due_at => normalizeCommitment({ action: '核对截止时刻', status: 'open', due_at })

test('ISO deadlines compare actual instants, including a deadline later on the same day', () => {
  const now = Date.parse('2026-11-06T12:00:00+08:00')
  assert.equal(commitmentDueState(promise('2026-11-06T13:00:00+08:00'), { now, timeZone: 'Asia/Shanghai' }).overdue, false)
  assert.equal(commitmentDueState(promise('2026-11-06T12:00:00+08:00'), { now, timeZone: 'Asia/Shanghai' }).overdue, false)
  const past = commitmentDueState(promise('2026-11-06T11:59:59+08:00'), { now, timeZone: 'Asia/Shanghai' })
  assert.equal(past.overdue, true)
  assert.equal(past.daysUntil, 0, 'the local day label and elapsed instant are separate')
  assert.equal(past.daysOverdue, 0)
  assert.equal(past.dueSoon, true)
})

test('ISO offsets crossing midnight do not compare the UTC date against a local date', () => {
  const now = Date.parse('2026-11-07T04:00:00Z')
  const future = promise('2026-11-06T23:30:00-05:00')
  assert.equal(commitmentDueState(future, { now, timeZone: 'Asia/Shanghai' }).overdue, false)
  assert.equal(commitmentDueState(future, { now, timeZone: 'America/New_York' }).overdue, false)
  assert.equal(commitmentDueDate({ commitment: future }, { timeZone: 'Asia/Shanghai' }), '2026-11-07')
  assert.equal(commitmentDueDate({ commitment: future }, { timeZone: 'America/New_York' }), '2026-11-06')
  const later = commitmentDueState(future, { now: Date.parse('2026-11-08T04:30:01Z'), timeZone: 'America/New_York' })
  assert.equal(later.overdue, true)
  assert.equal(later.daysOverdue, 1)
})

test('date-only deadlines and validity windows share the explicitly selected calendar', () => {
  const now = Date.parse('2026-11-07T00:30:00Z')
  const dateOnly = promise('2026-11-06')
  for (const [timeZone, expired] of [['Asia/Shanghai', true], ['America/Los_Angeles', false]]) {
    assert.equal(commitmentDueState(dateOnly, { now, timeZone }).overdue, expired)
    assert.equal(validitySignals({ valid_to: '2026-11-06' }, { now, timeZone }).valid, !expired)
    assert.equal(freshnessSignals({ salientDate: '2026-11-06' }, { now, timeZone }).stale, expired)
  }
  const hostExpired = localCalendarDay(now) > '2026-11-06'
  assert.equal(commitmentDueState(dateOnly, { now }).overdue, hostExpired)
  assert.equal(validitySignals({ valid_to: '2026-11-06' }, { now }).valid, !hostExpired)
  assert.equal(freshnessSignals({ salientDate: '2026-11-06' }, { now }).stale, hostExpired)
  assert.equal(commitmentDueState(dateOnly, { now, timeZone: 'unknown-zone' }).overdue, hostExpired)
})

test('calendar-only deadlines expire after their day, including daylight-saving changes', () => {
  const due = promise('2026-03-08')
  assert.equal(commitmentDueState(due, { now: '2026-03-09T03:59:59Z', timeZone: 'America/New_York' }).overdue, false)
  const after = commitmentDueState(due, { now: '2026-03-09T04:00:00Z', timeZone: 'America/New_York' })
  assert.equal(after.overdue, true)
  assert.equal(after.daysOverdue, 1)
  assert.equal(validitySignals({ valid_from: '2026-03-09' }, { now: '2026-03-09T03:59:59Z', timeZone: 'America/New_York' }).valid, false)
})

test('supplied now drives classification even at epoch zero or with a historical clock', () => {
  const state = commitmentDueState(promise('1970-01-01T00:00:01Z'), { now: 0, timeZone: 'UTC' })
  assert.equal(state.overdue, false)
  assert.equal(state.daysUntil, 0)
  assert.equal(validitySignals({ valid_to: '1970-01-01' }, { now: 0, timeZone: 'UTC' }).valid, true)
  assert.equal(freshnessSignals({ updatedAt: '1970-01-01T00:00:00Z' }, { now: 0, freshnessDays: 1 }).stale, false)
  assert.equal(freshnessSignals({ updatedAt: '1970-01-01T00:00:00Z' }, { now: 86400000, freshnessDays: 1 }).stale, true)
})

test('explicit null remains an undated promise and invalid dates never become overdue', () => {
  for (const status of [null, '']) {
    const reopened = patchCommitment({ action: 'old', status: 'done', due_at: '2026-01-01', closed_by: 'old', evidence_seq: 3 }, { status })
    assert.equal(reopened.status, 'open')
    assert.equal(reopened.due_at, null)
    assert.equal(reopened.closed_by, null)
    assert.equal(reopened.evidence_seq, null)
  }
  assert.equal(promise(null).due_at, null)
  assert.equal(commitmentDueState(promise(null), { now: 0 }).overdue, false)
  assert.equal(validitySignals({ valid_to: '2026-02-30' }, { now: '2026-12-01', timeZone: 'UTC' }).valid, true)
  assert.equal(freshnessSignals({ salientDate: '2026-02-30' }, { now: '2026-12-01', timeZone: 'UTC' }).stale, false)
  assert.equal(commitmentDueState(promise('2026-01-01'), { now: 'invalid' }).overdue, false)
})
