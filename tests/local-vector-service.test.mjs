import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

// Evaluate the real service with in-memory dependencies. No host state, downloads or sockets.
function serviceHarness() {
  let installed = false, release
  const pending = new Promise(resolve => { release = resolve })
  const runtime = () => ({ status: installed ? 'installed' : 'absent', ready: installed, path: installed ? '/fixture/runtime' : null })
  const installer = { getStatus: runtime, ensure: async () => { await pending; installed = true; return runtime() } }
  const source = fs.readFileSync(new URL('../lib/local-vector-service.js', import.meta.url), 'utf8')
    .replace(/^import[\s\S]*?from '[^']+'\r?\n/gm, '').replace(/^export /gm, '')
  const deps = { fs: {}, path, downloadsDir: () => '/fixture', managedEmbeddingRuntime: () => installer,
    getEmbeddingCatalog: () => [], createVectorMigrator: () => ({ membership: () => ({}) }),
    vectorStatus: () => ({ status: 'legacy' }) }
  const service = new Function(...Object.keys(deps), source + '\nreturn { getLocalVectorState, installLocalVectorRuntime, invalidateLocalVectorView }')(...Object.values(deps))
  return { ...service, release }
}

test('runtime completion returns and caches the installed ready state, not the job overlay', async () => {
  const service = serviceHarness()
  const initial = service.getLocalVectorState()
  assert.equal(initial.runtime.ready, false)
  assert.equal(service.getLocalVectorState(), initial, 'idle state is cached')
  const pending = service.installLocalVectorRuntime({ confirmed: true })
  const moving = service.getLocalVectorState()
  assert.equal(moving.runtime.status, 'downloading')
  assert.notEqual(service.getLocalVectorState(), moving, 'in-flight progress is not cached')
  service.release()
  const result = await pending
  assert.equal(result.state.runtime.status, 'installed')
  assert.equal(result.state.runtime.ready, true)
  assert.equal(result.state.runtime.path, '/fixture/runtime')
  const after = service.getLocalVectorState()
  assert.equal(after.runtime.ready, true)
  assert.equal(after.runtime.path, '/fixture/runtime')
  assert.equal(service.getLocalVectorState(), after)
  service.invalidateLocalVectorView()
  assert.notEqual(service.getLocalVectorState(), after)
})
