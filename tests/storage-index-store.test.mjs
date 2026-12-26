import test from 'node:test'
import assert from 'node:assert/strict'
import { createIndexWriter } from '../lib/storage/index-store.js'

function fixture(initial) {
  let disk = structuredClone(initial)
  let writes = 0
  let locks = 0
  let remembered = null
  const writer = createIndexWriter({
    withFileLock(file, fn) {
      locks += 1
      return fn()
    },
    readJson() {
      return structuredClone(disk)
    },
    writeJson(file, next) {
      writes += 1
      disk = structuredClone(next)
    },
    assertJsonShape(file, value, validate) {
      if (!validate(value)) throw new Error('invalid index shape')
    },
    rememberIndex(file, next) {
      remembered = next
    },
  })
  return {
    writer,
    get disk() { return disk },
    set disk(value) { disk = structuredClone(value) },
    get writes() { return writes },
    get locks() { return locks },
    get remembered() { return remembered },
  }
}

test('index writer rejects read-only views before acquiring the file lock', () => {
  const state = fixture({ version: 1, entries: {} })
  const view = state.writer.markReadOnly({ version: 1, entries: {} })
  assert.throws(() => state.writer.write('index.json', view), /read-only index view/)
  assert.equal(state.locks, 0)
  assert.equal(state.writes, 0)
})

test('index writer preserves unrelated concurrent writes and merges observation fields', () => {
  const initial = {
    version: 1,
    entries: {
      a: { content: 'old', status: 'active', injectCount: 1 },
      b: { content: 'base', status: 'active' },
    },
  }
  const state = fixture(initial)
  const mutable = structuredClone(initial)
  state.writer.setBaseline(mutable, structuredClone(initial))

  state.disk = {
    version: 1,
    entries: {
      a: { content: 'old', status: 'active', injectCount: 4, lastInjectAt: '2026-12-24T10:00:00Z' },
      b: { content: 'concurrent', status: 'active' },
      c: { content: 'also concurrent', status: 'active' },
    },
  }
  mutable.entries.a.content = 'mine'
  let persisted = null
  const saved = state.writer.write('index.json', mutable, (value, details) => {
    persisted = { value, details }
  })

  assert.equal(saved.entries.a.content, 'mine')
  assert.equal(saved.entries.a.injectCount, 4, 'observation from the concurrent writer survives')
  assert.equal(saved.entries.a.lastInjectAt, '2026-12-24T10:00:00Z')
  assert.equal(saved.entries.b.content, 'concurrent', 'an unrelated concurrent entry survives')
  assert.equal(saved.entries.c.content, 'also concurrent', 'a concurrent addition survives')
  assert.deepEqual(persisted.details.changedIds, ['a'])
  assert.equal(state.remembered, saved)
  assert.deepEqual(state.writer.changedIdsOf(saved), ['a'])
  assert.equal(state.writes, 1)
})

test('index writer rejects concurrent semantic edits without overwriting disk', () => {
  const initial = { version: 1, entries: { a: { content: 'base', status: 'active' } } }
  const state = fixture(initial)
  const mutable = structuredClone(initial)
  state.writer.setBaseline(mutable, structuredClone(initial))
  state.disk = { version: 1, entries: { a: { content: 'theirs', status: 'active' } } }
  mutable.entries.a.content = 'mine'

  assert.throws(
    () => state.writer.write('index.json', mutable),
    (error) => error.code === 'DSH_MEMU_CONCURRENT_MODIFICATION',
  )
  assert.equal(state.disk.entries.a.content, 'theirs')
  assert.equal(state.writes, 0)
  assert.equal(state.locks, 1)
})

test('index writer keeps observation-only updates monotonic against disk', () => {
  const initial = { version: 1, entries: { a: { content: 'base', injectCount: 1 } } }
  const state = fixture(initial)
  const mutable = structuredClone(initial)
  state.writer.setBaseline(mutable, structuredClone(initial))
  state.disk = { version: 1, entries: { a: { content: 'base', injectCount: 6 } } }
  mutable.entries.a.injectCount = 2

  const saved = state.writer.write('index.json', mutable)
  assert.equal(saved.entries.a.injectCount, 6)
  assert.deepEqual(state.writer.changedIdsOf(saved), ['a'])
})

test('index writer writes direct snapshots without CAS metadata', () => {
  const state = fixture({ version: 1, entries: {} })
  const index = { version: 1, entries: { a: { content: 'direct' } } }
  let details = null
  const saved = state.writer.write('index.json', index, (value, meta) => { details = meta })
  assert.equal(saved, index)
  assert.equal(details.changedIds, null)
  assert.equal(state.writer.changedIdsOf(saved), null)
  assert.equal(state.remembered, index)
})
