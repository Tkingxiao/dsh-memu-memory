import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-coordination-'))
process.env.DSH_MEMU_MEMORY_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_HOME = home

const state = await import('../lib/state.js')
const ledger = await import('../lib/consolidation-ledger.js')
const coordination = await import('../lib/coordination-service.js')
const runtime = await import('../lib/session-coordination.js')
const { requestHistoricalConsolidation } = await import('../lib/private.js')
const { ledgerPath } = await import('../lib/consolidation-ledger.js')
const { dataDir } = await import('../lib/paths.js')

test.after(() => {
  state.flushState()
  fs.rmSync(home, { recursive: true, force: true })
})

let counter = 0
function boundSession(label) {
  const sessionId = `${label}-${++counter}`
  state.ensureSession(sessionId, { cwd: path.join(home, 'work-' + counter) })
  return sessionId
}

function ref(sessionId, id, revision = 'r1') {
  return {
    scope: 'private',
    libraryId: state.getSessionBinding(sessionId).libraryId,
    id,
    revision,
  }
}

function payload(foldedMessageIds, patch = {}) {
  return { foldedMessageIds, preservedGuide: true, preservedAnchor: true, ...patch }
}

test('sync state is read-only for an unbound session and reports verified cursor, pending work and active leases', () => {
  const missing = 'missing-' + Date.now()
  assert.deepEqual(coordination.getSessionSyncState(missing, { now: 100 }), {
    bound: false, internal: false, memoryActive: false, consolidationEligible: false,
    libraryId: null, checkedThroughSeq: null, pendingThroughSeq: null, checkedAt: null,
    consolidating: { active: false, kind: null, leaseUntil: null },
    externalFold: { active: false, leaseUntil: null, throughSeq: null },
  })
  assert.equal(fs.existsSync(ledgerPath()), false)
  assert.equal(fs.existsSync(path.join(dataDir(), 'state.json')), false)

  const sessionId = boundSession('cursor')
  const binding = state.getSessionBinding(sessionId)
  const done = ledger.skipRange({
    sessionId,
    snapshot: { fromSeq: 0, throughSeq: 10, hash: 'checked-10', eventCount: 11 },
    reasonCode: 'no-value',
  })
  assert.equal(done.advanced, true)
  ledger.noteEvidence({ sessionId, fromSeq: 11, throughSeq: 12 })
  const sync = coordination.getSessionSyncState(sessionId, { now: 100 })
  assert.equal(sync.bound, true)
  assert.equal(sync.internal, false)
  assert.equal(sync.libraryId, binding.libraryId)
  assert.equal(sync.checkedThroughSeq, 10)
  assert.equal(sync.pendingThroughSeq, 12)
  assert.equal(sync.consolidating.active, false)

  const started = ledger.beginJob({
    sessionId, jobId: 'job-sync', binding,
    snapshot: { fromSeq: 11, throughSeq: 12, hash: 'pending-12', eventCount: 2 },
    now: 100, leaseMs: 50, kind: 'entity-review',
  })
  assert.equal(started.ok, true)
  const active = coordination.getSessionSyncState(sessionId, { now: 120 })
  assert.deepEqual(active.consolidating, { active: true, kind: 'entity-review', leaseUntil: 150 })
  const expired = coordination.getSessionSyncState(sessionId, { now: 151 })
  assert.equal(expired.consolidating.active, false)
  assert.ok(ledger.sessionState(sessionId).inflight, 'a read must not recover or rewrite an expired lease')
  ledger.releaseEntityReviewJob({ sessionId, jobId: 'job-sync' })

  const claimed = runtime.claimConsolidationRun(sessionId, new AbortController(), { kind: 'consolidate', now: 200 })
  assert.equal(claimed.ok, true)
  assert.deepEqual(coordination.getSessionSyncState(sessionId, { now: 200 }).consolidating, {
    active: true, kind: 'consolidate', leaseUntil: null,
  })
  runtime.finishConsolidationRun(sessionId)
})

test('a default-off binding can fold without a cursor; enabling private memory changes eligibility without advancing it', t => {
  const previous = state.getSettings().newSessionDefault
  state.updateSettings({ newSessionDefault: 'off' })
  t.after(() => state.updateSettings({ newSessionDefault: previous }))
  const service = coordination.createCoordinationService()
  t.after(() => service.dispose())
  const sid = 'default-off'
  const cwd = path.join(home, sid)
  state.ensureSession(sid, { cwd, createLibrary: false })
  const before = structuredClone(state.getSessionBinding(sid))
  const libraries = state.listLibrariesAll().length
  const off = service.getSessionSyncState(sid)
  assert.equal(off.bound, true)
  assert.equal(off.memoryActive, false)
  assert.equal(off.consolidationEligible, false)
  assert.equal(off.libraryId, null)
  assert.equal(off.checkedThroughSeq, null)
  assert.equal(off.pendingThroughSeq, null)
  assert.deepEqual(state.getSessionBinding(sid), before)
  assert.equal(state.listLibrariesAll().length, libraries)

  const fold = service.beginExternalCompaction(sid, { throughSeq: 8 })
  assert.equal(fold.ok, true)
  assert.equal(service.getSessionSyncState(sid).externalFold.active, true)
  assert.equal(service.commitExternalCompaction(fold.token, payload([])).ok, true)
  state.setSessionBinding(sid, { useLibrary: true })
  const waiting = service.getSessionSyncState(sid)
  assert.equal(waiting.memoryActive, true)
  assert.equal(waiting.consolidationEligible, false, 'no private library has been assigned yet')
  state.ensureSession(sid, { cwd })
  const enabled = service.getSessionSyncState(sid)
  assert.ok(enabled.libraryId)
  assert.equal(enabled.memoryActive, true)
  assert.equal(enabled.consolidationEligible, true)
  assert.equal(enabled.checkedThroughSeq, null)
  assert.equal(enabled.pendingThroughSeq, null)
})

test('effective private scope, not global recall or a retained library id, controls eligibility', async () => {
  const sid = boundSession('scope-switches')
  const { libraryId, scopeKey } = state.getSessionBinding(sid)
  assert.ok(libraryId)
  state.setSessionBinding(sid, { useLibrary: true, useGlobal: true, lastSleepSeq: 0 })
  ledger.noteEvidence({ sessionId: sid, fromSeq: 1, throughSeq: 9 })
  const check = (memoryActive, consolidationEligible) => {
    const sync = coordination.getSessionSyncState(sid)
    assert.equal(sync.libraryId, libraryId)
    assert.equal(sync.memoryActive, memoryActive)
    assert.equal(sync.consolidationEligible, consolidationEligible)
    assert.equal(sync.checkedThroughSeq, 0)
    assert.equal(sync.pendingThroughSeq, 9)
  }
  check(true, true)
  state.setWorkspacePolicy(scopeKey, { useLibrary: false })
  check(true, false)
  assert.match((await requestHistoricalConsolidation({}, sid)).error, /private memory is disabled/)
  state.setWorkspacePolicy(scopeKey, { useGlobal: false })
  check(false, false)
  state.setWorkspacePolicy(scopeKey, { useLibrary: true, useGlobal: true })
  check(true, true)
  state.setSessionBinding(sid, { useLibrary: false })
  check(true, false)
  state.setSessionBinding(sid, { useGlobal: false })
  check(false, false)
})

test('turning memory off does not mask a consolidation already in flight', t => {
  const sid = boundSession('disabled-in-flight')
  const service = coordination.createCoordinationService()
  t.after(() => service.dispose())
  assert.equal(runtime.claimConsolidationRun(sid, new AbortController()).ok, true)
  t.after(() => runtime.finishConsolidationRun(sid))
  state.setSessionBinding(sid, { useLibrary: false, useGlobal: false })
  const sync = service.getSessionSyncState(sid)
  assert.equal(sync.consolidationEligible, false)
  assert.equal(sync.consolidating.active, true)
  assert.equal(service.beginExternalCompaction(sid).reasonCode, 'lease-held')
})

test('legacy sleep cursor is a fallback only when the ledger has no verified checked range', () => {
  const sessionId = boundSession('legacy-cursor')
  state.setSessionBinding(sessionId, {
    lastSleepSeq: 42,
    lastConsolidationCompletedAt: '2026-12-01T00:00:00.000Z',
  })
  const legacy = coordination.getSessionSyncState(sessionId, { now: 100 })
  assert.equal(legacy.checkedThroughSeq, 42)
  assert.equal(legacy.checkedAt, '2026-12-01T00:00:00.000Z')

  ledger.skipRange({
    sessionId,
    snapshot: { fromSeq: 0, throughSeq: 30, hash: 'verified-30', eventCount: 31 },
    reasonCode: 'no-value',
  })
  const verified = coordination.getSessionSyncState(sessionId, { now: 100 })
  assert.equal(verified.checkedThroughSeq, 30, 'a verified ledger range outranks the compatibility field')
})

test('partial notification releases only folded recall records and leaves retained occurrences, guide and anchor intact', () => {
  const sessionId = boundSession('partial-release')
  const before = state.getSessionBinding(sessionId)
  const guide = state.markInjectedRefs(sessionId, [], 1, {
    messageId: 'guide-message',
    hostTurn: 1,
    actions: { patch: { guideRulesKey: 'rules-v1', guideMessageAt: '2026-12-15T00:00:00.000Z' } },
  })
  const first = state.markInjectedRefs(sessionId, [ref(sessionId, 'memory-a'), ref(sessionId, 'memory-b')], 2, {
    messageId: 'recall-old',
    hostTurn: 2,
    actions: { anchor: true },
  })
  const second = state.markInjectedRefs(sessionId, [ref(sessionId, 'memory-b', 'r2'), ref(sessionId, 'memory-c')], 3, {
    messageId: 'recall-kept',
    hostTurn: 3,
  })
  assert.ok(guide && first && second)
  const epoch = Number(state.getSessionBinding(sessionId).injectionEpoch || 0)
  const result = coordination.notifyExternalCompaction(sessionId, payload(['recall-old'], {
    preservedGuide: true,
    preservedAnchor: false,
    foldedRange: { startSeq: 4, endSeq: 9 },
  }))
  assert.deepEqual(result, { releasedMessageIds: ['recall-old'], releasedMemoryIds: ['memory-a'] })
  const after = state.getSessionBinding(sessionId)
  assert.equal(Number(after.injectionEpoch || 0), epoch, 'partial folding must not invalidate retained injection records')
  assert.equal(after.guideRulesKey, 'rules-v1')
  assert.notEqual(after.guideLost, true)
  assert.equal(after.anchorPushed, false)
  assert.equal(after.reinjectPending, true)
  assert.ok(after.acceptedMemoryMessages.some(record => record.messageId === 'guide-message'))
  assert.ok(after.acceptedMemoryMessages.some(record => record.messageId === 'recall-kept'))
  const recent = state.recentMemoryRefs(after, 4, 10).map(item => item.id).sort()
  assert.deepEqual(recent, ['memory-b', 'memory-c'])
  assert.deepEqual(coordination.notifyExternalCompaction(sessionId, payload(['recall-old'], {
    preservedGuide: true,
    preservedAnchor: true,
  })), { releasedMessageIds: [], releasedMemoryIds: [] })
  assert.equal(state.getSessionBinding(sessionId).anchorPushed, false, 'a duplicate notification changes nothing')
})

test('folded guide and anchor can be declared missing without clearing retained recall dedupe', () => {
  const sessionId = boundSession('guide-loss')
  state.markInjectedRefs(sessionId, [], 1, {
    messageId: 'guide-only',
    hostTurn: 1,
    actions: { patch: { guideRulesKey: 'rules-v2', guideMessageAt: '2026-12-15T00:00:00.000Z' } },
  })
  state.markInjectedRefs(sessionId, [ref(sessionId, 'kept-memory')], 2, {
    messageId: 'recall-kept',
    hostTurn: 2,
  })
  const result = coordination.notifyExternalCompaction(sessionId, payload(['guide-only'], {
    preservedGuide: false,
    preservedAnchor: true,
  }))
  assert.deepEqual(result, { releasedMessageIds: ['guide-only'], releasedMemoryIds: [] })
  const binding = state.getSessionBinding(sessionId)
  assert.equal(binding.guideLost, true)
  assert.equal(binding.guideRulesKey, undefined)
  assert.equal(binding.reinjectPending, false)
  assert.ok(state.recentMemoryRefs(binding, 3, 10).some(item => item.id === 'kept-memory'))
})

test('external fold reservation excludes consolidation until commit, renewal and cancellation release it', async () => {
  let clock = Date.now()
  const service = coordination.createCoordinationService({ now: () => clock })
  const sessionId = boundSession('reservation')
  const binding = state.getSessionBinding(sessionId)
  state.markInjectedRefs(sessionId, [ref(sessionId, 'folded-memory')], 1, {
    messageId: 'folded-message',
    hostTurn: 1,
  })
  const begun = service.beginExternalCompaction(sessionId, { throughSeq: 7, leaseMs: 30_000 })
  assert.equal(begun.ok, true)
  assert.deepEqual(service.getSessionSyncState(sessionId).externalFold, {
    active: true, leaseUntil: begun.leaseUntil, throughSeq: 7,
  })
  const conflict = service.beginExternalCompaction(sessionId)
  assert.equal(conflict.reasonCode, 'external-fold-held')
  assert.equal(Object.hasOwn(conflict, 'token'), false)
  assert.equal(ledger.beginJob({
    sessionId, jobId: 'blocked-job', binding,
    snapshot: { fromSeq: 0, throughSeq: 7, hash: 'seven', eventCount: 8 },
    now: clock, leaseMs: 30_000,
  }).reasonCode, 'external-fold-held')
  const blockedRequest = await requestHistoricalConsolidation({}, sessionId)
  assert.equal(blockedRequest.reasonCode, 'external-fold-held')
  assert.equal(blockedRequest.running, true)
  const local = runtime.claimConsolidationRun(sessionId, new AbortController(), { now: clock })
  assert.equal(local.reasonCode, 'external-fold-held')

  clock += 20_000
  const renewed = service.renewExternalCompaction(begun.token, { leaseMs: 40_000 })
  assert.equal(renewed.ok, true)
  assert.equal(renewed.leaseUntil, clock + 40_000)
  const committed = service.commitExternalCompaction(begun.token, payload(['folded-message']))
  assert.equal(committed.ok, true)
  assert.deepEqual(committed.releasedMemoryIds, ['folded-memory'])
  const started = ledger.beginJob({
    sessionId, jobId: 'after-commit', binding,
    snapshot: { fromSeq: 0, throughSeq: 7, hash: 'seven', eventCount: 8 },
    now: clock, leaseMs: 30_000,
  })
  assert.equal(started.ok, true)
  ledger.failJob({ sessionId, jobId: 'after-commit', now: clock })

  const aborted = service.beginExternalCompaction(sessionId, { leaseMs: 30_000 })
  assert.equal(aborted.ok, true)
  assert.equal(service.abortExternalCompaction(aborted.token).ok, true)
  assert.equal(ledger.beginJob({
    sessionId, jobId: 'after-abort', binding,
    snapshot: { fromSeq: 0, throughSeq: 7, hash: 'seven', eventCount: 8 },
    now: clock, leaseMs: 30_000,
  }).ok, true)
  ledger.failJob({ sessionId, jobId: 'after-abort', now: clock })
  const running = runtime.claimConsolidationRun(sessionId, new AbortController(), { now: clock })
  assert.equal(running.ok, true)
  assert.equal(service.beginExternalCompaction(sessionId).reasonCode, 'lease-held')
  runtime.finishConsolidationRun(sessionId)
  service.dispose()
})

test('an expired reservation cannot commit stale recall state', () => {
  let clock = 2_000
  const service = coordination.createCoordinationService({ now: () => clock })
  const sessionId = boundSession('expired-reservation')
  state.markInjectedRefs(sessionId, [ref(sessionId, 'still-present')], 1, {
    messageId: 'still-present-message',
    hostTurn: 1,
  })
  const begun = service.beginExternalCompaction(sessionId, { leaseMs: 5_000 })
  assert.equal(begun.ok, true)
  clock += 5_001
  const stale = service.commitExternalCompaction(begun.token, payload(['still-present-message']))
  assert.equal(stale.ok, false)
  assert.equal(stale.reasonCode, 'reservation-expired')
  assert.ok(state.recentMemoryRefs(state.getSessionBinding(sessionId), 2, 10).some(item => item.id === 'still-present'))
  const repaired = service.notifyExternalCompaction(sessionId, payload(['still-present-message']))
  assert.deepEqual(repaired, { releasedMessageIds: ['still-present-message'], releasedMemoryIds: ['still-present'] })
  service.dispose()
})

test('invalid arguments return structured errors without disturbing a live reservation', () => {
  const service = coordination.createCoordinationService()
  const sessionId = boundSession('invalid-arguments')
  assert.equal(service.beginExternalCompaction(sessionId, { leaseMs: 4_999 }).reasonCode, 'invalid-argument')
  assert.equal(service.beginExternalCompaction(sessionId, { throughSeq: -1 }).reasonCode, 'invalid-argument')
  for (const throughSeq of ['', false, '7']) {
    assert.equal(service.beginExternalCompaction(sessionId, { throughSeq }).reasonCode, 'invalid-argument')
  }
  assert.equal(service.beginExternalCompaction(sessionId, { leaseMs: '30000' }).reasonCode, 'invalid-argument')
  assert.equal(service.beginExternalCompaction(sessionId, []).reasonCode, 'invalid-argument')
  const begun = service.beginExternalCompaction(sessionId, null)
  assert.equal(begun.ok, true)
  assert.equal(service.getSessionSyncState(sessionId).externalFold.throughSeq, null)
  assert.equal(service.renewExternalCompaction(begun.token, null).ok, true)
  assert.equal(service.renewExternalCompaction(begun.token, { leaseMs: 31 * 60_000 }).reasonCode, 'invalid-argument')
  assert.equal(service.renewExternalCompaction(begun.token, []).reasonCode, 'invalid-argument')
  assert.equal(service.getSessionSyncState(sessionId).externalFold.active, true)
  assert.equal(service.abortExternalCompaction(begun.token).ok, true)
  const nullRange = service.beginExternalCompaction(sessionId, { throughSeq: null })
  assert.equal(nullRange.ok, true)
  assert.equal(service.getSessionSyncState(sessionId).externalFold.throughSeq, null)
  assert.equal(service.abortExternalCompaction(nullRange.token).ok, true)
  const zeroRange = service.beginExternalCompaction(sessionId, { throughSeq: 0 })
  assert.equal(zeroRange.ok, true)
  assert.equal(service.getSessionSyncState(sessionId).externalFold.throughSeq, 0)
  assert.equal(service.abortExternalCompaction(zeroRange.token).ok, true)
  service.dispose()
})

test('strict integer parsing rejects null-like legacy fields and marks internal consolidation bindings', () => {
  const sessionId = boundSession('strict-legacy')
  state.setSessionBinding(sessionId, { lastSleepSeq: 0 })
  assert.equal(coordination.getSessionSyncState(sessionId).checkedThroughSeq, 0)
  state.setSessionBinding(sessionId, { lastSleepSeq: null })
  const normal = coordination.getSessionSyncState(sessionId)
  assert.equal(normal.checkedThroughSeq, null)
  assert.equal(normal.pendingThroughSeq, null)
  assert.equal(normal.internal, false)
  state.setSessionBinding(sessionId, { consolidationFork: true, parentSessionId: 'parent' })
  assert.equal(coordination.getSessionSyncState(sessionId).internal, true)
  assert.equal(coordination.getSessionSyncState(sessionId).consolidationEligible, false)
  ledger.beginExternalFold({ sessionId, token: 'null-range', throughSeq: false })
  assert.equal(coordination.getSessionSyncState(sessionId).externalFold.throughSeq, null)
  ledger.releaseExternalFold({ sessionId, token: 'null-range' })
})

test('an invalid commit notification keeps the reservation available for a corrected retry', () => {
  const service = coordination.createCoordinationService()
  const sessionId = boundSession('invalid-notification')
  const begun = service.beginExternalCompaction(sessionId)
  assert.equal(begun.ok, true)
  const invalid = service.commitExternalCompaction(begun.token, { foldedMessageIds: [] })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.reasonCode, 'invalid-notification')
  assert.equal(service.getSessionSyncState(sessionId).externalFold.active, true)
  const corrected = service.commitExternalCompaction(begun.token, payload([]))
  assert.equal(corrected.ok, true)
  assert.equal(corrected.leaseReleased, true)
  service.dispose()
})

test('a snapshot captured across an external fold is fenced even after the lease is released', async () => {
  const sessionId = boundSession('fold-fence')
  const binding = state.getSessionBinding(sessionId)
  const before = ledger.sessionState(sessionId).externalFoldVersion
  const reserved = ledger.beginExternalFold({ sessionId, token: 'fold-fence-token' })
  assert.equal(reserved.ok, true)
  assert.equal(ledger.sessionState(sessionId).externalFoldVersion, before + 1)
  const blocked = await requestHistoricalConsolidation({}, sessionId)
  assert.equal(blocked.reasonCode, 'external-fold-held')
  ledger.releaseExternalFold({ sessionId, token: 'fold-fence-token' })
  const stale = ledger.beginJob({
    sessionId, jobId: 'stale-snapshot', binding,
    snapshot: { fromSeq: 0, throughSeq: 3, hash: 'stale', eventCount: 4 },
    expectedExternalFoldVersion: before,
  })
  assert.equal(stale.ok, false)
  assert.equal(stale.reasonCode, 'external-fold-changed')
  const fresh = ledger.beginJob({
    sessionId, jobId: 'fresh-snapshot', binding,
    snapshot: { fromSeq: 0, throughSeq: 3, hash: 'fresh', eventCount: 4 },
    expectedExternalFoldVersion: before + 1,
  })
  assert.equal(fresh.ok, true)
  ledger.failJob({ sessionId, jobId: 'fresh-snapshot' })
})

test('a reservation cannot mutate a different scope after the binding changes', () => {
  const service = coordination.createCoordinationService()
  const sessionId = boundSession('scope-reservation')
  state.markInjectedRefs(sessionId, [ref(sessionId, 'old-scope-memory')], 1, {
    messageId: 'old-scope-message',
    hostTurn: 1,
  })
  const begun = service.beginExternalCompaction(sessionId)
  assert.equal(begun.ok, true)
  state.setSessionBinding(sessionId, { memoryContext: { channelId: 'replacement-scope' } })
  const changed = service.commitExternalCompaction(begun.token, payload(['old-scope-message'], {
    preservedGuide: false,
    preservedAnchor: false,
  }))
  assert.equal(changed.ok, false)
  assert.equal(changed.reasonCode, 'scope-changed')
  const binding = state.getSessionBinding(sessionId)
  assert.notEqual(binding.guideLost, true)
  assert.equal(binding.reinjectPending, false)
  assert.equal(ledger.sessionState(sessionId).externalFold, null)
  service.dispose()
})

test('registration exposes one no-consumer Cordis service and disposal releases its reservations', () => {
  let provided
  const off = coordination.registerCoordinationService({
    provide(name, value) { provided = { name, value } },
  })
  assert.equal(provided.name, coordination.COORDINATION_SERVICE)
  assert.equal(provided.value.protocol, coordination.COORDINATION_PROTOCOL)
  assert.equal(provided.value.version, coordination.COORDINATION_VERSION)
  const sessionId = boundSession('registered')
  const begun = provided.value.beginExternalCompaction(sessionId, { leaseMs: 5_000 })
  assert.equal(begun.ok, true)
  off()
  assert.equal(ledger.sessionState(sessionId).externalFold, null)
})
