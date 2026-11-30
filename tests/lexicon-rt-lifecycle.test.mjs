import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lexicon-rt-lifecycle-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
process.env.DSH_MEMU_RT_INDEX = 'on'
const state = await import('../lib/state.js')
const lexicon = await import('../lib/lexicon.js')
const rt = await import('../lib/lexicon-rt.js')
const plugin = await import('../lib/index.js')
const paths = await import('../lib/paths.js')
const { dispatch } = await import('../lib/rpc.js')
const { indexLocation } = await import('../lib/rt-index/reader.js')
const label = 'dsh-memu-memory: lexicon RT'

test.beforeEach(async () => {
  await rt.closeLexiconRt()
  rt.startLexiconRt()
  process.env.DSH_MEMU_RT_INDEX = 'on'
  state.updateSettings({ memoryBackend: 'agent', autoInstallEngine: false, crossLibraryRecall: false })
})
test.after(async () => {
  await rt.closeLexiconRt({ suspend: true })
  state.flushState()
  paths.setWarnSink(null)
  fs.rmSync(home, { recursive: true, force: true })
})

function host() {
  const disposers = new Map()
  const ctx = {
    effect(factory, name) { const dispose = factory(); if (typeof dispose === 'function') disposers.set(name, dispose) },
    inject(_dependencies, callback) { callback(ctx) },
    tools: { register() { return () => {} } },
    webServer: { register() { return () => {} } },
    connection: { requestRejection() {} },
    on() { return () => {} },
    get() {},
    timeout() { return () => {} },
    interval() { return () => {} },
    logger: { info() {}, warn() {} },
  }
  return { ctx, disposers, async dispose() {
    const owned = [...disposers.values()].reverse()
    disposers.clear()
    for (const dispose of owned) await dispose()
  } }
}

let serial = 0
function fixture() {
  const id = `lexicon-lifecycle-${++serial}`
  const binding = state.ensureSession(id, { cwd: path.join(home, id), agentPreset: 'coding' })
  const file = path.join(home, 'lexicon', `${binding.libraryId}.json`)
  paths.writeJson(file, { version: 1, revision: 1, libraryId: binding.libraryId, terms: {
    'lex-lifecycle': { term: 'private-surface-sentinel', normalizedTerm: 'private-surface-sentinel',
      meaning: 'quartz private-definition-sentinel', usage: 'private-usage-sentinel', examples: ['private-example-sentinel'],
      status: 'active', kind: 'term', sensitivity: 'normal', context: {} },
  } })
  const root = indexLocation({ directory: path.join(home, 'rt'), namespace: 'lexicon', libraryId: binding.libraryId }).root
  return { libraryId: binding.libraryId, file, root }
}
const hits = f => lexicon.lexiconConceptHits(f.libraryId, 'quartz', {}, { scopeKey: 'lifecycle' })
const values = rows => rows.map(row => [row.termId, row.score])
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(predicate) {
  const deadline = Date.now() + 5000
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'a real lexicon worker must become active before disposal')
    await pause(5)
  }
}
function assertEmpty() {
  const stats = rt.lexiconRtDiagnostics()
  assert.equal(stats.suspended, true)
  assert.equal(stats.active, false)
  assert.equal(stats.activeBytes, 0)
  assert.equal(stats.derivedEstimatedBytes, 0)
  for (const key of ['controller', 'concept', 'queue']) {
    assert.equal(stats[key].size, 0, key)
    assert.equal(stats[key].bytes, 0, key)
  }
}

test('plugin owner disposal cancels queued lexicon work, fences late recalls and reactivation resumes it', async t => {
  const owner = host()
  t.after(() => owner.dispose())
  plugin.apply(owner.ctx)
  assert.equal(typeof owner.disposers.get(label), 'function', 'real apply must register an independent lexicon RT disposer')
  const f = fixture()
  const expected = values(hits(f))
  assert.deepEqual(expected.map(([id]) => id), ['lex-lifecycle'])
  assert.equal(rt.lexiconRtDiagnostics().queue.size, 1)
  const closing = owner.disposers.get(label)()
  assert.equal(typeof closing?.then, 'function', 'the host must be able to await worker shutdown')
  assertEmpty()
  await closing
  assert.deepEqual(values(hits(f)), expected, 'late recall still returns canonical scores')
  assertEmpty()
  await pause(100)
  assert.equal(fs.existsSync(f.root), false, 'the cancelled timer must not publish after unload')
  await owner.dispose()

  const next = host()
  t.after(() => next.dispose())
  plugin.apply(next.ctx)
  assert.equal(rt.lexiconRtDiagnostics().suspended, false)
  assert.deepEqual(values(hits(f)), expected)
  await rt.waitForLexiconRt()
  assert.equal(fs.existsSync(path.join(f.root, 'current.json')), true)
  const before = rt.lexiconRtDiagnostics().rtQueries
  assert.deepEqual(values(hits(f)), expected)
  assert.equal(rt.lexiconRtDiagnostics().rtQueries, before + 1)
})

test('plugin owner disposal awaits an active real worker and discards its remaining queue', async t => {
  const owner = host()
  t.after(() => owner.dispose())
  plugin.apply(owner.ctx)
  const active = fixture()
  const queued = fixture()
  const beforeTruth = fs.readFileSync(active.file)
  hits(active)
  await until(() => rt.lexiconRtDiagnostics().active)
  hits(queued)
  assert.equal(rt.lexiconRtDiagnostics().queue.size, 1)
  await owner.disposers.get(label)()
  assertEmpty()
  const settled = rt.lexiconRtDiagnostics()
  assert.deepEqual(values(hits(queued)).map(([id]) => id), ['lex-lifecycle'])
  await pause(100)
  assertEmpty()
  assert.equal(rt.lexiconRtDiagnostics().builds, settled.builds)
  assert.equal(rt.lexiconRtDiagnostics().failedBuilds, settled.failedBuilds, 'intentional termination is not a rebuild failure')
  assert.equal(fs.existsSync(queued.root), false)
  assert.deepEqual(fs.readFileSync(active.file), beforeTruth, 'worker termination never writes canonical truth')
})

test('preset unload cannot suspend or clear the process-global lexicon worker owner', async t => {
  const owner = host()
  const preset = host()
  t.after(() => owner.dispose())
  t.after(() => preset.dispose())
  plugin.apply(owner.ctx)
  plugin.apply(preset.ctx, { preset: true })
  assert.equal(preset.disposers.has(label), false)
  const f = fixture()
  hits(f)
  await preset.dispose()
  assert.equal(rt.lexiconRtDiagnostics().suspended, false)
  assert.equal(rt.lexiconRtDiagnostics().queue.size, 1)
  await rt.waitForLexiconRt()
  assert.equal(fs.existsSync(path.join(f.root, 'current.json')), true)
})

test('getState and the copyable diagnostic report expose bounded numeric lexicon service statistics only', async () => {
  process.env.DSH_MEMU_RT_INDEX = 'off'
  const f = fixture()
  assert.deepEqual(hits(f).map(row => row.termId), ['lex-lifecycle'])
  const expected = rt.lexiconRtDiagnostics()
  const current = await dispatch({}, 'getState', {})
  assert.deepEqual(current.lexiconRt, expected)
  assert.ok(current.rtIndex, 'the separate memory RT service remains present')
  const before = fs.readFileSync(f.file)
  const report = await dispatch({}, 'getDiagnosticReport', {})
  const actual = report.components.workers.evidence.lexiconRt
  assert.deepEqual(actual, expected)
  assert.deepEqual(JSON.parse(report.text).components.workers.evidence.lexiconRt, actual)
  assert.ok(report.components.workers.evidence.rtIndex, 'the report retains the memory RT statistics')
  const numeric = ['viewBuilds', 'queries', 'sourceQueries', 'rtQueries', 'postingsVisited', 'fallbacks', 'signals',
    'builds', 'skippedBuilds', 'failedBuilds', 'staleBuilds', 'shadowQueries', 'shadowMismatches', 'largestViewBytes',
    'activeBytes', 'derivedEstimatedBytes', 'derivedCacheCapBytes']
  assert.deepEqual(Object.keys(actual).sort(), [...numeric, 'mode', 'suspended', 'active', 'lastError', 'controller', 'concept', 'queue'].sort())
  for (const key of numeric) assert.ok(Number.isFinite(actual[key]) && actual[key] >= 0, key)
  assert.equal(actual.derivedCacheCapBytes, (8 + 0.25 + 0.125) * 1024 * 1024)
  for (const name of ['controller', 'concept', 'queue']) {
    const cache = actual[name]
    assert.equal(cache.byteAccounting, 'estimate')
    for (const key of ['size', 'bytes', 'maxBytes', 'maxEntries', 'ttlMs', 'hits', 'misses', 'evictions', 'expirations', 'oversized']) {
      assert.ok(Number.isFinite(cache[key]) && cache[key] >= 0, `${name}.${key}`)
    }
    assert.ok(cache.bytes <= cache.maxBytes)
  }
  for (const forbidden of ['private-surface-sentinel', 'private-definition-sentinel', 'private-usage-sentinel',
    'private-example-sentinel', 'lex-lifecycle', 'quartz', f.libraryId, home]) {
    assert.ok(!JSON.stringify(current.lexiconRt).includes(forbidden), forbidden)
    assert.ok(!report.text.includes(forbidden), forbidden)
  }
  assert.deepEqual(fs.readFileSync(f.file), before)
  assert.equal(fs.existsSync(f.root), false, 'reading numeric diagnostics must not start a rebuild')
})
