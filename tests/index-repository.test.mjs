import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createBoundedCache } from '../lib/bounded-cache.js'
import { createObservationBuffer, mergeObservationPatch } from '../lib/storage/observation-buffer.js'
import {
  INDEX_OBSERVATION_FIELDS,
  createIndexWriter,
  validMemoryIndex,
  withoutObservationFields,
} from '../lib/storage/index-store.js'
import { createIndexRepository } from '../lib/storage/index-repository.js'
import { migrateIndexVisibility } from '../lib/visibility.js'
import { localCalendarDay } from '../lib/temporal.js'
import { isSafeId } from '../lib/paths.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-index-repository-state-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')

function makeRepository() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-index-repository-'))
  const indexDirPath = path.join(root, 'index')
  fs.mkdirSync(indexDirPath, { recursive: true })
  const events = []
  const syncCalls = []
  const warnings = []
  const indexCache = createBoundedCache({ name: `index-test-${path.basename(root)}`, maxBytes: 64 * 1024 * 1024, maxEntries: 16, ttlMs: 300000 })
  const clearIndexCache = indexCache.clear.bind(indexCache)
  indexCache.clear = () => {
    events.push('cache.clear')
    return clearIndexCache()
  }
  const observationBuffer = createObservationBuffer({
    persist(record) {
      repository.persistObservation(record)
    },
    warn: message => warnings.push(message),
    delayMs: 60_000,
  })
  const clearObservationBuffer = observationBuffer.clear.bind(observationBuffer)
  observationBuffer.clear = () => {
    events.push('observation.clear')
    return clearObservationBuffer()
  }
  const stateFile = () => path.join(root, 'state.json')
  const globalIndexFile = () => path.join(indexDirPath, 'global.json')
  const readJsonFile = (file, fallback = null) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      return fallback
    }
  }
  const writeJsonFile = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(value, null, 2))
  }
  const repository = createIndexRepository({
    stateFile,
    globalIndexFile,
    indexDir: () => indexDirPath,
    createBoundedCache: () => indexCache,
    createIndexWriter,
    INDEX_OBSERVATION_FIELDS,
    withoutObservationFields,
    validMemoryIndex,
    mergeObservationPatch,
    observationBuffer,
    localCalendarDay,
    migrateIndexVisibility,
    isSafeId,
    readJson: readJsonFile,
    writeJson: writeJsonFile,
    assertJsonShape: (file, value, valid) => {
      if (valid(value)) return value
      throw new Error(`invalid shape: ${path.basename(file)}`)
    },
    readFailure: () => null,
    withFileLock: (file, action) => action(),
    retryStoreWrite: async action => action(),
    syncIndexToSqlite: (...args) => syncCalls.push(args),
    resetSqliteMigrationCache: () => events.push('sqlite.reset'),
    stamp: () => '2026-12-24T00:00:00.000Z',
    warn: message => warnings.push(message),
  })
  return {
    root,
    repository,
    events,
    syncCalls,
    warnings,
    stateFile,
    globalIndexFile,
    indexFile: libraryId => path.join(indexDirPath, `${libraryId}.json`),
    dispose() {
      observationBuffer.clear()
      fs.rmSync(root, { recursive: true, force: true })
    },
  }
}

test.after(() => {
  try { state.flushState() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test('index repository stays independent from state.js at import time', () => {
  const source = fs.readFileSync(path.join(ROOT, 'lib', 'storage', 'index-repository.js'), 'utf8')
  assert.doesNotMatch(source, /from\s+['"][^'"]*state\.js['"]/)
  assert.doesNotMatch(source, /import\s*\(\s*['"][^'"]*state\.js['"]\s*\)/)
})

test('repository uses injected caches and preserves cache-clear ordering', t => {
  const fixture = makeRepository()
  t.after(() => fixture.dispose())
  const { repository, events } = fixture
  repository.onClearCaches(() => events.push('listener-1'))
  repository.onClearCaches(() => events.push('listener-2'))
  const before = repository.memoryRevision()
  repository.clearCaches()
  assert.deepEqual(events, ['observation.clear', 'cache.clear', 'sqlite.reset', 'listener-1', 'listener-2'])
  assert.equal(repository.memoryRevision(), before + 1)
  assert.equal(repository.syncActivity().lastWrite.kind, 'restore')
})

test('repository preserves CAS ignoring observation fields and keeps revision stable', t => {
  const fixture = makeRepository()
  t.after(() => fixture.dispose())
  const { repository, syncCalls } = fixture
  const initial = { version: 1, entries: {
    one: { title: 'one', content: 'first', status: 'active' },
    two: { title: 'two', content: 'second', status: 'active' },
  } }
  repository.savePrivateIndex('lib-a', initial)
  assert.equal(repository.memoryEntrySemanticHash({ ...initial.entries.one, injectCount: 1 }),
    repository.memoryEntrySemanticHash({ ...initial.entries.one, injectCount: 99 }))
  assert.equal(repository.sameEntrySemantics({ ...initial.entries.one, accessCount: 1 },
    { ...initial.entries.one, accessCount: 42 }), true)

  const first = repository.loadPrivateIndex('lib-a')
  const second = repository.loadPrivateIndex('lib-a')
  first.entries.one.content = 'updated'
  repository.savePrivateIndex('lib-a', first)
  const revision = repository.memoryRevision()

  second.entries.one.injectCount = 7
  second.entries.one.lastInjectAt = '2026-12-24T00:00:00.000Z'
  repository.savePrivateIndex('lib-a', second, { bumpRevision: false })
  assert.equal(repository.memoryRevision(), revision)
  assert.equal(syncCalls.at(-1)[3].observationOnly, true)

  const stored = JSON.parse(fs.readFileSync(fixture.indexFile('lib-a'), 'utf8'))
  assert.equal(stored.entries.one.content, 'updated')
  assert.equal(stored.entries.one.injectCount, 7)
  assert.equal(stored.entries.one.lastInjectAt, '2026-12-24T00:00:00.000Z')

  second.entries.one.content = 'stale'
  assert.throws(() => repository.savePrivateIndex('lib-a', second), /changed concurrently/)
  assert.equal(JSON.parse(fs.readFileSync(fixture.indexFile('lib-a'), 'utf8')).entries.one.content, 'updated')
})

test('repository preserves observation overlay, settle, batch rollback and deferred effects', async t => {
  const fixture = makeRepository()
  t.after(() => fixture.dispose())
  const { repository } = fixture
  repository.savePrivateIndex('lib-a', { version: 1, entries: {
    one: { title: 'one', content: 'first', status: 'active' },
    two: { title: 'two', content: 'second', status: 'active' },
  } })

  const frozen = repository.readPrivateIndex('lib-a')
  const revisionBefore = repository.memoryRevision()
  assert.equal(repository.stageIndexObservation({
    libraryId: 'lib-a',
    updates: { one: { accessCount: 4, lastAccessAt: '2026-12-24T00:00:00.000Z' } },
  }), 1)
  const overlay = repository.readPrivateIndex('lib-a')
  assert.equal(overlay.entries.one.accessCount, 4)
  assert.equal(repository.memoryRevision(), revisionBefore)
  assert.equal(repository.indexReadRevision(overlay), repository.indexReadRevision(frozen))
  assert.equal(repository.indexDataRevision(overlay), repository.indexDataRevision(frozen))
  assert.equal(repository.flushIndexObservations(), 1)
  assert.equal(repository.flushIndexObservations(), 0)
  assert.equal(JSON.parse(fs.readFileSync(fixture.indexFile('lib-a'), 'utf8')).entries.one.accessCount, 4)

  const effects = []
  let tokenSeen = null
  await repository.withPrivateIndexBatch('lib-a', async token => {
    tokenSeen = token
    assert.equal(repository.deferIndexBatchEffect(token, () => effects.push('committed')), true)
    assert.equal(repository.stageIndexObservation({ libraryId: 'lib-a', updates: { one: { accessCount: 9 } } }), 1)
    assert.equal(repository.flushIndexObservations(), 0)
    assert.equal(repository.privateIndexBatchSnapshot(token).entries.two.content, 'second')
    repository.updatePrivateIndex('lib-a', index => { index.entries.two.content = 'batched' }, { batchToken: token })
  })
  assert.deepEqual(effects, ['committed'])
  assert.equal(repository.privateIndexBatchSnapshot(tokenSeen), null)
  assert.equal(JSON.parse(fs.readFileSync(fixture.indexFile('lib-a'), 'utf8')).entries.two.content, 'batched')
  assert.ok(repository.flushIndexObservations() >= 1)
  assert.equal(repository.readPrivateIndex('lib-a').entries.one.accessCount, 9)

  const abortedEffects = []
  await assert.rejects(repository.withPrivateIndexBatch('lib-a', async token => {
    repository.deferIndexBatchEffect(token, () => abortedEffects.push('should-not-run'))
    repository.updatePrivateIndex('lib-a', index => { index.entries.two.content = 'rollback-me' }, { batchToken: token })
    throw new Error('aborted batch')
  }), /aborted batch/)
  assert.deepEqual(abortedEffects, [])
  assert.equal(JSON.parse(fs.readFileSync(fixture.indexFile('lib-a'), 'utf8')).entries.two.content, 'batched')
})

test('state exports remain thin delegates over one repository singleton', t => {
  const expected = [
    'memoryDbPath', 'globalDbPath', 'memoryEntrySemanticHash', 'sameEntrySemantics',
    'indexCacheStats', 'indexDataRevision', 'indexReadRevision', 'bumpMemoryRevision',
    'memoryRevision', 'noteMemoryBeat', 'syncActivity', 'memoryStamp', 'onPrivateIndexWrite',
    'onClearCaches', 'stageIndexObservation', 'flushIndexObservations', 'privateIndexBatchSnapshot',
    'deferIndexBatchEffect', 'withPrivateIndexBatch', 'loadPrivateIndex', 'readPrivateIndex',
    'savePrivateIndex', 'loadGlobalIndex', 'readGlobalIndex', 'saveGlobalIndex', 'summarizeIndex',
    'updatePrivateIndex', 'updatePrivateEntry', 'updateGlobalIndex', 'newMemoryId', 'sweepMemoryReferences',
  ]
  for (const name of expected) assert.equal(typeof state[name], 'function', `${name} must remain exported`)

  const library = state.createLibrary({ cwd: path.join(home, 'workspace'), name: 'index repository test' })
  state.updatePrivateIndex(library.id, index => {
    index.entries.one = { title: 'one', content: 'first', status: 'active', layer: 'long_term' }
  })
  const read = state.readPrivateIndex(library.id)
  assert.equal(state.readPrivateIndex(library.id), read, 'read-only view is cached by the repository singleton')
  assert.ok(state.indexDataRevision(read))
  assert.ok(state.indexReadRevision(read))
  assert.equal(state.indexCacheStats().size >= 1, true)

  let writes = 0
  const offWrite = state.onPrivateIndexWrite(libraryId => { if (libraryId === library.id) writes += 1 })
  const cleared = []
  const offClear = state.onClearCaches(() => cleared.push('cleared'))
  state.savePrivateIndex(library.id, { version: 1, entries: {
    one: { title: 'one', content: 'second', status: 'active', layer: 'long_term' },
  } })
  assert.equal(writes, 1)
  state.noteMemoryBeat()
  assert.equal(typeof state.syncActivity().lastBeatAt, 'number')
  assert.equal(state.syncActivity().lastWrite.kind, 'private')
  const stampBefore = state.memoryStamp()
  state.savePrivateIndex(library.id, { version: 1, entries: {
    one: { title: 'one', content: 'third', status: 'active', layer: 'long_term' },
  } })
  assert.notEqual(state.memoryStamp(), stampBefore)

  state.stageIndexObservation({ libraryId: library.id, updates: { one: { accessCount: 6 } } })
  assert.equal(state.readPrivateIndex(library.id).entries.one.accessCount, 6)
  state.clearCaches()
  assert.deepEqual(cleared, ['cleared'])
  assert.equal(state.readPrivateIndex(library.id).entries.one.accessCount ?? 0, 0)
  assert.equal(state.flushIndexObservations(), 0)
  assert.equal(state.syncActivity().lastWrite.kind, 'restore')
  offWrite()
  offClear()
})
