import test from 'node:test'
import assert from 'node:assert/strict'
import * as core from '../lib/text-core.js'
import * as tokV2 from '../lib/tokenizer-v2.js'
import * as sim from '../lib/text-similarity.js'
import * as rerank from '../lib/non-model-rerank.js'

test('text-core normalization, cleaning, bigrams, dice and jaccard stay consistent', () => {
  assert.equal(core.normalizeText('ＡＢＣ　Hello!'), 'abc hello!')
  assert.equal(core.normalizeAndLower, core.normalizeText)
  assert.equal(rerank.normalizeText, core.normalizeText)

  assert.equal(core.cleanText('Hello, 世界! 123 — ok'), 'hello世界123ok')
  assert.equal(sim.clean, core.cleanText)
  assert.equal(sim.bigrams, core.bigrams)
  assert.equal(sim.dice, core.dice)
  assert.equal(sim.jaccard, core.jaccard)

  const a = core.bigrams('桂花糖糕')
  const b = core.bigrams('糖糕铺子')
  assert.deepEqual([...a], ['桂花', '花糖', '糖糕'])
  assert.equal(core.dice(a, b), (2 * 1) / (3 + 3))
  assert.equal(core.jaccard(a, b), 1 / 5)
  assert.equal(core.dice(new Set(), a), 0)
  assert.equal(core.jaccard(a, new Set()), 0)
})

test('text-core V1 and V2 tokenizers match re-exports and avoid duplicate ISO dates', () => {
  assert.equal(tokV2.tokenize, core.tokenize)
  assert.equal(tokV2.tokenizeV2, core.tokenizeV2)
  assert.equal(tokV2.tokenStreamV2, core.tokenStreamV2)
  assert.equal(tokV2.tokenizeStats, core.tokenizeStats)

  const v1 = core.tokenizeV1('部署 dsh-memu_v2 服务到深圳')
  assert.ok(v1.includes('dsh-memu_v2'))
  assert.ok(v1.includes('部署'))
  assert.ok(v1.includes('服务') && v1.includes('务到') && v1.includes('到深') && v1.includes('深圳'))

  const sample = '2026-11-05 人工智能技术与 Qwen3-Embedding 85% https://example.com/a。'
  const stream = core.tokenStreamV2(sample)
  assert.equal(stream.filter((t) => t === '2026-11-05').length, 1, 'ISO date must not double-count in tf stream')
  assert.ok(stream.includes('https://example.com/a'))
  assert.ok(stream.includes('85%'))
  assert.deepEqual([...core.tokenizeV2(sample)], core.tokenize(sample))

  const stats = core.tokenizeStats(sample)
  const sum = Object.values(stats.byType).reduce((acc, n) => acc + n, 0)
  assert.equal(stats.total, sum)
  assert.equal(stats.byType.date_iso, 1)
  assert.equal(stats.byType.url, 1)
})

test('text-core handles very long inputs safely without stack overflow or ReDoS', () => {
  const longCjk = '测试文本'.repeat(12_500)
  const v1 = core.tokenizeV1(longCjk)
  assert.ok(v1.length > 0)
  const v2 = core.tokenStreamV2(longCjk)
  assert.ok(v2.length > 100_000)

  const start = Date.now()
  const emailLike = 'a.'.repeat(5_000) + 'example.com'
  const tokens = core.tokenize(emailLike)
  assert.ok(Date.now() - start < 1000, 'non-@ input must short-circuit without backtracking')
  assert.ok(tokens.length > 0)
})
