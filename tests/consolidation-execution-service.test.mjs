import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-consolidation-execution-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
process.env.DSH_HOME = home

const state = await import('../lib/state.js')
const { createConsolidationExecutionService } = await import('../lib/application/consolidation-execution-service.js')
const privateApi = await import('../lib/private.js')

test.after(() => {
  try { state.flushState() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

function stubDependencies(overrides = {}) {
  return new Proxy({ ...overrides }, {
    get(target, key) {
      if (key in target) return target[key]
      if (typeof key === 'symbol') return undefined
      return () => undefined
    },
  })
}

test('createConsolidationExecutionService requires explicit dependencies', () => {
  assert.throws(() => createConsolidationExecutionService(), /requires getSessionBinding/)
  assert.throws(() => createConsolidationExecutionService({ getSessionBinding: () => null }), /requires setSessionBinding/)
})

test('the execution service injects state, memory, host and worker capabilities without importing them', () => {
  const source = fs.readFileSync(new URL('../lib/application/consolidation-execution-service.js', import.meta.url), 'utf8')
  const specifiers = [...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map(match => match[1])
  for (const specifier of specifiers) {
    assert.notEqual(specifier, '../private.js', 'service must not import private.js')
    assert.notEqual(specifier, '../state.js', 'state must be injected')
    assert.notEqual(specifier, '../memory.js', 'memory must be injected')
    assert.notEqual(specifier, '../worker-pool.js', 'worker-pool must be injected')
    assert.notEqual(specifier, '../curator.js', 'curator must be injected')
    assert.equal(specifier.startsWith('../host/'), false, 'host capabilities must be injected')
  }
  const marker = source.indexOf('setSessionBinding(childId')
  assert.ok(marker > 0, 'the child binding block must stay in the execution service')
  assert.match(source.slice(marker, marker + 1200), /mood:\s*null/,
    'the fork child binding must keep the explicit null mood')
})

test('the factory honors the injected binding reader', async () => {
  const calls = []
  const service = createConsolidationExecutionService(stubDependencies({
    getSessionBinding: (sessionId) => { calls.push(sessionId); return null },
  }))
  assert.equal(service.requestHistoricalConsolidation.length, 2)
  const result = await service.requestHistoricalConsolidation({}, 'stub-unbound')
  assert.deepEqual(result, { ok: false, error: 'session is not bound to a memory library; bind it first' })
  assert.deepEqual(calls, ['stub-unbound'])
})

test('private.js keeps the thin delegate and its unbound-session contract', async () => {
  assert.equal(privateApi.requestHistoricalConsolidation.length, 2)
  const result = await privateApi.requestHistoricalConsolidation({}, 'never-bound-' + Date.now())
  assert.deepEqual(result, { ok: false, error: 'session is not bound to a memory library; bind it first' })
})

test('the delegate runs through the service, logs finish and releases the run claim', async () => {
  const sessionId = 'exec-' + Date.now()
  state.ensureSession(sessionId, { cwd: path.join(home, 'work') })
  const ctx = { get: () => undefined }
  const first = await privateApi.requestHistoricalConsolidation(ctx, sessionId)
  assert.equal(first.ok, false)
  assert.equal(first.code, 'unavailable')
  assert.equal(first.reasonCode, 'no-session-query')
  assert.equal(first.settled, false)
  assert.equal(first.runner, 'fork')
  assert.equal(privateApi.isConsolidating(sessionId), false, 'finally must release the session claim')
  const second = await privateApi.requestHistoricalConsolidation(ctx, sessionId)
  assert.equal(second.reasonCode, 'no-session-query', 'a released claim allows the next request')
})
