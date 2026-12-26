import test from 'node:test'
import assert from 'node:assert/strict'
import { createLibraryService, ARCHIVE_REVIVE_FRESH_MS } from '../lib/application/library-service.js'
import { isSafeId, libraryIdForScope, shortHash } from '../lib/paths.js'

const DEFAULT_NOW = Date.parse('2026-12-24T00:00:00.000Z')

function normalizeScope(value) {
  if (!value || typeof value !== 'string') return ''
  if (value === '__default__') return value
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function fixture(overrides = {}) {
  let state = { libraries: {}, sessions: {} }
  let nowMs = DEFAULT_NOW
  const calls = []
  const removedFiles = overrides.removedFiles || []
  const activeVectorDb = overrides.activeVectorDb || null
  const service = createLibraryService({
    loadState: () => state,
    saveState(next) {
      calls.push(['saveState'])
      state = next
      return state
    },
    normalizeCwd: normalizeScope,
    libraryIdForScope,
    shortHash,
    isSafeId,
    stamp: () => new Date(nowMs).toISOString(),
    now: () => nowMs,
    pathExists: overrides.pathExists || (() => true),
    ensureLibraryDirectory: () => calls.push(['ensureLibraryDirectory']),
    removeActiveLibrary(id) {
      calls.push(['removeActiveLibrary', id])
      if (overrides.removeActiveLibrary) return overrides.removeActiveLibrary(id)
      return activeVectorDb
    },
    discardIndexObservation: id => calls.push(['discardIndexObservation', id]),
    removeLibraryFiles(id, options) {
      calls.push(['removeLibraryFiles', id, options])
      return removedFiles
    },
    removeLibraryFromSqlite: id => calls.push(['removeLibraryFromSqlite', id]),
    ...(overrides.dependencies || {}),
  })
  return {
    service,
    calls,
    get state() { return state },
    get now() { return nowMs },
    setState(next) { state = structuredClone(next) },
    setNow(value) { nowMs = value },
    clearCalls() { calls.length = 0 },
  }
}

test('createLibraryService requires explicit dependencies', () => {
  assert.throws(() => createLibraryService(), /requires loadState/)
})

test('library listings sort active and archived views and preserve scoped reads', () => {
  const fx = fixture()
  fx.setState({
    libraries: {
      'lib-old': { name: 'Old', scopeKey: '/work/old', lastUsedAt: '2026-01-01T00:00:00.000Z', archived: false },
      'lib-new': { name: 'New', scopeKey: '/work/new', lastUsedAt: '2026-02-01T00:00:00.000Z' },
      'lib-arch-new': { name: 'Archived New', archived: true, archivedAt: '2026-02-02T00:00:00.000Z' },
      'lib-arch-old': { name: 'Archived Old', archived: true, archivedAt: '2026-01-03T00:00:00.000Z' },
    },
    sessions: {},
  })

  assert.deepEqual(fx.service.listLibraries().map(lib => lib.id), ['lib-new', 'lib-old'])
  assert.deepEqual(fx.service.listArchivedLibraries().map(lib => lib.id), ['lib-arch-old', 'lib-arch-new'])
  assert.deepEqual(fx.service.listLibrariesAll().map(lib => lib.id), ['lib-old', 'lib-new', 'lib-arch-new', 'lib-arch-old'])
  assert.equal(fx.service.getLibrary('lib-new').name, 'New')
  assert.equal(fx.service.getLibrary('lib missing'), null)
  assert.equal(fx.service.getLibrary('constructor'), null)
})

test('libraryScopeMissing ignores the default placeholder and fails open', () => {
  const seen = []
  const fx = fixture({
    pathExists(value) {
      seen.push(value)
      if (value === '/work/throws') throw new Error('permission denied')
      return value === '/work/present'
    },
  })

  assert.equal(fx.service.libraryScopeMissing({ scopeKey: '__default__' }), false)
  assert.equal(fx.service.libraryScopeMissing({ scopeKey: '/work/present' }), false)
  assert.equal(fx.service.libraryScopeMissing({ scopeKey: '/work/missing' }), true)
  assert.equal(fx.service.libraryScopeMissing({ scopeKey: '/work/throws' }), false)
  assert.deepEqual(seen, ['/work/present', '/work/missing', '/work/throws'])
})

test('createLibrary returns one id per scope, suffixes collisions, and rename preserves fallbacks', () => {
  const fx = fixture({ dependencies: { libraryIdForScope: () => 'lib_collision' } })
  const first = fx.service.createLibrary({ cwd: '/Work/Alpha' })
  assert.deepEqual(first, {
    id: 'lib_collision',
    name: 'alpha',
    scopeKey: '/work/alpha',
    createdAt: new Date(fx.now).toISOString(),
    lastUsedAt: new Date(fx.now).toISOString(),
  })

  const duplicate = fx.service.createLibrary({ cwd: '/work/alpha', name: 'Ignored' })
  assert.deepEqual(duplicate, first)
  assert.equal(fx.calls.filter(([name]) => name === 'saveState').length, 1)
  assert.equal(fx.calls.filter(([name]) => name === 'ensureLibraryDirectory').length, 1)

  const collided = fx.service.createLibrary({ cwd: '/work/beta', name: 'B'.repeat(90) })
  assert.equal(collided.id, `lib_collision-${shortHash('/work/beta')}`)
  assert.equal(collided.name.length, 80)
  assert.equal(fx.service.uniqueLibraryId({ libraries: {} }, '/work/gamma'), 'lib_collision')

  assert.equal(fx.service.renameLibrary(first.id, '  Renamed  ').name, 'Renamed')
  assert.equal(fx.service.renameLibrary(first.id, '   ').name, 'Renamed')
  assert.equal(fx.service.renameLibrary('missing', 'Nope'), null)
  assert.equal(fx.service.renameLibrary('bad id', 'Nope'), null)
})

test('adoptDefaultLibrary promotes the default bucket in place', () => {
  const fx = fixture()
  const legacy = fx.service.ensureLibraryForCwd('__default__')
  const state = structuredClone(fx.state)
  state.sessions.legacy = { libraryId: legacy.id, scopeKey: '__default__', useGlobal: false }
  fx.setState(state)

  assert.equal(fx.service.adoptDefaultLibrary(legacy.id, '__default__'), null)
  const adopted = fx.service.adoptDefaultLibrary(legacy.id, '/Work/Alpha')
  assert.equal(adopted.id, legacy.id)
  assert.equal(adopted.adopted, true)
  assert.equal(adopted.scopeKey, '/work/alpha')
  assert.equal(adopted.name, 'alpha')
  assert.ok(adopted.updatedAt)
  assert.equal(fx.state.sessions.legacy.libraryId, legacy.id)
  assert.equal(fx.state.sessions.legacy.scopeKey, '/work/alpha')
})

test('adoptDefaultLibrary reuses an active folder library and retires the unbound bucket', () => {
  const fx = fixture()
  const legacy = fx.service.ensureLibraryForCwd('__default__')
  const target = fx.service.createLibrary({ cwd: '/work/alpha' })
  const state = structuredClone(fx.state)
  state.sessions.legacy = { libraryId: legacy.id, scopeKey: '__default__' }
  state.sessions.target = { libraryId: target.id, scopeKey: '/work/alpha' }
  fx.setState(state)

  const reused = fx.service.adoptDefaultLibrary(legacy.id, '/work/alpha')
  assert.equal(reused.id, target.id)
  assert.equal(reused.adopted, true)
  assert.equal(reused.reused, true)
  assert.equal(fx.state.sessions.legacy.libraryId, target.id)
  assert.equal(fx.state.sessions.legacy.scopeKey, '/work/alpha')
  const retired = fx.service.getLibrary(legacy.id)
  assert.equal(retired.archived, true)
  assert.equal(retired.adoptedInto, target.id)
  assert.ok(retired.archivedAt)
})

test('ensureLibraryForCwd reuses, revives archived libraries, and creates the default bucket', () => {
  const fx = fixture()
  const first = fx.service.ensureLibraryForCwd('/Work/Shared')
  assert.equal(first.name, 'shared')
  fx.setNow(DEFAULT_NOW + 1_000)
  assert.equal(fx.service.ensureLibraryForCwd('/work/shared').id, first.id)

  fx.service.archiveLibrary(first.id, { by: 'sweep' })
  fx.setNow(DEFAULT_NOW + 2_000)
  const revived = fx.service.ensureLibraryForCwd('/work/shared')
  assert.equal(revived.id, first.id)
  assert.equal(revived.archived, false)
  assert.equal(revived.archivedAt, null)
  assert.equal(revived.revivedAt, new Date(fx.now).toISOString())
  assert.equal(revived.lastUsedAt, new Date(fx.now).toISOString())

  const fallback = fx.service.ensureLibraryForCwd()
  assert.equal(fallback.scopeKey, '__default__')
  assert.equal(fallback.name, 'Default')
  assert.equal(fx.service.ensureLibraryForCwd(undefined).id, fallback.id)
})

test('archiveLibrary and restoreLibrary preserve attribution and timestamps', () => {
  const fx = fixture()
  const lib = fx.service.createLibrary({ name: 'Archive Me', scopeKey: '/work/archive' })
  fx.setNow(DEFAULT_NOW + 1_000)
  assert.equal(fx.service.archiveLibrary(lib.id, { by: 'sweep' }), true)
  assert.deepEqual(
    (({ archived, archivedAt, archivedBy }) => ({ archived, archivedAt, archivedBy }))(fx.service.getLibrary(lib.id)),
    { archived: true, archivedAt: new Date(fx.now).toISOString(), archivedBy: 'sweep' },
  )

  fx.setNow(DEFAULT_NOW + 2_000)
  const restored = fx.service.restoreLibrary(lib.id)
  assert.equal(restored.ok, true)
  assert.equal(restored.library.archived, false)
  assert.equal(restored.library.archivedAt, null)
  assert.equal(restored.library.archivedBy, null)
  assert.equal(restored.library.revivedAt, new Date(fx.now).toISOString())
  assert.equal(restored.library.lastUsedAt, new Date(fx.now).toISOString())
  assert.equal(fx.service.archiveLibrary('missing'), false)
  assert.deepEqual(fx.service.restoreLibrary('missing'), { ok: false, error: 'library not found' })
})

test('archivedWhileInUse keeps the fourteen-day legacy window and ignores user archives', () => {
  const fx = fixture()
  const now = fx.now
  const fresh = new Date(now - ARCHIVE_REVIVE_FRESH_MS).toISOString()
  const stale = new Date(now - ARCHIVE_REVIVE_FRESH_MS - 1).toISOString()

  assert.equal(ARCHIVE_REVIVE_FRESH_MS, 14 * 86_400_000)
  assert.equal(fx.service.archivedWhileInUse({ archivedBy: 'sweep', lastUsedAt: fresh }, { inUse: false }), false)
  assert.equal(fx.service.archivedWhileInUse({ archivedBy: 'user', lastUsedAt: fresh }, { inUse: true }), false)
  assert.equal(fx.service.archivedWhileInUse({ archivedBy: 'sweep', lastUsedAt: stale }, { inUse: true }), true)
  assert.equal(fx.service.archivedWhileInUse({ lastUsedAt: fresh }, { inUse: true }), true)
  assert.equal(fx.service.archivedWhileInUse({ lastUsedAt: stale }, { inUse: true }), false)
})

test('deleteLibrary validates state before running cleanup or taking the vector route', () => {
  const fx = fixture({ activeVectorDb: 'D:/vectors/active.sqlite3' })
  fx.setState({
    libraries: { 'lib-live': { name: 'Live', scopeKey: '/work/live' } },
    sessions: {},
  })

  assert.throws(() => fx.service.deleteLibrary('bad id'), /invalid library id/)
  assert.deepEqual(fx.service.deleteLibrary('missing'), { ok: false, error: 'library not found' })
  assert.deepEqual(fx.service.deleteLibrary('lib-live'), { ok: false, error: 'archive the library before deleting it' })
  assert.deepEqual(fx.calls, [])
})

test('deleteLibrary refuses dangerous live archives, supports force, and removes bound session rows', () => {
  const activeVectorDb = 'D:/vectors/lib-guard.sqlite3'
  const fx = fixture({ activeVectorDb, removedFiles: ['D:/removed/one'] })
  fx.setState({
    libraries: {
      'lib-guard': {
        name: 'Default', scopeKey: '__default__', archived: true, archivedBy: 'sweep',
        lastUsedAt: new Date(fx.now).toISOString(),
      },
      'lib-keep': { name: 'Keep', scopeKey: '/work/keep' },
    },
    sessions: {
      bound: { libraryId: 'lib-guard', useGlobal: false },
      gone: { libraryId: 'lib-guard', sessionGone: true },
      keep: { libraryId: 'lib-keep' },
    },
  })

  const refused = fx.service.deleteLibrary('lib-guard')
  assert.equal(refused.ok, false)
  assert.match(refused.error, /still uses it/)
  assert.ok(fx.service.getLibrary('lib-guard'))
  assert.ok(fx.state.sessions.bound)
  assert.deepEqual(fx.calls, [])

  const result = fx.service.deleteLibrary('lib-guard', { force: true })
  assert.deepEqual(result, { ok: true, id: 'lib-guard', removed: ['D:/removed/one'] })
  assert.equal(fx.service.getLibrary('lib-guard'), null)
  assert.ok(fx.service.getLibrary('lib-keep'))
  assert.equal(fx.state.sessions.bound, undefined)
  assert.equal(fx.state.sessions.gone, undefined)
  assert.ok(fx.state.sessions.keep)
  assert.deepEqual(fx.calls, [
    ['removeActiveLibrary', 'lib-guard'],
    ['saveState'],
    ['discardIndexObservation', 'lib-guard'],
    ['removeLibraryFiles', 'lib-guard', { activeVectorDb }],
    ['removeLibraryFromSqlite', 'lib-guard'],
  ])
})

test('deleteLibrary allows user archives and cold legacy archives without force', () => {
  const fx = fixture()
  fx.setNow(DEFAULT_NOW)
  fx.setState({
    libraries: {
      'lib-user': { name: 'User', scopeKey: '/work/user', archived: true, archivedBy: 'user', lastUsedAt: new Date(fx.now).toISOString() },
      'lib-cold': {
        name: 'Cold', scopeKey: '/work/cold', archived: true,
        lastUsedAt: new Date(fx.now - ARCHIVE_REVIVE_FRESH_MS - 1).toISOString(),
      },
    },
    sessions: {
      user: { libraryId: 'lib-user' },
      cold: { libraryId: 'lib-cold' },
    },
  })

  assert.equal(fx.service.deleteLibrary('lib-user').ok, true)
  assert.equal(fx.service.deleteLibrary('lib-cold').ok, true)
  assert.deepEqual(fx.state.libraries, {})
  assert.deepEqual(fx.state.sessions, {})
})

test('deleteLibrary aborts before state mutation when the vector route is busy', () => {
  const fx = fixture({
    removeActiveLibrary() {
      const error = new Error('busy')
      error.code = 'VECTOR_WRITE_BUSY'
      throw error
    },
  })
  const initial = {
    libraries: { 'lib-busy': { name: 'Busy', scopeKey: '/work/busy', archived: true, archivedBy: 'user' } },
    sessions: { bound: { libraryId: 'lib-busy' } },
  }
  fx.setState(initial)

  assert.throws(() => fx.service.deleteLibrary('lib-busy'), { code: 'VECTOR_WRITE_BUSY' })
  assert.deepEqual(fx.state, initial)
  assert.deepEqual(fx.calls, [['removeActiveLibrary', 'lib-busy']])
})

test('inUseLibraryIds counts only live bindings that point at existing libraries', () => {
  const fx = fixture()
  const state = {
    libraries: {
      'lib-a': { name: 'A' },
      'lib-b': { name: 'B' },
      'lib-c': { name: 'C' },
    },
    sessions: {
      'normal-a': { libraryId: 'lib-a' },
      'gone-a': { libraryId: 'lib-a', sessionGone: true },
      'missing-library': { libraryId: 'lib-missing' },
      'unbound': { libraryId: null },
      'normal-c': { libraryId: 'lib-c' },
    },
  }
  fx.setState(state)

  assert.deepEqual([...fx.service.inUseLibraryIds()], ['lib-a', 'lib-c'])
  assert.deepEqual([...fx.service.inUseLibraryIds(structuredClone(state))], ['lib-a', 'lib-c'])
})
