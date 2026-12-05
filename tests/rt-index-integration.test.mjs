import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rt-integration-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
process.env.DSH_MEMU_RT_MIN_ENTRIES = '1'
process.env.DSH_MEMU_RT_INDEX = 'on'
const state = await import('../lib/state.js')
const paths = await import('../lib/paths.js')
const memory = await import('../lib/memory.js')
const { buildCorpus, bm25, tokenize } = await import('../lib/text-retrieval.js')
const service = await import('../lib/rt-index-service.js')
const warnings = []
paths.setWarnSink(message => warnings.push(message))
state.updateSettings({ memoryBackend: 'agent', autoLinkMode: 'off', relevanceThreshold: 0 })
test.after(async () => {
  await service.closeRtIndexService()
  state.flushState()
  fs.rmSync(home, { recursive: true, force: true })
})
let serial = 0
function fixture(extra = {}) {
  const cwd = path.join(home, 'workspace-' + serial++)
  const library = state.createLibrary({ name: 'rt integration', cwd })
  const sessionId = 'rt-session-' + serial
  state.ensureSession(sessionId, { cwd, libraryId: library.id })
  state.setSessionBinding(sessionId, { memoryContext: { characterId: 'alice' } })
  const at = new Date().toISOString()
  const entry = (title, content, additions = {}) => ({ title, content, status: 'active', layer: 'long_term', strength: 1,
    visibility: 'shared', createdAt: at, updatedAt: at, ...additions })
  const entries = {
    'mem-rt-harbor': entry('harbor deployment', 'harbor release uses blue quartz validation and operator checklist'),
    'mem-rt-citrus': entry('citrus recipe', 'sweet citrus salad uses fresh cucumber and garden herbs'),
    'mem-rt-secret': entry('harbor secret', 'private hidden harbor', { visibility: 'secret' }),
    'mem-rt-bob': entry('harbor other character', 'hidden bob harbor', { context: { characterId: 'bob' } }),
    'mem-rt-date': entry('telescope appointment', 'the observatory appointment is reserved', { absolute_date: '2026-12-04' }),
    ...extra,
  }
  state.savePrivateIndex(library.id, { version: 1, entries })
  assert.equal(service.rebuildRt(library.id).ok, true)
  const exec = { agent: { session: { header: { id: sessionId } } } }
  return { library, sessionId, exec }
}
const ids = result => result.files.map(file => file.name)
const recall = (fixture, query = 'harbor') => memory.privateRecall({ exec: fixture.exec, query, purpose: 'automatic', topK: 5, relevanceThreshold: 0 })

test('published postings preserve actual recalled ids, ranking, dates and private eligibility', async () => {
  const f = fixture()
  const index = state.readPrivateIndex(f.library.id)
  assert.equal(service.rtSource(index), service.rtSource(index), 'stable admitted source must not invalidate a warm query view')
  process.env.DSH_MEMU_RT_INDEX = 'off'
  const source = await recall(f)
  process.env.DSH_MEMU_RT_INDEX = 'on'
  const indexed = await recall(f)
  assert.deepEqual(ids(indexed), ids(source))
  assert.deepEqual(ids(indexed), ['mem-rt-harbor'])
  assert.equal(indexed.files[0].lexical, source.files[0].lexical)
  const date = await recall(f, '2026-12-04')
  assert.ok(ids(date).includes('mem-rt-date'))
  state.setSessionBinding(f.sessionId, { memoryContext: { characterId: 'bob' } })
  assert.ok(ids(await recall(f)).includes('mem-rt-bob'))
})

test('large source fallback streams query statistics with exact BM25, date and shadow parity', async () => {
  const extra = {}
  const at = new Date().toISOString()
  for (let i = 0; i < 2050; i++) extra['mem-stream-' + i] = {
    title: 'background record ' + i, content: 'ordinary archive filler ' + i + (i % 31 ? ' 花园约定' : ' 星光计划'),
    status: 'active', layer: 'long_term', visibility: 'shared', createdAt: at, updatedAt: at,
  }
  const f = fixture(extra)
  const index = state.readPrivateIndex(f.library.id)
  const documents = Object.entries(index.entries).filter(([id]) => !['mem-rt-secret', 'mem-rt-bob'].includes(id))
    .map(([id, entry]) => ({ id, title: entry.title, content: entry.content }))
  const corpus = buildCorpus(documents)
  const expected = bm25(tokenize('harbor quartz'), corpus.docs.get('mem-rt-harbor'), corpus)
  const initialCache = memory.lexicalCacheStats().bytes
  const snapshots = []
  try {
    for (const mode of ['off', 'shadow', 'on']) {
      process.env.DSH_MEMU_RT_INDEX = mode
      const text = await recall(f, 'harbor quartz')
      assert.deepEqual(ids(text), ['mem-rt-harbor'])
      assert.equal(text.files[0].lexical, expected, `${mode} must retain the independent source BM25 formula`)
      assert.ok(!text.errors?.some(error => error.includes('MISMATCH')))
      const date = await recall(f, 'harbor quartz 2026-12-04')
      assert.ok(ids(date).includes('mem-rt-date'))
      snapshots.push(date.files.map(file => [file.name, file.lexical, file.lexicalEvidence]))
    }
    assert.deepEqual(snapshots[0], snapshots[1])
    assert.deepEqual(snapshots[0], snapshots[2])
    assert.equal(memory.lexicalCacheStats().bytes, initialCache, 'large oracle does not retain a second whole corpus')
  } finally { process.env.DSH_MEMU_RT_INDEX = 'on' }
})

test('deletion and same-size corruption of rt files fall back with ids and visible diagnostic', async () => {
  const f = fixture()
  await recall(f)
  const root = service.indexLocation({ directory: service.rtDirectory(), libraryId: f.library.id }).root
  const pointer = JSON.parse(fs.readFileSync(path.join(root, 'current.json'), 'utf8'))
  const manifest = JSON.parse(fs.readFileSync(path.join(root, pointer.generation, 'manifest.json'), 'utf8'))
  const postings = path.join(root, 'segments', manifest.segments[0].id, 'postings.bin')
  const bytes = fs.readFileSync(postings)
  bytes[bytes.length - 1] ^= 1
  fs.writeFileSync(postings, bytes)
  const corrupt = await recall(f)
  assert.ok(ids(corrupt).includes('mem-rt-harbor'))
  assert.ok(corrupt.errors?.some(error => error.includes('RT_')))
  assert.match(state.getSessionBinding(f.sessionId).lastRecallError, /RT_/)
  assert.ok(warnings.some(message => message.includes('derived recall')))
  // This path was resolved under this test's own newly-created home.
  assert.ok(root.startsWith(path.resolve(home) + path.sep))
  fs.rmSync(root, { recursive: true, force: true })
  assert.ok(ids(await recall(f)).includes('mem-rt-harbor'))
})

test('committed writes update postings and exact body reads without reusing stale views', async () => {
  const f = fixture()
  await recall(f)
  state.updatePrivateIndex(f.library.id, index => {
    index.entries['mem-rt-harbor'].content = 'A violet observatory prism is recorded. Unicode: \u{1F31F}.'
    index.entries['mem-rt-harbor'].title = 'violet prism'
    delete index.entries['mem-rt-citrus']
  })
  const updated = await recall(f, 'violet prism')
  assert.ok(ids(updated).includes('mem-rt-harbor'))
  assert.ok(!ids(await recall(f, 'citrus')).includes('mem-rt-citrus'))
  const body = memory.readMemoryByRef({ exec: f.exec, id: 'mem-rt-harbor', limitChars: 8000 })
  assert.equal(body.body, 'A violet observatory prism is recorded. Unicode: \u{1F31F}.')
})

test('shadow mode keeps source results and records score/order comparison', async () => {
  const f = fixture()
  const before = service.rtServiceDiagnostics()
  process.env.DSH_MEMU_RT_INDEX = 'shadow'
  assert.deepEqual(ids(await recall(f)), ['mem-rt-harbor'])
  const after = service.rtServiceDiagnostics()
  assert.equal(after.shadowQueries, before.shadowQueries + 1)
  assert.equal(after.shadowMismatches, before.shadowMismatches)
  const body = memory.readMemoryByRef({ exec: f.exec, id: 'mem-rt-harbor', limitChars: 8000 })
  assert.equal(body.body, state.readPrivateIndex(f.library.id).entries['mem-rt-harbor'].content)
  assert.equal(service.rtServiceDiagnostics().shadowBodies, before.shadowBodies + 1)
  process.env.DSH_MEMU_RT_INDEX = 'on'
})

test('missing derived files rebuild in an isolated worker after source fallback', async () => {
  const f = fixture()
  const root = service.indexLocation({ directory: service.rtDirectory(), libraryId: f.library.id }).root
  assert.ok(root.startsWith(path.resolve(home) + path.sep))
  fs.rmSync(root, { recursive: true, force: true })
  const before = service.rtServiceDiagnostics().builds
  assert.deepEqual(ids(await recall(f)), ['mem-rt-harbor'])
  const deadline = Date.now() + 20000
  while (Date.now() < deadline && !fs.existsSync(path.join(root, 'current.json'))) {
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  assert.ok(fs.existsSync(path.join(root, 'current.json')), 'background rebuild published a pointer')
  while (Date.now() < deadline && service.rtServiceDiagnostics().builds <= before) {
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  assert.ok(service.rtServiceDiagnostics().builds > before)
  assert.deepEqual(ids(await recall(f)), ['mem-rt-harbor'])
})

test('a shadow-only body mismatch returns canonical text and reports a numeric diagnostic', () => {
  const f = fixture()
  process.env.DSH_MEMU_RT_INDEX = 'shadow'
  const index = state.readPrivateIndex(f.library.id)
  const context = service.getRtQueryView({ index, libraryId: f.library.id, cacheKey: 'shadow-body-audit', isVisible: () => true })
  const original = context.controller.readBody
  const before = service.rtServiceDiagnostics()
  context.controller.readBody = () => ({ body: 'incorrect derived-only text', backend: 'rt', fallback: null })
  try {
    assert.equal(memory.readMemoryByRef({ exec: f.exec, id: 'mem-rt-harbor' }).body, index.entries['mem-rt-harbor'].content)
    assert.equal(service.rtServiceDiagnostics().shadowBodyMismatches, before.shadowBodyMismatches + 1)
    assert.ok(warnings.some(message => message.includes('RT_SHADOW_BODY_MISMATCH')))
  } finally {
    context.controller.readBody = original
    process.env.DSH_MEMU_RT_INDEX = 'on'
  }
})

test('a derived hook failure cannot turn a committed authoritative write into failure', () => {
  const f = fixture()
  const off = state.onIndexCommit(() => { throw new Error('derived sidecar unavailable') })
  try {
    state.updatePrivateIndex(f.library.id, index => { index.entries['mem-rt-harbor'].title = 'safe committed title' })
    assert.equal(state.readPrivateIndex(f.library.id).entries['mem-rt-harbor'].title, 'safe committed title')
  } finally { off() }
})

for (const mode of ['shadow', 'on']) test('delta compaction queues and completes a full background rebuild in ' + mode, async () => {
  const f = fixture()
  process.env.DSH_MEMU_RT_INDEX = mode
  try {
    await recall(f)
    const before = service.rtServiceDiagnostics()
    for (let i = 0; i < 9; i++) state.updatePrivateIndex(f.library.id, index => {
      index.entries['mem-rt-harbor'].content = 'harbor compaction evidence quartz revision ' + i
    })
    assert.ok(service.rtServiceDiagnostics().queuedRebuilds > before.queuedRebuilds)
    const deadline = Date.now() + 20000
    while (Date.now() < deadline && (service.rtServiceDiagnostics().pending || service.rtServiceDiagnostics().active)) await new Promise(resolve => setTimeout(resolve, 30))
    const after = service.rtServiceDiagnostics()
    assert.ok(after.builds > before.builds, JSON.stringify(after))
    assert.ok(after.startedBuilds > before.startedBuilds)
    assert.equal(after.lastRebuildError, null)
    assert.ok(Date.parse(after.lastRebuildAt))
    assert.deepEqual(ids(await recall(f, 'compaction quartz')), ['mem-rt-harbor'])
    const root = service.indexLocation({ directory: service.rtDirectory(), libraryId: f.library.id }).root
    const pointer = JSON.parse(fs.readFileSync(path.join(root, 'current.json'), 'utf8'))
    const manifest = JSON.parse(fs.readFileSync(path.join(root, pointer.generation, 'manifest.json'), 'utf8'))
    assert.equal(manifest.segments.filter(segment => segment.kind === 'delta').length, 0)
    assert.equal(manifest.source.revision, service.rtSource(state.readPrivateIndex(f.library.id)).revision)
  } finally { process.env.DSH_MEMU_RT_INDEX = 'on' }
})

test('failed background builds expose their outcome and retain a new request during cooldown', async () => {
  const f = fixture()
  const root = service.indexLocation({ directory: service.rtDirectory(), libraryId: f.library.id }).root
  assert.ok(root.startsWith(path.resolve(home) + path.sep))
  fs.rmSync(root, { recursive: true, force: true })
  fs.writeFileSync(root, 'blocked derived directory')
  const before = service.rtServiceDiagnostics()
  try {
    assert.deepEqual(ids(await recall(f)), ['mem-rt-harbor'])
    const deadline = Date.now() + 20000
    while (Date.now() < deadline && (service.rtServiceDiagnostics().failedBuilds <= before.failedBuilds || service.rtServiceDiagnostics().active)) await new Promise(resolve => setTimeout(resolve, 30))
    const failed = service.rtServiceDiagnostics()
    assert.ok(failed.failedBuilds > before.failedBuilds, JSON.stringify(failed))
    assert.ok(failed.startedBuilds > before.startedBuilds)
    assert.ok(failed.lastRebuildError)
    assert.ok(Date.parse(failed.lastRebuildAt))
    fs.rmSync(root)
    const index = state.readPrivateIndex(f.library.id)
    assert.equal(service.getRtQueryView({ index, libraryId: f.library.id, cacheKey: 'retry-after-build-failure', isVisible: () => true }).view, null)
    assert.ok(service.rtServiceDiagnostics().pending > 0, 'cooldown delays the request instead of discarding it')
  } finally { await service.closeRtIndexService() }
})
