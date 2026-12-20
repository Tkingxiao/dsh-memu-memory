import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memu-anchor-review-'))
process.env.DSH_MEMU_HOME = home
const state = await import('../lib/state.js')
const graph = await import('../lib/graph.js')
const { runAnchorReviewPass } = await import('../lib/auto-link/review.js')
const { readAnchorReviews } = await import('../lib/auto-link/review-state.js')
const { generateAnchorCandidates, getAnchorCandidateEvidence, resolveAnchorReview } = await import('../lib/auto-link/candidates.js')
const NOW = Date.now()
test.beforeEach(() => {
  for (const binding of state.listSessionBindings()) state.setSessionBinding(binding.sessionId, { useLibrary: false })
  state.updateSettings({ sleepConsolidation: true, autoReviewAnchors: true, autoLinkMode: 'suggest' })
})
test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })

function fixture(id, { entity = true, kind = 'person' } = {}) {
  const binding = state.ensureSession(id, { cwd: path.join(home, id), agentPreset: 'coding' })
  state.setSessionBinding(id, { lastTurnAt: new Date(NOW - 3_600_000).toISOString(), domain: 'coding' })
  const person = entity ? graph.createEntity({ libraryId: binding.libraryId, name: 'HarborLin', kind }) : null
  const entries = {
    one: { title: 'HarborLin arrived', content: 'The engineer named "HarborLin" arrived at the laboratory today.' },
    two: { title: 'HarborLin at work', content: 'The engineer "HarborLin" repaired the telescope in the laboratory.' },
    other: { title: 'Weather observation', content: 'Cloudy skies over the city today.' },
  }
  for (const entry of Object.values(entries)) Object.assign(entry, { status: 'active', layer: 'long_term', visibility: 'shared', domain: 'coding',
    ...(person && entry.title.includes('HarborLin') ? { links: [{ to: person.id, kind: 'person' }] } : {}) })
  state.savePrivateIndex(binding.libraryId, { entries })
  return { ...binding, sessionId: id, person }
}
const capture = async () => ({ ok: true, events: [{ seq: 0, type: 'request/header', data: {} }] })
function answer(items, patch = {}) {
  return { ok: true, results: items.map(item => ({ assignedId: item.assignedId, result: item.term.toLowerCase() === 'harborlin' ? 'confirm' : 'dismiss',
    kind: 'person', confidence: .99, evidence: item.evidence.slice(0, 2).map(row => ({ memoryId: row.memoryId, quote: row.text })), ...patch })) }
}

test('name confirmation runs without any merge candidate and backfills real mention edges', async () => {
  const binding = fixture('assert-confirm')
  assert.equal(graph.suggestEntityMerges({ libraryId: binding.libraryId }).total, 0)
  const calls = []
  const result = await runAnchorReviewPass({}, { now: NOW, capture, review: async (_ctx, args) => { calls.push(args); return answer(args.items) } })
  assert.equal(result.confirmed, 1)
  assert.equal(graph.listEntities({ libraryId: binding.libraryId }).items.find(row => row.id === binding.person.id).confirmedBy, 'worker')
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries.two.links.some(link => link.to === binding.person.id), true)
  assert.match(calls[0].prompt, /TWO distinct/)
  assert.ok(calls[0].items.length <= 8)
  assert.ok(calls[0].items.every(item => item.evidence.length <= 4))
})

test('nothing pending never opens a review session', async () => {
  const binding = state.ensureSession('assert-idle', { cwd: path.join(home, 'assert-idle'), agentPreset: 'coding' })
  state.setSessionBinding('assert-idle', { lastTurnAt: new Date(NOW - 3_600_000).toISOString(), domain: 'coding' })
  state.savePrivateIndex(binding.libraryId, { entries: {
    plain: { title: 'note', content: 'ok', status: 'active', layer: 'long_term', visibility: 'shared', domain: 'coding' },
  } })
  const calls = []
  const result = await runAnchorReviewPass({}, { now: NOW, capture, review: async (_ctx, args) => { calls.push(args); return answer(args.items) } })
  assert.equal(calls.length, 0, 'no pending name means no model call')
  assert.equal(result.reviewed, 0)
  assert.equal(result.confirmed + result.dismissed + result.held + result.failed, 0)
})

test('a new candidate is created only after verified review, never from statistics alone', async () => {
  const binding = fixture('assert-create', { entity: false })
  assert.equal(graph.listEntities({ libraryId: binding.libraryId }).total, 0)
  const result = await runAnchorReviewPass({}, { now: NOW, capture, review: async (_ctx, args) => answer(args.items) })
  assert.equal(result.confirmed, 1)
  assert.equal(graph.listEntities({ libraryId: binding.libraryId }).items.find(row => row.name.toLowerCase() === 'harborlin').status, 'confirmed')
})

test('dismissed and uncertain names persist, stop repeated model calls and reopen on changed evidence', async () => {
  const binding = fixture('assert-hold')
  let calls = 0
  const review = async (_ctx, args) => { calls++; return answer(args.items, { result: 'hold', confidence: .5 }) }
  await runAnchorReviewPass({}, { now: NOW, capture, review })
  assert.ok(Object.keys(readAnchorReviews(binding.libraryId).items).length)
  const queue = generateAnchorCandidates({ libraryId: binding.libraryId })
  assert.equal(queue.entities.provisional.find(row => row.id === binding.person.id).reviewResult, 'hold')
  await runAnchorReviewPass({}, { now: NOW + 20 * 60_000, capture, review })
  assert.equal(calls, 1)
  const index = state.loadPrivateIndex(binding.libraryId)
  index.entries.one.accessCount = 100
  state.savePrivateIndex(binding.libraryId, index)
  await runAnchorReviewPass({}, { now: NOW + 40 * 60_000, capture, review })
  assert.equal(calls, 1, 'access counters are not new evidence')
  const changed = state.loadPrivateIndex(binding.libraryId)
  changed.entries.one.content += ' HarborLin is now the laboratory director.'
  state.savePrivateIndex(binding.libraryId, changed)
  // 改名证据变了也要等下一个复核间隔（默认 12 小时）：5 分钟的重排正是"一直在花钱"
  // 的来源，改成按间隔后同一批结论不会因为内容微调就重开。
  await runAnchorReviewPass({}, { now: NOW + 60 * 60_000, capture, review })
  assert.equal(calls, 1, 'changed evidence waits for the scheduled interval')
  await runAnchorReviewPass({}, { now: NOW + 13 * 60 * 60_000, capture, review })
  assert.equal(calls, 2)
})

test('invented quotes, wrong types and low confidence never confirm an entity', async () => {
  for (const [label, patch] of [['quote', { evidence: [{ memoryId: 'one', quote: 'HarborLin explicitly confirmed this invented quotation.' }] }],
    ['kind', { kind: 'place' }], ['confidence', { confidence: .89 }]]) {
    const binding = fixture('assert-guard-' + label)
    const result = await runAnchorReviewPass({}, { now: NOW, capture, review: async (_ctx, args) => answer(args.items, patch) })
    assert.equal(result.confirmed, 0, label)
    assert.equal(graph.listEntities({ libraryId: binding.libraryId }).items[0].status, 'provisional', label)
    state.setSessionBinding(binding.sessionId, { useLibrary: false })
  }
})

test('changed evidence and changed parent scope during the model call reject the answer', async () => {
  for (const type of ['entry', 'scope']) {
    const binding = fixture('assert-race-' + type)
    const result = await runAnchorReviewPass({}, { now: NOW, capture, review: async (_ctx, args) => {
      if (type === 'entry') {
        const index = state.loadPrivateIndex(binding.libraryId)
        index.entries.one.content += ' Changed during review.'
        state.savePrivateIndex(binding.libraryId, index)
      } else state.setSessionBinding(binding.sessionId, { memoryContext: { worldId: 'changed-world' } })
      return answer(args.items)
    } })
    assert.equal(result.confirmed, 0, type)
    assert.equal(graph.listEntities({ libraryId: binding.libraryId }).items[0].status, 'provisional')
    state.setSessionBinding(binding.sessionId, { useLibrary: false })
  }
})

test('manual cancellation, hold or draft edits during a model call take precedence', async () => {
  for (const decision of ['dismiss', 'hold', 'edit']) {
    const binding = fixture('assert-human-race-' + decision, { entity: decision !== 'edit' })
    const candidate = binding.person ? { entityId: binding.person.id } : { term: generateAnchorCandidates({ libraryId: binding.libraryId }).tiers.tier1
      .concat(generateAnchorCandidates({ libraryId: binding.libraryId }).tiers.tier2).find(row => row.term.toLowerCase() === 'harborlin').term }
    const result = await runAnchorReviewPass({}, { now: NOW, capture, review: async (_ctx, args) => {
      const proof = getAnchorCandidateEvidence({ libraryId: binding.libraryId, ...candidate })
      resolveAnchorReview({ libraryId: binding.libraryId, ...candidate, result: decision, reviewToken: proof.reviewToken, confirmed: true,
        ...(decision === 'edit' ? { draft: { name: 'Harbor Laboratory', kind: 'org', aliases: [] } } : {}) })
      return answer(args.items)
    } })
    assert.equal(result.confirmed, 0, decision)
    assert.ok(graph.listEntities({ libraryId: binding.libraryId }).items.every(row => row.status === 'provisional'))
    const queue = generateAnchorCandidates({ libraryId: binding.libraryId })
    if (decision === 'edit') assert.equal([...queue.tiers.tier1, ...queue.tiers.tier2].find(row => row.term === candidate.term).draft.name, 'Harbor Laboratory')
    else assert.equal(queue.entities.provisional.find(row => row.id === binding.person.id).reviewResult, decision)
    state.setSessionBinding(binding.sessionId, { useLibrary: false })
  }
})

test('secret, restricted and foreign-domain evidence never reaches the model', async () => {
  const binding = fixture('assert-private')
  const index = state.loadPrivateIndex(binding.libraryId)
  index.entries.one.visibility = 'secret'
  index.entries.two.domain = 'rp'
  index.entries.other.disclosure = 'only_if_asked'
  state.savePrivateIndex(binding.libraryId, index)
  const calls = []
  await runAnchorReviewPass({}, { now: NOW, capture, review: async (_ctx, args) => { calls.push(args); return answer(args.items) } })
  assert.ok(calls.every(args => args.items.every(item => item.evidence.length === 0)))
})

test('disabled, busy and archived sessions do not call a model; failure backs off and redacts secrets', async () => {
  const binding = fixture('assert-controls')
  let calls = 0
  const review = async () => { calls++; throw new Error('API_KEY=sk-test-secret-123456789012345') }
  const options = { now: NOW, capture, review }
  state.updateSettings({ autoReviewAnchors: false })
  assert.equal((await runAnchorReviewPass({}, options)).skipped, 'disabled')
  state.updateSettings({ autoReviewAnchors: true })
  await runAnchorReviewPass({ get: () => ({ get: () => ({ status: 'running' }) }) }, options)
  assert.equal(calls, 0)
  await runAnchorReviewPass({}, options)
  assert.equal(calls, 1)
  assert.match(state.getSessionBinding(binding.sessionId).lastAnchorReviewError, /REDACTED/)
  await runAnchorReviewPass({}, { ...options, now: NOW + 60_000 })
  assert.equal(calls, 1)
  state.archiveLibrary(binding.libraryId)
  await runAnchorReviewPass({}, { ...options, now: NOW + 3_600_000 })
  assert.equal(calls, 1)
})

test('orphaned internal consolidation bindings never trigger anchor review snapshots', async () => {
  const binding = fixture('assert-internal', { entity: false })
  const owner = state.getSessionBinding(binding.sessionId)
  state.setSessionBinding(binding.sessionId, { useLibrary: false })
  state.setSessionBinding('memu-consolidate-orphan', {
    libraryId: owner.libraryId, scopeKey: owner.scopeKey, useLibrary: true, useGlobal: false,
    memoryOwnerSessionId: binding.sessionId, anchorReviewRetryAt: new Date(NOW - 60_000).toISOString(),
  })
  let captured = 0, reviewed = 0
  const result = await runAnchorReviewPass({}, { now: NOW,
    capture: async () => { captured++; return { ok: true, events: [] } },
    review: async () => { reviewed++; return { ok: true, results: [] } },
  })
  assert.equal(captured, 0, 'an internal worker with no live transcript is filtered before capture')
  assert.equal(reviewed, 0)
  assert.equal(result.reviewed, 0)
})

test('snapshot not-found retires the binding while a transient snapshot failure backs off', async () => {
  const gone = fixture('assert-snapshot-gone')
  let captures = 0
  const goneCapture = async () => {
    captures++
    return { ok: false, reasonCode: 'observe-failed', error: `session "${gone.sessionId}" not found` }
  }
  await runAnchorReviewPass({}, { now: NOW, capture: goneCapture, review: async () => { throw new Error('must not call model') } })
  const retired = state.getSessionBinding(gone.sessionId)
  assert.equal(retired.sessionGone, true)
  assert.equal(retired.lastAnchorReviewError, null)
  assert.equal(retired.anchorReviewRetryAt, null)
  assert.equal(retired.lastSleepError, null)
  await runAnchorReviewPass({}, { now: NOW + 2 * 3_600_000, capture: goneCapture, review: async () => answer([]) })
  assert.equal(captures, 1, 'a deleted conversation is not retried hourly')

  const transient = fixture('assert-snapshot-transient')
  let transientCaptures = 0
  const transientCapture = async () => {
    transientCaptures++
    return { ok: false, reasonCode: 'observe-failed', error: 'host session lease unavailable' }
  }
  await runAnchorReviewPass({}, { now: NOW, capture: transientCapture, review: async () => answer([]) })
  const backedOff = state.getSessionBinding(transient.sessionId)
  assert.notEqual(backedOff.sessionGone, true)
  assert.equal(backedOff.lastAnchorReviewError, 'observe-failed')
  assert.ok(Date.parse(backedOff.anchorReviewRetryAt) > NOW)
  await runAnchorReviewPass({}, { now: NOW + 60_000, capture: transientCapture, review: async () => answer([]) })
  assert.equal(transientCaptures, 1, 'the hourly backoff suppresses an immediate retry')
})

test('manual dismiss and restore use evidence revisions and preserve the entity and memory bodies', () => {
  const binding = fixture('assert-manual')
  const args = { libraryId: binding.libraryId, entityId: binding.person.id }
  const before = state.loadPrivateIndex(binding.libraryId)
  const evidence = getAnchorCandidateEvidence(args)
  assert.equal(evidence.total, 2)
  assert.ok(evidence.items.every(item => item.preview && item.source))
  assert.throws(() => resolveAnchorReview({ ...args, result: 'dismiss', reviewToken: evidence.reviewToken }), /explicit/)
  resolveAnchorReview({ ...args, result: 'dismiss', reviewToken: evidence.reviewToken, confirmed: true })
  assert.equal(generateAnchorCandidates({ libraryId: binding.libraryId }).entities.provisional[0].reviewResult, 'dismiss')
  assert.equal(graph.listEntities({ libraryId: binding.libraryId }).items[0].status, 'provisional')
  assert.deepEqual(state.loadPrivateIndex(binding.libraryId), before)
  resolveAnchorReview({ ...args, result: 'restore', reviewToken: evidence.reviewToken, confirmed: true })
  assert.equal(generateAnchorCandidates({ libraryId: binding.libraryId }).entities.provisional[0].reviewResult, null)
  resolveAnchorReview({ ...args, result: 'hold', reviewToken: evidence.reviewToken, confirmed: true })
  assert.equal(generateAnchorCandidates({ libraryId: binding.libraryId }).entities.provisional[0].reviewResult, 'hold')
  const changed = state.loadPrivateIndex(binding.libraryId)
  changed.entries.one.content += ' New identity evidence.'
  state.savePrivateIndex(binding.libraryId, changed)
  assert.throws(() => resolveAnchorReview({ ...args, result: 'dismiss', reviewToken: evidence.reviewToken, confirmed: true }), error => error.code === 'ANCHOR_REVIEW_CHANGED')
})

test('prepared evidence preserves CJK normalization, Latin boundaries and review signatures', async () => {
  const { anchorReviewSnapshot, prepareAnchorReviewRows } = await import('../lib/auto-link/review-state.js')
  const { mentionCount } = await import('../lib/auto-link/normalize.js')
  const entries = Object.fromEntries([
    ['a', '小·檀来到书店。HarborLin greets yuike.dev.'],
    ['b', '小 檀走回车站。harborline and yuike.devops are different.'],
    ['c', 'ＨａｒｂｏｒＬｉｎ arrived with 小檀。'],
    ['d', 'Unrelated linked memory.'],
    ['e', '小檀 HarborLin yuike.dev', { visibility: 'secret' }],
  ].map(([id, content, patch]) => [id, { title: '', content, status: 'active', visibility: 'shared', ...patch,
    ...(id === 'd' ? { links: [{ to: 'entity-proof' }] } : {}) }]))
  const index = { entries }, preparedRows = prepareAnchorReviewRows({ index })
  for (const name of ['小檀', 'HarborLin', 'yuike.dev', 'absent', '']) {
    const entity = { id: 'entity-proof', name, aliases: [], kind: 'person', status: 'provisional' }
    const snapshot = anchorReviewSnapshot({ index, entity, preparedRows })
    assert.deepEqual(snapshot.rows.map(row => row.id), Object.entries(entries)
      .filter(([, entry]) => entry.visibility !== 'secret' && (entry.links?.some(link => link.to === entity.id)
        || mentionCount(entry.title + '\n' + entry.content, name) > 0)).map(([id]) => id).sort())
    assert.deepEqual(snapshot, anchorReviewSnapshot({ index, entity }))
  }
})

test('candidate evidence cannot escape a session library or its private context', () => {
  const own = fixture('assert-scoped-evidence')
  const foreign = fixture('assert-foreign-evidence')
  const exec = { agent: { session: { header: { id: own.sessionId } } } }
  assert.throws(() => getAnchorCandidateEvidence({ exec, libraryId: foreign.libraryId, entityId: foreign.person.id }), /bound|library|access/i)
  const index = state.loadPrivateIndex(own.libraryId)
  index.entries.one.visibility = 'secret'
  index.entries.two.context = { worldId: 'hidden-world' }
  state.savePrivateIndex(own.libraryId, index)
  state.setSessionBinding(own.sessionId, { memoryContext: { worldId: 'visible-world' } })
  assert.throws(() => getAnchorCandidateEvidence({ exec, libraryId: own.libraryId, entityId: own.person.id }), /inaccessible/)
})

test('editing a candidate persists its draft without creating or confirming an entity', () => {
  const binding = fixture('assert-draft', { entity: false })
  const term = [...generateAnchorCandidates({ libraryId: binding.libraryId }).tiers.tier1,
    ...generateAnchorCandidates({ libraryId: binding.libraryId }).tiers.tier2].find(row => row.term.toLowerCase() === 'harborlin').term
  const args = { libraryId: binding.libraryId, term }
  const proof = getAnchorCandidateEvidence(args)
  resolveAnchorReview({ ...args, result: 'edit', reviewToken: proof.reviewToken, confirmed: true,
    draft: { name: 'Harbor Laboratory', kind: 'org', aliases: ['Harbor Lab'] } })
  const queue = generateAnchorCandidates({ libraryId: binding.libraryId })
  const edited = [...queue.tiers.tier1, ...queue.tiers.tier2].find(row => row.term === term)
  assert.equal(edited.draft.name, 'Harbor Laboratory')
  assert.equal(edited.draft.kind, 'org')
  assert.equal(edited.reviewResult, null)
  assert.equal(graph.listEntities({ libraryId: binding.libraryId }).total, 0)
})

test('provisional type correction preserves memory text and keeps person links consistent', () => {
  const binding = fixture('assert-kind')
  const entity = graph.listEntities({ libraryId: binding.libraryId, entityId: binding.person.id }).items[0]
  const before = state.loadPrivateIndex(binding.libraryId).entries.one.content
  graph.renameEntity({ libraryId: binding.libraryId, entityId: entity.id, name: entity.name, aliases: [], kind: 'thing', expectedUpdatedAt: entity.updatedAt })
  assert.equal(graph.listEntities({ libraryId: binding.libraryId }).items[0].kind, 'thing')
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries.one.links[0].kind, 'relation')
  assert.equal(state.loadPrivateIndex(binding.libraryId).entries.one.content, before)
  graph.confirmEntities({ libraryId: binding.libraryId, entityIds: [entity.id] })
  assert.throws(() => graph.renameEntity({ libraryId: binding.libraryId, entityId: entity.id, name: entity.name, aliases: [], kind: 'person' }), /only provisional/)
})
