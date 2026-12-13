import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-graph-session-auth-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const state = await import('../lib/state.js')
const graph = await import('../lib/graph.js')
const suppression = await import('../lib/auto-link/suppression.js')
const { registerRpc } = await import('../lib/rpc.js')
const { indexDir } = await import('../lib/paths.js')

const routes = []
const authorization = { calls: 0, requests: [], allowed: true }
registerRpc({
  inject: (_deps, build) => build({
    effect: fn => { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
    webServer: { register: route => { routes.push(route); return () => {} } },
    connection: {
      requestRejection: () => undefined,
      authorizeLibrary: async (_request, details) => {
        authorization.calls += 1
        authorization.requests.push(details)
        return authorization.allowed
      },
    },
    logger: {},
  }),
})
const route = routes.find(item => item.path === '/dsh-memu-memory')
assert.equal(typeof route?.handler, 'function')

test.after(() => {
  try { state.flushState() } finally { fs.rmSync(home, { recursive: true, force: true }) }
})

function response() {
  const chunks = []
  let finish
  const done = new Promise(resolve => { finish = resolve })
  return {
    status: 0,
    headersSent: false,
    done,
    writeHead(status, headers = {}) { this.status = status; this.headersSent = true; this.headers = headers },
    write(chunk) { if (chunk) chunks.push(Buffer.from(chunk)); return true },
    end(chunk) { if (chunk) chunks.push(Buffer.from(chunk)); finish() },
    get text() { return Buffer.concat(chunks).toString('utf8') },
  }
}

async function post(method, payload) {
  const res = response()
  const envelope = { type: 'client-request', rpcId: crypto.randomUUID(), method, payload }
  const req = {
    method: 'POST', url: `/dsh-memu-memory/${method}`, headers: {},
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(envelope)) },
  }
  await route.handler(req, res)
  await res.done
  assert.equal(res.status, 200, `${method} uses the registered HTTP RPC route`)
  return JSON.parse(res.text).result
}

function entityFile(libraryId) { return path.join(indexDir(), `${libraryId}.entities.json`) }
function privateIndexFile(libraryId) { return path.join(indexDir(), `${libraryId}.json`) }
function suppressionFile(libraryId) { return path.join(indexDir(), `${libraryId}.link-suppression.json`) }

function snapshot(libraryId) {
  return Object.fromEntries([entityFile(libraryId), privateIndexFile(libraryId), suppressionFile(libraryId)].map(file => [
    path.basename(file), fs.existsSync(file) ? fs.readFileSync(file) : null,
  ]))
}

function assertSnapshot(libraryId, before, message) {
  const after = snapshot(libraryId)
  for (const file of Object.keys(before)) {
    if (before[file] === null) assert.equal(after[file], null, `${message}: ${file} remains absent`)
    else assert.deepEqual(after[file], before[file], `${message}: ${file} bytes are unchanged`)
  }
}

function memory(title, content, { visibility = 'shared', context, links = [] } = {}) {
  return {
    title, content, status: 'active', layer: 'long_term', domain: 'rp', visibility,
    disclosure: 'can_tell', source: 'user_said', ...(context ? { context } : {}), links,
    createdAt: '2026-11-30T00:00:00.000Z', updatedAt: '2026-11-30T00:00:00.000Z',
  }
}

function makeLink(to, source = 'user') {
  return { to, kind: 'person', note: 'Synthetic authorization fixture reference.', confidence: 0.9, source }
}

function makeFixture(label = 'fixture') {
  const library = state.createLibrary({ name: `graph-session-auth-${label}`, cwd: path.join(home, label) })
  const sessionId = `graph-auth-session-${crypto.randomUUID()}`
  state.setSessionBinding(sessionId, {
    libraryId: library.id, scopeKey: library.scopeKey, useLibrary: true, useGlobal: false,
    domainOverride: 'rp', memoryContext: { characterId: 'authorized-character' },
  })
  const makePair = (prefix, names, status = 'confirmed') => names.map(name => graph.createEntity({
    libraryId: library.id, name, kind: 'person', status, confirmedBy: 'user', origin: 'user',
  }))
  const visible = makePair('visible', ['Visible Harbor', 'Visible Harbor Annex'])
  const secret = makePair('secret', ['Secret Harbor', 'Secret Harbor Annex'], 'provisional')
  const context = makePair('context', ['Context Harbor', 'Context Harbor Annex'], 'provisional')
  const linkAll = (memoryId, entities) => entities.forEach(entity => graph.linkEntries({
    libraryId: library.id, fromId: memoryId, toId: entity.id, kind: 'person', note: 'Synthetic authorization fixture reference.', source: 'user',
  }))
  const entries = {
    'mem-visible-source': memory('Visible Harbor and Visible Harbor Annex', 'Visible Harbor met Visible Harbor Annex.', { links: visible.map(entity => makeLink(entity.id)) }),
    'mem-secret-source': memory('Secret Harbor and Secret Harbor Annex', 'Secret Harbor met Secret Harbor Annex.', { visibility: 'secret', links: secret.map(entity => makeLink(entity.id)) }),
    'mem-context-source': memory('Context Harbor and Context Harbor Annex', 'Context Harbor met Context Harbor Annex.', {
      context: { characterId: 'other-character' }, links: context.map(entity => makeLink(entity.id)),
    }),
    'mem-visible-auto': memory('Visible automatic edge', 'A visible automatic link exists.', {
      links: [makeLink(visible[0].id, 'auto')],
    }),
  }
  state.savePrivateIndex(library.id, { version: 1, entries })
  suppression.addSuppression(library.id, [{ from: 'mem-visible-source', to: visible[0].id, kind: 'person', rule: 'fixture' }])
  return { library, libraryId: library.id, sessionId, visible, secret, context }
}

function sessionPayload(fixture, extra = {}) {
  return { libraryId: fixture.libraryId, sessionId: fixture.sessionId, ...extra }
}

function assertGenericDenied(actual, missing, label) {
  assert.equal(actual.ok, false, `${label}: hidden target is rejected`)
  assert.equal(missing.ok, false, `${label}: missing target is rejected`)
  assert.deepEqual(actual.error, missing.error, `${label}: hidden and missing targets have equivalent errors`)
}

for (const group of ['secret', 'context']) {
  test(`${group}-only entity ids cannot be renamed, force-deleted, confirmed, merged or reviewed`, async t => {
    for (const operation of ['rename', 'force-delete', 'confirm', 'merge-source', 'merge-target', 'rejection', 'name-evidence', 'name-review']) {
      await t.test(operation, async () => {
        const fixture = makeFixture(`${group}-${operation}`)
        const hidden = fixture[group]
        const pair = graph.suggestEntityMerges({ libraryId: fixture.libraryId }).items
          .find(item => hidden.some(entity => entity.id === item.sourceId) && hidden.some(entity => entity.id === item.targetId))
        assert.ok(pair, `${group} review pair is a valid synthetic candidate`)
        const before = snapshot(fixture.libraryId)
        let method, hiddenPayload, missingPayload
        const missingId = 'ent-not-present-regression'
        if (operation === 'rename') {
          method = 'renameEntity'
          hiddenPayload = sessionPayload(fixture, { entityId: hidden[0].id, name: 'Unauthorized Rename' })
          missingPayload = sessionPayload(fixture, { entityId: missingId, name: 'Unauthorized Rename' })
        } else if (operation === 'force-delete') {
          method = 'deleteEntity'
          hiddenPayload = sessionPayload(fixture, { entityId: hidden[0].id, force: true })
          missingPayload = sessionPayload(fixture, { entityId: missingId, force: true })
        } else if (operation === 'confirm') {
          method = 'confirmEntities'
          hiddenPayload = sessionPayload(fixture, { entityIds: [hidden[0].id] })
          missingPayload = sessionPayload(fixture, { entityIds: [missingId] })
        } else if (operation === 'merge-source') {
          method = 'mergeEntities'
          hiddenPayload = sessionPayload(fixture, { targetId: fixture.visible[0].id, sourceIds: [hidden[0].id] })
          missingPayload = sessionPayload(fixture, { targetId: fixture.visible[0].id, sourceIds: [missingId] })
        } else if (operation === 'merge-target') {
          method = 'mergeEntities'
          hiddenPayload = sessionPayload(fixture, { targetId: hidden[1].id, sourceIds: [fixture.visible[0].id] })
          missingPayload = sessionPayload(fixture, { targetId: missingId, sourceIds: [fixture.visible[0].id] })
        } else if (operation === 'name-evidence') {
          method = 'getAnchorCandidates'
          hiddenPayload = sessionPayload(fixture, { evidenceFor: { entityId: hidden[0].id } })
          missingPayload = sessionPayload(fixture, { evidenceFor: { entityId: missingId } })
        } else if (operation === 'name-review') {
          method = 'resolveAnchorReview'
          const decision = { result: 'dismiss', reviewToken: 'a'.repeat(64), confirmed: true }
          hiddenPayload = sessionPayload(fixture, { ...decision, entityId: hidden[0].id })
          missingPayload = sessionPayload(fixture, { ...decision, entityId: missingId })
        } else {
          method = 'setEntityMergeRejection'
          hiddenPayload = sessionPayload(fixture, { sourceId: pair.sourceId, targetId: pair.targetId, reviewToken: pair.reviewToken, rejected: true, confirmed: true })
          missingPayload = sessionPayload(fixture, { sourceId: pair.sourceId, targetId: missingId, reviewToken: pair.reviewToken, rejected: true, confirmed: true })
        }
        const denied = await post(method, hiddenPayload)
        const unknown = await post(method, missingPayload)
        assertGenericDenied(denied, unknown, `${group} ${operation}`)
        assertSnapshot(fixture.libraryId, before, `${group} ${operation} denial`)
      })
    }
  })
}

test('a visible memory cannot be linked to an entity visible only through hidden memory', async t => {
  for (const group of ['secret', 'context']) {
    await t.test(group, async () => {
      const fixture = makeFixture(`link-hidden-${group}`)
      const before = snapshot(fixture.libraryId)
      const payload = targetId => sessionPayload(fixture, {
        fromId: 'mem-visible-source', toId: targetId, kind: 'person',
        note: 'Synthetic authorization fixture link.', confidence: 0.8,
      })
      const denied = await post('linkEntries', payload(fixture[group][0].id))
      const unknown = await post('linkEntries', payload('ent-not-present-regression'))
      assertGenericDenied(denied, unknown, `${group} entity link`)
      assertSnapshot(fixture.libraryId, before, `${group} entity link denial`)
    })
  }
})

test('session graph and entity-list reads never publish hidden entity ids or names', async () => {
  const fixture = makeFixture('graph-read-filter')
  const hidden = [...fixture.secret, ...fixture.context]
  for (const method of ['listEntities', 'getGraph', 'getGraphOverview', 'suggestEntityMerges']) {
    const payload = sessionPayload(fixture, { includeOrphans: true, limit: 200,
      ...(method === 'getGraphOverview' ? { overview: true } : {}) })
    const result = await post(method === 'getGraphOverview' ? 'getGraph' : method, payload)
    assert.equal(result.ok, true, `${method} remains available to the bound session`)
    const serialized = JSON.stringify(result.value)
    for (const entity of hidden) {
      assert.equal(serialized.includes(entity.id), false, `${method} must not reveal hidden id ${entity.id}`)
      assert.equal(serialized.includes(entity.name), false, `${method} must not reveal hidden name ${entity.name}`)
    }
  }
})

test('visible evidence cannot create a session relationship to a hidden or missing entity', async () => {
  const fixture = makeFixture('relationship-write-filter')
  const before = snapshot(fixture.libraryId)
  const payload = toId => sessionPayload(fixture, {
    fromId: fixture.visible[0].id, toId, state: { trust: 0.7 },
    evidenceIds: ['mem-visible-source'], reason: 'Visible source memory supports this relation.',
  })
  const hidden = await post('updateRelationship', payload(fixture.secret[0].id))
  const missing = await post('updateRelationship', payload('ent-not-present-regression'))
  assertGenericDenied(hidden, missing, 'relationship endpoint')
  assertSnapshot(fixture.libraryId, before, 'relationship endpoint denial')
})

test('force delete and merge refuse to rewrite hidden-memory references', async () => {
  const fixture = makeFixture('hidden-inbound-reference')
  graph.linkEntries({ libraryId: fixture.libraryId, fromId: 'mem-secret-source', toId: fixture.visible[0].id,
    kind: 'person', note: 'Hidden memory also references this visible entity.' })
  const before = snapshot(fixture.libraryId)
  const deleted = await post('deleteEntity', sessionPayload(fixture, { entityId: fixture.visible[0].id, force: true }))
  assert.equal(deleted.ok, false, 'force cannot cascade through a session-invisible memory')
  assertSnapshot(fixture.libraryId, before, 'force delete preserves hidden references')
  const merged = await post('mergeEntities', sessionPayload(fixture, {
    targetId: fixture.visible[1].id, sourceIds: [fixture.visible[0].id],
  }))
  assert.equal(merged.ok, false, 'merge cannot remap a hidden memory reference')
  assertSnapshot(fixture.libraryId, before, 'merge preserves hidden references')
})

test('relationship reads hide either endpoint when it is not visible to the session', async t => {
  for (const group of ['secret', 'context']) {
    await t.test(group, async () => {
      const fixture = makeFixture(`relationship-${group}`)
      const visibleEntity = fixture.visible[0]
      const hiddenEntity = fixture[group][0]
      const args = { libraryId: fixture.libraryId, fromId: visibleEntity.id, toId: hiddenEntity.id,
        state: { trust: 0.7 }, evidenceIds: ['mem-visible-source'], reason: 'Synthetic visible evidence.' }
      graph.updateRelationship(args)
      const result = await post('getRelationship', sessionPayload(fixture, { fromId: args.fromId, toId: args.toId }))
      assert.equal(result.ok, true)
      assert.equal(result.value.relationship, null, `${group} endpoint must not expose a relationship snapshot`)
    })
  }
})

test('session relationship reads omit history whose evidence is not visible', async () => {
  const fixture = makeFixture('relationship-history-filter')
  const [from, to] = fixture.visible
  graph.updateRelationship({ libraryId: fixture.libraryId, fromId: from.id, toId: to.id,
    state: { trust: 0.2 }, evidenceIds: ['mem-secret-source'], reason: 'Secret-only relationship evidence.' })
  const update = patch => post('updateRelationship', sessionPayload(fixture, {
    fromId: from.id, toId: to.id, state: { trust: patch }, evidenceIds: ['mem-visible-source'],
    reason: 'Visible relationship evidence supports this state.',
  }))
  assert.equal((await update(0.6)).ok, true)
  assert.equal((await update(0.8)).ok, true)
  const result = await post('getRelationship', sessionPayload(fixture, { fromId: from.id, toId: to.id }))
  assert.equal(result.ok, true)
  assert.equal(result.value.relationship.history.length, 1, 'visible historical snapshots remain available')
  const serialized = JSON.stringify(result.value.relationship)
  assert.equal(serialized.includes('mem-secret-source'), false)
  assert.equal(serialized.includes('Secret-only relationship evidence.'), false)
})

test('session relationship reads omit history with hidden endpoints even when its evidence is visible', async () => {
  const fixture = makeFixture('relationship-history-hidden-endpoint')
  const [from, to] = fixture.visible
  const hidden = fixture.secret[0]
  graph.updateRelationship({ libraryId: fixture.libraryId, fromId: from.id, toId: to.id,
    state: { trust: 0.8 }, evidenceIds: ['mem-visible-source'], reason: 'Current visible relationship evidence.' })
  const file = entityFile(fixture.libraryId)
  const store = JSON.parse(fs.readFileSync(file, 'utf8'))
  store.relationships[JSON.stringify([from.id, to.id])].history = [{
    fromId: from.id, toId: hidden.id, state: { trust: 0.99, boundaries: ['hidden historical boundary'] },
    evidenceIds: ['mem-visible-source'], reason: 'Hidden historical relationship reason.',
  }]
  fs.writeFileSync(file, JSON.stringify(store, null, 2))

  const result = await post('getRelationship', sessionPayload(fixture, { fromId: from.id, toId: to.id }))
  assert.equal(result.ok, true)
  assert.deepEqual(result.value.relationship.history, [], 'a historical snapshot with a hidden endpoint is omitted')
  const serialized = JSON.stringify(result.value.relationship)
  for (const secret of [hidden.id, '0.99', 'hidden historical boundary', 'Hidden historical relationship reason.']) {
    assert.equal(serialized.includes(secret), false, `hidden historical value ${secret} must not leak`)
  }
})

test('session global graph follows the effective useGlobal ceiling', async () => {
  const fixture = makeFixture('global-graph-scope')
  state.saveGlobalIndex({ version: 1, entries: {
    'mem-global-graph-scope': memory('Visible global graph fixture', 'Global graph body.'),
  } })
  const payload = sessionPayload(fixture, { scope: 'global', limit: 20 })
  const denied = await post('getGraph', payload)
  assert.equal(denied.ok, false, 'useGlobal=false must deny a session global graph read')
  state.setSessionBinding(fixture.sessionId, { useGlobal: true })
  const allowed = await post('getGraph', payload)
  assert.equal(allowed.ok, true)
  assert.ok(allowed.value.nodes.some(node => node.id === 'mem-global-graph-scope'))
})

test('creating an entity in a session never refreshes context-hidden memories', async () => {
  const fixture = makeFixture('create-entity-refresh-scope')
  const beforeSettings = state.getSettings()
  state.updateSettings({ autoLinkMode: 'deterministic' })
  try {
    const index = state.loadPrivateIndex(fixture.libraryId)
    index.entries['mem-context-source'].title = 'Created Harbor appears only in another context'
    index.entries['mem-context-source'].content = 'Created Harbor is mentioned only by a context-hidden memory.'
    state.savePrivateIndex(fixture.libraryId, index)
    const result = await post('createEntity', sessionPayload(fixture, { name: 'Created Harbor', kind: 'person' }))
    assert.equal(result.ok, true)
    const hidden = state.loadPrivateIndex(fixture.libraryId).entries['mem-context-source']
    assert.equal((hidden.links || []).some(link => link.to === result.value.id), false)
    assert.equal(result.value.createdBySession, fixture.sessionId)
  } finally {
    state.updateSettings({ autoLinkMode: beforeSettings.autoLinkMode })
  }
})

test('a merge colliding with a hidden relationship is rejected before any write', async () => {
  const fixture = makeFixture('merge-hidden-relationship-collision')
  const other = graph.createEntity({ libraryId: fixture.libraryId, name: 'Visible Harbor Third', kind: 'person', status: 'confirmed' })
  graph.linkEntries({ libraryId: fixture.libraryId, fromId: 'mem-visible-source', toId: other.id,
    kind: 'person', note: 'Synthetic visible authorization fixture reference.' })
  graph.updateRelationship({ libraryId: fixture.libraryId, fromId: fixture.visible[0].id, toId: other.id,
    state: { trust: 0.4 }, evidenceIds: ['mem-visible-source'], reason: 'Visible source evidence for this relation.' })
  graph.updateRelationship({ libraryId: fixture.libraryId, fromId: fixture.visible[1].id, toId: other.id,
    state: { trust: 0.9 }, evidenceIds: ['mem-secret-source'], reason: 'Hidden target evidence for this relation.' })
  const before = snapshot(fixture.libraryId)
  const result = await post('mergeEntities', sessionPayload(fixture, {
    targetId: fixture.visible[1].id, sourceIds: [fixture.visible[0].id],
  }))
  assert.equal(result.ok, false)
  assertSnapshot(fixture.libraryId, before, 'merge collision authorization denial')
})

for (const group of ['secret', 'context']) {
  test(`unlink refuses a ${group}-only source memory without changing graph bytes`, async () => {
    const fixture = makeFixture(`unlink-${group}`)
    const before = snapshot(fixture.libraryId)
    const payload = fromId => sessionPayload(fixture, { fromId, toId: fixture.visible[0].id, kind: 'person' })
    const denied = await post('unlinkEntry', payload(`mem-${group}-source`))
    const unknown = await post('unlinkEntry', payload('mem-not-present-regression'))
    assertGenericDenied(denied, unknown, `${group} source unlink`)
    assertSnapshot(fixture.libraryId, before, `${group} source unlink denial`)
  })
}

test('unlink does not distinguish a hidden entity target from a missing target', async () => {
  const fixture = makeFixture('unlink-hidden-target')
  const before = snapshot(fixture.libraryId)
  const payload = toId => sessionPayload(fixture, { fromId: 'mem-visible-source', toId, kind: 'person' })
  const hidden = await post('unlinkEntry', payload(fixture.secret[0].id))
  const missing = await post('unlinkEntry', payload('ent-not-present-regression'))
  assertGenericDenied(hidden, missing, 'unlink target')
  assertSnapshot(fixture.libraryId, before, 'unlink target denial')
})

test('session-bound bulk purge and suppression clear are denied without mutation', async t => {
  for (const method of ['purgeAutoLinks', 'clearLinkSuppression']) {
    await t.test(method, async () => {
      const fixture = makeFixture(`session-bulk-${method}`)
      const before = snapshot(fixture.libraryId)
      const result = await post(method, sessionPayload(fixture))
      assert.equal(result.ok, false, `${method} is whole-library management, not a session-scoped graph mutation`)
      assertSnapshot(fixture.libraryId, before, `${method} session denial`)
    })
  }
})

test('session candidate queues contain only visible memories and visible entity candidates', async () => {
  const fixture = makeFixture('candidate-filter')
  const merges = await post('suggestEntityMerges', sessionPayload(fixture))
  assert.equal(merges.ok, true)
  const pairIds = merges.value.items.flatMap(item => [item.sourceId, item.targetId])
  assert.ok(pairIds.includes(fixture.visible[0].id) && pairIds.includes(fixture.visible[1].id), 'visible candidate pair remains available')
  for (const hidden of [...fixture.secret, ...fixture.context]) assert.equal(pairIds.includes(hidden.id), false, `hidden entity id ${hidden.id} must be filtered`)
  const candidates = await post('getAnchorCandidates', sessionPayload(fixture, { force: true }))
  assert.equal(candidates.ok, true)
  const serialized = JSON.stringify(candidates.value)
  for (const hidden of [...fixture.secret, ...fixture.context]) {
    assert.equal(serialized.includes(hidden.id), false, `hidden entity id ${hidden.id} must not enter anchor suggestions`)
    assert.equal(serialized.includes(hidden.name), false, `hidden entity name ${hidden.name} must not enter anchor suggestions`)
  }
  assert.equal(serialized.includes('Secret Harbor'), false)
  assert.equal(serialized.includes('Context Harbor'), false)
})

test('explicit session-less library management still uses the host capability', async () => {
  const fixture = makeFixture('standalone-management')
  authorization.calls = 0
  authorization.requests.length = 0
  const result = await post('renameEntity', {
    libraryId: fixture.libraryId, entityId: fixture.secret[0].id, name: 'Managed Secret Harbor', aliases: [],
  })
  assert.equal(result.ok, true, 'an explicit management request remains able to edit a hidden/unlinked graph row')
  assert.equal(authorization.calls, 1)
  assert.deepEqual(authorization.requests.at(-1), { libraryId: fixture.libraryId, operation: 'write' })
  assert.equal(graph.graphExport(fixture.libraryId).entities[fixture.secret[0].id].name, 'Managed Secret Harbor')
})
