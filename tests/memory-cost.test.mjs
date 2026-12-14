import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { queryEvidence, querySample, recallableText } from '../lib/human-text.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memu-cost-'))
process.env.DSH_MEMU_MEMORY_HOME = dir
process.env.DSH_MEMU_HOME = dir
const state = await import('../lib/state.js')
const { runSleepPass } = await import('../lib/cycle.js')
const { collectEvidence } = await import('../lib/active-memory.js')
const { injectLexiconTurn, commitLexiconTurn } = await import('../lib/inject.js')
const { upsertLexiconTerm } = await import('../lib/lexicon.js')
const { recallLexicon } = await import('../lib/lexicon-scope.js')
test.after(() => { state.flushState(); fs.rmSync(dir, { recursive: true, force: true }) })

test('legacy settings migrate once, preserving disabled switches, custom routes and later edits', async () => {
  const file = path.join(dir, 'state.json')
  fs.writeFileSync(file, JSON.stringify({ settings: { sleepAfterIdleMinutes: 3, activeMemoryCooldownMinutes: 0,
    activeMemoryStarvationMinutes: 15, activeMemoryMinScore: 1.2, sleepConsolidation: false, privateTopK: 10,
    globalTopK: 1, turnTokens: 800, relevanceThreshold: 0.4, dedupeTurns: 16, consolidationReasoningEffort: 'medium',
    consolidationRunner: 'worker', consolidationModelMode: 'host', consolidationModel: 'my-host/model' } }))
  const settings = state.getSettings()
  for (const [key, value] of Object.entries({ sleepAfterIdleMinutes: 45, activeMemoryCooldownMinutes: 60,
    activeMemoryStarvationMinutes: 180, activeMemoryMinScore: 1.2, sleepConsolidation: false, privateTopK: 3,
    globalTopK: 1, turnTokens: 300, relevanceThreshold: 0.65, dedupeTurns: 32, consolidationReasoningEffort: 'low',
    consolidationRunner: 'worker', consolidationModelMode: 'host', consolidationModel: 'my-host/model' })) assert.equal(settings[key], value, key)
  state.updateSettings({ sleepAfterIdleMinutes: 3, turnTokens: 800, sleepConsolidation: true })
  state.flushState()
  const again = await import('../lib/state.js?reopen')
  assert.equal(again.getSettings().sleepAfterIdleMinutes, 3)
  assert.equal(again.getSettings().turnTokens, 800)
  state.updateSettings({ ...state.DEFAULT_SETTINGS })
})

test('settings RPC saves the four scoring controls and resets them to the migrated defaults', async () => {
  const { dispatch } = await import('../lib/rpc.js')
  const patch = { activeMemoryMinScore: 1.25, activeMemoryStarvationMinutes: 240, activeMemoryCooldownMinutes: 90, activeMemoryRecallCooldownMinutes: 5 }
  const saved = await dispatch({}, 'setSettings', { patch })
  for (const key of Object.keys(patch)) assert.equal(saved[key], patch[key])
  const reset = await dispatch({}, 'resetSettings', {})
  for (const key of Object.keys(patch)) assert.equal(reset[key], state.DEFAULT_SETTINGS[key])
})

test('ordinary user messages without channel metadata reduce repeated long footers and skip acknowledgements', () => {
  const footer = 'This automatic footer is identical across different messages. '.repeat(4).trim()
  const samples = ['First', 'Second'].map(body => querySample(`${body}\n${footer}`))
  assert.equal(queryEvidence(`Third\n${footer}`, samples), 'Third')
  assert.equal(queryEvidence(`Third\n${footer}`, samples.slice(0, 1)), `Third\n${footer}`)
  assert.equal(queryEvidence(`Third\n${footer} changed`, samples), `Third\n${footer} changed`)
  assert.equal(queryEvidence(`Third\n${footer}`, [samples[0], samples[0]]), `Third\n${footer}`)
  const code = `\x60\x60\x60js\nconst x = 1\n\x60\x60\x60\n${footer}`
  assert.equal(queryEvidence(code, samples), code)
  assert.equal(queryEvidence('普通记录\n[会议:第 12 场]\n请保留正文'), '普通记录\n[会议:第 12 场]\n请保留正文')
  const messages = ['First', 'Second', 'Third', 'Fourth'].map(body => ({ type: 'user/message',
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: `${body}\n${footer}` }] } }))
  const evidence = collectEvidence(messages)
  assert.equal(evidence.humanTurns, 4)
  assert.equal(evidence.humanChars, 'FirstSecondThirdFourth'.length + (footer.length + 1) * 2)
  assert.equal(evidence.lastHumanText, `Fourth\n${footer}`)
  const settings = state.getSettings()
  assert.equal(recallableText('好的，谢谢，继续。', settings), false)
  assert.equal(recallableText('上次呢？', settings), true)
  assert.equal(recallableText('', settings, 1), true)
  assert.equal(recallableText('hello world', { ...settings, minUserChars: 20 }), false)
})

test('smart dictionary skips meaning-only hits, preserves aliases and shares one slot per turn', () => {
  const sessionId = 'plain-user'
  const binding = state.ensureSession(sessionId, { cwd: dir })
  const first = upsertLexiconTerm({ libraryId: binding.libraryId, term: '星灯', aliases: ['星光灯'], meaning: '天文台户外观测' }).term
  const second = upsertLexiconTerm({ libraryId: binding.libraryId, term: '月河', meaning: '天气变化' }).term
  const run = text => injectLexiconTurn({ sessionId, binding, userTexts: [text], turn: 3, tokenBudget: 300 })
  assert.equal(run('天文台户外观测').text, '')
  assert.equal(recallLexicon(binding, '天文台户外观测', { automatic: false }).lexicon[0].termId, first.termId)
  const turn = run('星光灯')
  assert.deepEqual(turn.selected.map(row => row.termId), [first.termId])
  commitLexiconTurn({ libraryId: binding.libraryId, sessionId, turn: 3, hits: turn.hits, selected: turn.selected })
  assert.equal(run('月河').selected.length, 0)
  assert.equal(run('月河').hits[0].termId, second.termId)
})

test('real completion time cools an old covered timestamp and thin new text defers without a fork', async () => {
  const now = Date.now()
  const at = minutes => new Date(now - minutes * 60_000).toISOString()
  state.setSessionBinding('plain-user', { lastTurnAt: at(55), lastSleepAt: at(270), lastConsolidationCompletedAt: at(10) })
  let reads = 0
  const ctx = { get: name => name === 'agents' ? { create: () => assert.fail('unexpected fork') } : name === 'sessionQuery' ? {
    readSession: async () => { reads++; return { session: { cwd: dir }, events: [
      { seq: 0, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '这个怎么设置' }] } },
      { seq: 1, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    ] } },
  } : null }
  await runSleepPass(ctx, { now })
  assert.equal(reads, 0)
  await runSleepPass(ctx, { now: now + 55 * 60_000 })
  assert.equal(reads, 1)
  await runSleepPass(ctx, { now: now + 60 * 60_000 })
  assert.equal(reads, 1)
  assert.equal(state.getSessionBinding('plain-user').lastSleepSeq, undefined)
})
