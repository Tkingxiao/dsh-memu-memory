import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-all-graph-bench-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const { getGraphOverview } = await import('../lib/graph.js')
const { graphAdjacencyDiagnostics } = await import('../lib/graph-adjacency-index.js')
const firstPage = Number(process.argv[2]) || 3000
const libraries = []
try {
  for (let b = 0; b < 10; b++) {
    const library = state.createLibrary({ name: 'Benchmark ' + b, cwd: path.join(home, String(b)) })
    const entries = {}
    for (let i = 0; i < 3405; i++) entries['m-' + i] = {
      title: 'Synthetic memory ' + i, content: 'Isolated graph benchmark.', status: 'active',
      layer: 'long_term', domain: 'general', visibility: 'shared', strength: .7,
      links: i ? [{ to: 'm-' + (i - 1), kind: 'relation', source: 'manual' }] : [],
    }
    state.savePrivateIndex(library.id, { entries })
    libraries.push(library.id)
  }
  const runs = []
  for (const phase of ['cold', 'warm', 'warm-repeat']) {
    const started = performance.now()
    let calls = 0, nodes = 0, edges = 0
    const cursors = libraries.map(libraryId => ({ libraryId, offset: 0, limit: firstPage, done: false }))
    while (cursors.some(cursor => !cursor.done)) for (const cursor of cursors) {
      if (cursor.done) continue
      const page = getGraphOverview({ libraryId: cursor.libraryId, overview: true, layout: 'classic',
        offset: cursor.offset, limit: cursor.limit })
      calls++; nodes += page.nodes.length; edges += page.edges.length
      cursor.done = !Number.isInteger(page.nextOffset)
      cursor.offset = page.nextOffset
      cursor.limit = 3000
    }
    runs.push({ phase, ms: Math.round((performance.now() - started) * 100) / 100, calls, nodes, edges })
  }
  console.log(JSON.stringify({ libraries: libraries.length, perLibrary: 3405, firstPage, runs,
    adjacency: graphAdjacencyDiagnostics() }, null, 2))
} finally {
  state.flushState()
  if (path.dirname(home) === path.resolve(os.tmpdir()) && path.basename(home).startsWith('dsh-all-graph-bench-')) fs.rmSync(home, { recursive: true, force: true })
}
