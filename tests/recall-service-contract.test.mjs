import test from 'node:test'
import assert from 'node:assert/strict'
import { createRecallService } from '../lib/application/recall-service.js'
import { memoryRef } from '../lib/paths.js'

const exec = { agent: { session: { header: { id: 'session-1' } } } }
const baseBinding = {
  libraryId: 'lib-a',
  scopeKey: 'scope-a',
  domain: 'coding',
  domainOverride: 'coding',
  useLibrary: true,
  useGlobal: true,
  sceneTime: null,
  mood: null,
  scopeGeneration: 3,
}

function entry(overrides = {}) {
  return {
    title: 'Alpha',
    content: 'alpha deployment notes',
    domain: 'coding',
    status: 'active',
    visibility: 'shared',
    disclosure: 'can_tell',
    layer: 'long_term',
    confidence: 0.9,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...overrides,
  }
}

function fixture({ binding = baseBinding, libraries = null, privateIndexes = null, globalIndex = null, sources = null, settings = {}, retrievalErrors = null, loadLexiconRecall = null } = {}) {
  const calls = {
    warnings: [],
    recallErrors: [],
    access: [],
    stats: [],
    records: [],
    sources: [],
    reads: [],
    localRecall: 0,
  }
  const resolvedBinding = binding
  const resolvedLibraries = libraries || {
    'lib-a': { id: 'lib-a', scopeKey: 'scope-a' },
    'lib-b': { id: 'lib-b', scopeKey: 'scope-b' },
  }
  const privateIndexesByLibrary = privateIndexes || {
    'lib-a': {
      entries: {
        mem_alpha: entry(),
        mem_context: entry({ title: 'Other context', content: 'alpha other context', visibleTo: ['session-2'] }),
      },
    },
    'lib-b': {
      entries: {
        mem_foreign: entry({ title: 'Foreign library', content: 'alpha foreign library' }),
      },
    },
  }
  const globalEntries = globalIndex || {
    entries: {
      gmem_good: entry({ title: 'Good', content: 'alpha good' }),
      gmem_hidden: entry({ title: 'Hidden', content: 'alpha hidden', hidden: true }),
      gmem_general: entry({ title: 'General', content: 'alpha general', domain: 'general' }),
      gmem_never: entry({ title: 'Never', content: 'alpha never', disclosure: 'never_say' }),
      gmem_ask: entry({ title: 'Ask', content: 'alpha ask', disclosure: 'only_if_asked' }),
    },
  }
  const resolvedSettings = {
    privateTopK: 5,
    globalTopK: 5,
    relevanceThreshold: 0,
    explicitConfidenceGate: false,
    confidenceThreshold: 0.4,
    vectorSource: 'local',
    rerankMode: 'bounded',
    rerankCandidateK: 12,
    explicitOneHopExpansion: false,
    ...settings,
  }

  function isMemoryEligible(value, { automatic = false, allowFaded = false, allowHistorical = false } = {}) {
    if (!value) return false
    if (['archived', 'suppressed', 'expired', 'pending_review'].includes(value.status)) return false
    if (value.status === 'superseded' && !allowHistorical) return false
    if (value.status === 'faded' && (automatic || !allowFaded)) return false
    if (automatic && value.visibility === 'secret') return false
    if (automatic && value.disclosure === 'never_say') return false
    return true
  }
  function visibleToSession(value, sessionId) {
    if (!value || value.hidden) return false
    if (Array.isArray(value.visibleTo) && !value.visibleTo.includes(sessionId)) return false
    return true
  }
  function isDisclosureEligible(value, { automatic = false, asked = false } = {}) {
    if (!automatic) return true
    if (value?.disclosure === 'never_say') return false
    if (value?.disclosure === 'only_if_asked') return asked === true
    return true
  }
  function appliesToDomain(value, target) {
    const domain = target?.domainOverride || target?.domain || 'general'
    return value?.domain === 'universal' || value?.domain === domain
  }
  function localRecall(index, query, filter, options = {}) {
    calls.localRecall += 1
    const matched = Object.entries(index?.entries || {})
      .filter(([name, value]) => !filter || filter({ name, entry: value }))
      .slice(0, Number(options.topK) || undefined)
      .map(([name, value]) => ({ name, description: value.title || '', content: '', entry: value, lexical: 1, lexicalCoverage: 1, score: 1 }))
    return {
      files: matched,
      segments: [],
      resources: [],
      raw: null,
      parseWarning: null,
      ...(retrievalErrors ? { errors: retrievalErrors.slice() } : {}),
    }
  }

  const deps = {
    peekBinding: () => resolvedBinding,
    assertScopeEnabled: (value, options = {}) => {
      if (value?.disabled) throw new Error('private memory is turned off for this conversation')
      if (options.layer === 'global' && value?.globalDisabled) throw new Error('global memory is turned off for this conversation')
    },
    getLibrary: id => resolvedLibraries[id] || null,
    assertLibraryEnabled: library => {
      if (library?.disabled) throw new Error('private memory is disabled for this folder')
    },
    getSettings: () => resolvedSettings,
    recallThreshold: (override, purpose, settings) => {
      if (override !== undefined) return override
      return settings.relevanceThreshold
    },
    domainOf: value => value?.domainOverride || value?.domain || 'general',
    memorySourcesFor: (value, domain, settings) => {
      calls.sources.push({ binding: value, domain, settings })
      return sources ? sources(value, domain, settings) : [{ libraryId: value.libraryId, primary: true }]
    },
    readPrivateIndex: libraryId => {
      calls.reads.push(libraryId)
      return privateIndexesByLibrary[libraryId] || { entries: {} }
    },
    readGlobalIndex: () => globalEntries,
    loadKnownEntityInfo: async () => ({ names: [], groups: [] }),
    focusQueryText: value => String(value || '').trim(),
    dominanceQuery: value => String(value || '').trim(),
    effectiveVectorRoute: () => 'lexical',
    memorySessionId: value => value?.sessionId || 'session-1',
    bindingForSession: (_exec, value) => value,
    detectSpeakerQuery: () => null,
    domainScopedIndex: (index, { domain }) => ({
      ...index,
      entries: Object.fromEntries(Object.entries(index?.entries || {})
        .filter(([, value]) => value.domain === 'universal' || value.domain === domain)),
    }),
    localRecall,
    crossLibraryEligible: (value, gate) => isMemoryEligible(value, { automatic: gate.automatic, allowHistorical: gate.historical, allowFaded: gate.allowFaded })
      && visibleToSession(value, gate.sessionId, gate.binding)
      && isDisclosureEligible(value, { automatic: gate.automatic, asked: gate.disclosureAsked }),
    managedRecall: async () => { throw new Error('managed recall must not run on the lexical route') },
    managedVectorIntent: () => ({ managed: false, route: 'lexical', state: null, error: null }),
    recallCrossLibrary: async () => { throw new Error('cross-library recall must not run for a single source') },
    setRecallError: (sessionId, message) => calls.recallErrors.push([sessionId, message]),
    enrichFiles: (result, index) => ({
      files: (result?.files || []).map(file => ({
        ...file,
        entry: index?.entries?.[file.name] || file.entry || null,
        strength: 1,
        createdAtIdentity: index?.entries?.[file.name]?.createdAt || null,
      })),
      segments: [],
      resources: [],
      raw: null,
      parseWarning: null,
    }),
    indexCreatedSpan: () => ({ first: '2026-12-01T00:00:00.000Z', last: '2026-12-20T00:00:00.000Z' }),
    observedFile: file => file,
    moodDecay: () => ({ valence: 0, emotion: null, arousal: 0, dominance: 0 }),
    emotionActive: () => false,
    isMemoryEligible,
    visibleToSession,
    isDisclosureEligible,
    privateWeighted: (enriched, max, context = {}) => {
      const files = (enriched.files || [])
        .filter(file => !context.canRead || context.canRead(file.entry))
        .slice(0, max)
        .map(file => ({ ...file, score: 1, retrieval: 1 }))
      return {
        files,
        groups: [],
        refs: [],
        trace: { counts: {}, rerank: { ms: 0 }, latency: {} },
        dedup: { collapsed: [], clusterCount: 0 },
      }
    },
    record: event => calls.records.push(event),
    attachmentRefs: () => [],
    recallRelations: () => [],
    recentRefMap: (refs, scope) => new Map((refs || [])
      .filter(ref => ref?.scope === scope && ref.id && ref.revision)
      .map(ref => [JSON.stringify([ref.scope, ref.libraryId ?? null, ref.id]), ref])),
    groupConflictCandidates: (files, _indexes, { scope }) => (files || []).map(file => {
      const ref = memoryRef({ scope, libraryId: scope === 'global' ? null : file.libraryId ?? resolvedBinding?.libraryId ?? null, id: file.name, entry: file.entry })
      const key = JSON.stringify([scope, file.libraryId ?? null, [file.name]])
      const revision = `revision:${file.name}`
      const grouped = { ...file, ref: { ...ref, groupKey: key, groupRevision: revision }, groupKey: key, groupRevision: revision }
      return {
        key,
        files: [grouped],
        refs: [grouped.ref],
        conflict: false,
        complete: true,
        truncated: false,
        candidateRows: 1,
        score: file.score || 0,
        retrieval: file.retrieval || 0,
      }
    }),
    groupWasSeen: () => false,
    decayStrength: () => 1,
    touchAccessMany: value => calls.access.push(value),
    bumpStats: (...args) => calls.stats.push(args),
    appliesToDomain,
    indexReadRevision: () => 'revision-1',
    gateCacheSuffix: () => 'gate',
    cutWeakScores: files => files.slice(),
    recallPercentile: () => 0,
    mmrPool: (items, max) => items.slice(0, Number(max) || items.length),
    mmrSelect: (items, max) => ({ chosen: items.slice(0, Number(max) || items.length), skipped: [] }),
    scopeGenerationOf: value => value?.scopeGeneration ?? 1,
    warn: message => calls.warnings.push(message),
    retrieve: async () => { throw new Error('default retrieve must not run on the lexical route') },
    loadLexiconRecall: loadLexiconRecall || (async () => () => ({ lexicon: [], errors: [] })),
    derivedIndexRevisions: new WeakMap(),
    TOPIC_SUMMARY_QUERY_RE: /summary/,
    HYBRID_CANDIDATE_MAX: 40,
    AUTOMATIC_EVIDENCE_FLOOR: 0.3,
    DATE_MATCH_FACTOR: 1.35,
    RETRIEVAL_FLOOR: 0,
    SOFT_FADE_MIN_RELEVANCE: 0.25,
  }
  return { deps, calls, service: createRecallService(deps), resolvedSettings, privateIndexesByLibrary, globalEntries }
}

test('createRecallService requires explicit use-case dependencies', () => {
  assert.throws(() => createRecallService(), /requires peekBinding/)
  assert.throws(() => createRecallService({}), /requires peekBinding/)
  const { deps } = fixture()
  delete deps.derivedIndexRevisions
  assert.throws(() => createRecallService(deps), /requires derivedIndexRevisions WeakMap/)
})

test('privateRecall returns concrete ids and keeps single-source/context boundaries', async () => {
  const { service, calls } = fixture()
  const result = await service.privateRecall({ exec, query: 'alpha', topK: 5, relevanceThreshold: 0 })

  assert.deepEqual(result.files.map(file => file.name), ['mem_alpha'])
  assert.equal(result.files[0].ref.id, 'mem_alpha')
  assert.equal(result.abstained, false)
  assert.equal(calls.sources.length, 1)
  assert.equal(calls.sources[0].binding, baseBinding)
  assert.equal(calls.sources[0].domain, 'coding')
  assert.equal(new Set(calls.reads).size, 1)
  assert.equal(calls.reads.includes('lib-a'), true)
  assert.equal(calls.reads.includes('lib-b'), false)
  assert.deepEqual(calls.access, [{ libraryId: 'lib-a', ids: ['mem_alpha'] }])

  const other = await service.privateRecall({ exec: { ...exec, sessionId: 'session-2' }, query: 'alpha', topK: 5, relevanceThreshold: 0 })
  assert.deepEqual(other.files.map(file => file.name), ['mem_alpha', 'mem_context'])
})

test('privateRecall rejects disabled scopes before touching the index', async () => {
  const disabled = fixture({ binding: { ...baseBinding, disabled: true } })
  await assert.rejects(
    () => disabled.service.privateRecall({ exec, query: 'alpha' }),
    /private memory is turned off/,
  )
  assert.equal(disabled.calls.localRecall, 0)

  const unbound = fixture({ binding: null })
  await assert.rejects(
    () => unbound.service.privateRecall({ exec, query: 'alpha' }),
    /no bound session/,
  )
  assert.equal(unbound.calls.localRecall, 0)

  const folderDisabled = fixture({
    binding: null,
    libraries: { 'lib-a': { id: 'lib-a', scopeKey: 'scope-a', disabled: true } },
  })
  await assert.rejects(
    () => folderDisabled.service.privateRecall({ exec, query: 'alpha', libraryId: 'lib-a' }),
    /private memory is disabled for this folder/,
  )
  assert.equal(folderDisabled.calls.localRecall, 0)
})

test('globalRecall applies domain, visibility and disclosure boundaries per purpose', async () => {
  const { service, calls } = fixture()
  const automatic = await service.globalRecall({ exec, query: 'alpha', purpose: 'automatic', topK: 5, relevanceThreshold: 0 })
  assert.deepEqual(automatic.files.map(file => file.name), ['gmem_good'])
  assert.deepEqual(calls.access, [])

  const explicit = await service.globalRecall({ exec, query: 'alpha', purpose: 'explicit', topK: 5, relevanceThreshold: 0 })
  assert.deepEqual(explicit.files.map(file => file.name).sort(), ['gmem_ask', 'gmem_good', 'gmem_never'])
  assert.deepEqual(calls.access, [{ scope: 'global', ids: explicit.files.map(file => file.name) }])
})

test('privateRecall fails open while recording persistent retrieval and lexicon signals', async () => {
  const { service, calls } = fixture({
    retrievalErrors: ['RT_REVISION_MISMATCH', 'RT_ENGINE_DOWN'],
    loadLexiconRecall: async () => { throw new Error('lexicon scope down') },
  })
  const result = await service.privateRecall({ exec, query: 'alpha', topK: 5, relevanceThreshold: 0 })

  assert.deepEqual(result.files.map(file => file.name), ['mem_alpha'])
  assert.deepEqual(result.lexicon, [])
  assert.deepEqual(result.lexiconErrors, ['lexicon unavailable: lexicon scope down'])
  assert.deepEqual(calls.recallErrors, [
    ['session-1', 'RT_ENGINE_DOWN'],
    ['session-1', 'lexicon unavailable: lexicon scope down'],
  ])
  assert.equal(calls.warnings.length, 1)
  assert.match(calls.warnings[0], /lexicon recall degraded \(fail-open\)/)
})
