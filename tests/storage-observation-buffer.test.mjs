import test from 'node:test'
import assert from 'node:assert/strict'
import { createObservationBuffer } from '../lib/storage/index.js'

test('observation buffer merges monotonic counters and latest timestamps', () => {
  const persisted = []
  const buffer = createObservationBuffer({ persist: (record) => persisted.push(record) })
  assert.equal(buffer.stage({
    file: 'private.json', scope: 'private', libraryId: 'lib-1',
    updates: {
      'm-1': { injectCount: 2, lastInjectAt: '2026-01-02T00:00:00Z', note: 'old' },
      'm-2': { accessCount: 1 },
    },
  }), 2)
  buffer.stage({
    file: 'private.json',
    updates: {
      'm-1': { injectCount: 1, lastInjectAt: '2026-01-03T00:00:00Z', note: 'new' },
      'm-2': { accessCount: 4, lastInjectAt: '2026-01-01T00:00:00Z' },
    },
  })
  const updates = buffer.entries('private.json')
  assert.deepEqual(updates.get('m-1'), { injectCount: 2, lastInjectAt: '2026-01-03T00:00:00Z', note: 'new' })
  assert.deepEqual(updates.get('m-2'), { accessCount: 4, lastInjectAt: '2026-01-01T00:00:00Z' })
  assert.equal(buffer.flush(), 2)
  assert.equal(persisted.length, 1)
  assert.equal(persisted[0].libraryId, 'lib-1')
  assert.equal(buffer.entries('private.json'), null)
})

test('observation buffer pauses staging and flushing during restore', () => {
  const persisted = []
  const buffer = createObservationBuffer({ persist: (record) => persisted.push(record), delayMs: 60_000 })
  buffer.stage({ file: 'global.json', scope: 'global', updates: { 'm-1': { accessCount: 1 } } })
  buffer.pause()
  assert.equal(buffer.stage({ file: 'global.json', scope: 'global', updates: { 'm-2': { accessCount: 1 } } }), 0)
  assert.equal(buffer.flush(), 0)
  assert.equal(persisted.length, 0)
  buffer.resume()
  assert.equal(buffer.flush(), 1)
  assert.equal(persisted[0].scope, 'global')
  assert.equal(persisted[0].libraryId, null)
})

test('observation buffer defers writes while any private index batch holds the file', async () => {
  let writes = 0
  const buffer = createObservationBuffer({ persist: () => { writes += 1 }, delayMs: 60_000 })
  const releaseFirst = buffer.holdFile('private.json')
  const releaseSecond = buffer.holdFile('private.json')
  buffer.stage({ file: 'private.json', libraryId: 'lib-1', updates: { 'm-1': { injectCount: 1 } } })
  assert.equal(buffer.flush(), 0)
  releaseFirst()
  releaseFirst()
  assert.equal(buffer.flush(), 0)
  releaseSecond()
  assert.equal(buffer.flush(), 1)
  assert.equal(writes, 1)
})

test('observation buffer keeps unsaved observations on failure and settles only satisfied entries', () => {
  let failure = Object.assign(new Error('busy'), { code: 'EPERM' })
  const warnings = []
  const buffer = createObservationBuffer({
    persist: () => { if (failure) throw failure },
    warn: (message) => warnings.push(message),
    isRetryable: (code) => code === 'EPERM',
    delayMs: 60_000,
  })
  buffer.stage({
    file: 'global.json', scope: 'global',
    updates: { 'm-1': { accessCount: 5, lastAccessAt: '2026-01-03T00:00:00Z' }, 'm-2': { injectCount: 2 } },
  })
  assert.equal(buffer.flush(), 0)
  assert.match(warnings[0], /global/)
  assert.ok(buffer.entries('global.json').has('m-1'))

  buffer.settle('global.json', { entries: { 'm-1': { accessCount: 5, lastAccessAt: '2026-01-02T00:00:00Z' } } })
  assert.ok(buffer.entries('global.json').has('m-1'))
  buffer.settle('global.json', { entries: { 'm-1': { accessCount: 5, lastAccessAt: '2026-01-03T00:00:00Z' }, 'm-2': { injectCount: 2 } } })
  assert.equal(buffer.entries('global.json'), null)

  failure = null
  buffer.stage({ file: 'global.json', scope: 'global', updates: { 'm-3': { accessCount: 1 } } })
  assert.equal(buffer.flush(), 1)
  assert.equal(buffer.entries('global.json'), null)
})

test('observation buffer clear drops queued writes without releasing active batch holds', () => {
  let writes = 0
  const buffer = createObservationBuffer({ persist: () => { writes += 1 }, delayMs: 60_000 })
  const release = buffer.holdFile('private.json')
  buffer.stage({ file: 'private.json', libraryId: 'lib-1', updates: { 'm-1': { injectCount: 1 } } })
  buffer.clear()
  assert.equal(buffer.entries('private.json'), null)
  buffer.stage({ file: 'private.json', libraryId: 'lib-1', updates: { 'm-2': { injectCount: 1 } } })
  assert.equal(buffer.flush(), 0)
  release()
  assert.equal(buffer.flush(), 1)
  assert.equal(writes, 1)
})
