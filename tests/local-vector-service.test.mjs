import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

// Evaluate the real service with in-memory dependencies. No host state, downloads or sockets.
function serviceHarness(overrides = {}) {
  let installed = false, release
  const pending = new Promise(resolve => { release = resolve })
  const runtime = () => ({ status: installed ? 'installed' : 'absent', ready: installed, path: installed ? '/fixture/runtime' : null })
  const installer = { getStatus: runtime, ensure: async () => { await pending; installed = true; return runtime() } }
  const source = fs.readFileSync(new URL('../lib/local-vector-service.js', import.meta.url), 'utf8')
    .replace(/^import[\s\S]*?from '[^']+'\r?\n/gm, '').replace(/^export /gm, '')
  const deps = { fs: {}, path, downloadsDir: () => '/fixture', managedEmbeddingRuntime: () => installer,
    acknowledgeDiagnostics: () => {},
    getEmbeddingCatalog: () => [], createVectorMigrator: () => ({ membership: () => ({}) }),
    vectorStatus: () => ({ status: 'legacy' }), ...overrides }
  const service = new Function(...Object.keys(deps), source + '\nreturn { getLocalVectorState, installLocalVectorRuntime, invalidateLocalVectorView, bootstrapLocalVector }')(...Object.values(deps))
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

test('only a real successful embedding response settles the historical runtime absence alert', async () => {
  for (const valid of [false, true]) {
    const acknowledgements = [], probes = []
    const service = serviceHarness({
      vectorStatus: () => ({ status: 'legacy', requested: { catalogId: 'fixture-model' } }),
      profileFromCatalog: (catalogId, dirs) => ({ catalogId, dimension: 2, ...dirs }),
      embeddingWorkerManager: () => ({ acquire: async profile => {
        probes.push(profile)
        return { baseUrl: 'http://127.0.0.1:1', model: 'fixture-model', token: 'isolated-test-token' }
      } }),
      fetch: async () => ({ ok: true, json: async () => ({ data: [{ embedding: valid ? [.1, .2] : [.1] }] }) }),
      acknowledgeDiagnostics: options => acknowledgements.push(options),
    })
    service.release()
    if (valid) {
      const result = await service.bootstrapLocalVector()
      assert.equal(result.health.dimension, 2)
      assert.equal(acknowledgements.length, 1)
      assert.deepEqual(acknowledgements[0].codes, ['LOCAL_VECTOR_RUNTIME_ABSENT'])
      assert.ok(Number.isFinite(Date.parse(acknowledgements[0].before)))
    } else {
      await assert.rejects(service.bootstrapLocalVector(), error => error.code === 'LOCAL_VECTOR_HEALTH_FAILED')
      assert.equal(acknowledgements.length, 0, 'file presence and process startup alone cannot dismiss a fault')
    }
    assert.equal(probes.length, 1)
  }
})
