// 移植入口（lib/port-surface.js）的契约测试。
//
// 这里模拟的是「没有宿主」的调用方（MCP server / CLI）：没有 ctx、没有会话、没有
// 注入钩子，只有 libraryId 和工具规格。任何一条挂掉都意味着移植方会踩坑，而这些
// 坑在宿主内是测不到的。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-port-'))
process.env.DSH_MEMU_HOME = home

// 只从公开入口取能力：适配器就该这么用，测试顺带证明入口自洽。
const port = await import('../lib/port-surface.js')
const { createLibrary, ensureSession, loadPrivateIndex, savePrivateIndex, setWorkspacePolicy, loadGlobalIndex, saveGlobalIndex, setSessionBinding } = await import('../lib/state.js')
const { dispatch } = await import('../lib/rpc.js')

test('the memory-only port loads without host peers or the test loader', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const port = await import('dsh-memu-memory/port-memory')
    for (const name of ['privateRecall', 'privateRemember', 'privateList', 'privateUpdate', 'privateArchive', 'globalRecall', 'globalList', 'createLibrary']) {
      if (typeof port[name] !== 'function') throw new Error(name)
    }
    if ('collectToolSpecs' in port || 'privateDelete' in port) throw new Error('unexpected capability')
  `], { cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 30_000 })
  assert.equal(result.status, 0, result.stderr)
})

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

function seed(libraryId, id, entry) {
  const index = loadPrivateIndex(libraryId)
  index.entries[id] = {
    layer: 'long_term', title: id, content: `body of ${id}`, status: 'active',
    createdAt: '2026-11-01T00:00:00.000Z', ...entry,
  }
  savePrivateIndex(libraryId, index)
}

test('collectToolSpecs hands out every hosted tool as plain data', () => {
  const specs = port.collectToolSpecs()
  // 宿主实际挂载的是 collectToolSpecs() 返回的完整工具集（私有读写 + 词典 + 全局 +
  // status）；数量门槛变了说明工具面本身变了，移植方需要重新核对。
  assert.ok(specs.length >= 14, `expected the full tool set, got ${specs.length}`)
  const names = new Set(specs.map((spec) => spec.name))
  for (const required of ['memu_private_recall', 'memu_private_remember', 'memu_private_list', 'memu_status']) {
    assert.ok(names.has(required), `${required} must be part of the surface`)
  }
  for (const spec of specs) {
    assert.equal(typeof spec.name, 'string')
    assert.ok(spec.name.startsWith('memu_'), `unexpected tool name ${spec.name}`)
    assert.equal(typeof spec.description, 'string')
    assert.ok(spec.description.length > 0, `${spec.name} must carry a description`)
    assert.equal(typeof spec.parameters, 'object')
    assert.equal(typeof spec.execute, 'function')
  }
  // 幂等：再问一次不该多也不该少（内部会重跑一遍 registerTools）。
  assert.equal(port.collectToolSpecs().length, specs.length, 'asking twice must not change the set')
})

test('toInputSchema lifts host required flags into a JSON Schema array', () => {
  const specs = port.collectToolSpecs()
  const recall = specs.find((spec) => spec.name === 'memu_private_recall')
  assert.ok(recall, 'memu_private_recall must be part of the surface')
  const schema = port.toInputSchema(recall.parameters)
  assert.equal(schema.type, 'object')
  // action="timeline" takes no query, so the host schema keeps query optional;
  // with no required fields left, toInputSchema may omit the required array.
  assert.ok(schema.required === undefined || Array.isArray(schema.required), 'required must be absent or an array')
  assert.equal((schema.required || []).includes('query'), false)
  assert.equal(schema.properties.query.type, 'string')
  // 宿主方言的 required 是属性上的布尔，不能漏进 JSON Schema。
  assert.equal(schema.properties.query.required, undefined, 'per-property required must not survive')
  const remember = specs.find((spec) => spec.name === 'memu_private_remember')
  const rememberSchema = port.toInputSchema(remember.parameters)
  assert.ok(rememberSchema.required.includes('content'), 'required flags on other tools still lift')
  assert.equal(rememberSchema.properties.content.required, undefined)
})

test('privateRecall serves an explicit library with no session at all', async () => {
  const lib = createLibrary({ name: 'port-recall', cwd: path.join(home, 'port-recall') })
  seed(lib.id, 'mem-port-1', { title: '主题偏好', content: '用户偏好深色主题，讨厌弹窗。' })
  const result = await port.privateRecall({ libraryId: lib.id, query: '深色主题' })
  assert.ok(result && Array.isArray(result.files), 'recall must return a files array')
  assert.ok(result.files.some((file) => file.name === 'mem-port-1'), 'the seeded memory must be recalled')
})

test('privateRecall without a session and without a library still refuses', async () => {
  await assert.rejects(() => port.privateRecall({ query: 'x' }), /no bound session/)
})

test('an unknown libraryId is rejected instead of silently returning nothing', async () => {
  // loadPrivateIndex 对未知库给的是空索引，不校验就会变成「静默零命中」——
  // 对一个拼错的 libraryId 来说，安静的空结果比报错更难查。
  await assert.rejects(
    () => port.privateRecall({ libraryId: 'lib-does-not-exist', query: 'x' }),
    /unknown library/,
  )
})

test('an explicit library never pulls in a sibling library', async () => {
  const a = createLibrary({ name: 'port-own-a', cwd: path.join(home, 'port-own-a') })
  const b = createLibrary({ name: 'port-own-b', cwd: path.join(home, 'port-own-b') })
  seed(a.id, 'mem-own', { content: '只在 A 库里的锚点词 蓝色钥匙' })
  seed(b.id, 'mem-foreign', { content: '只在 B 库里的锚点词 蓝色钥匙' })
  const result = await port.privateRecall({ libraryId: a.id, query: '蓝色钥匙' })
  assert.ok(result.files.length > 0, 'the owning library must still answer')
  assert.ok(
    result.files.every((file) => (file.libraryId || a.id) === a.id),
    'no cross-library rows without a session',
  )
})

test('a bound session keeps behaving as before', async () => {
  const cwd = path.join(home, 'port-bound')
  const lib = createLibrary({ name: 'port-bound', cwd })
  seed(lib.id, 'mem-bound', { content: '会话里的锚点词 红色雨伞' })
  ensureSession('port-session-1', { cwd, libraryId: lib.id })
  const exec = { agent: { session: { header: { id: 'port-session-1', cwd } } } }
  const result = await port.privateRecall({ exec, query: '红色雨伞' })
  assert.ok(result.files.some((file) => file.name === 'mem-bound'), 'the bound session path must be unchanged')
})

test('privateRemember writes with only a libraryId', async () => {
  const lib = createLibrary({ name: 'port-write', cwd: path.join(home, 'port-write') })
  await port.privateRemember({ libraryId: lib.id, content: '无会话也能写，但必须显式给库。', title: '无会话写入' })
  const listed = await port.privateList({ libraryId: lib.id })
  // privateList 返回的是原始行（标题在 entry 里）；privateListView 才做顶层投影。
  assert.ok(
    (listed.files || []).some((file) => (file.entry?.title || file.title) === '无会话写入'),
    'the written memory must be listed from the same library',
  )
})

test('port omits raw storage and destructive management functions', () => {
  for (const name of ['loadPrivateIndex', 'loadGlobalIndex', 'privateDelete', 'globalDelete', 'globalSetStatus', 'previewDelete', 'restoreDeleted']) {
    assert.equal(port[name], undefined, `${name} belongs to the internal management surface`)
  }
})

test('port preserves duplicate draft outcomes without revealing hidden duplicate ids', async () => {
  const lib = createLibrary({ name: 'port-dedup-outcome', cwd: path.join(home, 'port-dedup-outcome') })
  const visible = { title: 'Migration checks', content: 'Project Alder requires a rollback script for every PostgreSQL migration.' }
  const first = await port.privateRemember({ libraryId: lib.id, ...visible })
  const duplicate = await port.privateRemember({ libraryId: lib.id, ...visible })
  assert.equal(duplicate.deduped, true)
  assert.equal(duplicate.pending, true)
  assert.equal(duplicate.existingId, first.id)
  assert.equal(duplicate.entry.status, 'pending_review')
  const hiddenId = 'mem-hidden-port-duplicate'
  const hidden = { title: 'Hidden delivery address', content: 'Deliver the sapphire parcel to the north warehouse loading dock, gate 73.' }
  seed(lib.id, hiddenId, { ...hidden, visibility: 'secret' })
  const hiddenDuplicate = await port.privateRemember({ libraryId: lib.id, ...hidden })
  assert.equal(hiddenDuplicate.deduped, true)
  assert.equal(hiddenDuplicate.pending, true)
  assert.equal(hiddenDuplicate.existingId, undefined)
  assert.ok(!JSON.stringify(hiddenDuplicate).includes(hiddenId))
})

test('session-less private/global reads enforce identity boundaries without weakening browser management', async () => {
  const lib = createLibrary({ name: 'port-restricted', cwd: path.join(home, 'port-restricted') })
  const cases = {
    secret: { visibility: 'secret' },
    channel: { context: { channelId: 'restricted-channel' } },
    character: { context: { characterId: 'restricted-character' } },
    world: { context: { worldId: 'restricted-world' } },
    branch: { context: { branchId: 'restricted-branch' } },
    known: { context: { knownBy: ['restricted-knower'] } },
    archived: { status: 'archived' },
    pending: { status: 'pending_review' },
  }
  const global = loadGlobalIndex()
  const hiddenIds = []
  for (const [name, patch] of Object.entries(cases)) {
    const id = `mem-restricted-${name}`
    hiddenIds.push(id)
    seed(lib.id, id, { title: `private hidden ${name}`, content: `restricted needle body ${name}`, ...patch })
    global.entries[`g${id}`] = { layer: 'long_term', domain: 'general', status: 'active', title: `global hidden ${name}`, content: `restricted needle global ${name}`, ...patch }
  }
  saveGlobalIndex(global)
  seed(lib.id, 'mem-port-visible', {
    content: 'restricted needle visible content',
    conflicts_with: hiddenIds[0],
    links: hiddenIds.map(to => ({ to, kind: 'conflict', note: `hidden edge ${to}` })),
  })
  const g = loadGlobalIndex()
  g.entries['gmem-port-visible'] = {
    layer: 'long_term', domain: 'general', status: 'active', title: 'global visible', content: 'restricted needle global visible content',
    absorbedFrom: hiddenIds.map(id => `g${id}`), representativeId: `g${hiddenIds[0]}`,
    absorbSnapshot: { target: { id: `g${hiddenIds[0]}` }, sources: [{ id: `g${hiddenIds[1]}`, links: [{ to: `g${hiddenIds[2]}` }] }], rewired: [{ entryId: `g${hiddenIds[3]}` }] },
    pendingAbsorb: { targetId: `g${hiddenIds[0]}`, sourceIds: hiddenIds },
    maintenanceSnapshot: { hiddenBody: 'internal-maintenance-body', id: hiddenIds[0] },
    audit: { id: hiddenIds[0] }, vector: { generation: 'internal-vector-generation' },
  }
  saveGlobalIndex(g)
  for (const options of [{}, { restricted: false, admin: true, preferIndex: false }]) {
    const listed = await port.privateList({ libraryId: lib.id, ...options })
    assert.deepEqual(listed.files.map(file => file.name), ['mem-port-visible'])
    const recalled = await port.privateRecall({ libraryId: lib.id, query: 'restricted needle', topK: 20, relevanceThreshold: 0, ...options })
    assert.ok(recalled.files.some(file => file.name === 'mem-port-visible'))
    const globalListed = await port.globalList({ domain: 'general', ...options })
    assert.ok(globalListed.files.some(file => file.name === 'gmem-port-visible'))
    const globalRecalled = await port.globalRecall({ query: 'restricted needle', topK: 20, relevanceThreshold: 0, ...options })
    assert.ok(globalRecalled.files.some(file => file.name === 'gmem-port-visible'))
    for (const result of [listed, recalled, globalListed, globalRecalled]) {
      const serialized = JSON.stringify(result)
      for (const id of hiddenIds) assert.ok(!serialized.includes(id), `hidden id must not leak via files, conflict groups, raw or relation placeholders: ${id}`)
      assert.equal(result.raw, null)
      assert.ok(!serialized.includes('internal-maintenance-body'))
      assert.ok(!serialized.includes('internal-vector-generation'))
    }
  }
  const browser = await dispatch({}, 'browseLibrary', { libraryId: lib.id })
  assert.deepEqual(new Set(browser.files.map(file => file.id)), new Set(['mem-port-visible', ...hiddenIds]), 'management retains archived, review, secret and context-scoped rows')
  await dispatch({}, 'updateMemory', { libraryId: lib.id, id: hiddenIds[0], patch: { title: 'managed secret' } })
  assert.equal(loadPrivateIndex(lib.id).entries[hiddenIds[0]].title, 'managed secret')
  for (const id of hiddenIds) {
    await assert.rejects(() => port.privateUpdate({ libraryId: lib.id, id, title: 'forbidden' }), /unknown memory/)
    assert.throws(() => port.privateArchive({ libraryId: lib.id, id }), /unknown memory/)
  }
  await port.privateUpdate({ libraryId: lib.id, id: 'mem-port-visible', title: 'updated visible' })
  assert.equal(loadPrivateIndex(lib.id).entries['mem-port-visible'].title, 'updated visible')
  const written = await port.privateRemember({ libraryId: lib.id, title: 'new boundary record', content: 'A newly supplied fact owned by another character.', context: { characterId: 'other' } })
  assert.ok(written.id)
  assert.equal(written.entry, null, 'permission to supply a scoped record does not grant read identity')
  const hidden = await port.privateUpdate({ libraryId: lib.id, id: 'mem-port-visible', visibility: 'secret' })
  assert.equal(hidden.entry, null, 'an edit that hides its result must not return the body')
})

test('bound port reads honor character identity and keep explicit secret reads', async () => {
  const cwd = path.join(home, 'port-identity')
  const binding = ensureSession('port-identity', { cwd })
  setSessionBinding('port-identity', { memoryContext: { characterId: 'hero' } })
  seed(binding.libraryId, 'mem-port-hero', { context: { knownBy: ['hero'] }, content: 'identity needle hero fact' })
  seed(binding.libraryId, 'mem-port-villain', { context: { knownBy: ['villain'] }, content: 'identity needle villain fact' })
  seed(binding.libraryId, 'mem-port-secret', { visibility: 'secret', content: 'identity needle explicitly readable secret' })
  const exec = { agent: { session: { header: { id: 'port-identity', cwd } } } }
  const listed = await port.privateList({ exec })
  assert.deepEqual(new Set(listed.files.map(file => file.name)), new Set(['mem-port-hero', 'mem-port-secret']))
  const recalled = await port.privateRecall({ exec, query: 'identity needle', topK: 20, relevanceThreshold: 0 })
  assert.ok(recalled.files.some(file => file.name === 'mem-port-hero'))
  assert.ok(!JSON.stringify(recalled).includes('mem-port-villain'))
})

test('a folder that turned private memory off stays off for session-less callers', async () => {
  const lib = createLibrary({ name: 'port-disabled', cwd: path.join(home, 'port-disabled') })
  setWorkspacePolicy(lib.scopeKey, { useLibrary: false })
  try {
    await assert.rejects(
      () => port.privateRemember({ libraryId: lib.id, content: 'x', title: 'x' }),
      /disabled for this folder/,
      'a disabled folder must not accept writes just because the caller has no session',
    )
    await assert.rejects(
      () => port.privateRecall({ libraryId: lib.id, query: 'x' }),
      /disabled for this folder/,
      'a disabled folder must not serve reads either',
    )
  } finally {
    setWorkspacePolicy(lib.scopeKey, { useLibrary: true })
  }
})
