import { createHash } from 'node:crypto'
import { createBoundedCache, estimateBytes } from './bounded-cache.js'
import { onClearCaches } from './state.js'

export const GRAPH_DETAIL_LIMIT = 3000
export const GRAPH_CLUSTER_LIMIT = 200
const CLUSTER_SIZE = 1000
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0
const compareEdges = (a, b) => compare(a.from, b.from) || compare(a.to, b.to) || compare(a.kind || '', b.kind || '')
const digest = ids => createHash('sha256').update(JSON.stringify(ids)).digest('hex').slice(0, 24)
const canonicalKey = value => Array.isArray(value) ? value.map(canonicalKey)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalKey(value[key])])) : value
// A compact CSR adjacency avoids one Map + array allocation per node. Accounting
// includes row/map overhead and variable text; it remains an estimate, not RSS.
const graphBytes = model => model instanceof Map ? estimateBytes(model)
  : model.nodes.reduce((sum, node) => sum + 224 + String(node.id).length * 2 + String(node.title || '').length * 2, 0)
    + model.edges.reduce((sum, edge) => sum + 112 + String(edge.note || '').length * 2 + (edge.evidence ? JSON.stringify(edge.evidence).length * 2 : 0), 0)
    + model.sourceEdges.length * 8 + model.clusters.length * 768 + model.adjacencyOffsets.byteLength + model.adjacencyEdges.byteLength
const cache = createBoundedCache({ name: 'graph-overview', maxEntries: 32, maxBytes: 48 * 1024 * 1024, ttlMs: 120000, sizeOf: graphBytes })
onClearCaches(() => { try { cache.clear() } catch {} })
const intersects = (a, b) => a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY
const inside = (node, box) => node.x >= box.minX && node.x <= box.maxX && node.y >= box.minY && node.y <= box.maxY

// Recall's canonical inverted links share this total budget with overview
// models. Unversioned caller-owned snapshots are deliberately never retained.
export function cachedGraphRelations({ key, revision, build }) {
  const cacheKey = JSON.stringify(['relations', key, revision])
  let result = revision ? cache.get(cacheKey) : null
  if (!result) { result = build(); if (revision) cache.set(cacheKey, result) }
  return result
}

function pageNumber(value, fallback, name, min, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === null) return fallback
  if (!['number', 'string'].includes(typeof value) || String(value).trim() === ''
    || !Number.isFinite(Number(value)) || !Number.isSafeInteger(Math.floor(Number(value)))) throw new Error(`invalid graph ${name}`)
  return Math.min(max, Math.max(min, Math.floor(Number(value))))
}

export function graphBounds(value) {
  if (value === undefined || value === null) return null
  const box = Array.isArray(value) ? { minX: value[0], minY: value[1], maxX: value[2], maxY: value[3] } : value
  if (!box || !['minX', 'minY', 'maxX', 'maxY'].every(key => typeof box[key] === 'number' && Number.isFinite(box[key]))
    || box.minX > box.maxX || box.minY > box.maxY) throw new Error('bbox must contain finite ordered minX/minY/maxX/maxY')
  return { minX: box.minX, minY: box.minY, maxX: box.maxX, maxY: box.maxY }
}

function graphQuery({ clusterId, bbox, zoom = 0, limit, offset = 0, focusId, depth = 1, query, layout, nodeKind, nodeStatus, management = false } = {}) {
  if (query !== undefined && query !== null && (typeof query !== 'string' || query.length > 256)) throw new Error('invalid graph query: expected a string of at most 256 characters')
  const search = (query || '').normalize('NFKC').trim().toLowerCase()
  if (search.length > 256) throw new Error('invalid graph query: normalized length exceeds 256 characters')
  const box = graphBounds(bbox)
  if (!['number', 'string'].includes(typeof zoom) || String(zoom).trim() === '' || !Number.isFinite(Number(zoom))) throw new Error('invalid graph zoom')
  if (nodeKind && !['memory', 'global', 'person', 'place', 'thing', 'org'].includes(nodeKind)) throw new Error('invalid graph node kind')
  if (nodeStatus && !['confirmed', 'provisional', 'active', 'archived', 'suppressed', 'expired', 'pending_review', 'superseded'].includes(nodeStatus)) throw new Error('invalid graph node status')
  const detail = Boolean(management === true || layout === 'classic' || search || nodeKind || nodeStatus || clusterId || focusId || (box && Number(zoom) >= 1))
  const max = detail ? GRAPH_DETAIL_LIMIT : GRAPH_CLUSTER_LIMIT
  return { box, detail, search, cap: pageNumber(limit, max, 'limit', 1, max), start: pageNumber(offset, 0, 'offset', 0),
    hops: pageNumber(depth, 1, 'depth', 0, 2) }
}

/** Pure derived data. Callers must enforce visibility before handing us a row. */
export function buildGraphOverview(graph, { revision = null, scope = 'private', positionScope = scope } = {}) {
  const nodes = [...new Map((graph.nodes || []).map(node => [node.id, {
    id: node.id, title: node.title, kind: node.kind, layer: node.layer, strength: node.strength,
    degree: node.degree || 0, missing: Boolean(node.missing), domain: node.domain, status: node.status,
    clusterId: null, componentId: null, x: 0, y: 0,
  }])).values()].sort((a, b) => compare(a.id, b.id))
  const byId = new Map(nodes.map((node, i) => [node.id, i]))
  const parents = Int32Array.from(nodes, (_, i) => i)
  const root = i => {
    while (parents[i] !== i) { parents[i] = parents[parents[i]]; i = parents[i] }
    return i
  }
  // Persistent ordinals refer to extraction order, not the deterministic sort
  // used for components. Both arrays share the same canonical metadata objects.
  const sourceEdges = (graph.edges || []).map(edge => ({ ...edge }))
  const edges = sourceEdges.filter(edge => byId.has(edge.from) && byId.has(edge.to))
    .sort(compareEdges)
  const adjacencyOffsets = new Uint32Array(nodes.length + 1)
  for (const edge of edges) {
    const from = byId.get(edge.from), to = byId.get(edge.to), a = root(from), b = root(to)
    if (a !== b) parents[Math.max(a, b)] = Math.min(a, b)
    adjacencyOffsets[from + 1]++
    if (from !== to) adjacencyOffsets[to + 1]++
  }
  for (let i = 1; i < adjacencyOffsets.length; i++) adjacencyOffsets[i] += adjacencyOffsets[i - 1]
  const adjacencyEdges = new Uint32Array(adjacencyOffsets[nodes.length]), cursor = adjacencyOffsets.slice(0, -1)
  edges.forEach((edge, i) => {
    const from = byId.get(edge.from), to = byId.get(edge.to)
    adjacencyEdges[cursor[from]++] = i
    if (from !== to) adjacencyEdges[cursor[to]++] = i
  })
  const components = new Map()
  for (let i = 0; i < nodes.length; i++) {
    const key = root(i)
    if (!components.has(key)) components.set(key, [])
    components.get(key).push(nodes[i])
  }
  const clusters = [], clusterOf = new Map(), members = new Map()
  for (const list of components.values()) {
    const componentId = `component-${digest(list.map(node => node.id))}`
    for (let start = 0; start < list.length; start += CLUSTER_SIZE) {
      const rows = list.slice(start, start + CLUSTER_SIZE)
      const id = `cluster-${digest(rows.map(node => node.id))}`
      const domains = [...new Set(rows.map(node => node.domain).filter(Boolean))].sort()
      const representative = rows.reduce((best, node) => (node.degree || 0) > (best.degree || 0) ? node : best)
      const strength = rows.reduce((sum, node) => sum + (Number(node.strength) || 0), 0) / rows.length
      const cluster = { id, clusterId: id, componentId, kind: 'cluster', count: rows.length,
        title: representative.title || representative.id, representativeId: representative.id,
        domain: domains.length === 1 ? domains[0] : null, domains, strength, averageDecay: strength }
      clusters.push(cluster); members.set(id, rows)
      for (const node of rows) { node.clusterId = id; node.componentId = componentId; clusterOf.set(node.id, id) }
    }
  }
  clusters.sort((a, b) => compare(a.id, b.id))
  const columns = Math.max(1, Math.ceil(Math.sqrt(clusters.length)))
  const side = Math.ceil(Math.sqrt(CLUSTER_SIZE)) * 28 + 80
  let maxX = 0, maxY = 0
  clusters.forEach((cluster, i) => {
    cluster.x = (i % columns) * side; cluster.y = Math.floor(i / columns) * side
    const rows = members.get(cluster.id), cols = Math.ceil(Math.sqrt(rows.length))
    const half = Math.max(24, cols * 14)
    cluster.bbox = { minX: cluster.x - half, maxX: cluster.x + half, minY: cluster.y - half, maxY: cluster.y + half }
    maxX = Math.max(maxX, cluster.bbox.maxX); maxY = Math.max(maxY, cluster.bbox.maxY)
    rows.forEach((node, j) => {
      node.x = cluster.x + (j % cols - (cols - 1) / 2) * 28
      node.y = cluster.y + (Math.floor(j / cols) - (Math.ceil(rows.length / cols) - 1) / 2) * 28
    })
  })
  const clusterEdges = new Map()
  for (const edge of edges) {
    const from = clusterOf.get(edge.from), to = clusterOf.get(edge.to)
    if (from === to) continue
    const pair = [from, to].sort(), key = JSON.stringify(pair)
    if (!clusterEdges.has(key)) clusterEdges.set(key, { from: pair[0], to: pair[1], kind: 'aggregate', count: 0, source: 'auto' })
    clusterEdges.get(key).count++
  }
  const totals = { nodes: nodes.length, edges: edges.length, clusters: clusters.length, components: components.size,
    memories: nodes.filter(node => node.kind === 'memory' || node.kind === 'global').length,
    entities: nodes.filter(node => !['memory', 'global'].includes(node.kind) && !node.missing).length,
    missing: nodes.filter(node => node.missing).length }
  return { revision, scope, positionScope, nodes, byId, edges, sourceEdges, adjacencyOffsets, adjacencyEdges, clusters, members,
    clusterEdges: [...clusterEdges.values()], domains: [...(graph.domains || [])], totals,
    bbox: nodes.length ? { minX: -side / 2, minY: -side / 2, maxX, maxY } : null }
}

function* incidentEdges(model, ids, adjacency = null, outgoingOnly = false) {
  if (adjacency) {
    try {
      const groups = typeof adjacency.selectMany === 'function'
        ? [adjacency.selectMany({ outgoing: ids, ...(outgoingOnly ? {} : { incoming: ids }) })]
        : ids.flatMap(id => outgoingOnly ? [adjacency.outgoing(id)] : [adjacency.outgoing(id), adjacency.incoming(id)])
      for (const rows of groups) for (const row of rows) {
        const edge = model.sourceEdges[row.ordinal]
        if (!Number.isSafeInteger(row.ordinal) || row.ordinal < 0 || !edge || edge.from !== row.from
          || edge.to !== row.to || edge.kind !== row.kind
          || !model.byId.has(edge.from) || !model.byId.has(edge.to)) throw new Error('topology does not match canonical edge metadata')
        yield edge
      }
    } catch (cause) {
      const error = new Error('graph adjacency selection failed; use canonical topology', { cause })
      error.code = 'GRAPH_ADJACENCY_SELECTION_FAILED'
      throw error
    }
    return
  }
  for (const id of ids) {
    const index = model.byId.get(id)
    if (index === undefined) continue
    for (let i = model.adjacencyOffsets[index]; i < model.adjacencyOffsets[index + 1]; i++) yield model.edges[model.adjacencyEdges[i]]
  }
}

const matchesText = (value, query) => String(value ?? '').normalize('NFKC').trim().toLowerCase().includes(query)

function matchesEvidence(value, query) {
  if (value === null || value === undefined) return false
  const pending = [value], seen = new WeakSet()
  while (pending.length) {
    const item = pending.pop()
    if (item === null || item === undefined) continue
    if (typeof item !== 'object') { if (matchesText(item, query)) return true; continue }
    if (seen.has(item)) continue
    seen.add(item)
    if (Array.isArray(item)) for (const child of item) pending.push(child)
    else for (const [key, child] of Object.entries(item)) {
      if (matchesText(key, query)) return true
      pending.push(child)
    }
  }
  return false
}

function searchGraphOverview(model, query, start, cap, accepts = () => true) {
  // One byte per authorized node, not a second full result graph or a query
  // cache. Scan every match for exact totals while retaining only this page.
  const linked = new Uint8Array(model.nodes.length)
  for (const edge of model.edges) {
    if (![edge.note, edge.kind, edge.source, edge.rule].some(value => value !== null && value !== undefined && matchesText(value, query))
      && !matchesEvidence(edge.evidence, query)) continue
    linked[model.byId.get(edge.from)] = 1
    linked[model.byId.get(edge.to)] = 1
  }
  const selected = []
  let total = 0
  for (let i = 0; i < model.nodes.length; i++) {
    const node = model.nodes[i]
    if (!accepts(node)) continue
    if (!linked[i] && !matchesText(node.id, query) && !matchesText(node.title, query)) continue
    linked[i] = 1
    if (total >= start && selected.length < cap) selected.push(node)
    total++
  }
  return { selected, total, matches: linked }
}

/** Cache keys include library path and the caller's complete visibility context. */
export function cachedGraphOverview({ key, revision, build, adjacency: openAdjacency, onAdjacencyError }, args = {}) {
  graphQuery(args)
  const identity = canonicalKey(key), cacheKey = JSON.stringify([identity, revision])
  let model = revision ? cache.get(cacheKey) : null
  let graph, adjacency = null
  const source = () => graph ||= (model ? { nodes: model.nodes, edges: model.sourceEdges, domains: model.domains } : build())
  // Validate the publication on every request, including model-cache hits. A
  // handle can also fall back during a section read if files change afterwards.
  // Complete classic graphs already need the canonical model and its CSR.
  // Management pages also use that model's CSR: source fingerprints still
  // validate each request, without reopening the derived disk index per book.
  if (openAdjacency && args.layout !== 'classic' && args.management !== true) {
    try { adjacency = openAdjacency(source) } catch (error) { onAdjacencyError?.(error) }
    // A rebuild's request-scoped source facade may scan all edges per lookup.
    // The current canonical model already has CSR; use it for this request.
    if (adjacency?.backend === 'source') adjacency = null
  }
  if (!model) {
    model = buildGraphOverview(source(), { revision, scope: args.scope || 'private', positionScope: `graph-${digest(identity)}` })
    if (revision) cache.set(cacheKey, model)
  }
  try { return selectGraphOverview(model, args, adjacency) } catch (error) {
    if (!adjacency || error.code !== 'GRAPH_ADJACENCY_SELECTION_FAILED') throw error
    onAdjacencyError?.(error)
    return selectGraphOverview(model, args)
  }
}

export function selectGraphOverview(model, { clusterId, bbox, zoom = 0, limit, offset = 0, focusId, depth = 1, query, layout, nodeKind, nodeStatus, management = false } = {}, adjacency = null) {
  const classic = layout === 'classic'
  const { box, detail, cap, start, hops, search } = graphQuery({ clusterId, bbox, zoom, limit, offset, focusId, depth, query, layout, nodeKind, nodeStatus, management })
  const accepts = node => (!nodeKind || node.kind === nodeKind) && (!nodeStatus || node.status === nodeStatus)
  let candidates, selectedEdges, selected, total, matches
  if (search) {
    ({ selected, total, matches } = searchGraphOverview(model, search, start, cap, accepts))
  } else if (classic) {
    candidates = model.nodes
  } else if (clusterId) {
    candidates = model.members.get(String(clusterId))
    if (!candidates) throw new Error('unknown or inaccessible graph cluster')
  } else if (focusId) {
    if (!model.byId.has(String(focusId))) throw new Error('unknown or inaccessible graph focus')
    const focus = String(focusId), seen = new Set([focus])
    let frontier = [focus]
    for (let hop = 0; hop < hops && frontier.length; hop++) {
      const next = []
      for (const edge of incidentEdges(model, frontier, adjacency)) {
        for (const id of [edge.from, edge.to]) if (!seen.has(id)) { seen.add(id); next.push(id) }
      }
      frontier = next
    }
    candidates = [focus, ...[...seen].filter(id => id !== focus).sort(compare)].map(id => model.nodes[model.byId.get(id)])
  } else if (detail && !box) {
    candidates = model.nodes
  } else if (detail) {
    candidates = model.clusters.filter(cluster => intersects(cluster.bbox, box)).flatMap(cluster => model.members.get(cluster.id))
  } else candidates = model.clusters
  if (!search) {
    if (box && !classic) candidates = candidates.filter(node => node.kind === 'cluster' ? intersects(node.bbox, box) : inside(node, box))
    if (nodeKind || nodeStatus) candidates = candidates.filter(accepts)
    total = candidates.length
    selected = candidates.slice(start, start + cap)
  }
  const ids = new Set(selected.map(node => node.id))
  if (detail) {
    const seen = new Set()
    selectedEdges = []
    for (const edge of incidentEdges(model, selected.map(node => node.id), adjacency, true)) {
      // Classic pages are assembled into one complete graph by the client.
      // Keep cross-page edges; every endpoint already belongs to this authorized model.
      const targetSelected = classic ? !search || matches[model.byId.get(edge.to)] : ids.has(edge.to)
      if (ids.has(edge.from) && targetSelected && !seen.has(edge)) { seen.add(edge); selectedEdges.push(edge) }
    }
    selectedEdges.sort(compareEdges)
  } else selectedEdges = model.clusterEdges.filter(edge => ids.has(edge.from) && ids.has(edge.to))
  const next = start + selected.length
  // Detach responses: neither a caller nor a canvas may mutate cached metadata.
  const displayNodes = classic ? selected.map(({ x, y, clusterId, componentId, ...node }) => node) : selected
  return structuredClone({ overview: true, mode: classic ? 'classic' : detail ? 'detail' : 'clusters', revision: model.revision,
    scope: model.scope, positionScope: model.positionScope, nodes: displayNodes, edges: selectedEdges, clusters: detail ? [] : selected,
    totals: model.totals, total, bbox: model.bbox, domains: model.domains,
    limit: cap, offset: start, nextOffset: next < total ? next : null,
    truncated: next < total, clusterId: search || classic ? null : clusterId || null, focusId: search || classic ? null : focusId || null,
    ...(search ? { query: search } : {}) })
}
