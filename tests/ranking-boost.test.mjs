import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildRerankContext, rerankCandidates } from '../lib/non-model-rerank.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-ranking-boost-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
state.updateSettings({ domainIsolation: false, crossLibraryRecall: false })

test.after(() => {
  try { state.flushState() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

let seq = 0
function session(name) {
  seq += 1
  const cwd = path.join(home, 'ws', `${name}-${seq}`)
  const sessionId = `${name}-${seq}`
  const binding = state.ensureSession(sessionId, { cwd, agentPreset: 'rp' })
  return { sessionId, libraryId: binding.libraryId, exec: { agent: { session: { header: { id: sessionId, cwd, agentPreset: 'rp' } } } } }
}

test('df-gated core query terms fall back to title matches instead of ranking function words', async () => {
  const { exec } = session('core-fallback')
  await memory.privateRemember({ exec, title: '林眠的名字', content: '他叫林眠，朋友都叫他阿眠。' })
  for (let i = 0; i < 14; i += 1) {
    await memory.privateRemember({ exec, title: `码头记事 ${i}`, content: `第 ${i} 天林眠在码头整理旧书和照片，一直忙到傍晚。` })
  }
  const result = await memory.privateRecall({ exec, query: '林眠是谁', relevanceThreshold: 0, topK: 5 })
  assert.ok(result.files.length > 0)
  assert.equal(result.files[0].entry.title, '林眠的名字')
})

test('negation constraint query expands common negation variants for lexical matching', async () => {
  const { exec } = session('negation-expand')
  await memory.privateRemember({ exec, title: '不要提父亲离开的事', content: '林眠明确说过：不要在他面前提起父亲离开的事。' })
  await memory.privateRemember({ exec, title: '林眠不喜欢别人碰他的书', content: '林眠不喜欢别人随便碰他书架上的旧书。' })
  for (let i = 0; i < 10; i += 1) {
    await memory.privateRemember({ exec, title: `码头记事 ${i}`, content: `第 ${i} 天他们在码头散步，聊起旧书和照片。` })
  }
  const result = await memory.privateRecall({ exec, query: '林眠不让提什么', relevanceThreshold: 0, topK: 5 })
  assert.ok(result.files.length > 0)
  assert.equal(result.files[0].entry.title, '不要提父亲离开的事')
})

test('scene prefix is stripped and stopword noise does not bury the topic summary', async () => {
  const { sessionId, libraryId, exec } = session('focus-prefix')
  state.setSessionBinding(sessionId, { libraryId, memoryContext: { characterId: 'W1', worldId: 'W1' } })
  await memory.privateRemember({ exec, title: '约定灯塔故事只在深夜讲', content: '两人约定灯塔故事只在深夜讲。', tags: ['约定'], context: { characterId: 'W1', worldId: 'W1' } })
  await memory.privateRemember({ exec, title: 'alias·称呼汇总', content: '【alias·称呼】共3条，汇总称呼别名。', tags: ['alias', '称呼', '汇总'], factKey: 'consol.alias.称呼', context: { characterId: 'W1', worldId: 'W1' } })
  const result = await memory.privateRecall({ exec, query: '灯塔故事这边，alias里关于称呼的事，你还记得哪些？', topK: 5, relevanceThreshold: 0 })
  assert.equal(result.files[0]?.entry?.title, 'alias·称呼汇总')
})

test('automatic lexical recall gates long weak-overlap noise but keeps precise and single-term hits', async () => {
  const { exec } = session('evidence-gate')
  await memory.privateRemember({ exec, title: '今天的会议记录', content: '今天整理文件，记录会议安排。' })
  await memory.privateRemember({ exec, title: '家里的猫', content: '家里养了一只猫。' })
  const noisy = await memory.privateRecall({ exec, query: '明天会下雨吗', topK: 5, relevanceThreshold: 0, purpose: 'automatic' })
  assert.equal(noisy.files.length, 0, 'a long query matching only weak single-char overlap must not inject in automatic mode')
  const cat = await memory.privateRecall({ exec, query: '猫', topK: 5, relevanceThreshold: 0, purpose: 'automatic' })
  assert.ok(cat.files.length > 0, 'a precise single-term query still passes the evidence gate')
})

test('utterance projection entries are gently downweighted without touching open loops or links', async () => {
  const { sessionId, libraryId } = session('utterance-weight')
  const base = { status: 'active', layer: 'long_term', title: '夜班见闻', content: '今晚店里下起了雨，客人说起旧书店的事。',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', strength: 1 }
  state.savePrivateIndex(libraryId, { entries: {
    'mem-heard': { ...base, content: '今晚店里下起了雨，客人说起旧书店的事。听见店主说雨要下一整夜。', integrationOrigin: { kind: 'heard' } },
    'mem-utterance': { ...base, content: '今晚店里下起了雨，客人说起旧书店的事。柜台边有人翻着旧账本。', integrationOrigin: { kind: 'utterance' } },
    'mem-utterance-loop': { ...base, content: '今晚店里下起了雨，客人说起旧书店的事。记得明天要把伞还给邻居。', integrationOrigin: { kind: 'utterance' }, openLoop: true },
  } })
  const exec = { agent: { session: { header: { id: sessionId, cwd: path.join(home, 'ws'), agentPreset: 'rp' } } } }
  const result = await memory.privateRecall({ exec, query: '夜班 雨 旧书店', topK: 5, relevanceThreshold: 0 })
  const score = id => result.files.find(file => file.name === id)?.score || 0
  assert.ok(score('mem-heard') > score('mem-utterance'), 'plain utterance stream ranks below heard fact')
  assert.ok(score('mem-utterance-loop') > score('mem-utterance'), 'open-loop utterance keeps its normal weight')
})

test('topic-summary fusion keeps a summary entry instead of folding it into a detail fact', () => {
  const entries = {
    'mem-fact': { title: '约好下周六看海', content: '两人约好下周六一起去看凌晨的海，用户说骑车去。', status: 'active', layer: 'long_term' },
    'mem-summary': { title: '约定汇总', content: '约定汇总：约好下周六看海 两人约好下周六一起去看凌晨的海，用户说骑车去。', status: 'active', layer: 'long_term' },
  }
  const local = [
    { name: 'mem-fact', entry: entries['mem-fact'], content: entries['mem-fact'].content },
    { name: 'mem-summary', entry: entries['mem-summary'], content: entries['mem-summary'].content },
  ]
  const kept = memory.fuseRecallCandidates({ index: { entries }, local, semantic: [], limit: 10, preferSummary: true })
  assert.ok(kept.files.some(file => file.name === 'mem-summary'), 'summary must survive duplicate folding on topic queries')
  const folded = memory.fuseRecallCandidates({ index: { entries }, local, semantic: [], limit: 10 })
  assert.ok(!folded.files.some(file => file.name === 'mem-summary'), 'detail queries still fold the near-duplicate summary')
})

test('lexical evidence factor reorders semantically fused near-ties toward the strong lexical hit', () => {
  const items = [
    { name: 'semantic-near', score: 1.31, lexical: 5.6, entry: { title: '名字记录', content: '他叫林眠。' } },
    { name: 'lexical-strong', score: 1.14, lexical: 17.3, entry: { title: '旧书店记录', content: '林眠在码头开旧书店。' } },
  ]
  const context = buildRerankContext({ query: '阿眠在码头做什么', decomposed: { entities: [], dates: [] }, tokens: ['阿眠', '码头'], lexicalEvidenceFactor: true })
  const boosted = rerankCandidates(items, context, { debug: true })
  assert.equal(boosted.items[0].name, 'lexical-strong')
  assert.ok(boosted.debug.top.find(row => row.id === 'lexical-strong').factors.lexical > 1)
  const contextOff = buildRerankContext({ query: '阿眠在码头做什么', decomposed: { entities: [], dates: [] }, tokens: ['阿眠', '码头'] })
  const baseline = rerankCandidates(items, contextOff, { debug: true })
  assert.equal(baseline.items[0].name, 'semantic-near')
})
