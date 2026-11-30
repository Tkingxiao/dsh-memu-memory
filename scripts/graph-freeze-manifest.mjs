import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { graphArtifactProvenance } from './graph-artifact-provenance.mjs'

const root = new URL('../', import.meta.url)
const fingerprint = name => {
  const bytes = fs.readFileSync(new URL(name, root))
  return { bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') }
}
function report(name) {
  const lines = fs.readFileSync(new URL(`logs/${name}`, root), 'utf8').split(/\r?\n/)
  const start = lines.findIndex(line => line === '{')
  assert.ok(start >= 0, `missing JSON report: ${name}`)
  return JSON.parse(lines.slice(start).join('\n'))
}
const record = name => JSON.parse(fs.readFileSync(new URL(`logs/${name}`, root), 'utf8').replace(/^\ufeff/, ''))
const files = ['lib/webui/graph-view.js', 'lib/webui/graph-view.bundle.js',
  'lib/webui/graph-local-physics.js', 'lib/webui/graph-layout-worker.js', 'lib/webui/graph-spatial-grid.js', 'lib/webui/graph-webgl-renderer.js',
  'tests/graph-view.test.mjs', 'tests/graph-view-scale.test.mjs', 'tests/graph-view-geometry.test.mjs',
  'scripts/check-graph-browser.mjs', 'scripts/graph-scale-bench.mjs', 'scripts/graph-physics-bench.mjs',
  'scripts/graph-geometry-fixture.mjs', 'scripts/graph-artifact-provenance.mjs',
  'scripts/graph-freeze-manifest.mjs', 'docs/graph-scale.md']
for (const name of files) {
  const bytes = fs.readFileSync(new URL(name, root)), text = bytes.toString('utf8')
  assert.ok(Buffer.from(text).equals(bytes), `${name}: invalid UTF-8`)
  assert.ok(!text.startsWith('\ufeff') && !/(?<!\r)\n/.test(text) && text.endsWith('\r\n'), `${name}: requires UTF-8 / CRLF / no BOM`)
}
const physics = report('recovery-p4-physics-browser-final-r10.log')
const previousPhysics = report('recovery-p4-physics-browser-final-r9.log')
const scale = report('recovery-p4-scale-final-r6.log')
const exit = record('recovery-p4-physics-r10-exit.json')
const preflight = record('recovery-p4-physics-r10-preflight.json')
assert.equal(exit.physicsExit, 0)
assert.equal(exit.runCount, 1)
assert.equal(exit.scaleRerun, false)
assert.equal(preflight.allSixMatchScaleR6, true)
assert.equal(physics.targetsMet, true)
assert.equal(previousPhysics.targetsMet, false, 'the concurrent r9 performance failure must remain recorded')
assert.equal(scale.targetsMet, true)
assert.equal(physics.scenarios.length, 7)
assert.equal(scale.scenarios.length, 8)
for (const scene of physics.scenarios) {
  assert.ok(scene.dragFrameP95Ms < 20 && scene.panFrameP95Ms < 20 && scene.zoomFrameP95Ms < 20)
  assert.equal(scene.geometry.overlaps, 0)
  assert.equal(scene.diagnostics.localPhysics.unresolved, 0)
  assert.equal(scene.diagnostics.localPhysics.convergenceLimited, false)
  assert.equal(scene.positionError, 0)
  assert.equal(scene.idleFrames, 0)
  const restored = scene.cameraRestore
  assert.equal(restored.accepted, true)
  assert.equal(restored.idempotent, true)
  assert.equal(restored.invalidRejected, true)
  assert.equal(restored.error, 0)
  assert.equal(restored.screenError, 0)
  assert.equal(restored.positionsAndPinsUnchanged, true)
  assert.equal(restored.physicsUnchanged, true)
  assert.equal(restored.viewportEchoes, 0)
  assert.equal(restored.paints, 1)
  assert.equal(restored.idleFrames, 0)
}
assert.equal(physics.provenance.unchangedAndServedBundleVerified, true)
assert.equal(scale.provenance.unchangedAndServedBundleVerified, true)
const engine = graphArtifactProvenance()
assert.deepEqual(engine.files, physics.provenance.files, 'frozen engine must be the browser-measured engine')
assert.deepEqual(engine.files, scale.provenance.files, 'the scale probe must use the same engine')
assert.equal(preflight.files.length, 6)
for (const file of preflight.files) {
  assert.equal(file.matchesScaleR6, true)
  assert.equal(engine.files[file.file]?.sha256, file.sha256, `${file.file}: engine changed after the quiet-window preflight`)
}
const recovered = scale.scenarios.find(row => row.name === 'large' && row.viewport.width === 390)
assert.equal(recovered.geometry.overlaps, 0)
assert.equal(recovered.diagnostics.localPhysics.unresolved, 0)
assert.equal(recovered.diagnostics.localPhysics.saturated, true, 'capacity-hit history must not disappear')
assert.equal(recovered.diagnostics.localPhysics.capacityLimited, false)
assert.ok(recovered.diagnostics.localPhysics.retiredNodes > 0)
const evidence = ['recovery-final-build-r1.log', 'recovery-p4-viewport-build-r1.log', 'recovery-p4-viewport-tests-r1.log',
  'recovery-p4-physics-browser-final-r10.log', 'recovery-p4-physics-r10-exit.json', 'recovery-p4-physics-r10-preflight.json',
  'recovery-p4-physics-browser-final-r9.log', 'recovery-p4-scale-final-r6.log',
  'recovery-p4-viewport-interface.md', 'recovery-p4-final-report.md', 'recovery-p4-combined-final-r2.log',
  'recovery-p4-capacity-diagnosis-r1.log', 'recovery-p4-capacity-before-r1.log', 'recovery-p4-capacity-tests-r2.log',
  'recovery-p4-cascade-isolated-r1.log',
  'recovery-p4-scale-final-r4.log', 'recovery-p4-large-390.png',
  'recovery-p4-physics-3000-1440-motion-near-drag.png', 'recovery-p4-physics-3000-390-motion-near.png',
  'recovery-p4-physics-20001-1440-motion-drag.png']
function counters(log) {
  const text = fs.readFileSync(new URL(`logs/${log}`, root), 'utf8')
  return Object.fromEntries(['tests', 'pass', 'fail', 'skipped'].map(name => {
    const match = text.match(new RegExp(`\\b${name}\\s+(\\d+)`))
    assert.ok(match, `missing ${log} test counter: ${name}`)
    return [name, Number(match[1])]
  }))
}
const focused = counters('recovery-p4-viewport-tests-r1.log')
const combined = counters('recovery-p4-combined-final-r2.log')
const isolated = counters('recovery-p4-cascade-isolated-r1.log')
assert.equal(focused.fail, 0)
assert.equal(focused.pass, focused.tests)
assert.equal(focused.skipped, 0)
const manifest = { timestamp: new Date().toISOString(), status: 'P4 viewport/physics/renderer frozen after one authorized quiet-window physics r10 run; scale r6 retained by identical six-file engine fingerprints',
  encoding: 'UTF-8 / CRLF / no BOM', exclusive: Object.fromEntries(files.map(name => [name, fingerprint(name)])),
  scope: 'Physics/graph-view/probes only. Lagrange owns overview and its tests; main owns graph candidate management; client belongs to Averroes. No backend freeze or recertification in this manifest.',
  evidence: Object.fromEntries(evidence.map(name => [`logs/${name}`, fingerprint(`logs/${name}`)])),
  outcomes: { focused: { ...focused, exit: 0 }, combined: { ...combined, exit: combined.fail ? 1 : 0 },
    combinedBoundary: 'Historical pre-setter broad batch failed; this manifest preserves that failure and does not recertify backend or central same-tree tests.',
    isolatedCascade: { ...isolated, exit: isolated.fail ? 1 : 0 }, physicsTargetsMet: physics.targetsMet,
    physicsExit: exit.physicsExit, quietWindowPhysicsRuns: exit.runCount, originalFrameThresholdMs: 20,
    cameraRestoreAuditsPassed: physics.scenarios.length,
    historicalConcurrentR9: { targetsMet: previousPhysics.targetsMet, exit: 1,
      failures: previousPhysics.scenarios.filter(row => !row.frameTargetMet).map(row => ({ count: row.count,
        viewport: row.viewport, near: row.near, dragFrameP95Ms: row.dragFrameP95Ms,
        panFrameP95Ms: row.panFrameP95Ms, zoomFrameP95Ms: row.zoomFrameP95Ms })) },
    scaleTargetsMet: scale.targetsMet, scaleExit: 0, scaleReused: true, scaleRerun: false,
    allSixEngineFilesMatchScaleR6: preflight.allSixMatchScaleR6,
    scaleFailures: scale.scenarios.filter(row => !row.geometryTargetMet)
      .map(row => ({ name: row.name, viewport: row.viewport, geometry: row.geometry, physics: row.diagnostics.localPhysics })),
    recoveredRegularGrid: { geometry: recovered.geometry, physics: recovered.diagnostics.localPhysics,
      firstPaintMs: recovered.fetchParseUpdatePaintMs, dragFrameP95Ms: recovered.dragFrameP95Ms, zoomFrameP95Ms: recovered.frameP95Ms,
      dragPaintFps: recovered.dragPaintFps }, engineMatchesBrowserEvidence: true },
  boundaries: ['Contact-free nodes retire only after spring cooldown; each frame remains bounded to 384 nodes / 8192 edges, release to 48 frames. Total nodes touched across frames can exceed 384.',
    'saturated records historical capacity hits; capacityLimited records current capacity refusal. Impossible pins or all-contact frontiers can still exhaust the bounded release and report unresolved/convergenceLimited.',
    'Optional 20k pointer-down first paint remains over 20ms in the dense fixture; onPaint FPS is not monitor refresh.',
    'r9 overlapped UI QA and remains a failed strict run (3k desktop near pan P95 20.7ms). r10 used one explicitly authorized quiet window with the same scenarios, sampling and 20ms assertions.',
    'scale r6 is retained with main authorization after all six engine hashes match; it was not rerun in the quiet window. Its original UI-overlap caveat and backend-source revision are not erased.',
    'Full host UI and central npm test/acceptance/check are not certified by these isolated probes.'] }
const output = new URL('logs/recovery-p4-physics-freeze-final.json', root)
fs.writeFileSync(output, `${JSON.stringify(manifest, null, 2)}\n`.replace(/\r?\n/g, '\r\n'))
console.log(JSON.stringify({ output: output.pathname, exclusiveFiles: files.length, ...manifest.outcomes }, null, 2))
