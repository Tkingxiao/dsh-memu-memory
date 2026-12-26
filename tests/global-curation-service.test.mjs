import test from 'node:test'
import assert from 'node:assert/strict'
import {
  GLOBAL_CURATION_LIMITS,
  buildGlobalCurationActivationSpecs,
  createGlobalCurationService,
  normalizeGlobalCurationSessionIds,
  selectGlobalCurationSessionIds,
  validateGlobalCurationSessionIds,
} from '../lib/application/global-curation-service.js'

function serviceDeps(overrides = {}) {
  const watched = {
    readCalls: [],
    bindingWrites: [],
    condenseCalls: [],
    logs: [],
  }
  const deps = {
    readSessionMetadata: async () => new Map([
      ['s-1', {
        header: { id: 's-1', cwd: 'D:/project', createdAt: '2026-12-24T00:00:00.000Z' },
        live: true,
        title: '',
      }],
      ['s-2', {
        header: { id: 's-2', cwd: 'D:/project' },
        live: false,
        displayTitle: 'fallback title',
      }],
    ]),
    readSession: async (_query, id) => {
      watched.readCalls.push(id)
      return {
        header: { id, cwd: 'D:/project', createdAt: '2026-12-24T00:00:00.000Z' },
        events: [`event:${id}`],
      }
    },
    getSessionBinding: () => undefined,
    setSessionBinding: (id, patch) => watched.bindingWrites.push([id, patch]),
    globalCurationAllowed: () => true,
    effectiveScope: () => ({ useGlobal: true }),
    getWorkspacePolicy: () => ({ useGlobal: true }),
    isGoneSessionError: (message) => /not found/.test(String(message || '')),
    condenseEvents: (events, maxChars, options) => {
      watched.condenseCalls.push({ events, maxChars, options })
      return `transcript:${events[0]}`
    },
    effectiveAgentPreset: (header, events) => `${header.id || 'preset'}:${events.length}`,
    estimateTokens: () => 10,
    now: () => Date.UTC(2026, 11, 24, 12, 0, 0),
    ...overrides,
  }
  return { deps, watched }
}

test('session selection deduplicates, preserves accepted ids, and validates limits inside the async job', () => {
  assert.deepEqual(
    normalizeGlobalCurationSessionIds([' s-1 ', '', 's-2', 's-1', null, 42, '   ']),
    [' s-1 ', 's-2', 's-1'],
  )
  assert.deepEqual(selectGlobalCurationSessionIds(['s-1', 's-1', 's-2']), ['s-1', 's-2'])
  assert.throws(() => validateGlobalCurationSessionIds([]), /select at least one conversation/)
  assert.throws(
    () => validateGlobalCurationSessionIds(Array.from({ length: 11 }, (_, index) => `s-${index}`)),
    /at most 10 conversations per curation/,
  )
  assert.deepEqual(
    validateGlobalCurationSessionIds(['s-1', 's-2'], { maxSessions: 2 }),
    ['s-1', 's-2'],
  )
  assert.equal(GLOBAL_CURATION_LIMITS.maxTotalChars, 90_000)
})

test('activation specs preserve the flat/nested contract and the existing retry shape', () => {
  const parent = { id: 'parent' }
  const signal = new AbortController().signal
  const prompt = [{ type: 'text', text: 'prompt' }]
  const agentOptions = { provider: 'provider', model: 'model' }
  const flat = buildGlobalCurationActivationSpecs({
    parent, cwd: 'D:/project', prompt, agentOptions, signal, flat: true,
  })
  assert.equal(flat.primary.parent, parent)
  assert.deepEqual(flat.primary.prompt, prompt)
  assert.deepEqual(flat.primary.agentOptions, agentOptions)
  assert.equal(flat.primary.signal, signal)
  assert.equal(flat.primary.provider, 'spawn')
  assert.equal(flat.primary.label, 'dsh-memu-memory global curator')
  assert.equal(flat.primary.delivery, 'caller')
  assert.ok(!('request' in flat.primary))
  assert.equal(flat.fallback.request.parent, parent)
  assert.equal(flat.fallback.request.cwd, 'D:/project')
  assert.equal(flat.fallback.request.signal, undefined)
  assert.equal(flat.fallback.signal, signal)

  const nested = buildGlobalCurationActivationSpecs({ parent, prompt, flat: false })
  assert.equal(nested.primary.request.parent, parent)
  assert.ok(!('agentOptions' in nested.primary.request))
  assert.equal(nested.fallback.parent, parent)
})

test('prepareSources keeps metadata, authorization, skip behavior, and cumulative budgets', async () => {
  let estimated = 0
  const { deps, watched } = serviceDeps({
    readSessionMetadata: async () => new Map([
      ['gone', { header: { id: 'gone' }, title: 'Gone' }],
      ['dead', { header: { id: 'dead' }, title: 'Dead' }],
      ['bad', { header: { id: 'bad' }, title: 'Bad' }],
      ['s-1', {
        header: { id: 's-1', cwd: 'D:/project', createdAt: '2026-12-24T00:00:00.000Z' },
        live: true,
      }],
      ['s-2', { header: { id: 's-2', cwd: 'D:/project' }, displayTitle: 'Later' }],
    ]),
    getSessionBinding: (id) => id === 'gone' ? { sessionGone: true } : undefined,
    readSession: async (_query, id) => {
      watched.readCalls.push(id)
      if (id === 'dead') throw new Error(`session "${id}" not found`)
      if (id === 'bad') throw new Error('disk unavailable')
      return {
        header: { id, cwd: 'D:/project', createdAt: '2026-12-24T00:00:00.000Z' },
        events: [`event:${id}`],
      }
    },
    estimateTokens: (text) => {
      estimated += 1
      return watched.estimateFirst ? 30_000 : text.length
    },
  })
  watched.estimateFirst = true
  const service = createGlobalCurationService(deps)
  const result = await service.prepareSources({
    ids: ['gone', 'dead', 'bad', 's-1', 's-2'],
    sessionQuery: { marker: true },
    signal: new AbortController().signal,
    log: (line) => watched.logs.push(line),
  })
  assert.deepEqual(watched.readCalls, ['dead', 'bad', 's-1'])
  assert.deepEqual(watched.bindingWrites, [[
    'dead',
    {
      sessionGone: true,
      sessionGoneAt: '2026-12-24T12:00:00.000Z',
      sleepRetryAt: null,
      sleepAttempts: 0,
      sleepFrozenUntil: null,
      sleepFrozenAt: null,
      lastSleepError: 'session "dead" not found',
    },
  ]])
  assert.equal(watched.logs[0], 'skipping deleted session gone')
  assert.equal(watched.logs[1], 'skipping deleted session dead')
  assert.equal(watched.logs[2], 'skipping unreadable session bad: disk unavailable')
  assert.equal(watched.condenseCalls.length, 1)
  assert.equal(watched.condenseCalls[0].maxChars, 14_000)
  assert.deepEqual(watched.condenseCalls[0].options, { maxTokens: 30_000 })
  assert.equal(result.meta.get('s-1').live, true)
  assert.deepEqual(result.sessions, [{
    id: 's-1',
    title: '',
    createdAt: '2026-12-24T00:00:00.000Z',
    cwd: 'D:/project',
    agentPreset: 's-1:1',
    live: true,
    transcript: 'transcript:event:s-1',
  }])
  assert.equal(estimated, 1)
})

test('prepareSources rejects unauthorized scopes and reports unreadable or gone-only selections', async () => {
  const base = serviceDeps()
  assert.throws(() => createGlobalCurationService(), /requires readSession/)

  const integration = createGlobalCurationService({
    ...base.deps,
    globalCurationAllowed: () => false,
  })
  await assert.rejects(
    integration.prepareSources({ ids: ['s-1'], sessionQuery: {} }),
    /integration conversations cannot be global curation sources/,
  )

  const privateOnly = createGlobalCurationService({
    ...base.deps,
    getSessionBinding: () => ({ sessionId: 's-1' }),
    effectiveScope: () => ({ useGlobal: false }),
  })
  await assert.rejects(
    privateOnly.prepareSources({ ids: ['s-1'], sessionQuery: {} }),
    /global memory is disabled for this conversation/,
  )

  const folderDenied = createGlobalCurationService({
    ...base.deps,
    getWorkspacePolicy: () => ({ useGlobal: false }),
  })
  await assert.rejects(
    folderDenied.prepareSources({ ids: ['s-1'], sessionQuery: {} }),
    /global memory is disabled for this workspace folder/,
  )

  const unreadable = createGlobalCurationService({
    ...base.deps,
    getSessionBinding: () => undefined,
    readSession: async () => { throw new Error('disk unavailable') },
  })
  await assert.rejects(
    unreadable.prepareSources({ ids: ['s-1'], sessionQuery: {} }),
    /no readable sessions to curate: disk unavailable/,
  )

  const goneOnly = createGlobalCurationService({
    ...base.deps,
    getSessionBinding: () => ({ sessionGone: true }),
  })
  await assert.rejects(
    goneOnly.prepareSources({ ids: ['s-1'], sessionQuery: {} }),
    /selected conversations are no longer available/,
  )
})
