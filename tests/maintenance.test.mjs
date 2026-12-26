import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const homes = []
let home
const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const ledger = await import('../lib/maintenance-ledger.js')
const runner = await import('../lib/maintenance-runner.js')
const cycle = await import('../lib/cycle.js')
const activity = await import('../lib/activity-log.js')
const diagnostics = await import('../lib/diagnostics.js')
const { executeReadOnlyReview, parseMaintenanceReview } = await import('../lib/maintenance-review.js')
const { isEffortRefused, markEffortRefused } = await import('../lib/effort-policy.js')
const NOW = Date.parse('2026-11-29T08:00:00Z')
const DAY = 86_400_000
const iso = now => new Date(now).toISOString()
test.beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'memu-maintenance-test-'))
  homes.push(home)
  process.env.DSH_MEMU_MEMORY_HOME = home
  process.env.DSH_MEMU_HOME = home
  activity.resetActivityLogCache()
  diagnostics.clearDiagnostics()
  state.updateSettings({ sleepConsolidation: true, consolidationModelMode: 'inherit', consolidationReasoningEffort: 'inherit' })
})
test.after(() => { for (const dir of homes) fs.rmSync(dir, { recursive: true, force: true }) })

function library(name = 'a', extraBinding = {}) {
  const sessionId = 'session-' + name
  state.ensureSession(sessionId, { cwd: path.join(home, name), agentPreset: 'must-never-mount' })
  return { ...state.setSessionBinding(sessionId, { useLibrary: true, lastTurnAt: iso(NOW - 10 * DAY), ...extraBinding }), sessionId }
}
function put(binding, id = 'task-a', patch = {}) {
  const entry = { id, title: 'repair battery', content: 'Promised to repair battery.', status: 'active', visibility: 'shared', disclosure: 'can_tell', layer: 'long_term', context: binding.memoryContext || {}, openLoop: true, createdAt: iso(NOW - 8 * DAY), updatedAt: iso(NOW - 8 * DAY), commitment: { action: 'repair battery', due_at: '2026-11-20', status: 'open', counterparty: null, closed_by: null, evidence_seq: null }, ...patch }
  state.updatePrivateIndex(binding.libraryId, index => { index.entries[id] = entry })
  return entry
}
const eventsFor = text => [
  { seq: 0, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } },
  { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Acknowledged the battery repair update.' }] } } },
  { seq: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } },
]
function host({ transcript = eventsFor('I completed the repair battery task this morning.'), parent = { options: { provider: 'test', model: 'test' } }, answer, restrict = 'safe', archived = [], beforeReply = null, reason = 'completed', toolAttempt = false, lazyTools = false, llm = null } = {}) {
  const handlers = new Set(), records = new Map()
  const seen = { created: [], followups: [], restrictions: [], reads: [], disposed: [], parentFollowups: 0 }
  let turns = 0, lastTask = null
  const agents = {
    get(id) { return records.get(id) || (typeof parent === 'function' ? parent(id) : parent) },
    async create(spec) {
      seen.created.push(spec)
      assert.equal(spec.meta.agentPreset, '')
      assert.equal(spec.meta.parentSession, undefined)
      assert.equal(spec.seed, undefined)
      assert.equal(spec.setup, undefined)
      const session = { id: spec.sessionId }
      let restricted = false
      const tools = restrict === 'missing' ? {} : { restrict(specification) {
        seen.restrictions.push(specification)
        assert.deepEqual(specification, { allow: [] })
        if (restrict === 'throw') throw new Error('unavailable')
        restricted = restrict === 'safe'
        return restricted ? () => {} : undefined
      } }
      if (restrict === 'safe') tools.definitions = () => (toolAttempt === 'own' ? [{ name: 'extra_plugin' }] : [])
      const childContext = lazyTools ? {
        get(name) { return name === 'tools' ? tools : null },
        get tools() { throw new Error('cannot get property "tools" without inject') },
      } : { tools }
      const record = { ctx: childContext }
      records.set(spec.sessionId, record)
      return { agent: { session,
        async followup(message) {
          assert.equal(restricted, true)
          seen.followups.push(message)
          const turn = turns++
          const text = message.content[0].text
          let task = null
          try {
            const parsed = JSON.parse(text.split('\n').at(-1))
            if (parsed?.assigned) { task = parsed; lastTask = parsed }
          } catch {}
          const currentTask = task || lastTask
          await beforeReply?.(currentTask)
          const item = currentTask.assigned[0]
          const reply = answer ? await answer(currentTask, turn) : { results: [{ assignedId: item.assignedId, libraryId: item.libraryId, entryRevision: item.entryRevision, result: 'done', evidence: [{ sessionId: currentTask.sourceTranscript[0].sessionId, seq: 0, quote: 'I completed the repair battery task this morning.' }] }] }
          if (toolAttempt) for (const handler of handlers) handler(session, { type: 'tool/call' })
          const turnReason = typeof reason === 'function' ? await reason(spec) : (reason && typeof reason === 'object' ? reason : { kind: reason })
          for (const handler of handlers) {
            handler(session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: JSON.stringify(reply) }] } } })
            handler(session, { type: 'turn/end', data: { reason: turnReason } })
          }
        }, async whenIdle() {} },
        async dispose() { seen.disposed.push(spec.sessionId); records.delete(spec.sessionId) },
      }
    },
  }
  return { seen, on(name, handler) { assert.equal(name, 'session/event'); handlers.add(handler); return () => handlers.delete(handler) }, get(name) {
    if (name === 'agents') return agents
    if (name === 'llm') return llm
    if (name === 'workspaceRegistry') return { archivedSessionIds: archived }
    if (name === 'sessionQuery') return { async readSession(sessionId) { seen.reads.push(sessionId); return { events: typeof transcript === 'function' ? transcript(sessionId) : transcript, session: { cwd: home, agentPreset: 'must-never-mount' } } } }
  } }
}
function keepOpen(task) { return { results: task.assigned.map(item => ({ assignedId: item.assignedId, libraryId: item.libraryId, entryRevision: item.entryRevision, result: 'keep_open' })) } }
function rows() { return Object.values(ledger.loadMaintenanceLedger().items) }

test('maintenance review parser accepts fenced or prose-wrapped JSON and rejects non-results shapes', () => {
  const results = [{ assignedId: 'assigned', result: 'done', evidence: [{ quote: 'closing brace } inside a string' }] }]
  const text = JSON.stringify({ results })
  assert.deepEqual(parseMaintenanceReview(text), results)
  assert.deepEqual(parseMaintenanceReview('```json\n' + text + '\n```'), results)
  assert.deepEqual(parseMaintenanceReview('analysis before\n' + text + '\nanalysis after'), results)
  assert.deepEqual(parseMaintenanceReview('Here is the JSON:\n```json\n' + text + '\n```\nDone.'), results)
  assert.throws(() => parseMaintenanceReview('{"results":"nope"}'), /results\[\]/)
  assert.throws(() => parseMaintenanceReview('not json'), SyntaxError)
})

test('a review with malformed first reply retries once and succeeds without an error diagnostic', async () => {
  const binding = library('review-json-retry'); put(binding)
  let calls = 0
  const ctx = host({ answer: (task, turn) => {
    calls++
    return turn === 0 ? { message: 'I will return JSON next time' } : keepOpen(task)
  } })
  const result = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(result.reviewed, 1, JSON.stringify(result))
  assert.equal(result.failed, 0)
  assert.equal(calls, 2)
  assert.equal(ctx.seen.followups.length, 2)
  assert.equal(diagnostics.listDiagnostics({}).items.some(entry => entry.code === 'MAINTENANCE_REVIEW_FAILED'), false)
})

test('one maintenance pass reads a shared session snapshot once for several memories', async () => {
  const binding = library('shared-snapshot')
  put(binding, 'task-first')
  put(binding, 'task-second')
  const ctx = host({ answer: keepOpen })
  const result = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(result.reviewed, 2)
  assert.equal(ctx.seen.reads.filter(id => id === binding.sessionId).length, 1)
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries['task-first'].commitment.status, 'open')
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries['task-second'].commitment.status, 'open')
})

test('a review effort refused by the model is learned and the next pass steps down the ladder', async () => {
  const binding = library('review-effort-refused'); put(binding)
  state.updateSettings({ consolidationReasoningEffort: 'medium' })
  const info = { provider: 'test', id: 'test', name: 'test', reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'max' }] } }
  const ctx = host({
    llm: { resolveModelInfo: async () => info },
    reason: spec => spec.agentOptions.reasoningEffort === 'medium'
      ? { kind: 'error', error: { message: 'provider "test" model "test" does not support reasoning effort "medium"' } }
      : { kind: 'completed' },
  })

  const first = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(first.applied, 0)
  assert.equal(rows()[0].state, 'retry')
  assert.equal(rows()[0].result, 'review-effort-refused')
  assert.equal(ctx.seen.created[0].agentOptions.reasoningEffort, 'medium')
  assert.equal(isEffortRefused('test|test|medium'), true, 'the refused combination is persisted')

  const second = await runner.runMaintenancePass(ctx, { now: NOW + 3 * 60_000 })
  assert.equal(second.applied, 1, JSON.stringify(second))
  assert.equal(ctx.seen.created[1].agentOptions.reasoningEffort, 'low')
})

test('a review skips a previously refused effort before starting the child', async () => {
  const binding = library('review-effort-skip'); put(binding)
  state.updateSettings({ consolidationReasoningEffort: 'medium' })
  markEffortRefused('test|test|medium')
  const ctx = host({
    llm: { resolveModelInfo: async () => ({ provider: 'test', id: 'test', reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'max' }] } }) },
  })

  const result = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(result.applied, 1, JSON.stringify(result))
  assert.equal(ctx.seen.created[0].agentOptions.reasoningEffort, 'low')
})

test('a review configured with off omits the effort instead of turning reasoning back on', async () => {
  const binding = library('review-off-unsupported'); put(binding)
  state.updateSettings({ consolidationReasoningEffort: 'off' })
  const ctx = host({
    llm: { resolveModelInfo: async () => ({ provider: 'test', id: 'test', reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] } }) },
  })

  const result = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(result.applied, 1, JSON.stringify(result))
  assert.equal(Object.hasOwn(ctx.seen.created[0].agentOptions, 'reasoningEffort'), false)
})

test('a review configured with off keeps off when the model declares it', async () => {
  const binding = library('review-off-supported'); put(binding)
  state.updateSettings({ consolidationReasoningEffort: 'off' })
  const ctx = host({
    llm: { resolveModelInfo: async () => ({ provider: 'test', id: 'test', reasoning: { efforts: [{ id: 'off' }, { id: 'low' }] } }) },
  })

  const result = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(result.applied, 1, JSON.stringify(result))
  assert.equal(ctx.seen.created[0].agentOptions.reasoningEffort, 'off')
})

test('a non-off review falls back to off instead of staying stuck when it is the only remaining effort', async () => {
  const binding = library('review-off-fallback'); put(binding)
  state.updateSettings({ consolidationReasoningEffort: 'medium' })
  markEffortRefused('test|test|medium')
  const ctx = host({
    llm: { resolveModelInfo: async () => ({ provider: 'test', id: 'test', reasoning: { efforts: [{ id: 'off' }, { id: 'medium' }] } }) },
  })

  const result = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(result.applied, 1, JSON.stringify(result))
  assert.equal(ctx.seen.created[0].agentOptions.reasoningEffort, 'off')
})

test('host create failures retain their stage, original call site and safe signature and retry without closing memory', async () => {
  const binding = library(); put(binding)
  const ctx = host()
  const get = ctx.get
  const error = new TypeError('session header agentPreset must be a string; private source text')
  ctx.get = name => name === 'agents' ? { ...get(name), create() { throw error } } : get(name)
  const result = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(result.failed, 1)
  assert.equal(rows()[0].state, 'retry')
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries['task-a'].commitment.status, 'open')
  assert.equal(activity.listEvents({ sessionId: binding.sessionId })[0].detail.stage, 'create')
  const entry = diagnostics.listDiagnostics({}).items.find(entry => entry.code === 'MAINTENANCE_REVIEW_FAILED')
  assert.equal(entry.operation, 'create')
  assert.equal(entry.detail.stage, 'create')
  assert.equal(entry.error.name, 'TypeError')
  assert.equal(entry.error.message, 'session header agentPreset must be a string')
  assert.equal(entry.error.messageLength, error.message.length)
  assert.match(entry.error.stack, /maintenance\.test\.mjs:\d+:\d+/)
  assert.ok(!JSON.stringify(entry).includes('private source text'))
})

test('review exceptions distinguish restriction, observation, dispatch, idle and parsing without exposing short messages', async () => {
  for (const stage of ['restrict', 'observe', 'followup', 'wait', 'parse']) {
    diagnostics.clearDiagnostics()
    const error = Object.assign(new Error('private source text'), { code: 'REVIEW_FIXTURE_FAILED', status: 503 })
    const ctx = host({ beforeReply: stage === 'followup' ? () => { throw error } : null, answer: stage === 'parse' ? () => ({}) : keepOpen })
    const get = ctx.get
    if (stage === 'observe') ctx.on = () => { throw error }
    if (stage === 'restrict' || stage === 'wait') ctx.get = name => {
      if (name !== 'agents') return get(name)
      const agents = get(name)
      return { ...agents, async create(spec) {
        const handle = await agents.create(spec)
        if (stage === 'restrict') agents.get(spec.sessionId).ctx.tools.restrict = () => { throw error }
        else handle.agent.whenIdle = () => { throw error }
        return handle
      } }
    }
    const result = await executeReadOnlyReview(ctx, { sessionId: 'review-stage', items: [{ assignedId: 'assigned', libraryId: 'lib', entryRevision: 'rev' }], evidence: [{ sessionId: 'review-stage', seq: 0, text: 'private source text' }] })
    assert.equal(result.reasonCode, 'review-failed', stage)
    assert.equal(result.stage, stage)
    const entry = diagnostics.listDiagnostics({}).items.find(entry => entry.code === 'MAINTENANCE_REVIEW_FAILED')
    assert.equal(entry.operation, stage)
    assert.ok(!JSON.stringify(entry).includes('private source text'))
    assert.equal(ctx.seen.disposed.length, 1)
  }
})

test('maintenance review uses stateless llm.stream without creating a persistent host session', async () => {
  const binding = library('llm-stream'); put(binding)
  const calls = []
  const llm = {
    resolveModelInfo: async () => ({ provider: 'test', id: 'test', name: 'test' }),
    stream(request) {
      calls.push(request)
      const assigned = JSON.parse(request.messages[0].content[0].text.split('\n').at(-1)).assigned
      const reply = { results: assigned.map(item => ({
        assignedId: item.assignedId, libraryId: item.libraryId, entryRevision: item.entryRevision,
        result: 'done', evidence: [{ sessionId: binding.sessionId, seq: 0, quote: 'I completed the repair battery task this morning.' }],
      })) }
      return (async function* () {
        yield { type: 'text-delta', text: JSON.stringify(reply) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const ctx = host({ llm })
  const result = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(result.applied, 1, JSON.stringify(result))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'test')
  assert.equal(calls[0].model, 'test')
  assert.equal(calls[0].messages[0].content[0].type, 'text')
  assert.equal(ctx.seen.created.length, 0, 'no memu-maintenance-* host session is created')
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries['task-a'].commitment.status, 'done')
})

function share(binding, sessionId, lastTurnAt) {
  state.ensureSession(sessionId, { cwd: path.join(home, 'a'), libraryId: binding.libraryId, agentPreset: 'must-never-mount' })
  return state.setSessionBinding(sessionId, { useLibrary: true, lastTurnAt: iso(lastTurnAt) })
}

test('maintenance selects a recently active session ahead of more than four stale bindings', async () => {
  const binding = library(); put(binding)
  for (let i = 0; i < 5; i++) share(binding, 'stale-' + i, NOW - 5 * DAY)
  share(binding, 'current-session', NOW - 60_000)
  const ctx = host({ parent: id => id === 'current-session' ? { options: { provider: 'current', model: 'current-model' } } : null,
    transcript: id => { if (id !== 'current-session') throw new Error('session "' + id + '" not found'); return eventsFor('I completed the repair battery task this morning.') } })
  const result = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(result.applied, 1, JSON.stringify(result))
  assert.equal(rows()[0].sessionId, 'current-session')
  assert.equal(ctx.seen.created[0].agentOptions.provider, 'current')
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries['task-a'].commitment.closed_by, 'current-session')
})

test('an unreadable preferred session falls back to a readable session and its recorded route', async () => {
  const binding = library(); put(binding)
  share(binding, 'missing-newest', NOW - 60_000)
  const route = { provider: 'recorded', model: 'recorded-model', reasoningEffort: 'high', maxTokens: 4096 }
  const ctx = host({ parent: null, transcript: id => {
    if (id === 'missing-newest') throw new Error('session "missing-newest" not found')
    return [...eventsFor('I completed the repair battery task this morning.'), { seq: 3, type: 'request/header', data: { header: { config: route } } }]
  } })
  const result = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(result.applied, 1, JSON.stringify(result))
  assert.equal(rows()[0].sessionId, binding.sessionId)
  assert.deepEqual(ctx.seen.created[0].agentOptions, route)
  assert.equal(state.getSessionBinding('missing-newest').sessionGone, undefined, 'a failed read never deletes or disables its binding')
})

test('maintenance inherits the live request header instead of stale parent options', async () => {
  const binding = library(); put(binding)
  const route = Object.freeze({ provider: 'selected', model: 'selected-model', reasoningEffort: 'low', maxTokens: 8192 })
  const ctx = host({ parent: { agent: { options: { provider: 'old', model: 'old-model' }, session: { requestHeader: () => ({ config: route }) } } } })
  const result = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(result.applied, 1, JSON.stringify(result))
  assert.deepEqual(ctx.seen.created[0].agentOptions, route)
})

test('a changed review session reopens an old route block before its cooldown without guessing a model', async () => {
  const binding = library(); put(binding)
  const ctx = host({ parent: null })
  assert.equal((await runner.runMaintenancePass(ctx, { now: NOW })).blocked, 1)
  assert.equal(rows()[0].blockedReason, 'no-inherited-route')
  assert.equal(ctx.seen.created.length, 0)
  share(binding, 'new-review-session', NOW)
  const recovered = host({ parent: id => id === 'new-review-session' ? { options: { provider: 'new', model: 'new-model' } } : null })
  assert.equal((await runner.runMaintenancePass(recovered, { now: NOW + 1 })).applied, 1)
  assert.equal(rows()[0].sessionId, 'new-review-session')
})

test('rescans never retarget an active maintenance lease or a prepared apply intent', () => {
  const candidate = { libraryId: 'fixture-lib', memoryId: 'fixture-memory', reason: 'commitment-review', entryRevision: 'revision', sessionId: 'original' }
  ledger.syncMaintenanceCandidates([candidate], { now: NOW })
  const item = ledger.claimMaintenanceItem(rows()[0].key, { now: NOW, entryRevision: 'revision' })
  ledger.syncMaintenanceCandidates([{ ...candidate, sessionId: 'new-session' }], { now: NOW + 1 })
  assert.equal(rows()[0].sessionId, 'original')
  ledger.patchMaintenanceItem(item.key, item.lease.jobId, { lease: null, applyIntent: { scopeGeneration: 'original-scope' } })
  ledger.syncMaintenanceCandidates([{ ...candidate, sessionId: 'new-session' }], { now: NOW + DAY })
  assert.equal(rows()[0].sessionId, 'original')
  assert.deepEqual(rows()[0].applyIntent, { scopeGeneration: 'original-scope' })
})

test('production pass closes verified evidence with a lazy-injected tools service and preserves ordinary cursors', async () => {
  const binding = library()
  put(binding)
  state.setSessionBinding(binding.sessionId, { lastSleepSeq: 42, lastSleepAt: '2026-11-10T00:00:00Z' })
  const ctx = host({ lazyTools: true })
  const result = await cycle.runMaintenancePass(ctx, { now: NOW })
  assert.equal(result.applied, 1, JSON.stringify(result))
  const entry = state.loadPrivateIndex(binding.libraryId).entries['task-a']
  assert.equal(entry.commitment.status, 'done')
  assert.equal(entry.commitment.closed_by, binding.sessionId)
  assert.equal(entry.commitment.evidence_seq, 0)
  assert.equal(entry.openLoop, false)
  assert.equal(state.getSessionBinding(binding.sessionId).lastSleepSeq, 42)
  assert.equal(state.getSessionBinding(binding.sessionId).lastSleepAt, '2026-11-10T00:00:00Z')
  assert.equal(ctx.seen.parentFollowups, 0)
  assert.equal(ctx.seen.created.length, 1)
  assert.equal(ctx.seen.disposed.length, 1)
  assert.equal(rows()[0].state, 'settled')
})

test('no fresh conversation still queues open commitments without a deadline, aged loops and expired validity', async () => {
  const binding = library()
  put(binding, 'no-deadline', { commitment: { action: 'repair battery', due_at: null, status: 'open' } })
  put(binding, 'old-loop', { commitment: undefined })
  put(binding, 'ended-window', { commitment: undefined, openLoop: false, valid_to: '2026-11-20' })
  state.updateSettings({ sleepConsolidation: false })
  const ctx = host()
  const result = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(result.skipped, 'disabled')
  assert.deepEqual(new Set(rows().map(row => row.reason)), new Set(['commitment-review', 'open-loop-review', 'validity-ended']))
  assert.equal(ctx.seen.reads.length, 0)
  assert.equal(ctx.seen.created.length, 0)
})

test('maintenance sees ended validity which recall excludes without reviving expired drafts', async () => {
  const binding = library()
  put(binding, 'ended', { valid_to: '2026-11-20' })
  put(binding, 'draft', { layer: 'short_term', status: 'expired', expiresAt: iso(NOW - DAY) })
  const ctx = host({ answer: keepOpen })
  const result = await runner.runMaintenancePass(ctx, { now: NOW, limit: 10 })
  assert.ok(result.reviewed >= 2)
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries.draft.status, 'expired')
  assert.equal(memory.isMemoryEligible(state.loadPrivateIndex(binding.libraryId).entries.ended, { now: NOW }), false)
})

test('privacy, other context, disabled scopes, archived libraries and archived sessions never dispatch or leak', async () => {
  const binding = library()
  for (const [id, patch] of [['secret', { visibility: 'secret' }], ['never', { disclosure: 'never_say' }], ['asked', { disclosure: 'only_if_asked' }], ['context', { context: { characterId: 'elsewhere' } }], ['archived', { status: 'archived' }], ['superseded', { status: 'superseded' }]]) put(binding, id, patch)
  const off = library('off', { useLibrary: false }); put(off)
  const gone = library('archived-session'); put(gone)
  const lib = library('archived-library'); put(lib); state.archiveLibrary(lib.libraryId)
  const ctx = host({ archived: [gone.sessionId] })
  const result = await runner.runMaintenancePass(ctx, { now: NOW, limit: 100 })
  assert.equal(result.reviewed, 0)
  assert.equal(ctx.seen.reads.length, 0)
  assert.equal(ctx.seen.followups.length, 0)
  assert.ok(rows().some(item => item.blockedReason === 'no-eligible-session'))
  assert.ok(rows().some(item => item.blockedReason === 'entry-ineligible'))
})

test('archived library with an existing queue retains a visible blocked item', async () => {
  const binding = library(); put(binding)
  state.updateSettings({ sleepConsolidation: false })
  await runner.runMaintenancePass(host(), { now: NOW })
  state.archiveLibrary(binding.libraryId)
  state.updateSettings({ sleepConsolidation: true })
  const ctx = host()
  await runner.runMaintenancePass(ctx, { now: NOW + 1 })
  assert.equal(rows()[0].blockedReason, 'library-archived')
  assert.equal(ctx.seen.created.length, 0)
})

for (const restriction of ['missing', 'throw', 'unproven']) test('unproved empty restriction never dispatches: ' + restriction, async () => {
  const binding = library(); put(binding)
  const ctx = host({ restrict: restriction })
  await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(ctx.seen.followups.length, 0)
  assert.equal(ctx.seen.disposed.length, 1)
  assert.equal(rows()[0].state, restriction === 'throw' ? 'retry' : 'blocked')
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries['task-a'].commitment.status, 'open')
})

test('read-only maintenance blocks before dispatch if a local tool survives the mask without a guard', async () => {
  const binding = library(); put(binding)
  const ctx = host({ toolAttempt: 'own' })
  await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(ctx.seen.followups.length, 0)
  assert.equal(ctx.seen.disposed.length, 1)
  assert.equal(rows()[0].state, 'blocked')
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries['task-a'].commitment.status, 'open')
})

test('tool attempts and failed turn/end cannot apply model results', async () => {
  for (const mode of [{ toolAttempt: true }, { reason: 'failed' }]) {
    const binding = library('bad-' + JSON.stringify(mode)); put(binding)
    const ctx = host(mode)
    const result = await runner.runMaintenancePass(ctx, { now: NOW })
    assert.equal(result.applied, 0)
    assert.equal(state.loadPrivateIndex(binding.libraryId).entries['task-a'].commitment.status, 'open')
  }
})

test('proofless, injection and source-mismatched results preserve open and defer', async () => {
  const binding = library(); put(binding)
  const ctx = host({ transcript: [
    { seq: 0, type: 'user/message', data: { source: { kind: 'plugin:dsh-memu-memory' }, content: [{ type: 'text', text: 'I completed the repair battery task this morning.' }] } },
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Please review the repair battery task.' }] } },
  ] })
  await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(rows()[0].result, 'insufficient_evidence')
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries['task-a'].commitment.status, 'open')
  const task = JSON.parse(ctx.seen.followups[0].content[0].text.split('\n').at(-1))
  assert.ok(!task.sourceTranscript.some(row => row.seq === 0))
})

test('same evidence never pays a model twice, while changed source evidence does', async () => {
  const binding = library(); put(binding)
  let text = 'We discussed the repair battery task.'
  const ctx = host({ transcript: () => eventsFor(text), answer: keepOpen })
  assert.equal((await runner.runMaintenancePass(ctx, { now: NOW })).reviewed, 1)
  assert.equal((await runner.runMaintenancePass(ctx, { now: NOW + DAY + 1 })).reviewed, 0)
  assert.equal(ctx.seen.followups.length, 1)
  text = 'There is new progress on the repair battery task.'
  assert.equal((await runner.runMaintenancePass(ctx, { now: NOW + 2 * DAY + 2 })).reviewed, 1)
})

test('more than 20 items in more than 3 libraries rotate fairly with limit one', async () => {
  for (let lib = 0; lib < 5; lib++) { const binding = library('fair-' + lib); for (let id = 0; id < 7; id++) put(binding, 'task-' + id) }
  const ctx = host({ answer: keepOpen })
  const serviced = []
  for (let round = 0; round < 35; round++) {
    const result = await runner.runMaintenancePass(ctx, { now: NOW + round, limit: 1 })
    assert.equal(result.checked, 1)
    serviced.push(result.rows[0].libraryId + ':' + result.rows[0].memoryId)
  }
  assert.equal(new Set(serviced).size, 35)
  assert.equal(new Set(serviced.slice(0, 5).map(key => key.split(':')[0])).size, 5)
})

test('retry and active leases are filtered before quota and expired leases recover', async () => {
  const binding = library(); for (let i = 0; i < 25; i++) put(binding, 'task-' + String(i).padStart(2, '0'))
  state.updateSettings({ sleepConsolidation: false })
  await runner.runMaintenancePass(host(), { now: NOW })
  ledger.mutateMaintenanceLedger(book => {
    Object.values(book.items).forEach((item, i) => { if (i < 12) item.retryAt = iso(NOW + DAY); else if (i < 24) item.lease = { jobId: 'busy', until: iso(NOW + DAY) } })
  })
  state.updateSettings({ sleepConsolidation: true })
  const first = await runner.runMaintenancePass(host({ answer: keepOpen }), { now: NOW, limit: 1 })
  assert.equal(first.rows[0].memoryId, 'task-24')
  // 攒批后一次只读子会话吃掉整批：25 条不再是"每轮 2 条、十二轮"，而是一次调用。
  const batchCtx = host({ answer: keepOpen })
  const next = await runner.runMaintenancePass(batchCtx, { now: NOW + DAY + 1, limit: 25 })
  // 25 条里 24 条进同一批；task-24 刚在上一轮看过、证据没变，按 unchanged-evidence 延后。
  assert.equal(next.checked, 25)
  assert.equal(next.reviewed, 24)
  assert.equal(next.deferred, 25)
  assert.equal(batchCtx.seen.followups.length, 1)
  assert.ok(rows().some(item => item.recoveredLeases === 1))
  assert.ok(rows().every(item => item.lastReviewedAt))
})

test('a pass with nothing due never opens a review session at all', async () => {
  library('idle')
  const ctx = host()
  const result = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(result.queued, 0)
  assert.equal(result.checked, 0)
  assert.equal(result.reviewed, 0)
  assert.equal(ctx.seen.created.length, 0)
  assert.equal(ctx.seen.followups.length, 0)
})

test('review rhythm settings refuse zero but never impose an upper bound', () => {
  assert.throws(() => state.updateSettings({ reviewIntervalHours: 0 }), />= 1/)
  assert.throws(() => state.updateSettings({ reviewBatchSize: 0 }), />= 1/)
  assert.throws(() => state.updateSettings({ reviewBatchSize: 'many' }), />= 1/)
  assert.throws(() => state.updateSettings({ reviewModel: 42 }), /review model/)
  const wide = state.updateSettings({ reviewIntervalHours: 168, reviewBatchSize: 400, reviewModel: 'provider/model' })
  assert.equal(wide.reviewIntervalHours, 168)
  assert.equal(wide.reviewBatchSize, 400)
  assert.equal(wide.reviewModel, 'provider/model')
  assert.equal(state.reviewIntervalMs(wide), 168 * 3_600_000)
  assert.equal(state.reviewBatchSize(wide), 400)
  state.updateSettings({ reviewIntervalHours: 12, reviewBatchSize: 8, reviewModel: '' })
})

test('a review model override routes the batch without needing the host conversation', async () => {
  const explicit = library('explicit'); put(explicit)
  state.updateSettings({ reviewModel: 'second/model-x' })
  const ctx = host({ parent: null })
  const result = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(result.reviewed, 1)
  assert.equal(ctx.seen.created[0].agentOptions.provider, 'second')
  assert.equal(ctx.seen.created[0].agentOptions.model, 'model-x')
  // 留空重新跟随主宿主：父会话的 route 又成为复核 route。
  state.updateSettings({ reviewModel: '' })
  const inheritedBinding = library('inherited'); put(inheritedBinding)
  const inherited = host({ parent: { options: { provider: 'hostprov', model: 'hostmodel' } }, answer: keepOpen })
  await runner.runMaintenancePass(inherited, { now: NOW + 2 * DAY })
  assert.equal(inherited.seen.created[0].agentOptions.provider, 'hostprov')
  assert.equal(inherited.seen.created[0].agentOptions.model, 'hostmodel')
})

test('an unusable review model is refused instead of silently following the host route', async () => {
  const binding = library(); put(binding)
  state.updateSettings({ reviewModel: 'no-slash' })
  const ctx = host()
  const result = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(ctx.seen.created.length, 0, 'no child is created for a route we cannot name')
  assert.equal(result.blocked, 1)
  assert.equal(rows()[0].blockedReason, 'invalid-review-model')
  state.updateSettings({ reviewModel: '' })
})

test('a route that keeps refusing to connect pauses itself instead of opening a child every sweep', async () => {
  const { resetReviewRouteBreaker } = await import('../lib/maintenance-review.js')
  resetReviewRouteBreaker()
  const binding = library(); put(binding)
  state.updateSettings({ reviewModel: 'broken/route-x' })
  const reason = { kind: 'failed', error: { message: 'connect ECONNREFUSED 127.0.0.1:8788' } }
  let at = NOW
  for (let round = 0; round < 3; round++) {
    const ctx = host({ reason })
    await runner.runMaintenancePass(ctx, { now: at })
    assert.equal(ctx.seen.created.length, 1)
    at += 10 * 60_000
  }
  const paused = host({ reason })
  const blocked = await runner.runMaintenancePass(paused, { now: at })
  assert.equal(paused.seen.created.length, 0, 'a paused route is not re-dialled')
  assert.equal(blocked.rows[0].result, 'blocked')
  assert.equal(rows()[0].blockedReason, 'review-route-paused')
  const warnings = activity.listEvents({ kind: 'check', sessionId: binding.sessionId }).filter(event => /暂停/.test(event.message))
  assert.equal(warnings.length, 1, 'the pause is reported once, not every sweep')
  resetReviewRouteBreaker()
  state.updateSettings({ reviewModel: '' })
})

test('partial and missing item results retry only the missing work', async () => {
  const binding = library(); put(binding, 'task-a'); put(binding, 'task-b')
  const ctx = host({ answer: task => task.assigned[0].memoryId === 'task-b' ? { results: [] } : { results: [{ ...task.assigned[0], result: 'done', evidence: [{ sessionId: binding.sessionId, seq: 0, quote: 'I completed the repair battery task this morning.' }] }] } })
  const result = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(result.applied, 1)
  assert.equal(result.failed, 1)
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries['task-a'].commitment.status, 'done')
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries['task-b'].commitment.status, 'open')
  assert.equal(rows().find(item => item.memoryId === 'task-b').state, 'retry')
})

test('concurrent content or scope changes invalidate old review results', async () => {
  for (const kind of ['content', 'scope', 'archive']) {
    const binding = library(kind); put(binding)
    const ctx = host({ beforeReply() {
      if (kind === 'content') state.updatePrivateIndex(binding.libraryId, index => { index.entries['task-a'].title = 'New instruction' })
      else if (kind === 'scope') state.setSessionBinding(binding.sessionId, { useLibrary: false })
      else state.archiveLibrary(binding.libraryId)
    } })
    const result = await runner.runMaintenancePass(ctx, { now: NOW })
    assert.ok(!result.rows.some(row => row.libraryId === binding.libraryId && row.result === 'done'))
    assert.equal(state.loadPrivateIndex(binding.libraryId).entries['task-a'].commitment.status, 'open')
  }
})

test('public status counts are library scoped and ledger contains no transcript quote', async () => {
  const a = library('a'); const b = library('b'); put(a); put(b)
  await runner.runMaintenancePass(host({ answer: keepOpen }), { now: NOW })
  assert.equal(ledger.maintenanceStatus({ libraryId: a.libraryId }).total, 1)
  assert.equal(ledger.maintenanceStatus({ libraryId: 'unknown' }).total, 0)
  assert.equal(ledger.maintenanceStatus().total, 2)
  assert.ok(!fs.readFileSync(ledger.maintenanceLedgerPath(), 'utf8').includes('I completed'))
})

test('a short proof cannot hide future or negated closure context in its real source', async () => {
  const cases = [
    ['done', 'Tomorrow I will announce repair battery completed.', 'repair battery completed'],
    ['cancelled', 'I have not cancelled repair battery.', 'cancelled repair battery'],
    ['expired', 'It is not true that repair battery expired unfinished.', 'repair battery expired unfinished'],
  ]
  for (const [outcome, text, quote] of cases) {
    const binding = library('elision-' + outcome); put(binding)
    const ctx = host({ transcript: eventsFor(text), answer: task => ({ results: [{ ...task.assigned[0], result: outcome, evidence: [{ sessionId: binding.sessionId, seq: 0, quote }] }] }) })
    const result = await runner.runMaintenancePass(ctx, { now: NOW })
    assert.equal(result.applied, 0)
    assert.equal(state.loadPrivateIndex(binding.libraryId).entries['task-a'].commitment.status, 'open')
  }
})

test('negation, future plans and unrelated subject cannot serve as closure evidence', async () => {
  for (const quote of ['I have not completed the repair battery task.', 'I will mark repair battery completed tomorrow.', 'I completed the unrelated shopping task.']) {
    const binding = library('proof-' + quote); put(binding)
    const ctx = host({ transcript: eventsFor(quote), answer: task => ({ results: [{ ...task.assigned[0], result: 'done', evidence: [{ sessionId: binding.sessionId, seq: 0, quote }] }] }) })
    const result = await runner.runMaintenancePass(ctx, { now: NOW })
    assert.equal(result.applied, 0)
    assert.equal(state.loadPrivateIndex(binding.libraryId).entries['task-a'].commitment.status, 'open')
  }
})

test('assistant-only completion is needs_confirmation, and explicit historical context never leaks', async () => {
  const binding = library(); put(binding)
  const quoted = 'I completed the repair battery task this morning.'
  const ctx = host({ transcript: [
    { seq: 0, type: 'user/message', data: { source: { kind: 'user' }, context: { characterId: 'other-person' }, content: [{ type: 'text', text: quoted }] } },
    { seq: 1, type: 'assistant/message', data: { message: { source: { kind: 'model' }, content: [{ type: 'text', text: quoted }] } } },
    { seq: 2, type: 'assistant/message', data: { message: { source: { kind: 'plugin:unrelated' }, content: [{ type: 'text', text: quoted }] } } },
  ], answer: task => ({ results: [{ ...task.assigned[0], result: 'done', evidence: [{ sessionId: binding.sessionId, seq: 1, quote: quoted }] }] }) })
  const result = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(result.applied, 0)
  assert.equal(rows()[0].result, 'needs_confirmation')
  const payload = JSON.parse(ctx.seen.followups[0].content[0].text.split('\n').at(-1))
  assert.deepEqual(payload.sourceTranscript.map(source => source.seq), [1])
})

test('explicit user completion closes an aged legacy loop without creating a commitment', async () => {
  const binding = library(); put(binding, 'legacy', { commitment: undefined })
  const result = await runner.runMaintenancePass(host(), { now: NOW })
  assert.equal(result.applied, 1)
  const entry = state.loadPrivateIndex(binding.libraryId).entries.legacy
  assert.equal(entry.openLoop, false)
  assert.equal(entry.commitment, undefined)
})

test('explicit user expiration can expire an ended validity claim without asserting a failed commitment', async () => {
  const binding = library(); put(binding, 'validity', { commitment: undefined, openLoop: false, valid_to: '2026-11-20' })
  const quote = 'The repair battery obligation expired unfulfilled.'
  const ctx = host({ transcript: eventsFor(quote), answer: task => ({ results: [{ ...task.assigned[0], result: 'expired', evidence: [{ sessionId: binding.sessionId, seq: 0, quote }] }] }) })
  const result = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(result.applied, 1, JSON.stringify(result))
  const entry = state.loadPrivateIndex(binding.libraryId).entries.validity
  assert.equal(entry.status, 'expired')
  assert.equal(entry.commitment, undefined)
})

test('marginalized items and snapshot-only plugin injection are never model review material', async () => {
  const binding = library(); put(binding, 'marginalized', { marginalized: true })
  put(binding, 'plugin-only')
  const ctx = host({ transcript: [{ seq: 0, type: 'user/message', data: { source: { kind: 'plugin:dsh-memu-memory' }, content: [{ type: 'text', text: 'repair battery completed' }] } }] })
  await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(ctx.seen.created.length, 0)
  assert.equal(rows().find(item => item.memoryId === 'marginalized').blockedReason, 'entry-ineligible')
})

test('runtime restriction blocking persists until its scheduled retry instead of recreating a child every sweep', async () => {
  const binding = library(); put(binding)
  const ctx = host({ restrict: 'missing' })
  await runner.runMaintenancePass(ctx, { now: NOW })
  await runner.runMaintenancePass(ctx, { now: NOW + 5 * 60_000 })
  assert.equal(ctx.seen.created.length, 1)
  assert.equal(rows()[0].state, 'blocked')
  assert.equal(rows()[0].blockedReason, 'read-only-restriction-unproven')
  assert.equal(rows()[0].lastError, 'read-only-restriction-unproven')
  const events = activity.listEvents({ sessionId: binding.sessionId, kind: 'check' })
  assert.equal(events.length, 1, 'a scheduled block does not emit another warning each sweep')
  assert.equal(events[0].ok, false)
  assert.equal(events[0].level, 'warn')
  assert.match(events[0].message, /read-only-restriction-unproven/)
  assert.equal(events[0].detail.reason, 'commitment-overdue', 'candidate reason is distinct from the actual blocker')
  assert.equal(events[0].detail.blockedReason, rows()[0].blockedReason)
  assert.equal(events[0].detail.nextReviewAt, rows()[0].nextReviewAt)
  assert.equal(events[0].detail.retryAt, null)
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries['task-a'].commitment.status, 'open')
})

test('deferred and failed review activity keeps the real outcome and persisted retry clock without source text', async () => {
  const binding = library(); put(binding)
  const source = 'A private source discussed the repair battery task.'
  await runner.runMaintenancePass(host({ transcript: eventsFor(source), answer: keepOpen }), { now: NOW })
  await runner.runMaintenancePass(host({ transcript: eventsFor(source), answer: keepOpen }), { now: NOW + DAY + 1 })
  const deferred = activity.listEvents({ sessionId: binding.sessionId, kind: 'check' })[0]
  assert.equal(deferred.detail.result, 'deferred')
  assert.equal(deferred.detail.reviewResult, 'unchanged-evidence')
  assert.equal(deferred.detail.nextReviewAt, rows()[0].nextReviewAt)
  assert.equal(deferred.ok, true)
  const failed = library('retry-detail'); put(failed)
  // 上一轮的逻辑时间在"未来"，攒批闸门会把它当成刚复核过；这里推到间隔之后。
  await runner.runMaintenancePass(host({ reason: 'failed' }), { now: NOW + 2 * DAY + 2 })
  const event = activity.listEvents({ sessionId: failed.sessionId, kind: 'check' })[0]
  const item = rows().find(item => item.libraryId === failed.libraryId)
  assert.equal(event.detail.reviewResult, 'review-turn-failed')
  assert.equal(event.detail.state, 'retry')
  assert.equal(event.detail.retryAt, item.retryAt)
  assert.ok(Date.parse(event.detail.retryAt) > NOW)
  assert.equal(event.ok, false)
  assert.ok(!JSON.stringify(activity.listEvents()).includes(source))
})

test('malformed and wrong-shaped ledgers are quarantined and never overwritten as an empty queue', async () => {
  const binding = library(); put(binding)
  const file = ledger.maintenanceLedgerPath()
  const broken = '{"version":1,"items":'
  fs.writeFileSync(file, broken)
  const result = await runner.runMaintenancePass(host(), { now: NOW })
  assert.equal(result.error, 'maintenance-pass-failed')
  assert.equal(fs.existsSync(file), false)
  const kept = fs.readdirSync(home).find(name => name.startsWith('maintenance.json.corrupt-'))
  assert.equal(fs.readFileSync(path.join(home, kept), 'utf8'), broken)
})

test('after-effect crash recovers the persisted intent exactly once without another model call', async () => {
  const binding = library(); put(binding)
  let crashImage = null
  const off = state.onPrivateIndexWrite((libraryId, index) => {
    if (libraryId === binding.libraryId && index.entries['task-a'].commitment.status === 'done') crashImage = structuredClone(ledger.loadMaintenanceLedger())
  })
  const ctx = host()
  const first = await runner.runMaintenancePass(ctx, { now: NOW })
  off()
  assert.equal(first.applied, 1)
  assert.ok(Object.values(crashImage.items)[0].applyIntent)
  fs.writeFileSync(ledger.maintenanceLedgerPath(), JSON.stringify(crashImage))
  const next = await runner.runMaintenancePass(ctx, { now: NOW + 6 * 60_000 })
  assert.equal(next.recovered, 1)
  assert.equal(ctx.seen.followups.length, 1)
  const again = await runner.runMaintenancePass(ctx, { now: NOW + 7 * 60_000 })
  assert.equal(again.recovered, 0)
  assert.equal(rows()[0].state, 'settled')
})

test('before-effect crash replays the prepared patch after same-scope source verification without another model call', async () => {
  const binding = library(); const original = put(binding)
  let crashImage = null
  const off = state.onPrivateIndexWrite((libraryId, index) => {
    if (libraryId === binding.libraryId && index.entries['task-a'].commitment.status === 'done') crashImage = structuredClone(ledger.loadMaintenanceLedger())
  })
  const ctx = host()
  await runner.runMaintenancePass(ctx, { now: NOW })
  off()
  state.updatePrivateIndex(binding.libraryId, index => { index.entries['task-a'] = original })
  fs.writeFileSync(ledger.maintenanceLedgerPath(), JSON.stringify(crashImage))
  const next = await runner.runMaintenancePass(ctx, { now: NOW + 6 * 60_000 })
  assert.equal(next.recovered, 1, JSON.stringify(next))
  assert.equal(ctx.seen.followups.length, 1)
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries['task-a'].commitment.status, 'done')
})

test('prepared intent never replays after source evidence or context changes', async () => {
  const binding = library(); const original = put(binding)
  let crashImage = null
  const off = state.onPrivateIndexWrite((libraryId, index) => {
    if (libraryId === binding.libraryId && index.entries['task-a'].commitment.status === 'done') crashImage = structuredClone(ledger.loadMaintenanceLedger())
  })
  await runner.runMaintenancePass(host(), { now: NOW })
  off()
  state.updatePrivateIndex(binding.libraryId, index => { index.entries['task-a'] = original })
  fs.writeFileSync(ledger.maintenanceLedgerPath(), JSON.stringify(crashImage))
  const ctx = host({ transcript: eventsFor('The repair battery task is still open.') })
  const next = await runner.runMaintenancePass(ctx, { now: NOW + 6 * 60_000 })
  assert.equal(next.recovered, 0)
  assert.equal(ctx.seen.followups.length, 0)
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries['task-a'].commitment.status, 'open')
})

test('single pass sends one batched review for the whole default batch of eight', async () => {
  const binding = library(); for (let i = 0; i < 8; i++) put(binding, 'task-' + i)
  const ctx = host({ answer: keepOpen })
  const result = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(result.reviewed, 8)
  assert.equal(result.checked, 8)
  // 一批一条只读子会话，而不是每条各开一次。
  assert.equal(ctx.seen.created.length, 1)
  assert.equal(ctx.seen.followups.length, 1)
  assert.equal(JSON.parse(ctx.seen.followups[0].content[0].text.split('\n').at(-1)).assigned.length, 8)
  assert.equal(rows().filter(item => item.lastCheckedAt).length, 8)
  assert.ok(rows().every(item => item.lease === null))
})

test('the batch gate holds a partial batch until the configured interval has passed', async () => {
  const binding = library(); put(binding, 'task-a'); put(binding, 'task-b')
  const ctx = host({ answer: keepOpen })
  const first = await runner.runMaintenancePass(ctx, { now: NOW })
  assert.equal(first.reviewed, 2)
  put(binding, 'task-c')
  // 没攒够 8 条、也没到 12 小时：不发起新的只读子会话。
  const held = await runner.runMaintenancePass(ctx, { now: NOW + 60 * 60_000 })
  assert.equal(held.skipped, 'awaiting-batch')
  assert.equal(ctx.seen.followups.length, 1)
  // 到点后开了一次新会话；task-a/b 的证据没变，仍按 unchanged-evidence 延后，
  // 只有新来的 task-c 真的进了这批。
  const flushed = await runner.runMaintenancePass(ctx, { now: NOW + 12 * 60 * 60_000 })
  assert.equal(flushed.reviewed, 1)
  assert.equal(ctx.seen.followups.length, 2)
})

test('overdue reminder uses all candidates and eventually logs beyond 20 and 500 capped seen entries', () => {
  const binding = library()
  const batch = {}
  for (let i = 0; i < 525; i++) {
    const id = 'task-' + String(i).padStart(4, '0')
    batch[id] = { id, title: 'battery repair', content: 'repair battery', status: 'active', layer: 'long_term', visibility: 'shared', openLoop: true, createdAt: iso(NOW - 30 * DAY), commitment: { action: 'repair battery', status: 'open', due_at: '2026-11-01' } }
  }
  state.updatePrivateIndex(binding.libraryId, index => { index.entries = batch })
  const noted = new Set()
  for (let round = 0; round < 27; round++) for (const row of cycle.runOverdueReviewPass(host(), { now: NOW + round }).rows) noted.add(row.id)
  assert.equal(noted.size, 525)
  assert.equal(Object.keys(state.getCycleState().overdueReviewAt).length, 500)
  assert.equal(cycle.runOverdueReviewPass(host(), { now: NOW + 28 }).noted, 0)
})

test('the shared 500-entry cap respects each library and reminder age without hiding newly overdue commitments', () => {
  const libraries = [library('a'), library('b')]
  for (const binding of libraries) {
    const template = put(binding)
    const batch = {}
    for (let i = 0; i < 260; i++) {
      const id = 'task-' + String(i).padStart(4, '0')
      const days = i % 2 ? 15 : 31
      batch[id] = { ...template, id, createdAt: iso(NOW - 40 * DAY), commitment: { ...template.commitment, due_at: iso(NOW - days * DAY) } }
    }
    state.updatePrivateIndex(binding.libraryId, index => { index.entries = batch })
    put(binding, 'just-due', { commitment: { action: 'reserve a ticket', status: 'open', due_at: iso(NOW - 2 * DAY) } })
  }
  const pass = now => cycle.runOverdueReviewPass(null, { now }).rows
  const seen = Array.from({ length: 13 }, (_, i) => pass(NOW + i)).flat()
  assert.equal(new Set(seen.map(row => row.libraryId + ':' + row.id)).size, 520)
  assert.equal(Object.keys(state.getCycleState().overdueReviewAt).length, 500)
  assert.deepEqual(pass(NOW + 13), [])
  assert.deepEqual(pass(NOW + DAY).map(row => row.id), ['just-due', 'just-due'])
  assert.deepEqual(pass(NOW + 3 * DAY), [])
  const week = pass(NOW + 7 * DAY + 100)
  assert.equal(week.length, 40)
  assert.ok(week.every(row => row.daysOverdue < 31))
  assert.ok(week.some(row => row.id === 'task-0001'))
})
