import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-scope-'))
process.env.DSH_MEMU_HOME = home
const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const { dispatch } = await import('../lib/rpc.js')
test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })
function exec(id) { return { agent: { session: { header: { id } } } } }
for (const id of ['a', 'b']) state.ensureSession(id, { cwd: path.join(home, 'shared-rp'), agentPreset: 'rp' })

test('same-title claims from distinct speakers do not become contradictions', async () => {
  const a = await memory.privateRemember({ exec: exec('a'), title: '饮品偏好', content: '小甲喜欢红茶。', context: { speakerId: 'user-a' } })
  const b = await memory.privateRemember({ exec: exec('a'), title: '饮品偏好', content: '小乙不喜欢红茶。', context: { speakerId: 'user-b' } })
  assert.equal(a.entry.status, 'active')
  assert.equal(b.entry.status, 'active')
})

test('world, branch and channel isolate every recall and list surface', async () => {
  await dispatch({}, 'setMemoryContext', { sessionId: 'a', context: { channelId: 'group-1', characterId: 'hero', worldId: 'world-1', branchId: 'west' } })
  await dispatch({}, 'setMemoryContext', { sessionId: 'b', context: { channelId: 'group-2', characterId: 'hero', worldId: 'world-1', branchId: 'west' } })
  const secret = await memory.privateRemember({ exec: exec('a'), title: '剧场钥匙', content: '剧场钥匙在台灯旁。', context: { knownBy: ['hero'] } })
  assert.ok((await memory.privateRecall({ exec: exec('a'), query: secret.id })).files.length)
  assert.equal((await memory.privateRecall({ exec: exec('b'), query: secret.id })).files.length, 0)
  assert.ok(!(await memory.privateList({ exec: exec('b') })).files.some(file => file.name === secret.id))
  await dispatch({}, 'setMemoryContext', { sessionId: 'b', context: { channelId: 'group-1', characterId: 'hero', worldId: 'world-1', branchId: 'east' } })
  assert.equal((await memory.privateRecall({ exec: exec('b'), query: secret.id })).files.length, 0)
  await assert.rejects(memory.privateRemember({ exec: exec('b'), content: 'scope bypass', context: { branchId: 'west' } }), /cannot widen/)
  await assert.rejects(memory.privateRemember({ exec: exec('b'), content: 'scope widening', context: { branchId: '' } }), /cannot widen/)
})

test('privateUpdate keeps stored branch and knownBy boundaries user-editable and mirrors context to top-level fields', async () => {
  const sessionId = 'update-boundary-owner'
  const cwd = path.join(home, 'update-boundary-owner')
  state.ensureSession(sessionId, { cwd, agentPreset: 'rp' })
  await dispatch({}, 'setMemoryContext', {
    sessionId,
    context: { characterId: 'hero', branchId: 'west' },
  })
  const remembered = await memory.privateRemember({
    exec: exec(sessionId),
    title: '有界记忆',
    content: '这条记忆只属于 west 分支的 hero。',
    branchId: 'west',
    knownBy: ['hero'],
  })

  const same = await memory.privateUpdate({
    exec: exec(sessionId),
    id: remembered.id,
    content: '这条记忆只属于 west 分支的 hero，正文已更新。',
    branchId: 'west',
    knownBy: ['hero'],
  })
  assert.equal(same.entry.branch_id, 'west')
  assert.deepEqual(same.entry.known_by, ['hero'])
  assert.equal(same.entry.context.branchId, 'west')

  await assert.rejects(
    () => memory.privateUpdate({ exec: exec(sessionId), id: remembered.id, branchId: 'east' }),
    /only the user can change a stored memory boundary/,
  )
  await assert.rejects(
    () => memory.privateUpdate({ exec: exec(sessionId), id: remembered.id, branchId: null }),
    /only the user can change a stored memory boundary/,
  )
  const widened = await memory.privateUpdate({
    exec: exec(sessionId),
    id: remembered.id,
    knownBy: ['hero', 'villain'],
  })
  assert.deepEqual(widened.entry.known_by, ['hero', 'villain'])
  assert.deepEqual(widened.entry.context.knownBy, ['hero', 'villain'])
  const unhidden = await memory.privateUpdate({ exec: exec(sessionId), id: remembered.id, knownBy: [] })
  assert.equal(Object.hasOwn(unhidden.entry, 'known_by'), false)
  assert.equal(Object.hasOwn(unhidden.entry.context, 'knownBy'), false)
  await assert.rejects(
    () => memory.privateUpdate({ exec: exec(sessionId), id: remembered.id, context: { characterId: 'hero', branchId: 'east' } }),
    /only the user can change a stored memory boundary/,
  )

  const libraryId = state.getSessionBinding(sessionId).libraryId
  await memory.privateUpdate({ libraryId, id: remembered.id, context: {} })
  const cleared = state.loadPrivateIndex(libraryId).entries[remembered.id]
  assert.deepEqual(cleared.context, {})
  assert.equal(Object.hasOwn(cleared, 'branch_id'), false)
  assert.equal(Object.hasOwn(cleared, 'known_by'), false)

  await memory.privateUpdate({ libraryId, id: remembered.id, context: { branchId: 'east', knownBy: ['hero'] } })
  const relimited = state.loadPrivateIndex(libraryId).entries[remembered.id]
  assert.equal(relimited.branch_id, 'east')
  assert.deepEqual(relimited.known_by, ['hero'])
  await assert.rejects(
    () => memory.privateUpdate({ libraryId, id: remembered.id, branchId: 'west', context: { branchId: 'east' } }),
    /branchId and context\.branchId disagree/,
  )
  await assert.rejects(
    () => memory.privateUpdate({ libraryId, id: remembered.id, knownBy: ['hero'], context: { knownBy: ['villain'] } }),
    /knownBy and context\.knownBy disagree/,
  )

  const openSession = 'update-boundary-open'
  const openCwd = path.join(home, 'update-boundary-open')
  state.ensureSession(openSession, { cwd: openCwd, agentPreset: 'rp' })
  const open = await memory.privateRemember({
    exec: exec(openSession),
    title: '无边界记忆',
    content: '这条记忆原本没有分支边界。',
  })
  await dispatch({}, 'setMemoryContext', { sessionId: openSession, context: { branchId: 'open-branch' } })
  const backfilled = await memory.privateUpdate({
    exec: exec(openSession),
    id: open.id,
    branchId: 'open-branch',
  })
  assert.equal(backfilled.entry.branch_id, 'open-branch')
  assert.equal(backfilled.entry.context.branchId, 'open-branch')
  await assert.rejects(
    () => memory.privateUpdate({ exec: exec(openSession), id: open.id, branchId: 'other-branch' }),
    /only the user can change a stored memory boundary/,
  )
  const openKnown = await memory.privateUpdate({ exec: exec(openSession), id: open.id, knownBy: ['hero'] })
  assert.deepEqual(openKnown.entry.known_by, ['hero'])
})

test('privateUpdate compares legacy top-level boundaries instead of treating them as unscoped', async () => {
  const westSession = 'legacy-boundary-west'
  const eastSession = 'legacy-boundary-east'
  const cwd = path.join(home, 'legacy-boundary-update')
  state.ensureSession(westSession, { cwd })
  state.ensureSession(eastSession, { cwd })
  await dispatch({}, 'setMemoryContext', { sessionId: westSession, context: { branchId: 'west' } })
  await dispatch({}, 'setMemoryContext', { sessionId: eastSession, context: { branchId: 'east' } })
  await memory.privateRemember({ exec: exec(westSession), title: '边界旧档', content: '旧档甲：他喜欢茶。', branchId: 'west' })
  await memory.privateRemember({ exec: exec(eastSession), title: '边界旧档', content: '旧档乙：他不喜欢茶。', branchId: 'east' })
  const libraryId = state.getSessionBinding(westSession).libraryId
  state.updatePrivateIndex(libraryId, (index) => {
    for (const entry of Object.values(index.entries)) {
      entry.branch_id = entry.branch_id || entry.context?.branchId
      if (entry.context) delete entry.context.branchId
    }
  })
  const legacyId = Object.entries(state.loadPrivateIndex(libraryId).entries)
    .find(([, entry]) => entry.branch_id === 'west')?.[0]
  const updated = await memory.privateUpdate({
    libraryId,
    id: legacyId,
    content: '旧档甲修订：他喜欢茶，不喜欢咖啡。',
  })
  assert.equal(updated.entry.status, 'active')
  assert.equal(updated.entry.branch_id, 'west')
})

test('privateUpdate conflict check compares against the updated identity, not the stored speaker', async () => {
  const sessionId = 'identity-retarget'
  const cwd = path.join(home, 'identity-retarget')
  state.ensureSession(sessionId, { cwd, agentPreset: 'rp' })
  state.setSessionBinding(sessionId, { useLibrary: true })
  const first = await memory.privateRemember({ exec: exec(sessionId), title: '饮品偏好', content: '小甲喜欢红茶。', context: { speakerId: 'user-a' } })
  const second = await memory.privateRemember({ exec: exec(sessionId), title: '饮品偏好', content: '小乙不喜欢红茶。', context: { speakerId: 'user-b' } })
  // speakerId is a fact-identity key (used by sameFactContext) but not a visibility
  // boundary, so a session may retarget it. The conflict scan must judge the rewritten
  // memory against the NEW speaker, not the one still stored on the old row.
  await assert.rejects(
    () => memory.privateUpdate({ exec: exec(sessionId), id: first.id, context: { speakerId: 'user-b' }, content: '小甲其实也讨厌红茶。' }),
    new RegExp(`content conflicts with ${second.id}`),
  )
  const after = state.loadPrivateIndex(state.getSessionBinding(sessionId).libraryId).entries[first.id]
  assert.deepEqual(after.context, { speakerId: 'user-a' }, 'the rejected retarget left the original identity untouched')
})

test('clearing a legacy top-level boundary re-scopes the conflict check instead of keeping the stale branch', async () => {
  const lib = state.createLibrary({ name: 'clear-legacy-boundary', cwd: path.join(home, 'clear-legacy-boundary') })
  const now = new Date().toISOString()
  state.savePrivateIndex(lib.id, {
    entries: {
      'mem-legacy-clear': { title: '边界旧档', content: '边界旧档原正文：他喜欢茶。', status: 'active', layer: 'long_term', branch_id: 'west', createdAt: now, updatedAt: now },
      'mem-unscoped-sibling': { title: '边界旧档', content: '无边界正文：她讨厌咖啡。', status: 'active', layer: 'long_term', createdAt: now, updatedAt: now },
    },
  })
  // Management edit clears the legacy top-level boundary AND rewrites the body. The
  // old candidate kept `branch_id: 'west'` and looked like a west memory; it must now
  // be compared as the unscoped entry it is becoming, colliding with the unscoped twin.
  await assert.rejects(
    () => memory.privateUpdate({ libraryId: lib.id, id: 'mem-legacy-clear', context: {}, content: '改写后的正文：他其实喜欢咖啡。' }),
    /content conflicts with mem-unscoped-sibling/,
  )
  const after = state.loadPrivateIndex(lib.id).entries['mem-legacy-clear']
  assert.equal(after.branch_id, 'west', 'the rejected rewrite did not move the boundary')
  assert.equal(after.content, '边界旧档原正文：他喜欢茶。')
})

test('management updates and remembers compare conflicts inside the destination boundary', async () => {
  const lib = state.createLibrary({ name: 'management-boundary-conflicts', cwd: path.join(home, 'management-boundary-conflicts') })
  const now = new Date().toISOString()
  state.savePrivateIndex(lib.id, {
    entries: {
      'mem-west': {
        title: 'Tower Password', content: 'Tower Password is seven silver lanterns.',
        status: 'active', layer: 'long_term', context: { branchId: 'west' }, branch_id: 'west',
        createdAt: now, updatedAt: now,
      },
      'mem-east': {
        title: 'Tower Password', content: 'Tower Password is fourteen red lanterns.',
        status: 'active', layer: 'long_term', context: { branchId: 'east' }, branch_id: 'east',
        createdAt: now, updatedAt: now,
      },
    },
  })
  let held = null
  try {
    await memory.privateUpdate({
      libraryId: lib.id,
      id: 'mem-west',
      context: { branchId: 'east' },
      content: 'Tower Password is twenty blue lanterns.',
    })
  } catch (error) { held = error }
  assert.equal(held?.code, 'MEMORY_DRAFT_HELD')
  assert.match(held.message, /content conflicts with mem-east/)
  const index = state.loadPrivateIndex(lib.id)
  assert.deepEqual(index.entries['mem-west'].context, { branchId: 'west' })
  assert.deepEqual(index.entries[held.pendingId].context, { branchId: 'east' })
  assert.equal(index.entries[held.pendingId].branch_id, 'east')

  const remembered = await memory.privateRemember({
    libraryId: lib.id,
    title: 'Tower Password',
    content: 'Tower Password is thirty green lanterns.',
    context: { branchId: 'east' },
  })
  assert.equal(remembered.entry.status, 'pending_review')
  assert.equal(remembered.entry.conflictingWith, 'mem-east')
})

test('management pending drafts clear stale top-level branch and knownBy mirrors', async () => {
  const lib = state.createLibrary({ name: 'management-draft-context', cwd: path.join(home, 'management-draft-context') })
  const now = new Date().toISOString()
  state.savePrivateIndex(lib.id, {
    entries: {
      'mem-scoped': {
        title: 'Tower Password', content: 'Tower Password is seven silver lanterns.',
        status: 'active', layer: 'long_term',
        context: { branchId: 'west', knownBy: ['hero'] },
        branch_id: 'west', known_by: ['hero'], createdAt: now, updatedAt: now,
      },
      'mem-shared': {
        title: 'Tower Password', content: 'Tower Password is fourteen red lanterns.',
        status: 'active', layer: 'long_term', context: {}, createdAt: now, updatedAt: now,
      },
    },
  })
  let held = null
  try {
    await memory.privateUpdate({
      libraryId: lib.id,
      id: 'mem-scoped',
      context: {},
      content: 'Tower Password is twenty blue lanterns.',
    })
  } catch (error) { held = error }
  assert.equal(held?.code, 'MEMORY_DRAFT_HELD')
  assert.match(held.message, /content conflicts with mem-shared/)
  const draft = state.loadPrivateIndex(lib.id).entries[held.pendingId]
  assert.deepEqual(draft.context, {})
  assert.equal(Object.hasOwn(draft, 'branch_id'), false)
  assert.equal(Object.hasOwn(draft, 'known_by'), false)

  const accepted = await memory.resolveMemoryReview({
    libraryId: lib.id,
    id: held.pendingId,
    action: 'accept',
    resolution: 'replace',
  })
  assert.equal(accepted.status, 'active')
  const active = state.loadPrivateIndex(lib.id).entries[held.pendingId]
  assert.deepEqual(active.context, {})
  assert.equal(Object.hasOwn(active, 'branch_id'), false)
  assert.equal(Object.hasOwn(active, 'known_by'), false)
})

test('knownBy is a character knowledge boundary, not a relationship score', async () => {
  await dispatch({}, 'setMemoryContext', { sessionId: 'a', context: { characterId: 'hero' } })
  const record = await memory.privateRemember({ exec: exec('a'), title: '反派的计划', content: '叙事者记录了反派的计划，主角不知道。', context: { knownBy: ['villain'] } })
  assert.equal((await memory.privateRecall({ exec: exec('a'), query: record.id })).files.length, 0)
  assert.ok(!(await memory.privateList({ exec: exec('a') })).files.some(file => file.name === record.id))
})

test('sidebar role scopes are inherited by writes and isolate recall, previews, anchors and worker catalogs', async () => {
  const { buildAnchor, buildRecall } = await import('../lib/inject.js')
  const { memoryCatalogEvent } = await import('../lib/private.js')
  const cwd = path.join(home, 'role-scope-roundtrip')
  for (const role of ['a', 'b']) {
    const sessionId = 'role-scope-' + role
    state.ensureSession(sessionId, { cwd })
    await dispatch({}, 'setMemoryContext', { sessionId, context: { channelId: 'same-room', characterId: 'role-' + role, worldId: 'same-world', branchId: 'same-branch' } })
    state.setSessionBinding(sessionId, { useGlobal: false })
  }
  state.updateSettings({ memoryBackend: 'agent' })
  const a = await memory.privateRemember({ exec: exec('role-scope-a'), title: 'RoleScopeBeacon amber compass', content: 'RoleScopeBeacon: the amber compass is kept in the northern lighthouse.' })
  const b = await memory.privateRemember({ exec: exec('role-scope-b'), title: 'RoleScopeBeacon violet violin', content: 'RoleScopeBeacon: the violet violin belongs to the southern theater.' })
  assert.equal(a.entry.context.characterId, 'role-a', 'normal writes inherit the saved role without a model-supplied context')
  assert.equal(b.entry.context.characterId, 'role-b')
  for (const crossLibraryRecall of [false, true]) {
    state.updateSettings({ crossLibraryRecall })
    for (const [role, own, other] of [['a', a, b], ['b', b, a]]) {
      const sessionId = 'role-scope-' + role
      const binding = state.getSessionBinding(sessionId)
      assert.deepEqual((await memory.privateRecall({ exec: exec(sessionId), query: own.id })).files.map(file => file.name), [own.id])
      assert.equal((await memory.privateRecall({ exec: exec(sessionId), query: other.id })).files.length, 0)
      assert.throws(() => memory.readMemoryByRef({ exec: exec(sessionId), id: other.id }), /not eligible/)
      for (const purpose of ['automatic', 'explicit']) {
        const recalled = await memory.privateRecall({ exec: exec(sessionId), query: 'RoleScopeBeacon', relevanceThreshold: 0, purpose })
        assert.deepEqual(recalled.files.map(file => file.name), [own.id])
      }
      const preview = await dispatch({}, 'getSidebarState', { sessionId })
      assert.deepEqual(preview.private.items.map(item => item.id), [own.id])
      const listed = await memory.privateList({ exec: exec(sessionId), preferIndex: true })
      assert.deepEqual(listed.files.map(file => file.name), [own.id])
      const anchor = buildAnchor(binding, state.getSettings(), sessionId)
      assert.ok(anchor.ids.includes(own.id))
      assert.ok(!anchor.ids.includes(other.id))
      const recall = await buildRecall(binding, 'RoleScopeBeacon', 1, state.getSettings(), exec(sessionId), sessionId)
      assert.ok(recall.ids.includes(own.id))
      assert.ok(!recall.ids.includes(other.id))
      const catalog = JSON.stringify(memoryCatalogEvent({ ...binding, sessionId }))
      assert.ok(catalog.includes(own.id))
      assert.ok(!catalog.includes(other.id))
    }
  }
})

test('choosing a role does not relabel or delete existing unscoped memories', async () => {
  state.updateSettings({ crossLibraryRecall: false })
  const sessionId = 'legacy-scope'
  const original = state.ensureSession(sessionId, { cwd: path.join(home, 'legacy-scope') })
  const old = await memory.privateRemember({ exec: exec(sessionId), title: 'Unscoped shared note', content: 'A note written before the conversation has any role boundary.' })
  await dispatch({}, 'setMemoryContext', { sessionId, context: { characterId: 'role-a' } })
  assert.deepEqual((await memory.privateRecall({ exec: exec(sessionId), query: old.id })).files.map(file => file.name), [old.id])
  assert.deepEqual(state.loadPrivateIndex(original.libraryId).entries[old.id].context, {})
})
