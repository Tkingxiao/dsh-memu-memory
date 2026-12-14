import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-domain-isolation-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
process.env.DSH_MEMU_RT_MIN_ENTRIES = '1'
process.env.DSH_MEMU_RT_INDEX = 'on'

const state = await import('../lib/state.js')
const {
  privateRecall, privateList, domainIsolationEnabled, domainEntryVisible, projectEntryVisible,
  readMemoryByRef, cueCandidates, dueOpenLoops, dueCommitments, overdueOpenCommitments,
} = await import('../lib/memory.js')
const inject = await import('../lib/inject.js')
const worker = await import('../lib/private.js')
const lexicon = await import('../lib/lexicon.js')
const lexScope = await import('../lib/lexicon-scope.js')
const rt = await import('../lib/rt-index-service.js')
const lexRt = await import('../lib/lexicon-rt.js')
state.updateSettings({ memoryBackend: 'agent', crossLibraryRecall: false })

test.after(async () => {
  await rt.closeRtIndexService()
  await lexRt.closeLexiconRt()
  state.flushState()
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

const dir = (name) => path.join(home, name)
const execFor = (sessionId) => ({ agent: { session: { header: { id: sessionId } } } })

function seed(libraryId, id, entry = {}) {
  const index = state.loadPrivateIndex(libraryId)
  index.entries[id] = {
    layer: 'long_term', title: id, content: `body of ${id}`, status: 'active',
    createdAt: '2026-10-01T00:00:00.000Z', ...entry,
  }
  state.savePrivateIndex(libraryId, index)
}

function bind(sessionId, folder, domain, libraryId = null) {
  const library = libraryId ? { id: libraryId } : state.ensureLibraryForCwd(folder)
  state.ensureSession(sessionId, { cwd: folder, libraryId: library.id })
  state.setSessionBinding(sessionId, { domainOverride: domain })
  return library
}

const names = (result) => result.files.map((file) => file.name)

test('domain isolation is on by default', () => {
  assert.equal(domainIsolationEnabled(), true)
  assert.equal(domainIsolationEnabled({ domainIsolation: false }), false)
})

test('same folder, different domains never see each other', async () => {
  const shared = state.ensureLibraryForCwd(dir('shared-folder'))
  bind('same-coding', dir('shared-folder'), 'coding', shared.id)
  bind('same-rp', dir('shared-folder'), 'rp', shared.id)
  seed(shared.id, 'mem-coding-fact', { title: '部署约定', content: '部署走蓝绿', domain: 'coding' })
  seed(shared.id, 'mem-rp-fact', { title: '部署约定', content: '角色也在说部署', domain: 'rp' })

  const coding = await privateRecall({ exec: execFor('same-coding'), query: '部署约定', topK: 10, relevanceThreshold: 0 })
  assert.deepEqual(names(coding), ['mem-coding-fact'])
  const rp = await privateRecall({ exec: execFor('same-rp'), query: '部署约定', topK: 10, relevanceThreshold: 0 })
  assert.deepEqual(names(rp), ['mem-rp-fact'])
})

test('same domain shares across folders, the library boundary no longer blocks', async () => {
  const first = bind('rp-first', dir('rp-first'), 'rp')
  bind('rp-second', dir('rp-second'), 'rp')
  seed(first.id, 'mem-rp-shared', { title: '角色说部署', content: '跨文件夹的剧情事实', domain: 'rp' })

  const result = await privateRecall({ exec: execFor('rp-second'), query: '剧情事实', topK: 10, relevanceThreshold: 0 })
  assert.ok(names(result).includes('mem-rp-shared'))
  const listed = await privateList({ exec: execFor('rp-second'), preferIndex: true })
  assert.ok(listed.files.some((file) => file.name === 'mem-rp-shared'))
})

test('mixed reads rp and coding, but rp never reads mixed', async () => {
  const shared = state.ensureLibraryForCwd(dir('mixed-folder'))
  bind('mixed-session', dir('mixed-folder'), 'mixed', shared.id)
  bind('rp-session', dir('mixed-folder'), 'rp', shared.id)
  seed(shared.id, 'mem-mixed-coding', { title: '混合部署', content: '编码侧事实', domain: 'coding' })
  seed(shared.id, 'mem-mixed-rp', { title: '混合部署', content: '剧情侧事实', domain: 'rp' })
  seed(shared.id, 'mem-mixed-own', { title: '混合部署', content: '混合自己的', domain: 'mixed' })

  // 同域跨文件夹共享是全局的，所以这里按「必须包含 / 必须不包含」判，不锁全集。
  const mixed = await privateRecall({ exec: execFor('mixed-session'), query: '混合部署', topK: 10, relevanceThreshold: 0 })
  const mixedNames = new Set(names(mixed))
  for (const id of ['mem-mixed-coding', 'mem-mixed-rp', 'mem-mixed-own']) assert.ok(mixedNames.has(id), id)
  const rp = await privateRecall({ exec: execFor('rp-session'), query: '混合部署', topK: 10, relevanceThreshold: 0 })
  const rpNames = new Set(names(rp))
  assert.ok(rpNames.has('mem-mixed-rp'))
  assert.equal(rpNames.has('mem-mixed-own'), false)
  assert.equal(rpNames.has('mem-mixed-coding'), false)
})

test('coding is narrowed by project: untagged entries stay inside their own folder', async () => {
  const alpha = bind('proj-alpha', dir('alpha'), 'coding')
  bind('proj-beta', dir('beta'), 'coding')
  seed(alpha.id, 'mem-alpha-plain', { title: '构建脚本', content: 'alpha 自己的构建', domain: 'coding' })
  seed(alpha.id, 'mem-alpha-tagged', { title: '构建脚本', content: 'alpha 的共享构建', domain: 'project:alpha' })

  // beta 与 alpha 同域但不同项目：没标签的条目不外泄。
  const beta = await privateRecall({ exec: execFor('proj-beta'), query: '构建脚本', topK: 10, relevanceThreshold: 0 })
  assert.deepEqual(names(beta), [])

  // cwd 命中 project:alpha 的会话才看得到那条带标签的记忆。
  bind('proj-alpha-child', dir('alpha-app'), 'coding')
  const child = await privateRecall({ exec: execFor('proj-alpha-child'), query: '构建脚本', topK: 10, relevanceThreshold: 0 })
  assert.deepEqual(names(child), ['mem-alpha-tagged'])
})

test('entries without a domain stay universal so existing memories never disappear', async () => {
  const legacy = bind('legacy-rp', dir('legacy'), 'rp')
  seed(legacy.id, 'mem-legacy', { title: '旧记忆', content: '升级前写下的，没有 domain' })
  const result = await privateRecall({ exec: execFor('legacy-rp'), query: '旧记忆', topK: 10, relevanceThreshold: 0 })
  assert.deepEqual(names(result), ['mem-legacy'])
  assert.equal(domainEntryVisible({ domain: null }, { domain: 'coding' }), true)
})

test('turning isolation off restores the 1.4.5 library scope', async () => {
  state.updateSettings({ domainIsolation: false })
  try {
    const shared = state.ensureLibraryForCwd(dir('legacy-folder'))
    bind('legacy-coding', dir('legacy-folder'), 'coding', shared.id)
    seed(shared.id, 'mem-legacy-rp', { title: '旧口径部署', content: '本库的 rp 条目', domain: 'rp' })
    const result = await privateRecall({ exec: execFor('legacy-coding'), query: '旧口径部署', topK: 10, relevanceThreshold: 0 })
    assert.deepEqual(names(result), ['mem-legacy-rp'])
  } finally {
    state.updateSettings({ domainIsolation: true })
  }
})

test('project narrowing only applies to the coding domain', () => {
  const binding = { libraryId: 'lib_a', scopeKey: 'd:/code/beta' }
  const entry = { domain: 'coding' }
  assert.equal(projectEntryVisible(entry, { domain: 'coding', binding, libraryId: 'lib_b' }), false)
  assert.equal(projectEntryVisible({ domain: 'rp' }, { domain: 'rp', binding, libraryId: 'lib_b' }), true)
  assert.equal(projectEntryVisible(entry, { domain: 'coding', binding, libraryId: 'lib_a' }), true)
})

function fixture(name, domain = 'rp') {
  const sessionId = `isolation-${name}`
  const library = bind(sessionId, dir(name), domain)
  state.setSessionBinding(sessionId, { useGlobal: false })
  return { sessionId, libraryId: library.id, binding: state.getSessionBinding(sessionId), exec: execFor(sessionId) }
}

test('exact body reads and conflict expansion apply domain and role gates together', () => {
  const f = fixture('body-context')
  state.setSessionBinding(f.sessionId, { memoryContext: { characterId: 'role-a' } })
  seed(f.libraryId, 'mem-body-a', { domain: 'rp', context: { characterId: 'role-a' }, conflicts_with: 'mem-body-coding' })
  seed(f.libraryId, 'mem-body-b', { domain: 'rp', context: { characterId: 'role-b' } })
  seed(f.libraryId, 'mem-body-coding', { domain: 'coding', context: { characterId: 'role-a' }, content: 'HiddenCodingBody' })

  const allowed = readMemoryByRef({ exec: f.exec, id: 'mem-body-a' })
  assert.deepEqual(allowed.ref, { scope: 'private', libraryId: f.libraryId, id: 'mem-body-a' })
  assert.deepEqual(allowed.related, [{ id: 'mem-body-coding', libraryId: f.libraryId, kind: 'conflict', available: false }])
  for (const id of ['mem-body-b', 'mem-body-coding']) {
    assert.throws(() => readMemoryByRef({ exec: f.exec, id }), { code: 'MEMORY_NOT_READABLE' })
  }
})

test('anchor and replay cannot expand a visible conflict into another domain or role', () => {
  const f = fixture('anchor-replay')
  const context = { characterId: 'role-a' }
  state.setSessionBinding(f.sessionId, { memoryContext: context })
  seed(f.libraryId, 'mem-anchor-a', { domain: 'rp', context, conflicts_with: 'mem-anchor-coding' })
  seed(f.libraryId, 'mem-anchor-coding', { domain: 'coding', context, title: 'HiddenDomainTitle', conflicts_with: 'mem-anchor-a' })
  seed(f.libraryId, 'mem-anchor-b', { domain: 'rp', context: { characterId: 'role-b' }, title: 'HiddenRoleTitle' })
  const binding = { ...state.getSessionBinding(f.sessionId), replayIds: ['mem-anchor-a', 'mem-anchor-coding', 'mem-anchor-b'] }
  const settings = { ...state.getSettings(), anchorTokens: 6000 }
  for (const result of [inject.buildAnchor(binding, settings, f.sessionId), inject.buildReplay(binding, settings, f.sessionId)]) {
    assert.deepEqual(result.ids, ['mem-anchor-a'])
    assert.doesNotMatch(result.text, /HiddenDomainTitle|HiddenRoleTitle/)
  }
})

test('worker catalog, pre-recall and short-term brief filter domain plus role', () => {
  const f = fixture('worker-seed')
  const now = Date.now()
  state.setSessionBinding(f.sessionId, { memoryContext: { characterId: 'role-a' } })
  for (const [suffix, domain, characterId] of [['a', 'rp', 'role-a'], ['coding', 'coding', 'role-a'], ['b', 'rp', 'role-b']]) {
    seed(f.libraryId, `mem-worker-${suffix}`, {
      title: `WorkerScopeBeacon ${suffix}`, content: `WorkerScopeBeacon body ${suffix}`,
      domain, context: { characterId }, layer: 'short_term', expiresAt: new Date(now + 86_400_000).toISOString(),
      commitment: { action: 'WorkerScopeBeacon follow-up', due_at: '2026-01-01', status: 'open' },
    })
  }
  const binding = { ...state.getSessionBinding(f.sessionId), sessionId: f.sessionId }
  const results = [
    JSON.stringify(worker.memoryCatalogEvent(binding, now)),
    JSON.stringify(worker.memoryRecallEvent({ binding, now, candidates: [{ text: 'WorkerScopeBeacon' }] })),
    worker.shortTermBrief(binding, { now }),
  ]
  for (const text of results) {
    assert.match(text, /\[mem-worker-a\]/)
    assert.doesNotMatch(text, /\[mem-worker-(?:coding|b)\]/)
  }
})

test('dates, cues and reminder limits discard other domains before selecting entries', () => {
  const f = fixture('date-cue')
  const now = new Date('2026-12-01T10:00:00+08:00')
  for (const [suffix, domain, createdAt] of [['coding', 'coding', '2026-01-01'], ['rp', 'rp', '2026-02-01']]) {
    seed(f.libraryId, `mem-reminder-${suffix}`, {
      domain, createdAt: `${createdAt}T00:00:00.000Z`, openLoop: true, salientDate: '12-01',
      commitment: { action: 'reminder action', status: 'open', due_at: `${createdAt}T00:00:00.000Z` },
    })
  }
  const opts = { libraryId: f.libraryId, sessionId: f.sessionId, now: now.getTime(), limit: 1 }
  for (const rows of [cueCandidates(opts), dueOpenLoops(opts), dueCommitments(opts), overdueOpenCommitments(opts)]) {
    assert.deepEqual(rows.map(row => row.id), ['mem-reminder-rp'])
  }
  assert.deepEqual(inject.buildAnniversary(f.sessionId, f.binding, now).ids, ['mem-reminder-rp'])
  assert.deepEqual(inject.buildOpenLoopNudge(f.binding, state.getSettings(), f.sessionId, { now }).ids, [], 'dated commitments have a dedicated reminder')
  assert.deepEqual(inject.buildCommitmentNudge(f.binding, state.getSettings(), f.sessionId, { now }).ids, ['mem-reminder-rp'])
  for (const domain of ['coding', 'rp']) seed(f.libraryId, 'mem-undated-' + domain, { domain, openLoop: true })
  assert.deepEqual(inject.buildOpenLoopNudge(f.binding, state.getSettings(), f.sessionId, { now }).ids, ['mem-undated-rp'])
  // A session-less maintenance scan still inspects the complete library.
  assert.deepEqual(overdueOpenCommitments({ ...opts, sessionId: null, limit: 10 }).map(row => row.id).sort(),
    ['mem-reminder-coding', 'mem-reminder-rp'])
})

test('turning isolation off also restores primary-library injection and body reads', () => {
  const f = fixture('off-injection')
  seed(f.libraryId, 'mem-off-coding', { domain: 'coding' })
  assert.deepEqual(inject.buildAnchor(f.binding, state.getSettings(), f.sessionId).ids, [])
  state.updateSettings({ domainIsolation: false })
  try {
    assert.deepEqual(inject.buildAnchor(f.binding, state.getSettings(), f.sessionId).ids, ['mem-off-coding'])
    assert.equal(readMemoryByRef({ exec: f.exec, id: 'mem-off-coding' }).ref.id, 'mem-off-coding')
  } finally { state.updateSettings({ domainIsolation: true }) }
})

test('warm RT mixed recall agrees with RT-off recall across eligible libraries', async () => {
  const rp = fixture('warm-rp')
  const mixed = fixture('warm-mixed', 'mixed')
  seed(rp.libraryId, 'mem-warm-rp', { domain: 'rp', title: 'WarmMixedBeacon moon', content: 'lunar story' })
  seed(rp.libraryId, 'mem-warm-coding', { domain: 'coding', title: 'WarmMixedBeacon code', content: 'hidden project' })
  seed(mixed.libraryId, 'mem-warm-mixed', { domain: 'mixed', title: 'WarmMixedBeacon ocean', content: 'harbour story' })
  assert.equal(rt.rebuildRt(rp.libraryId).ok, true)
  assert.equal(rt.rebuildRt(mixed.libraryId).ok, true)
  const args = { exec: mixed.exec, query: 'WarmMixedBeacon', topK: 30, relevanceThreshold: 0 }
  const warm = await privateRecall(args)
  process.env.DSH_MEMU_RT_INDEX = 'off'
  try {
    const cold = await privateRecall(args)
    assert.ok(names(warm).includes('mem-warm-rp'))
    assert.ok(names(warm).includes('mem-warm-mixed'))
    assert.ok(!names(warm).includes('mem-warm-coding'))
    assert.deepEqual(names(warm).sort(), names(cold).sort())
  } finally { process.env.DSH_MEMU_RT_INDEX = 'on' }
  const rpResult = await privateRecall({ ...args, exec: rp.exec })
  assert.ok(names(rpResult).includes('mem-warm-rp'))
  assert.ok(!names(rpResult).includes('mem-warm-coding'))
  assert.ok(!names(rpResult).includes('mem-warm-mixed'))
})

test('cached recall and list views follow isolation toggles without an index write', async () => {
  const f = fixture('toggle-cache')
  seed(f.libraryId, 'mem-toggle-rp', { domain: 'rp', title: 'ToggleScopeBeacon moon', content: 'silver tides' })
  seed(f.libraryId, 'mem-toggle-coding', { domain: 'coding', title: 'ToggleScopeBeacon shell', content: 'container scripts' })
  assert.equal(rt.rebuildRt(f.libraryId).ok, true)
  const recall = { exec: f.exec, query: 'ToggleScopeBeacon', topK: 30, relevanceThreshold: 0 }
  const list = { exec: f.exec, libraryId: f.libraryId, preferIndex: true }
  for (const enabled of [true, false, true]) {
    state.updateSettings({ domainIsolation: enabled })
    const recalled = names(await privateRecall(recall))
    const listed = names(await privateList(list))
    assert.equal(recalled.includes('mem-toggle-coding'), !enabled)
    assert.equal(listed.includes('mem-toggle-coding'), !enabled)
    assert.ok(recalled.includes('mem-toggle-rp'))
  }
})

test('dictionary-only sources participate in search, anchors and concept recall', () => {
  const source = fixture('dictionary-only')
  const reader = fixture('dictionary-reader')
  const { term } = lexicon.upsertLexiconTerm({ libraryId: source.libraryId, term: 'DictionaryScopeBeacon',
    meaning: 'quartz lighthouse archive', source: 'user', domain: 'rp' })
  assert.deepEqual(Object.keys(state.loadPrivateIndex(source.libraryId).entries), [])
  assert.ok(lexScope.lexiconSources(reader.binding).some(item => item.libraryId === source.libraryId))
  assert.ok(lexScope.lexiconSearch(reader.binding, 'DictionaryScopeBeacon').items.some(item => item.termId === term.termId))
  assert.ok(lexScope.lexiconVisibleTerms(reader.binding).terms.some(item => item.termId === term.termId))
  assert.ok(lexScope.recallLexicon(reader.binding, 'quartz lighthouse').hits.some(item => item.termId === term.termId))
})

test('a cached list is invalidated when only the project path changes', async () => {
  const f = fixture('project-list-cache', 'coding')
  seed(f.libraryId, 'mem-path-only', { domain: 'project:Project' })
  state.setSessionBinding(f.sessionId, { scopeKey: '/srv/Project' })
  const args = { exec: f.exec, libraryId: f.libraryId, preferIndex: true }
  assert.deepEqual(names(await privateList(args)), ['mem-path-only'])
  state.setSessionBinding(f.sessionId, { scopeKey: '/srv/project' })
  assert.deepEqual(names(await privateList(args)), [])
})

test('warm lexicon concept views follow isolation toggles without a dictionary write', async () => {
  const f = fixture('lexicon-toggle')
  const { term } = lexicon.upsertLexiconTerm({ libraryId: f.libraryId, term: 'LexiconToggleBeacon',
    meaning: 'obsidian waterfall semaphore', source: 'user', domain: 'coding' })
  try {
    for (const enabled of [false, true, false, true]) {
      state.updateSettings({ domainIsolation: enabled })
      const read = () => lexScope.recallLexicon(f.binding, 'obsidian waterfall').hits.some(item => item.termId === term.termId)
      assert.equal(read(), !enabled)
      await lexRt.waitForLexiconRt()
      assert.equal(read(), !enabled)
    }
  } finally { state.updateSettings({ domainIsolation: true }) }
})

test('project paths preserve POSIX case while Windows drive and UNC paths ignore it', () => {
  for (const [id, scopeKey, target, expected] of [
    ['lib_case_linux', '/srv/Project', '/srv/project', false],
    ['lib_case_drive', 'D:/fixture/project', 'd:\\fixture\\project', true],
    ['lib_case_unc', '\\\\server\\Share\\Project', '//SERVER/share/project', true],
  ]) {
    state.updateState(draft => { draft.libraries[id] = { name: id, scopeKey }; return draft })
    assert.equal(projectEntryVisible({ domain: 'coding' }, { domain: 'coding', libraryId: id,
      binding: { libraryId: 'lib_case_reader', scopeKey: target } }), expected)
  }
  assert.equal(domainEntryVisible({ domain: 'project:Project' }, { domain: 'coding', binding: { scopeKey: '/srv/project' } }), false)
  assert.equal(domainEntryVisible({ domain: 'project:Project' }, { domain: 'coding', binding: { scopeKey: '/srv/Project' } }), true)
  assert.equal(domainEntryVisible({ domain: 'project:Project' }, { domain: 'coding', binding: { scopeKey: 'D:/code/project' } }), true)
})
