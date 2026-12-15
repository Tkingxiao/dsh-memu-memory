import test from 'node:test'
import assert from 'node:assert/strict'

const { captureSessionSnapshot, reconcilePersistedAhead, safePrefix, toolPairing, lastClosedTurnSeq, snapshotHash } = await import('../lib/consolidation-snapshot.js')
const { probeToolSurface, lastHeaderTools, buildWorkerBrief } = await import('../lib/consolidation-worker.js')

// C 包第 1、2 条：安全前缀必须可解释。这里逐条钉住「什么算完整」，
// 因为把半步喂给 worker 的代价是它对没发生的事编出结论。

function turn(turnNo, step, extra = {}) {
  return [
    { seq: 0, type: 'turn/start', data: { turn: turnNo } },
    { seq: 1, type: 'step/start', data: { turn: turnNo, step } },
    { seq: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '我把 API key 放到 1password 了' }] } },
    { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '收到' }] } } },
    { seq: 4, type: 'step/end', data: { turn: turnNo, step } },
    { seq: 5, type: 'turn/end', data: { turn: turnNo, reason: { kind: 'completed' } } },
  ].map((event) => ({ ...event, ...extra }))
}

function closeTurn(events, turnNo, base) {
  return [
    ...events,
    { seq: base, type: 'turn/start', data: { turn: turnNo } },
    { seq: base + 1, type: 'step/start', data: { turn: turnNo, step: 1 } },
    { seq: base + 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二轮：别删那条记忆' }] } },
    { seq: base + 3, type: 'step/end', data: { turn: turnNo, step: 1 } },
    { seq: base + 4, type: 'turn/end', data: { turn: turnNo, reason: { kind: 'completed' } } },
  ]
}

test('a live lease is cut at the last closed turn', () => {
  const events = [
    ...turn(1, 1),
    // 第二轮只开了头：turn/start + step/start + 一条真人消息，没有 turn/end。
    { seq: 6, type: 'turn/start', data: { turn: 2 } },
    { seq: 7, type: 'step/start', data: { turn: 2, step: 1 } },
    { seq: 8, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '这句话还没答完' }] } },
  ]
  const safe = safePrefix(events, { requireClosedTurn: true })
  assert.equal(safe.ok, true)
  assert.equal(safe.throughSeq, 5, 'the open second turn is not part of the snapshot')
  assert.equal(safe.eventCount, 6)
  assert.equal(safe.dropped, 3)
})

test('a live transcript with no closed turn is deferred, not consolidated', () => {
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
  ]
  const safe = safePrefix(events, { requireClosedTurn: true })
  assert.equal(safe.ok, false)
  assert.equal(safe.reasonCode, 'no-closed-turn')
})

test('a tool call without its result is a half step and is trimmed', () => {
  const events = [
    ...turn(1, 1),
    { seq: 6, type: 'turn/start', data: { turn: 2 } },
    { seq: 7, type: 'step/start', data: { turn: 2, step: 1 } },
    { seq: 8, type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'call-1', name: 'read' }] } } },
    { seq: 9, type: 'tool/call', data: { turn: 2, step: 1, callId: 'call-1', name: 'read', arguments: '{}' } },
    { seq: 10, type: 'step/end', data: { turn: 2, step: 1 } },
    { seq: 11, type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted' } } },
  ]
  const pairing = toolPairing(events)
  assert.equal(pairing.unpaired.length, 1)
  assert.equal(pairing.firstUnpairedSeq, 8)
  const safe = safePrefix(events, { requireClosedTurn: true })
  assert.equal(safe.ok, true)
  assert.equal(safe.throughSeq, 5, 'the turn whose call never resolved is dropped whole')
})

test('a paired tool call keeps its turn', () => {
  const events = [
    ...turn(1, 1),
    { seq: 6, type: 'turn/start', data: { turn: 2 } },
    { seq: 7, type: 'step/start', data: { turn: 2, step: 1 } },
    { seq: 8, type: 'tool/call', data: { turn: 2, step: 1, callId: 'call-1', name: 'read', arguments: '{}' } },
    { seq: 9, type: 'tool/result', data: { turn: 2, step: 1, message: { toolCallId: 'call-1', source: { kind: 'tool', callId: 'call-1' }, content: [{ type: 'text', text: 'ok' }], isError: false } } },
    { seq: 10, type: 'step/end', data: { turn: 2, step: 1 } },
    { seq: 11, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  const safe = safePrefix(events, { requireClosedTurn: true })
  assert.equal(safe.ok, true)
  assert.equal(safe.throughSeq, 11)
  assert.equal(safe.pairing.unpaired, 0)
})

test('host tool result identities pair in both live and validated snapshot modes', async () => {
  for (const message of [
    { toolCallId: 'host-call', source: { kind: 'tool', callId: 'host-call' } },
    { source: { kind: 'tool', callId: 'host-call' } },
    { callId: 'host-call' },
  ]) {
    const events = [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
      { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'host-call', name: 'read' }] } } },
      { seq: 3, type: 'tool/call', data: { callId: 'host-call', name: 'read' } },
      { seq: 4, type: 'tool/result', data: { message: { ...message, content: [{ type: 'text', text: 'ok' }] } } },
      { seq: 5, type: 'step/end', data: { turn: 1, step: 1 } },
      { seq: 6, type: 'turn/end', data: { turn: 1 } },
    ]
    assert.equal(toolPairing(events).unpaired.length, 0)
    for (const requireClosedTurn of [true, false]) {
      const safe = safePrefix(events, { requireClosedTurn })
      assert.equal(safe.ok, true)
      assert.equal(safe.throughSeq, 6)
    }
    const captured = await captureSessionSnapshot(leaseHost({ events }), 'host-pair')
    assert.equal(captured.ok, true)
    assert.equal(captured.snapshot.throughSeq, 6)
    const unmatched = events.filter(event => event.type !== 'tool/result')
    assert.equal(toolPairing(unmatched).firstUnpairedSeq, 2)
    assert.equal(safePrefix(unmatched, { requireClosedTurn: true }).ok, false)
  }
})

test('a validated log keeps its full range but still drops a trailing step/start', () => {
  const events = [
    ...turn(1, 1),
    { seq: 6, type: 'turn/start', data: { turn: 2 } },
    { seq: 7, type: 'step/start', data: { turn: 2, step: 1 } },
  ]
  const safe = safePrefix(events, { requireClosedTurn: false })
  assert.equal(safe.ok, true)
  assert.equal(safe.throughSeq, 5, 'an open step at the tail is not part of the prefix')
  assert.equal(lastClosedTurnSeq(events), 5)
})

test('an empty transcript has nothing to snapshot', () => {
  assert.equal(safePrefix([], { requireClosedTurn: true }).reasonCode, 'no-events')
})

test('the snapshot hash is stable for the same range and changes with content', () => {
  const events = turn(1, 1)
  const a = snapshotHash(events, 0, 5)
  const b = snapshotHash(events, 0, 5)
  const c = snapshotHash([...events.slice(0, 5), { seq: 5, type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } }], 0, 5)
  const equalLength = snapshotHash(events.map((event) => event.type === 'user/message' ? { ...event, data: { ...event.data, content: [{ type: 'text', text: '同样长度' }] } } : event), 0, 5)
  assert.equal(a, b)
  assert.notEqual(a, c, 'a different last event means a different snapshot identity')
  assert.notEqual(a, equalLength, 'different equal-length event bodies must have different identities')
  assert.equal(a.length, 64, 'content-addressed sha256 of the canonical events')
})

// ---- captureSessionSnapshot：只用公开 API，缺能力就明确失败 ----

function leaseHost({ events, source = 'live', cursor = null, dispose = null, onObserve = null, persistedEventCount }) {
  const rec = { disposed: 0, projectionMode: null, readSessionCalls: 0 }
  return {
    rec,
    on: () => () => {},
    get: (name) => {
      if (name !== 'sessionQuery') return undefined
      return {
        observeSession: async (id, options) => {
          rec.projectionMode = options?.projectionMode ?? null
          if (onObserve) onObserve(id, options)
          return {
            source,
            header: { cwd: 'D:/proj', agentPreset: 'standard' },
            inheritedEventCount: 0,
            persistedEventCount,
            events,
            cursor: cursor === null ? (events.at(-1)?.seq ?? -1) : cursor,
            retain: () => ({ [Symbol.dispose]: () => {} }),
            [Symbol.dispose]: () => { rec.disposed += 1; dispose?.() },
          }
        },
        readSession: async () => { rec.readSessionCalls += 1; return { events, session: { cwd: 'D:/proj' } } },
      }
    },
  }
}

test('captureSessionSnapshot uses the public lease, pins the cut and disposes the lease', async () => {
  const events = turn(1, 1)
  const ctx = leaseHost({ events })
  const captured = await captureSessionSnapshot(ctx, 'sess-lease')
  assert.equal(captured.ok, true)
  assert.equal(captured.snapshot.source, 'lease-live')
  assert.equal(captured.snapshot.throughSeq, 5)
  assert.equal(captured.snapshot.eventCount, 6)
  assert.equal(captured.snapshot.cursor, 5)
  assert.equal(ctx.rec.projectionMode, 'none', 'raw events, not the model-visible projection')
  assert.equal(ctx.rec.disposed, 1, 'the lease is always released')
  assert.equal(ctx.rec.readSessionCalls, 0, 'a lease read must not fall back to a full log read')
})

test('unknown snapshot cursor metadata remains null instead of becoming zero', async () => {
  const events = turn(1, 1)
  const ctx = { get: name => name === 'sessionQuery' ? {
    observeSession: async () => ({
      source: 'live', header: { cwd: 'D:/proj' }, inheritedEventCount: null, events, cursor: null,
      [Symbol.dispose]: () => {},
    }),
  } : undefined }
  const captured = await captureSessionSnapshot(ctx, 'sess-unknown-cursor')
  assert.equal(captured.ok, true)
  assert.equal(captured.snapshot.cursor, null)
  assert.equal(captured.snapshot.inheritedEventCount, null)
})

test('capture and curator reads use SessionData at the retained cursor before releasing the lease', async () => {
  const { readSessionSnapshot } = await import('../lib/curator.js')
  for (const reader of ['capture', 'curator']) {
    const events = turn(1, 1)
    let disposed = false
    const query = { observeSession: async () => ({
      source: 'live', header: { id: 'async-cut', cwd: 'D:/proj' }, cursor: 5, inheritedEventCount: 0,
      get events() { assert.fail('deprecated observation.events must not be read') },
      data: { readEvents: async (from, end) => {
        assert.deepEqual([from, end], [0, 6])
        await Promise.resolve()
        assert.equal(disposed, false, 'the lease protects the asynchronous read')
        events.push(...closeTurn([], 2, 6))
        return Object.freeze(events.slice(from, end))
      } },
      [Symbol.dispose]: () => { disposed = true },
    }) }
    const result = reader === 'capture'
      ? await captureSessionSnapshot({ get: name => name === 'sessionQuery' ? query : null }, 'async-cut')
      : await readSessionSnapshot(query, 'async-cut')
    assert.equal(disposed, true)
    assert.equal(result.events.length, 6, 'new events after observation must stay outside this cut')
    assert.equal(result.events[2].data.content[0].text, '我把 API key 放到 1password 了')
    if (reader === 'capture') {
      assert.equal(result.ok, true)
      assert.equal(result.snapshot.hash, snapshotHash(events.slice(0, 6), 0, 5))
    }
  }
})

test('a failed SessionData read releases the lease and never falls back to stale events', async () => {
  const { readSessionSnapshot } = await import('../lib/curator.js')
  for (const fault of ['failure', 'invalid-result', 'invalid-cursor']) {
    let releases = 0
    const query = { observeSession: async () => ({
      source: 'live', cursor: fault === 'invalid-cursor' ? null : 5,
      events: turn(1, 1),
      data: { readEvents: async () => { if (fault === 'failure') throw new Error('read failed'); return null } },
      [Symbol.dispose]: () => { releases += 1 },
    }) }
    const result = await captureSessionSnapshot({ get: name => name === 'sessionQuery' ? query : null }, 'async-failure-' + fault)
    assert.equal(result.ok, false)
    assert.equal(result.reasonCode, 'observe-failed')
    await assert.rejects(readSessionSnapshot(query, 'async-failure-' + fault))
    assert.equal(releases, 2)
  }
})

test('an async live observation reconciles the real persistence handle contract before hashing evidence', async () => {
  for (const failure of [false, true]) {
    const id = 'async-persisted-' + failure
    const header = { id, createdAt: 123, cwd: 'D:/proj' }
    const live = turn(1, 1)
    const cold = closeTurn(live, 2, 6)
    const calls = []
    const signal = new AbortController().signal
    const persistence = { open: async (...args) => {
      assert.deepEqual(args, [id, 'read', { signal }])
      calls.push('open')
      return { header, inheritedEventCount: 0,
        read: async (...range) => {
          assert.deepEqual(range, [0, undefined, { signal }])
          calls.push('read')
          if (failure) throw new Error('persistence read failed')
          return { events: cold }
        },
        close: async () => { calls.push('close') },
      }
    } }
    const query = { observeSession: async () => ({
      source: 'live', header, inheritedEventCount: 0, cursor: 5,
      get events() { assert.fail('deprecated live events were read') },
      data: { readEvents: async (from, end) => live.slice(from, end) },
      [Symbol.dispose]: () => { calls.push('release') },
    }) }
    const captured = await captureSessionSnapshot({ get: name => ({ sessionQuery: query, sessionPersistence: persistence })[name] }, id, { signal })
    assert.equal(captured.ok, true)
    assert.deepEqual(calls, ['release', 'open', 'read', 'close'])
    assert.equal(captured.snapshot.source, failure ? 'lease-live' : 'persisted-ahead')
    const expected = failure ? live : cold
    assert.deepEqual(captured.events, expected)
    assert.equal(captured.snapshot.hash, snapshotHash(expected, 0, expected.at(-1).seq))
  }
})

test('a prepared lease is a balanced log, so it does not need a closed turn', async () => {
  const events = [
    { seq: 0, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '我更喜欢简短回答' }] } },
    { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好' }] } } },
  ]
  const ctx = leaseHost({ events, source: 'prepared' })
  const captured = await captureSessionSnapshot(ctx, 'sess-prepared')
  assert.equal(captured.ok, true)
  assert.equal(captured.snapshot.source, 'lease-prepared')
  assert.equal(captured.snapshot.throughSeq, 1)
})

test('a prepared lease excludes synthetic closers and releases the lease even on an invalid count', async () => {
  const complete = turn(1, 1)
  const events = closeTurn(complete, 2, 6)
  events.at(-1).data.reason.kind = 'interrupted'
  const prepared = leaseHost({ source: 'prepared', events, persistedEventCount: events.length - 1 })
  const captured = await captureSessionSnapshot(prepared, 'prepared-tail')
  assert.deepEqual(captured.events, complete)
  assert.equal(captured.snapshot.cursor, 9)
  assert.equal(captured.snapshot.throughSeq, 5)
  assert.equal(prepared.rec.disposed, 1)

  const invalid = leaseHost({ source: 'prepared', events, persistedEventCount: events.length + 1 })
  assert.equal((await captureSessionSnapshot(invalid, 'prepared-invalid')).reasonCode, 'observe-failed')
  assert.equal(invalid.rec.disposed, 1)
})

test('a live lease with an open turn is deferred instead of consolidated', async () => {
  const ctx = leaseHost({ events: [{ seq: 0, type: 'turn/start', data: { turn: 1 } }] })
  const captured = await captureSessionSnapshot(ctx, 'sess-open')
  assert.equal(captured.ok, false)
  assert.equal(captured.code, 'deferred')
  assert.equal(captured.reasonCode, 'no-closed-turn')
  assert.equal(ctx.rec.disposed, 1, 'a deferred read still releases the lease')
})

test('a host with readSession only is used as a validated log', async () => {
  const ctx = { on: () => () => {}, get: (name) => (name === 'sessionQuery'
    ? { readSession: async () => ({ events: turn(1, 1), session: { cwd: 'D:/p' }, inheritedEventCount: 0 }) }
    : undefined) }
  const captured = await captureSessionSnapshot(ctx, 'sess-legacy')
  assert.equal(captured.ok, true)
  assert.equal(captured.snapshot.source, 'validated-log')
  assert.equal(captured.snapshot.throughSeq, 5)
})

test('a host without any snapshot API is unavailable, not an empty success', async () => {
  const none = await captureSessionSnapshot({ on: () => () => {}, get: () => undefined }, 'sess-none')
  assert.equal(none.ok, false)
  assert.equal(none.code, 'unavailable')
  assert.equal(none.reasonCode, 'no-session-query')
  const partial = await captureSessionSnapshot({ on: () => () => {}, get: () => ({}) }, 'sess-partial')
  assert.equal(partial.reasonCode, 'no-snapshot-api')
})

test('a failing observeSession is a retryable failure with the host message', async () => {
  const ctx = { on: () => () => {}, get: () => ({ observeSession: async () => { throw new Error('SESSION_QUERY_PERSISTENCE_FAILED: disk gone') } }) }
  const captured = await captureSessionSnapshot(ctx, 'sess-boom')
  assert.equal(captured.ok, false)
  assert.equal(captured.code, 'failed')
  assert.match(captured.error, /disk gone/)
})

// ---- 外部追加恢复：活视图落后于持久日志时改读冷日志（bench S1 冻结） ----

function coldAheadHost({ sessionId, liveEvents, coldEvents, coldHeader = null, liveHeader = null, persistedEventCount }) {
  const rec = { coldReads: 0, disposed: 0 }
  const persistence = { identity: Symbol('sessionPersistence'), open: async () => ({}) }
  const ctx = {
    rec,
    on: () => () => {},
    get: (name) => {
      if (name === 'sessionQuery') {
        return {
          observeSession: async () => ({
            source: 'live',
            header: liveHeader || { id: sessionId, cwd: 'D:/proj', createdAt: 1 },
            inheritedEventCount: 0,
            events: liveEvents,
            cursor: liveEvents.at(-1)?.seq ?? -1,
            [Symbol.dispose]: () => { rec.disposed += 1 },
          }),
        }
      }
      // Cordis wraps one storage service in a fresh proxy on every lookup.
      if (name === 'sessionPersistence') return new Proxy(persistence, {})
      return undefined
    },
  }
  const loadColdLogModule = async () => ({
    readColdSessionLog: async () => {
      rec.coldReads += 1
      return {
        header: coldHeader || { id: sessionId, cwd: 'D:/proj', createdAt: 1 },
        inheritedEventCount: 0,
        persistedEventCount,
        events: coldEvents,
      }
    },
    assertSessionHeadersCompatible: (a, b) => {
      if (a.id !== b.id || a.createdAt !== b.createdAt || a.cwd !== b.cwd) throw new Error('header conflict')
    },
  })
  return { ctx, rec, loadColdLogModule }
}

test('a live observation behind the persisted log is replaced by the cold log', async () => {
  const liveEvents = turn(1, 1) // seq 0-5
  const coldEvents = [...turn(1, 1), ...closeTurn([], 2, 6)] // seq 0-10
  const { ctx, rec, loadColdLogModule } = coldAheadHost({
    sessionId: 'sess-ahead', liveEvents, coldEvents,
  })
  const captured = await captureSessionSnapshot(ctx, 'sess-ahead', { loadColdLogModule })
  assert.equal(captured.ok, true)
  assert.equal(captured.snapshot.source, 'persisted-ahead', 'the persisted log wins when it is ahead')
  assert.equal(captured.snapshot.throughSeq, 10)
  assert.equal(captured.snapshot.eventCount, coldEvents.length)
  assert.equal(rec.coldReads, 1)
  assert.equal(rec.disposed, 1, 'the original live lease is still released')
})

test('one storage identity shares a 60 second probe across fresh proxies', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const liveEvents = turn(1, 1)
  const coldEvents = [...liveEvents]
  const { ctx, rec, loadColdLogModule } = coldAheadHost({
    sessionId: 'sess-live-wins', liveEvents, coldEvents,
  })
  const capture = () => captureSessionSnapshot(ctx, 'sess-live-wins', { loadColdLogModule })
  assert.equal((await capture()).snapshot.source, 'lease-live')
  coldEvents.push(...closeTurn([], 2, 6))
  now += 59_999
  assert.equal((await capture()).snapshot.throughSeq, 5)
  assert.equal(rec.coldReads, 1)
  now += 1
  assert.equal((await capture()).snapshot.throughSeq, 10)
  assert.equal(rec.coldReads, 2)
})

test('a cold log with a conflicting header never replaces the live cut', async () => {
  const liveEvents = turn(1, 1)
  const coldEvents = [...turn(1, 1), ...closeTurn([], 2, 6)]
  const { ctx, loadColdLogModule } = coldAheadHost({
    sessionId: 'sess-conflict', liveEvents, coldEvents,
    coldHeader: { id: 'sess-conflict', cwd: 'D:/elsewhere', createdAt: 1 },
  })
  const captured = await captureSessionSnapshot(ctx, 'sess-conflict', { loadColdLogModule })
  assert.equal(captured.ok, true)
  assert.equal(captured.snapshot.source, 'lease-live')
  assert.equal(captured.snapshot.throughSeq, 5)
})

test('a reader without a validator still checks immutable session identity', async () => {
  const sessionId = 'partial-host'
  const liveHeader = { id: sessionId, cwd: 'A', createdAt: 1 }
  const liveEvents = turn(1, 1)
  const events = closeTurn(liveEvents, 2, 6)
  const probe = (patch) => reconcilePersistedAhead({
    sessionId, liveHeader, liveEvents, persistence: { open: async () => ({}) },
    loadModule: async () => ({ readColdSessionLog: async () => ({ header: { ...liveHeader, ...patch }, events }) }),
  })
  for (const patch of [
    { id: undefined }, { id: 'other' }, { cwd: 'B' }, { createdAt: 2 },
    { parentSession: 'parent' }, { isSeeded: true }, { delegationDepth: 1 },
  ]) assert.equal(await probe(patch), null, Object.keys(patch)[0])
  assert.deepEqual((await probe({ delegationDepth: 0 })).events, events, 'omitted depth means zero')
})

test('matching live and cold headers must also identify the requested session', async () => {
  const liveEvents = turn(1, 1)
  for (const id of [undefined, 'different-session']) {
    const header = { id, cwd: 'A', createdAt: 1 }
    const { ctx, loadColdLogModule } = coldAheadHost({
      sessionId: 'requested', liveEvents, coldEvents: closeTurn(liveEvents, 2, 6), liveHeader: header, coldHeader: header,
    })
    const captured = await captureSessionSnapshot(ctx, 'requested', { loadColdLogModule })
    assert.equal(captured.snapshot.source, 'lease-live')
    assert.deepEqual(captured.events, liveEvents)
  }
})

test('a rejected log does not hide the corrected append when the live view catches up', async () => {
  const sessionId = 'corrected'
  const liveEvents = turn(1, 1)
  const coldEvents = closeTurn(liveEvents, 2, 6)
  const coldHeader = { id: sessionId, cwd: 'wrong', createdAt: 1 }
  const { ctx, rec, loadColdLogModule } = coldAheadHost({ sessionId, liveEvents, coldEvents, coldHeader })
  const capture = () => captureSessionSnapshot(ctx, sessionId, { loadColdLogModule })
  assert.equal((await capture()).snapshot.source, 'lease-live')
  liveEvents.push(...closeTurn([], 2, 6))
  coldHeader.cwd = 'D:/proj'
  coldEvents.push(...closeTurn([], 3, 11))
  assert.deepEqual((await capture()).events, coldEvents)
  assert.equal(rec.coldReads, 2)
})

test('independent storage services do not share a probe for the same session id', async () => {
  const liveEvents = turn(1, 1)
  const events = closeTurn(liveEvents, 2, 6)
  for (const withIdentity of [true, false]) {
    const sessionId = 'same-id-' + withIdentity
    const liveHeader = { id: sessionId, createdAt: 1, cwd: 'A' }
    const backend = () => ({ open: async () => ({}), identity: withIdentity ? Symbol('sessionPersistence') : undefined })
    const probe = (persistence, cold) => reconcilePersistedAhead({
      sessionId, liveHeader, liveEvents, persistence,
      loadModule: async () => ({ readColdSessionLog: async () => ({ header: liveHeader, events: cold }) }),
    })
    const first = backend()
    assert.equal(await probe(first, liveEvents), null)
    assert.equal(await probe(first, events), null, 'same store still has its negative probe')
    assert.deepEqual((await probe(backend(), events)).events, events)
  }
})

test('a changed live header or cursor invalidates the probe, and malformed counts never suppress a retry', async () => {
  const sessionId = 'header-replaced'
  const liveHeader = { id: sessionId, createdAt: 1, cwd: 'A' }
  const liveEvents = turn(1, 1)
  const persistence = { open: async () => ({}) }
  const probe = (events, persistedEventCount) => reconcilePersistedAhead({
    sessionId, liveHeader, liveEvents, persistence,
    loadModule: async () => ({ readColdSessionLog: async () => ({ header: { ...liveHeader }, events, persistedEventCount }) }),
  })
  const next = closeTurn(liveEvents, 2, 6)
  assert.equal(await probe(liveEvents), null)
  liveHeader.createdAt = 2
  assert.deepEqual((await probe(next)).events, next)
  assert.equal(await probe(liveEvents), null)
  liveEvents.push(...next.slice(liveEvents.length))
  const newest = closeTurn(next, 3, 11)
  assert.equal(await probe(newest, -1), null)
  assert.deepEqual((await probe(newest)).events, newest)
})

test('in-memory interrupted-turn closers cannot advance a live observation', async () => {
  const sessionId = 'synthetic-only'
  const liveEvents = [{ seq: 0, type: 'turn/start', data: { turn: 1 } }]
  const coldEvents = [...liveEvents, { seq: 1, type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } }]
  const { ctx, loadColdLogModule } = coldAheadHost({ sessionId, liveEvents, coldEvents, persistedEventCount: 1 })
  const captured = await captureSessionSnapshot(ctx, sessionId, { loadColdLogModule })
  assert.equal(captured.code, 'deferred')
  assert.equal(captured.reasonCode, 'no-closed-turn')
})

test('both query paths recover the new persisted turn and exclude the synthetically closed tail', async () => {
  const liveEvents = turn(1, 1)
  const complete = closeTurn(liveEvents, 2, 6)
  const coldEvents = closeTurn(complete, 3, 11)
  coldEvents.at(-1).data.reason.kind = 'interrupted'
  for (const api of ['observeSession', 'readSession']) {
    const sessionId = 'cold-tail-' + api
    const header = { id: sessionId, createdAt: 1, cwd: 'D:/proj' }
    const { ctx, loadColdLogModule } = coldAheadHost({
      sessionId, liveEvents, coldEvents, persistedEventCount: coldEvents.length - 1,
    })
    const readOnly = { readSession: async () => ({ session: header, events: liveEvents }) }
    const host = api === 'observeSession' ? ctx : { get: name => name === 'sessionQuery' ? readOnly : ctx.get(name) }
    const captured = await captureSessionSnapshot(host, sessionId, { loadColdLogModule })
    assert.equal(captured.snapshot.source, 'persisted-ahead', api)
    assert.deepEqual(captured.events, complete, api)
    assert.equal(captured.snapshot.throughSeq, 10)
    assert.equal(captured.snapshot.hash, snapshotHash(complete, 0, 10))
  }
})

test('reconcilePersistedAhead degrades silently without persistence or the cold-read module', async () => {
  assert.equal(await reconcilePersistedAhead({ persistence: null, sessionId: 'x', liveEvents: turn(1, 1) }), null)
  assert.equal(await reconcilePersistedAhead({
    persistence: { open: async () => ({}) }, sessionId: 'x', liveEvents: turn(1, 1),
    loadModule: async () => { throw new Error('module missing') },
  }), null)
})

// ---- 工具面：标准 / PTC / 未知 三种都要能分辨 ----

const MEMU_TOOLS = [
  { name: 'memu_private_remember' },
  { name: 'memu_private_update' },
  { name: 'memu_private_recall' },
  { name: 'read' },
]

test('a standard header that lists memu_* tools proves the worker can write', () => {
  const events = [{ seq: 0, type: 'request/header', data: { header: { config: { provider: 'p', model: 'm' }, tools: MEMU_TOOLS } } }]
  const probe = probeToolSurface({ ctx: null, sessionId: 's', events })
  assert.equal(probe.ok, true)
  assert.equal(probe.hasWrite, true)
  assert.equal(probe.source, 'header-event')
  assert.deepEqual(probe.tools, ['memu_private_remember', 'memu_private_update', 'memu_private_recall', 'read'])
})

test('a header without memory tools is unavailable rather than a silent wasted fork', () => {
  const events = [{ seq: 0, type: 'request/header', data: { header: { config: { provider: 'p', model: 'm' }, tools: [{ name: 'read' }, { name: 'write' }] } } }]
  const probe = probeToolSurface({ ctx: null, sessionId: 's', events })
  assert.equal(probe.ok, false)
  assert.equal(probe.reasonCode, 'worker-tools-missing')
})

test('auxiliary link and lexicon tools alone do not prove the worker can write memory', () => {
  // 判据只看 CORE_WRITE_TOOLS：link / link_suggest / lexicon_propose 是辅助面，
  // 一份只列它们、没有 remember/update 的名单仍然是"不能写记忆"，不能据此 fork。
  const events = [{
    seq: 0,
    type: 'request/header',
    data: { header: { config: { provider: 'p', model: 'm' }, tools: [
      { name: 'memu_private_link' },
      { name: 'memu_private_link_suggest' },
      { name: 'memu_lexicon_propose' },
      { name: 'memu_lexicon_search' },
    ] } },
  }]
  const probe = probeToolSurface({ ctx: null, sessionId: 's', events })
  assert.equal(probe.ok, false)
  assert.equal(probe.reasonCode, 'worker-tools-missing')
  assert.equal(probe.hasWrite, false)
})

test('the brief teaches direct writes with the injected catalog and the receipt buckets', () => {
  const brief = buildWorkerBrief({
    snapshot: { fromSeq: 0, throughSeq: 5, eventCount: 6, hash: 'brief01' },
    probe: { tools: ['memu_private_remember', 'memu_private_remember_batch', 'memu_private_update', 'memu_private_link', 'memu_private_link_suggest'] },
    contract: 'BRIEF-CONTRACT',
  })
  assert.match(brief, /memu_private_remember_batch\(\{items:\[\.\.\.\]\}\)/, 'the batch call shape is spelled out')
  assert.match(brief, /目录和召回命中已经给出/, 'catalog and local recall replace the read round')
  assert.match(brief, /不要再检索/, 'the worker must not open a list/recall round')
  assert.match(brief, /总数仍不超过 8 条/)
  assert.doesNotMatch(brief, /heldIds/, 'the auto receipt owns the id buckets')
  assert.match(brief, /memu_private_link_suggest/, 'the brief teaches link adjudication with trigger timing')
  assert.doesNotMatch(brief, /memu_private_recall|memu_private_list/)
  assert.doesNotMatch(brief, /memu_lexicon|term 是索引键|sensitive trigger/)
  assert.match(brief, /tools-unavailable/, 'the tools-unavailable contract survives')
  assert.match(brief, /没有回执视为本次整理失败/, 'the receipt requirement survives when auto receipt is off')
  assert.match(brief, /BRIEF-CONTRACT/)
})

test('a PTC-only turn is not a refusal: the probe reports ptc and the SDK surface is checked at fork time', () => {
  // PTC 模式下 header 只列 transport（这里 ptc_exec，宿主实现为
  // run_code），其余工具走 run_code 程序里的 SDK 绑定 —— header 名单不承载"能不能写"，
  // 不再产生 worker-tools-ptc-only 拒绝；fork 后由 attachWorkerTools 挂载读写工具。
  const events = [
    { seq: 0, type: 'request/header', data: { header: { config: { provider: 'p', model: 'm' }, tools: [{ name: 'ptc_exec' }] } } },
    { seq: 1, type: 'tool/ptc-dispatch', data: { name: 'ptc_exec' } },
  ]
  const probe = probeToolSurface({ ctx: null, sessionId: 's', events })
  assert.equal(probe.ok, true, 'a PTC surface can never disprove write ability')
  assert.equal(probe.source, 'ptc-header')
  assert.equal(probe.ptcObserved, true)
  assert.equal(probe.hasWrite, null)
})

test('a run_code header alone (no dispatch events yet) is still recognized as PTC', () => {
  // 新 PTC 会话一次 run_code 都没跑过时也要认得出来：run_code 出现在名单里就是证据。
  const events = [{ seq: 0, type: 'request/header', data: { header: { config: { provider: 'p', model: 'm' }, tools: [{ name: 'run_code' }] } } }]
  const probe = probeToolSurface({ ctx: null, sessionId: 's', events })
  assert.equal(probe.ok, true)
  assert.equal(probe.source, 'ptc-header')
  assert.equal(probe.ptcObserved, true)
})

test('a mixed surface (run_code beside native memu_*) proves write ability and keeps the PTC shape', () => {
  // 混合面：PTC transport 与原生 memu_* 同时出现在 header 名单（preset 部分列出本插件、
  // 或 PTC 与原生工具共存的会话）。probe 既不能当纯 PTC（hasWrite:null 会丢掉"名单里
  // 明摆着有写工具"的证据），也不能当普通名单（ptcObserved:false 会丢掉 PTC transport）。
  // hasWrite:true + ptcObserved:true 是钉住的口径；任务书（buildWorkerBrief）在混合面下
  // 既要列原生名单、又要带 run_code 的 SDK 调用形态——两种 transport 都覆盖。
  const events = [{
    seq: 0,
    type: 'request/header',
    data: { header: { config: { provider: 'p', model: 'm' }, tools: [{ name: 'run_code' }, ...MEMU_TOOLS] } },
  }]
  const probe = probeToolSurface({ ctx: null, sessionId: 's', events })
  assert.equal(probe.ok, true)
  assert.equal(probe.hasWrite, true, 'a native write tool in the list still proves write ability')
  assert.equal(probe.ptcObserved, true, 'run_code in the list is PTC evidence even beside native tools')
  assert.equal(probe.source, 'header-event')
  const brief = buildWorkerBrief({
    snapshot: { fromSeq: 0, throughSeq: 5, eventCount: 6, hash: 'mix001' },
    probe,
    contract: 'MIXED-CONTRACT',
  })
  assert.match(brief, /memu_private_remember, memu_private_update/, 'the brief lists the allowed native names')
  assert.match(brief, /await tools\.memu_private_remember/, 'the brief keeps the PTC SDK invocation shape on a mixed surface')
  assert.match(brief, /MIXED-CONTRACT/)
})

test('a missing tool list is unknown, not a refusal', () => {
  const probe = probeToolSurface({ ctx: null, sessionId: 's', events: [{ seq: 0, type: 'request/header', data: { header: { config: {} } } }] })
  assert.equal(probe.ok, true)
  assert.equal(probe.source, 'unknown-tools')
  assert.equal(probe.tools, null)
  assert.equal(probeToolSurface({ ctx: null, sessionId: 's', events: [] }).source, 'unknown')
})

test('the live request header wins over an older logged one', () => {
  const ctx = {
    get: (name) => (name === 'agents' ? { get: () => ({ session: { requestHeader: () => ({ config: {}, tools: MEMU_TOOLS }) } }) } : undefined),
  }
  const events = [{ seq: 9, type: 'request/header', data: { header: { config: {}, tools: [{ name: 'read' }] } } }]
  const probe = probeToolSurface({ ctx, sessionId: 'live', events })
  assert.equal(probe.ok, true)
  assert.equal(probe.source, 'live-header')
})

test('lastHeaderTools folds to the latest header only', () => {
  const events = [
    { seq: 0, type: 'request/header', data: { header: { tools: [{ name: 'old' }] } } },
    { seq: 1, type: 'request/header', data: { header: { tools: MEMU_TOOLS } } },
  ]
  const folded = lastHeaderTools(events)
  assert.equal(folded.found, true)
  assert.ok(folded.tools.includes('memu_private_remember'))
  assert.equal(folded.tools.includes('old'), false)
})

test('the worker brief carries the range, the tools and the receipt contract', () => {
  const brief = buildWorkerBrief({
    snapshot: { fromSeq: 0, throughSeq: 41, eventCount: 42, hash: 'abc123' },
    probe: { tools: ['memu_private_remember', 'memu_private_recall'] },
    contract: 'RECEIPT-CONTRACT-MARKER',
    reason: 'manual',
    jobId: 'cons-1',
  })
  assert.match(brief, /不是这场对话里的角色/)
  assert.match(brief, /第 0 到第 41 条事件/)
  assert.match(brief, /快照 abc123/)
  assert.match(brief, /memu_private_remember/)
  assert.match(brief, /不写全局记忆/)
  assert.match(brief, /RECEIPT-CONTRACT-MARKER/)
  assert.match(brief, /手动/)
  assert.match(brief, /tools-unavailable/)
})

test('the worker brief renders the must-cover checklist with seq ranges', () => {
  const brief = buildWorkerBrief({
    snapshot: { fromSeq: 998, throughSeq: 1211, eventCount: 214, hash: 'opt6' },
    probe: { tools: ['memu_private_remember'] },
    contract: '',
    mustCover: [
      { fromSeq: 1080, throughSeq: 1085, tag: '人物/关系', text: '说好周末拿给阿兰换伞骨' },
      { fromSeq: 1152, throughSeq: 1157, tag: '人物/关系', text: '普法折页，小圆负责入口登记' },
      { fromSeq: 0, throughSeq: 0, tag: '事实', text: '父亲不吃芹菜', carried: true, observedAt: '2026-05-17T12:00:00+08:00' },
    ],
  })
  assert.match(brief, /本窗必写候选/)
  assert.match(brief, /第 1080–1085 条 · 人物\/关系/)
  assert.match(brief, /阿兰/)
  assert.match(brief, /小圆负责入口登记/)
  assert.match(brief, /顺延 · 事件时间 2026-05-17/)
  assert.match(brief, /来自之前窗口/)
})
// header.agentPreset 是创建事实且被宿主 deep-freeze；后续选择记录在
// agent-preset/selected 事件中，不修改 header。宿主 agentPreset 投影是
// init=header、apply=最后一条 selected 覆盖（dsh-agent-preset-registry/session）。
// 整理 fork 应使用该投影，以继承实际运行的预设。
test('the snapshot reports the preset the session actually runs, not the one it was created with', async () => {
  const pick = { seq: 0, type: 'agent-preset/selected', data: { agentPreset: 'custom-preset' } }
  const events = [pick, ...turn(1, 1).map((event) => ({ ...event, seq: event.seq + 1 }))]
  const ctx = leaseHost({ events })
  const captured = await captureSessionSnapshot(ctx, 'sess-preset-selected')
  assert.equal(captured.ok, true)
  assert.equal(captured.header.agentPreset, 'standard', 'the header stays the creation fact, untouched')
  assert.equal(captured.agentPreset, 'custom-preset', 'consolidation must follow the selection event')
  assert.equal(captured.snapshot.agentPreset, 'custom-preset', 'and the snapshot records what actually ran')
  assert.equal(captured.snapshot.createdWithPreset, 'standard', 'while still keeping the creation fact visible')
})

test('a later selection wins, and a session that never selected keeps its header preset', async () => {
  const twice = [
    { seq: 0, type: 'agent-preset/selected', data: { agentPreset: 'standard' } },
    { seq: 1, type: 'agent-preset/selected', data: { agentPreset: 'custom-preset' } },
    ...turn(1, 1).map((event) => ({ ...event, seq: event.seq + 2 })),
  ]
  const picked = await captureSessionSnapshot(leaseHost({ events: twice }), 'sess-preset-last')
  assert.equal(picked.agentPreset, 'custom-preset', 'the last selection is the one in force')

  const plain = await captureSessionSnapshot(leaseHost({ events: turn(1, 1) }), 'sess-preset-none')
  assert.equal(plain.agentPreset, 'standard', 'no selection event means the header preset still stands')
})

// 宿主允许把预设选成 null（投影里 null 是合法值）。这时**不能**把「明确选了空」
// 当成「没有值」再回退到 header。
test('stored-log configuration follows all read events while an open step stays outside evidence', async () => {
  for (const selected of [null, 'new-preset']) {
    const events = [
      ...turn(1, 1),
      { seq: 6, type: 'turn/start', data: { turn: 2 } },
      { seq: 7, type: 'step/start', data: { turn: 2, step: 1 } },
      { seq: 8, type: 'agent-preset/selected', data: { agentPreset: selected } },
    ]
    const ctx = { get: name => name === 'sessionQuery'
      ? { readSession: async () => ({ events, session: { agentPreset: 'old' } }) } : undefined }
    const captured = await captureSessionSnapshot(ctx, 'stored-config')
    assert.equal(captured.ok, true)
    assert.equal(captured.agentPreset, selected)
    assert.equal(captured.snapshot.agentPreset, selected)
    assert.equal(captured.snapshot.throughSeq, 5)
    assert.equal(captured.events.length, 6)
    assert.equal(captured.snapshot.hash, snapshotHash(events.slice(0, 6), 0, 5))
  }
})

test('an explicit null selection is not silently replaced by the header preset', async () => {
  const cleared = {
    seq: 0, type: 'agent-preset/selected', data: { agentPreset: null },
    source: null,
  }
  // header 是 standard，事件明确把预设置空 → 以事件为准。
  const events = [cleared, ...turn(1, 1).map((event) => ({ ...event, seq: event.seq + 1 }))]
  const captured = await captureSessionSnapshot(leaseHost({ events }), 'sess-preset-cleared')
  assert.equal(captured.agentPreset, null, 'the cleared selection wins over the creation fact')
  assert.equal(captured.snapshot.createdWithPreset, 'standard', 'the creation fact is still visible for diagnosis')
})
