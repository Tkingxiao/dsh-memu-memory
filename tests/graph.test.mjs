import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-graph-'))
process.env.DSH_MEMU_HOME = home
const state = await import('../lib/state.js')
const graph = await import('../lib/graph.js')
const memory = await import('../lib/memory.js')
test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })
const binding = state.ensureSession('graph', { cwd: path.join(home, 'rp'), agentPreset: 'rp' })
const libraryId = binding.libraryId
const exec = { agent: { session: { header: { id: 'graph' } } } }
const entries = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`mem-${i}`, { title: `person ${i}`, content: `scene ${i}`, layer: 'long_term', status: 'active', visibility: 'shared' }]))
state.savePrivateIndex(libraryId, { entries })

test('graph stores one direction but queries both within bounded hops', () => {
  for (let i = 0; i < 9; i++) graph.linkEntries({ libraryId, fromId: `mem-${i}`, toId: `mem-${i + 1}`, kind: 'event', note: 'The same event seen from another side.' })
  const result = graph.getGraph({ libraryId, focusId: 'mem-4', depth: 1 })
  assert.deepEqual(new Set(result.nodes.map(node => node.id)), new Set(['mem-3', 'mem-4', 'mem-5']))
  assert.equal(result.edges.length, 2)
  assert.equal(state.loadPrivateIndex(libraryId).entries['mem-5'].links.length, 1)
})

test('deleted memories remain gray dangling nodes rather than hiding the edge', () => {
  state.updatePrivateIndex(libraryId, index => { delete index.entries['mem-1'] })
  const result = graph.getGraph({ libraryId, focusId: 'mem-0', depth: 1 })
  assert.equal(result.nodes.find(node => node.id === 'mem-1').missing, true)
  assert.equal(result.edges.length, 1)
})

test('entity rename changes all references without rewriting memory text', async () => {
  const entity = graph.createEntity({ libraryId, name: 'Old Zhou' })
  graph.linkEntries({ libraryId, fromId: 'mem-2', toId: entity.id, kind: 'person', note: 'Old Zhou is the person mentioned here.' })
  graph.renameEntity({ libraryId, entityId: entity.id, name: 'Zhou', aliases: ['Old Zhou'] })
  assert.equal(graph.getGraph({ libraryId, focusId: entity.id }).nodes.find(node => node.id === entity.id).title, 'Zhou')
  assert.equal(state.loadPrivateIndex(libraryId).entries['mem-2'].content, 'scene 2')
  assert.equal((await memory.privateRecall({ exec, query: 'mem-2' })).files[0].related.find(item => item.id === entity.id).title, 'Zhou')
})

test('invalid kinds, empty reasons and out-of-scope private links are rejected', () => {
  assert.throws(() => graph.linkEntries({ libraryId, fromId: 'mem-2', toId: 'mem-3', kind: 'typo', note: 'explanation' }), /link kind/)
  assert.throws(() => graph.linkEntries({ libraryId, fromId: 'mem-2', toId: 'mem-3', kind: 'event', note: '' }), /8-500/)
  // The remaining boundary is the context scope: this entry belongs to another character,
  // and this conversation has no context at all, so it must stay unreachable.
  state.updatePrivateIndex(libraryId, index => { index.entries.secret = { title: 'private title', status: 'active', visibility: 'secret', context: { characterId: 'other' } } })
  assert.throws(() => graph.linkEntries({ exec, fromId: 'mem-2', toId: 'secret', kind: 'event', note: 'a very long explanation' }), /inaccessible/)
  assert.ok(!JSON.stringify(graph.getGraph({ exec })).includes('private title'))
})

test('an explicit link source persists on the record and surfaces on graph edges', () => {
  state.updatePrivateIndex(libraryId, index => {
    index.entries['mem-src-a'] = { title: 'alpha note', content: 'alpha body', status: 'active', visibility: 'shared' }
    index.entries['mem-src-b'] = { title: 'beta note', content: 'beta body', status: 'active', visibility: 'shared' }
    index.entries['mem-src-c'] = { title: 'gamma note', content: 'gamma body', status: 'active', visibility: 'shared' }
  })
  const linked = graph.linkEntries({
    libraryId, fromId: 'mem-src-a', toId: 'mem-src-b', kind: 'relation',
    note: 'Auto-linked because both memories share the stable name Alpha.', source: 'auto',
  })
  assert.equal(linked.source, 'auto')
  const stored = () => state.loadPrivateIndex(libraryId).entries['mem-src-a'].links
  assert.equal(stored().find(link => link.to === 'mem-src-b').source, 'auto', 'auto is persisted, not only returned')

  // Replacement stays idempotent and the source survives the rewrite.
  graph.linkEntries({
    libraryId, fromId: 'mem-src-a', toId: 'mem-src-b', kind: 'relation',
    note: 'Re-linked after a rerun with the same evidence.', source: 'auto',
  })
  const replaced = stored().filter(link => link.to === 'mem-src-b')
  assert.equal(replaced.length, 1, 'the same (to, kind) pair is replaced in place')
  assert.equal(replaced[0].source, 'auto')

  // Only auto/user are meaningful; anything else is omitted rather than stored.
  graph.linkEntries({
    libraryId, fromId: 'mem-src-b', toId: 'mem-src-c', kind: 'event',
    note: 'The same event seen from another side.', source: 'robot',
  })
  assert.equal(state.loadPrivateIndex(libraryId).entries['mem-src-b'].links[0].source, undefined)

  const view = graph.getGraph({ libraryId, focusId: 'mem-src-b', depth: 1 })
  const autoEdge = view.edges.find(edge => edge.from === 'mem-src-a' && edge.to === 'mem-src-b')
  assert.equal(autoEdge.source, 'auto', 'the UI can tag an auto link')
  assert.equal(autoEdge.kind, 'relation', 'link semantics are unchanged')
  // Legacy auto edges written before the rule schema carry no evidence.rule;
  // they must still surface under the 'auto' bucket so the WebUI rule filter
  // has an option on old data (new writes record the real rule).
  assert.equal(autoEdge.rule, 'auto', 'a legacy auto link reports the compat rule bucket')
  const plainEdge = view.edges.find(edge => edge.from === 'mem-src-b')
  assert.equal(plainEdge.source, null, 'a link without a source reports null, not undefined')
  assert.equal(plainEdge.rule, null, 'a manual link reports no rule')
})

test('graphs cap nodes at 200 and the recall carries at most two pointers', async () => {
  state.updatePrivateIndex(libraryId, index => {
    for (let i = 10; i < 400; i++) index.entries[`mem-${i}`] = { title: `node ${i}`, status: 'active', content: 'node' }
  })
  const result = graph.getGraph({ libraryId, limit: 5000 })
  assert.equal(result.nodes.length, 200)
  assert.equal(result.truncated, true)
  assert.ok((await memory.privateRecall({ exec, query: 'mem-2' })).files[0].related.length <= 2)
})

test('graph pagination reaches entities after 200 memories and returns each cross-page edge once', () => {
  const { libraryId } = state.ensureSession('graph-pages', { cwd: path.join(home, 'rp-pages'), agentPreset: 'rp' })
  const confirmed = graph.createEntity({ libraryId, name: 'Late confirmed', status: 'confirmed' })
  const provisional = graph.createEntity({ libraryId, name: 'Late provisional' })
  const entries = Object.fromEntries(Array.from({ length: 205 }, (_, i) => [
    `mem-${i}`, { title: `node ${i}`, status: 'active', visibility: 'shared', domain: 'pages' },
  ]))
  entries['mem-0'].links = [{ to: 'mem-204', kind: 'event' }, { to: confirmed.id, kind: 'person' }]
  entries['mem-204'].links = [{ to: 'mem-0', kind: 'relation' }, { to: provisional.id, kind: 'person' }]
  state.savePrivateIndex(libraryId, { entries })
  const edgePairs = page => page.edges.map(edge => [edge.from, edge.to])
  const legacy = graph.getGraph({ libraryId, limit: 5000 })
  assert.equal(legacy.nodes.length, 200)
  assert.equal(legacy.limit, 200)
  assert.equal(legacy.truncated, true)
  assert.equal(legacy.total, undefined)
  assert.equal(legacy.nextOffset, undefined)
  assert.deepEqual(legacy.edges, [], 'legacy edges still require both endpoints in the result')

  const first = graph.getGraph({ libraryId, offset: 0, limit: 5000 })
  assert.deepEqual(first.nodes.map(node => node.id), legacy.nodes.map(node => node.id))
  assert.equal(first.total, 207)
  assert.equal(first.nextOffset, 200)
  assert.equal(first.truncated, true)
  assert.deepEqual(edgePairs(first), [['mem-0', 'mem-204'], ['mem-0', confirmed.id]])

  const last = graph.getGraph({ libraryId, offset: first.nextOffset })
  assert.equal(last.nodes.length, 7)
  assert.equal(last.total, first.total)
  assert.equal(last.nextOffset, null)
  assert.equal(last.truncated, false)
  assert.deepEqual(last.nodes.filter(node => node.kind === 'person').map(node => [node.id, node.status]), [
    [confirmed.id, 'confirmed'], [provisional.id, 'provisional'],
  ])
  assert.deepEqual(edgePairs(last), [['mem-204', 'mem-0'], ['mem-204', provisional.id]])
  assert.equal(new Set([...first.nodes, ...last.nodes].map(node => node.id)).size, first.total)

  const fullLast = graph.getGraph({ libraryId, offset: 205, limit: 2 })
  assert.equal(fullLast.nodes.length, 2)
  assert.equal(fullLast.nextOffset, null)
  assert.equal(fullLast.truncated, false, 'a full final page has no remainder')
  const beyond = graph.getGraph({ libraryId, offset: 500 })
  assert.deepEqual([beyond.nodes, beyond.edges, beyond.total, beyond.nextOffset, beyond.truncated], [[], [], 207, null, false])

  const focused = graph.getGraph({ libraryId, focusId: 'mem-0', offset: 500, depth: 1 })
  assert.deepEqual(focused.nodes.map(node => node.id), ['mem-0', 'mem-204', confirmed.id])
  assert.equal(focused.nextOffset, undefined, 'offset never changes bounded focus traversal')
})

test('graph domain matches normalized exact memory domains and derives only their linked entities', () => {
  const { libraryId } = state.ensureSession('graph-domains', { cwd: path.join(home, 'rp-domains'), agentPreset: 'rp' })
  const coding = graph.createEntity({ libraryId, name: 'Coding contact' })
  const other = graph.createEntity({ libraryId, name: 'Other contact' })
  const orphan = graph.createEntity({ libraryId, name: 'Unrelated orphan' })
  state.savePrivateIndex(libraryId, { entries: {
    'mem-code': { title: 'coding', domain: '  Ｃｏｄｉｎｇ  ', links: [
      { to: coding.id, kind: 'person' }, { to: 'mem-code-2', kind: 'event' },
      { to: 'mem-legacy', kind: 'relation', note: 'cross-domain evidence' }, { to: 'mem-other', kind: 'event' },
      { to: 'mem-removed', kind: 'relation' },
    ] },
    'mem-code-2': { title: 'also coding', domain: 'CODING' },
    'mem-legacy': { title: 'legacy' },
    'mem-other': { title: 'other', domain: 'coding-extra', links: [
      { to: other.id, kind: 'person' }, { to: 'mem-code', kind: 'event' },
    ] },
  } })
  const page = graph.getGraph({ libraryId, offset: 0, domain: '  CoＤinG  ', includeOrphans: true })
  assert.deepEqual(page.domains, ['coding', 'coding-extra', 'general'])
  assert.deepEqual(page.nodes.map(node => node.id), ['mem-code', 'mem-code-2', coding.id, 'mem-removed'])
  assert.deepEqual(page.nodes.map(node => node.domain), ['coding', 'coding', undefined, undefined])
  assert.equal(page.nodes.find(node => node.id === 'mem-removed').missing, true, 'genuine dangling links still have placeholders')
  assert.equal(page.nodes.find(node => node.id === 'mem-code').degree, 3, 'out-of-domain neighbors do not even affect degree')
  assert.deepEqual(page.edges.map(edge => edge.to), [coding.id, 'mem-code-2', 'mem-removed'])
  assert.ok(!JSON.stringify(page).includes('cross-domain evidence'))
  assert.deepEqual(graph.getGraph({ libraryId, domain: ' GENERAL ' }).nodes.map(node => [node.id, node.domain]), [['mem-legacy', 'general']])
  assert.ok(graph.getGraph({ libraryId, domain: '　 ', includeOrphans: true }).nodes.some(node => node.id === orphan.id))
  assert.throws(() => graph.getGraph({ libraryId, focusId: orphan.id, domain: 'coding' }), /unknown or inaccessible graph focus/)
  assert.throws(() => graph.getGraph({ libraryId, focusId: 'mem-other', domain: 'coding' }), /unknown or inaccessible graph focus/)
  const none = graph.getGraph({ libraryId, offset: 0, domain: 'unknown', includeOrphans: true })
  assert.deepEqual([none.nodes, none.edges, none.total, none.nextOffset, none.truncated], [[], [], 0, null, false])
  assert.deepEqual(none.domains, page.domains, 'suggestions are gathered before applying the selected domain')
})

test('paged graph keeps bound-library, session eligibility and context checks before collecting domains or edges', () => {
  const { libraryId } = state.ensureSession('graph-page-session', { cwd: path.join(home, 'rp-page-session'), agentPreset: 'rp' })
  const exec = { agent: { session: { header: { id: 'graph-page-session' } } } }
  const visible = graph.createEntity({ libraryId, name: 'Visible contact' })
  const hidden = graph.createEntity({ libraryId, name: 'Hidden contact' })
  state.savePrivateIndex(libraryId, { entries: {
    'mem-visible': { title: 'visible', status: 'active', visibility: 'shared', domain: 'coding', links: [
      { to: visible.id, kind: 'person' }, { to: 'mem-secret', kind: 'relation' },
      { to: 'mem-other-context', kind: 'relation' }, { to: 'mem-archived', kind: 'relation' },
    ] },
    'mem-secret': { title: 'secret', status: 'active', visibility: 'secret', domain: 'secret-domain', links: [{ to: hidden.id, kind: 'person' }] },
    'mem-other-context': { title: 'private context', status: 'active', visibility: 'shared', domain: 'coding', context: { characterId: 'other' } },
    'mem-archived': { title: 'archived', status: 'archived', visibility: 'shared', domain: 'coding' },
  } })
  const page = graph.getGraph({ exec, libraryId, offset: 0, limit: 1, domain: 'coding', includeOrphans: true })
  assert.deepEqual(page.nodes.map(node => node.id), ['mem-visible'])
  assert.deepEqual(page.domains, ['coding'])
  assert.deepEqual(page.edges.map(edge => edge.to), [visible.id])
  assert.equal(page.total, 2)
  const last = graph.getGraph({ exec, libraryId, offset: page.nextOffset, limit: 1, domain: 'coding', includeOrphans: true })
  assert.deepEqual(last.nodes.map(node => node.id), [visible.id])
  assert.equal(last.nextOffset, null)
  assert.throws(() => graph.getGraph({ exec, libraryId, focusId: hidden.id, offset: 0 }), /unknown or inaccessible graph focus/)
  const otherLibrary = state.ensureSession('graph-page-unbound', { cwd: path.join(home, 'rp-page-unbound'), agentPreset: 'rp' }).libraryId
  assert.throws(() => graph.getGraph({ exec, libraryId: otherLibrary, offset: 0 }), /library is not bound to this conversation/)
})

test('relationship snapshots preserve unknowns, evidence, boundaries and previous versions', () => {
  const a = graph.createEntity({ libraryId, name: 'A' })
  const b = graph.createEntity({ libraryId, name: 'B' })
  const initial = graph.updateRelationship({ libraryId, fromId: a.id, toId: b.id,
    state: { trust: .7, boundaries: ['Do not volunteer private stories.'], openPromises: ['Answer on Friday.'] },
    evidenceIds: ['mem-2'], reason: 'Friday promise is explicit evidence.' }).relationship
  assert.equal(initial.state.warmth, null, 'unknown is not a neutral or affectionate score')
  graph.updateRelationship({ libraryId, fromId: a.id, toId: b.id,
    state: { trust: .75, boundaries: initial.state.boundaries, callbacks: ['the station roof'], openPromises: [] },
    evidenceIds: ['mem-2'], reason: 'The answer was delivered explicitly.' })
  const next = graph.getRelationship({ libraryId, fromId: a.id, toId: b.id }).relationship
  assert.equal(next.history.length, 1)
  assert.deepEqual(next.history[0].state.openPromises, ['Answer on Friday.'])
  assert.ok(next.history[0].validTo)
  assert.throws(() => graph.updateRelationship({ libraryId, fromId: a.id, toId: b.id, state: {}, evidenceIds: [], reason: 'no evidence' }), /evidence/)
})

test('relationship history is capped while the current snapshot and evidence stay', () => {
  const a = graph.createEntity({ libraryId, name: 'History A' })
  const b = graph.createEntity({ libraryId, name: 'History B' })
  for (let i = 0; i < 55; i += 1) {
    graph.updateRelationship({
      libraryId, fromId: a.id, toId: b.id,
      state: { trust: 0.5, callbacks: [`callback ${i}`] },
      evidenceIds: ['mem-2'], reason: `Evidence-backed revision ${i} is explicit.`,
    })
  }
  const relation = graph.getRelationship({ libraryId, fromId: a.id, toId: b.id }).relationship
  assert.equal(relation.history.length, 50, 'old revisions are capped')
  assert.equal(relation.revision, 55)
  assert.deepEqual(relation.state.callbacks, ['callback 54'])
  assert.deepEqual(relation.evidenceIds, ['mem-2'])
})

test('relationship retention is a pure wall-clock decay with access reinforcement', () => {
  assert.equal(graph.relationshipRetentionAt(1, 24), 0.5)
  assert.equal(graph.relationshipRetentionAt(1, 48), 0.25)
  assert.equal(graph.relationshipRetentionAt(1, -5), 1, 'clock rollback never boosts retention')
  const accessed = graph.accessRelationship(0.5, { now: 10_000_000, lastAccessAt: null })
  assert.ok(accessed > 0.5 && accessed < 1)
  assert.equal(graph.accessRelationship(0.5, { now: 10_000_000, lastAccessAt: new Date(10_000_000 - 1000).toISOString() }), 0.5, 'cooldown blocks a second bump')
})

test('relationship snapshots persist retention, last access and next review', () => {
  const a = graph.createEntity({ libraryId, name: 'Lifecycle A' })
  const b = graph.createEntity({ libraryId, name: 'Lifecycle B' })
  const created = graph.updateRelationship({
    libraryId, fromId: a.id, toId: b.id,
    state: { trust: 0.6 }, evidenceIds: ['mem-2'], reason: 'First explicit evidence for this relation.',
  }).relationship
  assert.equal(created.retention_strength, 1)
  assert.ok(created.last_access_at)
  assert.ok(created.next_review_at)
  const next = graph.updateRelationship({
    libraryId, fromId: a.id, toId: b.id,
    state: { trust: 0.7 }, evidenceIds: ['mem-2'], reason: 'Second explicit evidence for this relation.',
  }).relationship
  assert.ok(next.retention_strength > 0 && next.retention_strength <= 1)
  assert.ok(next.last_access_at >= created.last_access_at)
  assert.equal(next.history[0].retention_strength, 1)
})

test('a dangling edge is reported as missing, matching the graph view placeholder', () => {
  // mem-1 was deleted from the index in an earlier test; its inbound edge from
  // mem-0 remains. getGraph renders a [deleted] placeholder for it, so recall
  // must report the same edge with the same missing mark instead of dropping it.
  const view = graph.getGraph({ libraryId, focusId: 'mem-0', depth: 1 })
  assert.equal(view.nodes.find(node => node.id === 'mem-1').missing, true)
  const related = graph.recallRelations(libraryId, state.loadPrivateIndex(libraryId), 'mem-0', null)
  const dangling = related.find(item => item.id === 'mem-1')
  assert.ok(dangling, 'the edge must be reported, not silently dropped')
  assert.equal(dangling.missing, true)
  assert.equal(dangling.title, '[deleted]')
  // mem-2 still links at the Zhou entity: a resolvable relation is marked false.
  const zhou = Object.values(graph.graphExport(libraryId).entities).find(entity => entity.name === 'Zhou')
  const healthy = graph.recallRelations(libraryId, state.loadPrivateIndex(libraryId), 'mem-2', null)
  assert.equal(healthy.find(item => item.id === zhou.id).missing, false)
})

// ---- §6.4 包 D：listEntities 的 linked 派生字段与孤立判定 ----
// 前提（合并稿 0.2 纠正）：无 session 本来就返回全部实体——不"放开过滤"，
// 只加 linked 标记；有 session 才按可见引用收窄。

test('listEntities: without a session every entity returns, with a correct derived linked flag', () => {
  const binding = state.ensureSession('vis-all', { cwd: path.join(home, 'ws-vis-all'), agentPreset: 'rp' })
  const lib = binding.libraryId
  const anchored = graph.createEntity({ libraryId: lib, name: 'Anchored' })
  const drifting = graph.createEntity({ libraryId: lib, name: 'Drifting' })
  state.savePrivateIndex(lib, { entries: {
    'mem-anchored': { title: 'anchored', content: 'scene', layer: 'long_term', status: 'active', visibility: 'shared',
      links: [{ to: anchored.id, kind: 'person', note: 'Anchored is the person this scene is about.', confidence: 0.9 }] },
  } })
  const all = graph.listEntities({ libraryId: lib })
  assert.equal(all.items.length, 2, 'without a session the full entity list comes back')
  assert.equal(all.total, 2)
  const anchoredRow = all.items.find(entity => entity.id === anchored.id)
  const driftingRow = all.items.find(entity => entity.id === drifting.id)
  assert.equal(anchoredRow.linked, true, 'a link target is linked')
  assert.equal(driftingRow.linked, false, 'an entity nothing points at is unlinked')
  // linked 是运行时派生字段：实体文件里绝不出现它，启动 prune 的判定不受污染。
  assert.equal(graph.graphExport(lib).entities[drifting.id].linked, undefined, 'the derived flag is never written back')
})

test('recallRelations reuses its inverted index until the index file changes', () => {
  const binding = state.ensureSession('graph-cache', { cwd: path.join(home, 'rp-cache'), agentPreset: 'rp' })
  const lib = binding.libraryId
  const entity = graph.createEntity({ libraryId: lib, name: 'CacheEntity' })
  state.savePrivateIndex(lib, { entries: {
    'mem-cache-a': { title: 'a', content: 'a', status: 'active', visibility: 'shared',
      links: [{ to: entity.id, kind: 'person', note: 'CacheEntity is the person in this scene.', confidence: 0.8 }] },
  } })
  const first = graph.recallRelations(lib, state.loadPrivateIndex(lib), 'mem-cache-a', null)
  const second = graph.recallRelations(lib, state.loadPrivateIndex(lib), 'mem-cache-a', null)
  assert.deepEqual(second, first, 'an unchanged index returns the same edges')
  state.updatePrivateIndex(lib, index => {
    index.entries['mem-cache-b'] = { title: 'b', content: 'b', status: 'active', visibility: 'shared',
      links: [{ to: 'mem-cache-a', kind: 'event', note: 'The same event seen from another side.', confidence: 0.9 }] }
  })
  const refreshed = graph.recallRelations(lib, state.loadPrivateIndex(lib), 'mem-cache-a', null)
  assert.equal(refreshed.length, 2, 'a new index write invalidates the cached inverted index')
  assert.ok(refreshed.some(item => item.id === 'mem-cache-b'))
  assert.ok(refreshed.some(item => item.id === entity.id))
})

test('listEntities: with a session only visible references count, and relationship evidence is session-filtered too', () => {
  const binding = state.ensureSession('vis-scoped', { cwd: path.join(home, 'ws-vis-scoped'), agentPreset: 'rp' })
  const lib = binding.libraryId
  const exec = { agent: { session: { header: { id: 'vis-scoped' } } } }
  const linked = graph.createEntity({ libraryId: lib, name: 'Linked' })
  const secretTarget = graph.createEntity({ libraryId: lib, name: 'SecretTarget' })
  const relVisible = graph.createEntity({ libraryId: lib, name: 'RelVisible' })
  const relHidden = graph.createEntity({ libraryId: lib, name: 'RelHidden' })
  const lonely = graph.createEntity({ libraryId: lib, name: 'Lonely' })
  state.savePrivateIndex(lib, { entries: {
    'mem-open': { title: 'open', content: 'open scene', layer: 'long_term', status: 'active', visibility: 'shared',
      links: [{ to: linked.id, kind: 'person', note: 'Linked is the person this scene is about.', confidence: 0.9 }] },
    'mem-hidden': { title: 'hidden', content: 'secret scene', layer: 'long_term', status: 'active', visibility: 'secret', context: { characterId: 'other' },
      links: [{ to: secretTarget.id, kind: 'person', note: 'Secret is the person this scene is about.', confidence: 0.9 }] },
  } })
  // 关系快照也算引用：evidence 指向本会话可见记忆的算，指不可见记忆的不算。
  graph.updateRelationship({ libraryId: lib, fromId: linked.id, toId: relVisible.id, state: { trust: 0.5 }, evidenceIds: ['mem-open'], reason: 'The open scene is explicit evidence.' })
  graph.updateRelationship({ libraryId: lib, fromId: secretTarget.id, toId: relHidden.id, state: { trust: 0.5 }, evidenceIds: ['mem-hidden'], reason: 'The hidden scene is the only evidence here.' })
  const scoped = graph.listEntities({ exec, libraryId: lib })
  const ids = scoped.items.map(entity => entity.id).sort()
  assert.deepEqual(ids, [linked.id, relVisible.id].sort(),
    'a visible entry link and a relationship with visible evidence both count; secret-referenced and orphan entities do not')
  assert.ok(scoped.items.every(entity => entity.linked === true), 'every session-visible row is linked by construction')
  // 无 session：全量计入（两条快照都算引用），Linked/RelVisible/SecretTarget/RelHidden
  // 都是 linked=true，只有 Lonely 是孤立。
  const all = graph.listEntities({ libraryId: lib })
  assert.equal(all.items.length, 5, 'no session means every entity, referenced or not')
  const linkedMap = Object.fromEntries(all.items.map(entity => [entity.id, entity.linked]))
  for (const entity of [linked, relVisible, secretTarget, relHidden]) {
    assert.equal(linkedMap[entity.id], true, `${entity.name} is referenced and must not be misjudged as an orphan`)
  }
  assert.equal(linkedMap[lonely.id], false, 'the untouched entity stays unlinked')
})

test('listEntities exact entityId returns one real management row without writing either source', () => {
  const lib = state.ensureSession('entity-exact-management', { cwd: path.join(home, 'entity-exact-management') }).libraryId
  state.savePrivateIndex(lib, { entries: {} })
  graph.createEntity({ libraryId: lib, name: 'Other entity' })
  const chosen = graph.createEntity({ libraryId: lib, name: 'Exact target', aliases: ['Precise alias'] })
  graph.createEntity({ libraryId: lib, name: 'Exact target suffix' })
  const sourceFiles = [path.join(home, 'index', `${lib}.json`), path.join(home, 'index', `${lib}.entities.json`)]
  const before = sourceFiles.map(file => fs.readFileSync(file))
  const result = graph.listEntities({ libraryId: lib, entityId: chosen.id })
  assert.equal(result.total, 1)
  assert.deepEqual(result.items.map(row => row.id), [chosen.id])
  assert.deepEqual(result.items[0].aliases, ['Precise alias'])
  assert.equal(result.items[0].linked, false, 'an unlinked management row remains editable')
  assert.equal(graph.listEntities({ libraryId: lib }).total, 3, 'omitting entityId keeps the existing list contract')
  for (const id of ['ent-not-present', '__proto__', 'constructor']) {
    assert.deepEqual(graph.listEntities({ libraryId: lib, entityId: id }), { items: [], total: 0 })
  }
  assert.deepEqual(sourceFiles.map(file => fs.readFileSync(file)), before, 'exact reads do not rewrite source data')
  for (const entityId of ['', '  ', null, 1, [], {}, 'x'.repeat(257)]) {
    assert.throws(() => graph.listEntities({ libraryId: lib, entityId }), /entityId/)
  }
})

test('listEntities exact entityId preserves session reference and cross-library boundaries', () => {
  const sessionId = 'entity-exact-scoped'
  const lib = state.ensureSession(sessionId, { cwd: path.join(home, sessionId), agentPreset: 'rp' }).libraryId
  const scopedExec = { agent: { session: { header: { id: sessionId } } } }
  const visible = graph.createEntity({ libraryId: lib, name: 'Exact visible', aliases: ['Visible alias'] })
  const hidden = graph.createEntity({ libraryId: lib, name: 'Exact hidden', aliases: ['Private alias'] })
  const orphan = graph.createEntity({ libraryId: lib, name: 'Exact orphan' })
  state.savePrivateIndex(lib, { entries: {
    open: { status: 'active', visibility: 'shared', links: [{ to: visible.id, kind: 'person' }] },
    hidden: { status: 'active', visibility: 'secret', context: { characterId: 'another' }, links: [{ to: hidden.id, kind: 'person' }] },
  } })
  assert.deepEqual(graph.listEntities({ exec: scopedExec, libraryId: lib, entityId: visible.id }).items.map(row => row.id), [visible.id])
  for (const entityId of [hidden.id, orphan.id, 'ent-not-present']) {
    assert.deepEqual(graph.listEntities({ exec: scopedExec, libraryId: lib, entityId }), { items: [], total: 0 }, 'hidden and missing rows have the same empty response')
  }
  assert.deepEqual(graph.listEntities({ libraryId: lib, entityId: hidden.id }).items.map(row => row.id), [hidden.id], 'explicit management retains its existing authority')
  const other = state.ensureSession('entity-exact-foreign', { cwd: path.join(home, 'entity-exact-foreign') }).libraryId
  assert.throws(() => graph.listEntities({ exec: scopedExec, libraryId: other, entityId: visible.id }), /not bound|current session|different library|cross-library/i)
})
