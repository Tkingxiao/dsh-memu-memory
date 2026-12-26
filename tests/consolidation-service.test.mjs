import test from 'node:test'
import assert from 'node:assert/strict'
import {
  agentOptionsFromConfig,
  createConsolidationFork,
  inheritedAgentOptions,
  liveAgentOptions,
} from '../lib/application/consolidation-service.js'
import { createConsolidationAgent, loadForkSeedBuilder } from '../lib/host/index.js'

test('consolidation route helpers preserve request options and maxTokens precedence', () => {
  assert.deepEqual(agentOptionsFromConfig({
    provider: ' provider ', model: ' model ', reasoningEffort: 'high', maxTokens: 4096,
  }), { provider: 'provider', model: 'model', reasoningEffort: 'high', maxTokens: 4096 })
  assert.equal(agentOptionsFromConfig({ provider: '', model: 'model' }), null)
  const live = liveAgentOptions({
    options: { provider: 'provider', model: 'model', maxTokens: 2048 },
    session: { requestHeader: () => ({ config: { provider: 'provider', model: 'model', maxTokens: 8192 } }) },
  })
  assert.deepEqual(live, { provider: 'provider', model: 'model', maxTokens: 2048 })
})

test('inherited route prefers live agent, then public resume, then persisted request header', async () => {
  const events = [{ type: 'request/header', data: { header: { config: { provider: 'saved', model: 'saved-model' } } } }]
  const live = { options: { provider: 'live', model: 'live-model' } }
  const ctxWith = (agents) => ({ get: name => name === 'agents' ? agents : null })
  assert.deepEqual(await inheritedAgentOptions(ctxWith({ get: () => live }), 's', events),
    { provider: 'live', model: 'live-model' })
  assert.deepEqual(await inheritedAgentOptions(ctxWith({
    get: () => null,
    resume: async () => ({ agent: { options: { provider: 'resumed', model: 'resumed-model' } } }),
  }), 's', events), { provider: 'resumed', model: 'resumed-model' })
  assert.deepEqual(await inheritedAgentOptions(ctxWith({ get: () => null }), 's', events),
    { provider: 'saved', model: 'saved-model' })
})

test('createConsolidationFork passes parent/child identities and seed builder through host adapter', async () => {
  const calls = []
  const agents = {
    async create(spec) {
      calls.push(spec)
      return { dispose: async () => {} }
    },
  }
  const ctx = { get: name => name === 'agents' ? agents : null }
  const seedEvents = [{ type: 'user/message', seq: 0 }, { type: 'assistant/message', seq: 1 }]
  const buildForkSeed = (events, lastSeq) => ({ seeded: true, events, lastSeq })
  const result = await createConsolidationFork(ctx, {
    agents,
    parentSessionId: 'parent-session',
    childId: 'child-session',
    cwd: 'C:\\workspace',
    parentPresetId: 'coding',
    seedEvents,
    buildForkSeed,
    createAgent: createConsolidationAgent,
    agentOptions: { provider: 'mock', model: 'mock-model' },
    signal: new AbortController().signal,
  })
  assert.equal(result.ok, true)
  assert.equal(result.derivedFork, false)
  assert.equal(result.forkPresetLease?.ok, false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 'child-session')
  assert.equal(calls[0].meta.parentSession, 'parent-session')
  assert.equal(calls[0].meta.origin, 'subagent')
  assert.equal(calls[0].meta.agentPreset, 'coding')
  assert.equal(calls[0].seed.seeded, true)
  assert.equal(calls[0].inheritedEventCount, seedEvents.length)
  assert.deepEqual(calls[0].agentOptions, { provider: 'mock', model: 'mock-model' })
})

test('createConsolidationFork releases a derived preset when creation fails', async () => {
  let disposed = 0
  const registry = {
    definitions: new Map([['coding', { config: { plugins: [{ name: '@deepseek-ai/dsh-persona', config: {} }] } }]]),
    register: async () => async () => { disposed += 1 },
  }
  const agents = { create: async () => { throw new Error('host rejected seed') } }
  const ctx = { get: name => name === 'agentPresets' ? registry : name === 'agents' ? agents : null }
  const result = await createConsolidationFork(ctx, {
    agents,
    parentSessionId: 'parent-session',
    childId: 'child-session',
    cwd: 'C:\\workspace',
    parentPresetId: 'coding',
    seedEvents: [{ type: 'user/message', seq: 0 }],
    buildForkSeed: events => ({ events, lastSeq: 0 }),
    createAgent: createConsolidationAgent,
    agentOptions: { provider: 'mock', model: 'mock-model' },
  })
  assert.equal(result.ok, false)
  assert.equal(result.derivedFork, true)
  assert.equal(result.forkPresetLease, null)
  assert.equal(disposed, 1)
  assert.match(String(result.error?.message), /host rejected seed/)
})

test('host fork seed capability is exposed through the host adapter group', async () => {
  assert.equal(typeof await loadForkSeedBuilder(), 'function')
})
