import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createWorkerEpochService,
  WORKER_EPOCH_USAGE_FIELDS,
} from '../lib/application/worker-epoch-service.js'

const WORKER_ID = 'worker-fail'
const PARENT_ID = 'parent-fail'

function fixture({ events = [], failAt = null } = {}) {
  const bindings = new Map()
  const activity = []
  const warnings = []
  const cancellations = []
  const dependencies = {
    getSessionBinding(sessionId) {
      events.push('get-binding:' + sessionId)
      if (failAt === 'binding-lookup' && sessionId === WORKER_ID) throw new Error('binding lookup failed')
      if (failAt === 'parent-lookup' && sessionId === PARENT_ID) throw new Error('parent lookup failed')
      return bindings.get(sessionId) || null
    },
    setSessionBinding(sessionId, patch) {
      events.push('set-binding:' + sessionId)
      if (failAt === 'parent-clear' && patch?.workerEpoch === null) throw new Error('parent clear failed')
      const next = { ...(bindings.get(sessionId) || {}), ...patch }
      bindings.set(sessionId, next)
      return next
    },
    deleteSessionBinding(sessionId) {
      events.push('delete-binding:' + sessionId)
      if (failAt === 'delete-binding') throw new Error('child delete failed')
      return bindings.delete(sessionId)
    },
    recordActivity(entry) {
      events.push('activity')
      activity.push(entry)
      if (failAt === 'activity') throw new Error('activity failed')
    },
    getAgents(ctx) {
      events.push('get-agents')
      if (failAt === 'get-agents') throw new Error('host lookup failed')
      return ctx?.get?.('agents') || null
    },
    warn(...parts) {
      warnings.push(parts.join(' '))
      events.push('warn')
    },
    workerOutputFactor(domain) {
      return { domain, factor: 3, samples: 0, window:16, source: 'default', reasoning: 'unverified' }
    },
    observeWorkerOutputFactor(domain, inputChars, outputChars) {
      events.push('observe-factor:' + [domain, inputChars, outputChars].join(':'))
    },
    cancelAgent(agent, reason) {
      events.push('cancel')
      if (failAt === 'cancel') throw new Error('cancel failed')
      cancellations.push({ agent, reason })
      if (typeof agent?.cancel === 'function') {
        agent.cancel({ kind: 'hook', reason })
        return true
      }
      return false
    },
    retireIdleWaitMs: 25,
  }
  return {
    bindings,
    events,
    activity,
    warnings,
    cancellations,
    service: createWorkerEpochService(dependencies),
  }
}

function retirementFixture(failAt = null) {
  const events = []
  const current = fixture({ events, failAt })
  const parentEpoch = {
    forkSessionId: WORKER_ID,
    index: 3,
    chars: 410,
    windows: 5,
    parentSession: PARENT_ID,
  }
  const workerEpoch = { ...parentEpoch, libraryId: 'library-1' }
  current.bindings.set(PARENT_ID, { workerEpoch: parentEpoch, preserved: 'parent-state' })
  current.bindings.set(WORKER_ID, { workerEpoch, parentSessionId: PARENT_ID, libraryId: 'library-1' })

  const agent = {
    cancel(cause) {
      events.push('agent-cancel:' + cause.kind + ':' + cause.reason)
    },
    async whenIdle() {
      events.push('idle')
    },
    async dispose() {
      events.push('agent-dispose')
      if (failAt === 'agent-dispose') throw new Error('agent dispose failed')
    },
  }
  const agents = {
    get(sessionId) {
      events.push('agent-get:' + sessionId)
      if (failAt === 'agent-get') throw new Error('agent lookup failed')
      return { agent }
    },
  }
  const ctx = {
    get(serviceName) {
      events.push('ctx-get:' + serviceName)
      return serviceName === 'agents' ? agents : null
    },
  }
  const disposables = {
    abort: {
      abort() {
        events.push('abort')
        if (failAt === 'abort') throw new Error('abort failed')
      },
    },
    restriction: {
      dispose() {
        events.push('restriction-dispose')
        if (failAt === 'restriction-dispose') throw new Error('restriction dispose failed')
      },
    },
    tools: {
      dispose() {
        events.push('tools-dispose')
        if (failAt === 'tools-dispose') throw new Error('tools dispose failed')
      },
    },
  }
  current.service.setDisposables(WORKER_ID, disposables)
  return { ...current, agent, ctx, disposables }
}

test('createWorkerEpochService requires explicit state, activity, host and output-factor dependencies', () => {
  assert.throws(() => createWorkerEpochService(), /requires getSessionBinding/)
})

test('recordEpochProgress accumulates counters, tracks timeouts and syncs the child binding', () => {
  const current = fixture()
  const forkId = 'worker-progress'
  const sessionId = 'session-progress'
  const epoch = {
    forkSessionId: forkId,
    index: 1,
    chars: 5,
    windows: 1,
    timeouts: 1,
    rememberedCounter: 9,
    parentSession: sessionId,
    lastIdleAt: null,
  }
  current.bindings.set(sessionId, { workerEpoch: epoch, unrelated: 'keep' })
  current.bindings.set(forkId, { workerEpoch: { ...epoch } })

  let next = current.service.recordEpochProgress(
    { sessionId, workerEpoch: { forkSessionId: forkId, chars: 0 } },
    { incrementChars: 30, workerOutputChars: 12, idleAt: 1_700_000_000_000 },
  )
  assert.equal(next.chars, 47)
  assert.equal(next.windows, 2)
  assert.equal(next.timeouts, 1)
  assert.equal(next.rememberedCounter, 9)
  assert.equal(next.lastIdleAt, new Date(1_700_000_000_000).toISOString())
  assert.equal(current.bindings.get(forkId).workerEpoch.chars, 47)
  assert.equal(current.bindings.get(sessionId).unrelated, 'keep')

  next = current.service.recordEpochProgress({ sessionId }, { timeout: true, progress: false })
  assert.equal(next.timeouts, 2)
  assert.equal(next.windows, 2, 'flag-only calls do not double-count the window')

  next = current.service.recordEpochProgress({ sessionId }, { settled: true, progress: false })
  assert.equal(next.timeouts, 0)
})

test('recordEpochProgress keeps a failed measurement from certifying version 2', () => {
  const current = fixture()
  const forkId = 'worker-measurement'
  const sessionId = 'session-measurement'
  const usage = Object.fromEntries(WORKER_EPOCH_USAGE_FIELDS.map(key => [key, null]))
  const epoch = {
    forkSessionId: forkId,
    chars: 10,
    windows: 1,
    timeouts: 0,
    estimatedTokens: 8,
    measurementVersion: 2,
    outputFactorDomain: 'coding',
    usage,
    parentSession: sessionId,
  }
  current.bindings.set(sessionId, { workerEpoch: epoch })
  current.bindings.set(forkId, { workerEpoch: { ...epoch } })

  const failed = current.service.recordEpochProgress(
    { sessionId },
    {
      measurement: {
        serializationErrors: 1,
        dispatched: { inputChars: 6, estimatedTokens: 3 },
        observed: {
          outputTextChars: 4,
          toolArgumentsChars: 1,
          toolResultsChars: 1,
          estimatedTokens: 2,
        },
        usage: {
          inputTokens: 7,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          outputTokens: 2,
          reasoningTokens: null,
        },
        lastEventSeq: 17,
      },
    },
  )

  assert.equal(failed.chars, 22)
  assert.equal(failed.windows, 2)
  assert.equal(failed.measurementVersion, null)
  assert.equal(failed.estimatedTokens, 13, 'serialization failure does not change token accumulation')
  assert.equal(failed.outputFactorPending, null)
  assert.equal(failed.lastEventSeq, 17)
  assert.equal(current.bindings.get(forkId).workerEpoch.measurementVersion, null)
})

test('recordEpochProgress re-reads the live epoch so a concurrent patch is not overwritten', () => {
  const current = fixture()
  const forkId = 'worker-concurrent'
  const sessionId = 'session-concurrent'
  const staleEpoch = { forkSessionId: forkId, chars: 0, windows: 0, concurrentPatch: false }
  const liveEpoch = {
    forkSessionId: forkId,
    chars: 50,
    windows: 2,
    concurrentPatch: true,
    lastEventSeq: 99,
  }
  const pending = { id: 'pending-before-progress' }
  current.bindings.set(sessionId, {
    workerEpoch: liveEpoch,
    consolidationPending: pending,
    concurrentBindingPatch: 'preserve-me',
  })
  current.bindings.set(forkId, { workerEpoch: { ...liveEpoch } })

  const next = current.service.recordEpochProgress(
    { sessionId, workerEpoch: staleEpoch },
    { incrementChars: 7, workerOutputChars: 3, now: 1_700_000_000_000 },
  )

  assert.equal(next.chars, 60)
  assert.equal(next.windows, 3)
  assert.equal(next.concurrentPatch, true)
  assert.equal(next.lastEventSeq, 99)
  const parent = current.bindings.get(sessionId)
  assert.equal(parent.consolidationPending, pending)
  assert.equal(parent.concurrentBindingPatch, 'preserve-me')
  assert.equal(current.bindings.get(forkId).workerEpoch.concurrentPatch, true)
})

test('retireWorker follows the full cleanup order and clears both bindings', async () => {
  const current = retirementFixture()
  const result = await current.service.retireWorker(
    current.ctx,
    WORKER_ID,
    'window-limit',
    { handoff: true, idleWaitMs: 200, now: 1_700_000_000_000 },
  )

  assert.equal(result.ok, true)
  assert.equal(result.hadHandle, true)
  assert.equal(result.handoff, true)
  assert.deepEqual(current.events, [
    'get-agents',
    'ctx-get:agents',
    'get-binding:' + WORKER_ID,
    'agent-get:' + WORKER_ID,
    'cancel',
    'agent-cancel:hook:window-limit',
    'abort',
    'idle',
    'restriction-dispose',
    'tools-dispose',
    'agent-dispose',
    'delete-binding:' + WORKER_ID,
    'get-binding:' + PARENT_ID,
    'set-binding:' + PARENT_ID,
    'activity',
  ])
  assert.equal(current.service.disposablesOf(WORKER_ID), null)
  assert.equal(current.bindings.has(WORKER_ID), false)
  const parent = current.bindings.get(PARENT_ID)
  assert.equal(parent.workerEpoch, null)
  assert.equal(parent.preserved, 'parent-state')
  assert.equal(current.activity.length, 1)
  assert.match(current.activity[0].message, /window-limit/)
  assert.match(current.activity[0].message, /交接/)
  assert.match(current.activity[0].message, /5 窗 \/ 410 字符/)
})

test('retireWorker swallows each cleanup-stage failure and still reaches activity logging', async () => {
  const failures = [
    'get-agents',
    'binding-lookup',
    'cancel',
    'abort',
    'agent-get',
    'restriction-dispose',
    'tools-dispose',
    'agent-dispose',
    'delete-binding',
    'parent-lookup',
    'parent-clear',
    'activity',
  ]
  for (const failAt of failures) {
    const current = retirementFixture(failAt)
    const result = await current.service.retireWorker(
      current.ctx,
      WORKER_ID,
      'failure',
      { handoff: false, idleWaitMs: 1 },
    )
    assert.equal(result.ok, true, failAt + ' must not reject retirement')
    for (const event of ['abort', 'restriction-dispose', 'tools-dispose', 'delete-binding:' + WORKER_ID, 'activity']) {
      assert.ok(current.events.includes(event), failAt + ' must not skip ' + event)
    }
    assert.equal(current.events[current.events.length - 1], 'activity', failAt + ' must reach the final step')
  }
})

test('disposables are isolated by worker epoch and retirement removes only its own entry', async () => {
  const current = fixture()
  const firstId = 'worker-first'
  const secondId = 'worker-second'
  const first = { token: 'first' }
  const second = { token: 'second' }
  current.service.setDisposables(firstId, first)
  current.service.setDisposables(secondId, second)
  assert.equal(current.service.disposablesOf(firstId), first)
  assert.equal(current.service.disposablesOf(secondId), second)

  current.bindings.set('parent-first', {
    workerEpoch: { forkSessionId: firstId, parentSession: 'parent-first' },
  })
  current.bindings.set('parent-second', {
    workerEpoch: { forkSessionId: secondId, parentSession: 'parent-second' },
  })
  current.bindings.set(firstId, {
    workerEpoch: { forkSessionId: firstId, parentSession: 'parent-first' },
  })
  current.bindings.set(secondId, {
    workerEpoch: { forkSessionId: secondId, parentSession: 'parent-second' },
  })
  await current.service.retireWorker(
    { get: () => null },
    firstId,
    'window-limit',
    { handoff: false, idleWaitMs: 0 },
  )
  assert.equal(current.service.disposablesOf(firstId), null)
  assert.equal(current.service.disposablesOf(secondId), second)
  assert.equal(current.bindings.has(firstId), false)
  assert.equal(current.bindings.has(secondId), true)
  current.service.deleteDisposables(secondId)
  assert.equal(current.service.disposablesOf(secondId), null)
})
