import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { denseGraph } from './graph-geometry-fixture.mjs'

const count = Number(process.argv.find(value => value.startsWith('--count='))?.split('=')[1] || 3000)
const samples = Number(process.argv.find(value => value.startsWith('--samples='))?.split('=')[1] || 3)
assert.ok(Number.isSafeInteger(count) && count >= 3 && count <= 100000)
assert.ok(Number.isSafeInteger(samples) && samples >= 1 && samples <= 20)
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-graph-service-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const { getGraphOverview } = await import('../lib/graph.js')
const { graphAdjacencyDiagnostics } = await import('../lib/graph-adjacency-index.js')
const { cacheDiagnostics } = await import('../lib/bounded-cache.js')
const { setWarnSink } = await import('../lib/paths.js')
const provenance = () => Object.fromEntries(['lib/graph-overview.js', 'lib/graph-adjacency-index.js', 'lib/graph.js',
  'lib/global-graph.js', 'scripts/graph-service-bench.mjs', 'scripts/graph-geometry-fixture.mjs'].map(name => {
  const bytes = fs.readFileSync(new URL(`../${name}`, import.meta.url))
  return [name, { bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') }]
}))
const startProvenance = provenance()
const percentile = values => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * .95))]
const warnings = [], measurements = []
setWarnSink(value => warnings.push(value))
function measure(name, read) {
  const calls = { openSync: 0, readSync: 0, lstatSync: 0, statSync: 0 }, originals = {}
  for (const key of Object.keys(calls)) {
    originals[key] = fs[key]
    fs[key] = function (...args) { calls[key]++; return originals[key].apply(this, args) }
  }
  const start = performance.now()
  let value
  try { value = read() } finally { for (const key of Object.keys(calls)) fs[key] = originals[key] }
  const row = { name, ms: performance.now() - start, nodes: value.nodes.length, edges: value.edges.length,
    totalNodes: value.totals.nodes, calls }
  measurements.push(row); console.log(JSON.stringify(row))
  return value
}
try {
  const graph = denseGraph(count), entries = Object.fromEntries(graph.nodes.map(node => [node.id,
    { title: node.title, status: 'active', visibility: 'shared', domain: 'coding', links: [] }]))
  for (const edge of graph.edges) entries[edge.from].links.push({ to: edge.to, kind: edge.kind, source: edge.source })
  const libraryId = state.ensureSession('service-bench', { cwd: path.join(home, 'workspace'), agentPreset: 'coding' }).libraryId
  state.savePrivateIndex(libraryId, { entries })
  const first = measure('cold-overview-including-adjacency-publication', () => getGraphOverview({ libraryId }))
  const detail = { libraryId, bbox: first.bbox, zoom: 1, limit: 3000 }
  measure('warm-overview-cold-persistent-validation', () => getGraphOverview({ libraryId }))
  for (let i = 0; i < samples; i++) {
    const page = measure(`warm-detail-${i + 1}`, () => getGraphOverview(detail))
    assert.equal(page.nodes.length, Math.min(3000, count))
    const ids = new Set(page.nodes.map(node => node.id))
    assert.ok(page.edges.every(edge => ids.has(edge.from) && ids.has(edge.to)))
    assert.ok(page.edges.length > 0)
  }
  measure('warm-focus-depth-1', () => getGraphOverview({ libraryId, focusId: graph.nodes[0].id }))
  const detailP95Ms = percentile(measurements.filter(row => row.name.startsWith('warm-detail')).map(row => row.ms))
  const endProvenance = provenance()
  assert.deepEqual(endProvenance, startProvenance, 'service sources must remain unchanged throughout this benchmark')
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), count, sourceEdges: graph.edges.length, samples,
    measurement: 'actual graph service, isolated canonical JSON admitted by fixture write; includes file checks/section reads/selection/structuredClone; instrumented synchronous fs call counts',
    measurements, detailP95Ms, detailUnder2s: detailP95Ms < 2000,
    provenance: { start: startProvenance, end: endProvenance, unchanged: true },
    cache: cacheDiagnostics(), adjacency: graphAdjacencyDiagnostics(), warnings }, null, 2))
  if (process.argv.includes('--strict') && detailP95Ms >= 2000) process.exitCode = 1
} finally {
  setWarnSink(null); state.flushState(); fs.rmSync(home, { recursive: true, force: true })
}
