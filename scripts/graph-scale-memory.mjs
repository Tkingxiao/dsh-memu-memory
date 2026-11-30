import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

assert.equal(typeof global.gc, 'function', 'run with node --expose-gc --import ./tests/loader-register.mjs')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-graph-memory-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const { getGraphOverview } = await import('../lib/graph.js')
const { cacheDiagnostics } = await import('../lib/bounded-cache.js')
const { graphAdjacencyDiagnostics } = await import('../lib/graph-adjacency-index.js')
const count = Number(process.argv[2]) || 100000
const gcMemory = () => { global.gc(); global.gc(); return process.memoryUsage() }
try {
  const libraryId = state.ensureSession('p4-memory', { cwd: path.join(home, 'workspace'), agentPreset: 'coding' }).libraryId
  let entries = {}
  for (let i = 0; i < count; i++) entries[`m-${i}`] = {
    title: `Synthetic memory ${i}`, status: 'active', visibility: 'shared', domain: 'coding',
    links: i % 1000 ? [{ to: `m-${i - 1}`, kind: 'relation', source: 'auto' }] : [],
  }
  state.savePrivateIndex(libraryId, { entries }); entries = null
  state.readPrivateIndex(libraryId)
  const before = gcMemory(), start = performance.now()
  let result = getGraphOverview({ libraryId })
  const coldMs = performance.now() - start
  assert.equal(result.totals.nodes, count)
  result = null
  // The first call publishes via a request-scoped source fallback. A second
  // call must load persistent metadata before measuring its retained memory.
  const metadataStart = performance.now()
  getGraphOverview({ libraryId })
  const persistentMetadataLoadMs = performance.now() - metadataStart
  const after = gcMemory()
  for (let i = 0; i < 5; i++) getGraphOverview({ libraryId })
  const cache = cacheDiagnostics()['graph-overview']
  assert.ok(cache.hits >= 5, '100k model must fit the declared graph cache budget')
  console.log(JSON.stringify({ count, coldMs, persistentMetadataLoadMs, before, after,
    retainedHeapDeltaMiB: (after.heapUsed - before.heapUsed) / 2 ** 20,
    retainedExternalDeltaMiB: (after.external - before.external) / 2 ** 20,
    processRssMiB: after.rss / 2 ** 20, cache, adjacency: graphAdjacencyDiagnostics(),
    graphResidentEstimatedCapMiB: (cache.maxBytes + graphAdjacencyDiagnostics().cache.maxBytes) / 2 ** 20,
    interpretation: 'graph-only incremental retained heap after explicit GC, now including persistent adjacency metadata; canonical index already admitted; process RSS includes all imports/canonical cache and transient allocations; not a whole-application or <400MiB claim' }, null, 2))
} finally {
  state.flushState(); fs.rmSync(home, { recursive: true, force: true })
}
