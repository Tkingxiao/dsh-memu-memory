import test from 'node:test'
import assert from 'node:assert/strict'
import { computeConfidence, decideAbstention, rawScore } from '../lib/recall-confidence.js'

function file(id, { title = '', content = '', tags = [], lexical = null, retrievalScore = null, score = 1 } = {}) {
  return { name: id, score, lexical, retrievalScore, entry: { title, content, tags } }
}

test('empty results produce none/empty confidence', () => {
  const confidence = computeConfidence([], { tokens: ['x'], anchors: [] })
  assert.equal(confidence.level, 'none')
  assert.equal(confidence.score, 0)
  assert.equal(confidence.reason, 'empty')
  assert.equal(confidence.top1, null)
})

test('rawScore prefers fused retrievalScore and falls back to half-saturated lexical', () => {
  assert.equal(rawScore({ retrievalScore: 0.8, lexical: 99 }), 0.8)
  assert.equal(rawScore({ lexical: 4 }), 0.5)
  assert.equal(rawScore({}), 0)
})

test('single candidate uses lexical path and is not full confidence', () => {
  const confidence = computeConfidence([file('a', { title: '部署窗口', content: '周五晚上发布', lexical: 8 })], {
    tokens: ['部署', '窗口'], anchors: [],
  })
  assert.equal(confidence.signals.retrieval, 8 / 12)
  assert.equal(confidence.signals.coverage, 1)
  assert.equal(confidence.signals.margin, 0.6)
  assert.equal(confidence.signals.anchor, 1)
  assert.equal(confidence.reason, 'ok')
  assert.ok(confidence.score > 0.5)
  assert.deepEqual(structuredClone(confidence), confidence)
})

test('anchors present but absent from top1 cap the score and mark no_anchor_match', () => {
  const confidence = computeConfidence([file('a', { title: '普通条目', content: '没有符号', lexical: 20, score: 1 })], {
    tokens: ['v2'], anchors: ['v2.6.1'],
  })
  assert.equal(confidence.signals.anchor, 0)
  assert.ok(confidence.score <= 0.35)
  assert.equal(confidence.reason, 'no_anchor_match')
  assert.ok(['low', 'none'].includes(confidence.level))
})

test('margin compares top1 against top2', () => {
  const confidence = computeConfidence([
    file('a', { retrievalScore: 0.9, title: '部署' }),
    file('b', { retrievalScore: 0.3, title: '部署' }),
  ], { tokens: ['部署'], anchors: [] })
  assert.ok(Math.abs(confidence.signals.margin - (0.9 - 0.3) / 0.9) < 1e-9)
})

test('explicit gate abstains on low confidence or anchor mismatch; automatic never abstains', () => {
  const low = computeConfidence([file('a', { title: '无关', lexical: 1 })], { tokens: ['目标'], anchors: [] })
  const explicit = decideAbstention(low, { purpose: 'explicit', explicitConfidenceGate: true, confidenceThreshold: 0.42, anchors: [] })
  assert.equal(explicit.abstained, true)
  assert.equal(explicit.abstainReason, 'low_confidence')
  const automatic = decideAbstention(low, { purpose: 'automatic', explicitConfidenceGate: true, confidenceThreshold: 0.42, anchors: [] })
  assert.equal(automatic.abstained, false)
  const gateOff = decideAbstention(low, { purpose: 'explicit', explicitConfidenceGate: false, confidenceThreshold: 0.42 })
  assert.equal(gateOff.abstained, false)
  const empty = computeConfidence([], {})
  assert.equal(decideAbstention(empty, { purpose: 'explicit' }).abstained, false)
})

test('explicit gate marks no_anchor_match when anchors are missing and level is not high', () => {
  const confidence = computeConfidence([file('a', { title: '普通条目', lexical: 2 })], { tokens: [], anchors: ['ERR_X'] })
  const decision = decideAbstention(confidence, { purpose: 'explicit', explicitConfidenceGate: true, confidenceThreshold: 0, anchors: ['ERR_X'] })
  assert.equal(decision.abstained, true)
  assert.equal(decision.abstainReason, 'no_anchor_match')
})

test('high confidence passes the explicit gate', () => {
  const confidence = computeConfidence([
    file('a', { retrievalScore: 1, title: 'v2.6.1 部署窗口', content: '部署窗口 周五发布' }),
    file('b', { retrievalScore: 0.1, title: '其他' }),
  ], { tokens: ['v2', '6', '1', '部署', '窗口'], anchors: ['v2.6.1'] })
  assert.equal(confidence.level, 'high')
  const decision = decideAbstention(confidence, { purpose: 'explicit', explicitConfidenceGate: true, confidenceThreshold: 0.42, anchors: ['v2.6.1'] })
  assert.equal(decision.abstained, false)
})
