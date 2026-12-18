import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ATTENTION_LEVELS,
  ATTENTION_WEIGHTS,
  ATTENTION_MIN_WEIGHT,
  ATTENTION_MAX_WEIGHT,
  attentionWeightFor,
  normalizeAttentionWeight,
  applyAttentionWeight,
  attentionMultiplier,
  attentionBoostForRecall,
  deriveAttention,
  deriveAttentionStats,
} from '../lib/attention.js'

test('注意力档位与权重常量符合契约且全部有界', () => {
  assert.deepEqual(ATTENTION_LEVELS, ['direct', 'mentioned', 'participating', 'ambient', 'opened'])
  assert.deepEqual({ ...ATTENTION_WEIGHTS }, {
    direct: 1.25,
    mentioned: 1.15,
    participating: 1.05,
    ambient: 1.0,
    opened: 1.10,
  })
  assert.equal(Object.keys(ATTENTION_WEIGHTS).length, ATTENTION_LEVELS.length)
  assert.equal(ATTENTION_MIN_WEIGHT, 0.8)
  assert.equal(ATTENTION_MAX_WEIGHT, 1.25)
  for (const level of ATTENTION_LEVELS) {
    const weight = ATTENTION_WEIGHTS[level]
    assert.ok(Number.isFinite(weight), level)
    assert.ok(weight >= 0.8 && weight <= 1.25, `${level} weight must stay within 0.8..1.25`)
    assert.equal(attentionWeightFor(level), weight)
  }
})

test('attentionWeightFor 对未知/缺失回退 1.0，并支持大小写/全角折叠与夹取', () => {
  for (const value of [undefined, null, '', '   ', 'unknown', 'ambient-ish', {}, [], NaN, Infinity, -Infinity]) {
    assert.equal(attentionWeightFor(value), 1, `unexpected weight for ${String(value)}`)
  }
  assert.equal(attentionWeightFor(' DIRECT '), 1.25)
  assert.equal(attentionWeightFor('ＤＩＲＥＣＴ'), 1.25)
  assert.equal(attentionWeightFor('Mentioned'), 1.15)
  assert.equal(attentionWeightFor(2), 1.25)
  assert.equal(attentionWeightFor(0.1), 0.8)
  assert.equal(attentionWeightFor(1.1), 1.1)
})

test('normalizeAttentionWeight 缺省/非法回退 1.0，其余夹到 [0.8, 1.25]', () => {
  for (const value of [undefined, null, '', '  ', 'abc', NaN, Infinity, -Infinity, {}, [], true]) {
    assert.equal(normalizeAttentionWeight(value), 1, `unexpected normalized weight for ${String(value)}`)
  }
  assert.equal(normalizeAttentionWeight(1.25), 1.25)
  assert.equal(normalizeAttentionWeight('1.15'), 1.15)
  assert.equal(normalizeAttentionWeight(1), 1)
  assert.equal(normalizeAttentionWeight(5), 1.25)
  assert.equal(normalizeAttentionWeight(-2), 0.8)
  assert.equal(normalizeAttentionWeight(0), 0.8)
})

test('applyAttentionWeight 只在有限正权重时相乘，否则原样返回 base', () => {
  assert.equal(applyAttentionWeight(0.8, 1), 0.8)
  assert.equal(applyAttentionWeight(0.8, 1.25), 1)
  assert.ok(Math.abs(applyAttentionWeight(100, 1.15) - 115) < 1e-9)
  assert.equal(applyAttentionWeight(10, 5), 12.5)
  assert.equal(applyAttentionWeight(10, 0.1), 8)
  for (const bad of [undefined, null, '', '  ', 'abc', NaN, Infinity, -Infinity, 0, -1]) {
    assert.equal(applyAttentionWeight(0.7, bad), 0.7, `bad weight ${String(bad)} must preserve base`)
  }
  assert.equal(applyAttentionWeight(0, 1.25), 0)
  assert.ok(Number.isNaN(applyAttentionWeight(Number.NaN, 1.2)))
})

test('attentionMultiplier / attentionBoostForRecall 读取标量并兼容旧条目', () => {
  assert.equal(attentionMultiplier({ attentionWeight: 1.25 }), 1.25)
  assert.equal(attentionMultiplier({ attentionWeight: 0.8 }), 0.8)
  assert.equal(attentionMultiplier({ attentionWeight: 9 }), 1.25)
  assert.equal(attentionMultiplier({ attentionWeight: 'x' }), 1)
  assert.equal(attentionMultiplier({}), 1)
  assert.equal(attentionMultiplier(null), 1)
  assert.equal(attentionBoostForRecall({ attentionWeight: 0.9 }), 0.9)
  assert.equal(attentionBoostForRecall({ attention: 'direct' }), 1, '不凭档位反推标量权重')
})

test('deriveAttention：私聊渠道为 direct，显式 isGroup=true 优先于渠道猜测', () => {
  assert.deepEqual(deriveAttention({
    isGroup: false,
    text: '随便说说',
    contentOpenedByTool: true,
    assistantSpokeRecently: true,
    characterNames: ['小明'],
  }), { level: 'direct', weight: 1.25 })
  for (const binding of [
    { channelId: 'qq-dm-10001' },
    { channel: 'private' },
    { chatType: 'direct' },
    { memoryContext: { channelId: 'qq-dm-42' } },
    { channelId: '私聊-123' },
  ]) {
    assert.equal(deriveAttention({ binding, text: 'hi', isGroup: null }).level, 'direct', JSON.stringify(binding))
  }
  assert.equal(deriveAttention({ binding: { channelId: 'qq-group-7' }, characterNames: ['小明'], text: '今天天气不错' }).level, 'ambient')
  assert.equal(deriveAttention({ binding: { channelId: 'qq-dm-1' }, isGroup: true, text: 'hello' }).level, 'ambient')
})

test('deriveAttention：@、replyTo、addressee 指向角色时为 direct', () => {
  assert.equal(deriveAttention({ isGroup: true, characterNames: ['小明'], text: '@小明 晚上吃什么' }).level, 'direct')
  assert.equal(deriveAttention({ isGroup: true, characterNames: ['Ann'], text: '@Ａｎｎ hello' }).level, 'direct')
  assert.equal(deriveAttention({ isGroup: true, characterNames: ['Ann'], text: 'hello @ann!' }).level, 'direct')
  assert.equal(deriveAttention({ isGroup: true, characterNames: [{ name: 'Ann', aliases: ['小安'] }], text: '小安在吗' }).level, 'mentioned')
  assert.equal(deriveAttention({ isGroup: true, binding: { memoryContext: { characterId: 'char-1' } }, text: '@char-1 hello' }).level, 'direct')

  assert.equal(deriveAttention({ isGroup: true, characterNames: ['Ann'], replyTo: { role: 'assistant' } }).level, 'direct')
  assert.equal(deriveAttention({ isGroup: true, characterNames: ['Ann'], replyTo: { speaker: 'Ann' } }).level, 'direct')
  assert.equal(deriveAttention({ isGroup: true, binding: { memoryContext: { characterId: 'char-1' } }, replyTo: { speakerId: 'char-1' } }).level, 'direct')
  assert.equal(deriveAttention({ isGroup: true, addressee: 'assistant' }).level, 'direct')
  assert.equal(deriveAttention({ isGroup: true, addressee: '她' }).level, 'direct')
  assert.equal(deriveAttention({ isGroup: true, binding: { memoryContext: { characterId: 'char-1' } }, addressee: 'char-1' }).level, 'direct')
  assert.equal(deriveAttention({ isGroup: true, characterNames: ['Ann'], addressee: 'Ann' }).level, 'direct')

  assert.equal(deriveAttention({ isGroup: true, characterNames: ['Ann'], replyTo: { role: 'user' }, addressee: 'other-user', text: 'hello' }).level, 'ambient')
  assert.equal(deriveAttention({ isGroup: true, characterNames: ['Ann'], replyTo: 'msg-123', text: 'hello' }).level, 'ambient')
})

test('deriveAttention：名字按 NFKC/大小写不敏感匹配，可从 binding/别名取得', () => {
  const base = { isGroup: true, contentOpenedByTool: false, assistantSpokeRecently: false }
  assert.deepEqual(deriveAttention({ ...base, characterNames: ['小明'], text: '小明今天没来' }), { level: 'mentioned', weight: 1.15 })
  assert.deepEqual(deriveAttention({ ...base, characterNames: ['Ann'], text: 'ＡＮＮ is here' }), { level: 'mentioned', weight: 1.15 })
  assert.deepEqual(deriveAttention({ ...base, characterNames: [{ name: 'Ann', alias: 'Annie' }], text: 'annie?' }), { level: 'mentioned', weight: 1.15 })
  assert.deepEqual(deriveAttention({ ...base, binding: { context: { characterName: 'Luna' } }, text: 'luna are you there' }), { level: 'mentioned', weight: 1.15 })
  assert.deepEqual(deriveAttention({ ...base, characterNames: [''], text: 'no names here' }), { level: 'ambient', weight: 1.0 })
})

test('deriveAttention：优先级 direct > mentioned > opened > participating > ambient', () => {
  assert.deepEqual(deriveAttention({
    isGroup: true, characterNames: ['Ann'], text: 'Ann hello', contentOpenedByTool: true, assistantSpokeRecently: true,
  }), { level: 'mentioned', weight: 1.15 })
  assert.deepEqual(deriveAttention({
    isGroup: true, characterNames: ['Ann'], text: 'hello', contentOpenedByTool: true, assistantSpokeRecently: true,
    replyTo: null, addressee: null,
  }), { level: 'opened', weight: 1.10 })
  assert.deepEqual(deriveAttention({
    isGroup: true, characterNames: ['Ann'], text: 'hello', assistantSpokeRecently: true,
  }), { level: 'participating', weight: 1.05 })
  assert.deepEqual(deriveAttention({ isGroup: true, characterNames: ['Ann'], text: 'hello' }), { level: 'ambient', weight: 1.0 })
  assert.deepEqual(deriveAttention(), { level: 'ambient', weight: 1.0 })
  assert.deepEqual(deriveAttention({ isGroup: true, contentOpenedByTool: 'yes', assistantSpokeRecently: 1 }), { level: 'ambient', weight: 1.0 })
})

test('deriveAttentionStats 统计档位与 legacy/unknown，不编造历史强档位', () => {
  const entries = [
    { attention: 'direct', attentionWeight: 1.25 },
    { attention: { level: 'mentioned' } },
    { attention: 'opened', attentionWeight: 9 },
    { attention: 'participating', attentionWeight: 1.05 },
    { attention: 'ambient' },
    { attention: 'weird', attentionWeight: 1.2 },
    { attention: 42 },
    { attentionWeight: 0.9 },
    {},
    { title: 'old' },
    null,
  ]
  const stats = deriveAttentionStats(entries)
  assert.deepEqual(stats.counts, {
    direct: 1, mentioned: 1, participating: 1, ambient: 1, opened: 1, unknown: 3, legacy: 2,
  })
  assert.ok(Math.abs(stats.weightedAverage - 1.08) < 1e-9, `weightedAverage=${stats.weightedAverage}`)
})

test('deriveAttentionStats 处理空输入/非数组，并优先读取 attention.weight', () => {
  const empty = { counts: { direct: 0, mentioned: 0, participating: 0, ambient: 0, opened: 0, unknown: 0, legacy: 0 }, weightedAverage: 0 }
  assert.deepEqual(deriveAttentionStats([]), empty)
  assert.deepEqual(deriveAttentionStats(null), empty)
  assert.deepEqual(deriveAttentionStats('nope'), empty)

  const sample = [{ attention: 'direct' }, {}]
  assert.deepEqual(deriveAttentionStats(sample), deriveAttentionStats(sample))
  const weighted = deriveAttentionStats([
    { attention: { level: 'mentioned', weight: '1.1' } },
    { attention: { level: 'mentioned' } },
  ])
  assert.equal(weighted.counts.mentioned, 2)
  assert.ok(Math.abs(weighted.weightedAverage - 1.125) < 1e-9)
})
