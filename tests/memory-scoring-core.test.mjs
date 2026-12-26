import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AFFECT_FACTOR_BOUNDS,
  CONTEXT_BOOST_BOUNDS,
  accuracyOf,
  computeAffectFactor,
  fadedValence,
  habituationFactor,
  isTopicSummaryEntry,
  negativityBias,
  scoreRecallEntry,
  selfReferenceBias,
} from '../lib/core/recall/scoring.js'

test('core recall scoring keeps neutral and bounded affect behavior', () => {
  const now = Date.parse('2026-12-24T00:00:00.000Z')
  assert.equal(computeAffectFactor({}, { moodEnabled: false, now }), 1)
  const high = computeAffectFactor(
    {
      emotion: { joy: 1, anger: 0, sorrow: 0, fear: 0 },
      arousal: 1,
      peak: true,
      dominance: 0.8,
      updatedAt: new Date(now).toISOString(),
      createdAt: 'same',
    },
    {
      moodEnabled: true,
      emotion: { joy: 1, anger: 0, sorrow: 0, fear: 0 },
      arousal: 1,
      dominance: 0.8,
      firstCreatedAt: 'same',
      lastCreatedAt: 'same',
      now,
    },
    { createdAtIdentity: 'same' },
  )
  assert.equal(high, AFFECT_FACTOR_BOUNDS.max)
})

test('core recall scoring exposes the four-dimensional product and context bounds', () => {
  const now = Date.parse('2026-12-24T00:00:00.000Z')
  const scored = scoreRecallEntry({
    strength: 0.75,
    retrievalScore: 0.8,
    createdAtIdentity: 'first',
    entry: {
      title: '汇总清单',
      openLoop: true,
      absolute_date: '2026-12-25',
      marginalized: true,
      duplicateOf: 'original',
      injectCount: 4,
      lastInjectAt: new Date(now - 60_000).toISOString(),
      updatedAt: new Date(now - 120_000).toISOString(),
      createdAt: 'first',
    },
  }, 0, { moodEnabled: false, now, queryDates: ['2026-12-25'], topicSummary: true })
  assert.equal(scored.retrieval, 0.8)
  assert.equal(scored.breakdown.contextBoost, CONTEXT_BOOST_BOUNDS.max)
  assert.equal(scored.score, scored.retrieval * scored.breakdown.lifecycle
    * scored.breakdown.contextBoost * scored.breakdown.affectFactor)
  assert.equal(isTopicSummaryEntry({ title: '汇总清单' }), true)
})

test('core recall scoring keeps decay, accuracy and habituation edge values', () => {
  const now = Date.parse('2026-12-24T00:00:00.000Z')
  assert.equal(negativityBias({ moodValence: -0.05 }), 1)
  assert.ok(negativityBias({ moodValence: -1 }) > 1)
  assert.equal(selfReferenceBias({ owner: 'them' }), 1)
  assert.ok(fadedValence({ moodValence: -0.8, updatedAt: new Date(now).toISOString() }, now) < 0)
  assert.equal(accuracyOf({ peak: true, arousal: 0.95, confidence: 0.1 }), 0.2)
  assert.equal(habituationFactor({ injectCount: 4, lastInjectAt: new Date(now - 60_000).toISOString() }, now), 0.64)
})
