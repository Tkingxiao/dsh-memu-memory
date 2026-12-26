import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-score-breakdown-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')

test.after(() => {
  try { state.flushState() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

function close(a, b, eps = 1e-12) {
  return Math.abs(a - b) <= eps
}

test('computeAffectFactor stays neutral at baseline and clamps extreme stacked factors', () => {
  const now = Date.parse('2026-12-24T00:00:00.000Z')
  assert.equal(memory.computeAffectFactor({ createdAt: '2026-12-20T00:00:00.000Z' }, { moodEnabled: false, now }), 1)

  const high = memory.computeAffectFactor(
    {
      emotion: { joy: 1, anger: 0, sorrow: 0, fear: 0 },
      arousal: 1,
      peak: true,
      dominance: 0.8,
      updatedAt: new Date(now).toISOString(),
      createdAt: 't-same',
    },
    {
      moodEnabled: true,
      emotion: { joy: 1, anger: 0, sorrow: 0, fear: 0 },
      arousal: 1,
      dominance: 0.8,
      firstCreatedAt: 't-same',
      lastCreatedAt: 't-same',
      now,
    },
    { createdAtIdentity: 't-same' },
  )
  assert.equal(high, memory.AFFECT_FACTOR_BOUNDS.max, 'stacked positive affect terms must clamp at upper bound')

  const low = memory.computeAffectFactor(
    {
      emotion: { joy: 0, anger: 0, sorrow: 1, fear: 0 },
      arousal: 0,
      peak: false,
      dominance: -1,
      updatedAt: new Date(now).toISOString(),
      createdAt: 't-mid',
    },
    {
      moodEnabled: true,
      emotion: { joy: 1, anger: 0, sorrow: 0, fear: 0 },
      arousal: 0,
      dominance: 1,
      firstCreatedAt: 't-first',
      lastCreatedAt: 't-last',
      now,
    },
    { createdAtIdentity: 't-mid' },
  )
  assert.equal(low, memory.AFFECT_FACTOR_BOUNDS.min, 'stacked negative affect terms must clamp at lower bound')
})

test('scoreRecallEntry exposes 4D breakdown with exact multiplicative product and bounded contextBoost', () => {
  const now = Date.parse('2026-12-24T00:00:00.000Z')
  const file = {
    name: 'mem-1',
    strength: 0.75,
    retrievalScore: 0.8,
    createdAtIdentity: 't1',
    entry: {
      title: '汇总清单',
      content: '全部约定列表',
      tags: ['digest', 'summary'],
      openLoop: true,
      absolute_date: '2026-12-25',
      marginalized: true,
      duplicateOf: 'mem-0',
      injectCount: 4,
      lastInjectAt: new Date(now - 60_000).toISOString(),
      updatedAt: new Date(now - 120_000).toISOString(),
      createdAt: 't1',
    },
  }
  const scored = memory.scoreRecallEntry(file, 0, {
    moodEnabled: false,
    now,
    queryDates: ['2026-12-25'],
    topicSummary: true,
  })
  const { retrieval, lifecycle, contextBoost, affectFactor } = scored.breakdown
  assert.equal(retrieval, 0.8)
  assert.equal(contextBoost, memory.CONTEXT_BOOST_BOUNDS.max, 'stacked context boosts clamp at CONTEXT_BOOST_BOUNDS.max')
  assert.ok(lifecycle > 0 && lifecycle < 0.3, 'marginalized + duplicate + habituation lower lifecycle')
  assert.equal(affectFactor, 1)
  assert.ok(close(scored.score, retrieval * lifecycle * contextBoost * affectFactor))

  const utterance = memory.scoreRecallEntry(
    {
      name: 'mem-utt',
      strength: 1,
      retrievalScore: 0.8,
      entry: { integrationOrigin: { kind: 'utterance' }, createdAt: 't2' },
    },
    0,
    { moodEnabled: false, now },
  )
  assert.ok(close(utterance.breakdown.contextBoost, 0.85))
  assert.ok(close(utterance.score, 0.8 * 1 * 0.85 * 1))
})

test('privateRecall attaches scoreBreakdown consistent with score when rerankMode is off', async () => {
  const prev = state.getSettings().rerankMode
  state.updateSettings({ rerankMode: 'off' })
  try {
    const cwd = path.join(home, 'ws')
    const sessionId = 'score-breakdown-session'
    state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
    const exec = { agent: { session: { header: { id: sessionId, cwd, agentPreset: 'coding' } } } }
    await memory.privateRemember({ exec, title: 'Harbor map', content: 'The harbor map hangs beside the brass lantern.' })
    const res = await memory.privateRecall({ exec, query: 'harbor map brass lantern', topK: 3, relevanceThreshold: 0 })
    assert.ok(res.files.length >= 1)
    const hit = res.files[0]
    assert.ok(hit.scoreBreakdown && typeof hit.scoreBreakdown === 'object')
    const { retrieval, lifecycle, contextBoost, affectFactor } = hit.scoreBreakdown
    for (const v of [retrieval, lifecycle, contextBoost, affectFactor]) {
      assert.ok(Number.isFinite(v) && v > 0)
    }
    assert.ok(close(hit.score, retrieval * lifecycle * contextBoost * affectFactor))
  } finally {
    state.updateSettings({ rerankMode: prev })
  }
})
