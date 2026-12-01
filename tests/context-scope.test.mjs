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
