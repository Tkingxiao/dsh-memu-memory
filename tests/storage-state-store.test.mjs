import test from 'node:test'
import assert from 'node:assert/strict'
import { buildDefaultSettings } from '../lib/settings-schema.js'
import {
  createStateStore,
  mergeState,
  stripFishProjectionEvidence,
} from '../lib/storage/index.js'

const defaults = buildDefaultSettings()
const stateDir = '/virtual-state'
const stateFile = `${stateDir}/state.json`

function fakeTimers() {
  let nextId = 0
  const pending = new Map()
  const schedule = (fn, ms) => {
    const handle = {
      id: ++nextId,
      ms,
      unrefCalled: false,
      unref() { this.unrefCalled = true },
    }
    pending.set(handle.id, { fn, handle })
    return handle
  }
  const cancel = (handle) => {
    pending.delete(handle?.id)
  }
  return {
    schedule,
    cancel,
    get size() { return pending.size },
    get next() { return [...pending.values()][0]?.handle || null },
    runNext() {
      const entry = pending.values().next().value
      if (!entry) throw new Error('no pending timer')
      pending.delete(entry.handle.id)
      entry.fn()
    },
  }
}

function fixture(initial = null) {
  const timers = fakeTimers()
  const warnings = []
  const writes = []
  const counts = {
    reads: 0,
    writeAttempts: 0,
    writeSuccesses: 0,
    locks: 0,
    migrations: 0,
    sqliteSyncs: 0,
    observations: 0,
    revisions: 0,
  }
  let disk = initial === null ? undefined : structuredClone(initial)
  let stat = disk === undefined ? null : { mtimeMs: 100, size: JSON.stringify(disk).length }
  let failure = null
  const control = {
    readUnavailable: false,
    ensureError: null,
    sqliteError: null,
    observationError: null,
    lockErrors: [],
    writeErrors: [],
  }

  const store = createStateStore({
    stateFile: () => stateFile,
    stateDir: () => stateDir,
    readJson(file, fallback) {
      counts.reads += 1
      if (control.readUnavailable) {
        failure = { kind: 'io', code: 'EBUSY', message: 'busy' }
        return fallback
      }
      failure = null
      return disk === undefined ? fallback : structuredClone(disk)
    },
    readFailure() {
      return failure
    },
    writeJson(file, value) {
      counts.writeAttempts += 1
      const queued = control.writeErrors.shift()
      if (queued) throw queued
      if (failure) {
        const error = new Error(`refusing to overwrite state.json: an earlier read failed (${failure.code})`)
        error.code = 'dsh-memu-memory/read-failed'
        throw error
      }
      counts.writeSuccesses += 1
      disk = structuredClone(value)
      stat = { mtimeMs: (stat?.mtimeMs || 0) + 10, size: JSON.stringify(disk).length }
    },
    withFileLock(file, action) {
      counts.locks += 1
      const error = control.lockErrors.shift()
      if (error) throw error
      return action()
    },
    assertJsonShape(file, value, valid) {
      if (valid(value)) return value
      failure = { kind: 'corrupt', code: 'INVALID_SHAPE', message: 'invalid shape' }
      return null
    },
    mergeState,
    defaultSettings: defaults,
    stripFishProjectionEvidence,
    ensureJsonMigratedToSqlite() {
      counts.migrations += 1
      if (control.ensureError) throw control.ensureError
    },
    syncStateToSqlite() {
      counts.sqliteSyncs += 1
      if (control.sqliteError) throw control.sqliteError
    },
    flushObservations() {
      counts.observations += 1
      if (control.observationError) throw control.observationError
    },
    warn(message) {
      warnings.push(String(message))
    },
    bumpMemoryRevision() {
      counts.revisions += 1
    },
    noteMemoryWrite(kind, libraryId) {
      writes.push(`${kind}:${libraryId === null ? 'null' : libraryId}`)
    },
    statOf() {
      return stat ? { ...stat } : null
    },
    scheduleTimer: timers.schedule,
    cancelTimer: timers.cancel,
    flushMs: 25,
  })

  return {
    store,
    timers,
    warnings,
    writes,
    counts,
    control,
    get disk() { return disk === undefined ? undefined : structuredClone(disk) },
    get stat() { return stat ? { ...stat } : null },
    externalWrite(value, nextStat = null) {
      disk = structuredClone(value)
      stat = nextStat ? { ...nextStat } : { mtimeMs: (stat?.mtimeMs || 0) + 100, size: JSON.stringify(disk).length }
    },
    vanish() {
      disk = undefined
      stat = null
    },
  }
}

function documentWith(marker = 'disk') {
  return {
    version: 1,
    settings: { marker },
    libraries: {},
    sessions: {},
    workspacePolicies: {},
  }
}

test('state store coalesces updates and flushes through the delayed timer', () => {
  const f = fixture()
  const state = f.store.loadState()
  assert.equal(state.settings.memoryBackend, defaults.memoryBackend)
  assert.equal(f.counts.reads, 1)
  assert.equal(f.counts.migrations, 1)

  const next = f.store.updateState((draft) => {
    draft.settings.marker = 'local'
    return draft
  })
  assert.equal(next.settings.marker, 'local')
  assert.equal(f.counts.writeSuccesses, 0)
  assert.equal(f.timers.size, 1)
  assert.equal(f.timers.next.ms, 25)
  assert.equal(f.timers.next.unrefCalled, true)

  assert.equal(f.store.loadState().settings.marker, 'local', 'pending cache wins over disk')
  assert.equal(f.counts.reads, 1, 'dirty load does not re-read')
  f.timers.runNext()
  assert.equal(f.counts.writeSuccesses, 1)
  assert.equal(f.disk.settings.marker, 'local')
  assert.equal(f.counts.sqliteSyncs, 1)
  assert.deepEqual(f.writes, ['state:null'])
})

test('synchronous save bumps revision and flushes observation overlays first', () => {
  const f = fixture(documentWith('initial'))
  const state = f.store.loadState()
  state.workspacePolicies.saved = { useLibrary: false, useGlobal: true }
  f.store.saveState(state)
  assert.equal(f.counts.revisions, 1)
  assert.equal(f.counts.observations, 1)
  assert.equal(f.counts.writeSuccesses, 1)
  assert.deepEqual(f.disk.workspacePolicies.saved, { useLibrary: false, useGlobal: true })
  assert.deepEqual(f.writes, ['state:null'])
})

test('mtime and size detect external writes while dirty state takes priority', () => {
  const f = fixture(documentWith('one'))
  assert.equal(f.store.loadState().settings.marker, 'one')
  f.externalWrite(documentWith('external'))
  assert.equal(f.store.loadState().settings.marker, 'external')
  const readsAfterExternal = f.counts.reads

  f.store.updateState((draft) => {
    draft.settings.marker = 'pending'
    return draft
  })
  f.externalWrite(documentWith('later-external'))
  assert.equal(f.store.pendingCacheExternallyChanged(), true)
  assert.equal(f.store.loadState().settings.marker, 'pending')
  assert.equal(f.counts.reads, readsAfterExternal, 'a dirty cache suppresses external reads')
})

test('a vanished state file is restored from the in-memory cache', () => {
  const initial = documentWith('keep-me')
  initial.libraries.libKeep = { scopeKey: '/workspace/keep', archived: false }
  const f = fixture(initial)
  const cached = f.store.loadState()
  f.vanish()
  assert.equal(f.store.loadState(), cached)
  assert.equal(f.timers.size, 1)
  f.timers.runNext()
  assert.equal(f.counts.writeSuccesses, 1)
  assert.equal(f.disk.settings.marker, 'keep-me')
  assert.deepEqual(f.disk.libraries.libKeep, initial.libraries.libKeep)
})

test('a read-failure fallback is never written over real disk data', () => {
  const real = documentWith('real-data')
  real.libraries.libReal = { scopeKey: '/workspace/real', archived: false }
  const f = fixture(real)
  f.store.loadState()
  f.store.clearCaches()
  f.control.readUnavailable = true

  const fallback = f.store.loadState()
  assert.equal(f.store.isReadFailureFallback(), true)
  assert.equal(fallback.libraries.libReal, undefined)
  assert.equal(fallback.settings.marker, defaults.marker, 'fallback uses merged defaults')

  f.store.updateState((draft) => {
    draft.settings.marker = 'fallback-write'
    draft.workspacePolicies.fallback = { useLibrary: false }
    return draft
  })
  assert.throws(() => f.store.flushState(), error => error.code === 'dsh-memu-memory/read-failed')
  assert.equal(f.counts.writeSuccesses, 0)
  assert.equal(f.disk.settings.marker, 'real-data')

  f.control.readUnavailable = false
  f.store.flushState()
  assert.equal(f.counts.writeSuccesses, 0, 'recovered read discards the fallback write')
  assert.equal(f.store.isReadFailureFallback(), false)
  const recovered = f.store.loadState()
  assert.equal(recovered.settings.marker, 'real-data')
  assert.ok(recovered.libraries.libReal, 'real libraries survive recovery')
  assert.equal(recovered.workspacePolicies.fallback, undefined)
  assert.ok(f.warnings.some(message => message.includes('discarding changes made against the fallback state')))
})

test('lock-time merge preserves external writes even when mtime and size appear unchanged', () => {
  const initial = documentWith('base')
  initial.libraries.libBase = { scopeKey: '/workspace/base', archived: false }
  const f = fixture(initial)
  f.store.loadState()
  f.store.updateState((draft) => {
    draft.workspacePolicies.local = { useLibrary: false, useGlobal: true }
    return draft
  })

  const disk = structuredClone(f.disk)
  disk.libraries.libOther = { scopeKey: '/workspace/other', archived: false }
  disk.sessions.external = { useGlobal: false }
  const cachedStat = f.stat
  f.externalWrite(disk, cachedStat)
  f.store.flushState()

  assert.equal(f.counts.writeSuccesses, 1)
  assert.ok(f.disk.libraries.libBase)
  assert.ok(f.disk.libraries.libOther, 'concurrent library survives')
  assert.deepEqual(f.disk.sessions.external, { useGlobal: false }, 'concurrent session survives')
  assert.deepEqual(f.disk.workspacePolicies.local, { useLibrary: false, useGlobal: true })
})

test('retryable flush failures re-arm before rethrowing while permanent errors do not loop', () => {
  const f = fixture(documentWith())
  f.store.loadState()
  f.store.updateState((draft) => {
    draft.workspacePolicies.retry = { useLibrary: false }
    return draft
  })
  const busy = Object.assign(new Error('busy lock'), { code: 'EBUSY' })
  f.control.lockErrors.push(busy)
  assert.throws(() => f.store.flushState(), error => error === busy)
  assert.equal(f.timers.size, 1, 'busy lock re-arms the flush timer')
  assert.ok(f.warnings.some(message => message.includes('state flush failed')))
  f.timers.runNext()
  assert.equal(f.counts.writeSuccesses, 1)
  assert.ok(f.disk.workspacePolicies.retry)

  const permanent = fixture(documentWith())
  permanent.store.loadState()
  permanent.store.updateState((draft) => {
    draft.workspacePolicies.retry = { useLibrary: false }
    return draft
  })
  const readOnly = Object.assign(new Error('read-only filesystem'), { code: 'EROFS' })
  permanent.control.lockErrors.push(readOnly)
  assert.throws(() => permanent.store.flushState(), error => error === readOnly)
  assert.equal(permanent.timers.size, 0, 'permanent errors must not retry forever')
  assert.equal(permanent.counts.writeSuccesses, 0)
})

test('transient write barrier retries a trustworthy cache and swallows SQLite sync failures', () => {
  const f = fixture(documentWith('old'))
  f.control.ensureError = new Error('migration unavailable')
  f.control.sqliteError = new Error('sqlite busy')
  f.control.observationError = new Error('observation busy')
  assert.doesNotThrow(() => f.store.loadState())
  assert.equal(f.counts.migrations, 1)

  const transient = Object.assign(new Error('write barrier raced recovery'), { code: 'dsh-memu-memory/read-failed' })
  f.control.writeErrors.push(transient)
  f.store.updateState((draft) => {
    draft.settings.marker = 'new'
    return draft
  })
  assert.doesNotThrow(() => f.store.flushState())
  assert.equal(f.counts.writeAttempts, 2)
  assert.equal(f.counts.writeSuccesses, 1)
  assert.equal(f.disk.settings.marker, 'new')
  assert.equal(f.counts.sqliteSyncs, 1)
  assert.ok(f.warnings.some(message => message.includes('observation flush failed')))

  f.store.flushState()
  assert.equal(f.counts.writeAttempts, 2, 'successful flush clears dirty state')
})

test('loading transient projections schedules a cleanup write', () => {
  const raw = documentWith('projection')
  raw.sessions.legacy = {
    integrationEvidence: {
      proof: { fingerprint: 'fp', context: { channelId: 'room', projection: { secret: 'drop' } } },
    },
  }
  const f = fixture(raw)
  const state = f.store.loadState()
  assert.equal(state.sessions.legacy.integrationEvidence.proof.context.projection, undefined)
  assert.equal(f.timers.size, 1)
  f.timers.runNext()
  assert.equal(f.counts.writeSuccesses, 1)
  assert.equal(f.disk.sessions.legacy.integrationEvidence.proof.context.projection, undefined)
  assert.equal(f.disk.sessions.legacy.integrationEvidence.proof.context.channelId, 'room')
})

test('clearCaches discards pending writes and updateMergedLocked merges and persists atomically', () => {
  const f = fixture(documentWith('disk'))
  f.store.loadState()
  f.store.updateState((draft) => {
    draft.settings.marker = 'discarded'
    return draft
  })
  assert.equal(f.timers.size, 1)
  f.store.clearCaches()
  assert.equal(f.timers.size, 0)
  assert.equal(f.store.loadState().settings.marker, 'disk')

  f.store.updateState((draft) => {
    draft.workspacePolicies.pending = { useLibrary: true }
    return draft
  })
  const external = structuredClone(f.disk)
  external.sessions.external = { useGlobal: true }
  f.externalWrite(external)
  const assigned = f.store.updateMergedLocked((state) => {
    state.sessions.reserved = { useLibrary: false }
    return 'assigned'
  })
  assert.equal(assigned, 'assigned')
  assert.equal(f.counts.writeSuccesses, 1)
  assert.equal(f.counts.locks, 1)
  assert.equal(f.counts.sqliteSyncs, 1)
  assert.ok(f.disk.sessions.external)
  assert.ok(f.disk.sessions.reserved)
  assert.ok(f.disk.workspacePolicies.pending)
  assert.deepEqual(f.writes, ['state:null'])
})

test('updateMergedLocked reports its caller-specific unreadable-state error', () => {
  const f = fixture(documentWith())
  f.store.loadState()
  f.control.readUnavailable = true
  assert.throws(
    () => f.store.updateMergedLocked(() => {}, { readFailureMessage: 'cannot reserve references' }),
    /cannot reserve references/,
  )
  assert.equal(f.counts.locks, 1)
  assert.equal(f.counts.writeSuccesses, 0)
})
