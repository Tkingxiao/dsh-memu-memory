import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export function graphArtifactProvenance() {
  const root = new URL('../', import.meta.url)
  const checked = spawnSync(process.execPath, [fileURLToPath(new URL('scripts/build-graph.mjs', root)), '--check'],
    { encoding: 'utf8', cwd: fileURLToPath(root), windowsHide: true })
  assert.equal(checked.status, 0, `graph bundle must match source: ${checked.error?.message || checked.stderr || checked.stdout}`)
  assert.ok(!checked.stdout.includes('skip graph bundle check'), 'performance evidence requires the actual esbuild drift check')
  const files = ['lib/webui/graph-view.js', 'lib/webui/graph-view.bundle.js', 'lib/webui/graph-local-physics.js',
    'lib/webui/graph-spatial-grid.js', 'lib/webui/graph-layout-worker.js', 'lib/webui/graph-webgl-renderer.js']
  return { bundleMatchesSource: true, buildCheckExit: checked.status,
    files: Object.fromEntries(files.map(name => {
      const bytes = fs.readFileSync(new URL(name, root))
      return [name, { bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') }]
    })) }
}

export function verifyGraphArtifacts(provenance, servedBundle) {
  for (const [name, expected] of Object.entries(provenance.files)) {
    const bytes = fs.readFileSync(new URL(`../${name}`, import.meta.url))
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), expected.sha256,
      `${name} changed during the browser benchmark`)
  }
  assert.equal(crypto.createHash('sha256').update(servedBundle).digest('hex'),
    provenance.files['lib/webui/graph-view.bundle.js'].sha256, 'the measured browser must load the fingerprinted bundle bytes')
}
