import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-diagnostic-wiring-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const { registerRpc } = await import('../lib/rpc.js')
const diagnostics = await import('../lib/diagnostics.js')
const { collectDiagnosticReport } = await import('../lib/environment-check.js')
const { flushState } = await import('../lib/state.js')

test.beforeEach(() => diagnostics.clearDiagnostics())
test.after(() => {
  flushState()
  fs.rmSync(home, { recursive: true, force: true })
})

function route() {
  const routes = []
  registerRpc({ inject: (_dependencies, callback) => callback({
    effect: fn => fn(),
    connection: { requestRejection: () => undefined },
    webServer: { register(spec) { routes.push(spec); return () => {} } },
  }) })
  assert.equal(routes.length, 2)
  return routes[0].handler
}

async function post(handler, endpoint, payload) {
  const rpcId = 'private-request-correlation'
  const req = { method: 'POST', url: `/dsh-memu-memory/${endpoint}`, headers: {},
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload }))
    } }
  const res = { status: null, data: '', writeHead(status) { this.status = status }, end(value) { this.data = String(value || '') } }
  await handler(req, res)
  return { res, rpcId }
}

test('RPC handler failures retain correlation and call sites without exporting the request', async () => {
  const endpoint = 'private-original-dialogue'
  const { res, rpcId } = await post(route(), endpoint, {
    sessionId: 'private-session', libraryId: 'private-library', body: 'private-memory-body', apiKey: 'private-provider-key',
  })
  assert.equal(res.status, 200)
  assert.equal(JSON.parse(res.data).result.ok, false)
  const entry = diagnostics.listDiagnostics().items.find(row => row.code === 'RPC_HANDLER_FAILED')
  assert.ok(entry)
  assert.equal(entry.layer, 'rpc')
  assert.equal(entry.operation, 'dispatch')
  assert.equal(entry.alert, false)
  assert.match(entry.correlationId, /^ref:[a-f0-9]{16}$/)
  assert.match(entry.error.stack, /rpc\.js:\d+:\d+/)
  assert.match(entry.context.sessionId, /^ref:/)
  assert.match(entry.versions.pluginBuild, /^[a-f0-9]{16}$/)
  const report = collectDiagnosticReport()
  assert.equal(report.components.rpc.status, 'degraded')
  const later = collectDiagnosticReport({ now: Date.now() + 25 * 3_600_000 })
  assert.notEqual(later.components.rpc.status, 'degraded')
  assert.equal(later.components.rpc.evidence.recentFailures, 0)
  assert.equal(later.components.rpc.evidence.historicalFailures, 1)
  assert.ok(later.diagnostics.items.some(row => row.code === 'RPC_HANDLER_FAILED'), 'old RPC failures stay visible in the diagnostic list')
  for (const value of [endpoint, rpcId, 'private-session', 'private-library', 'private-memory-body', 'private-provider-key']) {
    assert.ok(!report.text.includes(value), value)
  }
})

test('RPC registration failure remains fail-open and has a structured diagnostic', () => {
  const warnings = []
  assert.doesNotThrow(() => registerRpc({
    inject() { throw Object.assign(new Error('ENOENT: private-registration-input'), { code: 'ENOENT' }) },
    logger: { warn: value => warnings.push(String(value)) },
  }))
  assert.ok(warnings.some(value => value.includes('rpc unavailable')))
  const entry = diagnostics.listDiagnostics().items.find(row => row.code === 'RPC_REGISTRATION_FAILED')
  assert.ok(entry)
  assert.equal(entry.layer, 'rpc')
  assert.equal(entry.operation, 'start')
  assert.equal(entry.error.code, 'ENOENT')
  assert.ok(!JSON.stringify(entry).includes('private-registration-input'))
})

test('invalid RPC envelopes are rejected without manufacturing a plugin fault', async () => {
  const handler = route()
  const req = { method: 'POST', url: '/dsh-memu-memory/getState', headers: {},
    async *[Symbol.asyncIterator]() { yield Buffer.from('{invalid-json') } }
  const res = { status: null, writeHead(status) { this.status = status }, end() {} }
  await handler(req, res)
  assert.equal(res.status, 400)
  assert.equal(diagnostics.listDiagnostics().items.filter(row => row.layer === 'rpc').length, 0)
})
