import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-index-pages-'))
process.env.DSH_MEMU_HOME = home
const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const { dispatch } = await import('../lib/rpc.js')

test.after(() => {
  state.flushState()
  fs.rmSync(home, { recursive: true, force: true })
})

let sequence = 0
function fixture(count = 7) {
  const cwd = path.join(home, 'library-' + sequence++)
  const library = state.createLibrary({ name: 'pages', cwd })
  const entries = {}
  for (let i = count - 1; i >= 0; i--) entries[`mem-page-${i}`] = {
    title: `item ${i}`, content: `body ${i}`, domain: i % 2 ? 'coding' : 'general',
    status: 'active', visibility: 'shared', layer: 'long_term',
    createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-02T00:00:00.000Z',
  }
  state.savePrivateIndex(library.id, { version: 1, entries })
  return { library, cwd }
}

test('wall defaults to 100 rows and continues the same snapshot without gaps', async () => {
  const { library } = fixture(140)
  const first = await dispatch({}, 'browseWall', { libraryId: library.id })
  assert.equal(first.items.length, 100)
  assert.equal(first.total, 140)
  assert.equal(typeof first.snapshotRevision, 'string')
  const second = await dispatch({}, 'browseWall', {
    libraryId: library.id, offset: 100, limit: 300, snapshotRevision: first.snapshotRevision,
  })
  assert.equal(second.items.length, 40)
  assert.equal(second.total, 140)
  assert.equal(second.snapshotRevision, first.snapshotRevision)
  const ids = [...first.items, ...second.items].map(item => item.id)
  assert.equal(new Set(ids).size, 140)
  assert.deepEqual([...ids].sort(), Array.from({ length: 140 }, (_, i) => `mem-page-${i}`).sort())
})

test('wall snapshot pages have deterministic ties and no missing or duplicated ids', async () => {
  const { library } = fixture()
  let offset = 0
  let snapshotRevision
  const ids = []
  do {
    const page = await dispatch({}, 'browseWall', { libraryId: library.id, limit: 2, offset, snapshotRevision })
    assert.equal(page.total, 7)
    assert.equal(typeof page.snapshotRevision, 'string')
    snapshotRevision = page.snapshotRevision
    ids.push(...page.items.map(item => item.id))
    offset += page.items.length
  } while (offset < 7)
  assert.deepEqual(ids, Array.from({ length: 7 }, (_, i) => `mem-page-${i}`))
})

test('a write between wall pages rejects the old snapshot instead of shifting offsets', async () => {
  const { library } = fixture()
  const first = await dispatch({}, 'browseWall', { libraryId: library.id, limit: 2 })
  const index = state.loadPrivateIndex(library.id)
  index.entries['mem-page-1'].updatedAt = '2026-11-03T00:00:00.000Z'
  state.savePrivateIndex(library.id, index)
  await assert.rejects(dispatch({}, 'browseWall', { libraryId: library.id, limit: 2, offset: 2, snapshotRevision: first.snapshotRevision }), { code: 'MEMORY_CHANGED' })
  const restarted = await dispatch({}, 'browseWall', { libraryId: library.id, limit: 2 })
  assert.equal(restarted.items[0].id, 'mem-page-1')
})

test('private list and RPC browser slice before hydration, and keep the full total', async () => {
  const { library } = fixture()
  const first = await memory.privateList({ libraryId: library.id, preferIndex: true, limit: 2 })
  assert.equal(first.total, 7)
  const second = await dispatch({}, 'browseLibrary', { libraryId: library.id, limit: 2, offset: 2, snapshotRevision: first.snapshotRevision })
  assert.equal(second.total, 7)
  assert.deepEqual(second.files.map(file => file.id), ['mem-page-2', 'mem-page-3'])
  assert.deepEqual(first.files.map(file => file.name), ['mem-page-0', 'mem-page-1'])
})

test('domain counts list all domains and filtering happens before paging', async () => {
  const { library } = fixture()
  const page = await dispatch({}, 'browseWall', { libraryId: library.id, limit: 2, domain: ' CODING ' })
  assert.equal(page.total, 3)
  assert.deepEqual(page.items.map(item => item.id), ['mem-page-1', 'mem-page-3'])
  assert.deepEqual(page.domains, ['coding', 'general'])
})

test('wall search accepts an exact memory id before pagination', async () => {
  const { library } = fixture()
  const page = await dispatch({}, 'browseWall', { libraryId: library.id, limit: 2, query: 'MEM-PAGE-4' })
  assert.equal(page.total, 1)
  assert.deepEqual(page.items.map(item => item.id), ['mem-page-4'])
})

test('session/context changes invalidate list snapshots and cannot reuse another visibility set', async () => {
  const { library, cwd } = fixture(3)
  state.ensureSession('page-character', { cwd, libraryId: library.id })
  const index = state.loadPrivateIndex(library.id)
  index.entries['mem-page-0'].context = { characterId: 'alice' }
  state.savePrivateIndex(library.id, index)
  state.setSessionBinding('page-character', { memoryContext: { characterId: 'alice' } })
  const exec = { agent: { session: { header: { id: 'page-character' } } } }
  const first = await memory.privateList({ exec, preferIndex: true, limit: 1 })
  assert.equal(first.total, 3)
  state.setSessionBinding('page-character', { memoryContext: { characterId: 'bob' } })
  await assert.rejects(memory.privateList({ exec, preferIndex: true, limit: 1, offset: 1, snapshotRevision: first.snapshotRevision }), { code: 'MEMORY_CHANGED' })
  const changed = await memory.privateList({ exec, preferIndex: true, limit: 3 })
  assert.equal(changed.total, 2)
  assert.ok(changed.files.every(file => file.name !== 'mem-page-0'))
})

test('global list pages use the same revision guard', async () => {
  const entries = Object.fromEntries([0, 1, 2].map(i => [`gmem-page-${i}`, {
    title: `global ${i}`, content: 'global body', domain: 'universal', status: 'active',
    createdAt: '2026-11-01T00:00:00.000Z',
  }]))
  state.saveGlobalIndex({ version: 1, entries })
  const first = await dispatch({}, 'listGlobal', { limit: 1 })
  assert.equal(first.total, 3)
  const second = await dispatch({}, 'listGlobal', { limit: 1, offset: 1, snapshotRevision: first.snapshotRevision })
  assert.deepEqual(second.files.map(file => file.id), ['gmem-page-1'])
  state.saveGlobalIndex({ version: 1, entries: {} })
  await assert.rejects(dispatch({}, 'listGlobal', { limit: 1, offset: 2, snapshotRevision: first.snapshotRevision }), { code: 'MEMORY_CHANGED' })
})
