import test from 'node:test'
import assert from 'node:assert/strict'
import { createMemoryDeleteService } from '../lib/application/memory-delete-service.js'

const INDEX_DIR = 'virtual/index'
const BASE_NOW = Date.parse('2026-12-24T12:00:00.000Z')
const copy = value => value === undefined ? undefined : structuredClone(value)

function fixture(overrides = {}) {
  const calls = []
  const order = []
  const privateIndexes = new Map()
  let globalIndex = { entries: {} }
  const bindings = new Map()
  const storeFiles = new Map()
  const failReadFiles = new Set()
  const writes = []
  const records = []
  const warnings = []
  let clock = BASE_NOW
  let route = 'remote-api'
  const settings = {
    shortTermTtlHours: 72,
    unpinBudgetPerSession: 2,
    unpinCooldownMinutes: 3,
  }

  const pathApi = {
    join(...parts) {
      return parts.map(String).filter(Boolean).join('/').replace(/\/+/g, '/')
    },
  }
  const fsApi = {
    readdirSync(dir) {
      if (dir !== INDEX_DIR) throw new Error('unexpected directory: ' + dir)
      return [...storeFiles.keys()]
        .filter(file => file.startsWith(INDEX_DIR + '/'))
        .map(file => file.slice(INDEX_DIR.length + 1))
        .filter(name => !name.includes('/'))
    },
  }

  function privateIndex(libraryId) {
    return copy(privateIndexes.get(libraryId) || { entries: {} })
  }

  function sessionIdOf(exec) {
    return exec?.agent?.session?.header?.id
      || exec?.session?.header?.id
      || exec?.agent?.id
      || null
  }

  function resolveEntryId(index, ref, exact = false) {
    const clean = String(ref || '').trim().replace(/\.md$/, '')
    if (!clean) throw new Error('id is required')
    if (index.entries?.[clean]) return clean
    if (exact) throw new Error('that reference is no longer available')
    const matches = Object.keys(index.entries || {}).filter(id => id.startsWith(clean))
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) throw new Error(`ambiguous id "${ref}"`)
    throw new Error(`unknown memory: ${ref}`)
  }

  const dependencies = {
    resolveLibrary({ exec, libraryId, readOnly = false }) {
      calls.push({ name: 'resolveLibrary', args: [{ exec, libraryId, readOnly }] })
      const sessionId = sessionIdOf(exec)
      const binding = sessionId ? bindings.get(sessionId) || null : null
      if (libraryId) return { libraryId, binding }
      if (!binding) throw new Error('no bound session')
      return { libraryId: binding.libraryId, binding }
    },
    assertScopeEnabled(binding, options) {
      calls.push({ name: 'assertScopeEnabled', args: [binding, options] })
      if (binding?.disabled) throw new Error('private memory is turned off for this conversation')
    },
    sessionIdOf,
    getSessionBinding(sessionId) {
      calls.push({ name: 'getSessionBinding', args: [sessionId] })
      return bindings.get(sessionId) || null
    },
    setSessionBinding(sessionId, patch) {
      calls.push({ name: 'setSessionBinding', args: [sessionId, patch] })
      const next = { ...(bindings.get(sessionId) || {}), ...patch }
      bindings.set(sessionId, copy(next))
      return copy(next)
    },
    getSettings() {
      return settings
    },
    resolveEntryId,
    assertEntryAccess(entry, exec) {
      calls.push({ name: 'assertEntryAccess', args: [entry, exec] })
      if (sessionIdOf(exec) && entry?.hidden) throw new Error('memory is not visible to this conversation')
    },
    readPrivateIndex(libraryId) {
      calls.push({ name: 'readPrivateIndex', args: [libraryId] })
      return privateIndex(libraryId)
    },
    loadPrivateIndex(libraryId) {
      calls.push({ name: 'loadPrivateIndex', args: [libraryId] })
      return privateIndex(libraryId)
    },
    updatePrivateIndex(libraryId, mutate) {
      calls.push({ name: 'updatePrivateIndex', args: [libraryId] })
      order.push('updatePrivateIndex:' + libraryId)
      const fresh = privateIndex(libraryId)
      const next = mutate(fresh) || fresh
      privateIndexes.set(libraryId, copy(next))
      return copy(next)
    },
    loadGlobalIndex() {
      calls.push({ name: 'loadGlobalIndex', args: [] })
      return copy(globalIndex)
    },
    updateGlobalIndex(mutate) {
      calls.push({ name: 'updateGlobalIndex', args: [] })
      order.push('updateGlobalIndex')
      const fresh = copy(globalIndex)
      const next = mutate(fresh) || fresh
      globalIndex = copy(next)
      return copy(next)
    },
    sweepMemoryReferences(entries, removedIds) {
      calls.push({ name: 'sweepMemoryReferences', args: [removedIds] })
      const removed = new Set(removedIds || [])
      for (const other of Object.values(entries || {})) {
        if (!other || typeof other !== 'object') continue
        if (Array.isArray(other.links) && other.links.some(link => removed.has(link?.to))) {
          other.links = other.links.filter(link => !removed.has(link?.to))
        }
        for (const key of ['duplicateOf', 'conflictingWith', 'relatedTo', 'supersededBy', 'supersedes', 'conflicts_with', 'absorbedBy']) {
          if (removed.has(other[key])) delete other[key]
        }
      }
    },
    memoryEntryRevision(entry) {
      return JSON.stringify(entry ?? null)
    },
    memoryDbPath(libraryId) {
      return `virtual/libraries/${libraryId}.sqlite3`
    },
    globalDbPath() {
      return 'virtual/global.sqlite3'
    },
    withManagedPrivateWrite(libraryId, action) {
      calls.push({ name: 'withManagedPrivateWrite', args: [libraryId] })
      order.push('withManagedPrivateWrite')
      return action()
    },
    commitPrivatePayload(args) {
      calls.push({ name: 'commitPrivatePayload', args: [args] })
      order.push('commitPrivatePayload')
      return { result: { ok: true }, committedDb: args.db, warning: null }
    },
    engineRoute() {
      return route
    },
    forget(args) {
      calls.push({ name: 'forget', args: [args] })
      order.push('forget')
      return { deleted: 1 }
    },
    activeEntryStamp(vectorRoute) {
      return { route: vectorRoute, model: 'stub-model', generation: 1 }
    },
    clampText(text, max) {
      const value = String(text || '')
      return value.length > max ? value.slice(0, max) : value
    },
    prepareMemoryAttachmentDeletion(libraryId, attachments) {
      calls.push({ name: 'prepareMemoryAttachmentDeletion', args: [libraryId, copy(attachments)] })
      order.push('prepareMemoryAttachmentDeletion')
    },
    deleteMemoryAttachments(libraryId, attachments) {
      calls.push({ name: 'deleteMemoryAttachments', args: [libraryId, copy(attachments)] })
      order.push('deleteMemoryAttachments')
      return attachments.length ? { deleted: 1, shared: 0 } : { deleted: 0, shared: 0 }
    },
    pruneOrphanEntities(libraryId) {
      calls.push({ name: 'pruneOrphanEntities', args: [libraryId] })
      order.push('pruneOrphanEntities')
    },
    record(event) {
      records.push(copy(event))
    },
    warn(message) {
      warnings.push(message)
    },
    stamp() {
      return new Date(clock).toISOString()
    },
    retryStoreWrite(action) {
      return action()
    },
    fs: fsApi,
    path: pathApi,
    indexDir() {
      return INDEX_DIR
    },
    readJson(file, fallback) {
      calls.push({ name: 'readJson', args: [file] })
      if (failReadFiles.has(file)) throw new Error('read boom')
      return storeFiles.has(file) ? copy(storeFiles.get(file)) : copy(fallback)
    },
    writeJson(file, value) {
      writes.push({ file, value: copy(value) })
      storeFiles.set(file, copy(value))
    },
    now() {
      return clock
    },
  }

  const configured = { ...dependencies, ...overrides }
  return {
    service: createMemoryDeleteService(configured),
    dependencies: configured,
    calls,
    order,
    privateIndexes,
    bindings,
    storeFiles,
    failReadFiles,
    writes,
    records,
    warnings,
    settings,
    get globalIndex() { return globalIndex },
    seedPrivateIndex(libraryId, index) { privateIndexes.set(libraryId, copy(index)) },
    seedGlobalIndex(index) { globalIndex = copy(index) },
    seedStore(file, value) { storeFiles.set(file, copy(value)) },
    setClock(value) { clock = value },
    setRoute(value) { route = value },
  }
}

const execFor = sessionId => ({ agent: { session: { header: { id: sessionId } } } })
const longReason = '那件事已经过去了，我现在能把它当成一件旧事来讲，而不是每次想起都疼。'

test('createMemoryDeleteService requires explicit dependencies', () => {
  assert.throws(() => createMemoryDeleteService(), /requires resolveLibrary/)
  const { dependencies } = fixture()
  const { forget: _forget, ...withoutForget } = dependencies
  assert.throws(() => createMemoryDeleteService(withoutForget), /requires forget/)
})

test('preview is read-only and non-archived memories cannot be permanently deleted', async () => {
  const f = fixture()
  const sessionId = 'preview-session'
  f.bindings.set(sessionId, { libraryId: 'lib-a' })
  f.seedPrivateIndex('lib-a', {
    entries: {
      'mem-live': { title: 'Live', content: 'live body', status: 'active' },
      'mem-arch': {
        title: 'Archived', content: 'archived body', status: 'archived',
        attachments: [{ sha256: 'a'.repeat(64) }, { sha256: 'b'.repeat(64) }],
      },
      'mem-hidden': { title: 'Hidden', content: 'hidden body', status: 'archived', hidden: true },
      'mem-ref': { title: 'Ref', content: 'ref body', status: 'active', links: [{ to: 'mem-arch' }, { to: 'mem-live' }] },
    },
  })

  const live = f.service.previewDelete({ libraryId: 'lib-a', id: 'mem-live' })
  assert.deepEqual(live, {
    id: 'mem-live',
    libraryId: 'lib-a',
    title: 'Live',
    status: 'active',
    deletable: false,
    reason: 'only archived memories can be deleted permanently; archive it first',
    attachments: 0,
    inboundLinks: 1,
    plan: { deleteFromIndex: true, forgetFromVector: true, cascadeLinks: 1 },
  })

  const exec = execFor(sessionId)
  assert.throws(
    () => f.service.previewDelete({ exec, libraryId: 'lib-a', id: 'mem-hidden' }),
    /memory is not visible to this conversation/,
  )
  const archived = f.service.previewDelete({ exec, libraryId: 'lib-a', id: 'mem-arch' })
  assert.deepEqual(archived, {
    id: 'mem-arch',
    libraryId: 'lib-a',
    title: 'Archived',
    status: 'archived',
    deletable: true,
    reason: null,
    attachments: 2,
    inboundLinks: 1,
    plan: { deleteFromIndex: true, forgetFromVector: true, cascadeLinks: 1 },
  })
  assert.ok(f.calls.some(call => call.name === 'assertEntryAccess' && call.args[0].title === 'Archived' && call.args[1] === exec))
  assert.equal(f.calls.find(call => call.name === 'resolveLibrary').args[0].readOnly, true)
  assert.equal(f.calls.some(call => call.name === 'updatePrivateIndex'), false)
  assert.equal(f.storeFiles.size, 0)

  await assert.rejects(
    () => f.service.privateDelete({ exec, id: 'mem-live' }),
    /only archived memories can be deleted permanently; archive it first/,
  )
  assert.ok(f.privateIndexes.get('lib-a').entries['mem-live'])
  assert.equal(f.calls.some(call => call.name === 'forget'), false)
  assert.equal(f.storeFiles.has('virtual/index/lib-a.deleted.json'), false)
})

test('permanent private delete forgets the vector first and sweeps index references', async () => {
  const f = fixture()
  const sessionId = 'delete-session'
  f.bindings.set(sessionId, { libraryId: 'lib-a' })
  const attachment = { sha256: 'c'.repeat(64), mime: 'image/png' }
  f.seedPrivateIndex('lib-a', {
    entries: {
      'mem-gone': { title: 'Gone', content: 'GONE-BODY', status: 'archived', attachments: [attachment] },
      'mem-keep': { title: 'Keep', content: 'keep body', status: 'active' },
      'mem-ref': {
        title: 'Ref', content: 'ref body', status: 'active',
        links: [{ to: 'mem-gone', kind: 'related' }, { to: 'mem-keep', kind: 'related' }],
        duplicateOf: 'mem-gone', relatedTo: 'mem-gone',
      },
    },
  })

  const exec = execFor(sessionId)
  const result = await f.service.privateDelete({ exec, id: 'mem-gone' })
  assert.deepEqual(result, {
    id: 'mem-gone',
    libraryId: 'lib-a',
    deleted: true,
    backend: 'remote-api',
    engine: { deleted: 1 },
    attachments: { deleted: 1, shared: 0 },
  })

  const index = f.privateIndexes.get('lib-a')
  assert.equal(index.entries['mem-gone'], undefined)
  assert.deepEqual(index.entries['mem-ref'].links, [{ to: 'mem-keep', kind: 'related' }])
  assert.equal(index.entries['mem-ref'].duplicateOf, undefined)
  assert.equal(index.entries['mem-ref'].relatedTo, undefined)
  assert.equal(f.storeFiles.has('virtual/index/lib-a.deleted.json'), false)

  const forget = f.calls.filter(call => call.name === 'forget')
  assert.deepEqual(forget.map(call => call.args[0]), [
    { route: 'remote-api', db: 'virtual/libraries/lib-a.sqlite3', name: 'mem-gone' },
  ])
  assert.ok(f.order.indexOf('forget') < f.order.indexOf('updatePrivateIndex:lib-a'))
  assert.ok(f.order.indexOf('updatePrivateIndex:lib-a') < f.order.indexOf('pruneOrphanEntities'))
  assert.deepEqual(
    f.calls.find(call => call.name === 'prepareMemoryAttachmentDeletion').args,
    ['lib-a', [attachment]],
  )
  assert.deepEqual(
    f.calls.find(call => call.name === 'deleteMemoryAttachments').args,
    ['lib-a', [attachment]],
  )
  assert.ok(f.records.some(event => event.message === '删除 mem-gone'))
})

test('restore rehydrates active status and expiry, commits the vector, removes the stash and refuses conflicts', async () => {
  const f = fixture()
  const storeFile = 'virtual/index/lib-a.deleted.json'
  f.seedStore(storeFile, {
    items: {
      'mem-restored': {
        deletedAt: '2026-12-24T11:00:00.000Z',
        entry: {
          title: 'Restored title that is long enough to be clamped when used as a vector description',
          content: 'restored body',
          status: 'archived',
          layer: 'short_term',
          expiresAt: '2026-12-23T00:00:00.000Z',
        },
      },
      'mem-stale': {
        deletedAt: '2026-12-01T00:00:00.000Z',
        entry: { title: 'stale', content: 'stale body', status: 'archived' },
      },
    },
  })

  const result = await f.service.restoreDeleted({ libraryId: 'lib-a', id: 'mem-restored' })
  assert.equal(result.id, 'mem-restored')
  assert.equal(result.libraryId, 'lib-a')
  assert.equal(result.entry.status, 'active')
  assert.equal(result.entry.content, 'restored body')
  assert.equal(result.entry.expiresAt, '2026-12-27T12:00:00.000Z')
  assert.equal(result.entry.restoredAt, '2026-12-24T12:00:00.000Z')
  assert.equal(result.entry.updatedAt, '2026-12-24T12:00:00.000Z')
  assert.equal(result.entry.vectorPending, undefined)
  assert.deepEqual(result.entry.vector, { route: 'remote-api', model: 'stub-model', generation: 1 })

  const commit = f.calls.filter(call => call.name === 'commitPrivatePayload')
  assert.equal(commit.length, 1)
  assert.deepEqual(commit[0].args[0], {
    payload: {
      recall_files: [{
        name: 'mem-restored',
        track: 'memory',
        description: 'Restored title that is long enough to be clamped when used as a vector description'.slice(0, 180),
        content: 'restored body',
      }],
      resource: [],
      user: {},
    },
    route: 'remote-api',
    db: 'virtual/libraries/lib-a.sqlite3',
    libraryId: 'lib-a',
    id: 'mem-restored',
  })
  assert.deepEqual(f.storeFiles.get(storeFile), { items: {} })
  assert.ok(f.records.some(event => event.message === '恢复已删除记忆 mem-restored'))

  f.storeFiles.set(storeFile, { items: { 'mem-restored': { deletedAt: '2026-12-24T11:30:00.000Z', entry: { title: 'duplicate', content: 'duplicate' } } } })
  await assert.rejects(
    () => f.service.restoreDeleted({ libraryId: 'lib-a', id: 'mem-restored' }),
    /a memory with that id already exists/,
  )
  await assert.rejects(
    () => f.service.restoreDeleted({ libraryId: 'lib-a', id: '   ' }),
    /memory id is required/,
  )
  await assert.rejects(
    () => f.service.restoreDeleted({ libraryId: 'lib-a', id: 'mem-missing' }),
    /no deleted memory with that id/,
  )
  assert.equal(f.calls.filter(call => call.name === 'commitPrivatePayload').length, 1)
})

test('restoreDeleted re-checks entry access and writes nothing when the stash body is out of scope', async () => {
  const f = fixture()
  const sessionId = 'restore-other-scope'
  f.bindings.set(sessionId, { libraryId: 'lib-a' })
  const storeFile = 'virtual/index/lib-a.deleted.json'
  f.seedStore(storeFile, {
    items: {
      'mem-scoped': {
        deletedAt: '2026-12-24T11:00:00.000Z',
        entry: { title: 'scoped', content: 'STASHED-BODY', status: 'archived', hidden: true },
      },
    },
  })
  const exec = execFor(sessionId)
  await assert.rejects(
    () => f.service.restoreDeleted({ exec, libraryId: 'lib-a', id: 'mem-scoped' }),
    /memory is not visible to this conversation/,
  )
  // The guard must run before any write: index untouched, vector not committed, stash intact.
  assert.ok(f.calls.some(call => call.name === 'assertEntryAccess' && call.args[0]?.content === 'STASHED-BODY' && call.args[1] === exec))
  assert.equal(f.calls.some(call => call.name === 'updatePrivateIndex'), false)
  assert.equal(f.calls.some(call => call.name === 'commitPrivatePayload'), false)
  assert.equal(f.privateIndexes.get('lib-a')?.entries?.['mem-scoped'], undefined)
  assert.equal(f.storeFiles.get(storeFile).items['mem-scoped'].entry.content, 'STASHED-BODY', 'stash body stays intact')
})

test('pruneDeletedStores uses the supplied cutoff, rewrites only live entries and records per-file failures', () => {
  const f = fixture()
  f.setClock(BASE_NOW + 30 * 24 * 60 * 60 * 1000)
  const liveAt = new Date(BASE_NOW - 60 * 60 * 1000).toISOString()
  const expiredAt = new Date(BASE_NOW - 8 * 24 * 60 * 60 * 1000).toISOString()
  f.seedStore('virtual/index/lib-a.deleted.json', {
    items: {
      'mem-live': { deletedAt: liveAt, entry: { content: 'live' } },
      'mem-old': { deletedAt: expiredAt, entry: { content: 'old' } },
      'mem-undated': { entry: { content: 'undated' } },
      'mem-no-entry': { deletedAt: liveAt },
    },
  })
  f.seedStore('virtual/index/lib-b.deleted.json', {
    items: { 'mem-old': { deletedAt: expiredAt, entry: { content: 'old' } } },
  })
  f.seedStore('virtual/index/lib-c.deleted.json', { items: { 'mem-live': { deletedAt: liveAt, entry: { content: 'x' } } } })
  f.failReadFiles.add('virtual/index/lib-c.deleted.json')

  const result = f.service.pruneDeletedStores({ now: BASE_NOW })
  assert.deepEqual(result, {
    scanned: 2,
    removed: 4,
    failed: [{ libraryId: 'lib-c', error: 'read boom' }],
  })
  assert.deepEqual(Object.keys(f.storeFiles.get('virtual/index/lib-a.deleted.json').items), ['mem-live'])
  assert.deepEqual(f.storeFiles.get('virtual/index/lib-b.deleted.json'), { items: {} })
  assert.equal(f.storeFiles.get('virtual/index/lib-a.deleted.json').items['mem-live'].entry.content, 'live')
})

test('privateUnpin enforces scope, quota and cooldown, then marginalizes without deleting', () => {
  const f = fixture()
  const sessionId = 'unpin-session'
  f.bindings.set(sessionId, { libraryId: 'lib-a', unpinCount: 0, lastUnpinAt: null })
  f.seedPrivateIndex('lib-a', {
    entries: {
      'mem-pin': {
        title: 'Pinned', content: 'pinned body', status: 'active', layer: 'must_remember',
        pinReason: 'keep this', pinSource: 'user_explicit', sideEventId: 'side-1',
        strength: 1, recallPenalty: 0.3,
      },
      'mem-pin-2': {
        title: 'Pinned 2', content: 'pinned body 2', status: 'active', layer: 'must_remember',
        pinReason: 'keep this too', pinSource: 'user_explicit',
      },
    },
  })
  const exec = execFor(sessionId)

  assert.throws(
    () => f.service.privateUnpin({ exec, id: 'mem-pin', reason: 'too short' }),
    /at least 20 characters/,
  )
  f.bindings.set(sessionId, { libraryId: 'lib-a', unpinCount: 2, lastUnpinAt: null })
  assert.throws(
    () => f.service.privateUnpin({ exec, id: 'mem-pin', reason: longReason }),
    /quota for this conversation is used up \(2\/2\)/,
  )
  assert.equal(f.privateIndexes.get('lib-a').entries['mem-pin'].layer, 'must_remember')

  f.bindings.set(sessionId, { libraryId: 'lib-a', unpinCount: 0, lastUnpinAt: null })
  const result = f.service.privateUnpin({ exec, id: 'mem-pin', reason: longReason })
  assert.equal(result.id, 'mem-pin')
  assert.equal(result.remaining, 1)
  assert.equal(result.entry.layer, 'long_term')
  assert.equal(result.entry.marginalized, true)
  assert.equal(result.entry.marginalReason, longReason.slice(0, 500))
  assert.equal(result.entry.originalPinReason, 'keep this')
  assert.equal(result.entry.originalPinSource, 'user_explicit')
  assert.equal(result.entry.pinReason, null)
  assert.equal(result.entry.pinSource, null)
  assert.equal(result.entry.sideEventId, null)
  assert.equal(result.entry.strength, 0.2)
  assert.equal(result.entry.recallPenalty, undefined)
  assert.equal(result.entry.unpinnedBy, 'model')
  assert.equal(result.entry.unpinnedAt, '2026-12-24T12:00:00.000Z')
  assert.equal(result.entry.updatedAt, '2026-12-24T12:00:00.000Z')
  assert.ok(f.privateIndexes.get('lib-a').entries['mem-pin'], 'unpin is marginalization, not deletion')
  assert.equal(f.bindings.get(sessionId).unpinCount, 1)
  assert.equal(f.bindings.get(sessionId).lastUnpinAt, '2026-12-24T12:00:00.000Z')
  assert.ok(f.calls.some(call => call.name === 'assertScopeEnabled'))

  assert.throws(
    () => f.service.privateUnpin({ exec, id: 'mem-pin-2', reason: longReason }),
    /cooldown for another 180s/,
  )
  assert.equal(f.privateIndexes.get('lib-a').entries['mem-pin-2'].layer, 'must_remember')
})

test('globalDelete gates status and merges, forgets before index mutation and sweeps inbound pointers', async () => {
  const f = fixture()
  f.seedGlobalIndex({
    entries: {
      'gmem-gone': { title: 'Gone', content: 'gone body', status: 'archived' },
      'gmem-live': { title: 'Live', content: 'live body', status: 'active' },
      'gmem-ref': {
        title: 'Ref', content: 'ref body', status: 'active',
        links: [{ to: 'gmem-gone' }, { to: 'gmem-live' }],
        duplicateOf: 'gmem-gone', relatedTo: 'gmem-gone',
      },
      'gmem-merged': { title: 'Merged', content: 'merged body', status: 'archived', absorbedFrom: ['gmem-source'] },
      'gmem-source': { title: 'Source', content: 'source body', status: 'archived' },
      'gmem-merge-live': { title: 'Live merge', content: 'merge body', status: 'active', absorbedFrom: ['gmem-source'] },
    },
  })

  await assert.rejects(
    () => f.service.globalDelete({ id: 'gmem-live' }),
    /only archived memories can be deleted permanently; archive it first/,
  )
  await assert.rejects(
    () => f.service.globalDelete({ id: 'gmem-merged' }),
    /undo the merge first/,
  )
  await assert.rejects(
    () => f.service.globalDelete({ id: 'gmem-source' }),
    /source of merged memory gmem-merge-live; undo the merge first/,
  )
  assert.equal(f.calls.some(call => call.name === 'forget'), false)

  const result = await f.service.globalDelete({ id: 'gmem-gone' })
  assert.deepEqual(result, {
    id: 'gmem-gone',
    libraryId: null,
    deleted: true,
    backend: 'remote-api',
    engine: { deleted: 1 },
  })
  assert.deepEqual(f.calls.filter(call => call.name === 'forget').map(call => call.args[0]), [
    { route: 'remote-api', db: 'virtual/global.sqlite3', name: 'gmem-gone' },
  ])
  assert.ok(f.order.indexOf('forget') < f.order.indexOf('updateGlobalIndex'))
  assert.equal(f.calls.some(call => call.name === 'withManagedPrivateWrite'), false)
  assert.equal(f.globalIndex.entries['gmem-gone'], undefined)
  assert.deepEqual(f.globalIndex.entries['gmem-ref'].links, [{ to: 'gmem-live' }])
  assert.equal(f.globalIndex.entries['gmem-ref'].duplicateOf, undefined)
  assert.equal(f.globalIndex.entries['gmem-ref'].relatedTo, undefined)
  assert.ok(f.records.some(event => event.scope === 'global' && event.message === '全局记忆永久删除（管理面）'))
})
