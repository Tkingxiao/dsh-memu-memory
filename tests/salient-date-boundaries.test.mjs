import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-date-boundaries-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const inject = await import('../lib/inject.js')
const wake = await import('../lib/salient-wake.js')
const { fakeScheduleService, wakeContext } = await import('./stubs/dsh-schedule.js')
const local = (y, m, d, hour = 12) => new Date(y, m - 1, d, hour)

test.after(() => {
  try { state.flushState() } finally { fs.rmSync(home, { recursive: true, force: true }) }
})
test.afterEach(() => {
  for (const binding of state.listSessionBindings()) state.deleteSessionBinding(binding.sessionId)
  state.updateSettings({ salientWake: 'off', salientWakeHour: '09:00', salientWakeTimeZone: '' })
})

test('short month-days require real calendar dates while retaining leap-day anniversaries', () => {
  for (const [text, expected] of [['2-29', '02-29'], ['02-29', '02-29'], ['4-30', '04-30'], ['12-31', '12-31']]) {
    assert.equal(memory.normalizeSalientDate(text), expected)
  }
  for (const value of ['02-30', '2-31', '04-31', '06-31', '09-31', '11-31', '00-10', '13-01', '01-00']) {
    assert.equal(memory.normalizeSalientDate(value), null, value)
    assert.equal(memory.salientDateFires(value, local(2028, 3, 1)), false, value)
    assert.equal(memory.salientDaysAhead(value, local(2028, 2, 28)), null, value)
  }
})

test('leap-day anniversaries fire only on an actual leap day, including century boundaries', () => {
  for (const year of [2027, 2028, 2099, 2100, 2400]) {
    for (const [month, day] of [[2, 27], [2, 28], [3, 1]]) {
      const now = local(year, month, day)
      assert.equal(memory.salientDateFires('02-29', now), false, `${year}-${month}-${day}`)
      assert.equal(memory.salientDaysAhead('02-29', now), null, 'anniversaries never acquire a fabricated due date')
    }
  }
  for (const year of [2028, 2400]) assert.equal(memory.salientDateFires('02-29', local(year, 2, 29)), true)
})

test('one-off leap dates keep the existing lead window and invalid dates cannot roll over', () => {
  for (const [day, ahead, fires] of [[27, 2, false], [28, 1, true], [29, 0, true]]) {
    assert.equal(memory.salientDaysAhead('2028-02-29', local(2028, 2, day)), ahead)
    assert.equal(memory.salientDateFires('2028-02-29', local(2028, 2, day)), fires)
  }
  assert.equal(memory.salientDaysAhead('2028-02-29', local(2028, 3, 1)), -1)
  assert.equal(memory.salientDateFires('2028-02-29', local(2028, 3, 1)), false)
  for (const bad of ['2027-02-29', '2100-02-29', '2028-02-30', '2028-04-31']) {
    assert.equal(memory.normalizeSalientDate(bad), null, bad)
    assert.equal(memory.salientDaysAhead(bad, local(Number(bad.slice(0, 4)), 2, 28)), null, bad)
    assert.equal(memory.salientDateFires(bad, local(Number(bad.slice(0, 4)), 3, 1)), false, bad)
  }
  assert.equal(memory.normalizeSalientDate('2400-02-29'), '2400-02-29')
  assert.equal(memory.salientDaysAhead('2027-01-01', local(2026, 12, 31)), 1)
  assert.equal(memory.salientDateFires('2027-01-01', local(2026, 12, 31)), true)
  assert.equal(memory.salientDaysAhead('2028-02-29', new Date(NaN)), null)
  assert.equal(memory.salientDateFires('2028-02-29', new Date(NaN)), false)
})

function fixture(id, salientDate) {
  const binding = state.ensureSession(id, { cwd: path.join(home, id), agentPreset: 'coding' })
  state.updatePrivateIndex(binding.libraryId, index => {
    index.entries['boundary-memory'] = {
      track: 'memory', layer: 'long_term', status: 'active', title: 'Boundary date', content: 'A date boundary fixture.',
      salientDate, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
  })
  return binding
}

test('write and update reject impossible short dates without changing the saved anniversary', async () => {
  const id = 'boundary-write'
  const binding = fixture(id, '02-29')
  const exec = { agent: { session: { header: { id } } } }
  await assert.rejects(() => memory.privateRemember({ exec, title: 'Impossible', content: 'An impossible calendar date.', salientDate: '02-30' }), /salient_date/)
  await assert.rejects(() => memory.privateUpdate({ exec, id: 'boundary-memory', salientDate: '04-31' }), /salient_date/)
  assert.equal(state.readPrivateIndex(binding.libraryId).entries['boundary-memory'].salientDate, '02-29')
})

for (const [year, month, day, matches] of [[2027, 2, 28, false], [2027, 3, 1, false], [2028, 2, 28, false], [2028, 2, 29, true], [2028, 3, 1, false], [2100, 2, 28, false], [2100, 3, 1, false], [2400, 2, 29, true]]) {
  test(`injection and scheduled delivery agree on leap anniversary ${year}-${month}-${day}`, async () => {
    const id = `boundary-${year}-${month}-${day}`
    const binding = fixture(id, '02-29')
    const now = local(year, month, day, 8)
    const block = inject.buildAnniversary(id, binding, now)
    assert.deepEqual(block.ids, matches ? ['boundary-memory'] : [])
    if (matches) {
      assert.match(block.text, /memory-anniversary/)
      assert.doesNotMatch(block.text, /memory-due/)
    }
    state.updateSettings({ salientWake: 'schedule', salientWakeHour: '09:00' })
    const schedule = fakeScheduleService()
    const result = await wake.runSalientWakePass(wakeContext(schedule), { now })
    assert.equal(result.errors || 0, 0)
    const dayKey = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    const today = schedule.calls.create.find(call => call.title === `memu:due:${id}:${dayKey}`)
    assert.equal(Boolean(today), matches)
    if (matches) assert.match(today.prompt, /每年 02-29/)
    if (year === 2028 && month === 2 && day === 28) {
      assert.deepEqual(schedule.calls.create.map(call => call.timing.at.date), ['2028-02-29'], 'advance scheduling does not advance anniversary delivery')
    } else if (!matches) assert.equal(schedule.calls.create.length, 0)
  })
}

test('persisted invalid one-offs are rejected by both injection and scheduled wake', async () => {
  const id = 'boundary-invalid-oneoff'
  const binding = fixture(id, '2027-02-29')
  const now = local(2027, 2, 28, 8)
  assert.deepEqual(inject.buildAnniversary(id, binding, now).ids, [])
  state.updateSettings({ salientWake: 'schedule' })
  const schedule = fakeScheduleService()
  const result = await wake.runSalientWakePass(wakeContext(schedule), { now })
  assert.equal(result.created, 0)
  assert.equal(schedule.calls.create.length, 0)
})
