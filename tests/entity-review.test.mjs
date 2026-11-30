import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-entity-auto-'))
process.env.DSH_MEMU_HOME = home
const state = await import('../lib/state.js')
const graph = await import('../lib/graph.js')
const { runEntityReviewPass } = await import('../lib/entity-review.js')
const now = Date.now()
test.beforeEach(() => {
  for (const binding of state.listSessionBindings()) state.setSessionBinding(binding.sessionId, { useLibrary: false })
  state.updateSettings({ sleepConsolidation: true })
})
test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })

function fixture(sessionId, patch = {}) {
  const binding = state.ensureSession(sessionId, { cwd: path.join(home, sessionId), agentPreset: 'coding' })
  state.setSessionBinding(sessionId, { lastTurnAt: new Date(now - 3_600_000).toISOString(), ...patch })
  const source = graph.createEntity({ libraryId: binding.libraryId, name: 'Harbor Lin', kind: 'person' })
  const target = graph.createEntity({ libraryId: binding.libraryId, name: 'Harbor Lin Mian', kind: 'person' })
  state.savePrivateIndex(binding.libraryId, { entries: { 'memory-evidence': { title: 'Identity', content: 'Lin is Lin Mian.',
    status: 'active', visibility: 'shared', links: [{ to: source.id }, { to: target.id }] } } })
  return { ...binding, sessionId, source, target }
}

test('unreviewed candidates dispatch automatically to the owning session and persisted holds stop repeat calls', async () => {
  const binding = fixture('auto-owner'), calls = []
  const request = async (_ctx, sessionId, options) => {
    calls.push({ sessionId, options })
    for (const pair of options.entityReviewPairs) graph.holdEntityMergeReview({ libraryId: binding.libraryId, ...pair,
      exec: { agent: { session: { header: { id: sessionId } } } }, reason: 'Needs stronger identity evidence.', confidence: .6 })
    return { ok: true, settled: true }
  }
  const result = await runEntityReviewPass({}, { now, request })
  assert.equal(result.ran, 1)
  assert.equal(calls[0].sessionId, binding.sessionId)
  assert.equal(calls[0].options.entityReviewOnly, true)
  assert.equal(calls[0].options.trigger, 'entity-review')
  assert.equal(calls[0].options.entityReviewPairs[0].sourceId, binding.source.id)
  assert.equal(graph.suggestEntityMergeReviews({ libraryId: binding.libraryId, reviewState: 'human' }).items.length, 1)
  await runEntityReviewPass({}, { now: now + 16 * 60_000, request })
  assert.equal(calls.length, 1, 'unchanged held evidence is not sent to the model again')
  assert.equal(state.getSessionBinding(binding.sessionId).lastEntityReviewError, null)
})

test('a silent or unsuccessful model retries with persisted backoff and a redacted error', async () => {
  const binding = fixture('auto-no-progress'), calls = []
  const request = async () => { calls.push(true); return { ok: true, settled: false, error: 'API_KEY=sk-fixture-secret-key-123456' } }
  await runEntityReviewPass({}, { now, request })
  const failed = state.getSessionBinding(binding.sessionId)
  assert.equal(failed.entityReviewAttempts, 1)
  assert.match(failed.lastEntityReviewError, /REDACTED/)
  assert.ok(!failed.lastEntityReviewAt)
  await runEntityReviewPass({}, { now: now + 60_000, request })
  assert.equal(calls.length, 1)
  await runEntityReviewPass({}, { now: now + 3 * 60_000, request })
  assert.equal(calls.length, 2)
  assert.equal(graph.suggestEntityMerges({ libraryId: binding.libraryId, reviewState: 'model' }).items.length, 1)
})

test('disabled, running, recently active and archived sessions never dispatch background reviews', async () => {
  const active = fixture('auto-active', { lastTurnAt: new Date(now - 1000).toISOString() })
  const running = fixture('auto-running'), archived = fixture('auto-archived'), disabled = fixture('auto-disabled', { useLibrary: false })
  state.archiveLibrary(archived.libraryId)
  let calls = 0
  const options = { now, request: async () => { calls++; return { ok: true, settled: true } } }
  await runEntityReviewPass({ get: key => key === 'agents' ? { get: id => id === running.sessionId ? { status: 'running' } : null } : null }, options)
  assert.equal(calls, 0)
  state.updateSettings({ sleepConsolidation: false })
  assert.equal((await runEntityReviewPass({}, options)).skipped, 'disabled')
  assert.ok(active.libraryId && disabled.libraryId)
})

test('batch size and per-pass library budget bound automatic model work', async () => {
  const first = fixture('auto-budget-a'), second = fixture('auto-budget-b')
  for (let i = 0; i < 8; i++) graph.createEntity({ libraryId: first.libraryId, name: 'Harbor Lin Mian ' + i })
  const calls = []
  await runEntityReviewPass({}, { now, limit: 1, request: async (_ctx, id, options) => {
    calls.push({ id, options }); return { ok: true, settled: true }
  } })
  assert.equal(calls.length, 1)
  assert.ok(calls[0].options.entityReviewPairs.length <= 4)
  assert.ok([first.sessionId, second.sessionId].includes(calls[0].id))
})
