import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildGraphOverview, selectGraphOverview, cachedGraphOverview } from '../lib/graph-overview.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p4-overview-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const { getGraphOverview, getGraph, createEntity, renameEntity, recallRelations } = await import('../lib/graph.js')
const { getGlobalGraphOverview, getGlobalGraph } = await import('../lib/global-graph.js')
const { dispatch } = await import('../lib/rpc.js')
const { indexDir, dataDir, setWarnSink } = await import('../lib/paths.js')
const { graphAdjacencyLocation, graphAdjacencyDiagnostics } = await import('../lib/graph-adjacency-index.js')
test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })

function fixture(count, connected = true) {
  return { nodes: Array.from({ length: count }, (_, i) => ({ id: `n-${String(i).padStart(6, '0')}`, title: `Node ${i}`, kind: 'memory', strength: .5, domain: 'rp' })),
    edges: connected ? Array.from({ length: count - 1 }, (_, i) => ({ from: `n-${String(i).padStart(6, '0')}`, to: `n-${String(i + 1).padStart(6, '0')}`, kind: 'relation' })) : [], domains: ['rp'] }
}

test('private and global graph reads exclude archived endpoints in detail, classic, viewport and cached overviews', () => {
  const binding = state.ensureSession('graph-archive-filter', { cwd: path.join(home, 'archive-filter') })
  const active = { title: 'still active', status: 'active', domain: 'general', visibility: 'shared',
    links: [{ to: 'mem-retired', kind: 'relation', id: 'active-retired' }] }
  const retired = { title: 'must disappear', status: 'active', domain: 'general', visibility: 'shared', links: [] }
  state.savePrivateIndex(binding.libraryId, { entries: { 'mem-active': active, 'mem-retired': retired } })
  state.saveGlobalIndex({ entries: { 'mem-active': { ...active, links: [{ ...active.links[0], kind: 'related' }] }, 'mem-retired': retired } })
  const readers = [args => getGraph({ libraryId: binding.libraryId, ...args }),
    args => getGraphOverview({ libraryId: binding.libraryId, layout: 'classic', ...args }),
    args => getGraphOverview({ libraryId: binding.libraryId, bbox: getGraphOverview({ libraryId: binding.libraryId }).bbox, zoom: 1, ...args }), getGlobalGraph,
    args => getGlobalGraphOverview({ layout: 'classic', ...args }),
    args => getGlobalGraphOverview({ bbox: getGlobalGraphOverview().bbox, zoom: 1, ...args })]
  for (const read of readers) assert.ok(read({}).nodes.some(node => node.id === 'mem-retired'))
  state.updatePrivateIndex(binding.libraryId, index => { index.entries['mem-retired'].status = 'archived' })
  state.updateGlobalIndex(index => { index.entries['mem-retired'].status = 'archived' })
  for (const read of readers) {
    const result = read({})
    assert.deepEqual(result.nodes.map(node => node.id), ['mem-active'])
    assert.deepEqual(result.edges, [])
    assert.equal(read({ focusId: 'mem-active' }).nodes.some(node => node.id === 'mem-retired'), false)
  }
  assert.throws(() => getGraph({ libraryId: binding.libraryId, focusId: 'mem-retired' }), /unknown|inaccessible/)
  assert.throws(() => getGraphOverview({ libraryId: binding.libraryId, focusId: 'mem-retired' }), /unknown|inaccessible/)
  assert.throws(() => getGlobalGraph({ focusId: 'mem-retired' }), /unknown|inaccessible/)
  assert.throws(() => getGlobalGraphOverview({ focusId: 'mem-retired' }), /unknown|inaccessible/)
})

test('components, cluster IDs, geometry and edge ordering are independent of input order', () => {
  const data = fixture(2200), original = structuredClone(data)
  const a = buildGraphOverview(data, { revision: 'r1' })
  const b = buildGraphOverview({ ...data, nodes: data.nodes.toReversed(), edges: data.edges.toReversed() }, { revision: 'r1' })
  assert.deepEqual(a.clusters, b.clusters)
  assert.equal(a.totals.components, 1); assert.equal(a.totals.clusters, 3)
  assert.equal(a.clusters.reduce((sum, node) => sum + node.count, 0), 2200)
  assert.deepEqual(data, original)
  assert.deepEqual(a.nodes.map(node => [node.id, node.x, node.y]), b.nodes.map(node => [node.id, node.x, node.y]))
  assert.equal(new Set(a.clusters.map(cluster => cluster.id)).size, 3)
  assert.ok(a.clusterEdges.length > 0)
})

test('overview caps each layer, reports exact totals and paginates without loss', () => {
  const disconnected = buildGraphOverview(fixture(321, false))
  const first = selectGraphOverview(disconnected, { limit: 10000 })
  assert.equal(first.mode, 'clusters'); assert.equal(first.nodes.length, 200)
  assert.equal(first.totals.nodes, 321); assert.equal(first.total, 321)
  const second = selectGraphOverview(disconnected, { offset: first.nextOffset })
  assert.equal(second.nodes.length, 121); assert.equal(second.nextOffset, null)
  assert.equal(new Set([...first.nodes, ...second.nodes].map(node => node.id)).size, 321)
  const model = buildGraphOverview(fixture(3400))
  const detail = selectGraphOverview(model, { bbox: model.bbox, zoom: 1, limit: 10000 })
  assert.equal(detail.mode, 'detail'); assert.equal(detail.nodes.length, 3000); assert.equal(detail.total, 3400)
  assert.equal(detail.nextOffset, 3000); assert.equal(detail.truncated, true)
  const rest = selectGraphOverview(model, { bbox: model.bbox, zoom: 1, offset: detail.nextOffset })
  assert.equal(rest.nodes.length, 400); assert.equal(rest.nextOffset, null)
  const ids = new Set(detail.nodes.map(node => node.id))
  assert.ok(detail.edges.every(edge => ids.has(edge.from) && ids.has(edge.to)))
})

test('type and state filters page the entire authorized graph and combine with evidence search', () => {
  const data = fixture(145, false)
  const people = Array.from({ length: 75 }, (_, i) => ({ id: 'z-person-' + String(i).padStart(3, '0'), title: 'Harbor ' + i,
    kind: 'person', status: i % 2 ? 'provisional' : 'confirmed' }))
  data.nodes.push(...people)
  data.edges.push({ from: 'n-000000', to: people[74].id, kind: 'person', note: 'unique telescope evidence' })
  const model = buildGraphOverview(data, { revision: 'filters-r1' })
  const first = selectGraphOverview(model, { nodeKind: 'person', limit: 60 })
  assert.equal(first.mode, 'detail')
  assert.equal(first.total, 75)
  assert.equal(first.nodes.length, 60)
  assert.equal(first.nextOffset, 60)
  const second = selectGraphOverview(model, { nodeKind: 'person', offset: first.nextOffset, limit: 60 })
  assert.equal(second.nodes.length, 15)
  assert.equal(second.nextOffset, null)
  assert.equal(new Set([...first.nodes, ...second.nodes].map(row => row.id)).size, 75)
  const confirmed = selectGraphOverview(model, { nodeKind: 'person', nodeStatus: 'confirmed', limit: 60 })
  assert.equal(confirmed.total, 38)
  assert.ok(confirmed.nodes.every(row => row.kind === 'person' && row.status === 'confirmed'))
  const search = selectGraphOverview(model, { nodeKind: 'person', nodeStatus: 'confirmed', query: 'telescope evidence' })
  assert.deepEqual(search.nodes.map(row => row.id), [people[74].id])
  assert.equal(search.total, 1)
  assert.equal(selectGraphOverview(model, { nodeKind: 'org' }).total, 0)
  assert.throws(() => selectGraphOverview(model, { nodeKind: 'unknown' }), /kind/)
  assert.throws(() => selectGraphOverview(model, { nodeStatus: 'unknown' }), /status/)
  assert.equal(selectGraphOverview(model, { layout: 'classic' }).total, 220, 'management filters never mutate the cached canvas model')
})

test('classic view pages every authorized node and retains edges across page boundaries without grid coordinates', () => {
  const model = buildGraphOverview(fixture(3405), { revision: 'classic-r1', positionScope: 'authorized-classic' })
  const nodes = [], edges = []
  let offset = 0
  do {
    const page = selectGraphOverview(model, { layout: 'classic', limit: 3000, offset,
      bbox: [1e8, 1e8, 1e8 + 1, 1e8 + 1], zoom: 5 })
    assert.equal(page.mode, 'classic'); assert.equal(page.positionScope, 'authorized-classic')
    assert.equal(page.nodes.some(node => node.kind === 'cluster' || 'x' in node || 'y' in node), false)
    assert.ok(page.nodes.length <= 3000)
    nodes.push(...page.nodes); edges.push(...page.edges)
    offset = page.nextOffset
  } while (offset !== null)
  assert.equal(nodes.length, 3405); assert.equal(new Set(nodes.map(node => node.id)).size, 3405)
  assert.equal(edges.length, 3404)
  assert.ok(edges.some(edge => edge.from === 'n-002999' && edge.to === 'n-003000'), 'the page boundary cannot cut a recorded link')
  assert.equal(selectGraphOverview(model).mode, 'clusters', 'other overview callers keep their existing bounded API')
})

test('search matches normalized node IDs/titles and recorded edge metadata across the entire authorized model', () => {
  const graph = fixture(5, false)
  graph.nodes[0].title = 'Ａｌｐｈａ 東京'; graph.nodes[0].content = 'body-only-do-not-search'
  graph.edges = [
    { from: 'n-000001', to: 'n-000002', kind: 'relation', note: 'Ｎｏｔｅ－Ｍａｒｋｅｒ', source: 'user' },
    { from: 'n-000003', to: 'n-000004', kind: 'person', source: 'auto', rule: 'entity-mention',
      evidence: { rule: 'entity-mention', field: 'title', surface: 'Ｓｕｒｆａｃｅ－Ｍａｒｋｅｒ', entityId: 'entity-technical-id', offset: 77,
        citations: [{ quote: 'recorded-quote-marker', sessionId: 'session-technical-id' }] } },
  ]
  const original = structuredClone(graph), model = buildGraphOverview(graph)
  const ids = args => selectGraphOverview(model, args).nodes.map(node => node.id)
  assert.deepEqual(ids({ query: ' \u3000ALPHA 東京  ' }), ['n-000000'])
  assert.deepEqual(ids({ query: ' Ｎ－０００００４ ' }), ['n-000004'])
  assert.deepEqual(ids({ query: 'note-marker' }), ['n-000001', 'n-000002'])
  for (const query of ['surface-marker', 'ENTITY-MENTION', 'entity-technical-id', 'recorded-quote-marker', 'session-technical-id', '77', 'person', 'auto']) {
    const result = selectGraphOverview(model, { query })
    assert.deepEqual(result.nodes.map(node => node.id), ['n-000003', 'n-000004'], query)
    assert.equal(result.edges.length, 1); assert.deepEqual(result.edges[0].evidence, graph.edges[1].evidence)
  }
  const found = selectGraphOverview(model, { query: ' ALPHA 東京 ', bbox: [1e9, 1e9, 1e9 + 1, 1e9 + 1],
    clusterId: 'stale-cluster-not-in-this-view', focusId: 'stale-focus-not-in-this-view', zoom: 0 })
  assert.equal(found.mode, 'detail'); assert.equal(found.query, 'alpha 東京'); assert.equal(found.total, 1)
  assert.equal(found.clusterId, null); assert.equal(found.focusId, null); assert.deepEqual(found.clusters, [])
  assert.doesNotMatch(JSON.stringify(found), /body-only-do-not-search|"content"|"body"/)
  assert.equal(selectGraphOverview(model, { query: 'body-only-do-not-search' }).total, 0)
  found.nodes[0].title = 'mutated response'
  assert.equal(selectGraphOverview(model, { query: 'alpha' }).nodes[0].title, 'Ａｌｐｈａ 東京')
  assert.deepEqual(graph, original, 'search must neither mutate source rows nor retain response mutations')
})

test('classic search preserves links between pages while excluding nodes outside the search', () => {
  const data = fixture(3406)
  data.nodes.at(-1).title = 'Excluded result'
  const model = buildGraphOverview(data)
  const first = selectGraphOverview(model, { layout: 'classic', query: 'Node', limit: 3000 })
  const second = selectGraphOverview(model, { layout: 'classic', query: 'Node', offset: first.nextOffset })
  assert.equal(first.total, 3405); assert.equal(first.nextOffset, 3000); assert.equal(second.nextOffset, null)
  const nodes = [...first.nodes, ...second.nodes], edges = [...first.edges, ...second.edges]
  assert.equal(nodes.length, 3405); assert.equal(edges.length, 3404)
  assert.ok(first.edges.some(edge => edge.from === 'n-002999' && edge.to === 'n-003000'))
  assert.ok(edges.every(edge => edge.from !== 'n-003405' && edge.to !== 'n-003405'))
})

test('empty search preserves overview behavior and malformed search is rejected before model construction', () => {
  const model = buildGraphOverview(fixture(205, false)), expected = selectGraphOverview(model)
  for (const query of [undefined, null, '', '  \u3000  ']) assert.deepEqual(selectGraphOverview(model, { query }), expected)
  const clusterId = expected.nodes[0].id
  assert.deepEqual(selectGraphOverview(model, { clusterId, query: '  ' }), selectGraphOverview(model, { clusterId }))
  assert.equal(selectGraphOverview(model, { query: 'q'.repeat(256) }).total, 0)
  let builds = 0, opens = 0
  const options = { key: 'invalid-search-params', revision: 'r1', build() { builds++; return fixture(1) }, adjacency() { opens++ } }
  for (const query of [0, 1, false, true, {}, [], ['node'], NaN, 'x'.repeat(257), ' '.repeat(257), '\ufb03'.repeat(86)]) {
    assert.throws(() => selectGraphOverview(model, { query }), /graph query/)
    assert.throws(() => cachedGraphOverview(options, { query }), /graph query/)
  }
  assert.equal(builds, 0); assert.equal(opens, 0, 'invalid search must not build or open derived storage')
})

test('getGraph RPC searches unloaded nodes, ignores viewport/cluster and paginates all matches at the detail cap', async () => {
  const libraryId = state.ensureSession('graph-search-pages', { cwd: path.join(home, 'search-pages'), agentPreset: 'rp' }).libraryId
  const count = 3041, graph = fixture(count, false)
  const entries = Object.fromEntries(graph.nodes.map(node => [node.id, {
    title: `Service Node ${node.id}`, content: 'body-only-service-marker', status: 'active', visibility: 'shared', domain: 'rp',
  }]))
  state.savePrivateIndex(libraryId, { entries })
  const sourceFile = path.join(indexDir(), `${libraryId}.json`), sourceBefore = fs.readFileSync(sourceFile)
  const args = { libraryId, overview: true }
  const overview = await dispatch({}, 'getGraph', args)
  assert.equal(overview.mode, 'clusters'); assert.equal(overview.nodes.length, 200)
  const loaded = new Set(overview.nodes.map(node => node.representativeId))
  const target = graph.nodes.find(node => !loaded.has(node.id))
  assert.ok(target, 'the search fixture must include a node outside the loaded overview page')
  const found = await dispatch({}, 'getGraph', { ...args, query: ` ${target.id.toUpperCase()} `,
    bbox: [1e9, 1e9, 1e9 + 1, 1e9 + 1], clusterId: overview.nodes[0].id })
  assert.deepEqual(found.nodes.map(node => node.id), [target.id]); assert.equal(found.total, 1); assert.equal(found.mode, 'detail')
  const first = await dispatch({}, 'getGraph', { ...args, query: ' ＳＥＲＶＩＣＥ ＮＯＤＥ ', limit: 9999 })
  assert.equal(first.nodes.length, 3000); assert.equal(first.limit, 3000); assert.equal(first.total, count)
  assert.equal(first.offset, 0); assert.equal(first.nextOffset, 3000); assert.equal(first.truncated, true)
  const second = await dispatch({}, 'getGraph', { ...args, query: 'service node', offset: first.nextOffset })
  assert.equal(second.nodes.length, 41); assert.equal(second.total, count); assert.equal(second.offset, 3000)
  assert.equal(second.nextOffset, null); assert.equal(second.truncated, false)
  assert.deepEqual([...first.nodes, ...second.nodes].map(node => node.id), graph.nodes.map(node => node.id))
  const outside = await dispatch({}, 'getGraph', { ...args, query: 'service node', offset: count + 10 })
  assert.deepEqual(outside.nodes, []); assert.equal(outside.total, count); assert.equal(outside.nextOffset, null)
  const small = await dispatch({}, 'getGraph', { ...args, query: 'service node', offset: '2', limit: '3' })
  assert.deepEqual(small.nodes.map(node => node.id), graph.nodes.slice(2, 5).map(node => node.id)); assert.equal(small.nextOffset, 5)
  for (const result of [found, first, second, outside, small]) assert.doesNotMatch(JSON.stringify(result), /body-only-service-marker|"content"|"body"/)
  assert.equal((await dispatch({}, 'getGraph', { ...args, query: 'body-only-service-marker' })).total, 0)
  assert.deepEqual(await dispatch({}, 'getGraph', { ...args, query: ' \u3000 ' }), overview)
  for (const query of [{}, true, 'x'.repeat(257)]) await assert.rejects(() => dispatch({}, 'getGraph', { ...args, query }), /graph query/)
  assert.deepEqual(fs.readFileSync(sourceFile), sourceBefore, 'all search pages must leave the canonical index byte-for-byte intact')
})

test('private RPC search uses the current session/context/domain model after management and other permission views are warm', async () => {
  const sessionId = 'graph-search-permissions'
  const libraryId = state.ensureSession(sessionId, { cwd: path.join(home, 'search-permissions'), agentPreset: 'rp' }).libraryId
  state.setSessionBinding(sessionId, { memoryContext: { characterId: 'alice' } })
  const visible = createEntity({ libraryId, name: 'Needle visible entity' }), hidden = createEntity({ libraryId, name: 'Needle hidden entity' })
  state.savePrivateIndex(libraryId, { entries: {
    shared: { title: 'Needle shared', status: 'active', visibility: 'shared', domain: 'rp', links: [
      { to: visible.id, kind: 'person', note: 'visible-proof-marker' },
      { to: 'secret', kind: 'relation', note: 'hidden-edge-note-marker' },
      { to: 'bob', kind: 'relation', evidence: { surface: 'hidden-edge-evidence-marker' } },
      { to: 'work', kind: 'relation', note: 'cross-domain-edge-marker' },
    ] },
    alice: { title: 'Needle alice', status: 'active', visibility: 'shared', domain: 'rp', context: { knownBy: ['alice'] } },
    bob: { title: 'Needle bob', status: 'active', visibility: 'shared', domain: 'rp', context: { characterId: 'bob' } },
    secret: { title: 'Needle secret', status: 'active', visibility: 'secret', domain: 'rp', links: [{ to: hidden.id, kind: 'person' }] },
    work: { title: 'Needle work', status: 'active', visibility: 'shared', domain: 'coding' },
  } })
  const management = getGraphOverview({ libraryId, query: 'needle', includeOrphans: true })
  assert.ok(management.nodes.some(node => node.id === 'secret')); assert.ok(management.nodes.some(node => node.id === hidden.id))
  const args = { libraryId, sessionId, overview: true, domain: ' ＲＰ ', includeOrphans: true }
  const search = query => dispatch({}, 'getGraph', { ...args, query })
  const current = await search('needle')
  assert.deepEqual(new Set(current.nodes.map(node => node.id)), new Set(['shared', 'alice', visible.id]))
  assert.equal(current.total, 3)
  assert.doesNotMatch(JSON.stringify(current), /Needle secret|Needle bob|Needle hidden entity|hidden-edge-|cross-domain-edge-marker/)
  for (const query of ['secret', 'bob', hidden.id, 'hidden-edge-note-marker', 'hidden-edge-evidence-marker', 'cross-domain-edge-marker']) {
    assert.equal((await search(query)).total, 0, query)
  }
  const coding = await dispatch({}, 'getGraph', { ...args, domain: 'coding', query: 'needle' })
  assert.deepEqual(coding.nodes.map(node => node.id), ['work'])
  assert.deepEqual((await search('needle')).nodes.map(node => node.id), current.nodes.map(node => node.id), 'a warm other-domain view must not contaminate this search')
  state.setSessionBinding(sessionId, { memoryContext: { characterId: 'bob' } })
  assert.equal((await search('alice')).total, 0)
  assert.deepEqual((await search('needle bob')).nodes.map(node => node.id), ['bob'])
  assert.equal((await search('secret')).total, 0)
  const otherLibrary = state.ensureSession('graph-search-other-library', { cwd: path.join(home, 'search-other-library'), agentPreset: 'rp' }).libraryId
  state.savePrivateIndex(otherLibrary, { entries: { shared: { title: 'other-library-only-marker', status: 'active', visibility: 'shared' } } })
  getGraphOverview({ libraryId: otherLibrary, query: 'other-library-only-marker' })
  assert.equal((await search('other-library-only-marker')).total, 0)
  await assert.rejects(() => dispatch({}, 'getGraph', { ...args, libraryId: otherLibrary, query: 'needle' }), /not bound/)
  state.setSessionBinding(sessionId, { useLibrary: false })
  await assert.rejects(() => search('needle'), /turned off/)
})

test('actual private service searches entity names and recorded note/evidence and invalidates changed metadata without writing sources', async () => {
  const libraryId = state.ensureSession('graph-search-metadata', { cwd: path.join(home, 'search-metadata'), agentPreset: 'rp' }).libraryId
  const entity = createEntity({ libraryId, name: 'Ｓｅａｒｃｈ Ｅｎｔｉｔｙ' })
  const entries = {
    a: { title: 'first', content: 'not-in-graph-body-marker', status: 'active', visibility: 'shared', links: [
      { to: 'b', kind: 'relation', note: 'recorded-note-marker', evidence: { rule: 'lexical-overlap', field: 'title' } },
      { to: entity.id, kind: 'person', source: 'auto', evidence: { rule: 'entity-mention', entityId: entity.id, field: 'content', surface: 'Ｅｖｉｄｅｎｃｅ－Ｍａｒｋｅｒ' } },
    ] },
    b: { title: 'second', status: 'active', visibility: 'shared' },
  }
  state.savePrivateIndex(libraryId, { entries })
  const files = [path.join(indexDir(), `${libraryId}.json`), path.join(indexDir(), `${libraryId}.entities.json`)]
  const before = files.map(file => fs.readFileSync(file))
  const args = { libraryId, overview: true }
  const name = await dispatch({}, 'getGraph', { ...args, query: ' search entity ' })
  assert.deepEqual(name.nodes.map(node => node.id), [entity.id])
  const note = await dispatch({}, 'getGraph', { ...args, query: 'RECORDED-NOTE-MARKER' })
  assert.deepEqual(note.nodes.map(node => node.id), ['a', 'b']); assert.equal(note.edges[0].note, 'recorded-note-marker')
  const evidence = await dispatch({}, 'getGraph', { ...args, query: 'evidence-marker' })
  assert.deepEqual(new Set(evidence.nodes.map(node => node.id)), new Set(['a', entity.id]))
  assert.deepEqual(evidence.edges[0].evidence, entries.a.links[1].evidence)
  assert.equal((await dispatch({}, 'getGraph', { ...args, query: 'not-in-graph-body-marker' })).total, 0)
  for (let i = 0; i < files.length; i++) assert.deepEqual(fs.readFileSync(files[i]), before[i])
  entries.a.links[0].note = 'updated-note-marker'
  state.savePrivateIndex(libraryId, { entries })
  assert.equal((await dispatch({}, 'getGraph', { ...args, query: 'recorded-note-marker' })).total, 0)
  const updated = await dispatch({}, 'getGraph', { ...args, query: 'updated-note-marker' })
  assert.deepEqual(updated.nodes.map(node => node.id), ['a', 'b']); assert.notEqual(updated.revision, note.revision)
})

test('global getGraph RPC searches its full authorized domain model while hiding suppressed edges and all memory bodies', async () => {
  state.saveGlobalIndex({ entries: {
    g1: { title: 'Ｇｌｏｂａｌ Ｓｅａｒｃｈ', content: 'global-body-only-marker', status: 'active', domain: 'coding', links: [
      { to: 'g2', kind: 'supports', note: 'global-search-note-marker' },
      { to: 'hidden', kind: 'supports', note: 'suppressed-edge-marker' },
      { to: 'rp', kind: 'related', note: 'other-domain-edge-marker' },
    ] },
    g2: { title: 'second global', status: 'active', domain: 'coding' },
    hidden: { title: 'suppressed-only-marker', status: 'suppressed', domain: 'coding' },
    rp: { title: 'rp-only-marker', status: 'active', domain: 'rp' },
  } })
  const args = { scope: 'global', overview: true, domain: 'ＣＯＤＩＮＧ' }
  const found = await dispatch({}, 'getGraph', { ...args, query: ' GLOBAL SEARCH ', bbox: [1e9, 1e9, 1e9 + 1, 1e9 + 1] })
  assert.deepEqual(found.nodes.map(node => node.id), ['g1']); assert.equal(found.scope, 'global'); assert.equal(found.mode, 'detail')
  const note = await dispatch({}, 'getGraph', { ...args, query: 'global-search-note-marker' })
  assert.deepEqual(note.nodes.map(node => node.id), ['g1', 'g2']); assert.equal(note.edges.length, 1)
  for (const query of ['suppressed-only-marker', 'suppressed-edge-marker', 'other-domain-edge-marker', 'rp-only-marker', 'global-body-only-marker']) {
    assert.equal((await dispatch({}, 'getGraph', { ...args, query })).total, 0, query)
  }
  assert.doesNotMatch(JSON.stringify(note), /global-body-only-marker|"content"|"body"/)
})

test('bbox, zoom and cluster expansion select the intended deterministic world rows', () => {
  const model = buildGraphOverview(fixture(2500)), cluster = model.clusters[0]
  const detail = selectGraphOverview(model, { clusterId: cluster.id })
  assert.equal(detail.mode, 'detail'); assert.equal(detail.nodes.length, cluster.count)
  assert.ok(detail.nodes.every(node => node.clusterId === cluster.id))
  const near = selectGraphOverview(model, { bbox: cluster.bbox, zoom: 1 })
  assert.equal(near.nodes.length, cluster.count)
  const far = selectGraphOverview(model, { bbox: cluster.bbox, zoom: .1 })
  assert.deepEqual(far.nodes.map(node => node.id), [cluster.id])
  assert.equal(selectGraphOverview(model, { bbox: [1e9, 1e9, 1e9 + 1, 1e9 + 1], zoom: 1 }).nodes.length, 0)
  for (const bbox of [{}, [1, 0, -1, 2], [NaN, 0, 1, 2], [0, 0, Infinity, 2]]) assert.throws(() => selectGraphOverview(model, { bbox }), /bbox/)
  assert.throws(() => selectGraphOverview(model, { clusterId: 'unavailable' }), /unknown or inaccessible/)
})

test('revision cache reuses derived adjacency but returns detached responses', () => {
  let builds = 0
  const options = { key: 'pure-test', revision: 'r1', build: () => { builds++; return fixture(4) } }
  const first = cachedGraphOverview(options)
  first.nodes[0].title = 'modified'; first.totals.nodes = -1
  const next = cachedGraphOverview(options)
  assert.equal(builds, 1); assert.equal(next.totals.nodes, 4); assert.notEqual(next.nodes[0].title, 'modified')
  cachedGraphOverview({ ...options, revision: 'r2' })
  assert.equal(builds, 2)
  assert.equal(cachedGraphOverview({ ...options, revision: 'r2' }).positionScope, first.positionScope,
    'coordinate identity must survive canonical revisions and viewport pages')
  assert.notEqual(cachedGraphOverview({ ...options, key: 'other-permission-view' }).positionScope, first.positionScope,
    'fixed coordinates must not cross a different library or visibility context')
  assert.match(first.positionScope, /^graph-[a-f0-9]{24}$/)
})

test('classic cross-library pages reuse all ten models without disk adjacency work', () => {
  const builds = new Map(), options = Array.from({ length: 10 }, (_, i) => ({
    key: ['classic-ten-libraries', i], revision: 'r1',
    build: () => { builds.set(i, (builds.get(i) || 0) + 1); return fixture(205) },
    adjacency: () => { throw new Error('classic pages must use canonical CSR without opening disk adjacency') },
    onAdjacencyError: error => { throw error },
  }))
  for (const offset of [0, 200, 0]) for (const option of options) {
    const page = cachedGraphOverview(option, { layout: 'classic', limit: 200, offset })
    assert.equal(page.nodes.length, offset ? 5 : 200)
    if (!offset) assert.ok(page.edges.some(edge => edge.to === 'n-000200'), 'cross-page edges survive')
  }
  assert.equal(builds.size, 10)
  assert.ok([...builds.values()].every(count => count === 1), 'small libraries cannot evict one another after the fourth library')
})

test('management reuses the authorized model and canonical adjacency without filesystem publication per page', () => {
  let builds = 0
  const options = { key: ['management-query-performance', 'private-context'], revision: 'r1',
    build: () => { builds++; return fixture(125) },
    adjacency: () => { throw new Error('management should not open persistent adjacency') }, onAdjacencyError: error => { throw error } }
  for (const offset of [0, 60, 120]) {
    const page = cachedGraphOverview(options, { management: true, offset, limit: 60 })
    assert.equal(page.mode, 'detail')
    assert.equal(page.nodes.length, offset === 120 ? 5 : 60)
    assert.equal(page.total, 125)
    assert.ok(page.nodes.every(node => node.kind === 'memory'))
  }
  assert.equal(builds, 1)
  const searched = cachedGraphOverview(options, { management: true, query: 'Node 12', limit: 60 })
  assert.equal(searched.total, 6)
  assert.equal(builds, 1)
  cachedGraphOverview({ ...options, revision: 'r2' }, { management: true, nodeKind: 'person' })
  assert.equal(builds, 2, 'source changes invalidate the cached authorized model')
})

test('persistent adjacency is opened on cache hits, uses both directions for focus and canonical ordinals for evidence', () => {
  const graph = fixture(5)
  graph.edges.reverse(); graph.edges[0].note = 'canonical note'; graph.edges[0].evidence = { rule: 'fact-key' }
  let builds = 0, opens = 0, incoming = 0, outgoing = 0, failed = 0, corrupt = false
  const options = { key: 'persistent-seam', revision: 'seam-r1', build: () => { builds++; return graph },
    onAdjacencyError: () => { failed++ }, adjacency: source => {
      opens++
      const current = source(), rows = current.edges.map((edge, ordinal) => ({ from: edge.from, to: edge.to, kind: edge.kind, ordinal }))
      return { outgoing(id) { outgoing++; return rows.filter(row => row.from === id).map(row => corrupt ? { ...row, ordinal: 9999 } : row) },
        incoming(id) { incoming++; return rows.filter(row => row.to === id) } }
    } }
  const result = cachedGraphOverview(options, { focusId: 'n-000004' })
  assert.deepEqual(new Set(result.nodes.map(node => node.id)), new Set(['n-000003', 'n-000004']))
  assert.equal(result.edges[0].note, 'canonical note'); assert.deepEqual(result.edges[0].evidence, { rule: 'fact-key' })
  assert.ok(incoming > 0 && outgoing > 0)
  const previousIncoming = incoming
  cachedGraphOverview(options, { clusterId: result.nodes[0].clusterId })
  assert.equal(builds, 1); assert.equal(opens, 2)
  assert.equal(incoming, previousIncoming, 'induced detail edges only need outgoing sections')
  corrupt = true
  const fallback = cachedGraphOverview(options, { focusId: 'n-000003' })
  assert.equal(failed, 1)
  assert.deepEqual(new Set(fallback.nodes.map(node => node.id)), new Set(['n-000002', 'n-000003', 'n-000004']))
  assert.equal(fallback.edges.length, 2, 'a corrupt ordinal falls back to complete canonical edges in this request')
  assert.equal(builds, 1)
})

test('a just-rebuilt source facade uses canonical CSR without repeatedly scanning fallback edges', () => {
  let opens = 0
  const result = cachedGraphOverview({ key: 'source-fallback-csr', revision: 'r1', build: () => fixture(3200),
    adjacency: source => {
      opens++; assert.equal(source().nodes.length, 3200)
      return { backend: 'source', outgoing() { assert.fail('source facade must not rescan the entire edge table') } }
    } }, { focusId: 'n-000002' })
  assert.equal(opens, 1)
  assert.deepEqual(result.nodes.map(node => node.id).sort(), ['n-000001', 'n-000002', 'n-000003'])
  assert.equal(result.edges.length, 2)
})

test('persistent detail batches once and focus batches once per BFS frontier, with canonical-order fallback', () => {
  const graph = fixture(3200), calls = []
  let corrupt = false, errors = 0
  const options = { key: 'batch-persistent', revision: 'r1', build: () => graph,
    onAdjacencyError: () => { errors++ }, adjacency: () => ({
      backend: 'persistent', outgoing() { assert.fail('detail and focus must use batch selection') },
      incoming() { assert.fail('focus must batch its incoming sections') },
      selectMany(query) {
        calls.push(query)
        const out = new Set(query.outgoing || []), incoming = new Set(query.incoming || [])
        return graph.edges.map((edge, ordinal) => ({ ...edge, ordinal: corrupt ? -1 : ordinal }))
          .filter(edge => out.has(edge.from) || incoming.has(edge.to))
      },
    }) }
  const detail = cachedGraphOverview(options, { bbox: [-1e9, -1e9, 1e9, 1e9], zoom: 1 })
  assert.equal(detail.nodes.length, 3000)
  assert.equal(calls.length, 1); assert.equal(calls[0].outgoing.length, 3000)
  assert.equal(calls[0].incoming, undefined)
  calls.length = 0
  const args = { focusId: 'n-000002', depth: 2 }
  const focus = cachedGraphOverview(options, args)
  assert.equal(calls.length, 3, 'two BFS frontier reads and one induced edge batch')
  assert.deepEqual(calls[0], { outgoing: ['n-000002'], incoming: ['n-000002'] })
  assert.equal(calls[1].outgoing.length, 2)
  corrupt = true
  const fallback = cachedGraphOverview(options, args)
  assert.equal(errors, 1)
  assert.deepEqual(fallback, focus, 'a broken batch must return the identical canonical page in this request')
})

function privateAdjacency(libraryId, { sessionId = null, memoryContext = null, domain = '', includeOrphans = false } = {}) {
  return graphAdjacencyLocation({ scope: 'private', libraryId,
    key: [indexDir(), libraryId, sessionId, memoryContext, domain, includeOrphans] })
}
function publication(location) {
  const pointer = JSON.parse(fs.readFileSync(location.pointer, 'utf8')).payload
  return { generation: pointer.generation, file: path.join(location.root, pointer.slot, 'edges.idx') }
}

test('private graph service publishes and really reads persistent in/out sections on a model-cache hit', t => {
  const libraryId = state.ensureSession('disk-graph-reader', { cwd: path.join(home, 'disk-graph'), agentPreset: 'rp' }).libraryId
  state.savePrivateIndex(libraryId, { entries: {
    a: { title: 'canonical title never persisted', status: 'active', visibility: 'shared',
      links: [{ to: 'b', kind: 'relation', note: 'canonical note never persisted', evidence: { rule: 'private-evidence' } }] },
    b: { title: 'second node', status: 'active', visibility: 'shared', links: [{ to: 'c', kind: 'relation' }] },
    c: { title: 'third node', status: 'active', visibility: 'shared' },
  } })
  const first = getGraphOverview({ libraryId }), location = privateAdjacency(libraryId), disk = publication(location)
  assert.ok(fs.statSync(disk.file).size > 40)
  const before = graphAdjacencyDiagnostics(), readSync = fs.readSync, openSync = fs.openSync, fds = new Set(), rows = []
  t.mock.method(fs, 'openSync', function (file, ...args) {
    const fd = openSync.call(this, file, ...args)
    if (file === disk.file) fds.add(fd)
    else fds.delete(fd)
    return fd
  })
  t.mock.method(fs, 'readSync', function (fd, buffer, offset, length, position) {
    if (fds.has(fd)) rows.push({ length, position })
    return readSync.call(this, fd, buffer, offset, length, position)
  })
  const detail = getGraphOverview({ libraryId, focusId: 'b' })
  assert.equal(detail.revision, first.revision)
  assert.equal(publication(location).generation, disk.generation, 'a valid publication must be reused')
  assert.deepEqual(new Set(detail.nodes.map(node => node.id)), new Set(['a', 'b', 'c']))
  assert.deepEqual(new Set(detail.edges.map(edge => `${edge.from}>${edge.to}`)), new Set(['a>b', 'b>c']))
  assert.equal(detail.edges.find(edge => edge.from === 'a').note, 'canonical note never persisted')
  assert.deepEqual(detail.edges.find(edge => edge.from === 'a').evidence, { rule: 'private-evidence' })
  assert.ok(rows.filter(row => row.length === 4).length >= 4, 'read row-order indices for incoming and outgoing sections')
  const recordOffset = 32 + (3 + 1) * 8 + 2 * 8
  assert.ok(rows.filter(row => row.position >= recordOffset && row.length % 16 === 0)
    .reduce((sum, row) => sum + row.length, 0) >= 64, 'read actual edge records, including coalesced disk spans')
  assert.equal(graphAdjacencyDiagnostics().fallbacks, before.fallbacks)
  assert.ok(graphAdjacencyDiagnostics().hits > before.hits)
  const serialized = fs.readFileSync(path.join(path.dirname(disk.file), 'nodes.json'), 'utf8')
    + fs.readFileSync(path.join(path.dirname(disk.file), 'manifest.json'), 'utf8')
  assert.doesNotMatch(serialized, /canonical title|canonical note|private-evidence|memoryContext/)
})

test('warm graph service detects same-size restored-mtime edges corruption and deletion in the current request', () => {
  const libraryId = state.ensureSession('disk-corrupt-reader', { cwd: path.join(home, 'disk-corrupt'), agentPreset: 'rp' }).libraryId
  state.savePrivateIndex(libraryId, { entries: {
    a: { title: 'a', status: 'active', visibility: 'shared', links: [{ to: 'b', kind: 'relation' }] },
    b: { title: 'b', status: 'active', visibility: 'shared' },
  } })
  getGraphOverview({ libraryId }); getGraphOverview({ libraryId, focusId: 'b' })
  const location = privateAdjacency(libraryId), first = publication(location), stat = fs.statSync(first.file)
  const bytes = fs.readFileSync(first.file), warnings = []
  bytes[bytes.length - 1] ^= 1
  fs.writeFileSync(first.file, bytes); fs.utimesSync(first.file, stat.atime, stat.mtime)
  setWarnSink(message => warnings.push(message))
  try {
    const recovered = getGraphOverview({ libraryId, focusId: 'b' })
    assert.deepEqual(recovered.edges.map(edge => [edge.from, edge.to]), [['a', 'b']])
    assert.ok(warnings.some(message => message.includes('GRAPH_ADJACENCY_CORRUPT')))
    const second = publication(location)
    assert.notEqual(second.generation, first.generation)
    getGraphOverview({ libraryId, focusId: 'b' })
    fs.unlinkSync(second.file); warnings.length = 0
    const deleted = getGraphOverview({ libraryId, focusId: 'b' })
    assert.deepEqual(deleted.edges.map(edge => [edge.from, edge.to]), [['a', 'b']])
    assert.ok(warnings.some(message => message.includes('GRAPH_ADJACENCY_MISSING')))
    assert.notEqual(publication(location).generation, second.generation)
  } finally { setWarnSink(null) }
})

test('damage during an actual persistent batch discards that batch and returns current canonical edges', t => {
  const libraryId = state.ensureSession('disk-midread-reader', { cwd: path.join(home, 'disk-midread'), agentPreset: 'rp' }).libraryId
  state.savePrivateIndex(libraryId, { entries: {
    a: { title: 'a', status: 'active', visibility: 'shared', links: [{ to: 'b', kind: 'relation', note: 'current canonical evidence' }] },
    b: { title: 'b', status: 'active', visibility: 'shared' },
  } })
  const args = { libraryId, focusId: 'b' }
  getGraphOverview(args)
  const expected = getGraphOverview(args), location = privateAdjacency(libraryId), disk = publication(location)
  const bytes = fs.readFileSync(disk.file), readSync = fs.readSync, openSync = fs.openSync, fds = new Set(), warnings = []
  let damaged = false
  t.mock.method(fs, 'openSync', function (file, ...rest) {
    const fd = openSync.call(this, file, ...rest)
    if (file === disk.file) fds.add(fd)
    else fds.delete(fd)
    return fd
  })
  t.mock.method(fs, 'readSync', function (fd, buffer, offset, length, position) {
    const count = readSync.call(this, fd, buffer, offset, length, position)
    if (!damaged && fds.has(fd) && length === 16) {
      damaged = true; bytes[0] ^= 1; fs.writeFileSync(disk.file, bytes)
    }
    return count
  })
  setWarnSink(message => warnings.push(message))
  try {
    assert.deepEqual(getGraphOverview(args), expected)
    assert.equal(damaged, true, 'the corruption must happen after a real edge record read')
    assert.ok(warnings.some(message => message.includes('GRAPH_ADJACENCY_CORRUPT')))
    assert.notEqual(publication(location).generation, disk.generation)
  } finally { setWarnSink(null) }
})

test('global graph service also reads persistent sections and safely recovers its deleted index', t => {
  state.saveGlobalIndex({ entries: {
    ga: { title: 'global persistent a', status: 'active', links: [{ to: 'gb', kind: 'supports' }] },
    gb: { title: 'global persistent b', status: 'active' },
  } })
  getGlobalGraphOverview()
  const location = graphAdjacencyLocation({ scope: 'global', key: [dataDir(), 'global', ''] }), disk = publication(location)
  const readSync = fs.readSync, openSync = fs.openSync, fds = new Set(), rows = []
  t.mock.method(fs, 'openSync', function (file, ...args) {
    const fd = openSync.call(this, file, ...args)
    if (file === disk.file) fds.add(fd)
    else fds.delete(fd)
    return fd
  })
  t.mock.method(fs, 'readSync', function (fd, buffer, offset, length, position) {
    if (fds.has(fd)) rows.push(length)
    return readSync.call(this, fd, buffer, offset, length, position)
  })
  const result = getGlobalGraphOverview({ focusId: 'gb' })
  assert.deepEqual(result.edges.map(edge => [edge.from, edge.to]), [['ga', 'gb']])
  assert.ok(rows.includes(4) && rows.includes(16), 'the global service must use the persisted edge sections')
  fs.unlinkSync(disk.file)
  assert.deepEqual(getGlobalGraphOverview({ focusId: 'gb' }).edges, result.edges)
  assert.notEqual(publication(location).generation, disk.generation)
})

test('session permission filtering precedes clustering, domains, counts and edge generation', () => {
  const binding = state.ensureSession('p4-session', { cwd: path.join(home, 'private'), agentPreset: 'rp' })
  const libraryId = binding.libraryId, exec = { agent: { session: { header: { id: 'p4-session' } } } }
  const visible = createEntity({ libraryId, name: 'Visible entity' }), hidden = createEntity({ libraryId, name: 'Hidden entity' })
  state.savePrivateIndex(libraryId, { entries: {
    a: { title: 'visible', status: 'active', visibility: 'shared', domain: 'rp', links: [
      { to: visible.id, kind: 'person' }, { to: 'secret', kind: 'relation' }, { to: 'context', kind: 'relation' }, { to: 'deleted', kind: 'relation' }] },
    secret: { title: 'secret-title', status: 'active', visibility: 'secret', domain: 'secret-domain', links: [{ to: hidden.id, kind: 'person' }] },
    context: { title: 'context-title', status: 'active', visibility: 'shared', domain: 'hidden-domain', context: { characterId: 'other' } },
  } })
  const overview = getGraphOverview({ libraryId, exec, includeOrphans: true })
  const sessionDisk = privateAdjacency(libraryId, { sessionId: 'p4-session', memoryContext: binding.memoryContext || null, includeOrphans: true })
  const sessionGeneration = publication(sessionDisk).generation
  assert.equal(overview.totals.nodes, 3); assert.equal(overview.totals.edges, 2)
  assert.deepEqual(overview.domains, ['rp'])
  const detail = getGraphOverview({ libraryId, exec, clusterId: overview.nodes[0].id })
  assert.deepEqual(new Set(detail.nodes.map(node => node.id)), new Set(['a', visible.id, 'deleted']))
  assert.equal(detail.nodes.find(node => node.id === 'deleted').missing, true)
  assert.doesNotMatch(JSON.stringify(overview), /secret-title|context-title|Hidden entity|hidden-domain|secret-domain/)
  // Warm a management snapshot first: it must never be reused for a session.
  const management = getGraphOverview({ libraryId, includeOrphans: true })
  const managementDisk = privateAdjacency(libraryId, { includeOrphans: true })
  assert.notEqual(managementDisk.root, sessionDisk.root)
  assert.ok(fs.existsSync(managementDisk.pointer), 'management has an independent physical publication')
  assert.ok(management.totals.nodes > overview.totals.nodes)
  assert.deepEqual(getGraphOverview({ libraryId, exec }).totals, overview.totals)
  const managementPage = getGraphOverview({ libraryId, exec, management: true, nodeKind: 'person', includeOrphans: true })
  assert.deepEqual(managementPage.nodes.map(row => row.id), [visible.id])
  assert.doesNotMatch(JSON.stringify(managementPage), /secret-title|context-title|Hidden entity|hidden-domain|secret-domain/)
  const classicPages = [0, 1, 2].map(offset => getGraphOverview({ libraryId, exec, layout: 'classic', limit: 1, offset }))
  assert.deepEqual(new Set(classicPages.flatMap(page => page.nodes.map(node => node.id))), new Set(['a', visible.id, 'deleted']))
  assert.equal(classicPages.reduce((sum, page) => sum + page.edges.length, 0), 2)
  assert.doesNotMatch(JSON.stringify(classicPages), /secret-title|context-title|Hidden entity|hidden-domain|secret-domain/)
  assert.throws(() => getGraphOverview({ libraryId, exec, focusId: hidden.id }), /unknown or inaccessible/)
  const beforeRevision = overview.revision
  renameEntity({ libraryId, entityId: visible.id, name: 'Renamed entity' })
  const renamed = getGraphOverview({ libraryId, exec, clusterId: overview.nodes[0].id })
  assert.notEqual(renamed.revision, beforeRevision)
  assert.equal(renamed.nodes.find(node => node.id === visible.id).title, 'Renamed entity')
  getGraphOverview({ libraryId, exec, includeOrphans: true })
  assert.notEqual(publication(sessionDisk).generation, sessionGeneration, 'entity edits invalidate persisted topology too')
  state.setSessionBinding('p4-session', { memoryContext: { characterId: 'other' } })
  assert.ok(getGraphOverview({ libraryId, exec }).totals.nodes > overview.totals.nodes, 'context changes invalidate the permission view')
  assert.ok(fs.existsSync(privateAdjacency(libraryId, { sessionId: 'p4-session', memoryContext: { characterId: 'other' } }).pointer))
  getGraphOverview({ libraryId, exec, domain: 'rp' })
  assert.ok(fs.existsSync(privateAdjacency(libraryId, { sessionId: 'p4-session', memoryContext: { characterId: 'other' }, domain: 'rp' }).pointer))
  const otherLibrary = state.ensureSession('other-library', { cwd: path.join(home, 'other'), agentPreset: 'rp' }).libraryId
  assert.throws(() => getGraphOverview({ libraryId: otherLibrary, exec }), /not bound/)
})

test('overview preserves active lifecycle status and excludes archived management rows', () => {
  const binding = state.ensureSession('p4-status-session', { cwd: path.join(home, 'status-private'), agentPreset: 'rp' })
  const libraryId = binding.libraryId
  state.savePrivateIndex(libraryId, { entries: {
    active: { title: 'active row', status: 'active', visibility: 'shared', domain: 'rp' },
    archived: { title: 'archived row', status: 'archived', visibility: 'shared', domain: 'rp' },
  } })
  const metadata = getGraphOverview({ libraryId })
  const management = getGraphOverview({ libraryId, bbox: metadata.bbox, zoom: 1, limit: 3000 })
  assert.equal(management.nodes.find(node => node.id === 'active').status, 'active')
  assert.equal(management.nodes.some(node => node.id === 'archived'), false)
})

test('global overview hides existing suppressed targets and preserves deleted placeholders', async () => {
  state.saveGlobalIndex({ entries: {
    ga: { title: 'global-a', status: 'active', domain: 'coding', links: [
      { id: 'same', to: 'gb', kind: 'related' }, { to: 'hidden', kind: 'supports' }, { to: 'gone', kind: 'supports' }] },
    gb: { title: 'global-b', status: 'active', domain: 'coding', links: [{ id: 'same', to: 'ga', kind: 'related' }] },
    hidden: { title: 'suppressed-title', status: 'suppressed', domain: 'hidden-domain' },
  } })
  const overview = getGlobalGraphOverview()
  assert.equal(overview.scope, 'global'); assert.equal(overview.totals.nodes, 3); assert.equal(overview.totals.edges, 2)
  assert.deepEqual(overview.domains, ['coding']); assert.doesNotMatch(JSON.stringify(overview), /suppressed-title|hidden-domain/)
  const rpc = await dispatch({}, 'getGraph', { scope: 'global', overview: true })
  assert.deepEqual(rpc, overview)
  const legacy = await dispatch({}, 'getGraph', { scope: 'global' })
  assert.equal(legacy.overview, undefined); assert.equal(legacy.nodes.length, 3)
})

test('private RPC opt-in leaves the existing bounded graph unchanged', async () => {
  const libraryId = state.ensureSession('legacy-private', { cwd: path.join(home, 'legacy'), agentPreset: 'rp' }).libraryId
  state.savePrivateIndex(libraryId, { entries: Object.fromEntries(fixture(205, false).nodes.map(node => [node.id, { title: node.title, status: 'active', visibility: 'shared' }])) })
  assert.equal(getGraph({ libraryId, limit: 5000 }).nodes.length, 200)
  const rpc = await dispatch({}, 'getGraph', { libraryId, overview: true })
  assert.equal(rpc.mode, 'clusters'); assert.equal(rpc.totals.nodes, 205)
  assert.equal(rpc.nodes.length, 200); assert.equal(rpc.nextOffset, 200)
})

test('overview page parameters stay finite, bounded and serializable', () => {
  const model = buildGraphOverview(fixture(205, false))
  const page = selectGraphOverview(model, { limit: '2', offset: '3' })
  assert.equal(page.limit, 2); assert.equal(page.offset, 3); assert.equal(page.nextOffset, 5)
  assert.equal(selectGraphOverview(model, { limit: 0 }).limit, 1)
  assert.equal(selectGraphOverview(model, { offset: -3 }).offset, 0)
  assert.equal(selectGraphOverview(model, { offset: 999 }).nextOffset, null)
  for (const key of ['limit', 'offset', 'depth', 'zoom']) for (const value of [Infinity, -Infinity, NaN, {}, [], true, 'bad', '']) {
    assert.throws(() => selectGraphOverview(model, { [key]: value }), new RegExp(key))
  }
  assert.throws(() => selectGraphOverview(model, { offset: Number.MAX_SAFE_INTEGER + 1 }), /offset/)
  let builds = 0
  assert.throws(() => cachedGraphOverview({ key: 'bad-page', revision: 'r1', build: () => { builds++; return fixture(1) } }, { offset: Infinity }), /offset/)
  assert.equal(builds, 0, 'invalid query parameters must be rejected before building a full graph')
  assert.deepEqual(JSON.parse(JSON.stringify(page)).offset, 3)
})

test('RPC session identity cannot reuse management or another context cache', async () => {
  const sessionId = 'rpc-graph-reader', binding = state.ensureSession(sessionId, { cwd: path.join(home, 'rpc-private'), agentPreset: 'rp' })
  const libraryId = binding.libraryId
  state.setSessionBinding(sessionId, { memoryContext: { characterId: 'alice' } })
  state.savePrivateIndex(libraryId, { entries: {
    shared: { title: 'public', status: 'active', visibility: 'shared', links: [{ to: 'secret', kind: 'relation' }] },
    alice: { title: 'alice-only', status: 'active', visibility: 'shared', context: { knownBy: ['alice'] } },
    bob: { title: 'bob-only', status: 'active', visibility: 'shared', context: { characterId: 'bob' } },
    secret: { title: 'secret-only', status: 'active', visibility: 'secret', domain: 'secret-domain' },
  } })
  assert.equal(getGraphOverview({ libraryId }).totals.nodes, 4)
  for (const overview of [false, true]) {
    const result = await dispatch({}, 'getGraph', { libraryId, sessionId, overview })
    assert.equal(result.totals?.nodes ?? result.nodes.length, 2)
    assert.doesNotMatch(JSON.stringify(result), /bob-only|secret-only|secret-domain/)
  }
  state.setSessionBinding(sessionId, { memoryContext: { characterId: 'bob' } })
  const changed = await dispatch({}, 'getGraph', { libraryId, sessionId, overview: true })
  assert.doesNotMatch(JSON.stringify(changed), /alice-only|secret-only/)
  await assert.rejects(() => dispatch({}, 'getGraph', { libraryId, sessionId: 'unknown-graph-reader', overview: true }), /not bound/)
  state.setSessionBinding(sessionId, { useLibrary: false })
  await assert.rejects(() => dispatch({}, 'getGraph', { libraryId, sessionId, overview: true }), /turned off/)
})

test('whole graph revisions detect equal-size external index and entity changes', () => {
  const libraryId = state.ensureSession('graph-stat-reader', { cwd: path.join(home, 'graph-stat'), agentPreset: 'rp' }).libraryId
  const entity = createEntity({ libraryId, name: 'Entity old' })
  state.savePrivateIndex(libraryId, { entries: { a: { title: 'Private old', status: 'active', visibility: 'shared', links: [{ to: entity.id, kind: 'person' }] } } })
  const first = getGraphOverview({ libraryId }), file = path.join(indexDir(), `${libraryId}.json`)
  const stat = fs.statSync(file)
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('Private old', 'Private new'))
  fs.utimesSync(file, stat.atime, stat.mtime)
  const next = getGraphOverview({ libraryId, clusterId: first.nodes[0].id })
  assert.notEqual(next.revision, first.revision)
  assert.equal(next.nodes.find(node => node.id === 'a').title, 'Private new')
  const entityFile = path.join(indexDir(), `${libraryId}.entities.json`), entityStat = fs.statSync(entityFile)
  fs.writeFileSync(entityFile, fs.readFileSync(entityFile, 'utf8').replace('Entity old', 'Entity new'))
  fs.utimesSync(entityFile, entityStat.atime, entityStat.mtime)
  const renamed = getGraphOverview({ libraryId, clusterId: first.nodes[0].id })
  assert.notEqual(renamed.revision, next.revision)
  assert.equal(renamed.nodes.find(node => node.id === entity.id).title, 'Entity new')
  state.saveGlobalIndex({ entries: { g: { title: 'Global old', status: 'active' } } })
  const global = getGlobalGraphOverview(), globalFile = path.join(indexDir(), 'global.json'), globalStat = fs.statSync(globalFile)
  fs.writeFileSync(globalFile, fs.readFileSync(globalFile, 'utf8').replace('Global old', 'Global new'))
  fs.utimesSync(globalFile, globalStat.atime, globalStat.mtime)
  const revised = getGlobalGraphOverview()
  assert.notEqual(revised.revision, global.revision); assert.equal(revised.nodes[0].title, 'Global new')
})

test('recall relation cache also invalidates same-length restored-mtime edits and never caches unversioned snapshots', () => {
  const libraryId = state.ensureSession('relation-stat-reader', { cwd: path.join(home, 'relation-stat'), agentPreset: 'rp' }).libraryId
  state.savePrivateIndex(libraryId, { entries: {
    a: { title: 'a', status: 'active', visibility: 'shared', links: [{ to: 'b', kind: 'relation', note: 'current scene' }] },
    b: { title: 'b', status: 'active', visibility: 'shared' }, c: { title: 'c', status: 'active', visibility: 'shared' },
  } })
  assert.equal(recallRelations(libraryId, state.readPrivateIndex(libraryId), 'a', null)[0].id, 'b')
  const file = path.join(indexDir(), `${libraryId}.json`), stat = fs.statSync(file)
  const original = fs.readFileSync(file, 'utf8'), edited = original.replace(/"to"\s*:\s*"b"/, match => match.replace('"b"', '"c"'))
  assert.notEqual(edited, original); assert.equal(edited.length, original.length)
  fs.writeFileSync(file, edited); fs.utimesSync(file, stat.atime, stat.mtime)
  assert.equal(recallRelations(libraryId, state.readPrivateIndex(libraryId), 'a', null)[0].id, 'c')
  const detached = structuredClone(state.readPrivateIndex(libraryId))
  detached.entries.a.links[0].to = 'b'
  assert.equal(recallRelations(libraryId, detached, 'a', null)[0].id, 'b')
  detached.entries.a.links[0].to = 'c'
  assert.equal(recallRelations(libraryId, detached, 'a', null)[0].id, 'c')
})

test('a warm session graph invalidates when an expiry crosses without a write', t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const sessionId = 'graph-expiry-reader', binding = state.ensureSession(sessionId, { cwd: path.join(home, 'graph-expiry'), agentPreset: 'rp' })
  const libraryId = binding.libraryId
  const exec = { agent: { session: { header: { id: sessionId } } } }
  state.savePrivateIndex(libraryId, { entries: { a: { title: 'expires-soon', status: 'active', visibility: 'shared', expiresAt: new Date(now + 1000).toISOString() } } })
  const first = getGraphOverview({ libraryId, exec })
  const location = privateAdjacency(libraryId, { sessionId, memoryContext: binding.memoryContext || null })
  const generation = publication(location).generation
  assert.equal(first.totals.nodes, 1)
  now += 1001
  const next = getGraphOverview({ libraryId, exec })
  assert.notEqual(next.revision, first.revision); assert.equal(next.totals.nodes, 0)
  assert.notEqual(publication(location).generation, generation, 'expiry invalidates the persistent publication without a write')
})

test('corrupt graph indexes report failure and never masquerade as an empty graph', () => {
  const libraryId = state.ensureSession('graph-corrupt-reader', { cwd: path.join(home, 'graph-corrupt'), agentPreset: 'rp' }).libraryId
  const files = [[path.join(indexDir(), `${libraryId}.json`), [() => getGraphOverview({ libraryId }), () => getGraph({ libraryId })]],
    [path.join(indexDir(), 'global.json'), [() => getGlobalGraphOverview(), () => getGlobalGraph()]],
    [path.join(indexDir(), `${libraryId}.json`), [() => getGraphOverview({ libraryId, management: true })]]]
  for (const [file, readers] of files) {
    fs.writeFileSync(file, '{invalid graph fixture')
    for (const read of readers) { assert.throws(read, /cannot read graph index/); assert.throws(read, /cannot read graph index/) }
    fs.writeFileSync(file, JSON.stringify({ entries: { recovered: { title: 'recovered', status: 'active', visibility: 'shared' } } }))
    for (const read of readers) { const result = read(); assert.equal(result.totals?.nodes ?? result.nodes.length, 1) }
  }
})
