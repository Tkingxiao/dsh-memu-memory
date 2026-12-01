import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dmm-rt-cross-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
process.env.DSH_MEMU_RT_MIN_ENTRIES = '2'
process.env.DSH_MEMU_RT_INDEX = 'on'
const state = await import('../lib/state.js')
const paths = await import('../lib/paths.js')
const memory = await import('../lib/memory.js')
const service = await import('../lib/rt-index-service.js')
const { createQueryView, clearRtIndexCaches } = await import('../lib/rt-index/reader.js')
const { buildCorpus, bm25, tokenize } = await import('../lib/text-retrieval.js')
const warnings = []
paths.setWarnSink(text => warnings.push(text))
state.updateSettings({ memoryBackend: 'agent', crossLibraryRecall: true, autoLinkMode: 'off', relevanceThreshold: 0 })
test.after(async () => {
  await service.closeRtIndexService()
  clearRtIndexCaches()
  state.flushState()
  fs.rmSync(home, { recursive: true, force: true })
})
let serial = 0
const entry = (content, extra = {}) => ({ title: '', content, status: 'active', layer: 'long_term', strength: 1,
  visibility: 'shared', createdAt: new Date(Date.now() - 86400000).toISOString(), updatedAt: new Date().toISOString(), ...extra })
function world(primaryEntries, foreignEntries) {
  const domain = `rt-cross-${++serial}`
  const make = entries => {
    const sessionId = `rt-cross-session-${++serial}`
    const cwd = path.join(home, sessionId)
    const binding = state.ensureSession(sessionId, { cwd })
    state.setSessionBinding(sessionId, { domainOverride: domain, memoryContext: { characterId: 'alice' } })
    state.savePrivateIndex(binding.libraryId, { version: 1, entries })
    assert.equal(service.rebuildRt(binding.libraryId).ok, true)
    return { sessionId, libraryId: binding.libraryId, exec: { agent: { session: { header: { id: sessionId, cwd } } } } }
  }
  const primary = make(primaryEntries)
  const foreign = make(foreignEntries)
  const recall = query => memory.privateRecall({ exec: primary.exec, query, topK: 20, purpose: 'automatic', relevanceThreshold: 0 })
  return { primary, foreign, recall }
}
const projection = result => result.files.map(file => ({ libraryId: file.libraryId, id: file.name,
  lexical: file.lexical, evidence: file.lexicalEvidence, retrievalScore: file.retrievalScore }))

test('queryPostings exposes exact integer lengths and filtered joint-corpus tf/df for same-id libraries', () => {
  const indexes = [
    { entries: { 'mem-same': entry('pear pear'), 'mem-hidden': entry('pear '.repeat(1000), { visibility: 'secret' }) } },
    { entries: { 'mem-same': entry('pear apple peach'), 'mem-other': entry('apple') } },
  ]
  const query = ['pear', 'apple']
  const corpus = buildCorpus(indexes.flatMap((index, library) => Object.entries(index.entries)
    .filter(([, row]) => row.visibility !== 'secret').map(([id, row]) => ({ id: JSON.stringify([library, id]), title: row.title, content: row.content }))))
  const combined = { size: 0, avgdl: 0, df: new Map() }
  const docs = new Map()
  let totalLen = 0
  for (let library = 0; library < indexes.length; library++) {
    const view = createQueryView({ index: indexes[library], revision: `r${library}` }, { isVisible: row => row.visibility !== 'secret' })
    const result = view.queryPostings(query)
    assert.ok(Number.isSafeInteger(result.totalLen))
    totalLen += result.totalLen
    combined.size += result.corpus.size
    for (const [term, n] of result.corpus.df) combined.df.set(term, (combined.df.get(term) || 0) + n)
    for (const [id, doc] of result.docs) docs.set(JSON.stringify([library, id]), doc)
  }
  combined.avgdl = totalLen / combined.size
  assert.equal(combined.avgdl, corpus.avgdl)
  assert.deepEqual(combined.df, new Map(query.map(term => [term, corpus.df.get(term)])))
  for (const [id, doc] of docs) assert.equal(bm25(query, doc, combined), bm25(query, corpus.docs.get(id), corpus))
})

test('actual cross-library recall uses unified statistics, same-id identity and final shadow parity', async () => {
  const w = world({ 'mem-same': entry('orchard pear coastline telescope navigation moon stars observatory ocean wind'), 'mem-local': entry('pear apple'),
    'mem-hidden': entry('orchard '.repeat(500), { visibility: 'secret' }) },
  { 'mem-same': entry('orchard orchard pear apple certificate protocol renewal proxy server deployment incident'), 'mem-other': entry('citrus garden'),
    'mem-bob': entry('orchard '.repeat(500), { context: { characterId: 'bob' } }),
    'mem-domain': entry('orchard '.repeat(500), { domain: 'outside-domain' }) })
  const query = 'orchard pear apple'
  process.env.DSH_MEMU_RT_INDEX = 'off'
  const expected = await w.recall(query)
  process.env.DSH_MEMU_RT_INDEX = 'on'
  const actual = await w.recall(query)
  assert.deepEqual(projection(actual), projection(expected))
  assert.equal(actual.files.filter(file => file.name === 'mem-same').length, 2)
  assert.ok(!actual.files.some(file => ['mem-hidden', 'mem-bob', 'mem-domain'].includes(file.name)))
  const controllers = [w.primary, w.foreign].map(f => service.getRtQueryView({ index: state.readPrivateIndex(f.libraryId),
    libraryId: f.libraryId, cacheKey: 'test-stats', isVisible: row => row.visibility !== 'secret' }).controller)
  const comparisonsBefore = controllers.reduce((n, controller) => n + controller.diagnostics().shadowQueries, 0)
  const serviceBefore = service.rtServiceDiagnostics()
  process.env.DSH_MEMU_RT_INDEX = 'shadow'
  assert.deepEqual(projection(await w.recall(query)), projection(expected))
  assert.equal(controllers.reduce((n, controller) => n + controller.diagnostics().shadowQueries, 0), comparisonsBefore + 1)
  assert.equal(controllers.reduce((n, controller) => n + controller.diagnostics().shadowMismatches, 0), 0)
  assert.equal(service.rtServiceDiagnostics().shadowQueries, serviceBefore.shadowQueries + 1)
  assert.equal(service.rtServiceDiagnostics().shadowMismatches, serviceBefore.shadowMismatches)
  process.env.DSH_MEMU_RT_INDEX = 'on'
})

test('small or missing foreign derived indexes still contribute to the unified corpus', async () => {
  for (const count of [1, 3]) {
    const foreign = Object.fromEntries(Array.from({ length: count }, (_, i) => [`mem-foreign-${i}`, entry('orchard orchard citrus')]))
    const w = world({ 'mem-local': entry('orchard apple'), 'mem-filler': entry('garden herbs') }, foreign)
    process.env.DSH_MEMU_RT_INDEX = 'off'
    const expected = await w.recall('orchard citrus')
    if (count === 3) {
      const root = service.indexLocation({ directory: service.rtDirectory(), libraryId: w.foreign.libraryId }).root
      assert.ok(root.startsWith(path.resolve(home) + path.sep))
      fs.rmSync(root, { recursive: true, force: true })
    }
    process.env.DSH_MEMU_RT_INDEX = 'on'
    const actual = await w.recall('orchard citrus')
    assert.deepEqual(projection(actual), projection(expected))
    assert.ok(actual.files.some(file => file.libraryId === w.foreign.libraryId))
    if (count === 3) assert.ok(actual.errors.some(error => error.includes('RT_MISSING')))
  }
})

test('cached cross-library view corruption falls back on that query with the original ids and diagnostic', async () => {
  const w = world({ 'mem-local': entry('orchard apple'), 'mem-filler': entry('garden herbs') },
    { 'mem-foreign': entry('citrus orchard'), 'mem-other': entry('pear peach') })
  process.env.DSH_MEMU_RT_INDEX = 'off'
  const expected = await w.recall('orchard')
  process.env.DSH_MEMU_RT_INDEX = 'on'
  await w.recall('orchard')
  const root = service.indexLocation({ directory: service.rtDirectory(), libraryId: w.foreign.libraryId }).root
  const pointer = JSON.parse(fs.readFileSync(path.join(root, 'current.json'), 'utf8'))
  const manifest = JSON.parse(fs.readFileSync(path.join(root, pointer.generation, 'manifest.json'), 'utf8'))
  const file = path.join(root, 'segments', manifest.segments[0].id, 'postings.bin')
  const bytes = fs.readFileSync(file)
  bytes[bytes.length - 1] ^= 1
  fs.writeFileSync(file, bytes)
  const actual = await w.recall('orchard')
  assert.deepEqual(projection(actual), projection(expected))
  assert.ok(actual.errors.some(error => error.includes('RT_ARTIFACT_CHANGED')))
  assert.match(state.getSessionBinding(w.primary.sessionId).lastRecallError, /RT_ARTIFACT_CHANGED/)
})

test('date-only candidates, tags and captions preserve cross-library boost and evidence parity', async () => {
  const w = world({ 'mem-local': entry('certificate TLS expired'), 'mem-style': entry('请用自然简洁的语气回答') },
    { 'mem-date': entry('reserved telescope appointment', { absolute_date: '2026-12-04' }),
      'mem-caption': entry('garden flowers', { tags: ['TLS'], attachments: [{ caption: 'certificate', kind: 'image' }] }) })
  for (const query of ['certificate 2026-12-04', '请用自然简洁的语气回答。TLS 故障原因？']) {
    process.env.DSH_MEMU_RT_INDEX = 'off'
    const expected = await w.recall(query)
    process.env.DSH_MEMU_RT_INDEX = 'on'
    const actual = await w.recall(query)
    assert.deepEqual(projection(actual), projection(expected))
    assert.ok(actual.files.length)
    if (query.includes('2026-12-04')) assert.ok(actual.files.some(file => file.name === 'mem-date'))
  }
  assert.ok(tokenize('TLS').length)
})

test('a shadow joint-score mismatch returns the oracle ids and reaches binding diagnostics', async () => {
  const w = world({ 'mem-local': entry('orchard apple'), 'mem-filler': entry('garden herbs') },
    { 'mem-foreign': entry('citrus orchard'), 'mem-other': entry('pear peach') })
  process.env.DSH_MEMU_RT_INDEX = 'off'
  const expected = await w.recall('orchard')
  process.env.DSH_MEMU_RT_INDEX = 'shadow'
  // Reuse the exact permission view used by recall, then inject a derived-only
  // missing posting. Source entries and the separate oracle view stay untouched.
  const binding = state.getSessionBinding(w.primary.sessionId)
  const gateKey = JSON.stringify([true, false, null, w.primary.sessionId,
    binding.memoryContext ?? null, binding.sceneTime ?? null, binding.scopeKey ?? null,
    binding.domainOverride ?? binding.domain ?? null, memory.domainIsolationEnabled()])
  const context = service.getRtQueryView({ index: state.readPrivateIndex(w.primary.libraryId),
    libraryId: w.primary.libraryId, cacheKey: `cross:primary:${gateKey}`, isVisible: () => true })
  const original = context.view.queryPostings
  context.view.queryPostings = tokens => {
    const data = original(tokens)
    return { ...data, docs: new Map() }
  }
  try {
    const before = service.rtServiceDiagnostics()
    const actual = await w.recall('orchard')
    assert.deepEqual(projection(actual), projection(expected))
    assert.ok(actual.errors.some(error => error.includes('RT_SHADOW_MISMATCH')))
    assert.match(state.getSessionBinding(w.primary.sessionId).lastRecallError, /RT_SHADOW_MISMATCH/)
    assert.ok(context.controller.diagnostics().shadowMismatches > 0)
    assert.equal(service.rtServiceDiagnostics().shadowQueries, before.shadowQueries + 1)
    assert.equal(service.rtServiceDiagnostics().shadowMismatches, before.shadowMismatches + 1)
  } finally {
    context.view.queryPostings = original
    process.env.DSH_MEMU_RT_INDEX = 'on'
  }
})

test('evidence-only shadow differences retain source scores and reach binding diagnostics', async () => {
  const w = world({ 'mem-local': entry('TLS certificate expired'), 'mem-style': entry('请用自然简洁的语气回答。') },
    { 'mem-foreign': entry('TLS proxy renewed'), 'mem-other': entry('piano garden') })
  const query = '请用自然简洁的语气回答。TLS 故障原因？'
  process.env.DSH_MEMU_RT_INDEX = 'off'
  const expected = await w.recall(query)
  assert.ok(expected.files.some(file => file.lexicalEvidence > 0))
  process.env.DSH_MEMU_RT_INDEX = 'shadow'
  const binding = state.getSessionBinding(w.primary.sessionId)
  const gateKey = JSON.stringify([true, false, null, w.primary.sessionId,
    binding.memoryContext ?? null, binding.sceneTime ?? null, binding.scopeKey ?? null,
    binding.domainOverride ?? binding.domain ?? null, memory.domainIsolationEnabled()])
  const context = service.getRtQueryView({ index: state.readPrivateIndex(w.primary.libraryId),
    libraryId: w.primary.libraryId, cacheKey: `cross:primary:${gateKey}`, isVisible: () => true })
  const original = context.view.queryPostings
  context.view.queryPostings = tokens => {
    const data = original(tokens)
    const fullQueryTerms = tokenize(query).filter(term => data.corpus.df.has(term)).length
    const docs = new Map([...data.docs].map(([id, doc]) => {
      let reads = 0
      // The first BM25 call sees the original tf values. Only the subsequent
      // topical-evidence call is faulty; final lexical scores/order stay equal.
      return [id, { ...doc, tf: { get: term => reads++ < fullQueryTerms ? doc.tf.get(term) : 0 } }]
    }))
    return { ...data, docs }
  }
  try {
    const before = context.controller.diagnostics()
    const serviceBefore = service.rtServiceDiagnostics()
    const actual = await w.recall(query)
    assert.deepEqual(projection(actual), projection(expected))
    assert.equal(context.controller.diagnostics().shadowMismatches, before.shadowMismatches, 'score/order comparison alone cannot detect this evidence-only fault')
    assert.ok(actual.errors.some(error => error.includes('RT_SHADOW_MISMATCH')))
    assert.match(state.getSessionBinding(w.primary.sessionId).lastRecallError, /RT_SHADOW_MISMATCH/)
    assert.equal(service.rtServiceDiagnostics().shadowQueries, serviceBefore.shadowQueries + 1)
  } finally {
    context.view.queryPostings = original
    process.env.DSH_MEMU_RT_INDEX = 'on'
  }
})
