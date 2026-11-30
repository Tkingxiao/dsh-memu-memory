import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildCorpus, bm25, tokenize } from '../lib/text-retrieval.js'
import {
  createRtIndex, createQueryView, openRtIndex, candidatesFromPostings,
  memoryDocumentText, indexLocation, listArtifacts, clearRtIndexCaches, rtIndexCacheStats,
} from '../lib/rt-index/reader.js'
import { rebuildRtIndex } from '../lib/rt-index/builder.js'
import { FORMAT_VERSION, HEADER_BYTES, HEAD_BYTES, POSTING_BYTES, sha256, encodeHeads, decodeHead, validateBinary, encodePostings } from '../lib/rt-index/format.js'
import { sourceInfo } from '../lib/rt-index/manifest.js'

const entry = (content, extra = {}) => ({ title: '', content, status: 'active', layer: 'long_term', visibility: 'shared', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', ...extra })
const truth = (entries, revision = sha256(JSON.stringify(entries))) => ({ index: { version: 1, entries }, revision, fingerprint: `source:${revision}`, count: Object.keys(entries).length })

function fixture(t, { entries = { 'mem-apple': entry('orchard apples'), 'mem-stars': entry('星空 海边约定') }, ...overrides } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dmm-rt-test-'))
  const warnings = []
  const signals = []
  const comparisons = []
  const options = { directory, libraryId: 'library-a', mode: 'on', logger: { warn: text => warnings.push(text) }, onSignal: signal => signals.push(signal), onCompare: value => comparisons.push(value), ...overrides }
  const controller = createRtIndex(options)
  const source = truth(entries)
  const visibility = { visibleIds: Object.keys(entries) }
  t.after(() => { clearRtIndexCaches(); fs.rmSync(directory, { recursive: true, force: true }) })
  return { directory, options, controller, source, visibility, warnings, signals, comparisons }
}

function published(f) {
  const { root } = indexLocation(f.options)
  const pointerFile = path.join(root, 'current.json')
  const pointer = JSON.parse(fs.readFileSync(pointerFile, 'utf8'))
  const manifestFile = path.join(root, pointer.generation, 'manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  return { root, pointerFile, pointer, manifestFile, manifest }
}

function rewriteManifest(f, change) {
  const info = published(f)
  change(info.manifest)
  const bytes = JSON.stringify(info.manifest)
  fs.writeFileSync(info.manifestFile, bytes)
  fs.writeFileSync(info.pointerFile, JSON.stringify({ ...info.pointer, sha256: sha256(bytes) }))
}

function artifactFile(f, name, segment = 0) {
  const info = published(f)
  return path.join(info.root, 'segments', info.manifest.segments[segment].id, name)
}

function oracle(source, query, visibleIds) {
  const corpus = buildCorpus(visibleIds.map(id => ({ id, title: source.index.entries[id].title || '', content: memoryDocumentText(source.index.entries[id]) })))
  const tokens = Array.isArray(query) ? query : tokenize(query)
  const hits = visibleIds.map(id => ({ id, score: bm25(tokens, corpus.docs.get(id), corpus) }))
    .filter(row => row.score > 0)
    .sort((a, b) => b.score - a.score || String(source.index.entries[b.id].updatedAt || source.index.entries[b.id].createdAt || '').localeCompare(String(source.index.entries[a.id].updatedAt || source.index.entries[a.id].createdAt || '')))
  return { corpus, hits }
}

test('sourceInfo accepts explicit count without enumerating the source or hashing content', () => {
  const entries = new Proxy({}, { ownKeys() { throw new Error('unexpected enumeration') } })
  assert.deepEqual(sourceInfo({ index: { entries }, revision: 'revision', fingerprint: 'fp', count: 100000 }), { revision: 'revision', fingerprint: 'fp', count: 100000 })
})

test('fixed little-endian heads and postings round-trip without content in metadata', () => {
  const head = { id: 'mem-real', domain: 'rp', layer: 'long_term', status: 'active', visibility: 'secret', tokenCount: 7, bodyShard: 2, bodyOffset: 17, bodyLength: 31, attachmentMissing: true, createdAt: 10, updatedAt: 20, strengthBase: 0.75, strengthAt: 30 }
  const encoded = encodeHeads([head])
  assert.equal(encoded.buffer.length, HEADER_BYTES + HEAD_BYTES)
  assert.equal(encoded.buffer.readUInt32LE(4), FORMAT_VERSION)
  assert.deepEqual(decodeHead(encoded.buffer, encoded.metadata, 0), head)
  const posting = encodePostings(new Map([['pear', [2, 65535]], ['apple', [0, 1]]]))
  assert.equal(validateBinary(posting.buffer, 'DMRP', POSTING_BYTES), 2)
  assert.deepEqual(posting.terms, [['apple', 0, 1], ['pear', 1, 1]])
  assert.equal(posting.buffer.readUInt16LE(HEADER_BYTES + POSTING_BYTES + 4), 65535)
  assert.throws(() => encodePostings(new Map([['overflow', [0, 65536]]])), { code: 'RT_TF_OVERFLOW' })
})

test('pure source view selects IDs once and exposes the same reusable score/candidate API', t => {
  const f = fixture(t)
  let calls = 0
  const view = createQueryView(f.source, { isVisible: (_, id) => { calls++; return id === 'mem-stars' } })
  assert.equal(calls, 2)
  assert.deepEqual(view.candidates(['海']), ['mem-stars'])
  assert.deepEqual(view.score(['海']).hits.map(hit => hit.id), ['mem-stars'])
  view.score(['星'])
  assert.equal(calls, 2)
  assert.equal(fs.readdirSync(f.directory).length, 0)
})

test('full build produces disposable artifacts and returns exact source IDs', t => {
  const f = fixture(t)
  const before = JSON.stringify(f.source)
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const result = f.controller.search(f.source, 'apples', f.visibility)
  assert.equal(result.backend, 'rt')
  assert.deepEqual(result.hits.map(hit => hit.id), ['mem-apple'])
  assert.equal(JSON.stringify(f.source), before)
  const metadata = fs.readFileSync(artifactFile(f, 'metadata.json'), 'utf8')
  assert.ok(!metadata.includes('orchard apples'))
  assert.equal(f.controller.readBody(f.source, 'mem-stars', f.visibility).body, '星空 海边约定')
  assert.equal(f.signals.length, 0)
})

for (const query of ['海', '海边', '星空 海边', 'orchard', ['orchard', 'orchard', 'apples'], '2026-11-30 42 https://example.test/path']) {
  test(`BM25 exact score and ordering parity for ${JSON.stringify(query)}`, t => {
    const f = fixture(t, { entries: {
      'mem-z': entry('海边 星空 海边 orchard orchard apples 42 https://example.test/path', { title: '2026-11-30' }),
      'mem-a': entry('海边 orchard apples', { updatedAt: '2026-11-02T00:00:00Z' }),
      'mem-b': entry('other words', { tags: ['星空'], attachments: [{ caption: '海边', kind: 'photo' }] }),
    } })
    assert.equal(f.controller.rebuild(f.source).ok, true)
    const result = f.controller.search(f.source, query, f.visibility)
    const expected = oracle(f.source, query, f.visibility.visibleIds)
    assert.deepEqual(result.hits, expected.hits)
    assert.equal(result.corpus.size, expected.corpus.size)
    assert.equal(result.corpus.avgdl, expected.corpus.avgdl)
    for (const [term, df] of result.corpus.df) assert.equal(df, expected.corpus.df.get(term))
  })
}

test('default candidates include every single-term posting even above BM25 frequency cap', t => {
  const entries = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`mem-${i}`, entry(`common term${i}`)]))
  const f = fixture(t, { entries })
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const snapshot = openRtIndex(f.options, f.source)
  const view = createQueryView(f.source, { snapshot, ...f.visibility })
  assert.deepEqual(candidatesFromPostings(view, ['common']), Object.keys(entries))
  assert.deepEqual(view.candidates(['common'], { dfCap: 12 }), [])
  assert.deepEqual(view.candidates(['common', 'term1'], { minShared: 2 }), ['mem-1'])
  assert.deepEqual(view.score(['common']).hits, [])
  assert.equal(view.score(['common']).corpus.df.get('common'), 64)
})

test('score skips zero-contribution document maps while preserving the complete posting union', t => {
  const entries = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`mem-${i}`, entry(`common term${i}`)]))
  const f = fixture(t, { entries, segmentDocs: 16 })
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const view = f.controller.createView(f.source, f.visibility)
  for (const tokens of [['common'], ['common', 'term1', 'term1'], ['term1']]) {
    const expected = oracle(f.source, tokens, f.visibility.visibleIds)
    const result = view.score(tokens)
    assert.deepEqual(result.hits, expected.hits)
    assert.equal(result.corpus.size, expected.corpus.size)
    assert.equal(result.corpus.avgdl, expected.corpus.avgdl)
    assert.equal(result.stats.candidates, tokens[0] === 'term1' ? 1 : 64)
    assert.equal(result.stats.materialized, tokens.length === 1 && tokens[0] === 'common' ? 0 : 1)
    for (const term of new Set(tokens)) assert.equal(result.corpus.df.get(term), expected.corpus.df.get(term))
  }
  const postings = view.queryPostings(['common', 'term1'])
  assert.equal(postings.docs.size, 64)
  assert.equal(postings.corpus.df.get('common'), 64)
  assert.equal(postings.docs.get('mem-1').tf.get('common'), 1)
  assert.equal(postings.docs.get('mem-1').tf.get('term1'), 1)
})

test('score counts authorized df before the BM25 gate, including its exact boundary', t => {
  const entries = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`mem-${i}`,
    entry(`${i < 64 ? 'common' : 'neutral'} unique${i}`)]))
  const f = fixture(t, { entries, segmentDocs: 9 })
  assert.equal(f.controller.rebuild(f.source).ok, true)
  for (const common of [11, 12, 13]) {
    const visibleIds = [...Array.from({ length: common }, (_, i) => `mem-${i}`),
      ...Array.from({ length: 40 - common }, (_, i) => `mem-${64 + i}`)]
    const view = f.controller.createView(f.source, { visibleIds })
    const expected = oracle(f.source, ['common', 'common'], visibleIds)
    const result = view.score(['common', 'common'])
    assert.deepEqual(result.hits, expected.hits)
    assert.equal(result.corpus.size, 40)
    assert.equal(result.corpus.avgdl, expected.corpus.avgdl)
    assert.equal(result.corpus.df.get('common'), common)
    assert.equal(result.stats.candidates, common)
    assert.equal(result.stats.materialized, common <= 12 ? common : 0)
    assert.equal(view.queryPostings(['common']).docs.size, common)
  }
})

test('zero-contribution posting rows are still validated and corruption falls back to real source ids', t => {
  const entries = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`mem-${i}`, entry(`common term${i}`)]))
  const f = fixture(t, { entries })
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const view = f.controller.createView(f.source, f.visibility)
  assert.equal(view.score(['common']).backend, 'rt')
  const original = fs.readSync
  let injected = false
  fs.readSync = function (fd, buffer, offset, length, position) {
    const read = Reflect.apply(original, this, arguments)
    if (!injected && position === HEADER_BYTES && length === 64 * POSTING_BYTES) {
      buffer.writeUInt16LE(0, offset + 4)
      injected = true
    }
    return read
  }
  let result
  try { result = view.score(['common', 'term1']) } finally { fs.readSync = original }
  assert.equal(injected, true)
  assert.equal(result.backend, 'source')
  assert.equal(result.fallback, 'RT_CORRUPT')
  assert.deepEqual(result.hits, oracle(f.source, ['common', 'term1'], f.visibility.visibleIds).hits)
  assert.deepEqual(result.hits.map(hit => hit.id), ['mem-1'])
  assert.ok(f.signals.some(signal => signal.code === 'RT_CORRUPT'))
})

test('superseded postings cannot gate a term whose active authorized df still scores', t => {
  const entries = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`mem-${i}`, entry(`common unique${i}`)]))
  const f = fixture(t, { entries, segmentDocs: 16 })
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const next = truth(Object.fromEntries(Object.entries(entries).map(([id, row], i) => [id,
    i < 12 ? row : entry(`replacement unique${i}`)])))
  assert.equal(f.controller.afterCommit({ source: next, previousRevision: f.source.revision,
    changedIds: f.visibility.visibleIds.slice(12), removedIds: [] }).ok, true)
  const result = f.controller.search(next, ['common'], f.visibility)
  assert.deepEqual(result.hits, oracle(next, ['common'], f.visibility.visibleIds).hits)
  assert.equal(result.hits.length, 12)
  assert.equal(result.corpus.df.get('common'), 12)
  assert.equal(result.stats.candidates, 12)
  assert.equal(result.stats.materialized, 12)
})

test('queryPostings retains locally gated terms that contribute under cross-library df', t => {
  const entries = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`mem-a-${i}`, entry('common')]))
  const f = fixture(t, { entries })
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const view = f.controller.createView(f.source, f.visibility)
  assert.deepEqual(view.score(['common']).hits, [])
  const local = view.queryPostings(['common'])
  const otherSource = truth(Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`mem-b-${i}`, entry(`unique${i}`)])))
  const other = createQueryView(otherSource, { isVisible: () => true }).queryPostings(['common'])
  const size = local.corpus.size + other.corpus.size
  const joint = { size, avgdl: (local.totalLen + other.totalLen) / size,
    df: new Map([['common', (local.corpus.df.get('common') || 0) + (other.corpus.df.get('common') || 0)]]) }
  const expected = buildCorpus(Object.entries({ ...entries, ...otherSource.index.entries })
    .map(([id, row]) => ({ id, title: row.title, content: memoryDocumentText(row) })))
  assert.equal(local.docs.size, 20)
  for (const [id, doc] of local.docs) {
    assert.ok(bm25(['common'], doc, joint) > 0)
    assert.equal(bm25(['common'], doc, joint), bm25(['common'], expected.docs.get(id), expected))
  }
})

test('long queries retain shared BM25 top-IDF term policy and exact frequencies', t => {
  const entries = Object.fromEntries(Array.from({ length: 90 }, (_, i) => [`mem-${i}`, entry(`term${i} stable${i % 5}`)]))
  const f = fixture(t, { entries })
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const query = [...Array.from({ length: 90 }, (_, i) => `term${i}`), 'absent', 'term3']
  assert.deepEqual(f.controller.search(f.source, query, f.visibility).hits, oracle(f.source, query, f.visibility.visibleIds).hits)
})

test('hidden documents never contribute df, N, avgdl or term gating', t => {
  const entries = { 'mem-visible': entry('orchard apples') }
  for (let i = 0; i < 80; i++) entries[`mem-hidden-${i}`] = entry('orchard '.repeat(200), { visibility: 'secret' })
  const f = fixture(t, { entries })
  assert.equal(f.controller.rebuild(f.source).ok, true)
  let calls = 0
  const view = f.controller.createView(f.source, { isVisible: e => { calls++; return e.visibility !== 'secret' } })
  const result = view.score(['orchard'])
  assert.equal(calls, 81)
  assert.deepEqual(result.hits.map(hit => hit.id), ['mem-visible'])
  assert.equal(result.corpus.size, 1)
  assert.equal(result.corpus.df.get('orchard'), 1)
  assert.equal(result.corpus.avgdl, 2)
  assert.deepEqual(result.hits, oracle(f.source, ['orchard'], ['mem-visible']).hits)
  view.score(['apples'])
  assert.equal(calls, 81)
})

test('same-count role sets and repeated visible IDs stay isolated without permission caching', t => {
  const f = fixture(t, { entries: { 'mem-alice': entry('orchard alice'), 'mem-bob': entry('orchard bob') } })
  assert.equal(f.controller.rebuild(f.source).ok, true)
  for (const id of ['mem-alice', 'mem-bob', 'mem-alice']) {
    const result = f.controller.search(f.source, 'orchard', { visibleIds: [id, id] })
    assert.deepEqual(result.hits.map(hit => hit.id), [id])
    assert.equal(result.corpus.size, 1)
  }
  assert.throws(() => f.controller.search(f.source, 'orchard'), { code: 'RT_VISIBILITY_REQUIRED' })
  assert.throws(() => f.controller.search(f.source, 'orchard', { visibleIds: 'mem-alice' }), { code: 'RT_VISIBILITY_INVALID' })
})

test('default shadow serves source results and compares exact IDs, scores and order', t => {
  const prior = process.env.DSH_MEMU_RT_INDEX
  delete process.env.DSH_MEMU_RT_INDEX
  t.after(() => { if (prior === undefined) delete process.env.DSH_MEMU_RT_INDEX; else process.env.DSH_MEMU_RT_INDEX = prior })
  const f = fixture(t, { mode: undefined })
  assert.equal(f.controller.mode, 'shadow')
  assert.equal(f.controller.rebuild(f.source).ok, true)
  let calls = 0
  const view = f.controller.createView(f.source, { isVisible: () => { calls++; return true } })
  const result = view.score(['orchard'])
  assert.equal(calls, 2)
  assert.equal(result.backend, 'source')
  assert.deepEqual(result.hits.map(hit => hit.id), ['mem-apple'])
  assert.deepEqual(result.comparison, { expected: 1, actual: 1, missing: 0, extra: 0, agreement: 1, scoreDifferences: 0, orderEqual: true })
  assert.equal(f.comparisons.length, 1)
})

test('off mode never reads or writes derived paths and serves real source IDs', t => {
  const f = fixture(t, { mode: 'off' })
  assert.deepEqual(f.controller.rebuild(f.source), { ok: false, disabled: true })
  assert.equal(f.controller.search(f.source, 'orchard', f.visibility).backend, 'source')
  assert.deepEqual(f.controller.search(f.source, 'orchard', f.visibility).hits.map(hit => hit.id), ['mem-apple'])
  assert.equal(fs.readdirSync(f.directory).length, 0)
  assert.equal(f.signals.length, 0)
})

test('missing first generation falls back with warning, binding signal and rebuild request', t => {
  const f = fixture(t)
  const result = f.controller.search(f.source, 'orchard', f.visibility)
  assert.equal(result.fallback, 'RT_MISSING')
  assert.deepEqual(result.hits.map(hit => hit.id), ['mem-apple'])
  assert.ok(f.warnings.some(text => text.includes('RT_MISSING')))
  assert.deepEqual(f.signals[0], { code: 'RT_MISSING', operation: 'validate-view', fallback: true, rebuildRequired: true, action: 'schedule-rebuild' })
})

test('cached view detects directory deletion on the very next score, without waiting for TTL', t => {
  const f = fixture(t)
  assert.equal(f.controller.rebuild(f.source).ok, true)
  let calls = 0
  const view = f.controller.createView(f.source, { isVisible: () => { calls++; return true } })
  assert.equal(view.score(['orchard']).backend, 'rt')
  const { root } = indexLocation(f.options)
  fs.rmSync(root, { recursive: true, force: true })
  const result = view.score(['orchard'])
  assert.equal(result.backend, 'source')
  assert.equal(result.fallback, 'RT_MISSING')
  assert.deepEqual(result.hits.map(hit => hit.id), ['mem-apple'])
  assert.equal(calls, 2)
  assert.equal(view.validate().ok, false)
  assert.equal(f.controller.validate(f.source).ok, false)
  assert.equal(f.controller.rebuild(f.source).ok, true)
  assert.equal(view.score(['orchard']).backend, 'rt')
})

for (const name of ['heads.bin', 'postings.bin', 'metadata.json', 'terms.json', 'terms.bin', 'bodies/00000000.bin']) {
  test(`cold and already-cached artifact corruption falls back with real IDs: ${name}`, t => {
    const f = fixture(t)
    assert.equal(f.controller.rebuild(f.source).ok, true)
    const view = f.controller.createView(f.source, f.visibility)
    assert.equal(view.score(['orchard']).backend, 'rt')
    const file = artifactFile(f, name)
    const bytes = fs.readFileSync(file)
    bytes[bytes.length - 1] ^= 1
    fs.writeFileSync(file, bytes)
    const hot = view.score(['orchard'])
    assert.equal(hot.backend, 'source')
    assert.deepEqual(hot.hits.map(hit => hit.id), ['mem-apple'])
    assert.equal(hot.fallback, 'RT_ARTIFACT_CHANGED')
    clearRtIndexCaches()
    const cold = f.controller.search(f.source, 'orchard', f.visibility)
    assert.equal(cold.fallback, 'RT_CORRUPT')
    assert.deepEqual(cold.hits.map(hit => hit.id), ['mem-apple'])
    assert.equal(f.controller.rebuild(f.source).ok, true)
    assert.equal(view.score(['orchard']).backend, 'rt')
  })
}

for (const [field, value, code] of [
  ['version', 999, 'RT_VERSION_MISMATCH'], ['identity', 'wrong-library', 'RT_IDENTITY_MISMATCH'],
  ['namespace', 'wrong-namespace', 'RT_IDENTITY_MISMATCH'], ['libraryId', 'wrong-library', 'RT_IDENTITY_MISMATCH'],
  ['ruler', 'changed-code', 'RT_RULER_MISMATCH'], ['documentVersion', 'changed-fields', 'RT_RULER_MISMATCH'],
]) {
  test(`manifest ${field} mismatch cannot be used as an empty corpus`, t => {
    const f = fixture(t)
    assert.equal(f.controller.rebuild(f.source).ok, true)
    rewriteManifest(f, manifest => { manifest[field] = value })
    const result = f.controller.search(f.source, 'orchard', f.visibility)
    assert.equal(result.fallback, code)
    assert.deepEqual(result.hits.map(hit => hit.id), ['mem-apple'])
  })
}

test('pointer checksum, path traversal and truncated binary data fail safely', t => {
  const f = fixture(t)
  assert.equal(f.controller.rebuild(f.source).ok, true)
  let info = published(f)
  fs.writeFileSync(info.pointerFile, JSON.stringify({ ...info.pointer, generation: '../../outside' }))
  assert.equal(f.controller.search(f.source, 'orchard', f.visibility).fallback, 'RT_CORRUPT')
  assert.equal(f.controller.rebuild(f.source).ok, true)
  info = published(f)
  fs.appendFileSync(info.manifestFile, ' ')
  assert.equal(f.controller.search(f.source, 'orchard', f.visibility).fallback, 'RT_CORRUPT')
  assert.equal(f.controller.rebuild(f.source).ok, true)
  rewriteManifest(f, manifest => { manifest.segments[0].files['../../outside'] = { size: 0, sha256: sha256('') } })
  assert.equal(f.controller.search(f.source, 'orchard', f.visibility).fallback, 'RT_CORRUPT')
})

test('source revision, explicit fingerprint and count each gate reuse', t => {
  const f = fixture(t)
  assert.equal(f.controller.rebuild(f.source).ok, true)
  for (const [change, code] of [[{ revision: 'r2' }, 'RT_REVISION_MISMATCH'], [{ fingerprint: 'fp2' }, 'RT_FINGERPRINT_MISMATCH'], [{ count: 3 }, 'RT_COUNT_MISMATCH']]) {
    const result = f.controller.search({ ...f.source, ...change }, 'orchard', f.visibility)
    assert.equal(result.fallback, code)
    assert.deepEqual(result.hits.map(hit => hit.id), ['mem-apple'])
  }
})

test('incremental replacement, insert and remove preserve exact BM25 and body identity', t => {
  let tokenized = 0
  const f = fixture(t, { documentText: e => { tokenized++; return memoryDocumentText(e) }, documentVersion: 'instrumented-v1' })
  assert.equal(f.controller.rebuild(f.source).ok, true)
  assert.equal(tokenized, 2)
  const initialSegments = published(f).manifest.segments
  const next = truth({ 'mem-apple': entry('pear pear newer'), 'mem-new': entry('peach pear') })
  const delta = f.controller.afterCommit({ source: next, previousRevision: f.source.revision, previousFingerprint: f.source.fingerprint, changedIds: ['mem-apple', 'mem-new'], removedIds: ['mem-stars'] })
  assert.equal(delta.ok, true)
  assert.equal(delta.segments, 2)
  assert.equal(tokenized, 4)
  assert.deepEqual(published(f).manifest.segments[0], initialSegments[0])
  const visibility = { visibleIds: Object.keys(next.index.entries) }
  const result = f.controller.search(next, 'pear', visibility)
  assert.deepEqual(result.hits, oracle(next, 'pear', visibility.visibleIds).hits)
  assert.equal(tokenized, 4)
  assert.equal(result.corpus.df.get('pear'), 2)
  assert.equal(f.controller.readBody(next, 'mem-apple', visibility).body, 'pear pear newer')
  assert.deepEqual(f.controller.search(next, 'orchard 星空', visibility).hits, [])
})

test('incremental same-score ties preserve source order rather than posting/segment order', t => {
  const f = fixture(t, { entries: { 'mem-z': entry('pear'), 'mem-a': entry('pear') } })
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const next = truth({ 'mem-z': entry('pear', { domain: 'rp' }), 'mem-a': entry('pear') })
  assert.equal(f.controller.afterCommit({ source: next, previousRevision: f.source.revision, changedIds: ['mem-z'], removedIds: [] }).ok, true)
  assert.deepEqual(f.controller.search(next, 'pear', f.visibility).hits.map(hit => hit.id), ['mem-z', 'mem-a'])
})

test('failed full/delta build leaves previous published generation intact', t => {
  const f = fixture(t, { documentText: e => { if (e.content === 'FAIL') throw new Error('body secret must not leak'); return memoryDocumentText(e) }, documentVersion: 'fault-injection-v1' })
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const prior = published(f).pointer
  const next = truth({ ...f.source.index.entries, 'mem-bad': entry('FAIL') })
  assert.equal(f.controller.rebuild(next).ok, false)
  assert.deepEqual(published(f).pointer, prior)
  assert.equal(f.controller.afterCommit({ source: next, previousRevision: f.source.revision, changedIds: ['mem-bad'], removedIds: [] }).ok, false)
  assert.deepEqual(published(f).pointer, prior)
  assert.equal(f.controller.search(f.source, 'orchard', f.visibility).backend, 'rt')
  assert.ok(!JSON.stringify([f.signals, f.warnings]).includes('body secret'))
})

test('wrong delta base and over-budget builds request rebuild without replacing pointer', t => {
  const f = fixture(t)
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const prior = published(f).pointer
  const next = truth({ ...f.source.index.entries, 'mem-new': entry('peach') })
  const result = f.controller.afterCommit({ source: next, previousRevision: 'wrong', changedIds: ['mem-new'], removedIds: [] })
  assert.equal(result.code, 'RT_REVISION_MISMATCH')
  assert.throws(() => rebuildRtIndex({ ...f.options, maxBuildBytes: 1 }, next), { code: 'RT_BUILD_LIMIT' })
  assert.deepEqual(published(f).pointer, prior)
})

test('segment cap requires explicit compaction and full rebuild recovers', t => {
  const f = fixture(t, { entries: { 'mem-one': entry('fruit0') } })
  let source = f.source
  assert.equal(f.controller.rebuild(source).ok, true)
  for (let i = 1; i < 8; i++) {
    const next = truth({ 'mem-one': entry(`fruit${i}`) })
    assert.equal(f.controller.afterCommit({ source: next, previousRevision: source.revision, changedIds: ['mem-one'], removedIds: [] }).ok, true)
    source = next
  }
  const next = truth({ 'mem-one': entry('fruit8') })
  assert.equal(f.controller.afterCommit({ source: next, previousRevision: source.revision, changedIds: ['mem-one'], removedIds: [] }).code, 'RT_COMPACTION_REQUIRED')
  const fallback = f.controller.search(next, 'fruit8', { visibleIds: ['mem-one'] })
  assert.deepEqual(fallback.hits.map(hit => hit.id), ['mem-one'])
  assert.equal(fallback.backend, 'source')
  assert.equal(f.controller.rebuild(next).segments, 1)
})

test('body shards use byte offsets and preserve multibyte and CRLF content exactly', t => {
  const entries = { 'mem-a': entry('星空\r\n海边'), 'mem-b': entry('中文 English\nnext'), 'mem-c': entry('') }
  const f = fixture(t, { entries, shardBytes: 12 })
  assert.equal(f.controller.rebuild(f.source).ok, true)
  for (const [id, value] of Object.entries(entries)) {
    assert.equal(f.controller.readBody(f.source, id, f.visibility).body, value.content)
  }
  assert.ok(Object.keys(published(f).manifest.segments[0].files).filter(name => name.startsWith('bodies/')).length >= 2)
  assert.equal(f.controller.readBody(f.source, 'mem-a', { isVisible: () => false }).body, null)
  assert.equal(f.controller.readBody(f.source, 'mem-a', { visibleIds: ['mem-b'] }).body, null)
})

test('body corruption falls back to exact source content rather than corrupted text', t => {
  const f = fixture(t)
  assert.equal(f.controller.rebuild(f.source).ok, true)
  assert.equal(f.controller.readBody(f.source, 'mem-apple', f.visibility).backend, 'rt')
  fs.truncateSync(artifactFile(f, 'bodies/00000000.bin'), 1)
  const result = f.controller.readBody(f.source, 'mem-apple', f.visibility)
  assert.equal(result.body, 'orchard apples')
  assert.equal(result.backend, 'source')
  assert.equal(result.fallback, 'RT_ARTIFACT_CHANGED')
})

test('library, global, namespace and root identities cannot share same-ID postings', t => {
  const f = fixture(t, { libraryId: '../../unsafe-as-a-path', entries: { 'mem-same': entry('orchard') } })
  const bOptions = { ...f.options, libraryId: 'library-b' }
  const b = createRtIndex(bOptions)
  const bSource = truth({ 'mem-same': entry('stars') })
  assert.equal(f.controller.rebuild(f.source).ok, true)
  assert.equal(b.rebuild(bSource).ok, true)
  assert.deepEqual(f.controller.search(f.source, 'orchard', f.visibility).hits.map(hit => hit.id), ['mem-same'])
  assert.deepEqual(b.search(bSource, 'orchard', f.visibility).hits, [])
  assert.deepEqual(b.search(bSource, 'stars', f.visibility).hits.map(hit => hit.id), ['mem-same'])
  assert.notEqual(indexLocation(f.options).root, indexLocation({ ...f.options, libraryId: null }).root)
  assert.notEqual(indexLocation(f.options).root, indexLocation({ ...f.options, namespace: 'lexicon' }).root)
  const a = published(f)
  const bInfo = published({ options: bOptions })
  fs.cpSync(path.join(bInfo.root, bInfo.pointer.generation), path.join(a.root, bInfo.pointer.generation), { recursive: true })
  fs.writeFileSync(a.pointerFile, JSON.stringify(bInfo.pointer))
  const result = f.controller.search(f.source, 'orchard', f.visibility)
  assert.equal(result.fallback, 'RT_IDENTITY_MISMATCH')
  assert.deepEqual(result.hits.map(hit => hit.id), ['mem-same'])
})

test('getSortedHeads projects only requested lightweight fields and carries source revision', t => {
  const f = fixture(t, { entries: {
    'mem-old': entry('orchard', { title: 'not in head', domain: 'rp', strengthBase: 0.8 }),
    'mem-new': entry('orchard', { updatedAt: '2026-11-29T00:00:00Z', visibility: 'secret' }),
    'mem-last': entry('orchard', { updatedAt: '2026-11-30T00:00:00Z', attachmentMissing: true }),
  } })
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const result = f.controller.getSortedHeads(f.source, { isVisible: e => e.visibility !== 'secret', fields: ['id', 'domain', 'attachmentMissing'], limit: 1 })
  assert.deepEqual(result.heads, [{ id: 'mem-last', domain: '', attachmentMissing: true }])
  assert.equal(result.total, 2)
  assert.equal(result.snapshotRevision, f.source.revision)
  assert.equal(result.backend, 'rt')
  const second = f.controller.getSortedHeads(f.source, { ...f.visibility, offset: 1, limit: 1, fields: ['id'] })
  assert.deepEqual(second.heads, [{ id: 'mem-new' }])
})

test('fresh source passed to cached view is used immediately on revision mismatch', t => {
  const f = fixture(t)
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const view = f.controller.createView(f.source, { isVisible: () => true })
  assert.equal(view.score(['orchard']).backend, 'rt')
  const next = truth({ 'mem-current': entry('newword') })
  assert.equal(view.validate(next).ok, false)
  const result = view.score(['newword'])
  assert.deepEqual(result.hits.map(hit => hit.id), ['mem-current'])
  assert.equal(result.backend, 'source')
  assert.equal(f.controller.rebuild(next).ok, true)
  assert.equal(view.score(['newword']).backend, 'rt')
})

test('logical quarantine invalidates cached views without moving/deleting directories', t => {
  const f = fixture(t)
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const view = f.controller.createView(f.source, f.visibility)
  assert.equal(view.score(['orchard']).backend, 'rt')
  const pointer = published(f).pointer
  assert.equal(f.controller.quarantine().quarantined, true)
  assert.deepEqual(published(f).pointer, pointer)
  assert.equal(f.controller.validate(f.source).code, 'RT_QUARANTINED')
  const result = view.score(['orchard'])
  assert.equal(result.fallback, 'RT_QUARANTINED')
  assert.deepEqual(result.hits.map(hit => hit.id), ['mem-apple'])
  assert.equal(f.controller.rebuild(f.source).ok, true)
  assert.equal(view.score(['orchard']).backend, 'rt')
})

test('retention inventory identifies unreferenced artifacts but fails safe on broken pointer', t => {
  const f = fixture(t)
  assert.equal(f.controller.listArtifacts().state, 'missing')
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const old = published(f).pointer.generation
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const list = listArtifacts(f.options)
  assert.equal(list.state, 'ready')
  assert.equal(list.artifacts.find(item => item.name === old).referenced, false)
  assert.equal(list.artifacts.filter(item => item.referenced).length, 2)
  const pointer = published(f).pointerFile
  fs.writeFileSync(pointer, 'broken-json')
  const broken = f.controller.listArtifacts()
  assert.equal(broken.state, 'RT_CORRUPT')
  assert.ok(broken.artifacts.every(item => item.referenced === null))
})

test('cache diagnostics are bounded process-wide and expose no IDs, text or source references', t => {
  const f = fixture(t)
  assert.equal(f.controller.rebuild(f.source).ok, true)
  f.controller.search(f.source, 'orchard', f.visibility)
  const stats = rtIndexCacheStats()
  assert.ok(stats.bytes > 0 && stats.bytes <= stats.maxBytes)
  assert.equal(stats.maxBytes, 96 * 1024 * 1024)
  assert.ok(stats.size <= stats.maxEntries)
  assert.ok(!JSON.stringify(f.controller.diagnostics()).includes('mem-apple'))
  assert.ok(!JSON.stringify(f.controller.diagnostics()).includes('orchard'))
  clearRtIndexCaches()
  assert.equal(rtIndexCacheStats().size, 0)
})

test('empty library and empty query do not manufacture a source error or fake IDs', t => {
  const f = fixture(t, { entries: {} })
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const result = f.controller.search(f.source, '', { visibleIds: [] })
  assert.deepEqual(result.hits, [])
  assert.equal(result.corpus.size, 0)
  assert.equal(result.corpus.avgdl, 0)
  assert.equal(result.backend, 'rt')
  assert.equal(result.fallback, null)
})

test('bounded batches and sparse dictionary spans preserve all posting unions without caching whole postings', t => {
  const entries = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`mem-${i}`, entry(`common token${i} ` + Array.from({ length: 140 }, (_, j) => `word${i}x${j}`).join(' '))]))
  const f = fixture(t, { entries, segmentDocs: 3, maxBuildBytes: 128 * 1024 })
  assert.equal(f.controller.rebuild(f.source).segments, 7)
  const info = published(f)
  assert.equal(info.manifest.namespace, 'memory')
  assert.equal(info.manifest.libraryId, f.options.libraryId)
  const snapshot = openRtIndex(f.options, f.source)
  for (const segment of snapshot.segments) {
    assert.equal(segment.postings, undefined)
    assert.equal(segment.termMap, undefined)
    assert.ok(segment.terms.anchors.length < segment.terms.count)
  }
  const view = f.controller.createView(f.source, f.visibility)
  for (const query of [['common'], ['word0x0', 'word20x139'], ['token8', 'word3x128', 'absent'], ['zzz']]) {
    assert.deepEqual(view.score(query).hits, oracle(f.source, query, f.visibility.visibleIds).hits)
  }
  assert.deepEqual(view.candidates(['common']), Object.keys(entries))
  const before = rtIndexCacheStats().io
  assert.deepEqual(view.score(['word20x139']).hits.map(hit => hit.id), ['mem-20'])
  const after = rtIndexCacheStats().io
  assert.equal(after.admittedBytes, before.admittedBytes)
  assert.equal(after.postingBytes - before.postingBytes, POSTING_BYTES)
  assert.ok(rtIndexCacheStats().termBlocks.bytes <= 8 * 1024 * 1024)
})

test('source fallback tokenizes document-at-a-time and does not cache a second whole corpus', t => {
  let calls = 0
  const f = fixture(t, { mode: 'off', documentText: row => { calls++; return row.content } })
  const view = f.controller.createView(f.source, f.visibility)
  assert.deepEqual(view.score(['orchard']).hits.map(hit => hit.id), ['mem-apple'])
  assert.equal(calls, 2)
  view.score(['星'])
  assert.equal(calls, 4)
  assert.equal(rtIndexCacheStats().size, 0)
})

test('default body shards coalesce beyond 1MiB without changing scores, permissions or body spans', t => {
  const entries = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`mem-${i}`,
    entry('orchard '.repeat(3000) + `needle${i}`, { visibility: i % 3 === 0 ? 'secret' : 'shared' })]))
  const f = fixture(t, { entries })
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const { manifest } = published(f)
  assert.equal(manifest.segments.length, 1)
  const bodies = Object.entries(manifest.segments[0].files).filter(([name]) => name.startsWith('bodies/'))
  assert.equal(bodies.length, 1)
  assert.ok(bodies[0][1].size > 1024 * 1024 && bodies[0][1].size <= 16 * 1024 * 1024)
  const visibleIds = Object.keys(entries).filter(id => entries[id].visibility !== 'secret')
  const view = f.controller.createView(f.source, { visibleIds })
  for (const query of [['needle1'], ['needle0'], ['orchard'], ['needle59', 'needle31']]) {
    const expected = oracle(f.source, query, visibleIds)
    const actual = view.score(query)
    assert.deepEqual(actual.hits, expected.hits)
    assert.equal(actual.corpus.size, expected.corpus.size)
    assert.equal(actual.corpus.avgdl, expected.corpus.avgdl)
  }
  for (const id of ['mem-0', 'mem-31', 'mem-59']) {
    assert.equal(f.controller.readBody(f.source, id, f.visibility).body, entries[id].content)
  }
})

test('a competing publication during a long build wins without a stale build replacing it', t => {
  const f = fixture(t)
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const newer = truth({ 'mem-current': entry('quartz current') })
  let competed = false
  const builder = createRtIndex({ ...f.options, documentText: row => {
    if (!competed) {
      competed = true
      assert.equal(f.controller.rebuild(newer).ok, true)
    }
    return memoryDocumentText(row)
  } })
  assert.equal(builder.rebuild(f.source).code, 'RT_BUILD_STALE')
  assert.deepEqual(f.controller.search(newer, 'quartz', { visibleIds: ['mem-current'] }).hits.map(row => row.id), ['mem-current'])
  const { root } = indexLocation(f.options)
  assert.ok(!fs.readdirSync(root).some(name => name.startsWith('.build-')))
})

test('missing manifest origin and symbolic segment directories cannot authorize retention', t => {
  const f = fixture(t)
  assert.equal(f.controller.rebuild(f.source).ok, true)
  rewriteManifest(f, manifest => { delete manifest.namespace })
  const result = f.controller.search(f.source, 'orchard', f.visibility)
  assert.equal(result.fallback, 'RT_IDENTITY_MISMATCH')
  assert.deepEqual(result.hits.map(row => row.id), ['mem-apple'])
  assert.ok(f.controller.listArtifacts().artifacts.every(row => row.referenced === null))
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const { root } = indexLocation(f.options)
  const original = path.join(root, 'segments')
  const moved = path.join(root, 'segments-original')
  fs.renameSync(original, moved)
  fs.symlinkSync(moved, original, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(f.controller.listArtifacts().state, 'RT_UNSAFE_PATH')
  assert.ok(f.controller.listArtifacts().artifacts.every(row => row.referenced === null))
})

test('oversized declared cold working sets are refused before artifact allocation and serve actual source ids', t => {
  const f = fixture(t)
  assert.equal(f.controller.rebuild(f.source).ok, true)
  const before = rtIndexCacheStats().io.admittedBytes
  rewriteManifest(f, manifest => { manifest.segments[0].files['metadata.json'].size = 32 * 1024 * 1024 })
  const result = f.controller.search(f.source, 'orchard', f.visibility)
  assert.equal(result.fallback, 'RT_READ_LIMIT')
  assert.deepEqual(result.hits.map(hit => hit.id), ['mem-apple'])
  assert.equal(rtIndexCacheStats().io.admittedBytes, before)
})
