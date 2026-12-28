import test from 'node:test'
import assert from 'node:assert/strict'
import * as host from '../lib/host/index.js'
import * as legacyHostCompat from '../lib/host-compat.js'
import {
  discoverLlmModels,
  getLlmService,
  hasLlmAdapterRegistration,
  hasLlmModelDiscovery,
  hasProviderRegistration,
  listHostProviderModels,
  listHostProviders,
  lookupLlmModelInfo,
  probeHostProviderModels,
} from '../lib/host/llm.js'
import {
  hasPreExecuteGuard,
  hasToolGuard,
  registerPreExecuteGuard,
  registerToolGuard,
} from '../lib/host/tool-guards.js'
import { listHostModelOptions } from '../lib/fork-model.js'

const {
  cancelAgent,
  createConsolidationAgent,
  hasToolDefinitionLookup,
  hasToolRegistrationLookup,
  readHostSessionSnapshot,
  readObservationEvents,
  resolveToolDefinition,
} = host

const SEED_EVENTS = [
  { type: 'user/message', seq: 0 },
  { type: 'assistant/message', seq: 1 },
]

function buildSeed(events, lastSeq) {
  return { seeded: true, events, lastSeq }
}

// ---------------------------------------------------------------- 0.4.x

function createV4Host({ createFromDataError = null } = {}) {
  const rec = { sessionDataCreated: [], createFromDataCalls: [], agentsCreateCalls: [], closedData: 0, startProbes: 0 }
  const sessionData = {
    async create(sessionId, meta, options) {
      rec.sessionDataCreated.push({ sessionId, meta, options })
      return {
        header: { id: sessionId, ...meta },
        async close() { rec.closedData += 1 },
      }
    },
  }
  const agents = {
    // Private registry hook: a public-signature based adapter must never probe it.
    get start() {
      rec.startProbes += 1
      return () => { throw new Error('registry start is not called directly by this adapter test') }
    },
    async create(spec) {
      rec.agentsCreateCalls.push(spec)
      if (spec?.meta?.isSeeded || spec?.seed || spec?.inheritedEventCount) {
        const error = new Error('ctx.agents.create() starts an empty Session. Use ctx.agents.createFromData() to import or fork history.')
        error.code = 'AGENT_INVALID_OPTIONS'
        throw error
      }
      return { kind: 'unseeded-agent', sessionId: spec.sessionId }
    },
    // New protocol arity: `options` is defaulted, so Function.length is 1.
    async createFromData(data, options = {}) {
      rec.createFromDataCalls.push({ data, options })
      if (createFromDataError) {
        // The host owns the data on entry and closes the writer when startup fails.
        await data.close()
        throw createFromDataError
      }
      return { kind: 'seeded-agent', sessionId: data.header.id }
    },
  }
  return {
    rec,
    ctx: {
      get(name) {
        if (name === 'agents') return agents
        if (name === 'sessionData') return sessionData
        return null
      },
    },
  }
}

test('0.4.x host: seeded forks use sessionData.create + agents.createFromData and close on failure', async () => {
  const hostV4 = createV4Host()
  const created = await createConsolidationAgent(hostV4.ctx, {
    agents: hostV4.ctx.get('agents'),
    sessionId: 'fork-v4',
    meta: { cwd: 'D:/project' },
    seedEvents: SEED_EVENTS,
    buildForkSeed: buildSeed,
  })
  assert.deepEqual(created, { kind: 'seeded-agent', sessionId: 'fork-v4' })
  assert.equal(hostV4.rec.agentsCreateCalls.length, 0, 'seeded fork must not call agents.create')
  assert.equal(hostV4.rec.sessionDataCreated.length, 1)
  assert.equal(hostV4.rec.sessionDataCreated[0].meta.isSeeded, true)
  assert.equal(hostV4.rec.sessionDataCreated[0].options.inheritedEventCount, 2)
  assert.deepEqual(hostV4.rec.sessionDataCreated[0].options.seed, buildSeed(SEED_EVENTS, 1))
  assert.equal(hostV4.rec.createFromDataCalls.length, 1)
  assert.equal('mode' in hostV4.rec.createFromDataCalls[0].options, false)
  assert.equal(hostV4.rec.startProbes, 0, 'public-signature detection never probes the private start hook')

  const hostError = new Error('createFromData-boom')
  const failing = createV4Host({ createFromDataError: hostError })
  await assert.rejects(
    () => createConsolidationAgent(failing.ctx, {
      agents: failing.ctx.get('agents'),
      sessionId: 'fork-v4-close',
      meta: { cwd: 'D:/project' },
      seedEvents: SEED_EVENTS,
      buildForkSeed: buildSeed,
    }),
    error => error === hostError,
  )
  assert.equal(failing.rec.closedData, 1, 'host closes the writer once and the adapter does not double-close')
})

test('0.4.x host: unseeded entity review calls agents.create without isSeeded', async () => {
  const hostV4 = createV4Host()
  const created = await createConsolidationAgent(hostV4.ctx, {
    agents: hostV4.ctx.get('agents'),
    sessionId: 'review-v4',
    meta: { cwd: 'D:/project', origin: 'subagent', isSeeded: true },
  })
  assert.deepEqual(created, { kind: 'unseeded-agent', sessionId: 'review-v4' })
  assert.equal(hostV4.rec.agentsCreateCalls.length, 1)
  assert.equal(Object.hasOwn(hostV4.rec.agentsCreateCalls[0].meta, 'isSeeded'), false)
  assert.equal(hostV4.rec.sessionDataCreated.length, 0)
  assert.equal(hostV4.rec.createFromDataCalls.length, 0)
})

// ---------------------------------------------------------------- 0.3.x

test('0.3.x host: seeded forks fall back to agents.create with seed, inheritedEventCount and isSeeded', async () => {
  const calls = []
  const agents = {
    async create(spec) {
      calls.push(spec)
      return { kind: 'legacy-seeded-agent', sessionId: spec.sessionId }
    },
  }
  const ctx = { get: () => null }
  const created = await createConsolidationAgent(ctx, {
    agents,
    sessionId: 'fork-v3',
    meta: { cwd: 'D:/project', origin: 'subagent' },
    seedEvents: SEED_EVENTS,
    buildForkSeed: buildSeed,
  })
  assert.deepEqual(created, { kind: 'legacy-seeded-agent', sessionId: 'fork-v3' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].meta.isSeeded, true)
  assert.equal(calls[0].inheritedEventCount, 2)
  assert.deepEqual(calls[0].seed, buildSeed(SEED_EVENTS, 1))
})

test('0.3.x host: seeded createFromData keeps the required create mode', async () => {
  const calls = []
  const ctx = {
    get(name) {
      if (name !== 'sessionData') return null
      return {
        async create(sessionId, meta, options) {
          return { header: { id: sessionId, ...meta }, options }
        },
      }
    },
  }
  const agents = {
    async createFromData(data, options) {
      calls.push({ data, options })
      return { kind: 'seeded-agent', sessionId: data.header.id }
    },
  }
  const created = await createConsolidationAgent(ctx, {
    agents,
    sessionId: 'fork-v3-data',
    meta: { cwd: 'D:/project' },
    seedEvents: SEED_EVENTS,
    buildForkSeed: buildSeed,
  })
  assert.deepEqual(created, { kind: 'seeded-agent', sessionId: 'fork-v3-data' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.mode, 'create')
})

test('createFromData with an inconclusive public arity falls back to the create mode', async () => {
  const hostV4 = createV4Host()
  const calls = []
  // `(...args)` reports Function.length 0, so the generation is undecidable.
  const agents = {
    async createFromData(...args) {
      const [data, options] = args
      calls.push({ data, options })
      return { kind: 'seeded-agent', sessionId: data.header.id }
    },
  }
  assert.equal(agents.createFromData.length, 0)
  await createConsolidationAgent(hostV4.ctx, {
    agents,
    sessionId: 'fork-arity-unknown',
    meta: { cwd: 'D:/project' },
    seedEvents: SEED_EVENTS,
    buildForkSeed: buildSeed,
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.mode, 'create', 'undecidable arity keeps the legacy create-mode shape')
})

// ---------------------------------------------------------------- 0.2.x

test('0.2.x host: observeSession-only snapshots read events fallback and cursor batches', async () => {
  let disposed = 0
  const events = [
    { seq: 0, type: 'user/message' },
    { seq: 1, type: 'assistant/message' },
  ]
  const query = {
    async observeSession(sessionId, options) {
      assert.equal(sessionId, 'legacy-session')
      assert.equal(options.projectionMode, 'none')
      return {
        header: { id: sessionId, cwd: 'D:/legacy' },
        inheritedEventCount: 1,
        events,
        [Symbol.dispose]() { disposed += 1 },
      }
    },
  }
  const snapshot = await readHostSessionSnapshot(query, 'legacy-session')
  assert.deepEqual(snapshot, {
    events,
    header: { id: 'legacy-session', cwd: 'D:/legacy' },
    inheritedEventCount: 1,
  })
  assert.equal(disposed, 1, 'the observation lease is released')

  assert.deepEqual(await readObservationEvents({ events }), events, 'events-only observations remain supported')
  const cursorEvents = [{ seq: 0 }, { seq: 1 }, { seq: 2 }]
  const read = await readObservationEvents({
    cursor: 2,
    events: [],
    data: {
      async readEvents(from, end) {
        assert.deepEqual([from, end], [0, 3])
        return cursorEvents
      },
    },
  })
  assert.deepEqual(read, cursorEvents)
})

test('0.2.x host: tool registry supports get()-only and getRegistration()-only shapes', () => {
  const getOnly = {
    get(name, scope) {
      return name === 'memu_read' ? { name, scope, via: 'get' } : undefined
    },
  }
  assert.equal(hasToolRegistrationLookup(getOnly), false)
  assert.equal(hasToolDefinitionLookup(getOnly), true)
  assert.deepEqual(resolveToolDefinition(getOnly, 'memu_read', 'parent'), { name: 'memu_read', scope: 'parent', via: 'get' })
  assert.equal(resolveToolDefinition(getOnly, 'memu_missing', 'parent'), undefined)

  const registrationOnly = {
    get() {
      throw new Error('root projection only exposes run_code')
    },
    getRegistration(name, scope) {
      return name === 'memu_write' ? { name, scope, via: 'getRegistration' } : undefined
    },
  }
  assert.equal(hasToolRegistrationLookup(registrationOnly), true)
  assert.equal(hasToolDefinitionLookup(registrationOnly), true)
  assert.deepEqual(resolveToolDefinition(registrationOnly, 'memu_write', 'parent'), { name: 'memu_write', scope: 'parent', via: 'getRegistration' })
  assert.equal(resolveToolDefinition(registrationOnly, 'memu_missing', 'parent'), undefined)

  const both = {
    get: () => ({ via: 'get' }),
    getRegistration: () => ({ via: 'getRegistration' }),
  }
  assert.equal(resolveToolDefinition(both, 'memu_read').via, 'getRegistration', 'registration lookup wins over root get()')
})

// ---------------------------------------------------------------- LLM adapters

test('llm host adapters degrade when the service or methods are missing or throw', async () => {
  assert.equal(getLlmService(null), null)
  assert.equal(getLlmService({}), null)
  assert.equal(getLlmService({ get() { throw new Error('service unavailable') } }), null)
  const service = { resolveModelInfo: async (provider, model) => ({ provider, id: model }) }
  assert.equal(getLlmService({ get: name => name === 'llm' ? service : undefined }), service)
  assert.equal(getLlmService({ llm: service }), service)

  assert.equal(await lookupLlmModelInfo({}, 'prov', 'model'), null)
  assert.equal(await lookupLlmModelInfo({ get: () => ({}) }, 'prov', 'model'), null)
  assert.equal(await lookupLlmModelInfo({ get: () => ({ resolveModelInfo() { throw new Error('boom') } }) }, 'prov', 'model'), null)
  assert.equal(await lookupLlmModelInfo({ get: () => service }, '', 'model'), null)
  assert.deepEqual(await lookupLlmModelInfo({ get: () => service }, 'prov', 'model'), { provider: 'prov', id: 'model' })

  assert.deepEqual(await listHostProviders(null), [])
  assert.deepEqual(await listHostProviders({}), [])
  assert.deepEqual(await listHostProviders({ listProviders() { throw new Error('boom') } }), [])
  assert.deepEqual(await listHostProviders({ listProviders: async () => [{ id: 'prov' }] }), [{ id: 'prov' }])
  assert.deepEqual(await listHostProviders({ listProviders: async () => 'not-an-array' }), [])

  assert.deepEqual(await listHostProviderModels({}, 'prov'), [])
  assert.deepEqual(await listHostProviderModels({ listModels() { throw new Error('boom') } }, 'prov'), [])
  assert.deepEqual(await listHostProviderModels({ listModels: async () => [{ id: 'm1' }] }, 'prov'), [{ id: 'm1' }])
  assert.deepEqual(await listHostProviderModels({ listModels: async () => [{ id: 'm1' }] }, ''), [])

  assert.equal(await probeHostProviderModels({}, 'prov'), null)
  await assert.rejects(() => probeHostProviderModels({ listModels: async () => { throw new Error('route dead') } }, 'prov'), /route dead/)

  assert.equal(await discoverLlmModels({}, 'llm-pi-ai', {}), null)
  assert.deepEqual(await discoverLlmModels({ discoverModels: async () => [{ id: 'm9' }] }, 'llm-pi-ai', {}), [{ id: 'm9' }])

  assert.equal(hasLlmAdapterRegistration({}), false)
  assert.equal(hasLlmAdapterRegistration({ registerAdapter() {} }), true)
  assert.equal(hasLlmModelDiscovery({ discoverModels() {} }), true)
  assert.equal(hasProviderRegistration({}), false)
  assert.equal(hasProviderRegistration({ register() {} }), true)
})

test('fork-model listHostModelOptions returns catalog entries through the llm host adapters', async () => {
  const llm = {
    listProviders: async () => [{ id: 'prov-a', name: 'Provider A' }, 'prov-b', { name: 'missing-id' }],
    listModels: async (providerId) => {
      if (providerId === 'prov-a') return [{ id: 'm1', name: 'Model One' }, { id: 'm2' }]
      throw new Error('route went away')
    },
    registerAdapter() {},
    discoverModels: async () => [],
  }
  const ctx = { get: name => name === 'llm' ? llm : undefined }
  const options = await listHostModelOptions(ctx, { loadPiAi: async () => ({ PiAiAdapter: class {} }) })
  assert.deepEqual(options, {
    providers: [
      { id: 'prov-a', name: 'Provider A', models: [{ id: 'm1', name: 'Model One' }, { id: 'm2' }] },
      { id: 'prov-b', models: [] },
    ],
    customAvailable: true,
    discoveryAvailable: true,
  })

  const missing = await listHostModelOptions({}, { loadPiAi: async () => { throw new Error('missing') } })
  assert.deepEqual(missing, { providers: [], customAvailable: false, discoveryAvailable: false })
})

// ---------------------------------------------------------------- tool guards

test('tool guard adapters wrap pre-execute and tools.guard registration', () => {
  const calls = []
  let disposed = 0
  const ctx = {
    on(name, handler) {
      calls.push(['on', name, typeof handler])
      return () => { disposed += 1 }
    },
    tools: {
      guard(handler) {
        calls.push(['guard', typeof handler])
        return () => { disposed += 1 }
      },
    },
  }
  assert.equal(hasPreExecuteGuard(ctx), true)
  assert.equal(hasToolGuard(ctx), true)
  const pre = registerPreExecuteGuard(ctx, () => {})
  const guard = registerToolGuard(ctx, () => {})
  assert.equal(typeof pre, 'function')
  assert.equal(typeof guard, 'function')
  assert.deepEqual(calls, [['on', 'tools/pre-execute', 'function'], ['guard', 'function']])
  pre()
  guard()
  assert.equal(disposed, 2)

  assert.equal(hasPreExecuteGuard({}), false)
  assert.equal(hasToolGuard({}), false)
  assert.equal(registerPreExecuteGuard({}, () => {}), null)
  assert.equal(registerToolGuard({}, () => {}), null)
  assert.equal(registerPreExecuteGuard({ on: () => undefined }, () => {}), null, 'non-function disposers degrade to null')
})

test('legacy host-compat barrel re-exports the new host adapters', () => {
  for (const name of [
    'getLlmService',
    'lookupLlmModelInfo',
    'listHostProviders',
    'listHostProviderModels',
    'registerPreExecuteGuard',
    'registerToolGuard',
  ]) {
    assert.equal(typeof host[name], 'function', 'lib/host/index.js:' + name)
    assert.equal(legacyHostCompat[name], host[name], 'lib/host-compat.js:' + name)
  }
})

test('live Agent cancellation uses agent.cancel on modern hosts and reports legacy fallback', () => {
  const calls = []
  const agent = {
    cancel(cause) {
      calls.push(cause)
    },
  }
  assert.equal(cancelAgent(agent, 'retired'), true)
  assert.deepEqual(calls, [{ kind: 'hook', reason: 'retired' }])
  assert.equal(cancelAgent({ agent }, 'wrapped'), true)
  assert.deepEqual(calls[1], { kind: 'hook', reason: 'wrapped' })
  assert.equal(cancelAgent({}, 'legacy'), false, 'legacy hosts keep their AbortController fallback')
})
