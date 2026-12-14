import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-merge-review-'))
process.env.DSH_MEMU_HOME = home
const state = await import('../lib/state.js')
const graph = await import('../lib/graph.js')
const { dispatch } = await import('../lib/rpc.js')
const { indexDir, writeJson } = await import('../lib/paths.js')
const { registerTools } = await import('../lib/tools.js')
const activity = await import('../lib/activity-log.js')
test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })

function fixture(label) {
  const { id: libraryId } = state.createLibrary({ name: label, cwd: path.join(home, label) })
  const source = graph.createEntity({ libraryId, name: 'Lin', kind: 'person' })
  const target = graph.createEntity({ libraryId, name: 'Lin Mian', kind: 'person' })
  const pair = graph.suggestEntityMerges({ libraryId }).items[0]
  return { libraryId, sourceId: source.id, targetId: target.id, reviewToken: pair.reviewToken }
}

function addEvidence(libraryId, sourceId, targetId, { count = 2, hidden = false } = {}) {
  const entries = {}
  for (let i = 0; i < count; i += 1) {
    const id = `mem-review-${labelId(libraryId)}-${hidden ? 'hidden' : 'visible'}-${i}`
    entries[id] = {
      title: `Evidence ${i} for identity`,
      content: `The story explicitly records the same person at scene ${i}. ${'Visible detail '.repeat(18)}`,
      status: 'active', layer: 'long_term', visibility: hidden ? 'secret' : 'shared', domain: 'rp',
      ...(hidden ? { context: { characterId: 'hidden' } } : {}),
      links: [{ to: sourceId, kind: 'person' }, { to: targetId, kind: 'person' }],
    }
  }
  const file = path.join(indexDir(), `${libraryId}.json`)
  const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { version: 1, entries: {} }
  current.entries = { ...current.entries, ...entries }
  state.savePrivateIndex(libraryId, current)
}

function labelId(value) { return value.replace(/[^a-z0-9]/giu, '').slice(-12) }

function entityTools() {
  const tools = []
  const dispose = registerTools({ tools: { register: tool => { tools.push(tool); return () => {} } }, logger: { warn() {} } }, {
    only: ['memu_private_entity_merge_suggest', 'memu_private_entity_merge_decide'],
  })
  return { tools, dispose }
}

function workerExec(libraryId) {
  const sessionId = `entity-merge-worker-${labelId(libraryId)}`
  state.setSessionBinding(sessionId, { libraryId, scopeKey: state.getLibrary(libraryId)?.scopeKey,
    useLibrary: true, useGlobal: false, memoryContext: {} })
  return { agent: { session: { header: { id: sessionId } } } }
}

test('automatic entity review skips mixed visibility references but leaves the manual candidate available', () => {
  const { libraryId, sourceId, targetId } = fixture('mixed-visibility')
  const exec = workerExec(libraryId)
  const options = { libraryId, exec, reviewState: 'model', blockedReviewKeys: new Set() }
  addEvidence(libraryId, sourceId, targetId)
  assert.equal(graph.suggestEntityMerges(options).items.length, 1)
  addEvidence(libraryId, sourceId, targetId, { hidden: true })
  assert.equal(graph.suggestEntityMerges(options).items.length, 0)
  assert.equal(graph.suggestEntityMerges({ libraryId }).items.length, 1)
})

test('a real RPC decision persists, removes the actual pair and can restore it in reverse order', async () => {
  const args = fixture('persist')
  const before = graph.graphExport(args.libraryId)
  const pair = { sourceId: args.sourceId, targetId: args.targetId, reason: 'containment', reviewToken: args.reviewToken }
  assert.deepEqual(graph.suggestEntityMerges(args).items, [pair])
  await dispatch({}, 'setEntityMergeRejection', { ...args, rejected: true, confirmed: true })
  const reviewed = await dispatch({}, 'suggestEntityMerges', args)
  assert.deepEqual(reviewed.items, [])
  assert.deepEqual(reviewed.rejectedItems, [pair])
  assert.equal(reviewed.total, 0)
  assert.equal(reviewed.rejectedTotal, 1)
  assert.deepEqual(graph.graphExport(args.libraryId), before, 'portable graph export excludes local review preferences')
  state.flushState()
  const moduleUrl = new URL('../lib/graph.js', import.meta.url).href
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const graph = await import(${JSON.stringify(moduleUrl)}); console.log(JSON.stringify(graph.suggestEntityMerges(${JSON.stringify(args)})))`],
  { env: { ...process.env, DSH_MEMU_HOME: home }, encoding: 'utf8', timeout: 30_000 })
  assert.equal(child.status, 0, child.stderr)
  assert.equal(JSON.parse(child.stdout.trim()).rejectedTotal, 1, 'a fresh process reads the persistent decision')
  await dispatch({}, 'setEntityMergeRejection', { ...args, sourceId: args.targetId, targetId: args.sourceId, rejected: false, confirmed: true })
  assert.deepEqual(graph.suggestEntityMerges(args).items, [pair])
  assert.equal(graph.suggestEntityMerges(args).rejectedTotal, 0)
})

test('detailed review returns names, linked memory summaries, exact evidence count and a bounded preview', () => {
  const args = fixture('detailed-evidence')
  addEvidence(args.libraryId, args.sourceId, args.targetId, { count: 8 })
  const result = graph.suggestEntityMergeReviews(args)
  assert.equal(result.items.length, 1)
  const pair = result.items[0]
  assert.equal(pair.source.name, 'Lin')
  assert.equal(pair.target.name, 'Lin Mian')
  assert.equal(pair.reason, 'containment')
  assert.equal(pair.source.memoryCount, 8, 'total evidence count remains exact despite capped details')
  assert.equal(pair.source.memories.length, 6)
  assert.equal(pair.source.memoriesTruncated, true)
  assert.ok(pair.source.memories.every(memory => memory.preview.length <= 180))
  assert.ok(pair.source.memories[0].preview.includes('same person'))
  assert.equal(pair.reviewToken, args.reviewToken)
})

test('session evidence review omits hidden and context-invisible entity candidates and summaries', () => {
  const { id: libraryId, scopeKey } = state.createLibrary({ name: 'session-evidence', cwd: path.join(home, 'session-evidence') })
  const sessionId = 'merge-review-visible-session'
  state.setSessionBinding(sessionId, { libraryId, scopeKey, useLibrary: true, useGlobal: false,
    memoryContext: { characterId: 'visible' } })
  const visibleA = graph.createEntity({ libraryId, name: 'Visible Rae', kind: 'person' })
  const visibleB = graph.createEntity({ libraryId, name: 'Visible Rae Harbor', kind: 'person' })
  const hiddenA = graph.createEntity({ libraryId, name: 'Secret Rae', kind: 'person' })
  const hiddenB = graph.createEntity({ libraryId, name: 'Secret Rae Harbor', kind: 'person' })
  addEvidence(libraryId, visibleA.id, visibleB.id)
  addEvidence(libraryId, hiddenA.id, hiddenB.id, { hidden: true })
  const result = graph.suggestEntityMergeReviews({ exec: { agent: { session: { header: { id: sessionId } } } }, libraryId })
  const serialized = JSON.stringify(result)
  assert.equal(result.items.length, 1)
  assert.equal(serialized.includes('Secret Rae'), false)
  assert.equal(serialized.includes('same person at scene'), true)
  assert.equal(serialized.includes('mem-review-'), true)
})

test('worker low-confidence merge becomes hold without changing graph and leaves a visible audit signal', async () => {
  const args = fixture('worker-hold')
  addEvidence(args.libraryId, args.sourceId, args.targetId)
  const { tools, dispose } = entityTools()
  try {
    const decide = tools.find(tool => tool.name === 'memu_private_entity_merge_decide')
    const before = graph.graphExport(args.libraryId)
    const reply = JSON.parse(await decide.execute({ source_id: args.sourceId, target_id: args.targetId,
      review_token: args.reviewToken, decision: 'merge', confidence: 0.7,
      reason: 'Evidence is not strong enough to establish identity.' }, workerExec(args.libraryId)))
    assert.equal(reply.decision, 'hold')
    assert.equal(reply.requestedDecision, 'merge')
    assert.equal(reply.pendingUserReview, true)
    assert.deepEqual(graph.graphExport(args.libraryId), before)
    assert.equal(graph.suggestEntityMerges(args).total, 1)
    const event = activity.listEvents({ kind: 'consolidate', libraryId: args.libraryId, limit: 10 })
      .find(row => row.detail?.phase === 'entity-review')
    assert.equal(event?.detail?.actor, 'worker')
    assert.equal(event?.detail?.decision, 'hold')
  } finally { dispose() }
})

test('holds persist only while semantic evidence is unchanged and reject stale credentials', () => {
  const args = fixture('hold-evidence-change')
  addEvidence(args.libraryId, args.sourceId, args.targetId)
  graph.holdEntityMergeReview({ ...args, reason: 'The current evidence is insufficient.', confidence: .5 })
  assert.equal(graph.suggestEntityMerges({ ...args, reviewState: 'model' }).items.length, 0)
  assert.equal(graph.pendingEntityReviewPairs({ ...args, pairs: [args] }).length, 0)
  assert.equal(graph.suggestEntityMergeReviews({ ...args, reviewState: 'human' }).items[0].reviewReason, 'The current evidence is insufficient.')
  state.updatePrivateIndex(args.libraryId, index => {
    for (const entry of Object.values(index.entries)) { entry.recallCount = 15; entry.lastRecalledAt = new Date().toISOString(); entry.updatedAt = new Date().toISOString() }
  })
  assert.equal(graph.suggestEntityMerges({ ...args, reviewState: 'model' }).items.length, 0, 'recall bookkeeping cannot requeue a held pair')
  state.updatePrivateIndex(args.libraryId, index => { Object.values(index.entries)[0].content += ' New identity evidence.' })
  assert.equal(graph.suggestEntityMerges({ ...args, reviewState: 'model' }).items.length, 1)
  assert.equal(graph.suggestEntityMerges({ ...args, reviewState: 'human' }).items.length, 0)
  assert.throws(() => graph.holdEntityMergeReview({ ...args, reviewToken: 'f'.repeat(64), reason: 'Old credentials.', confidence: .4 }), /changed|refresh/)
})

test('worker merges or rejects only through a fresh review token and records its decision', async () => {
  const mergeArgs = fixture('worker-merge')
  addEvidence(mergeArgs.libraryId, mergeArgs.sourceId, mergeArgs.targetId)
  const rejectArgs = fixture('worker-reject')
  addEvidence(rejectArgs.libraryId, rejectArgs.sourceId, rejectArgs.targetId)
  const { tools, dispose } = entityTools()
  try {
    const decide = tools.find(tool => tool.name === 'memu_private_entity_merge_decide')
    const merged = JSON.parse(await decide.execute({ source_id: mergeArgs.sourceId, target_id: mergeArgs.targetId,
      review_token: mergeArgs.reviewToken, decision: 'merge', confidence: 0.92,
      reason: 'Both visible records identify this person as Lin Mian.' }, workerExec(mergeArgs.libraryId)))
    assert.equal(merged.decision, 'merge')
    assert.equal(graph.graphExport(mergeArgs.libraryId).entities[mergeArgs.sourceId], undefined)
    assert.ok(graph.graphExport(mergeArgs.libraryId).entities[mergeArgs.targetId])

    const rejected = JSON.parse(await decide.execute({ source_id: rejectArgs.sourceId, target_id: rejectArgs.targetId,
      review_token: rejectArgs.reviewToken, decision: 'reject', confidence: 0.91,
      reason: 'Visible evidence identifies two separate people.' }, workerExec(rejectArgs.libraryId)))
    assert.equal(rejected.decision, 'reject')
    assert.equal(graph.suggestEntityMerges(rejectArgs).total, 0)
    assert.equal(graph.suggestEntityMerges(rejectArgs).rejectedTotal, 1)
  } finally { dispose() }
})

test('worker merge rejects a stale token after a candidate rename without deleting either entity', async () => {
  const args = fixture('worker-stale')
  addEvidence(args.libraryId, args.sourceId, args.targetId)
  graph.renameEntity({ libraryId: args.libraryId, entityId: args.targetId, name: 'Renamed Lin' })
  const { tools, dispose } = entityTools()
  try {
    const decide = tools.find(tool => tool.name === 'memu_private_entity_merge_decide')
    const reply = await decide.execute({ source_id: args.sourceId, target_id: args.targetId,
      review_token: args.reviewToken, decision: 'merge', confidence: 0.99,
      reason: 'Both visible records identify the same exact person.' }, workerExec(args.libraryId))
    assert.match(reply, /ENTITY_MERGE_CANDIDATE_CHANGED/)
    assert.ok(graph.graphExport(args.libraryId).entities[args.sourceId])
    assert.ok(graph.graphExport(args.libraryId).entities[args.targetId])
  } finally { dispose() }
})

test('review requires confirmation, a boolean decision, two real same-kind candidates and a known library', async () => {
  const args = fixture('validation')
  for (const patch of [{}, { confirmed: false }, { confirmed: true, rejected: 'true' },
    { confirmed: true, rejected: true, reviewToken: undefined },
    { confirmed: true, rejected: true, targetId: args.sourceId },
    { confirmed: true, rejected: true, sourceId: '__proto__' },
    { confirmed: true, rejected: true, sourceId: 'ent-missing' },
    { confirmed: true, rejected: true, libraryId: 'unknown-library' }]) {
    await assert.rejects(dispatch({}, 'setEntityMergeRejection', { ...args, ...patch }))
  }
  const place = graph.createEntity({ libraryId: args.libraryId, name: 'Lin Road', kind: 'place' })
  assert.throws(() => graph.setEntityMergeRejection({ ...args, targetId: place.id, rejected: true, confirmed: true }), /no longer a merge candidate/)
  assert.equal(graph.suggestEntityMerges(args).total, 1)
})

test('a changed name invalidates a decision, while repeated reads and identical decisions do not write', () => {
  const args = fixture('rename')
  graph.setEntityMergeRejection({ ...args, rejected: true, confirmed: true })
  const file = path.join(indexDir(), `${args.libraryId}.entities.json`)
  const before = fs.readFileSync(file, 'utf8')
  graph.setEntityMergeRejection({ ...args, rejected: true, confirmed: true })
  graph.suggestEntityMerges(args)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  graph.renameEntity({ libraryId: args.libraryId, entityId: args.targetId, name: 'Lin Miao' })
  assert.equal(graph.suggestEntityMerges(args).total, 1)
  assert.equal(graph.suggestEntityMerges(args).rejectedTotal, 0)
  const renamed = graph.suggestEntityMerges(args).items[0]
  graph.setEntityMergeRejection({ ...args, reviewToken: renamed.reviewToken, rejected: true, confirmed: true })
  graph.mergeEntities({ libraryId: args.libraryId, targetId: args.targetId, sourceIds: [args.sourceId] })
  assert.equal(graph.suggestEntityMerges(args).rejectedTotal, 0, 'deleted merge sources do not leave visible rejections')
})

test('exclusions are library-local and cannot suppress an equal-name pair in another library', () => {
  const first = fixture('scope-a')
  const second = fixture('scope-b')
  graph.setEntityMergeRejection({ ...first, rejected: true, confirmed: true })
  assert.equal(graph.suggestEntityMerges(first).total, 0)
  assert.equal(graph.suggestEntityMerges(second).total, 1)
})

test('the bounded exclusion store refuses new decisions without evicting existing user decisions', () => {
  const { id: libraryId } = state.createLibrary({ name: 'cap', cwd: path.join(home, 'cap') })
  const entities = { 'ent-base': { id: 'ent-base', kind: 'person', name: 'Lin' } }
  const mergeRejections = {}
  for (let i = 0; i <= 1000; i += 1) {
    const id = `ent-pair-${String(i).padStart(4, '0')}`
    const name = `Lin ${i}`
    entities[id] = { id, kind: 'person', name }
    if (i === 1000) continue
    const rows = [['ent-base', 'person', 'lin'], [id, 'person', name.toLowerCase().replace(/\s/g, '')]]
    mergeRejections[JSON.stringify(rows.map(row => row[0]))] = {
      sourceId: 'ent-base', targetId: id,
      signature: createHash('sha256').update(JSON.stringify(rows)).digest('hex'), updatedAt: new Date().toISOString(),
    }
  }
  const file = path.join(indexDir(), `${libraryId}.entities.json`)
  writeJson(file, { version: 1, entities, relationships: {}, mergeRejections })
  const before = fs.readFileSync(file, 'utf8')
  const signature = index => {
    const id = `ent-pair-${String(index).padStart(4, '0')}`
    const pairSignature = createHash('sha256').update(JSON.stringify([['ent-base', 'person', 'lin'], [id, 'person', `lin${index}`]])).digest('hex')
    return createHash('sha256').update(JSON.stringify([libraryId, pairSignature])).digest('hex')
  }
  const args = { libraryId, sourceId: 'ent-base', targetId: 'ent-pair-1000', rejected: true, confirmed: true, reviewToken: signature(1000) }
  assert.throws(() => graph.setEntityMergeRejection(args), /1000-pair limit/)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  graph.setEntityMergeRejection({ ...args, targetId: 'ent-pair-0000', reviewToken: signature(0), rejected: false })
  graph.setEntityMergeRejection(args)
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')).mergeRejections
  assert.equal(Object.keys(stored).length, 1000)
  assert.equal(Object.values(stored).some(row => row.targetId === 'ent-pair-0000'), false)
  assert.equal(Object.values(stored).some(row => row.targetId === 'ent-pair-1000'), true)
})

test('a queued decision rejects renamed or cross-library candidates and does not sign an unseen identity', async () => {
  const args = fixture('queued-rename')
  await dispatch({}, 'renameEntity', { libraryId: args.libraryId, entityId: args.targetId, name: 'Lin Miao' })
  await assert.rejects(dispatch({}, 'setEntityMergeRejection', { ...args, rejected: true, confirmed: true }), { code: 'ENTITY_MERGE_CANDIDATE_CHANGED' })
  await assert.rejects(dispatch({}, 'mergeEntities', {
    libraryId: args.libraryId, targetId: args.targetId, sourceIds: [args.sourceId], reviewToken: args.reviewToken,
  }), { code: 'ENTITY_MERGE_CANDIDATE_CHANGED' })
  assert.ok(graph.graphExport(args.libraryId).entities[args.sourceId], 'a stale merge must preserve its source entity')
  assert.equal(graph.suggestEntityMerges(args).rejectedTotal, 0)
  const newPair = graph.suggestEntityMerges(args).items[0]
  assert.notEqual(newPair.reviewToken, args.reviewToken)
  await dispatch({}, 'setEntityMergeRejection', { ...args, ...newPair, rejected: true, confirmed: true })
  await dispatch({}, 'renameEntity', { libraryId: args.libraryId, entityId: args.targetId, name: 'Lin Mian' })
  await assert.rejects(dispatch({}, 'setEntityMergeRejection', { ...args, ...newPair, rejected: false, confirmed: true }), { code: 'ENTITY_MERGE_CANDIDATE_CHANGED' })
  const other = fixture('queued-other-library')
  await assert.rejects(dispatch({}, 'setEntityMergeRejection', { ...other, reviewToken: args.reviewToken, rejected: true, confirmed: true }), { code: 'ENTITY_MERGE_CANDIDATE_CHANGED' })
  assert.equal(graph.suggestEntityMerges(other).rejectedTotal, 0)
})

function scanFixture(label, count, name) {
  const { id: libraryId } = state.createLibrary({ name: label, cwd: path.join(home, label) })
  const entities = Object.fromEntries(Array.from({ length: count }, (_, i) => {
    const id = `ent-scan-${String(i).padStart(4, '0')}`
    return [id, { id, name: name(i), kind: 'person', status: 'confirmed' }]
  }))
  const file = path.join(indexDir(), `${libraryId}.entities.json`)
  writeJson(file, { version: 1, entities, relationships: {} })
  return { libraryId, file }
}

test('bounded cursor traversal has no lost or repeated candidate pairs and never claims a partial total is exact', () => {
  const count = 92
  const { libraryId, file } = scanFixture('scan-dense', count, i => `Person ${String(i).padStart(3, '0')}`)
  const before = fs.readFileSync(file)
  let cursor
  let previous = 0
  const pairs = new Set()
  let pages = 0
  for (;;) {
    const page = graph.suggestEntityMerges({ libraryId, cursor })
    assert.equal(page.total, null, 'a traversal batch cannot claim the complete global total')
    assert.equal(page.totalExact, false)
    assert.equal(page.scanStart, previous)
    assert.ok(page.batchComparisons > 0 && page.batchComparisons <= graph.MERGE_SCAN_PAIR_LIMIT)
    assert.equal(page.scannedPairs, previous + page.batchComparisons)
    assert.equal(page.discoveredTotal, page.items.length)
    assert.ok(page.items.length <= 20)
    for (const pair of page.items) {
      const key = JSON.stringify([pair.sourceId, pair.targetId].sort())
      assert.equal(pairs.has(key), false, 'cursor pages must not repeat a pair')
      pairs.add(key)
    }
    previous = page.scannedPairs
    pages += 1
    if (page.scanComplete) { assert.equal(page.nextCursor, null); break }
    assert.ok(page.nextCursor)
    cursor = page.nextCursor
    assert.ok(pages < 300)
  }
  assert.equal(pairs.size, count * (count - 1) / 2, 'all three-digit names in this fixture differ by at most two edits')
  assert.equal(previous, count * (count - 1) / 2)
  assert.ok(pages > 1)
  assert.deepEqual(fs.readFileSync(file), before, 'all scan pages remain read-only')
})

test('an empty partial batch is unknown, and cursors reject malformed, changed or foreign snapshots', () => {
  const fixture = scanFixture('scan-sparse', 96, i => createHash('sha256').update(`unique-${i}`).digest('hex'))
  const first = graph.suggestEntityMerges(fixture)
  assert.deepEqual(first.items, [])
  assert.equal(first.total, null)
  assert.equal(first.totalExact, false)
  assert.equal(first.scanComplete, false)
  assert.equal(first.batchComparisons, graph.MERGE_SCAN_PAIR_LIMIT)
  assert.ok(first.nextCursor)
  for (const cursor of [{}, 'bad', 'x'.repeat(181), first.nextCursor.replace(/\.\d+\.\d+$/, '.99999.0')]) {
    assert.throws(() => graph.suggestEntityMerges({ ...fixture, cursor }), { code: 'ENTITY_MERGE_SCAN_STALE' })
  }
  const other = scanFixture('scan-foreign', 96, i => createHash('sha256').update(`unique-${i}`).digest('hex'))
  assert.throws(() => graph.suggestEntityMerges({ ...other, cursor: first.nextCursor }), { code: 'ENTITY_MERGE_SCAN_STALE' })
  const stored = JSON.parse(fs.readFileSync(fixture.file, 'utf8'))
  stored.entities['ent-scan-0000'].name = 'Renamed'
  writeJson(fixture.file, stored)
  assert.throws(() => graph.suggestEntityMerges({ ...fixture, cursor: first.nextCursor }), { code: 'ENTITY_MERGE_SCAN_STALE' })
  const dense = scanFixture('scan-rejection-change', 96, i => `Person ${String(i).padStart(3, '0')}`)
  const page = graph.suggestEntityMerges(dense)
  graph.setEntityMergeRejection({ ...dense, ...page.items[0], rejected: true, confirmed: true })
  assert.throws(() => graph.suggestEntityMerges({ ...dense, cursor: page.nextCursor }), { code: 'ENTITY_MERGE_SCAN_STALE' })
  assert.equal(graph.suggestEntityMerges(dense).items.some(pair => pair.reviewToken === page.items[0].reviewToken), false)
})
