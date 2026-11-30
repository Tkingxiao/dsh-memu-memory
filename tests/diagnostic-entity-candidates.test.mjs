import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-diagnostic-entity-candidates-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const diagnostics = await import('../lib/diagnostics.js')
const environment = await import('../lib/environment-check.js')

test.after(() => fs.rmSync(home, { recursive: true, force: true }))

test('entity-fragment diagnostics persist and display only aggregate counts', () => {
  const candidateDetail = {
    similar: 2,
    libraries: 1,
    entityMergeCandidates: {
      candidates: [{
        source: { name: 'private-source-name', kind: 'person', id: 'ent-source-private' },
        target: { name: 'private-target-name', kind: 'person', id: 'ent-target-private' },
      }],
    },
    listEntityMergeReviews: {
      items: [{ source: 'private-source-name', target: 'private-target-name', reviewToken: 'private-review-token' }],
    },
  }
  const expected = { similar: 2, libraries: 1 }

  assert.deepEqual(diagnostics.shapeDetail(candidateDetail, 'ENTITY_FRAGMENT_SUSPECTED'), expected)

  diagnostics.recordDiagnostic({
    level: 'warn', scope: 'graph', code: 'ENTITY_FRAGMENT_SUSPECTED',
    message: 'similar entity candidates need review', detail: candidateDetail,
    source: 'entity-repair',
  })
  const file = path.join(home, 'diagnostics', 'events.jsonl')
  const persisted = fs.readFileSync(file, 'utf8')
  const rows = diagnostics.listDiagnostics()
  const report = environment.collectDiagnosticReport()
  const entry = rows.items.find(item => item.code === 'ENTITY_FRAGMENT_SUSPECTED')
  const reportEntry = report.diagnostics.items.find(item => item.code === 'ENTITY_FRAGMENT_SUSPECTED')

  assert.deepEqual(entry.detail, expected)
  assert.deepEqual(reportEntry.detail, expected)
  for (const output of [persisted, JSON.stringify(rows), report.text]) {
    for (const forbidden of [
      'private-source-name', 'private-target-name', 'ent-source-private', 'ent-target-private',
      'private-review-token', 'entityMergeCandidates', 'listEntityMergeReviews',
    ]) assert.ok(!output.includes(forbidden), forbidden)
  }
})
