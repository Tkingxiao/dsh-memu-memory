import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRecallPolicy, classifyQueryType, fusionWeightsFor } from '../lib/recall-policy.js'

test('classifyQueryType separates byId, exact symbol, negation and semantic queries', () => {
  assert.equal(classifyQueryType({ query: 'mem-abc123' }), 'by_id')
  assert.equal(classifyQueryType({ query: 'v2.6.1 怎么回滚' }), 'exact_symbol')
  assert.equal(classifyQueryType({ query: 'ERR_TIMEOUT 是什么' }), 'exact_symbol')
  assert.equal(classifyQueryType({ query: '不要开启自动更新' }), 'negation_constraint')
  assert.equal(classifyQueryType({ query: '现在最新的部署窗口是哪天' }), 'stale_fact_override')
  assert.equal(classifyQueryType({ query: '我们上次聊了什么' }), 'semantic')
  assert.equal(classifyQueryType({ query: '小明和小红是什么关系' }), 'multihop')
})

test('adaptive policy skips vector for byId, exact symbols and negation constraints', () => {
  const settings = { adaptiveVectorPolicy: true }
  for (const query of ['mem-abc123', 'v2.6.1 报错', '不要开启自动更新']) {
    const policy = buildRecallPolicy({ query, purpose: 'explicit', settings })
    assert.equal(policy.useVector, false, query)
    assert.equal(policy.vectorCandidateK, 0, query)
    assert.ok(policy.timeoutMs <= 100, query)
  }
})

test('semantic queries keep vector on with explicit vs automatic budgets', () => {
  const settings = { adaptiveVectorPolicy: true, vectorCandidateK: 24, rerankCandidateK: 40, vectorQueryTimeoutMs: 1200, automaticVectorTimeoutMs: 400 }
  const explicit = buildRecallPolicy({ query: '我们上次聊了什么', purpose: 'explicit', settings })
  assert.equal(explicit.useVector, true)
  assert.equal(explicit.vectorCandidateK, 24)
  assert.equal(explicit.rerankCandidateK, 40)
  assert.equal(explicit.timeoutMs, 1200)
  const automatic = buildRecallPolicy({ query: '我们上次聊了什么', purpose: 'automatic', settings })
  assert.equal(automatic.useVector, true)
  assert.equal(automatic.vectorCandidateK, 12)
  assert.equal(automatic.rerankCandidateK, 12)
  assert.equal(automatic.timeoutMs, 400)
})

test('adaptiveVectorPolicy=false falls back to fixed vector policy', () => {
  const settings = { adaptiveVectorPolicy: false, vectorQueryTimeoutMs: 1200, automaticVectorTimeoutMs: 400 }
  const policy = buildRecallPolicy({ query: 'mem-abc123', purpose: 'explicit', settings })
  assert.equal(policy.useVector, true)
  assert.equal(policy.timeoutMs, 1200)
})

test('fusionWeightsFor routes structured queries without changing general 1:1 RRF', () => {
  assert.deepEqual(fusionWeightsFor({ type: 'semantic', intent: 'general' }), { lexical: 1, semantic: 1 })
  assert.deepEqual(fusionWeightsFor({ type: 'stale_fact_override', intent: 'general' }), { lexical: 1.2, semantic: 0.9 })
  assert.deepEqual(fusionWeightsFor({ type: 'semantic', intent: 'conflict' }), { lexical: 1.2, semantic: 0.9 })
  assert.deepEqual(fusionWeightsFor({ type: 'multihop', intent: 'entity' }), { lexical: 1.0, semantic: 1.15 })
})

test('policy output is deterministic and carries a normalized cache key', () => {
  const a = buildRecallPolicy({ query: '部署 窗口', purpose: 'explicit', settings: {}, profile: 'bge' })
  const b = buildRecallPolicy({ query: '部署 窗口', purpose: 'explicit', settings: {}, profile: 'bge' })
  assert.deepEqual(a, b)
  assert.ok(a.cacheKey.includes('bge'))
  const lexical = buildRecallPolicy({ query: '部署 窗口', purpose: 'explicit', settings: { adaptiveVectorPolicy: false } })
  assert.equal(lexical.type, 'semantic')
})
