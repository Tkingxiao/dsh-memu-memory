import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-timeline-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const evidence = await import('../lib/evidence.js')
const timeline = await import('../lib/timeline.js')
const tools = await import('../lib/tools.js')

test.after(() => {
  state.flushState()
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

function setup(tag, context = { characterId: 'char-1' }) {
  const cwd = path.join(home, 'ws-' + tag)
  const sessionId = 'tl-' + tag
  const base = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  state.setSessionBinding(sessionId, { memoryContext: context })
  const binding = state.getSessionBinding(sessionId)
  return { sessionId, binding, exec: { agent: { session: { header: { id: sessionId, cwd, agentPreset: 'coding' } } } } }
}

function seed(libraryId, id, entry) {
  const index = state.loadPrivateIndex(libraryId)
  index.entries[id] = {
    layer: 'long_term', title: 'title ' + id, content: 'body-secret-content-' + id, status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', ...entry,
  }
  state.savePrivateIndex(libraryId, index)
}

test('timeline returns an ascending skeleton without bodies and filters ineligible or foreign-context entries', () => {
  const { exec, binding } = setup('basic')
  const domain = memory.domainOf(binding)
  seed(binding.libraryId, 'mem-late', { domain, title: 'late event', observed_at: '2026-12-10T08:00:00Z', absolute_date: '2026-12-10', date_precision: 'day' })
  seed(binding.libraryId, 'mem-early', { domain, title: 'early event', observed_at: '2026-12-01T08:00:00Z', absolute_date: '2026-12-01', date_precision: 'day' })
  seed(binding.libraryId, 'mem-archived', { domain, title: 'archived secret', status: 'archived', observed_at: '2026-12-05T08:00:00Z' })
  seed(binding.libraryId, 'mem-foreign', { domain, title: 'foreign role', context: { characterId: 'other' }, observed_at: '2026-12-06T08:00:00Z' })
  seed(binding.libraryId, 'mem-month', { domain, title: 'month only', observed_at: '2026-12-07T08:00:00Z', date_precision: 'month' })
  const page = timeline.timelineRecall({ exec, scope: 'private', now: Date.parse('2026-12-17T12:00:00Z') })
  assert.deepEqual(page.items.map(item => item.id), ['mem-early', 'mem-month', 'mem-late'])
  assert.equal(page.total, 3)
  for (const item of page.items) {
    assert.equal('content' in item, false)
    assert.equal(item.hasBody, true)
    assert.ok(item.time)
    assert.ok(item.scopeLabel.startsWith('private:'))
  }
  assert.equal(page.items.find(item => item.id === 'mem-month').datePrecision, 'month')
  assert.equal(JSON.stringify(page).includes('body-secret-content'), false)
})

test('date bounds support day/month/year and relative expressions; invalid range is rejected', () => {
  const { exec, binding } = setup('dates')
  const domain = memory.domainOf(binding)
  seed(binding.libraryId, 'mem-nov', { domain, observed_at: '2026-11-15T08:00:00Z', absolute_date: '2026-11-15' })
  seed(binding.libraryId, 'mem-dec', { domain, observed_at: '2026-12-15T08:00:00Z', absolute_date: '2026-12-15' })
  seed(binding.libraryId, 'mem-jan', { domain, observed_at: '2027-01-05T08:00:00Z', absolute_date: '2027-01-05' })
  const dec = timeline.timelineRecall({ exec, scope: 'private', from: '2026-12', to: '2026-12' })
  assert.deepEqual(dec.items.map(i => i.id), ['mem-dec'])
  const year = timeline.timelineRecall({ exec, scope: 'private', from: '2026', to: '2026' })
  assert.deepEqual(year.items.map(i => i.id), ['mem-nov', 'mem-dec'])
  const day = timeline.timelineRecall({ exec, scope: 'private', from: '2026-12-15', to: '2026-12-15' })
  assert.deepEqual(day.items.map(i => i.id), ['mem-dec'])
  const relative = timeline.timelineRecall({ exec, scope: 'private', from: '昨天', to: '昨天', now: Date.parse('2026-12-16T12:00:00+08:00') })
  assert.deepEqual(relative.items.map(i => i.id), ['mem-dec'])
  assert.throws(() => timeline.timelineRecall({ exec, scope: 'private', from: '2026-12-20', to: '2026-12-01' }), /from must not be after to/)
  assert.throws(() => timeline.timelineRecall({ exec, scope: 'private', from: 'not a date at all !!' }), /cannot parse timeline bound/)
})

test('topic filter runs before counting and only matches title/content', () => {
  const { exec, binding } = setup('topic')
  const domain = memory.domainOf(binding)
  seed(binding.libraryId, 'mem-deploy', { domain, title: '部署窗口', content: '周五晚上十点', observed_at: '2026-12-01T08:00:00Z' })
  seed(binding.libraryId, 'mem-dinner', { domain, title: '晚饭', content: '吃面', observed_at: '2026-12-02T08:00:00Z' })
  const page = timeline.timelineRecall({ exec, scope: 'private', topic: '部署' })
  assert.equal(page.total, 1)
  assert.equal(page.items[0].id, 'mem-deploy')
  assert.equal(timeline.timelineRecall({ exec, scope: 'private', topic: '不存在的词' }).total, 0)
})

test('pagination cursor is stable and becomes MEMORY_CHANGED after the index changes', () => {
  const { exec, binding } = setup('pages')
  const domain = memory.domainOf(binding)
  for (let i = 0; i < 5; i += 1) seed(binding.libraryId, 'mem-p' + i, { domain, title: 'page ' + i, observed_at: `2026-12-0${i + 1}T08:00:00Z` })
  const first = timeline.timelineRecall({ exec, scope: 'private', limit: 2 })
  assert.equal(first.total, 5)
  assert.equal(first.items.length, 2)
  const second = timeline.timelineRecall({ exec, scope: 'private', limit: 2, cursor: first.nextCursor })
  assert.deepEqual(second.items.map(i => i.id), ['mem-p2', 'mem-p3'])
  assert.equal(second.revision, first.revision)
  const third = timeline.timelineRecall({ exec, scope: 'private', limit: 2, cursor: second.nextCursor })
  assert.deepEqual(third.items.map(i => i.id), ['mem-p4'])
  assert.equal(third.nextCursor, null)
  seed(binding.libraryId, 'mem-new', { domain, title: 'new', observed_at: '2026-12-09T08:00:00Z' })
  assert.throws(() => timeline.timelineRecall({ exec, scope: 'private', limit: 2, cursor: first.nextCursor }), (error) => error.code === 'MEMORY_CHANGED')
})

test('secret entries remain explicitly listed with visibility tag; disclosure and context boundaries are preserved', () => {
  const { exec, binding } = setup('secret')
  const domain = memory.domainOf(binding)
  seed(binding.libraryId, 'mem-secret', { domain, title: '秘密', visibility: 'secret', disclosure: 'never_say', observed_at: '2026-12-01T08:00:00Z' })
  seed(binding.libraryId, 'mem-known', { domain, title: '仅限他人', context: { knownBy: ['someone-else'] }, observed_at: '2026-12-02T08:00:00Z' })
  const page = timeline.timelineRecall({ exec, scope: 'private' })
  assert.equal(page.total, 1)
  assert.equal(page.items[0].id, 'mem-secret')
  assert.equal(page.items[0].visibility, 'secret')
  assert.equal(page.items[0].disclosure, 'never_say')
})

test('includeEvidence adds skeleton rows with previews only and readEvidenceForTool expands redacted records with context checks', () => {
  const { exec, sessionId, binding } = setup('evidence')
  const lib = binding.libraryId
  evidence.appendEvidence({ libraryId: lib, sessionId, eventId: 'ev-a', at: '2026-12-01T08:00:00Z', role: 'user', speakerId: 'user', context: { characterId: 'char-1' }, text: '这是用户原话：密钥是 sk-1234567890abcdef 不要外传', attachments: [], turn: 1, source: 'host.user', taint: [] })
  evidence.appendEvidence({ libraryId: lib, sessionId, eventId: 'ev-b', at: '2026-12-02T08:00:00Z', role: 'assistant', speakerId: 'assistant', context: { characterId: 'char-1' }, text: '助手回复的普通内容', attachments: [], turn: 2, source: 'assistant', taint: [] })
  evidence.appendEvidence({ libraryId: lib, sessionId, eventId: 'ev-other', at: '2026-12-03T08:00:00Z', role: 'user', speakerId: 'user', context: { characterId: 'char-other' }, text: '别的角色的秘密原话', attachments: [], turn: 1, source: 'host.user', taint: [] })
  const page = timeline.timelineRecall({ exec, scope: 'private', includeEvidence: true, from: '2026-12-01', to: '2026-12-02' })
  const evidenceRows = page.items.filter(item => item.kind === 'evidence')
  assert.equal(evidenceRows.length, 2)
  assert.ok(evidenceRows.every(item => typeof item.preview === 'string' && item.hasBody))
  assert.equal(JSON.stringify(page).includes('别的角色的秘密原话'), false)
  assert.equal(JSON.stringify(page.items[0]).includes('"text"'), false)
  const expanded = timeline.readEvidenceForTool({ exec, id: evidenceRows[0].id })
  assert.equal(expanded.ev, evidenceRows[0].id)
  assert.match(expanded.text, /\[REDACTED_KEY\]/)
  assert.equal(expanded.text.includes('sk-1234567890abcdef'), false)
  assert.throws(() => timeline.readEvidenceForTool({ exec, id: 'not-an-ev' }), /evidence id/)
  assert.throws(() => timeline.readEvidenceForTool({ exec, id: 'e-0000000000000000' }), (error) => error.code === 'MEMORY_NOT_FOUND')
})

test('cross-library timeline requires an explicitly allowed library; global timeline filters by domain', () => {
  const { exec, binding } = setup('cross')
  const other = state.createLibrary({ name: 'other-lib', cwd: path.join(home, 'ws-other') })
  const domain = memory.domainOf(binding)
  seed(binding.libraryId, 'mem-own', { domain, observed_at: '2026-12-01T08:00:00Z' })
  seed(other.id, 'mem-other-own', { domain, observed_at: '2026-12-02T08:00:00Z' })
  assert.throws(() => timeline.timelineRecall({ exec, scope: 'private', libraryId: other.id }), (error) => error.code === 'MEMORY_LIBRARY_FORBIDDEN')
  const g = state.loadGlobalIndex()
  g.entries['gmem-tl-1'] = { layer: 'long_term', title: 'global coding', content: 'x', status: 'active', domain: 'compiled', observed_at: '2026-12-01T08:00:00Z', createdAt: '2026-12-01T08:00:00Z' }
  state.saveGlobalIndex(g)
  const globalPage = timeline.timelineRecall({ exec, scope: 'global', now: Date.parse('2026-12-17T00:00:00Z') })
  // 当前会话 domain（coding）不匹配 'compiled'，全局时间线不应列出。
  assert.equal(globalPage.items.some(item => item.id === 'gmem-tl-1'), false)
  state.setSessionBinding('tl-cross', { domainOverride: 'compiled' })
  const matching = timeline.timelineRecall({ exec, scope: 'global', now: Date.parse('2026-12-17T00:00:00Z') })
  assert.equal(matching.items.some(item => item.id === 'gmem-tl-1'), true)
})

test('memu_private_recall and memu_global_recall expose timeline and evidence actions through tool execute', async () => {
  const { exec, sessionId, binding } = setup('tool')
  const domain = memory.domainOf(binding)
  seed(binding.libraryId, 'mem-tool', { domain, title: '工具时间线', observed_at: '2026-12-01T08:00:00Z' })
  evidence.appendEvidence({ libraryId: binding.libraryId, sessionId, eventId: 'ev-tool', at: '2026-12-01T09:00:00Z', role: 'user', speakerId: 'user', context: { characterId: 'char-1' }, text: '工具证据原话内容', attachments: [], turn: 1, source: 'host.user', taint: [] })
  const captured = []
  tools.registerTools({ tools: { register: (tool) => { captured.push(tool); return () => {} } }, logger: { warn() {} } })
  const privateRecall = captured.find(tool => tool.name === 'memu_private_recall')
  const globalRecall = captured.find(tool => tool.name === 'memu_global_recall')
  assert.ok(privateRecall && globalRecall)
  assert.ok(privateRecall.parameters?.from)
  assert.ok(privateRecall.parameters?.includeEvidence)
  const privateOut = await privateRecall.execute({ action: 'timeline', from: '2026-12-01', to: '2026-12-01' }, exec)
  assert.match(privateOut, /私有时间线骨架/)
  assert.match(privateOut, /工具时间线/)
  assert.match(privateOut, /mem-tool|M\d+/)
  const withEv = await privateRecall.execute({ action: 'timeline', includeEvidence: true, from: '2026-12-01', to: '2026-12-01' }, exec)
  assert.match(withEv, /原话·user/)
  const evRow = timeline.timelineRecall({ exec, scope: 'private', includeEvidence: true, from: '2026-12-01', to: '2026-12-01' }).items.find(item => item.kind === 'evidence')
  const evOut = await privateRecall.execute({ action: 'evidence', query: evRow.id }, exec)
  assert.equal(JSON.parse(evOut).text, '工具证据原话内容')
  const globalOut = await globalRecall.execute({ action: 'timeline' }, exec)
  assert.match(globalOut, /全局时间线骨架/)
})

test('global timeline hides only_if_asked so every hasBody row expands; private timeline still shows it', async () => {
  const { exec, binding } = setup('disclosure')
  const domain = memory.domainOf(binding)
  seed(binding.libraryId, 'mem-asked-private', {
    domain, title: '私有仅问标题', content: '私有仅问正文', disclosure: 'only_if_asked', observed_at: '2026-12-01T08:00:00Z',
  })
  const savedGlobal = state.loadGlobalIndex()
  const globalEntry = (extra) => ({ domain, observed_at: '2026-12-01T08:00:00Z', ...extra })
  state.saveGlobalIndex({ version: 1, entries: {
    'gmem-read-a': globalEntry({ title: '全局可读甲', content: '全局可读正文甲' }),
    'gmem-read-b': globalEntry({ title: '全局可读乙', content: '全局可读正文乙', observed_at: '2026-12-02T08:00:00Z' }),
    'gmem-asked': globalEntry({ title: '全局仅问标题', content: '全局仅问正文', disclosure: 'only_if_asked' }),
    'gmem-never': globalEntry({ title: '全局禁说标题', content: '全局禁说正文', disclosure: 'never_say' }),
    'gmem-secret': globalEntry({ title: '全局秘密标题', content: '全局秘密正文', visibility: 'secret' }),
  } })
  try {
    const all = timeline.timelineRecall({ exec, scope: 'global' })
    assert.deepEqual(all.items.map(item => item.id), ['gmem-read-a', 'gmem-read-b'])
    assert.equal(all.total, 2)
    for (const item of all.items) {
      assert.equal(item.hasBody, true)
      assert.equal(memory.readMemoryByRef({ exec, scope: 'global', id: item.id }).body, `全局可读正文${item.id === 'gmem-read-a' ? '甲' : '乙'}`)
    }
    // topic 只做过滤，不算「被问到」：即便命中受限的 only_if_asked 标题也不放行。
    assert.equal(timeline.timelineRecall({ exec, scope: 'global', topic: '仅问' }).total, 0)

    const first = timeline.timelineRecall({ exec, scope: 'global', limit: 1 })
    const second = timeline.timelineRecall({ exec, scope: 'global', limit: 1, cursor: first.nextCursor })
    assert.equal(first.total, 2)
    assert.deepEqual(first.items.map(item => item.id), ['gmem-read-a'])
    assert.equal(second.revision, first.revision)
    assert.deepEqual(second.items.map(item => item.id), ['gmem-read-b'])
    assert.equal(second.nextCursor, null)

    const priv = timeline.timelineRecall({ exec, scope: 'private' })
    assert.deepEqual(priv.items.map(item => item.id), ['mem-asked-private'])
    assert.equal(priv.total, 1)
    assert.equal(priv.items[0].hasBody, true)
    assert.equal(memory.readMemoryByRef({ exec, scope: 'private', id: 'mem-asked-private' }).body, '私有仅问正文')

    const captured = []
    tools.registerTools({ tools: { register: (tool) => { captured.push(tool); return () => {} } }, logger: { warn() {} } })
    const globalRecall = captured.find(tool => tool.name === 'memu_global_recall')
    const privateRecall = captured.find(tool => tool.name === 'memu_private_recall')
    const globalOut = await globalRecall.execute({ action: 'timeline' }, exec)
    assert.match(globalOut, /全局可读甲/)
    assert.doesNotMatch(globalOut, /全局仅问标题/)
    assert.match(await privateRecall.execute({ action: 'timeline' }, exec), /私有仅问标题/)
  } finally {
    state.saveGlobalIndex(savedGlobal)
  }
})
