import test from 'node:test'
import assert from 'node:assert/strict'
import {
  getSessionPersistence,
  getSessionQuery,
  listHostSessions,
  observeHostSession,
  readHostSession,
  readHostSessionMetadata,
  readHostSessionSnapshot,
  readHostSessionTitles,
  readObservationEvents,
  sessionQueryCapabilities,
} from '../lib/host/session-reader.js'

test('session reader resolves optional host services without leaking ctx.get failures', () => {
  const query = { listSessions() { return [] } }
  const persistence = { open() {} }
  const ctx = { get: (name) => name === 'sessionQuery' ? query : name === 'sessionPersistence' ? persistence : null }
  assert.equal(getSessionQuery(ctx), query)
  assert.equal(getSessionPersistence(ctx), persistence)
  assert.equal(getSessionQuery({ get() { throw new Error('service unavailable') } }), null)
  assert.equal(getSessionPersistence(null), null)
})

test('session reader reports capability shapes and leaves absent optional methods unavailable', async () => {
  const query = { listSessions: async () => [{ header: { id: 's-1' } }] }
  assert.deepEqual(sessionQueryCapabilities(query), {
    listSessions: true, readSession: false, observeSession: false, readTitleSnapshots: false,
  })
  assert.deepEqual(await listHostSessions(query), [{ header: { id: 's-1' } }])
  assert.equal(await readHostSession(query, 's-1'), null)
  assert.equal(await observeHostSession(query, 's-1'), null)
  assert.equal(await readHostSessionTitles(query, ['s-1']), null)
})

test('session reader invokes host methods with their service receiver and preserves arguments', async () => {
  const calls = []
  const query = {
    marker: 'service',
    async listSessions() { calls.push(['list', this.marker]); return [] },
    async readSession(id) { calls.push(['read', this.marker, id]); return { session: { id } } },
    async observeSession(id, options) { calls.push(['observe', this.marker, id, options]); return { id } },
    async readTitleSnapshots(ids) { calls.push(['titles', this.marker, ids]); return [] },
  }
  await listHostSessions(query)
  await readHostSession(query, 's-2')
  await observeHostSession(query, 's-3', { projectionMode: 'none' })
  await readHostSessionTitles(query, ['s-4'])
  assert.deepEqual(calls, [
    ['list', 'service'],
    ['read', 'service', 's-2'],
    ['observe', 'service', 's-3', { projectionMode: 'none' }],
    ['titles', 'service', ['s-4']],
  ])
})

test('snapshot reader prefers readSession and normalizes a synchronous result', async () => {
  let observed = false
  const events = [{ seq: 0, type: 'user/message' }]
  const query = {
    async readSession(id) {
      assert.equal(id, 's-1')
      return { session: { id, cwd: 'D:/project' }, events, inheritedEventCount: 0 }
    },
    async observeSession() {
      observed = true
      throw new Error('must not observe when readSession exists')
    },
  }
  const snapshot = await readHostSessionSnapshot(query, 's-1')
  assert.equal(observed, false)
  assert.deepEqual(snapshot, {
    events,
    header: { cwd: 'D:/project', id: 's-1' },
    inheritedEventCount: 0,
  })
})

test('snapshot reader falls back to an observation lease and always releases it', async () => {
  const events = [{ seq: 0, type: 'user/message' }, { seq: 1, type: 'assistant/message' }]
  let disposed = 0
  let projectionMode = null
  const query = {
    async observeSession(id, options) {
      assert.equal(id, 's-live')
      projectionMode = options.projectionMode
      return {
        header: { id, cwd: 'D:/project' },
        inheritedEventCount: 2,
        cursor: 1,
        events: [],
        data: {
          async readEvents(from, end) {
            assert.deepEqual([from, end], [0, 2])
            return events
          },
        },
        [Symbol.dispose]() { disposed += 1 },
      }
    },
  }
  const snapshot = await readHostSessionSnapshot(query, 's-live')
  assert.equal(projectionMode, 'none')
  assert.deepEqual(snapshot.events, events)
  assert.deepEqual(snapshot.header, { cwd: 'D:/project', id: 's-live' })
  assert.equal(snapshot.inheritedEventCount, 2)
  assert.equal(disposed, 1)

  const failing = {
    async observeSession() {
      return {
        header: { id: 's-fail' },
        cursor: 1,
        events,
        data: { async readEvents() { throw new Error('read failed') } },
        [Symbol.dispose]() { disposed += 1 },
      }
    },
  }
  await assert.rejects(readHostSessionSnapshot(failing, 's-fail'), /read failed/)
  assert.equal(disposed, 2, 'the lease is released after a failed event read')
})

test('snapshot reader rejects a host without either public read method', async () => {
  await assert.rejects(readHostSessionSnapshot({}, 's-1'), /neither readSession nor observeSession/)
  await assert.rejects(
    readObservationEvents({ cursor: null, data: { readEvents: async () => [] } }),
    /no valid cursor/,
  )
})

test('metadata reader merges list records with title snapshots without failing on partial hosts', async () => {
  const requested = []
  const query = {
    async listSessions() {
      return [
        { header: { id: 's-1', cwd: 'D:/one', title: 'header title' }, live: true, persisted: true },
        { header: { id: 's-2', cwd: 'D:/two' }, live: false, persisted: true },
      ]
    },
    async readTitleSnapshots(ids) {
      requested.push(ids)
      return [
        { sessionId: 's-1', status: 'fulfilled', value: { title: { title: 'snapshot title' } } },
        { sessionId: 's-2', status: 'rejected', value: { title: { title: 'ignored' } } },
        { sessionId: 'missing', status: 'fulfilled', value: { title: { title: 'ignored' } } },
      ]
    },
  }
  const metadata = await readHostSessionMetadata(query, ['s-1', 's-2'])
  assert.deepEqual(requested, [['s-1', 's-2']])
  assert.equal(metadata.get('s-1').title, 'snapshot title')
  assert.equal(metadata.get('s-1').live, true)
  assert.equal(metadata.get('s-2').title, '')
  assert.equal(metadata.has('missing'), false)

  const failing = {
    async listSessions() { throw new Error('offline') },
    async readTitleSnapshots() { throw new Error('offline') },
  }
  assert.equal((await readHostSessionMetadata(failing, ['s-1'])).size, 0)
})
