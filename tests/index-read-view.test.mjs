import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createBoundedCache, cacheDiagnostics, estimateBytes } from '../lib/bounded-cache.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-p1-'))
process.env.DSH_MEMU_HOME = home
const state = await import('../lib/state.js')
const paths = await import('../lib/paths.js')
const memory = await import('../lib/memory.js')
test.after(() => fs.rmSync(home, { recursive: true, force: true }))

function fixture(suffix, entries = {}) {
  const lib = state.createLibrary({ name: suffix, cwd: path.join(home, suffix) })
  state.savePrivateIndex(lib.id, { version: 1, entries })
  return lib
}
const entry = (title = '海边约定') => ({ title, content: '我们下周一起去海边看星星。', status: 'active', layer: 'long_term', visibility: 'shared', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z' })

test('bounded LRU accounts Map/Set bytes, evicts by bytes and expires without sliding TTL', () => {
  assert.ok(estimateBytes(new Map([['x', new Set(['retained value'])]])) > estimateBytes(new Map()))
  assert.ok(estimateBytes(new Uint8Array(4096)) >= 4096)
  const cyclic = {}
  cyclic.self = cyclic
  assert.ok(Number.isFinite(estimateBytes(cyclic)))
  let now = 100
  const cache = createBoundedCache({ maxBytes: 300, maxEntries: 5, ttlMs: 10, now: () => now, sizeOf: () => 100 })
  cache.set('a', new Map([['x', new Set([1, 2])]]))
  cache.set('b', 2)
  cache.get('a')
  cache.set('c', 3)
  assert.equal(cache.get('b'), undefined)
  assert.equal(cache.stats().evictions, 1)
  now = 110
  assert.equal(cache.get('a'), undefined)
  assert.equal(cache.stats().expirations, 1)
  assert.ok(cache.stats().bytes <= cache.stats().maxBytes)
  cache.set('huge', 'x')
  const tiny = createBoundedCache({ maxBytes: 1 })
  tiny.set('a', 1)
  assert.equal(tiny.stats().oversized, 1)
  assert.equal(tiny.size, 0)
})

test('read-only snapshots share frozen identity but mutable loads and public results remain isolated', async () => {
  const lib = fixture('views', { 'mem-view': entry() })
  const first = state.readPrivateIndex(lib.id)
  assert.equal(first, state.readPrivateIndex(lib.id))
  assert.ok(Object.isFrozen(first.entries['mem-view']))
  assert.throws(() => { first.entries['mem-view'].title = 'bad' }, TypeError)
  assert.throws(() => state.savePrivateIndex(lib.id, first), /read-only/)
  const mutable = state.loadPrivateIndex(lib.id)
  mutable.entries['mem-view'].title = 'edited'
  assert.equal(first.entries['mem-view'].title, '海边约定')
  state.savePrivateIndex(lib.id, mutable)
  assert.equal(state.readPrivateIndex(lib.id).entries['mem-view'].title, 'edited')
  const list = await memory.privateList({ libraryId: lib.id, preferIndex: true, limit: 1 })
  list.files[0].entry.title = 'consumer mutation'
  assert.equal(state.readPrivateIndex(lib.id).entries['mem-view'].title, 'edited')
})

test('view normalization never rewrites real data; ordinary writes still persist legacy upgrades', () => {
  const lib = fixture('legacy')
  const file = path.join(paths.indexDir(), lib.id + '.json')
  paths.writeJson(file, { version: 1, entries: { 'mem-old': { ...entry(), visibility: 'session', sessionId: 'old' } } })
  const before = fs.readFileSync(file, 'utf8')
  assert.equal(state.readPrivateIndex(lib.id).entries['mem-old'].visibility, 'shared')
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  const mutable = state.loadPrivateIndex(lib.id)
  state.savePrivateIndex(lib.id, mutable)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).entries['mem-old'].visibility, 'shared')
})

test('read revisions change on same-timestamp content/tag/context writes, not injection observations', () => {
  const lib = fixture('revisions', { 'mem-rev': entry() })
  const revision = () => state.indexReadRevision(state.readPrivateIndex(lib.id))
  const original = revision()
  state.updatePrivateIndex(lib.id, index => { index.entries['mem-rev'].injectCount = 1 })
  assert.equal(revision(), original)
  state.updatePrivateIndex(lib.id, index => { index.entries['mem-rev'].tags = ['new token'] })
  assert.notEqual(revision(), original)
  const tags = revision()
  state.updatePrivateIndex(lib.id, index => { index.entries['mem-rev'].context = { characterId: 'hero' } })
  assert.notEqual(revision(), tags)
})

test('same-row concurrent changes still reject while independent rows merge', () => {
  const lib = fixture('concurrent', { 'mem-a': entry('a'), 'mem-b': entry('b') })
  const left = state.loadPrivateIndex(lib.id)
  const right = state.loadPrivateIndex(lib.id)
  left.entries['mem-a'].title = 'left'
  right.entries['mem-b'].title = 'right'
  state.savePrivateIndex(lib.id, left)
  state.savePrivateIndex(lib.id, right)
  assert.equal(state.readPrivateIndex(lib.id).entries['mem-a'].title, 'left')
  const stale = state.loadPrivateIndex(lib.id)
  state.updatePrivateIndex(lib.id, index => { index.entries['mem-a'].title = 'fresh' })
  stale.entries['mem-a'].title = 'stale'
  assert.throws(() => state.savePrivateIndex(lib.id, stale), { code: 'DSH_MEMU_CONCURRENT_MODIFICATION' })
})

test('COW=0 returns isolated mutable read snapshots and preserves write baseline safety', () => {
  const lib = fixture('fallback', { 'mem-fallback': entry() })
  const previous = process.env.DSH_MEMU_INDEX_COW
  process.env.DSH_MEMU_INDEX_COW = '0'
  try {
    const view = state.readPrivateIndex(lib.id)
    assert.ok(!Object.isFrozen(view))
    view.entries['mem-fallback'].title = 'fallback edit'
    assert.notEqual(state.readPrivateIndex(lib.id).entries['mem-fallback'].title, 'fallback edit')
    state.savePrivateIndex(lib.id, view)
    assert.equal(state.readPrivateIndex(lib.id).entries['mem-fallback'].title, 'fallback edit')
  } finally {
    if (previous === undefined) delete process.env.DSH_MEMU_INDEX_COW
    else process.env.DSH_MEMU_INDEX_COW = previous
  }
})

test('decay derived cache notices in-place edits and time buckets without mutating facts or expiry gate', () => {
  const originalNow = Date.now
  let now = Date.parse('2026-11-20T12:10:00Z')
  Date.now = () => now
  try {
    const row = { ...entry(), strength: 0.8, expiresAt: '2026-11-20T12:10:01Z' }
    const before = structuredClone(row)
    const first = memory.decayStrength(row)
    now += 500
    assert.equal(memory.decayStrength(row), first)
    row.strength = 0.4
    assert.ok(memory.decayStrength(row) < first)
    now += 1000
    assert.equal(memory.isMemoryEligible(row), false)
    row.strength = before.strength
    now += 3_600_000
    assert.ok(memory.decayStrength(row) < first)
    delete before.expiresAt
    assert.equal(row.updatedAt, before.updatedAt)
    assert.ok(!Object.hasOwn(row, 'strengthAt'))
    const undated = { strength: 0.8 }
    const undatedStrength = memory.decayStrength(undated)
    now += 7_200_000
    assert.equal(memory.decayStrength(undated), undatedStrength, 'an invalid or absent date keeps the original no-age fallback')
  } finally { Date.now = originalNow }
})

test('corpus cache stays separate across equal-sized character bindings and sceneTime', async () => {
  const rows = { 'mem-needle': { ...entry('zqneedle'), content: 'zqneedle' } }
  for (let i = 0; i < 7; i++) {
    rows[`mem-alpha-${i}`] = { ...entry('unrelated' + i), context: { characterId: 'alpha' } }
    rows[`mem-beta-${i}`] = { ...entry('zqneedle'), content: 'zqneedle', context: { characterId: 'beta' } }
  }
  const lib = fixture('bindings', rows)
  state.ensureSession('p1-bindings', { cwd: lib.scopeKey })
  state.setSessionBinding('p1-bindings', { libraryId: lib.id, memoryContext: { characterId: 'alpha' } })
  const exec = { agent: { session: { header: { id: 'p1-bindings' } } } }
  const query = () => memory.privateRecall({ exec, query: 'zqneedle', relevanceThreshold: 0, purpose: 'automatic', topK: 5 })
  const before = await query()
  assert.deepEqual(before.files.map(file => file.name), ['mem-needle'])
  state.setSessionBinding('p1-bindings', { memoryContext: { characterId: 'beta' }, sceneTime: '2027-01-01T00:00:00Z' })
  const other = await query()
  assert.deepEqual(other.files.map(file => file.name), ['mem-needle'], 'near-duplicate beta hits fold into their canonical row')
  assert.ok(other.files[0].lexical < before.files[0].lexical, 'beta uses its own higher document frequency rather than the equal-sized alpha cache')
  state.setSessionBinding('p1-bindings', { memoryContext: { characterId: 'alpha' }, sceneTime: '2027-01-02T00:00:00Z' })
  const restored = await query()
  assert.deepEqual(restored.files.map(file => file.name), ['mem-needle'])
  assert.equal(restored.files[0].lexical, before.files[0].lexical)
})

test('revision keys observe exact expiry and valid-window days without any index write', () => {
  const originalNow = Date.now
  let now = new Date(2026, 10, 20, 23, 59, 59, 0).getTime()
  Date.now = () => now
  try {
    const lib = fixture('time-key', { 'mem-time': { ...entry(), expiresAt: new Date(now + 500).toISOString(), valid_to: '2026-11-20' } })
    const view = state.readPrivateIndex(lib.id)
    const first = state.indexReadRevision(view)
    now += 499
    assert.equal(state.indexReadRevision(view), first)
    now += 1
    const expired = state.indexReadRevision(view)
    assert.notEqual(expired, first)
    now += 500
    assert.notEqual(state.indexReadRevision(view), expired)
  } finally { Date.now = originalNow }
})

test('global hidden/context entries are filtered before corpus statistics and output mutations stay isolated', async () => {
  const rows = { 'gmem-p1-needle': { ...entry('zqglobal'), content: 'zqglobal', domain: 'general' } }
  for (let i = 0; i < 7; i++) rows[`gmem-p1-filler-${i}`] = { ...entry('unrelated' + i), domain: 'general' }
  state.saveGlobalIndex({ entries: rows })
  const recall = () => memory.globalRecall({ query: 'zqglobal', relevanceThreshold: 0, topK: 5 })
  const before = await recall()
  assert.deepEqual(before.files.map(file => file.name), ['gmem-p1-needle'])
  for (let i = 0; i < 12; i++) rows[`gmem-p1-hidden-${i}`] = { ...entry('zqglobal'), content: 'zqglobal', domain: 'general', context: { characterId: 'hidden' } }
  state.saveGlobalIndex({ entries: rows })
  const after = await recall()
  assert.deepEqual(after.files.map(file => file.name), ['gmem-p1-needle'])
  assert.equal(after.files[0].lexical, before.files[0].lexical)
  after.files[0].entry.content = 'consumer mutation'
  assert.equal(state.readGlobalIndex().entries['gmem-p1-needle'].content, 'zqglobal')
})

test('cache diagnostics contain bounded counts and no titles, ids or bodies', () => {
  const diagnostic = cacheDiagnostics()
  for (const name of ['index', 'lexicalCorpus', 'recall']) {
    assert.ok(diagnostic[name].maxBytes > 0)
    assert.ok(diagnostic[name].bytes <= diagnostic[name].maxBytes)
  }
  assert.ok(!JSON.stringify(diagnostic).includes('mem-view'))
})
