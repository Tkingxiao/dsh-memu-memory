import test from 'node:test'
import assert from 'node:assert/strict'
import { createConsolidationRunService, CONSOLIDATION_LEASE_GRACE_MS } from '../lib/application/consolidation-run-service.js'

function fixture(overrides = {}) {
  const calls = []
  const bindings = new Map([['s1', { lastSleepSeq: 10 }]])
  const diagnostics = []
  const warnings = []
  const deps = {
    beginJob: (args) => { calls.push(['beginJob', args]); return { ok: true, job: { jobId: args.jobId, leaseUntil: 1000 } } },
    completeJob: (args) => { calls.push(['completeJob', args]); return { advanced: true, checked: { throughSeq: args.snapshot.throughSeq } } },
    failJob: (args) => { calls.push(['failJob', args]); return { pending: true } },
    deferJob: (args) => { calls.push(['deferJob', args]); return { deferred: true } },
    releaseEntityReviewJob: (args) => { calls.push(['releaseEntityReviewJob', args]); return true },
    recoverStaleJobs: () => { calls.push(['recoverStaleJobs']); return [] },
    recordOperation: (args) => { calls.push(['recordOperation', args]); return args },
    skipRange: (args) => { calls.push(['skipRange', args]); return { advanced: true } },
    getSessionBinding: (sessionId) => bindings.get(sessionId),
    setSessionBinding: (sessionId, patch) => { calls.push(['setSessionBinding', sessionId, patch]); const next = { ...(bindings.get(sessionId) || {}), ...patch }; bindings.set(sessionId, next); return next },
    clearConsolidationPause: (...args) => { calls.push(['clearConsolidationPause', ...args]) },
    recordEpochProgress: (...args) => { calls.push(['recordEpochProgress', ...args]); return { timeouts: 0 } },
    planCarryCandidates: (...args) => { calls.push(['planCarryCandidates', ...args]); return { deferred: [], expired: [] } },
    setCarryCandidates: (sessionId, rows) => { calls.push(['setCarryCandidates', sessionId, rows]) },
    autoLinkPrivateMemories: async (args) => { calls.push(['autoLinkPrivateMemories', args]) },
    recordDiagnostic: (args) => { diagnostics.push(args); calls.push(['recordDiagnostic', args]) },
    warn: (...args) => { warnings.push(args.join(' ')); calls.push(['warn', ...args]) },
    carryMaxWindows: 2,
  }
  for (const [key, value] of Object.entries(overrides || {})) deps[key] = value
  return { calls, bindings, diagnostics, warnings, service: createConsolidationRunService(deps) }
}

const snapshot = { fromSeq: 1, throughSeq: 20, eventCount: 20, hash: 'snap-hash' }
const decision = {
  advance: true,
  status: 'completed',
  outcome: 'created',
  reasonCode: null,
  retryable: false,
  covered: { fromSeq: 1, throughSeq: 20 },
  counted: { created: 1 },
  receipt: { status: 'ok', outcome: 'created', reasonCode: null },
  createdIds: ['m1'],
  updatedIds: ['m2'],
  heldIds: ['m3'],
}

test('createConsolidationRunService requires explicit dependencies', () => {
  assert.throws(() => createConsolidationRunService({}), /requires beginJob/)
})

test('lease duration follows the execution budget plus 90s grace', () => {
  const { service } = fixture()
  assert.equal(CONSOLIDATION_LEASE_GRACE_MS, 90_000)
  assert.equal(service.leaseMsForBudget(600_000), 690_000)
  assert.equal(service.leaseMsForBudget(5_000), 95_000)
  assert.throws(() => service.leaseMsForBudget(0), /positive budget/)
})

test('beginLease claims with budget+grace and maps every conflict to stable results', async () => {
  const ok = fixture()
  const claimed = await ok.service.beginLease({
    sessionId: 's1', jobId: 'j1', snapshot, binding: { libraryId: 'lib' },
    budgetMs: 600_000, kind: 'consolidate', expectedExternalFoldVersion: 2, now: 1234,
  })
  assert.equal(claimed.ok, true)
  const call = ok.calls.find(([name]) => name === 'beginJob')[1]
  assert.equal(call.leaseMs, 690_000)
  assert.equal(call.expectedExternalFoldVersion, 2)
  assert.equal(call.now, 1234)

  const held = fixture({
    beginJob: () => ({ ok: false, reasonCode: 'lease-held', jobId: 'older-job', leaseUntil: 500_000 }),
  })
  const heldResult = await held.service.beginLease({
    sessionId: 's1', jobId: 'j1', snapshot, binding: {}, budgetMs: 600_000,
  })
  assert.equal(heldResult.ok, false)
  assert.equal(heldResult.reasonCode, 'lease-held')
  assert.equal(heldResult.running, true)
  assert.match(heldResult.error, /older-job/)
  assert.match(heldResult.error, /lease self-heals/)

  const changed = fixture({ beginJob: () => ({ ok: false, reasonCode: 'external-fold-changed' }) })
  assert.equal((await changed.service.beginLease({
    sessionId: 's1', jobId: 'j1', snapshot, binding: {}, budgetMs: 1,
  })).reasonCode, 'external-fold-changed')

  const unavailable = fixture({ beginJob: () => { throw new Error('disk read failed') } })
  const unavailableResult = await unavailable.service.beginLease({
    sessionId: 's1', jobId: 'j1', snapshot, binding: {}, budgetMs: 1,
  })
  assert.equal(unavailableResult.reasonCode, 'ledger-unavailable')
  assert.equal(unavailableResult.retryable, true)
  assert.match(unavailable.warnings[0], /disk read failed/)
})

test('advanceCursor is monotonic and skipWindow advances the verified terminal range', async () => {
  const { service, calls, bindings } = fixture()
  assert.equal(service.advanceCursor('s1', 4, { lastSleepError: null }), 10)
  assert.equal(bindings.get('s1').lastSleepSeq, 10, 'a tail recheck cannot move the cursor backwards')
  assert.equal(service.advanceCursor('s1', 25, { sleepAttempts: 0 }), 25)
  assert.equal(bindings.get('s1').sleepAttempts, 0)
  assert.equal(service.advanceCursor('s1', Number.NaN), null)

  await service.skipWindow({ sessionId: 's2', snapshot, reasonCode: 'small-talk' })
  assert.ok(calls.some(([name, args]) => name === 'skipRange'
    && args.sessionId === 's2' && args.reasonCode === 'small-talk'))
  assert.equal(bindings.get('s2').lastSleepSeq, 20)
})

test('failure, deferral and entity-review release never advance the sleep cursor', async () => {
  const { service, calls, bindings } = fixture()
  await service.failLease({ sessionId: 's1', jobId: 'j1', reasonCode: 'fork-turn-failed', retryable: true })
  assert.equal(bindings.get('s1').lastSleepSeq, 10)
  const failed = calls.find(([name]) => name === 'failJob')[1]
  assert.equal(failed.reasonCode, 'fork-turn-failed')
  assert.equal(failed.retryable, true)

  const deferred = service.deferWindow({
    sessionId: 's1', jobId: 'j2', snapshot,
    decision: { reasonCode: 'window-deferred', error: 'retry later' },
  })
  assert.equal(deferred.deferred, true)
  assert.equal(deferred.retryable, true)
  assert.equal(deferred.reasonCode, 'window-deferred')
  assert.equal(calls.find(([name]) => name === 'deferJob')[1].error, 'retry later')
  assert.equal(bindings.get('s1').lastSleepSeq, 10)

  await service.releaseEntityReviewLease({ sessionId: 's1', jobId: 'j3' })
  assert.ok(calls.some(([name, args]) => name === 'releaseEntityReviewJob' && args.jobId === 'j3'))
  assert.equal(bindings.get('s1').lastSleepSeq, 10)
})

test('a non-advanced completion performs no cursor, pause, epoch or follow-up side effects', async () => {
  const { service, calls, bindings } = fixture({
    completeJob: (args) => { calls.push(['completeJob', args]); return { advanced: false, reasonCode: 'stale-job' } },
  })
  const result = await service.settleReceipt({
    sessionId: 's1', jobId: 'j1', snapshot, operationKey: 'op', decision,
    route: {}, accounting: { measurement: { logicalToolCalls: 1, toolEvents: 0 } },
    workerMode: true, mustCover: [], binding: {}, index: { entries: {} },
  })
  assert.equal(result.advanced, false)
  assert.equal(bindings.get('s1').lastSleepSeq, 10)
  assert.equal(calls.some(([name]) => ['setSessionBinding', 'clearConsolidationPause', 'recordEpochProgress', 'setCarryCandidates', 'recordOperation', 'autoLinkPrivateMemories'].includes(name)), false)
})

test('verified settlement advances cursor, clears failure state and records covered ids', async () => {
  const { service, calls, bindings } = fixture()
  const result = await service.settleReceipt({
    sessionId: 's1', jobId: 'j1', snapshot, operationKey: 'op-key', decision,
    route: { key: 'route' }, accounting: { measurement: { logicalToolCalls: 1, toolEvents: 2 } },
    workerMode: true, mustCover: [{ id: 'm2' }], binding: { libraryId: 'lib' }, index: { entries: {} },
    now: 1,
  })
  assert.equal(result.advanced, true)
  assert.equal(result.completion.advanced, true)
  const binding = bindings.get('s1')
  assert.equal(binding.lastSleepSeq, 20)
  assert.equal(binding.lastSleepError, null)
  assert.equal(binding.sleepAttempts, 0)
  assert.equal(binding.sleepRetryAt, null)
  assert.equal(binding.consolidationPending, null)
  assert.equal(binding.consolidationSingleOnly, false)
  assert.ok(calls.some(([name, sessionId, ...rest]) => name === 'clearConsolidationPause' && sessionId === 's1'))
  assert.ok(calls.some(([name, target, progress]) => name === 'recordEpochProgress' && target.sessionId === 's1' && progress.settled === true))
  assert.deepEqual(calls.find(([name]) => name === 'recordOperation')[1], {
    sessionId: 's1', key: 'op-key', outcome: 'completed', ids: ['m1', 'm2', 'm3'],
  })
  assert.deepEqual(calls.find(([name]) => name === 'autoLinkPrivateMemories')[1], {
    libraryId: 'lib', sessionId: 's1', ids: ['m1', 'm2'],
  })
})

test('post-settlement auto-link failure is observable but cannot fail a verified window', async () => {
  const { service, warnings } = fixture({
    autoLinkPrivateMemories: async () => { throw new Error('link index unavailable') },
  })
  const result = await service.settleReceipt({
    sessionId: 's1', jobId: 'j1', snapshot, operationKey: 'op-key', decision,
    route: {}, accounting: { measurement: { logicalToolCalls: 1, toolEvents: 0 } },
    workerMode: false, mustCover: [], binding: { libraryId: 'lib' }, index: { entries: {} },
  })
  assert.equal(result.advanced, true)
  assert.match(warnings.join('\n'), /private auto-link after consolidation skipped: link index unavailable/)
})
