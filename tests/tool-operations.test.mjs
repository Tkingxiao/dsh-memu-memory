import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-tool-operations-'))
process.env.DSH_MEMU_HOME = home

const { createToolOperations } = await import('../lib/application/tools/operations.js')

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

function importSpecifiers(source) {
  const patterns = [
    /(?:^|\n)\s*import\s+(?:[^;'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /(?:^|\n)\s*export\s+(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\})\s+from\s*['"]([^'"]+)['"]/g,
    /\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  const specifiers = new Set()
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) specifiers.add(match[1])
  }
  return [...specifiers]
}

test('tools.js stays a thin adapter with no direct state, memory, graph or lexicon imports', () => {
  const source = fs.readFileSync(path.join(ROOT, 'lib', 'tools.js'), 'utf8')
  const specifiers = importSpecifiers(source)
  for (const banned of ['./state.js', './memory.js', './graph.js', './lexicon-scope.js', 'fs', 'node:fs']) {
    assert.equal(specifiers.includes(banned), false, `lib/tools.js must not import ${banned}`)
  }
  assert.ok(specifiers.includes('./application/tools/runtime.js'), 'lib/tools.js must use the application tool operations runtime')
  for (const call of [
    'readPrivateIndex', 'readGlobalIndex', 'loadPrivateIndex', 'loadGlobalIndex', 'getSettings',
    'listLibraries', 'getLibrary', 'storageHealth', 'syncActivity', 'effectiveScope',
    'privateRemember', 'privateRecall', 'privateList', 'privateUpdate', 'privateArchive',
    'privateFeedback', 'globalRecall', 'linkEntries', 'linkNamedEntity', 'updateRelationship',
    'mergeEntities', 'lexiconSearch', 'lexiconSources',
  ]) {
    assert.doesNotMatch(source, new RegExp(`\\b${call}\\s*\\(`), `lib/tools.js must not call ${call} directly`)
  }
  assert.ok(source.includes('Resolve 今天/明天/下周 to the absolute date'), 'salient_date anchor must stay in source')
  assert.ok(source.includes('never send a bare MM-DD for a one-off'), 'salient_date one-off anchor must stay in source')
})

test('the pure tool operations factory has no direct backend imports', () => {
  const source = fs.readFileSync(path.join(ROOT, 'lib', 'application', 'tools', 'operations.js'), 'utf8')
  assert.deepEqual(importSpecifiers(source), [], 'tools/operations.js must receive all dependencies from the runtime assembly')
})

test('createToolOperations validates overrides', () => {
  assert.throws(() => createToolOperations(null), /dependency override object/)
  assert.throws(() => createToolOperations([]), /dependency override object/)
})

test('lexicon propose keeps effectiveScope and assertLibraryAccess ordering before upsert', async () => {
  const events = []
  let input = null
  const operations = createToolOperations({
    peekBinding: () => ({ libraryId: 'lib-1', memoryContext: { characterId: 'c1' } }),
    effectiveScope: () => { events.push('effectiveScope'); return { useLibrary: true } },
    getLibrary: (id) => { events.push('getLibrary'); return { id } },
    assertLibraryAccess: () => { events.push('assertLibraryAccess') },
    domainOf: () => 'rp',
    lexiconApi: async () => ({
      upsertLexiconTerm: async (payload) => {
        events.push('upsertLexiconTerm')
        input = payload
        return { term: { term: payload.term }, created: true }
      },
    }),
  })
  const result = await operations.proposeLexicon({}, { term: '糖刀', kind: 'slang', meaning: '又甜又扎人。' })
  assert.equal(result.status, 'created')
  assert.equal(result.termLabel, '糖刀')
  assert.deepEqual(events, ['effectiveScope', 'getLibrary', 'assertLibraryAccess', 'upsertLexiconTerm'])
  assert.equal(input.libraryId, 'lib-1')
  assert.equal(input.domain, 'rp')
  assert.deepEqual(input.context, { characterId: 'c1' })
  assert.equal(input.source, 'model-proposal')
})

test('lexicon propose refuses disabled scope and unauthorized libraries before loading the lexicon', async () => {
  let lexiconLoaded = false
  const disabled = createToolOperations({
    peekBinding: () => ({ libraryId: 'lib-1' }),
    effectiveScope: () => ({ useLibrary: false }),
    getLibrary: () => { throw new Error('must not be called') },
    assertLibraryAccess: () => { throw new Error('must not be called') },
    lexiconApi: async () => { lexiconLoaded = true; throw new Error('lexicon must stay lazy') },
  })
  assert.deepEqual(await disabled.proposeLexicon({}, { term: 'x' }), { status: 'library-disabled' })
  assert.equal(lexiconLoaded, false)

  const forbidden = createToolOperations({
    peekBinding: () => ({ libraryId: 'lib-1' }),
    effectiveScope: () => ({ useLibrary: true }),
    getLibrary: (id) => ({ id }),
    assertLibraryAccess: () => { throw new Error('managed') },
    lexiconApi: async () => { lexiconLoaded = true; throw new Error('lexicon must stay lazy') },
  })
  assert.deepEqual(await forbidden.proposeLexicon({}, { term: 'x' }), { status: 'forbidden' })
  assert.equal(lexiconLoaded, false)
})

test('archivePrivate awaits the batch backend and keeps partial reference failures', async () => {
  let batchCall = null
  const operations = createToolOperations({
    sessionIdOf: () => 'session-1',
    peekBinding: () => ({ libraryId: 'lib-1' }),
    resolveShortMemoryRef: (_sessionId, value) => {
      if (value === 'bad') throw Object.assign(new Error('unknown memory reference'), { code: 'MEMORY_NOT_FOUND' })
      return null
    },
    privateArchiveMany: async (args) => {
      batchCall = args
      return { archived: args.ids, alreadyArchived: [], failed: [] }
    },
  })
  const outcome = await operations.archivePrivate({ exec: {}, ids: ['mem-ok', 'bad'] })
  assert.equal(outcome.batch, true)
  assert.deepEqual(batchCall.ids, ['mem-ok'])
  assert.deepEqual(outcome.result.archived, ['mem-ok'])
  assert.deepEqual(outcome.result.failed, [{ id: 'bad', error: 'unknown memory reference' }])
})

test('updatePrivate delegates permission-aware targets and mapped fields', async () => {
  let received = null
  const operations = createToolOperations({
    sessionIdOf: () => 'session-1',
    peekBinding: () => ({ libraryId: 'lib-1' }),
    resolveShortMemoryRef: () => null,
    privateUpdate: async (args) => { received = args; return { id: args.id, entry: { title: 't', layer: 'long_term', status: 'active' } } },
  })
  await operations.updatePrivate({ exec: {}, id: 'mem-1', fields: { title: 'new title', emotion: undefined } })
  assert.equal(received.id, 'mem-1')
  assert.equal(received.title, 'new title')
  assert.equal(Object.hasOwn(received, 'emotion'), true)
})
