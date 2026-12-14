import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lexicon-rt-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
process.env.DSH_MEMU_RT_INDEX = 'on'
const state = await import('../lib/state.js')
// 1.4.6 起默认「按域隔离」（settings.domainIsolation）。本文件的夹具假设
// 「一个文件夹=一个库、只读当前库」，属于 1.4.5 口径下写成的机制用例；域隔离
// 自己的行为见 tests/domain-isolation.test.mjs。
state.updateSettings({ domainIsolation: false })
const lexicon = await import('../lib/lexicon.js')
const scope = await import('../lib/lexicon-scope.js')
const inject = await import('../lib/inject.js')
const service = await import('../lib/lexicon-rt.js')
const paths = await import('../lib/paths.js')
const { createRtIndex, indexLocation } = await import('../lib/rt-index/reader.js')
const { LEXICON_DOCUMENT_VERSION, lexiconDocumentText } = await import('../lib/lexicon-rt-source.js')
const { buildCorpus, bm25, tokenize } = await import('../lib/text-retrieval.js')
const { BM25_DF_MIN_POOL, BM25_DF_RATIO, BM25_MAX_QUERY_TERMS } = await import('../lib/curator-policy.js')
const warnings = []
paths.setWarnSink(message => warnings.push(message))
test.beforeEach(async () => { await service.closeLexiconRt(); process.env.DSH_MEMU_RT_INDEX = 'on' })
test.after(async () => {
  await service.closeLexiconRt()
  state.flushState()
  paths.setWarnSink(null)
  fs.rmSync(home, { recursive: true, force: true })
})

let serial = 0
const entry = (term, meaning, extra = {}) => ({ term, normalizedTerm: lexicon.normalizeLexeme(term), meaning,
  status: 'active', kind: 'term', sensitivity: 'normal', context: {}, strength: 0.5, confidence: 0.7,
  hitCounts: { candidate: 0, injection: 0, query: 0 }, ...extra })
function fixture(terms = {
  'lex-a': entry('Moon door', 'quartz resonance resonance', { aliases: ['lunar gate'] }),
  'lex-b': entry('Blue house', 'quartz resonance distant astronomy signal'),
  'lex-c': entry('Green lake', 'orchid garden'),
}, domain = 'coding') {
  const id = `lexicon-rt-${++serial}`
  const cwd = path.join(home, id)
  state.updateSettings({ memoryBackend: 'agent', crossLibraryRecall: false, autoLinkMode: 'off' })
  const initial = state.ensureSession(id, { cwd, agentPreset: domain })
  state.setSessionBinding(id, { useGlobal: false, useLibrary: true, domainOverride: domain })
  const libraryId = initial.libraryId
  const file = path.join(home, 'lexicon', `${libraryId}.json`)
  paths.writeJson(file, { version: 1, revision: 1, libraryId, terms })
  const root = indexLocation({ directory: path.join(home, 'rt'), namespace: 'lexicon', libraryId }).root
  return { id, cwd, libraryId, file, root, binding: () => state.getSessionBinding(id) }
}
const hits = (f, query = 'quartz resonance', options = {}) => lexicon.lexiconConceptHits(f.libraryId, query,
  options.context || {}, { scopeKey: 'rt-test', ...options })
const values = rows => rows.map(hit => [hit.termId, hit.score])
const published = f => {
  const pointer = JSON.parse(fs.readFileSync(path.join(f.root, 'current.json'), 'utf8'))
  return JSON.parse(fs.readFileSync(path.join(f.root, pointer.generation, 'manifest.json'), 'utf8'))
}
async function ready(f, query = 'quartz resonance', options = {}) {
  const expected = values(hits(f, query, options))
  await service.waitForLexiconRt()
  assert.deepEqual(values(hits(f, query, options)), expected)
  return expected
}
function oracle(f, query, ids = Object.keys(lexicon.loadLexicon(f.libraryId).terms)) {
  const terms = lexicon.loadLexicon(f.libraryId).terms
  const corpus = buildCorpus(ids.map(id => ({ id,
    title: [terms[id].term, ...(terms[id].aliases || [])].join(' '),
    content: [terms[id].meaning, terms[id].usage, ...(terms[id].examples || [])].filter(Boolean).join('\n') })))
  const cap = Math.max(BM25_DF_MIN_POOL, Math.ceil(BM25_DF_RATIO * corpus.size))
  const tokens = tokenize(query).filter(token => [...token].length > 1 && (corpus.df.get(token) || 0) > 0 && corpus.df.get(token) <= cap)
    .sort((a, b) => corpus.df.get(a) - corpus.df.get(b) || a.localeCompare(b)).slice(0, BM25_MAX_QUERY_TERMS)
  return ids.map(id => [id, bm25(tokens, corpus.docs.get(id), corpus)]).filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, lexicon.LEXICON_MAX_TERMS)
}

test('missing lexicon postings fail open with exact canonical scores, signal and an asynchronous isolated build', async () => {
  const f = fixture()
  const before = service.lexiconRtDiagnostics()
  const result = scope.recallLexicon(f.binding(), 'quartz resonance')
  assert.deepEqual(values(hits(f)), oracle(f, 'quartz resonance'))
  assert.deepEqual(result.lexicon.map(hit => hit.termId), ['lex-a', 'lex-b'])
  assert.ok(result.errors.some(error => /lexicon RT_MISSING/.test(error)))
  assert.ok(warnings.some(message => /lexicon derived recall RT_MISSING/.test(message)))
  assert.equal(service.lexiconRtDiagnostics().builds, before.builds, 'no rebuild is allowed inside a synchronous hot query')
  assert.equal(fs.existsSync(path.join(f.root, 'current.json')), false)
  await service.waitForLexiconRt()
  const manifest = published(f)
  assert.equal(manifest.namespace, 'lexicon')
  assert.equal(manifest.documentVersion, LEXICON_DOCUMENT_VERSION)
  assert.equal(manifest.source.count, 3)
  assert.notEqual(f.root, indexLocation({ directory: path.join(home, 'rt'), namespace: 'memory', libraryId: f.libraryId }).root)
  const indexed = service.lexiconRtDiagnostics()
  assert.deepEqual(values(hits(f)), oracle(f, 'quartz resonance'))
  assert.equal(service.lexiconRtDiagnostics().rtQueries, indexed.rtQueries + 1)
  assert.deepEqual(scope.recallLexicon(f.binding(), 'quartz resonance').errors, [])
})

test('off, default shadow and on preserve actual IDs, score bits and order across term/meaning/usage/examples', async () => {
  const f = fixture({
    'lex-z': entry('Aster', 'quartz resonance resonance', { usage: 'distant astronomy', examples: ['lunar prism'] }),
    'lex-a': entry('Aster twin', 'quartz resonance resonance', { usage: 'distant astronomy', examples: ['lunar prism'] }),
    'lex-b': entry('Blank', 'orchid garden'),
  })
  await ready(f)
  const before = service.lexiconRtDiagnostics()
  for (const query of ['quartz resonance', 'distant astronomy', 'lunar prism', 'Aster']) {
    const expected = oracle(f, query)
    for (const mode of ['off', undefined, 'on']) {
      if (mode === undefined) delete process.env.DSH_MEMU_RT_INDEX
      else process.env.DSH_MEMU_RT_INDEX = mode
      assert.deepEqual(values(hits(f, query)), expected, `${mode || 'default shadow'}: ${query}`)
    }
  }
  const after = service.lexiconRtDiagnostics()
  assert.equal(after.shadowQueries - before.shadowQueries, 4)
  assert.equal(after.shadowMismatches, before.shadowMismatches)
  process.env.DSH_MEMU_RT_INDEX = 'invalid-value'
  assert.equal(service.lexiconRtMode(), 'shadow')
})

test('off mode builds no artifacts and schedules no worker', async () => {
  process.env.DSH_MEMU_RT_INDEX = 'off'
  const f = fixture()
  assert.deepEqual(values(hits(f)), oracle(f, 'quartz resonance'))
  await service.waitForLexiconRt()
  assert.equal(fs.existsSync(f.root), false)
  assert.equal(service.lexiconRtDiagnostics().queue.size, 0)
  assert.equal(service.lexiconRtDiagnostics().active, false)
})

test('persistent postings survive controller restart and a fresh process without any query rebuild', async () => {
  const f = fixture()
  const expected = await ready(f)
  const generation = published(f).generation
  await service.closeLexiconRt()
  const before = service.lexiconRtDiagnostics()
  assert.deepEqual(values(hits(f)), expected)
  assert.equal(service.lexiconRtDiagnostics().rtQueries, before.rtQueries + 1)
  assert.equal(service.lexiconRtDiagnostics().queue.size, 0)
  const moduleUrl = pathToFileURL(path.resolve('lib/lexicon.js')).href
  const serviceUrl = pathToFileURL(path.resolve('lib/lexicon-rt.js')).href
  const source = `const lex = await import(${JSON.stringify(moduleUrl)}); const rt = await import(${JSON.stringify(serviceUrl)}); const rows = lex.lexiconConceptHits(${JSON.stringify(f.libraryId)}, 'quartz resonance', {}, {scopeKey:'restart'}); console.log(JSON.stringify({rows:rows.map(row=>[row.termId,row.score]),diagnostics:rt.lexiconRtDiagnostics()})); await rt.closeLexiconRt()`
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    encoding: 'utf8', env: { ...process.env, DSH_MEMU_HOME: home, DSH_MEMU_MEMORY_HOME: home }, timeout: 20000,
  })
  assert.equal(child.status, 0, child.stderr)
  const actual = JSON.parse(child.stdout.trim())
  assert.deepEqual(actual.rows, expected)
  assert.equal(actual.diagnostics.rtQueries, 1)
  assert.equal(actual.diagnostics.builds, 0)
  assert.equal(actual.diagnostics.queue.size, 0)
  assert.equal(published(f).generation, generation)
})

test('same-size corruption with restored mtime falls back on a warm view and rebuilds real postings', async () => {
  const f = fixture()
  const expected = await ready(f)
  const manifest = published(f)
  const file = path.join(f.root, 'segments', manifest.segments[0].id, 'postings.bin')
  const stat = fs.statSync(file)
  const bytes = fs.readFileSync(file)
  bytes[bytes.length - 1] ^= 1
  fs.writeFileSync(file, bytes)
  fs.utimesSync(file, stat.atime, stat.mtime)
  const before = service.lexiconRtDiagnostics()
  assert.deepEqual(values(hits(f)), expected)
  assert.equal(service.lexiconRtDiagnostics().sourceQueries, before.sourceQueries + 1)
  assert.ok(service.lexiconRtDiagnostics().fallbacks > before.fallbacks)
  await service.waitForLexiconRt()
  assert.notEqual(published(f).generation, manifest.generation)
  const afterBuild = service.lexiconRtDiagnostics()
  assert.deepEqual(values(hits(f)), expected)
  assert.equal(service.lexiconRtDiagnostics().rtQueries, afterBuild.rtQueries + 1)
})

test('deleted derived directories preserve canonical bytes and enqueue recovery', async () => {
  const f = fixture()
  const expected = await ready(f)
  const canonical = fs.readFileSync(f.file)
  assert.ok(f.root.startsWith(path.resolve(home) + path.sep))
  fs.rmSync(f.root, { recursive: true, force: true })
  assert.deepEqual(values(hits(f)), expected)
  await service.waitForLexiconRt()
  assert.ok(fs.existsSync(path.join(f.root, 'current.json')))
  assert.deepEqual(fs.readFileSync(f.file), canonical)
  assert.deepEqual(values(hits(f)), expected)
})

test('hit-counter and privacy-only writes reuse document revision while fresh eligibility still applies', async () => {
  const f = fixture()
  await ready(f)
  const manifest = published(f)
  lexicon.lexiconRecordHits(f.libraryId, ['lex-a'], 'candidate')
  lexicon.lexiconRecordHits(f.libraryId, ['lex-a'], 'injection')
  assert.equal(lexicon.loadLexiconRtSource(f.libraryId).revision, manifest.source.revision)
  assert.deepEqual(values(hits(f)), oracle(f, 'quartz resonance'))
  const data = lexicon.loadLexicon(f.libraryId)
  data.terms['lex-a'].visibility = 'secret'
  paths.writeJson(f.file, data)
  assert.equal(lexicon.loadLexiconRtSource(f.libraryId).revision, manifest.source.revision)
  assert.deepEqual(values(hits(f)), oracle(f, 'quartz resonance', ['lex-b', 'lex-c']))
  assert.equal(published(f).generation, manifest.generation)
  assert.equal(service.lexiconRtDiagnostics().queue.size, 0)
})

test('external equal-length text replacement invalidates source and never returns stale concept IDs', async () => {
  const f = fixture({ 'lex-a': entry('Door', 'quartz') })
  await ready(f, 'quartz')
  const original = published(f)
  const stat = fs.statSync(f.file)
  fs.writeFileSync(f.file, fs.readFileSync(f.file, 'utf8').replace('quartz', 'violet'))
  fs.utimesSync(f.file, stat.atime, stat.mtime)
  assert.deepEqual(hits(f, 'quartz'), [])
  assert.deepEqual(hits(f, 'violet').map(hit => hit.termId), ['lex-a'])
  await service.waitForLexiconRt()
  assert.notEqual(published(f).source.revision, original.source.revision)
  assert.deepEqual(values(hits(f, 'violet')), oracle(f, 'violet'))
  assert.deepEqual(hits(f, 'quartz'), [])
})

test('a queued worker never treats corrupt canonical JSON as an empty successful build', async () => {
  const f = fixture()
  const canonical = fs.readFileSync(f.file)
  hits(f)
  fs.writeFileSync(f.file, '{invalid json')
  const before = service.lexiconRtDiagnostics()
  await service.waitForLexiconRt()
  assert.ok(service.lexiconRtDiagnostics().failedBuilds > before.failedBuilds)
  assert.equal(service.lexiconRtDiagnostics().lastError, 'RT_CANONICAL_READ_FAILED')
  assert.equal(fs.existsSync(path.join(f.root, 'current.json')), false)
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{invalid json')
  assert.throws(() => hits(f), error => /^LEXICON_/.test(error.code))
  fs.writeFileSync(f.file, canonical)
  await service.closeLexiconRt()
  await ready(f)
})

test('a stale queued revision is replaced by a fresh strict worker source', async () => {
  const f = fixture({ 'lex-a': entry('Door', 'quartz') })
  hits(f, 'quartz')
  const raw = lexicon.loadLexicon(f.libraryId)
  raw.terms['lex-a'].meaning = 'violet'
  paths.writeJson(f.file, raw)
  const before = service.lexiconRtDiagnostics()
  await service.waitForLexiconRt()
  assert.ok(service.lexiconRtDiagnostics().staleBuilds > before.staleBuilds)
  assert.equal(published(f).source.revision, lexicon.loadLexiconRtSource(f.libraryId).revision)
  assert.deepEqual(hits(f, 'quartz'), [])
  assert.deepEqual(values(hits(f, 'violet')), oracle(f, 'violet'))
})

test('indexed privacy gates exclude secret, world, role, knownBy and archived rows before every corpus statistic', async () => {
  const f = fixture({ 'lex-a': entry('Visible', 'quartz resonance') })
  const expected = await ready(f)
  const raw = lexicon.loadLexicon(f.libraryId)
  Object.assign(raw.terms, {
    'lex-secret': entry('Secret', 'quartz resonance', { visibility: 'secret' }),
    'lex-world': entry('Elsewhere', 'quartz resonance', { context: { worldId: 'other' } }),
    'lex-role': entry('Bob', 'quartz resonance', { context: { characterId: 'bob' } }),
    'lex-known': entry('Known', 'quartz resonance', { knownBy: ['bob'] }),
    'lex-old': entry('Archived', 'quartz resonance', { status: 'archived' }),
    'lex-pending': entry('Pending', 'quartz resonance', { status: 'pending' }),
  })
  paths.writeJson(f.file, raw)
  await ready(f)
  for (const mode of ['off', 'shadow', 'on']) {
    process.env.DSH_MEMU_RT_INDEX = mode
    assert.deepEqual(values(hits(f)), expected, `hidden statistics in ${mode}`)
    const bob = hits(f, 'quartz resonance', { context: { characterId: 'bob' } })
    assert.deepEqual(new Set(bob.map(hit => hit.termId)), new Set(['lex-a', 'lex-role', 'lex-known']))
    assert.deepEqual(values(hits(f)), expected, `role-specific cached view cannot leak in ${mode}`)
  }
})

test('sensitive meaning/usage/examples/aliases/evidence never leave indexed automatic hits or anchors', async () => {
  const marker = 'quartz sensitive-meaning-marker'
  const f = fixture({
    'lex-sensitive': entry('Pause', marker, { sensitivity: 'sensitive', usage: 'private-usage-marker', examples: ['private-example-marker'],
      aliases: ['private-alias-marker'], evidence: [{ quote: 'private-evidence-marker' }] }),
    'lex-secret': entry('SecretSurfaceMarker', marker, { visibility: 'secret' }),
    'lex-legacy': entry('Stop', marker, { kind: 'trigger', sensitivity: undefined }),
  })
  await ready(f)
  for (const mode of ['off', 'shadow', 'on']) {
    process.env.DSH_MEMU_RT_INDEX = mode
    const automatic = scope.recallLexicon(f.binding(), 'quartz')
    assert.deepEqual(new Set(automatic.lexicon.map(hit => hit.termId)), new Set(['lex-sensitive', 'lex-legacy']))
    assert.equal(inject.injectLexiconTurn({ binding: f.binding(), sessionId: f.id, userTexts: ['quartz'], tokenBudget: 800 }).text, '')
    const proposal = inject.injectLexiconTurn({ binding: f.binding(), sessionId: f.id, userTexts: ['Pause'], tokenBudget: 800 })
    const anchor = inject.buildLexiconAnchor(f.binding()).text
    for (const output of [JSON.stringify(automatic), JSON.stringify(proposal), anchor]) {
      assert.doesNotMatch(output, /meaning-marker|usage-marker|example-marker|alias-marker|evidence-marker|SecretSurfaceMarker|lex-secret/)
    }
    assert.ok(proposal.text.includes('[lex:lex-sensitive]'))
    assert.ok(hits(f, 'quartz', { automatic: false }).some(hit => hit.meaning === marker))
  }
})

test('same-domain cross-library and global selection use persistent namespaces with existing source priority', async () => {
  const a = fixture({ 'lex-local': entry('Local', 'terbiumdomain') })
  const b = fixture({ 'lex-peer': entry('Peer', 'terbiumdomain', { domain: 'coding' }), 'lex-foreign-entry': entry('Foreign stamp', 'terbiumdomain', { domain: 'rp' }) })
  const foreign = fixture({ 'lex-foreign-library': entry('Foreign library', 'terbiumdomain') }, 'rp')
  const global = { file: path.join(home, 'lexicon', 'global.json'), libraryId: 'global',
    root: indexLocation({ directory: path.join(home, 'rt'), namespace: 'lexicon', libraryId: 'global' }).root }
  paths.writeJson(global.file, { version: 1, revision: 1, terms: {
    'lex-global': entry('Global', 'terbiumdomain', { domain: 'universal' }),
    'lex-global-rp': entry('Global other domain', 'terbiumdomain', { domain: 'rp' }),
  } })
  for (const f of [a, b, foreign, global]) await ready(f, 'terbiumdomain')
  state.updateSettings({ crossLibraryRecall: true })
  state.setSessionBinding(a.id, { useGlobal: true })
  // Earlier fixtures are also registered same-domain libraries; their empty
  // postings may legitimately require a first background build on this scan.
  scope.recallLexicon(a.binding(), 'terbiumdomain')
  await service.waitForLexiconRt()
  const result = scope.recallLexicon(a.binding(), 'terbiumdomain')
  assert.deepEqual(new Set(result.hits.map(hit => hit.termId)), new Set(['lex-local', 'lex-peer', 'lex-global']))
  assert.ok(result.lexicon.length <= 2)
  assert.deepEqual(result.errors, [])
  state.setSessionBinding(a.id, { useLibrary: false })
  assert.deepEqual(scope.recallLexicon(a.binding(), 'terbiumdomain').hits.map(hit => hit.termId), ['lex-global'])
  state.setSessionBinding(a.id, { useGlobal: false })
  assert.deepEqual(scope.recallLexicon(a.binding(), 'terbiumdomain').hits, [])
})

test('controller cache is bounded and diagnostics contain no source, query, role or definition', () => {
  process.env.DSH_MEMU_RT_INDEX = 'off'
  const before = service.lexiconRtDiagnostics()
  for (let i = 0; i < 40; i++) {
    const f = fixture({ [`lex-private-${i}`]: entry(`PrivateSurface${i}`, 'quartz private-definition-marker') })
    assert.equal(hits(f, 'quartz', { context: { characterId: 'private-character-marker' } })[0].termId, `lex-private-${i}`)
  }
  const result = service.lexiconRtDiagnostics()
  assert.equal(result.controller.maxBytes, 256 * 1024)
  assert.ok(result.controller.size <= 32)
  assert.ok(result.controller.bytes <= result.controller.maxBytes)
  assert.ok(result.controller.evictions > before.controller.evictions)
  assert.equal(result.derivedCacheCapBytes, 8.375 * 1024 * 1024)
  assert.doesNotMatch(JSON.stringify(result), /private-definition-marker|private-character-marker|PrivateSurface|lex-private|[A-Z]:\\|quartz/)
})

test('5000-term cap and real permission-view byte eviction preserve actual recall', async () => {
  process.env.DSH_MEMU_RT_INDEX = 'off'
  const terms = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`lex-cap-${i}`, entry(`Label ${i}`, `inventory${i}`)]))
  const f = fixture(terms)
  const before = service.lexiconRtDiagnostics()
  const rssBefore = process.memoryUsage().rss
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(hits(f, 'inventory1701', { context: { characterId: `role-${i}` } }).map(hit => hit.termId), ['lex-cap-1701'])
  }
  const after = service.lexiconRtDiagnostics()
  assert.ok(after.concept.evictions > before.concept.evictions, 'three real 5000-ID permission views exceed the byte budget')
  assert.ok(after.concept.bytes <= after.concept.maxBytes)
  assert.ok(after.derivedEstimatedBytes <= after.derivedCacheCapBytes)
  assert.throws(() => lexicon.upsertLexiconTerm({ libraryId: f.libraryId, term: 'one-too-many', meaning: 'overflow', kind: 'term', source: 'user' }),
    error => error.code === 'LEXICON_CAP_REACHED')
  assert.equal(Object.keys(lexicon.loadLexicon(f.libraryId).terms).length, 5000)
  console.info(JSON.stringify({ case: 'lexicon-rt-real-view-capacity', rows: 5000, queries: 4,
    derivedEstimatedBytes: after.derivedEstimatedBytes, derivedCacheCapBytes: after.derivedCacheCapBytes,
    truthEstimatedBytes: lexicon.lexiconRecallDiagnostics().index.bytes,
    processRssBefore: rssBefore, processRssAfter: process.memoryUsage().rss }))
})

test('the base lexicon document contract reproduces the shared scorer without importing memory text', () => {
  const f = fixture({ 'lex-a': entry('Aster', 'quartz', { title: 'forbidden-memory-title', content: 'forbidden-memory-body', tags: ['forbidden-memory-tag'] }) })
  const source = lexicon.loadLexiconRtSource(f.libraryId)
  const controller = createRtIndex({ directory: path.join(home, 'rt'), libraryId: f.libraryId, namespace: 'lexicon', mode: 'off',
    documentVersion: LEXICON_DOCUMENT_VERSION, documentText: lexiconDocumentText })
  const view = controller.createView(source, { visibleIds: ['lex-a'] })
  assert.deepEqual(view.score('forbidden-memory-title forbidden-memory-body forbidden-memory-tag').hits, [])
  assert.deepEqual(view.score('quartz').hits.map(hit => [hit.id, hit.score]), oracle(f, 'quartz'))
})

test('direct calls without a scope key never cache a caller predicate across requests', async () => {
  const f = fixture()
  await ready(f)
  const read = term => lexicon.lexiconConceptHits(f.libraryId, 'quartz resonance', {}, { acceptEntry: entry => entry.term === term })
  assert.deepEqual(read('Moon door').map(hit => hit.termId), ['lex-a'])
  assert.deepEqual(read('Blue house').map(hit => hit.termId), ['lex-b'])
  assert.deepEqual(read('Moon door').map(hit => hit.termId), ['lex-a'])
})

test('wide queries preserve the existing frequency gate and 64-token selection with exact scores', async () => {
  const terms = { 'lex-hit': entry('Needle', Array.from({ length: 100 }, (_, i) => `mineral${i}`).join(' ')) }
  for (let i = 0; i < 20; i++) terms[`lex-noise-${i}`] = entry(`Noise ${i}`, `commonmineral stock${i}`)
  const f = fixture(terms)
  const query = ['commonmineral', ...Array.from({ length: 150 }, (_, i) => `unknown${i}`),
    ...Array.from({ length: 100 }, (_, i) => `mineral${i}`)].join(' ')
  const expected = oracle(f, query)
  assert.deepEqual(expected.map(([id]) => id), ['lex-hit'])
  await ready(f, query)
  for (const mode of ['off', 'shadow', 'on']) {
    process.env.DSH_MEMU_RT_INDEX = mode
    assert.deepEqual(values(hits(f, query)), expected)
    assert.deepEqual(hits(f, 'commonmineral'), [], 'high-df rows are not retained as zero-score candidates')
  }
})

test('RT retention cannot delete current lexicon artifacts or canonical truth', async () => {
  const f = fixture()
  const expected = await ready(f)
  const manifest = published(f)
  const canonical = fs.readFileSync(f.file)
  const { pruneRtArtifacts } = await import('../lib/rt-index-retention.js')
  assert.ok(f.root.startsWith(path.resolve(home) + path.sep))
  const result = pruneRtArtifacts({ dryRun: false, now: Date.now() + 8 * 86400000, olderThanDays: 7 })
  assert.ok(result.removed.every(item => item.identity !== path.basename(f.root)))
  assert.equal(published(f).generation, manifest.generation)
  assert.deepEqual(fs.readFileSync(f.file), canonical)
  assert.deepEqual(values(hits(f)), expected)
})

test('a deleted canonical file never gets recreated by a previously queued lexicon build', async () => {
  const f = fixture()
  hits(f)
  assert.ok(f.file.startsWith(path.resolve(home) + path.sep))
  fs.unlinkSync(f.file)
  const before = service.lexiconRtDiagnostics()
  await service.waitForLexiconRt()
  assert.equal(fs.existsSync(f.file), false)
  assert.equal(fs.existsSync(f.root), false)
  assert.equal(service.lexiconRtDiagnostics().builds, before.builds)
  assert.deepEqual(hits(f), [])
})

test('a checksummed but semantically wrong shadow generation forces a genuine rebuild', async () => {
  const f = fixture()
  const expected = await ready(f, 'quartz')
  const manifest = published(f)
  const segment = manifest.segments[0]
  const directory = path.join(f.root, 'segments', segment.id)
  const term = fs.readFileSync(path.join(directory, 'terms.bin'), 'utf8').trimEnd().split('\n')
    .map(row => JSON.parse(row)).find(row => row[0] === 'quartz')
  assert.ok(term)
  const { HEADER_BYTES, POSTING_BYTES } = await import('../lib/rt-index/format.js')
  const file = path.join(directory, 'postings.bin')
  const bytes = fs.readFileSync(file)
  const offset = HEADER_BYTES + term[1] * POSTING_BYTES + 4
  bytes.writeUInt16LE(bytes.readUInt16LE(offset) + 2, offset)
  fs.writeFileSync(file, bytes)
  const digest = value => crypto.createHash('sha256').update(value).digest('hex')
  segment.files['postings.bin'].sha256 = digest(bytes)
  const manifestBytes = Buffer.from(JSON.stringify(manifest))
  fs.writeFileSync(path.join(f.root, manifest.generation, 'manifest.json'), manifestBytes)
  const pointerFile = path.join(f.root, 'current.json')
  const pointer = JSON.parse(fs.readFileSync(pointerFile, 'utf8'))
  pointer.sha256 = digest(manifestBytes)
  paths.writeJson(pointerFile, pointer)
  process.env.DSH_MEMU_RT_INDEX = 'shadow'
  const before = service.lexiconRtDiagnostics()
  const result = scope.recallLexicon(f.binding(), 'quartz')
  assert.deepEqual(values(result.lexicon), expected, 'the canonical result survives shadow mismatch')
  assert.ok(result.errors.some(error => /RT_SHADOW_MISMATCH/.test(error)))
  assert.ok(service.lexiconRtDiagnostics().shadowMismatches > before.shadowMismatches)
  assert.deepEqual(values(hits(f, 'quartz')), expected, 'quarantined source fallback cannot downgrade the queued force flag')
  await service.waitForLexiconRt()
  assert.notEqual(published(f).generation, manifest.generation, 'validate alone must not skip this forced rebuild')
  assert.ok(service.lexiconRtDiagnostics().builds > before.builds)
  const after = service.lexiconRtDiagnostics()
  assert.deepEqual(values(hits(f, 'quartz')), expected)
  assert.equal(service.lexiconRtDiagnostics().shadowMismatches, after.shadowMismatches)
  assert.deepEqual(scope.recallLexicon(f.binding(), 'quartz').errors, [])
  process.env.DSH_MEMU_RT_INDEX = 'on'
  assert.deepEqual(values(hits(f, 'quartz')), expected)
})
