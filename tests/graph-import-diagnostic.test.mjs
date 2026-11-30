import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-graph-import-diag-'))
process.env.DSH_MEMU_HOME = home
const state = await import('../lib/state.js')
const { restoreGraphData } = await import('../lib/graph.js')
const { listEvents } = await import('../lib/activity-log.js')
test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })

test('graph import cap emits a bounded numeric diagnostic without private entity labels', () => {
  const binding = state.ensureSession('graph-import-diag', { cwd: path.join(home, 'project'), agentPreset: 'coding' })
  // Invalid identifiers skip entity IO; this test isolates the existing import cap.
  const entities = Object.fromEntries(Array.from({ length: 2001 }, (_, i) => ['invalid-' + i, { name: 'private-synthetic-name-' + i }]))
  const result = restoreGraphData(binding.libraryId, { entities, relationships: {} }, {})
  assert.deepEqual(result.createdEntityIds, [])
  const event = listEvents({}).find(row => row.detail?.code === 'GRAPH_IMPORT_TRUNCATED')
  assert.ok(event)
  assert.equal(event.level, 'warn')
  assert.deepEqual(event.detail, { code: 'GRAPH_IMPORT_TRUNCATED', received: 2001, limit: 2000, dropped: 1 })
  assert.equal(JSON.stringify(event).includes('private-synthetic-name'), false)
})
