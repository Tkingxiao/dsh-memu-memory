import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-continuity-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const continuity = await import('../lib/continuity.js')
const shortRefs = await import('../lib/short-refs.js')

test.after(() => {
  state.flushState()
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

function seed(libraryId, id, entry) {
  const index = state.loadPrivateIndex(libraryId)
  index.entries[id] = {
    layer: 'long_term', title: 'title ' + id, content: 'body ' + id, status: 'active',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...entry,
  }
  state.savePrivateIndex(libraryId, index)
}

test('continuity header is deterministic and shows now, previous activity and gap', () => {
  const now = new Date('2026-12-17T12:30:00+08:00')
  const header = continuity.buildContinuityHeader({ now, previousActivityAt: '2026-12-16T12:30:00+08:00' })
  assert.match(header.text, /<memory-continuity>/)
  assert.match(header.text, /现在：2026-12-17 12:30/)
  assert.match(header.text, /上次在这里聊：2026-12-16 12:30（1 天前）/)
  assert.ok(header.tokens > 0 && header.tokens < 100)
  assert.equal(header.text.includes('别处'), false)
  const repeat = continuity.buildContinuityHeader({ now, previousActivityAt: '2026-12-16T12:30:00+08:00' })
  assert.equal(repeat.text, header.text)
})

test('continuity header handles missing previous activity and other-scope hint without naming anywhere', () => {
  const header = continuity.buildContinuityHeader({ now: new Date('2026-12-17T08:05:00+08:00'), previousActivityAt: null, otherScopeActiveToday: true })
  assert.match(header.text, /暂无记录/)
  assert.match(header.text, /今天在别处有过交流/)
  assert.doesNotMatch(header.text, /qq-|channel|world|branch|session/i)
})

test('gap language stays human and handles invalid input', () => {
  const now = Date.parse('2026-12-17T12:00:00+08:00')
  assert.equal(continuity.describeGap(now - 10_000, now), '刚刚')
  assert.equal(continuity.describeGap(now - 5 * 60_000, now), '5 分钟前')
  assert.equal(continuity.describeGap(now - 3 * 3_600_000, now), '3 小时前')
  assert.equal(continuity.describeGap(now - 2 * 86_400_000, now), '2 天前')
  assert.equal(continuity.describeGap('not-a-date', now), '')
})

test('other scope activity is a boolean and never leaks another session or scope name', () => {
  const cwd = path.join(home, 'ws-cont')
  const a = state.ensureSession('cont-a', { cwd, agentPreset: 'coding' })
  const b = state.ensureSession('cont-b', { cwd, agentPreset: 'coding' })
  const now = new Date('2026-12-17T12:00:00+08:00')
  state.setSessionBinding('cont-a', { lastTurnAt: '2026-12-17T11:00:00+08:00', memoryContext: { characterId: 'char-1', channelId: 'secret-channel-a' } })
  state.setSessionBinding('cont-b', { lastTurnAt: '2026-12-17T10:00:00+08:00', memoryContext: { characterId: 'char-1', channelId: 'secret-channel-b' } })
  assert.equal(continuity.hasOtherScopeActivityToday({ sessionId: 'cont-a', binding: state.getSessionBinding('cont-a'), now }), true)
  // 没有角色标识就不判断，避免把无关会话当"同一角色"。
  state.setSessionBinding('cont-a', { memoryContext: {} })
  assert.equal(continuity.hasOtherScopeActivityToday({ sessionId: 'cont-a', binding: state.getSessionBinding('cont-a'), now }), false)
  // 不同角色不算。
  state.setSessionBinding('cont-b', { memoryContext: { characterId: 'char-2' } })
  state.setSessionBinding('cont-a', { memoryContext: { characterId: 'char-1' } })
  assert.equal(continuity.hasOtherScopeActivityToday({ sessionId: 'cont-a', binding: state.getSessionBinding('cont-a'), now }), false)
})

test('refer-back points to already injected eligible memory instead of repeating and respects privacy', async () => {
  const cwd = path.join(home, 'ws-ref')
  const sessionId = 'ref-1'
  const binding0 = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const domain = memory.domainOf(binding0)
  seed(binding0.libraryId, 'mem-ref-safe', { domain, title: '安全可指回', content: 'safe body' })
  seed(binding0.libraryId, 'mem-ref-secret', { domain, title: '秘密标题', visibility: 'secret', content: 'secret body' })
  seed(binding0.libraryId, 'mem-ref-never', { domain, title: '永不可说', disclosure: 'never_say', content: 'never body' })
  seed(binding0.libraryId, 'mem-ref-ctx', { domain, title: '别的角色', context: { characterId: 'other' } })
  state.setSessionBinding(sessionId, {
    injectedIds: ['mem-ref-safe', 'mem-ref-secret', 'mem-ref-never', 'mem-ref-ctx'],
    memoryContext: { characterId: 'me' },
  })
  const binding = state.getSessionBinding(sessionId)
  const display = shortRefs.memoryDisplay(sessionId, binding.libraryId)
  const enabled = { ...state.getSettings(), referBackEnabled: true }
  const result = continuity.buildReferBacks({ binding, settings: enabled, sessionId, display, limit: 5, query: '安全可指回' })
  assert.ok(result.ids.includes('mem-ref-safe'), result.text)
  assert.equal(result.text.includes('mem-ref-secret'), false)
  assert.equal(result.text.includes('秘密标题'), false)
  assert.equal(result.text.includes('永不可说'), false)
  assert.equal(result.text.includes('别的角色'), false)
  assert.match(result.text, /已在此前提供/)
  assert.ok(result.tokens > 0)
  // 本步已经展示过的 id 不再指回。
  const excluded = continuity.buildReferBacks({ binding, settings: enabled, sessionId, display, excludeIds: ['mem-ref-safe'], query: '安全可指回' })
  assert.equal(excluded.ids.includes('mem-ref-safe'), false)
})

test('refer-back can be disabled and disappears after compaction clears injectedIds', () => {
  const cwd = path.join(home, 'ws-ref2')
  const sessionId = 'ref-2'
  const binding0 = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  const domain = memory.domainOf(binding0)
  seed(binding0.libraryId, 'mem-ref2', { domain, title: '可回指', content: 'x' })
  state.setSessionBinding(sessionId, { injectedIds: ['mem-ref2'] })
  const binding = state.getSessionBinding(sessionId)
  const enabled = { ...state.getSettings(), referBackEnabled: true }
  assert.ok(continuity.buildReferBacks({ binding, settings: enabled, sessionId, query: '可回指' }).ids.includes('mem-ref2'))
  assert.equal(continuity.buildReferBacks({ binding, settings: enabled, sessionId, query: '完全无关的话题' }).text, '')
  assert.equal(continuity.buildReferBacks({ binding, settings: { ...state.getSettings(), referBackEnabled: false }, sessionId }).text, '')
  state.setSessionBinding(sessionId, { injectedIds: [] })
  assert.equal(continuity.buildReferBacks({ binding: state.getSessionBinding(sessionId), settings: enabled, sessionId, query: '可回指' }).text, '')
})
