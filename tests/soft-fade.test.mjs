import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-soft-fade-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')
const fade = await import('../lib/soft-fade.js')

test.after(() => {
  try { state.flushState() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

const NOW = Date.parse('2026-12-17T12:00:00Z')
const PAST = new Date(NOW - 60_000).toISOString()
const FUTURE = new Date(NOW + 60_000).toISOString()
const enabled = { retentionSoftFade: true }
const disabled = { retentionSoftFade: false }

function expiredEntry(extra = {}) {
  return {
    layer: 'short_term',
    status: 'active',
    title: '清单',
    content: 'BODY 正文保留',
    expiresAt: PAST,
    createdAt: '2026-12-14T00:00:00Z',
    updatedAt: '2026-12-14T00:00:00Z',
    tags: ['a'],
    ...extra,
  }
}

test('retentionSoftFade 在 state 默认 false，且只有严格 true 才启用软淡化', () => {
  assert.equal(state.DEFAULT_SETTINGS.retentionSoftFade, false)
  assert.equal(state.getSettings().retentionSoftFade, false)
  assert.equal(fade.softFadeEnabled(), false)
  assert.equal(fade.softFadeEnabled(undefined), false)
  assert.equal(fade.softFadeEnabled({}), false)
  assert.equal(fade.softFadeEnabled({ retentionSoftFade: 'true' }), false)
  assert.equal(fade.softFadeEnabled({ retentionSoftFade: 1 }), false)
  assert.equal(fade.softFadeEnabled(enabled), true)

  state.updateSettings({ retentionSoftFade: true })
  try {
    assert.equal(state.getSettings().retentionSoftFade, true)
    assert.equal(fade.softFadeEnabled(state.getSettings()), true)
  } finally {
    state.updateSettings({ retentionSoftFade: false })
  }
  assert.equal(state.getSettings().retentionSoftFade, false)
})

test('shouldSoftFade 需要开关、已到期的 active short_term 与有效截止时间', () => {
  const entry = expiredEntry()
  assert.equal(fade.shouldSoftFade(entry, { now: NOW }), false)
  assert.equal(fade.shouldSoftFade(entry, { now: NOW, settings: disabled }), false)
  assert.equal(fade.shouldSoftFade(entry, { now: NOW, settings: {} }), false)
  assert.equal(fade.shouldSoftFade(entry, { now: NOW, settings: enabled }), true)
  assert.equal(fade.shouldSoftFade(expiredEntry({ expiresAt: FUTURE }), { now: NOW, settings: enabled }), false)
  assert.equal(fade.shouldSoftFade(expiredEntry({ expiresAt: new Date(NOW).toISOString() }), { now: NOW, settings: enabled }), true, 'deadline == now 视为到期')
  assert.equal(fade.shouldSoftFade(expiredEntry({ expiresAt: 'not-a-date' }), { now: NOW, settings: enabled }), false)
  assert.equal(fade.shouldSoftFade(expiredEntry({ expiresAt: undefined }), { now: NOW, settings: enabled }), false)
  assert.equal(fade.shouldSoftFade(expiredEntry(), { now: new Date(NOW), settings: enabled }), true)
  assert.equal(fade.shouldSoftFade(expiredEntry(), { now: Number.NaN, settings: enabled }), false)
  assert.equal(fade.shouldSoftFade(expiredEntry(), { now: 'bad', settings: enabled }), false)
  assert.equal(fade.shouldSoftFade(null, { now: NOW, settings: enabled }), false)
  assert.equal(fade.shouldSoftFade(undefined, { now: NOW, settings: enabled }), false)
})

test('软淡化只处理 active short_term，绝不作用于 must_remember 及其他状态', () => {
  for (const layer of ['long_term', 'must_remember', undefined, '']) {
    assert.equal(fade.shouldSoftFade(expiredEntry({ layer }), { now: NOW, settings: enabled }), false, String(layer))
  }
  for (const status of ['archived', 'suppressed', 'expired', 'pending_review', 'superseded', 'fragment', 'faded']) {
    assert.equal(fade.shouldSoftFade(expiredEntry({ status }), { now: NOW, settings: enabled }), false, status)
  }
  const pinned = { layer: 'must_remember', status: 'active', title: '永久', content: 'PIN', expiresAt: PAST }
  assert.equal(fade.shouldSoftFade(pinned, { now: NOW, settings: enabled }), false)
  assert.deepEqual(fade.fadeEntry(pinned, NOW), pinned)
  assert.equal(fade.fadeEntry(pinned, NOW).status, 'active')
  assert.equal(fade.isSoftFade(pinned), false)
})

test('未结案承诺与旧 openLoop 线索受保护，不参与软淡化', () => {
  const openCommitment = expiredEntry({ commitment: { status: 'open', action: '核对清单' } })
  assert.equal(fade.shouldSoftFade(openCommitment, { now: NOW, settings: enabled }), false)
  assert.equal(fade.isSoftFadeProtected(openCommitment), true)

  const legacyOpen = expiredEntry({ openLoop: true })
  assert.equal(fade.shouldSoftFade(legacyOpen, { now: NOW, settings: enabled }), false)
  assert.equal(fade.isSoftFadeProtected(legacyOpen), true)

  const done = expiredEntry({ commitment: { status: 'done', action: '核对清单' }, openLoop: false })
  assert.equal(fade.shouldSoftFade(done, { now: NOW, settings: enabled }), true)
  const cancelled = expiredEntry({ commitment: { status: 'cancelled', action: '核对清单' } })
  assert.equal(fade.shouldSoftFade(cancelled, { now: NOW, settings: enabled }), true)

  // 即使有已成结的 commitment，残留的 openLoop=true 仍按保护处理
  const staleFlag = expiredEntry({ commitment: { status: 'done', action: 'x' }, openLoop: true })
  assert.equal(fade.shouldSoftFade(staleFlag, { now: NOW, settings: enabled }), false)

  assert.equal(fade.isSoftFadeProtected({
    layer: 'short_term', status: 'active', commitment: { status: 'open', action: 'x' }, expiresAt: '2020-01-01T00:00:00Z',
  }), true)
})

test('fadeEntry 返回淡化副本：保留正文和全部原字段，不改入参，重复调用幂等', () => {
  const entry = expiredEntry({
    id: 'm1',
    attachments: [{ sha256: 'a' }],
    commitment: { status: 'done', action: 'x' },
    attentionWeight: 1.15,
  })
  const snapshot = structuredClone(entry)
  const faded = fade.fadeEntry(entry, NOW)
  assert.notEqual(faded, entry)
  assert.deepEqual(entry, snapshot, '入参不能被修改')
  assert.equal(faded.status, 'faded')
  assert.equal(faded.fadedAt, new Date(NOW).toISOString())
  assert.equal(faded.fadeReason, 'short-term-expired-soft')
  assert.equal(faded.content, entry.content)
  assert.equal(faded.title, entry.title)
  assert.equal(faded.layer, 'short_term')
  assert.equal(faded.expiresAt, PAST)
  assert.deepEqual(faded.attachments, entry.attachments)
  assert.equal(faded.attentionWeight, 1.15)
  assert.deepEqual(
    Object.keys(faded).sort(),
    [...new Set([...Object.keys(entry), 'fadedAt', 'fadeReason'])].sort(),
  )
  assert.equal(fade.isSoftFade(faded), true)
  assert.equal(fade.isSoftFade(entry), false)
  assert.equal(fade.fadeEntry(faded, NOW + 1000), faded, '已淡化条目 no-op')
  assert.equal(fade.fadeEntry(entry, new Date(NOW)).fadedAt, new Date(NOW).toISOString())
})

test('restoreFadedEntry 恢复 active 并移除淡化元数据，其余字段原样保留', () => {
  const faded = fade.fadeEntry(expiredEntry({ id: 'r1' }), NOW)
  const restored = fade.restoreFadedEntry(faded)
  assert.notEqual(restored, faded)
  assert.equal(restored.status, 'active')
  assert.equal('fadedAt' in restored, false)
  assert.equal('fadeReason' in restored, false)
  assert.equal(restored.content, faded.content)
  assert.equal(restored.expiresAt, faded.expiresAt)
  assert.equal(faded.status, 'faded', '入参不能被修改')
  const active = expiredEntry({ id: 'r2' })
  assert.equal(fade.restoreFadedEntry(active), active)
})

test('淡化条目不进自动召回，只在显式或高相关（>=0.82）时作为末尾候选', () => {
  const faded = fade.fadeEntry(expiredEntry(), NOW)
  const active = expiredEntry()
  assert.equal(fade.isFadedRecallable(active), false)
  assert.equal(fade.isFadedRecallable(faded), false)
  assert.equal(fade.isFadedRecallable(faded, { automatic: true }), false)
  assert.equal(fade.isFadedRecallable(faded, { automatic: true, asked: true }), false)
  assert.equal(fade.isFadedRecallable(faded, { automatic: true, relevance: 1 }), false)
  assert.equal(fade.isFadedRecallable(faded, { asked: true }), true)
  assert.equal(fade.isFadedRecallable(faded, { relevance: 0.82 }), true)
  assert.equal(fade.isFadedRecallable(faded, { relevance: 0.8199 }), false)
  assert.equal(fade.isFadedRecallable(faded, { relevance: 0.95, minRelevance: 0.9 }), true)
  assert.equal(fade.isFadedRecallable(faded, { relevance: '0.85' }), true)
  assert.equal(fade.isFadedRecallable(faded, { relevance: Number.NaN }), false)

  assert.equal(fade.fadedRecallCandidate(active, { relevance: 1 }), false)
  assert.equal(fade.fadedRecallCandidate(faded, { relevance: 0.9 }), true)
  assert.equal(fade.fadedRecallCandidate(faded, { relevance: 0.9, threshold: 0.95 }), false)
  assert.equal(fade.fadedRecallCandidate(faded, { asked: true }), true)
  assert.equal(fade.fadedRecallCandidate(faded, { automatic: true, relevance: 1 }), false)
})

test('fadeLabel 与 softFadeStats 输出稳定形状，常量与契约一致', () => {
  const faded = fade.fadeEntry(expiredEntry(), NOW)
  const active = expiredEntry()
  assert.equal(fade.SOFT_FADE_STATUS, 'faded')
  assert.equal(fade.SOFT_FADE_REASON, 'short-term-expired-soft')
  assert.equal(fade.SOFT_FADE_MIN_RELEVANCE, 0.82)
  assert.equal(fade.fadeLabel(faded), ' · 已淡化')
  assert.equal(fade.fadeLabel(active), '')
  assert.equal(fade.fadeLabel({ status: 'faded' }), ' · 已淡化')
  assert.equal(fade.fadeLabel(null), '')
  assert.deepEqual(fade.softFadeStats([faded, active, { status: 'faded' }, null, undefined]), { faded: 2 })
  assert.deepEqual(fade.softFadeStats([]), { faded: 0 })
  assert.deepEqual(fade.softFadeStats(null), { faded: 0 })
})
