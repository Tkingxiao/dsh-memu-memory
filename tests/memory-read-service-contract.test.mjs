import test from 'node:test'
import assert from 'node:assert/strict'
import { createMemoryReadService } from '../lib/application/memory-read-service.js'

const exec = { agent: { session: { header: { id: 'session-1' } } } }
const binding = {
  libraryId: 'lib-a',
  scopeKey: 'scope-a',
  domain: 'coding',
  memoryContext: { characterId: 'alice' },
}

function fixture(overrides = {}) {
  const calls = []
  const indexes = {
    'lib-a': { entries: { 'mem-a': { title: 'A', content: 'alpha body', domain: 'coding', status: 'active' } } },
    'lib-b': { entries: { 'mem-b': { title: 'B', content: 'beta body', domain: 'coding', status: 'active' } } },
  }
  const globalIndex = {
    entries: {
      'gmem-coding': { title: 'Coding', content: 'coding body', domain: 'coding', status: 'active' },
      'gmem-general': { title: 'General', content: 'general body', domain: 'general', status: 'active' },
      'gmem-archived': { title: 'Archived', content: 'archived body', domain: 'coding', status: 'archived' },
      'gmem-hidden': { title: 'Hidden', content: 'hidden body', domain: 'coding', status: 'active', hidden: true },
      'gmem-foreign': { title: 'Foreign', content: 'foreign body', domain: 'coding', status: 'active', applies: false },
    },
  }
  const dependencies = {
    resolveLibrary: () => ({ libraryId: binding.libraryId, binding }),
    assertScopeEnabled: (...args) => calls.push(['assertScopeEnabled', ...args]),
    sessionIdOf: value => value.agent.session.header.id,
    memorySessionId: () => 'owner-1',
    bindingForSession: (_exec, value) => value,
    peekBinding: () => binding,
    domainOf: value => value?.domainOverride || value?.domain || 'general',
    memorySourcesFor: () => [
      { libraryId: 'lib-a', primary: true },
      { libraryId: 'lib-b', primary: false },
    ],
    domainIsolationEnabled: () => true,
    entryInDomainScope: () => true,
    isMemoryEligible: entry => entry.status !== 'archived',
    visibleToSession: entry => entry.hidden !== true,
    appliesToDomain: entry => entry.applies !== false,
    getSessionBinding: () => binding,
    getLibrary: id => ({ name: `Library ${id}` }),
    readPrivateIndex: id => indexes[id],
    readGlobalIndex: () => globalIndex,
    pageIndexSources: (request) => {
      calls.push(['pageIndexSources', request])
      const rows = []
      for (const source of request.sources) {
        for (const [id, entry] of Object.entries(source.index.entries)) {
          if (request.status && entry.status !== request.status) continue
          if (!request.filter(entry, source)) continue
          rows.push({ id, source, entry })
        }
      }
      const start = request.offset || 0
      const end = Number.isInteger(request.limit) ? start + request.limit : undefined
      return {
        total: rows.length,
        offset: start,
        snapshotRevision: request.snapshotRevision || 'snapshot-new',
        domains: ['coding'],
        counts: { coding: rows.length },
        summary: { total: rows.length },
        rows: rows.slice(start, end),
      }
    },
    effectiveVectorRoute: () => 'lexical',
    engineRoute: () => 'lexical',
    ...overrides,
  }
  return { calls, indexes, globalIndex, service: createMemoryReadService(dependencies) }
}

test('createMemoryReadService requires explicit use-case dependencies', () => {
  assert.throws(() => createMemoryReadService(), /requires resolveLibrary/)
})

test('privateList keeps cross-library pagination and DTO contract behind the application boundary', async () => {
  const { calls, indexes, service } = fixture()
  const result = await service.privateList({
    exec,
    preferIndex: true,
    limit: 1,
    offset: 1,
    snapshotRevision: 'snapshot-old',
    status: 'active',
    domain: 'coding',
    query: 'alpha',
    restricted: true,
  })
  const pageCall = calls.find(([name]) => name === 'pageIndexSources')[1]
  assert.equal(pageCall.sources.length, 2)
  assert.ok(pageCall.sources.every(source => source.scope === 'private'))
  assert.equal(pageCall.status, 'active')
  assert.equal(pageCall.domain, 'coding')
  assert.equal(pageCall.query, 'alpha')
  assert.equal(pageCall.snapshotRevision, 'snapshot-old')
  assert.equal(pageCall.viewKey, JSON.stringify([
    'privateList', 'owner-1', { characterId: 'alice' }, 'scope-a', true, 'coding', true,
  ]))
  assert.equal(result.libraryId, 'lib-a')
  assert.equal(result.total, 2)
  assert.equal(result.offset, 1)
  assert.equal(result.snapshotRevision, 'snapshot-old')
  assert.deepEqual(result.libraries, [
    { id: 'lib-a', name: 'Library lib-a' },
    { id: 'lib-b', name: 'Library lib-b' },
  ])
  assert.equal(result.files.length, 1)
  assert.equal(result.files[0].name, 'mem-b')
  assert.equal(result.files[0].libraryId, 'lib-b')
  assert.equal(result.files[0].libraryName, 'Library lib-b')
  result.files[0].entry.title = 'mutated outside'
  assert.equal(indexes['lib-b'].entries['mem-b'].title, 'B')
})

test('globalList preserves domain, visibility and clone isolation contracts', async () => {
  const { calls, globalIndex, service } = fixture({
    effectiveVectorRoute: () => 'managed-local',
    engineRoute: () => 'lexical',
  })
  const result = await service.globalList({
    exec,
    domain: 'coding',
    restricted: true,
    limit: 1,
    offset: 0,
    snapshotRevision: 'snapshot-old',
  })
  const pageCall = calls.find(([name]) => name === 'pageIndexSources')[1]
  assert.equal(pageCall.sources[0].scope, 'global')
  assert.equal(pageCall.limit, 1)
  assert.equal(pageCall.snapshotRevision, 'snapshot-old')
  assert.equal(pageCall.viewKey, JSON.stringify([
    'globalList', 'session-1', { characterId: 'alice' }, 'coding', 'coding', true,
  ]))
  assert.deepEqual(calls.find(([name]) => name === 'assertScopeEnabled').slice(1), [binding, { layer: 'global' }])
  assert.equal(result.domain, 'coding')
  assert.equal(result.total, 1)
  assert.deepEqual(result.files.map(file => file.name), ['gmem-coding'])
  assert.equal(result.files[0].description, 'Coding')
  assert.equal(result.files[0].content, 'coding body')
  assert.match(result.warning, /本地向量未激活/)
  result.files[0].entry.title = 'mutated outside'
  assert.equal(globalIndex.entries['gmem-coding'].title, 'Coding')
})
