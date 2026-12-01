import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../scripts/scale-bench.mjs', import.meta.url))

test('scale bench isolates caller home and reports excluded or missing operations explicitly', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-scale-test-'))
  try {
    const callerHome = path.join(root, 'caller-home')
    fs.mkdirSync(callerHome)
    fs.writeFileSync(path.join(callerHome, 'sentinel.txt'), 'untouched')
    const output = path.join(root, 'result')
    const run = spawnSync(process.execPath, [script, '--sizes', '10', '--samples', '3', '--operations', 'hotRead', '--out', output], {
      env: { ...process.env, DSH_MEMU_HOME: callerHome }, encoding: 'utf8', timeout: 60000,
    })
    assert.equal(run.status, 0, run.stderr)
    const report = JSON.parse(fs.readFileSync(output + '.json', 'utf8'))
    assert.equal(report.gold, false)
    assert.equal(report.sourceStable, true)
    assert.equal(report.sourceFingerprintAfter, report.sourceFingerprint)
    assert.ok(report.sourceFiles.includes('lib/graph-adjacency-index.js'))
    assert.ok(report.sourceFiles.includes('lib/lexicon-rt.js'))
    assert.ok(report.sourceFiles.includes('lib/webui/graph-view.bundle.js'))
    assert.equal(report.seed, 1444)
    assert.deepEqual(report.operations, ['hotRead'])
    assert.equal(report.results.length, 1)
    const row = report.results[0]
    assert.equal(row.count, 10)
    assert.equal(row.metrics.hotRead.samples, 3)
    assert.ok(row.metrics.hotRead.p95Ms >= row.metrics.hotRead.p50Ms)
    for (const name of ['coldLoad', 'hotMutableLoad', 'lexicalRecall', 'privateList', 'sidebar', 'browseWall', 'getGraph', 'remember', 'archive', 'delete']) {
      assert.equal(row.metrics[name].unavailable, true)
      assert.match(row.metrics[name].reason, /not measured/)
    }
    assert.equal(row.metrics.getGraphOverview.unavailable, true)
    assert.match(row.metrics.getGraphOverview.reason, /not implemented|not measured/)
    assert.ok(row.cache.index.bytes <= row.cache.index.maxBytes)
    assert.match(fs.readFileSync(output + '.md', 'utf8'), /not measured/)
    assert.deepEqual(fs.readdirSync(callerHome), ['sentinel.txt'])
    assert.equal(fs.readFileSync(path.join(callerHome, 'sentinel.txt'), 'utf8'), 'untouched')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('lifecycle scale probes include real RPC persistence and pre-delete backups in a disposable home', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lifecycle-scale-'))
  try {
    const output = path.join(root, 'result')
    const run = spawnSync(process.execPath, [script, '--sizes', '100', '--samples', '3', '--operations', 'sidebar,archive,delete', '--attachment-mib', '1', '--out', output], {
      encoding: 'utf8', timeout: 60000,
    })
    assert.equal(run.status, 0, run.stderr)
    const report = JSON.parse(fs.readFileSync(output + '.json', 'utf8'))
    for (const operation of ['sidebar', 'archive', 'delete']) assert.equal(report.results[0].metrics[operation].samples, 3)
    assert.equal(report.results[0].fixture.attachmentMiB, 1)
    assert.equal(report.sourceStable, true)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('scale bench rejects an unknown operation before constructing fixtures', () => {
  const run = spawnSync(process.execPath, [script, '--operations', 'unrecognised'], { encoding: 'utf8', timeout: 10000 })
  assert.equal(run.status, 1)
  assert.match(run.stderr, /invalid --operations/)
})
