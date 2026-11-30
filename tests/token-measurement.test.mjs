import test from 'node:test'
import assert from 'node:assert/strict'
import { createTurnTokenLedger, createDomainOutputFactors, tokenRatioBucket, requestTokenUsage } from '../lib/token-measurement.js'
import { estTokens } from '../lib/budget.js'

test('one turn reserves first-step, guide and mid-turn against one allowance', () => {
  const ledger = createTurnTokenLedger()
  assert.equal(ledger.reserve('s', 1, 'first', '中'.repeat(80), 100), true)
  assert.equal(ledger.reserve('s', 1, 'guide', '中'.repeat(15), 100), true)
  assert.equal(ledger.reserve('s', 1, 'mid', '提示卡', 100), true)
  assert.equal(ledger.reserve('s', 1, 'over', '完整提示卡', 100), false)
  assert.equal(ledger.snapshot('s', 1, 100).estimated, 98)
  assert.equal(ledger.reserve('s', 1, 'first', '中'.repeat(80), 100), true, 'same proposal is idempotent')
  assert.equal(ledger.room('s', 1, 100), 2)
  assert.equal(ledger.room('s', 2, 100), 100, 'new human turn has a fresh allowance')
})

test('rollback releases only unadmitted proposals; same-turn retry retains accepted cost', () => {
  const ledger = createTurnTokenLedger()
  ledger.reserve('s', 1, 'accepted', '中'.repeat(70), 100)
  ledger.admit('s', 1, 'accepted')
  ledger.reserve('s', 1, 'unsent', '中'.repeat(20), 100)
  ledger.finish('s', 1)
  assert.equal(ledger.room('s', 1, 100), 30)
  ledger.release('s', 1, 'accepted')
  assert.equal(ledger.room('s', 1, 100), 30)
  assert.equal(ledger.reserve('s', 1, 'retry', '中'.repeat(31), 100), false)
  assert.equal(ledger.reserve('s', 1, 'retry', '中'.repeat(30), 100), true)
  ledger.clear('s')
  assert.equal(ledger.room('s', 1, 100), 100)
})

test('bounded ledger fails conservatively at message cap and evicts old turn/session metadata', () => {
  const ledger = createTurnTokenLedger({ maxSessions: 2, maxTurns: 2, maxMessages: 2 })
  for (const id of ['one', 'two']) assert.equal(ledger.reserve('s', 1, id, 'abc', 100), true)
  assert.equal(ledger.reserve('s', 1, 'three', 'abc', 100), false)
  ledger.reserve('s', 2, 'x', 'abc', 100)
  ledger.reserve('s', 3, 'x', 'abc', 100)
  assert.equal(ledger.snapshot('s', 1, 100).messages, 0)
  ledger.reserve('t', 1, 'x', 'abc', 100)
  ledger.reserve('u', 1, 'x', 'abc', 100)
  assert.equal(ledger.snapshot('s', 3, 100).messages, 0)
})

test('CJK ratio buckets retain existing estimates and never invent actual calibration', () => {
  const ledger = createTurnTokenLedger()
  const samples = ['plain latin words', '中国 words 中国 words', '全都是中文']
  assert.deepEqual(samples.map(tokenRatioBucket), ['latin', 'mixed', 'cjk'])
  samples.forEach((text, i) => ledger.reserve('s', 1, String(i), text, 1000))
  const metrics = ledger.snapshot('s', 1, 1000)
  assert.equal(metrics.estimated, samples.reduce((sum, text) => sum + estTokens(text), 0))
  assert.equal(metrics.memoryActual, null)
  assert.equal(metrics.calibrationFactor, null)
  assert.equal(metrics.calibration, 'unverified')
  assert.ok(Object.values(metrics.ratioBuckets).every(row => row.actual === null && row.status === 'unverified'))
  assert.ok(!JSON.stringify(metrics).includes(samples[0]), 'no original text retained')
})

test('public request usage stays whole-request, preserves unknowns, deduplicates and rejects guessed fields', () => {
  const ledger = createTurnTokenLedger()
  const event = { type: 'assistant/message', seq: 2, data: { turn: 1, requestId: 'r', usage: { inputTokens: 90, outputTokens: 20 } } }
  assert.equal(ledger.observeUsage('s', 1, event), true)
  assert.equal(ledger.observeUsage('s', 1, { ...event, seq: 3 }), false)
  let metrics = ledger.snapshot('s', 1, 1000)
  assert.equal(metrics.requestUsage.last.promptTokens, null, 'missing cache counters are not made zero')
  assert.equal(metrics.requestUsage.last.inputTokens, 90)
  assert.equal(metrics.requestUsage.last.cacheReadTokens, null)
  assert.equal(metrics.memoryActual, null)
  assert.equal(ledger.observeUsage('s', 1, { type: 'assistant/message', data: { usage: { prompt_tokens: 999 } } }), false)
  assert.equal(ledger.observeUsage('s', 1, { type: 'usage', data: { usage: { inputTokens: 999 } } }), false)
  assert.equal(requestTokenUsage({ type: 'assistant/message', data: { usage: { inputTokens: -1, outputTokens: NaN } } }), null)
  const known = { type: 'assistant/message', data: { usage: { inputTokens: 90, cacheReadTokens: 10, cacheWriteTokens: 5, outputTokens: 20, reasoningTokens: 8 } } }
  assert.equal(requestTokenUsage(known).promptTokens, 105)
  const exact = { type: 'assistant/message', data: { usage: { totalTokens: 140, outputTokens: 20 } } }
  assert.equal(requestTokenUsage(exact).promptTokens, 120)
  metrics = ledger.snapshot('s', 1, 1000)
  assert.equal(metrics.calibration, 'unverified')
})

test('worker factors cold-start at 3, isolate domains, clamp 2..4 and slide after 16 windows', () => {
  const factors = createDomainOutputFactors()
  assert.equal(factors.snapshot('rp').factor, 3)
  assert.equal(factors.observe('rp', 100, 0), true)
  assert.equal(factors.snapshot('rp').factor, 2)
  assert.equal(factors.snapshot('coding').factor, 3)
  factors.observe('coding', 100, 10000)
  assert.equal(factors.snapshot('coding').factor, 4)
  factors.observe('general', 100, 200)
  assert.equal(factors.snapshot('general').factor, 3)
  for (let i = 0; i < 16; i++) factors.observe('rp', 100, 400)
  assert.equal(factors.snapshot('rp').factor, 4)
  assert.equal(factors.snapshot('rp').samples, 16)
  assert.equal(factors.snapshot('rp').reasoning, 'unverified')
  assert.equal(factors.observe('rp', 0, 100), false)
  assert.equal(factors.observe('rp', 100, NaN), false)
  assert.equal(factors.observe('rp', 100, -1), false)
  assert.equal(factors.snapshot('rp').samples, 16)
})
