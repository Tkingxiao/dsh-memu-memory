import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { createTurnTokenLedger } from '../lib/token-measurement.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-diagnostic-report-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const context = await import('../lib/diagnostic-context.js')
const diagnostics = await import('../lib/diagnostics.js')
const environment = await import('../lib/environment-check.js')
const surface = await import('../lib/host-surface.js')
const vp = await import('../lib/vector-profile.js')
const adjacency = await import('../lib/graph-adjacency-index.js')

const writeJson = (relative, value) => {
  const file = path.join(home, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value))
  return file
}
const inventory = () => Object.fromEntries(fs.readdirSync(home, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile()).map(entry => {
    const file = path.join(entry.parentPath, entry.name)
    return [path.relative(home, file), crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')]
  }))

test.beforeEach(() => {
  diagnostics.clearDiagnostics()
  for (const name of ['state.json', 'engine', 'index', 'model', 'runtime']) fs.rmSync(path.join(home, name), { recursive: true, force: true })
})
test.after(() => {
  delete process.env.DIAGNOSTIC_TEST_API_KEY
  fs.rmSync(home, { recursive: true, force: true })
})

test('structured evidence removes credentials and private material at every depth', () => {
  process.env.DIAGNOSTIC_TEST_API_KEY = 'custom-provider-value-123456'
  const value = context.diagnosticValue({
    api_key: 'private-a', nested: { password: 'private-b', authorization: 'private-c', profile: { apiKey: 'private-d' } },
    body: 'original-body-value', title: 'original-title-value', query: 'original-query-value',
    detail: { message: 'engine failed custom-provider-value-123456', stdout: 'original-dialogue-value' },
    stderrTail: 'original-dialogue-value\nModuleNotFoundError: No module named onnxruntime',
    sessionId: 'original-session-id', libraryId: 'original-library-id', stage: 'download', status: 'failed',
  })
  const json = JSON.stringify(value)
  for (const secret of ['private-a', 'private-b', 'private-c', 'private-d', 'original-', 'custom-provider-value-123456']) assert.ok(!json.includes(secret), secret)
  assert.equal(value.stage, 'download')
  assert.equal(value.status, 'failed')
  assert.match(value.stderrTail, /ModuleNotFoundError/)
  assert.match(value.sessionId, /^ref:/)
  const text = context.diagnosticText('Bearer short-secret Basic abc= password=short https://host.invalid/x?token=value&key=more')
  for (const secret of ['short-secret', 'abc=', '=short', '=value', '=more']) assert.ok(!text.includes(secret), secret)
})

test('cause chains and stack call sites survive while arbitrary exception prose is withheld', () => {
  const cause = Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })
  const error = Object.assign(new Error('failed to load runtime; api_key=private-runtime-key'), { code: 'LOCAL_VECTOR_RUNTIME_MISSING', cause })
  error.stack = `Error: original-dialogue-value\n    at load (${path.join(home, 'loader.js')}:12:3)`
  cause.cause = error
  const shaped = context.diagnosticError(error)
  assert.equal(shaped.causes.length, 1)
  assert.equal(shaped.causes[0].code, 'ENOENT')
  assert.match(shaped.stack, /loader\.js:12:3/)
  assert.ok(!JSON.stringify(shaped).includes('private-runtime-key'))
  assert.ok(!JSON.stringify(shaped).includes('original-dialogue-value'))
  assert.ok(!shaped.stack.includes(home))
  assert.match(context.diagnosticError(new Error('original-dialogue-value')).message, /withheld/)
})

test('redacted file URL call sites survive repeated diagnostic projections', () => {
  for (const location of [pathToFileURL(path.join(home, 'loader.js')).href, 'file://<data>/loader.js', 'file://<user>/loader.js', 'file://<plugin>/loader.js']) {
    const error = new Error('original-dialogue-value')
    error.stack = `Error: original-dialogue-value\n    at original-dialogue-value (${location}:12:3)`
    const shaped = context.diagnosticError(error)
    assert.match(shaped.stack, /loader\.js:12:3/)
    const repeated = context.diagnosticError(context.diagnosticError(shaped))
    assert.equal(repeated.stack, shaped.stack)
    assert.equal(context.diagnosticValue({ stack: shaped.stack }).stack, shaped.stack)
    assert.ok(!JSON.stringify(repeated).includes('original-dialogue-value'))
    assert.ok(!repeated.stack.includes(home))
  }
})

test('technical words never authorize free exception, cause, detail or process output', () => {
  const body = 'original-dialogue-value with private facts and an unlabelled credential'
  for (const prefix of ['worker:', 'runtime:', 'engine:', 'vector:', 'python:', 'failed to load runtime;', 'ModuleNotFoundError:', 'ENOENT:']) {
    const raw = `${prefix} ${body}`
    const cause = Object.assign(new Error(raw), { code: 'LOCAL_VECTOR_FAILED' })
    const error = Object.assign(new Error(raw), { code: 'RT_BUILD_FAILED', cause,
      detail: { message: raw, nested: { note: raw, name: 'original-dialogue-value' }, stderrTail: raw, stdout: raw } })
    const entry = diagnostics.recordErrorDiagnostic(error, { context: { note: raw } })
    const value = context.diagnosticValue({ error: { message: raw, stack: error.stack, causes: [{ message: raw }] }, detail: error.detail })
    const report = environment.collectDiagnosticReport()
    for (const output of [JSON.stringify(entry), JSON.stringify(value), report.text]) assert.ok(!output.includes('original-dialogue-value'), prefix)
    assert.equal(entry.error.causes.length, 1)
  }
})

test('legacy persisted diagnostics are projected again instead of trusting old text', () => {
  const raw = 'worker: original-dialogue-value includes private facts'
  const events = path.join(home, 'diagnostics', 'events.jsonl')
  fs.writeFileSync(events, JSON.stringify({ code: 'LOCAL_VECTOR_FAILED', message: raw, hint: raw, action: raw, source: 'inject', operation: 'guide',
    detail: { message: raw, stderrTail: 'ModuleNotFoundError: ' + raw, nested: { note: raw } },
    error: { name: 'Error', code: 'LOCAL_VECTOR_FAILED', message: raw, causes: [{ message: 'failed to load runtime; ' + raw }] }, retry: { retryable: true, afterMs: 123, note: raw }, context: { title: raw, note: raw } }) + '\n')
  const script = `const e = await import(${JSON.stringify(pathToFileURL(path.resolve('lib/environment-check.js')).href)}); console.log(e.collectDiagnosticReport().text)`
  const output = execFileSync(process.execPath, ['--import', './tests/loader-register.mjs', '--input-type=module', '-e', script], {
    env: { ...process.env, DSH_MEMU_HOME: home, DSH_MEMU_MEMORY_HOME: home }, encoding: 'utf8', maxBuffer: 1024 * 1024,
  })
  assert.ok(!output.includes('original-dialogue-value'))
  const report = JSON.parse(output)
  assert.equal(report.diagnostics.items[0].error.causes.length, 1)
  assert.equal(report.diagnostics.items[0].source, 'inject')
  assert.equal(report.diagnostics.items[0].operation, 'guide')
  assert.deepEqual(report.diagnostics.items[0].retry, { retryable: true, afterMs: 123 })
})

test('fixed failure operations survive projection and restart without authorizing arbitrary labels', () => {
  const operations = ['pre-step', 'guide', 'rollback', 'listener', 'final-flush', 'prompts', 'startup', 'dispatch', 'register', 'accounting', 'inbound', 'write', 'start', 'read', 'export', 'import']
  const sources = ['injection-turn', 'session-event', 'state-flush', 'prompt-sync', 'turn-log-recorder', 'startup-summary']
  for (const operation of operations) {
    assert.equal(context.diagnosticValue({ operation }).operation, operation)
    assert.match(context.diagnosticValue({ operation: `${operation}: original-dialogue-value` }).operation, /value withheld/)
  }
  for (const source of sources) {
    assert.equal(context.diagnosticValue({ source }).source, source)
    assert.match(context.diagnosticValue({ source: `${source}: original-dialogue-value` }).source, /value withheld/)
  }
  const entries = operations.map((operation, index) => ({ code: `RPC_FIXED_LABEL_${index}`, operation, source: sources[index % sources.length], message: 'worker: original-dialogue-value' }))
  fs.writeFileSync(path.join(home, 'diagnostics', 'events.jsonl'), entries.map(entry => JSON.stringify(entry)).join('\n') + '\n')
  const script = `const e = await import(${JSON.stringify(pathToFileURL(path.resolve('lib/environment-check.js')).href)}); console.log(e.collectDiagnosticReport().text)`
  const output = execFileSync(process.execPath, ['--import', './tests/loader-register.mjs', '--input-type=module', '-e', script], {
    env: { ...process.env, DSH_MEMU_HOME: home, DSH_MEMU_MEMORY_HOME: home }, encoding: 'utf8', maxBuffer: 1024 * 1024,
  })
  assert.ok(!output.includes('original-dialogue-value'))
  const report = JSON.parse(output)
  for (const expected of entries) {
    const actual = report.diagnostics.items.find(entry => entry.code === expected.code)
    assert.equal(actual?.operation, expected.operation)
    assert.equal(actual?.source, expected.source)
  }
})

test('token diagnostic schema keeps fixed attribution and readable counters across report and restart', () => {
  const ledger = createTurnTokenLedger()
  ledger.reserve('original-session-id', 1, 'message-id', 'original-dialogue-value', 2000)
  ledger.admit('original-session-id', 1, 'message-id')
  ledger.observeUsage('original-session-id', 1, { type: 'assistant/message', seq: 1, data: { usage: { inputTokens: 1000, cacheReadTokens: 500, cacheWriteTokens: 0, outputTokens: 30 } } })
  const metrics = { sessionId: 'original-session-id', ...ledger.snapshot('original-session-id', 1, 2000), payload: 'original-dialogue-value' }
  const entry = diagnostics.recordDiagnostic({ level: 'info', code: 'MEMU_TOKEN_BUDGET', detail: metrics, source: 'injection-turn' })
  const assertMetrics = value => {
    assert.equal(value.estimator, 'budget.estTokens')
    assert.equal(value.calibration, 'unverified')
    assert.equal(value.messages, 1)
    assert.equal(value.admittedEstimated, metrics.admittedEstimated)
    assert.equal(value.memoryActual, null)
    assert.equal(value.requestUsage.attribution, 'whole-request')
    assert.equal(value.requestUsage.last.promptTokens, 1500)
    assert.equal(value.requestUsage.last.source, 'session/event.assistant/message.data.usage')
    assert.equal(value.ratioBuckets.latin.status, 'unverified')
    assert.match(value.reason, /no memory-block attribution/)
    assert.match(value.sessionId, /^ref:/)
    assert.ok(!JSON.stringify(value).includes('original-'))
  }
  assertMetrics(entry.detail)
  assert.equal(entry.operation, 'accounting')
  assert.equal(entry.context.turn, 1)
  assert.equal(entry.context.limit, 2000)
  assert.equal(entry.context.sessionRef, context.diagnosticRef('original-session-id'))
  assert.match(entry.action, /No repair or retry is required/)
  assert.doesNotMatch(entry.action, /plugin failure/)
  assertMetrics(environment.collectDiagnosticReport().diagnostics.items[0].detail)
  const script = `const e = await import(${JSON.stringify(pathToFileURL(path.resolve('lib/environment-check.js')).href)}); console.log(e.collectDiagnosticReport().text)`
  const output = execFileSync(process.execPath, ['--import', './tests/loader-register.mjs', '--input-type=module', '-e', script], {
    env: { ...process.env, DSH_MEMU_HOME: home, DSH_MEMU_MEMORY_HOME: home }, encoding: 'utf8', maxBuffer: 1024 * 1024,
  })
  const restarted = JSON.parse(output).diagnostics.items[0]
  assertMetrics(restarted.detail)
  assert.equal(restarted.context.turn, 1)
  assert.equal(restarted.context.estimated, entry.detail.estimated)
  assert.equal(restarted.operation, 'accounting')
  assert.match(restarted.action, /No repair or retry is required/)
  const injected = context.diagnosticDetail('MEMU_TOKEN_BUDGET', { ...metrics, estimator: 'budget.estTokens original-dialogue-value', calibration: 'unverified original-dialogue-value',
    reason: metrics.reason + ' original-dialogue-value', estimated: 'worker: original-dialogue-value',
    ratioBuckets: { latin: { messages: 'original-dialogue-value', status: 'unverified original-dialogue-value' } },
    requestUsage: { requests: 'original-dialogue-value', attribution: 'whole-request original-dialogue-value', last: { source: 'session/event.assistant/message.data.usage original-dialogue-value' } },
  })
  assert.equal(injected.estimator, null)
  assert.equal(injected.calibration, null)
  assert.equal(injected.estimated, null)
  assert.equal(injected.reason, null)
  assert.equal(injected.requestUsage.attribution, null)
  assert.equal(injected.requestUsage.last.source, null)
  assert.ok(!JSON.stringify(injected).includes('original-'))
  assert.equal(context.diagnosticDetail('OTHER_CODE', metrics).messages, '[REDACTED]', 'the exception only applies to the fixed token event schema')
})

test('host identity comes from the running entry package, never a version-looking folder', () => {
  const realRoot = path.join(home, 'host-package')
  fs.mkdirSync(path.join(realRoot, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(realRoot, 'lib', 'bin.js'), '')
  fs.writeFileSync(path.join(realRoot, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }))
  const actual = context.detectDiagnosticHost({ entrypoint: path.join(realRoot, 'lib', 'bin.js') })
  assert.equal(actual.version, '0.2.2-rc.5')
  assert.equal(actual.source, 'running-entry/package.json')
  const impostor = path.join(home, '0.2.2-rc.5', 'bin.js')
  fs.mkdirSync(path.dirname(impostor), { recursive: true })
  fs.writeFileSync(impostor, '')
  assert.equal(context.detectDiagnosticHost({ entrypoint: impostor }).version, null)
})

test('desktop-host identity is observed from its running package rather than the profile installation', () => {
  const root = path.join(home, 'desktop-host')
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(root, 'lib', 'index.js'), '')
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-desktop-host', version: '0.2.2-rc.5' }))
  const actual = context.detectDiagnosticHost({ entrypoint: path.join(root, 'lib', 'index.js') })
  assert.equal(actual.version, '0.2.2-rc.5')
  assert.equal(actual.package, '@deepseek-ai/dsh-desktop-host')
  assert.equal(actual.source, 'running-entry/package.json')
})

test('ASAR ancestry identifies the running host without Electron fs or extracting private data', () => {
  const body = Buffer.from(JSON.stringify({ name: '@deepseek-ai/dsh-desktop-host', version: '0.2.2-rc.5' }))
  const tree = { files: { dsh: { files: { 'package.json': { size: body.length, offset: '0' }, lib: { files: { 'index.js': { size: 0, offset: String(body.length) } } } } } } }
  const json = Buffer.from(JSON.stringify(tree))
  const payloadSize = Math.ceil((4 + json.length) / 4) * 4
  const header = Buffer.alloc(4 + payloadSize)
  header.writeUInt32LE(payloadSize, 0)
  header.writeUInt32LE(json.length, 4)
  json.copy(header, 8)
  const prefix = Buffer.alloc(8)
  prefix.writeUInt32LE(4, 0)
  prefix.writeUInt32LE(header.length, 4)
  const archive = path.join(home, 'app.asar')
  fs.writeFileSync(archive, Buffer.concat([prefix, header, body]))
  const actual = context.detectDiagnosticHost({ entrypoint: path.join(archive, 'dsh', 'lib', 'index.js') })
  assert.equal(actual.version, '0.2.2-rc.5')
  assert.equal(actual.source, 'running-entry/asar/package.json')
  assert.ok(!actual.evidence.includes(home))
  assert.equal(context.detectDiagnosticHost({ entrypoint: path.join(archive, 'unrelated', 'index.js') }).status, 'unknown')
  fs.writeFileSync(archive, Buffer.from([4, 0, 0, 0, 255, 255, 255, 127]))
  assert.equal(context.detectDiagnosticHost({ entrypoint: path.join(archive, 'dsh', 'lib', 'index.js') }).status, 'unknown')
})

test('stored binding strings never acquire a fabricated export stack, while structured original errors retain theirs', () => {
  const original = Object.assign(new TypeError('session header agentPreset must be a string; original-dialogue-value'), { code: 'HOST_HEADER_INVALID', status: 400 })
  writeJson('state.json', { settings: {}, libraries: {}, sessions: {
    legacy: { lastSleepError: 'no worker handle after bounded create attempts' },
    structured: { lastRecallError: context.diagnosticError(original) },
  } })
  const report = environment.collectDiagnosticReport()
  const legacy = report.components.state.evidence.recentFailures.find(row => row.operation === 'consolidation')
  assert.equal(legacy.error.stack, null)
  assert.equal(legacy.error.message, 'no worker handle after bounded create attempts')
  const captured = report.components.state.evidence.recentFailures.find(row => row.operation === 'recall')
  assert.match(captured.error.stack, /diagnostic-report\.test\.mjs:\d+:\d+/)
  assert.equal(captured.error.code, 'HOST_HEADER_INVALID')
  assert.equal(captured.error.status, 400)
  assert.equal(captured.error.messageLength, original.message.length)
  assert.ok(!report.text.includes('original-dialogue-value'))
  assert.ok(!report.text.includes('environment-check.js:'))
})

test('deleted and internal worker bindings do not pin workers health with stale errors', () => {
  writeJson('state.json', { settings: {}, libraries: {}, sessions: {
    deleted: { sessionGone: true, lastSleepError: 'session "deleted" not found', lastRecallError: 'old recall error', workerEpoch: {} },
    fork: { memoryOwnerSessionId: 'owner', lastSleepError: 'old worker sleep error', lastRecallError: 'old worker recall error' },
    'memu-consolidate-orphan': { lastSleepError: 'orphan worker sleep error' },
    live: { lastSleepError: 'still failing', lastRecallError: 'recall failed' },
  } })
  let report = environment.collectDiagnosticReport()
  assert.equal(report.components.state.evidence.consolidationFailures, 1)
  assert.equal(report.components.state.evidence.recallFailures, 1)
  assert.equal(report.components.state.evidence.workerEpochs, 0, 'worker epochs on deleted bindings are not live workers')
  assert.equal(report.components.state.evidence.recentFailures.length, 2)

  writeJson('state.json', { settings: {}, libraries: {}, sessions: {
    deleted: { sessionGone: true, lastSleepError: 'session "deleted" not found' },
    fork: { memoryOwnerSessionId: 'owner', lastSleepError: 'old worker sleep error' },
    'memu-consolidate-orphan': { lastSleepError: 'orphan worker sleep error' },
  } })
  report = environment.collectDiagnosticReport()
  assert.equal(report.components.state.evidence.consolidationFailures, 0)
  assert.equal(report.components.state.evidence.recentFailures.length, 0)
  assert.notEqual(report.components.workers.status, 'degraded')
})

test('stale persisted consolidation failures do not pin workers health', () => {
  const now = Date.now()
  writeJson('state.json', { settings: {}, libraries: {}, sessions: {
    stale: {
      lastSleepError: 'old failure', lastTurnAt: new Date(now - 72 * 3_600_000).toISOString(),
      sleepRetryAt: new Date(now - 48 * 3_600_000).toISOString(),
    },
  } })
  let report = environment.collectDiagnosticReport()
  assert.equal(report.components.state.evidence.consolidationFailures, 0)
  assert.notEqual(report.components.workers.status, 'degraded')

  writeJson('state.json', { settings: {}, libraries: {}, sessions: {
    active: {
      lastSleepError: 'current failure',
      sleepRetryAt: new Date(now + 3_600_000).toISOString(),
    },
  } })
  report = environment.collectDiagnosticReport()
  assert.equal(report.components.state.evidence.consolidationFailures, 1)
  assert.equal(report.components.workers.status, 'degraded')
})

test('expected capability, metadata and cooldown messages are informational diagnostics', () => {
  for (const message of [
    'dsh-memu-memory: host does not implement connection.authorizeLibrary; library route relies on the HTTP admission guard alone (requestRejection or admit)',
    'vector profile bge-small-zh-v1.5-int8: manifest metadata moved (sources); accepting the recorded profile because the artifacts themselves are unchanged',
    'consolidation freeze expired: fork-turn-failed streak reset after cooldown; retrying this window',
  ]) {
    const entry = diagnostics.recordDiagnostic({ level: 'warn', scope: 'plugin', code: 'MEMU_WARNING', message, source: 'warn-sink' })
    assert.equal(entry.level, 'info', message)
  }
})

test('known failure layers, correlation and dedupe retain the latest context', () => {
  const error = Object.assign(new Error('worker timeout'), { code: 'LOCAL_VECTOR_WORKER_TIMEOUT' })
  const first = diagnostics.recordErrorDiagnostic(error, { operation: 'embed', correlationId: 'turn-one', context: { sessionId: 'original-session-id', route: 'managed-local' } })
  const second = diagnostics.recordErrorDiagnostic(error, { operation: 'embed', correlationId: 'turn-two', context: { sessionId: 'second-session', route: 'managed-local' } })
  assert.equal(second.id, first.id)
  assert.equal(second.count, 2)
  assert.equal(second.layer, 'vector')
  assert.equal(second.retry.retryable, true)
  assert.equal(second.correlationId, context.diagnosticRef('turn-two'))
  assert.equal(second.context.sessionId, context.diagnosticRef('second-session'))
  assert.equal(second.error.code, error.code)
  assert.ok(second.versions.plugin)
  assert.match(second.versions.pluginBuild, /^[a-f0-9]{16}$/)
  assert.equal(diagnostics.listDiagnostics({ q: second.correlationId }).total, 1)
  assert.equal(diagnostics.listDiagnostics({ q: 'embed' }).total, 1)
})

test('normal no-database downgrade is informational and does not raise alerts', () => {
  const entry = diagnostics.recordDiagnostic({ level: 'warn', scope: 'plugin', code: 'MEMU_WARNING', source: 'warn-sink', message: 'managed vector generation has no database for library lib-hidden; recall degraded to local-only' })
  assert.equal(entry.level, 'info')
  assert.equal(entry.code, 'VECTOR_NOT_BUILT')
  assert.equal(diagnostics.diagnosticAlerts().alerts.length, 0)
})

test('copyable report preserves technical fields and is byte-for-byte read-only', () => {
  writeJson('state.json', { settings: { memoryBackend: 'agent', apiKey: 'state-provider-key', consolidationCustomApiKey: 'custom-state-key' },
    libraries: { hidden: { name: 'original-library-title' } }, sessions: { hidden: { title: 'original-session-title', dialogue: 'original-dialogue-value', lastRecallError: 'original-dialogue-value', workerEpoch: {} } } })
  writeJson('engine/current.json', { version: '0.11.0b3', python: process.execPath, venv: home, apiKey: 'engine-key' })
  writeJson('engine/state.json', { status: 'ready', step: 'verified', request: 'original-engine-body' })
  surface.noteHostSurface('rpcGuard', 'admit')
  diagnostics.recordErrorDiagnostic(Object.assign(new Error('failed to load runtime'), { code: 'LOCAL_VECTOR_RUNTIME_MISSING' }), { operation: 'embed' })
  const before = inventory()
  const report = environment.collectDiagnosticReport()
  assert.equal(report.schemaVersion, 1)
  assert.equal(report.redacted, true)
  assert.equal(report.components.engine.evidence.current.version, 'builtin-sqlite-fts5')
  assert.equal(report.components.engine.status, 'observed')
  assert.equal(report.components.engine.evidence.required, false)
  assert.equal(report.components.state.evidence.sessions, 1)
  assert.equal(report.components.state.evidence.recallFailures, 1)
  assert.equal(report.runtime.host.capabilities.rpcGuard, 'admit')
  assert.ok(report.environment.items.every(entry => entry.title && entry.detail && entry.hint))
  assert.equal(report.diagnostics.items[0].error.code, 'LOCAL_VECTOR_RUNTIME_MISSING')
  assert.deepEqual(JSON.parse(report.text).components, report.components)
  assert.deepEqual(inventory(), before)
  for (const secret of ['state-provider-key', 'custom-state-key', 'original-', 'engine-key', home]) assert.ok(!report.text.includes(secret), secret)
})

test('absent and corrupt metadata do not create, quarantine or repair source files', () => {
  const absent = environment.collectDiagnosticReport()
  assert.equal(absent.components.state.status, 'absent')
  assert.equal(fs.existsSync(path.join(home, 'state.json')), false)
  writeJson('engine/state.json', { status: 'installing', updatedAt: '2000-01-01T00:00:00Z', step: 'pip' })
  fs.mkdirSync(path.join(home, 'engine', '0.11.0b3', 'venv.tmp-test'), { recursive: true })
  fs.writeFileSync(path.join(home, 'state.json'), '{invalid-json')
  const before = inventory()
  const report = environment.collectDiagnosticReport()
  assert.equal(report.components.state.status, 'error')
  assert.equal(report.components.engine.evidence.status, 'ready')
  assert.deepEqual(inventory(), before)
  assert.ok(fs.existsSync(path.join(home, 'engine', '0.11.0b3', 'venv.tmp-test')))
})

test('real-profile metadata distinguishes normal unmapped membership from declared database loss', () => {
  const runtimeDir = path.join(home, 'runtime')
  const modelDir = path.join(home, 'model')
  writeJson('runtime/node_modules/onnxruntime-node/package.json', { name: 'onnxruntime-node', version: '1.31.1' })
  writeJson('model/config.json', {})
  writeJson('model/tokenizer.json', {})
  writeJson('state.json', { settings: { memoryBackend: 'api', vectorSource: 'local' }, libraries: { unmapped: { name: 'original-library-title' } } })
  const profile = vp.profileFromCatalog('bge-small-zh-v1.5-int8', { runtimeDir, modelDir })
  const graph = path.join(modelDir, profile.files.find(file => file.role === 'graph').path)
  fs.mkdirSync(path.dirname(graph), { recursive: true })
  fs.writeFileSync(graph, '')
  const generation = 1
  writeJson('index/vector-active.json', { version: 1, generation, requested: null, pending: null, active: {
    status: 'active', generation, fingerprint: profile.fingerprint, profile,
    databases: { global: { path: vp.vectorDbRelPath({ fingerprint: profile.fingerprint, generation }) }, libraries: {} },
  } })
  const database = path.join(home, vp.vectorDbRelPath({ fingerprint: profile.fingerprint, generation }))
  fs.mkdirSync(path.dirname(database), { recursive: true })
  fs.writeFileSync(database, '')
  const before = inventory()
  const report = environment.collectDiagnosticReport()
  assert.equal(report.components.vector.evidence.catalogId, profile.catalogId)
  assert.equal(report.components.vector.evidence.runtime.version, '1.31.1')
  assert.equal(report.components.vector.evidence.databases.missing, 0)
  assert.equal(report.components.vector.status, 'observed')
  assert.equal(report.components.vector.code, null, 'no-database is a normal downgrade, not a failure')
  assert.deepEqual(inventory(), before)
  fs.rmSync(database)
  const missing = environment.collectDiagnosticReport()
  assert.equal(missing.components.vector.status, 'error')
  assert.equal(missing.components.vector.evidence.databases.missing, 1)
  assert.equal(missing.components.vector.code, 'VECTOR_DATABASE_MISSING')
})

test('required builtin engine reports healthy ready status even when legacy engine/ files are absent or failed', () => {
  writeJson('state.json', { settings: { memoryBackend: 'api' } })
  const before = inventory()
  const report = environment.collectDiagnosticReport()
  assert.equal(report.components.engine.status, 'observed')
  assert.equal(report.components.engine.code, null)
  assert.equal(report.components.engine.evidence.status, 'ready')
  assert.equal(report.components.engine.evidence.required, true)
  assert.equal(report.components.engine.evidence.current.executableExists, true)
  assert.equal(report.components.engine.evidence.current.fts5, true)
  assert.deepEqual(inventory(), before)
  const checked = environment.runEnvironmentCheck().items.find(row => row.id === 'engine')
  assert.equal(checked.level, 'ok')
})

for (const scenario of ['absent', 'missing', 'failed']) {
  test(`builtin engine stays healthy for lexical route (${scenario}) without attention`, () => {
    writeJson('state.json', { settings: { memoryBackend: 'agent' } })
    if (scenario === 'missing') writeJson('engine/current.json', { version: '0.11.0b3', python: path.join(home, 'missing-python.exe'), venv: path.join(home, 'missing-venv') })
    if (scenario === 'failed') writeJson('engine/state.json', { status: 'failed', error: 'worker: original-dialogue-value' })
    const before = inventory()
    const report = environment.collectDiagnosticReport()
    assert.equal(report.components.engine.status, 'observed')
    assert.equal(report.components.engine.code, null)
    assert.equal(report.health.attention, false)
    assert.ok(!report.text.includes('original-dialogue-value'))
    assert.deepEqual(inventory(), before)
    assert.equal(environment.runEnvironmentCheck().items.find(row => row.id === 'engine').level, 'skipped')
  })
  for (const vectorSource of ['local', 'api']) {
    test(`required ${vectorSource} builtin engine stays healthy (${scenario})`, () => {
      writeJson('state.json', { settings: { memoryBackend: 'api', vectorSource } })
      if (scenario === 'missing') writeJson('engine/current.json', { version: '0.11.0b3', python: path.join(home, 'missing-python.exe'), venv: path.join(home, 'missing-venv') })
      if (scenario === 'failed') writeJson('engine/state.json', { status: 'failed', error: 'python: original-dialogue-value' })
      const before = inventory()
      const report = environment.collectDiagnosticReport()
      assert.equal(report.components.engine.status, 'observed')
      assert.equal(report.components.engine.code, null)
      assert.ok(!report.text.includes('original-dialogue-value'))
      assert.deepEqual(inventory(), before)
      const checked = environment.runEnvironmentCheck().items.find(row => row.id === 'engine')
      assert.equal(checked.level, 'ok')
    })
  }
}

test('corrupt inactive engine metadata remains visible without claiming the lexical route is affected', () => {
  writeJson('state.json', { settings: { memoryBackend: 'agent' } })
  writeJson('engine/current.json', { python: 'invalid-relative-path', venv: 'invalid-relative-path' })
  const before = inventory()
  const engine = environment.collectDiagnosticReport().components.engine
  assert.equal(engine.status, 'error')
  assert.equal(engine.code, 'ENGINE_METADATA_INVALID')
  assert.equal(engine.evidence.required, false)
  assert.equal(engine.evidence.affectsCurrentRoute, false)
  assert.match(engine.evidence.note, /lexical route does not use MemU/)
  assert.deepEqual(inventory(), before)
})

test('missing observations stay unknown and no active database remains a normal downgrade', () => {
  writeJson('state.json', { settings: { memoryBackend: 'agent' } })
  const report = environment.collectDiagnosticReport()
  assert.equal(report.components.workers.status, 'unknown')
  assert.equal(report.components.workers.evidence.embedding.running, 0)
  assert.equal(report.health.status, 'unknown')
  assert.ok(report.health.coverage.unverified.includes('workers'))
  assert.equal(report.environment.items.find(row => row.id === 'workers').ok, false)
  assert.equal(report.components.engine.status, 'observed')
  assert.equal(report.components.vector.status, 'skipped')
  assert.equal(report.health.attention, false)
})

test('diagnostic storage failure retains an observable in-memory record', () => {
  const events = path.join(home, 'diagnostics', 'events.jsonl')
  fs.mkdirSync(events, { recursive: true })
  try {
    const entry = diagnostics.recordDiagnostic({ code: 'ENGINE_MISSING', message: 'engine not installed' })
    assert.ok(entry)
    assert.equal(diagnostics.listDiagnostics().items[0].code, 'ENGINE_MISSING')
    assert.equal(diagnostics.diagnosticStats().persistence.status, 'failed')
    assert.equal(environment.collectDiagnosticReport().components.plugin.status, 'degraded')
  } finally {
    fs.rmdirSync(events)
    diagnostics.recordDiagnostic({ level: 'info', code: 'STORAGE_RESTORED', message: 'diagnostic storage restored' })
  }
})

test('diagnostic RPC exposes the agreed report and compatible legacy fields', async () => {
  const { dispatch } = await import('../lib/rpc.js')
  const report = await dispatch({}, 'getDiagnosticReport', { limit: 10 })
  assert.equal(report.schemaVersion, 1)
  assert.ok(report.runtime && report.health && report.components && report.environment && report.diagnostics && report.text)
  const legacy = await dispatch({}, 'getDiagnostics', {})
  assert.ok(Array.isArray(legacy.items))
  assert.ok(legacy.stats && legacy.dir && legacy.runtime)
})

test('adjacency counters are readable on both surfaces without adjacency disk access or private keys', async () => {
  const fixture = { ...adjacency.graphAdjacencyDiagnostics(), loads: 7, lastError: 'GRAPH_ADJACENCY_CORRUPT', key: 'original-permission-key',
    nodes: ['original-node-id'], content: 'original-dialogue-value' }
  const projected = context.diagnosticGraphAdjacency(fixture)
  assert.equal(projected.loads, 7)
  assert.equal(projected.lastError, 'GRAPH_ADJACENCY_CORRUPT')
  assert.equal(projected.limits.maxBytes, adjacency.GRAPH_ADJACENCY_LIMITS.maxBytes)
  assert.equal(projected.cache.byteAccounting, 'estimate')
  assert.equal(context.diagnosticGraphAdjacency({ ...fixture, lastError: 'GRAPH_ADJACENCY_CORRUPT original-dialogue-value' }).lastError, null)
  assert.equal(context.diagnosticGraphAdjacency({ ...fixture, loads: 'worker: original-dialogue-value' }).loads, null)
  assert.ok(!JSON.stringify(projected).includes('original-'))
  const originals = new Map(['readFileSync', 'writeFileSync', 'openSync', 'statSync', 'lstatSync', 'readdirSync', 'mkdirSync'].map(key => [key, fs[key]]))
  let expected
  try {
    for (const key of originals.keys()) fs[key] = () => { throw new Error(`adjacency diagnostic getter must not call fs.${key}`) }
    expected = context.diagnosticGraphAdjacency(adjacency.graphAdjacencyDiagnostics())
  } finally {
    for (const [key, original] of originals) fs[key] = original
  }
  const before = inventory()
  const report = environment.collectDiagnosticReport()
  assert.deepEqual(report.components.workers.evidence.graphAdjacency, expected)
  assert.deepEqual(JSON.parse(report.text).components.workers.evidence.graphAdjacency, expected)
  assert.deepEqual(inventory(), before)
  const { dispatch } = await import('../lib/rpc.js')
  assert.deepEqual((await dispatch({}, 'getState', {})).graphAdjacency, expected)
  assert.deepEqual(context.diagnosticGraphAdjacency(adjacency.graphAdjacencyDiagnostics()), expected, 'reading surfaces does not touch adjacency counters or cache')
  assert.equal(fs.existsSync(path.join(home, 'rt', 'graph-adjacency')), false)
})
