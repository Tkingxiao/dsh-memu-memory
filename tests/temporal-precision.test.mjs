import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseTemporalExpression, hasTemporalHint, resolveQueryDates } from '../lib/temporal.js'

const NOW = new Date('2026-11-06T04:00:00Z')
for (const [text, precision, prefix] of [
  ['明年', 'year', '2027'], ['去年', 'year', '2025'], ['前年', 'year', '2024'], ['后年', 'year', '2028'],
  ['月初', 'month', '2026-11'], ['月底', 'month', '2026-11'], ['下个月', 'month', '2026-12'], ['上个月', 'month', '2026-10'],
  ['年初', 'year', '2026'], ['明年底', 'year', '2027'], ['2027年', 'year', '2027'], ['2027年2月', 'month', '2027-02'],
  ['明年5月', 'month', '2027-05'],
]) {
  test(`partial date keeps its true precision: ${text}`, () => {
    assert.equal(hasTemporalHint(text), true)
    const parsed = parseTemporalExpression(text, { now: NOW })
    assert.ok(parsed)
    assert.equal(parsed.absoluteDate, null)
    assert.equal(parsed.precision, precision)
    assert.equal(parsed.datePrefix, prefix)
    assert.deepEqual(resolveQueryDates(text, { now: NOW }), [prefix])
  })
}

test('relative year/month expressions with explicit days still resolve valid days', () => {
  assert.equal(parseTemporalExpression('明年5月3日', { now: NOW }).absoluteDate, '2027-05-03')
  assert.equal(parseTemporalExpression('上个月15号', { now: NOW }).absoluteDate, '2026-10-15')
  assert.equal(parseTemporalExpression('明年2月30号', { now: NOW }), null)
  assert.equal(parseTemporalExpression('下个月', { now: new Date('2026-12-31T04:00:00Z') }).datePrefix, '2027-01')
})

test('relative periods cross year and leap boundaries without inventing a day', () => {
  for (const [text, now, prefix, precision] of [
    ['下个月复诊', '2027-12-31T04:00:00Z', '2028-01', 'month'],
    ['上个月对账', '2028-01-01T04:00:00Z', '2027-12', 'month'],
    ['下个月底', '2028-01-31T04:00:00Z', '2028-02', 'month'],
    ['明年体检', '2028-02-29T04:00:00Z', '2029', 'year'],
    ['前年旧事', '2028-01-01T04:00:00Z', '2026', 'year'],
    ['明年年底', '2026-12-31T04:00:00Z', '2027', 'year'],
  ]) {
    const options = { now: new Date(now) }
    const result = parseTemporalExpression(text, options)
    assert.equal(hasTemporalHint(text), true, text)
    assert.equal(result.absoluteDate, null, text)
    assert.equal(result.precision, precision, text)
    assert.deepEqual(resolveQueryDates(text, options), [prefix], text)
  }
})

test('invalid leap days stay unresolved instead of becoming a month, year or rolled day', () => {
  for (const [text, now] of [
    ['2027年2月29日', '2026-11-06T04:00:00Z'],
    ['2100-02-29', '2099-11-06T04:00:00Z'],
    ['明年2月29日', '2028-11-06T04:00:00Z'],
    ['下个月29号', '2027-01-31T04:00:00Z'],
    ['上个月31号', '2028-03-31T04:00:00Z'],
  ]) {
    const options = { now: new Date(now) }
    assert.equal(hasTemporalHint(text), true, text)
    assert.equal(parseTemporalExpression(text, options), null, text)
    assert.deepEqual(resolveQueryDates(text, options), [], text)
  }
  assert.equal(parseTemporalExpression('明年2月29日', { now: new Date('2027-11-06T04:00:00Z') }).absoluteDate, '2028-02-29')
  assert.equal(parseTemporalExpression('2400年2月29日', { now: NOW }).absoluteDate, '2400-02-29')
})

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-temporal-precision-'))
process.env.DSH_MEMU_HOME = home
const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const activity = await import('../lib/activity-log.js')
state.ensureSession('precision', { cwd: path.join(home, 'precision'), agentPreset: 'coding' })
state.setSessionBinding('precision', { sceneTime: NOW.toISOString() })
const exec = { agent: { session: { header: { id: 'precision' } } } }
test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })

test('write paths never turn year/month prose into an absolute day', async () => {
  for (const text of ['明年体检', '前年旧事', '月初对账', '下个月复诊']) {
    const result = await memory.privateRemember({ exec, title: text, content: text + '，这里只知道期间，没有具体日。' })
    assert.equal(result.entry.absolute_date, undefined)
    assert.ok(['year', 'month'].includes(result.entry.date_precision))
    assert.equal(result.entry.salientDate ?? null, null)
  }
  const saved = await memory.privateRemember({ exec, title: '原日程', content: '原先确定在明天交付。' })
  assert.equal(saved.entry.absolute_date, '2026-11-07')
  const changed = await memory.privateUpdate({ exec, id: saved.id, title: '改期未定', content: '现在改到明年处理，仅知道年份。' })
  assert.equal(changed.entry.absolute_date, undefined, 'a partial rewrite clears an unsupported old exact day')
  assert.equal(changed.entry.date_precision, 'year')
})

test('unresolved date hints emit a privacy-safe warning instead of silently inventing a day', async () => {
  const secretText = '下周再谈私密合成计划XYZ。'
  const result = await memory.privateRemember({ exec, title: '待定安排', content: secretText })
  assert.equal(result.entry.absolute_date, undefined)
  assert.equal(result.entry.date_precision, 'unknown')
  const event = activity.listEvents({}).find(row => row.detail?.code === 'TEMPORAL_PARSE_UNRESOLVED')
  assert.ok(event)
  assert.equal(event.level, 'warn')
  assert.equal(event.ok, false)
  assert.equal(JSON.stringify(event).includes(secretText), false)
})
