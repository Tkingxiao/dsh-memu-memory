// 独立验收：按 docs/emotion-model-spec.md v3 §8 写的一组黑盒契约测试。
//
// 这些断言只走公开入口（lib/mood.js 的纯函数、lib/state.js 的会话 mood、
// lib/memory.js 的写入/更新/召回），不读实现私有字段，也不为了迁就现有行为
// 而放宽期望：实现与 spec 不一致时，这里就应该失败。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-emotion-contract-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const mood = await import('../lib/mood.js')

test.after(() => {
  state.flushState()
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

const AXES = ['joy', 'anger', 'sorrow', 'fear']
const shareSum = (emotion) => AXES.reduce((total, axis) => total + Number(emotion[axis]), 0)
const close = (a, b, epsilon = 1e-9) => Math.abs(a - b) < epsilon
const emptyEmotion = () => ({ joy: 0, anger: 0, sorrow: 0, fear: 0 })

function execFor(sessionId, cwd) {
  return { agent: { session: { header: { id: sessionId, cwd, agentPreset: 'coding' } } } }
}

function setup(name) {
  const cwd = path.join(home, 'proj-' + name)
  const sessionId = 'emotion-' + name
  const binding = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  return { cwd, sessionId, binding, exec: execFor(sessionId, cwd) }
}

function entryOf(binding, id) {
  return state.loadPrivateIndex(binding.libraryId).entries[id]
}

function setMoodAged(sessionId, reading, ageMs) {
  const { mood } = state.setSessionMood(sessionId, reading)
  if (ageMs) state.setSessionBinding(sessionId, { mood: { ...mood, at: Date.now() - ageMs } })
}

/**
 * 反解一个让 fade 正好等于 target 的时刻。
 *
 * fade = 0.5 ** (minutes / 90)，所以先求出实数解，再在相邻 double 上搜一个
 * 让 Math.pow 的结果精确落在 target 上的取值——「fade === 0.35 仍保留」这条
 * 边界只有拿到精确相等才验证得了。
 */
function timeAtFade(target) {
  const base = (Math.log(target) / Math.log(0.5)) * 90 * 60_000
  for (let i = -20_000; i <= 20_000; i += 1) {
    const now = base + i * Number.EPSILON * base
    if (Math.pow(0.5, (now / 60_000) / 90) === target) return now
  }
  return null
}

// ---- §8 第一条：归一化 ----

test('normalizeEmotion 归一后和为 1，所有分量非负', () => {
  const samples = [
    { joy: 3, anger: 1, sorrow: 0, fear: 0 },
    { joy: 0.1, anger: 0.2, sorrow: 0.3, fear: 0.4 },
    { joy: 0.0001, anger: 0.0002, sorrow: 0.0003, fear: 0.0004 },
    { joy: 1_000_000, anger: 1, sorrow: 1, fear: 1 },
  ]
  for (const raw of samples) {
    const normalized = mood.normalizeEmotion(raw)
    assert.ok(normalized && typeof normalized === 'object', `合法输入 ${JSON.stringify(raw)} 必须归一化成一个对象`)
    for (const axis of AXES) {
      assert.ok(Number.isFinite(normalized[axis]), `归一化后的 ${axis} 必须是有限数，否则下游 valence/overlap 会传播 NaN`)
      assert.ok(normalized[axis] >= 0, `归一化后的 ${axis} 不得为负：负数只能来自调用方 bug，不能在这里被 clamp 成合法值`)
    }
    assert.ok(
      Math.abs(shareSum(normalized) - 1) < 1e-9,
      `构成必须落在单纯形上（误差 < 1e-9），实际 sum=${shareSum(normalized)}；份额不归一，overlap 就不再有 [0,1] 的语义`,
    )
  }
  assert.ok(close(mood.normalizeEmotion({ joy: 3, anger: 1, sorrow: 0, fear: 0 }).joy, 0.75, 1e-12))
})

test('normalizeEmotion 拒绝缺键、负数、非有限数、数组和字符串，错误信息含 emotion', () => {
  const cases = [
    ['缺少 joy 键', { anger: 1, sorrow: 0, fear: 0 }],
    ['joy 为负数', { joy: -1, anger: 2, sorrow: 0, fear: 0 }],
    ['joy 为 NaN', { joy: NaN, anger: 1, sorrow: 0, fear: 0 }],
    ['fear 为 Infinity', { joy: 1, anger: 0, sorrow: 0, fear: Infinity }],
    ['传入数组', [1, 0, 0, 0]],
    ['传入字符串', 'joy:1'],
    ['轴是字符串数字', { joy: '1', anger: 0, sorrow: 0, fear: 0 }],
    ['传入数字', 1],
  ]
  for (const [label, input] of cases) {
    assert.throws(
      () => mood.normalizeEmotion(input),
      /emotion/,
      `${label} 必须被拒绝，且错误里要出现 emotion：静默修复会把调用方 bug 永久藏起来`,
    )
  }
  // null / undefined 是规范的中性表示，不是非法输入。
  assert.strictEqual(mood.normalizeEmotion(null), null)
  assert.strictEqual(mood.normalizeEmotion(undefined), null)
})

test('全零输入规范化为 null，不会被当成均匀分布', async () => {
  const zero = mood.normalizeEmotion(emptyEmotion())
  assert.strictEqual(zero, null, '全零代表「明确中性」；返回 {0.25,0.25,0.25,0.25} 会让召回把中性当成一种情绪')
  assert.notDeepEqual(zero, { joy: 0.25, anger: 0.25, sorrow: 0.25, fear: 0.25 })

  // 会话读数和条目写入都必须走同一个规范化，而不是各写一份。
  const { sessionId, exec, binding } = setup('zeros')
  state.setSessionMood(sessionId, { emotion: emptyEmotion(), arousal: 0.35, dominance: 0 })
  assert.strictEqual(state.getSessionMood(sessionId).emotion, null, 'setSessionMood 也要把全零折成 null')

  const { id } = await memory.privateRemember({ exec, content: 'The invoice is due on the fourteenth.', title: 'invoice', emotion: emptyEmotion() })
  assert.strictEqual(entryOf(binding, id).emotion, null, '写入路径同样不得把全零存成四轴均匀分布')
})

// ---- §8 第二条：派生 valence ----

test('四个纯轴的派生 valence 方向正确且量级一致（统一系数 0.8）', () => {
  const pureAxis = (axis) => ({ ...emptyEmotion(), [axis]: 1 })

  const joyValence = mood.derivedValence(pureAxis('joy'))
  assert.ok(joyValence > 0, '纯喜悦必须投影为正，否则旧路径的快乐记忆会被推下去')
  assert.ok(close(joyValence, 0.8, 1e-12), `纯轴的系数是 0.8，实际 ${joyValence}`)

  for (const axis of ['anger', 'sorrow', 'fear']) {
    const valence = mood.derivedValence(pureAxis(axis))
    assert.ok(valence < 0, `纯 ${axis} 必须投影为负；愤怒不是「轻微正面」，它和悲伤一样往下拉`)
    assert.ok(close(Math.abs(valence), Math.abs(joyValence), 1e-12), `纯 ${axis} 的量级必须与纯 joy 一致`)
  }

  // 复合结果按 spec 的公式可复算：0.8*(joy - anger - sorrow - fear)
  assert.ok(close(mood.derivedValence({ joy: 0.5, anger: 0, sorrow: 0.5, fear: 0 }), 0, 1e-12), 'joy 0.5 + sorrow 0.5 必须互相抵消为 0')
  assert.ok(close(mood.derivedValence({ joy: 0.75, anger: 0.25, sorrow: 0, fear: 0 }), 0.4, 1e-12), '0.8*(0.75-0.25)=0.4，复合轴要能逐项复算')
  assert.ok(close(mood.derivedValence(mood.normalizeEmotion({ joy: 3, anger: 1, sorrow: 0, fear: 0 })), 0.4, 1e-12), '归一化后的构成同样要能复算')
})

// ---- §8 第三条：overlap ----

test('overlap 自反、对称、落在 [0,1]，不相交与 null 输入为 0', () => {
  const p = { joy: 0.5, anger: 0.5, sorrow: 0, fear: 0 }
  const q = { joy: 0.2, anger: 0.3, sorrow: 0.5, fear: 0 }
  const disjoint = { joy: 0, anger: 0, sorrow: 0, fear: 1 }

  assert.ok(close(mood.overlap(p, p), 1, 1e-12), '自反：同一份心情必须 100% 重叠，否则「心情一致」永远拿不到满权重')
  assert.ok(close(mood.overlap(p, q), mood.overlap(q, p), 1e-12), '对称：p 对 q 与 q 对 p 必须相等')
  assert.ok(close(mood.overlap(p, q), 0.5, 1e-12), 'sum(min(p,q)) = min(.5,.2)+min(.5,.3) = 0.5')
  assert.strictEqual(mood.overlap(p, disjoint), 0, '没有任何共同轴时不能凭空产生重叠')
  assert.strictEqual(mood.overlap(null, p), 0, '没有情绪的一侧应被视为「无信号」，而不是 0.5')
  assert.strictEqual(mood.overlap(p, null), 0)
  assert.strictEqual(mood.overlap(null, null), 0)

  for (const [left, right] of [[p, q], [p, disjoint], [q, disjoint], [p, p]]) {
    const value = mood.overlap(left, right)
    assert.ok(value >= 0 && value <= 1, `overlap 必须落在 [0,1]，实际 ${value}；它直接乘进 moodBias，越界就会放大成排序事故`)
  }
})

// ---- §8 第四条：bias 界 ----

test('dominanceBias 始终落在 [0.9,1.1]，缺失或非法值是 1 而不是 NaN', () => {
  for (const entryDominance of [-1, -0.7, -0.2, 0, 0.4, 1]) {
    for (const contextDominance of [-1, -0.3, 0, 0.6, 1]) {
      const bias = mood.dominanceBias(entryDominance, contextDominance)
      assert.ok(Number.isFinite(bias), `dominanceBias(${entryDominance}, ${contextDominance}) 不能是 NaN`)
      assert.ok(bias >= 0.9 && bias <= 1.1, `dominanceBias 必须被限制在 [0.9,1.1]，实际 ${bias}`)
    }
  }
  assert.ok(close(mood.dominanceBias(0.3, 0.3), 1.1, 1e-12), '完全同向时取上界 1.1')
  assert.ok(close(mood.dominanceBias(-1, 1), 0.9, 1e-12), '完全反向时取下界 0.9')

  assert.strictEqual(mood.dominanceBias(undefined, 0.5), 1, '旧条目没有 dominance：这是「无信号」，不能参与打分')
  assert.strictEqual(mood.dominanceBias(null, 0.5), 1, 'spec §5.1：缺失的 dominance 必须是无信号；Number(null) === 0 会把它伪装成一个真实的「零掌控」读数')
  assert.strictEqual(mood.dominanceBias(0.5, NaN), 1, '非法 dominance 必须退回 1，绝不能把 NaN 乘进分数')
  assert.strictEqual(mood.dominanceBias(Infinity, 0), 1)
})

test('召回里的 moodBias 被限制在 [0.7,1.3]', async () => {
  const { sessionId, exec } = setup('mood-bias')
  const { id } = await memory.privateRemember({
    exec,
    content: 'The kestrel ledger was found under the ninth stair.',
    title: 'kestrel ledger',
    emotion: { joy: 0, anger: 0, sorrow: 1, fear: 0 },
    arousal: 0.35,
    // dominance 取 1、会话取 0：dominanceBias 恰好是 1（|1-0|/2 = 0.5），
    // 这样三次召回的分差里只剩 moodBias，不会混进 ±10% 的掌控感项。
    dominance: 1,
  })

  // 三次召回只改会话情绪，条目本身完全不变；因此分差只能来自 moodBias。
  // purpose=automatic 会跳过 touchAccess，accessCount 不会在三次之间变动。
  async function scoreWith(moodShape) {
    state.setSessionMood(sessionId, moodShape)
    const out = await memory.privateRecall({ exec, query: 'kestrel ledger ninth stair', topK: 1, relevanceThreshold: 0, purpose: 'automatic' })
    const hit = (out.files || []).find((file) => file.name === id)
    assert.ok(hit, '同一查询必须能召回这条记忆，否则比值无从谈起')
    return hit.score
  }

  const neutral = await scoreWith({ emotion: null, arousal: 0.35, dominance: 0 })
  const congruent = await scoreWith({ emotion: { joy: 0, anger: 0, sorrow: 1, fear: 0 }, arousal: 0.35, dominance: 0 })
  const incongruent = await scoreWith({ emotion: { joy: 1, anger: 0, sorrow: 0, fear: 0 }, arousal: 0.35, dominance: 0 })

  // 条目刚写入，fade 因子 ≈ 1，所以正向重叠应拿到 1+0.3，反向重叠应拿到 1-0.3。
  const up = congruent / neutral
  const down = incongruent / neutral
  assert.ok(up >= 0.7 && up <= 1.3, `moodBias 上界必须是 1.3，实测 ${up}`)
  assert.ok(down >= 0.7 && down <= 1.3, `moodBias 下界必须是 0.7，实测 ${down}`)
  assert.ok(close(up, 1.3, 0.005), `完全重叠时应接近 1.3，实测 ${up}；偏差过大说明公式或衰减因子被改动`)
  assert.ok(close(down, 0.7, 0.005), `完全相反时应接近 0.7，实测 ${down}`)
})

// ---- §8 第五条：门控 ----

test('emotionActive 真值表：null 只关闭第一腿，高 arousal / 高 dominance 仍开启', () => {
  const baseline = { emotion: null, arousal: 0.35, dominance: 0 }
  assert.strictEqual(mood.emotionActive(baseline), false, '全基线必须是关闭状态，否则每条记忆都带着无意义的情绪乘数')
  assert.strictEqual(mood.emotionActive(), false, '默认参数同样是全基线')

  assert.strictEqual(mood.emotionActive({ ...baseline, arousal: 0.9 }), true, 'null + 高 arousal 必须开启：紧张但没有明确好坏也是一种心情')
  assert.strictEqual(mood.emotionActive({ ...baseline, arousal: 0.05 }), true, '低于基线的 arousal 同样偏离休息位')
  assert.strictEqual(mood.emotionActive({ ...baseline, dominance: 0.3 }), true, 'null + 高 dominance 必须开启')
  assert.strictEqual(mood.emotionActive({ ...baseline, dominance: -0.4 }), true, '失控方向同样算高掌控感')

  assert.strictEqual(mood.emotionActive({ ...baseline, arousal: 0.44 }), false, 'arousal 门槛是 0.1：0.44 距基线只有 0.09')
  assert.strictEqual(mood.emotionActive({ ...baseline, dominance: 0.24 }), false, 'dominance 门槛是 0.25')

  const lowShare = { joy: 0.2, anger: 0.2, sorrow: 0.2, fear: 0.2 }
  assert.strictEqual(mood.emotionActive({ ...baseline, emotion: lowShare }), false, '非空但主导 share 只有 0.2，不能算明确情绪')
  const uniform = { joy: 0.25, anger: 0.25, sorrow: 0.25, fear: 0.25 }
  assert.strictEqual(mood.emotionActive({ ...baseline, emotion: uniform }), false, '归一化后的均匀构成最大 share 是 0.25，同样低于 0.35 门槛')
  const dominant = { joy: 0.5, anger: 0.2, sorrow: 0.2, fear: 0.1 }
  assert.strictEqual(mood.emotionActive({ ...baseline, emotion: dominant }), true, '主导 share 0.5 必须开启')
})

// ---- §8 第六条：decay 边界 ----

test('moodDecay 在 fade 0.35 两侧行为稳定，清空后 arousal/dominance 仍继续衰减', () => {
  const boundary = timeAtFade(0.35)
  assert.ok(boundary !== null, '需要先构造出 Math.pow 精确等于 0.35 的时刻，才能验证「严格小于」的边界')
  const reading = { emotion: { joy: 0, anger: 0, sorrow: 1, fear: 0 }, arousal: 0.9, dominance: 0.8, at: 0 }

  const exact = mood.moodDecay(reading, boundary)
  assert.deepEqual(exact.emotion, reading.emotion, 'spec 写成严格小于：fade === 0.35 仍保留构成，<= 会在这里提前清空')
  assert.ok(close(exact.arousal, 0.35 + 0.55 * 0.35, 1e-12))
  assert.ok(close(exact.dominance, 0.8 * 0.35, 1e-12))

  const above = mood.moodDecay(reading, boundary - 60_000)
  assert.deepEqual(above.emotion, reading.emotion, 'fade 略大于 0.35 时必须保留构成')

  const below = mood.moodDecay(reading, boundary + 60_000)
  assert.strictEqual(below.emotion, null, 'fade 略小于 0.35 时必须清空构成')
  assert.ok(below.arousal > 0.35, '构成清空不等于情绪轴清空：arousal 仍要返回并高于基线')
  assert.ok(below.arousal < above.arousal, '清空后 arousal 仍在向基线衰减')
  assert.ok(below.dominance > 0 && below.dominance < above.dominance, '清空后 dominance 仍在向 0 衰减')

  const later = mood.moodDecay(reading, boundary + 60 * 60_000)
  assert.strictEqual(later.emotion, null)
  assert.ok(later.arousal < below.arousal, '更晚的时刻 arousal 必须更接近 0.35')
  assert.ok(later.dominance < below.dominance, '更晚的时刻 dominance 必须更接近 0')
})

// ---- §8 第七条：兼容 ----

test('readMood(...).valence 继续存在，旧形状的会话 mood 可读回', () => {
  const read = mood.readMood('今天太开心了，测试全部通过')
  assert.strictEqual(typeof read.valence, 'number', 'valence 是旧召回路径直接读取的字段，不能因为新增 emotion 就消失')
  assert.ok(read.valence > 0, '旧路径的语义不能变：这句话仍然读成正面')
  assert.ok('emotion' in read && 'arousal' in read && 'dominance' in read, 'spec §4.1 的四个字段必须同时返回')

  const { sessionId } = setup('compat')
  state.setSessionMood(sessionId, { valence: -0.6, arousal: 0.8 })
  const stored = state.getSessionMood(sessionId)
  assert.strictEqual(stored.valence, -0.6, '旧形状 { valence, arousal } 必须原样可读')
  assert.strictEqual(stored.arousal, 0.8)
  assert.strictEqual(stored.emotion, null, '只有 valence 的旧读数不得反推四轴')
  assert.strictEqual(typeof stored.at, 'number')
})

// ---- §8 第八条：旧条目不反推 ----

test('旧条目没有 emotion 时不反推四轴，也不产生 NaN', async () => {
  const { binding, exec, sessionId } = setup('legacy')
  const stamp = new Date().toISOString()
  const index = state.loadPrivateIndex(binding.libraryId)
  index.entries['mem-legacy-harbour'] = {
    track: 'memory',
    layer: 'long_term',
    title: 'Harbour bell at dusk',
    content: 'The harbour bell rang twice at dusk.',
    status: 'active',
    owner: 'me',
    visibility: 'shared',
    source: 'user_said',
    moodValence: -0.8,
    arousal: 0.6,
    peak: false,
    confidence: 0.8,
    createdAt: stamp,
    updatedAt: stamp,
  }
  state.savePrivateIndex(binding.libraryId, index)

  // 新路径在场（会话有四轴情绪），旧条目仍必须走 legacy valence 分流。
  state.setSessionMood(sessionId, { emotion: { joy: 0, anger: 0, sorrow: 1, fear: 0 }, arousal: 0.35, dominance: 0 })
  const out = await memory.privateRecall({ exec, query: 'harbour bell dusk', topK: 1, relevanceThreshold: 0, purpose: 'automatic' })
  const hit = (out.files || []).find((file) => file.name === 'mem-legacy-harbour')
  assert.ok(hit, '没有 emotion 的旧条目仍然必须能被召回')
  assert.ok(Number.isFinite(hit.score) && hit.score > 0, `旧条目缺 emotion/dominance 时打分不能变成 NaN，实测 ${hit.score}`)
  assert.strictEqual(hit.entry.emotion, undefined, 'spec §3.3：旧条目没有 emotion 就保持原样，不能从 moodValence 反推四轴')
  assert.strictEqual(
    state.loadPrivateIndex(binding.libraryId).entries['mem-legacy-harbour'].emotion,
    undefined,
    '召回本身也不能把推断出的构成写回索引',
  )
})

// ---- §8 第九条：显式 0 ----

test('显式 arousal: 0 与 dominance: 0 写入后读回仍是 0', async () => {
  const { exec, binding, sessionId } = setup('explicit-zero')
  const { id } = await memory.privateRemember({
    exec,
    content: 'The gauge read zero at noon.',
    title: 'gauge zero',
    arousal: 0,
    dominance: 0,
  })
  const entry = entryOf(binding, id)
  assert.strictEqual(entry.arousal, 0, 'spec §3.2：显式 0 是读数的一部分，不能被 || 0.35 覆盖')
  assert.strictEqual(entry.dominance, 0, 'dominance 的显式 0 同样不能被默认值吞掉')

  state.setSessionMood(sessionId, { valence: 0, arousal: 0, dominance: 0 })
  const stored = state.getSessionMood(sessionId)
  assert.strictEqual(stored.arousal, 0, '会话 mood 的显式 0 也必须保留')
  assert.strictEqual(stored.dominance, 0)
})

// ---- §8 最后一条：remember -> list -> update -> recall 往返 ----

test('remember 带 emotion：归一化、来源 model、moodValence 等于派生值', async () => {
  const { exec, binding } = setup('remember')
  const { id } = await memory.privateRemember({
    exec,
    content: 'We argued about the broken deploy until midnight.',
    title: 'midnight deploy',
    emotion: { joy: 0.5, anger: 0.5, sorrow: 0, fear: 0 },
  })
  const entry = entryOf(binding, id)
  assert.ok(close(shareSum(entry.emotion), 1, 1e-9), '存下来的构成必须已经归一化，读回时不能再做一次隐式缩放')
  assert.ok(close(entry.emotion.joy, 0.5, 1e-12) && close(entry.emotion.anger, 0.5, 1e-12), '0.5/0.5 归一化后仍是 0.5/0.5')
  assert.strictEqual(entry.emotionSource, 'model', '工具参数显式给了 emotion，来源必须是 model，否则审计分不清事实与推断')
  assert.ok(close(entry.moodValence, mood.derivedValence(entry.emotion), 1e-12), 'moodValence 是构成的兼容投影，必须与 derivedValence 一致')

  // 0 == 0 的断言是空洞的，再写一条非零投影的。
  const second = await memory.privateRemember({
    exec,
    content: 'The release finally shipped clean.',
    title: 'clean release',
    emotion: { joy: 0.75, anger: 0.25, sorrow: 0, fear: 0 },
  })
  assert.ok(close(entryOf(binding, second.id).moodValence, 0.4, 1e-12), '0.8*(0.75-0.25)=0.4')
})

test('update 三态：省略保留、null 清空并标 unknown、新对象整份替换', async () => {
  const { exec, binding } = setup('update')
  const { id } = await memory.privateRemember({
    exec,
    content: 'The roof leaked through the night.',
    title: 'roof leak',
    emotion: { joy: 0, anger: 0, sorrow: 0.75, fear: 0.25 },
  })
  const before = entryOf(binding, id).emotion

  await memory.privateUpdate({ exec, id, title: 'roof leak (edited)' })
  assert.deepEqual(entryOf(binding, id).emotion, before, '省略 emotion 表示保留：只改标题不能把情绪弄丢')

  await memory.privateUpdate({ exec, id, emotion: null })
  const cleared = entryOf(binding, id)
  assert.strictEqual(cleared.emotion, null, '显式 null 表示清除构成')
  assert.strictEqual(cleared.emotionSource, 'unknown', '清除后来源必须是 unknown，不能再声称是 model 读到的')

  await memory.privateUpdate({ exec, id, emotion: { joy: 1, anger: 0, sorrow: 0, fear: 0 } })
  const replaced = entryOf(binding, id)
  assert.deepEqual(replaced.emotion, { joy: 1, anger: 0, sorrow: 0, fear: 0 }, '新对象必须整份替换旧构成，不能按轴合并')
  assert.strictEqual(replaced.emotionSource, 'model')
  assert.ok(close(replaced.moodValence, 0.8, 1e-12), '替换后兼容投影要跟着重算')
})

test('update 投影：构成优先、显式 null 夹取旧投影、二值省略不动字段', async () => {
  const { exec, binding } = setup('update-projection')
  const joy = { joy: 1, anger: 0, sorrow: 0, fear: 0 }
  const { id } = await memory.privateRemember({
    exec, content: 'The orchard opened in spring.', title: 'joy entry', emotion: joy,
  })

  // 只改 moodValence 不得把纯 joy 的四轴翻成矛盾的旧投影；投影仍由构成派生。
  const touched = await memory.privateUpdate({ exec, id, moodValence: -0.8 })
  const contradicted = entryOf(binding, touched.id)
  assert.deepEqual(contradicted.emotion, joy, '省略 emotion 时四轴必须原样保留')
  assert.strictEqual(contradicted.emotionSource, 'model', '回读来源仍应是写入时的 model')
  assert.ok(close(contradicted.moodValence, 0.8, 1e-12), '纯 joy 的旧投影必须由构成派生为 0.8，不能被 -0.8 覆盖')

  // 显式 null 清除构成、来源置 unknown；显式旧投影夹到 [-1,1]，7 必须变 1。
  const cleared = await memory.privateUpdate({ exec, id, emotion: null, moodValence: 7 })
  const clearedEntry = entryOf(binding, cleared.id)
  assert.strictEqual(clearedEntry.emotion, null, '显式 null 清除构成')
  assert.strictEqual(clearedEntry.emotionSource, 'unknown', '清除后来源必须是 unknown')
  assert.strictEqual(clearedEntry.moodValence, 1, 'emotion:null 且 moodValence:7 的旧投影必须夹到 1，不能存 7')

  // 显式 null 不带旧投影时归零，不回填任何历史投影值。
  const clearedZero = await memory.privateUpdate({ exec, id, emotion: null })
  assert.strictEqual(entryOf(binding, clearedZero.id).moodValence, 0, 'emotion:null 且无 moodValence 时旧投影归 0')

  // 显式对象以四轴为准：即便同时给 moodValence:1，也按构成派生（纯 anger → -0.8）。
  const angry = { joy: 0, anger: 1, sorrow: 0, fear: 0 }
  const replaced = await memory.privateUpdate({ exec, id, emotion: angry, moodValence: 1 })
  const replacedEntry = entryOf(binding, replaced.id)
  assert.deepEqual(replacedEntry.emotion, angry, '显式对象整份替换构成')
  assert.strictEqual(replacedEntry.emotionSource, 'model', '显式对象来源是 model')
  assert.ok(close(replacedEntry.moodValence, -0.8, 1e-12), '纯 anger 的派生投影是 -0.8，moodValence:1 不覆盖')

  // 两者都省略：完全不动这些字段，也不回填历史值。
  const untouched = entryOf(binding, id)
  const titleOnly = await memory.privateUpdate({ exec, id, title: 'joy entry (retitled)' })
  const afterTitle = entryOf(binding, titleOnly.id)
  assert.deepEqual(afterTitle.emotion, untouched.emotion, '省略 emotion 不动构成')
  assert.strictEqual(afterTitle.moodValence, untouched.moodValence, '省略 moodValence 不动旧投影')
  assert.strictEqual(afterTitle.emotionSource, untouched.emotionSource, '省略时不改写来源')
})

test('update 旧条目：没有四轴时 moodValence 仍可编辑并夹到 [-1,1]', async () => {
  const { exec, binding } = setup('update-legacy-valence')
  const { id } = await memory.privateRemember({
    exec, content: 'The invoice is due on the fourteenth.', title: 'legacy entry',
  })
  const seeded = entryOf(binding, id)
  assert.strictEqual(seeded.emotion, null, '正文无可读情绪，条目没有四轴')
  assert.strictEqual(seeded.emotionSource, 'unknown')

  const edited = await memory.privateUpdate({ exec, id, moodValence: -0.33 })
  const editedEntry = entryOf(binding, edited.id)
  assert.strictEqual(editedEntry.emotion, null, '编辑旧投影不应凭空生成四轴')
  assert.ok(close(editedEntry.moodValence, -0.33, 1e-12), '无四轴时旧单值可编辑保留')

  const clamped = await memory.privateUpdate({ exec, id, moodValence: 5 })
  assert.strictEqual(entryOf(binding, clamped.id).moodValence, 1, '无四轴时越界旧单值夹到 1')
})

test('update 显式 arousal:0 按 0 计算 accuracy，而不是回落到基线', async () => {
  const { exec, binding } = setup('update-accuracy-zero')
  const { id } = await memory.privateRemember({
    exec, content: 'The room went still.', title: 'still room', confidence: 0.6, arousal: 0.9,
  })
  const restful = await memory.privateUpdate({ exec, id, arousal: 0 })
  const readback = entryOf(binding, restful.id)
  assert.strictEqual(readback.arousal, 0, '显式 arousal:0 必须存成 0')
  assert.equal(readback.accuracy, memory.accuracyOf({ peak: false, arousal: 0, confidence: 0.6 }), 'accuracy 必须按显式 arousal:0 计算')
})

test('update 的非法 emotion 必须 reject，错误含 emotion，且不留下半截修改', async () => {
  const { exec, binding } = setup('update-bad')
  const { id } = await memory.privateRemember({
    exec,
    content: 'The invoice arrived twice.',
    title: 'invoice twice',
    emotion: { joy: 0, anger: 0, sorrow: 1, fear: 0 },
  })
  const before = entryOf(binding, id).emotion

  await assert.rejects(
    () => memory.privateUpdate({ exec, id, emotion: { joy: 1, anger: -1, sorrow: 0, fear: 0 } }),
    /emotion/,
    'spec §3.1：负数份额只能拒绝，不能 clamp 成合法值；错误信息必须点明 emotion',
  )
  assert.deepEqual(entryOf(binding, id).emotion, before, '被拒绝的更新不能改动已存构成')
})

test('about_project 的条目在没有显式 emotion 时保持中性', async () => {
  const { exec, binding, sessionId } = setup('project')
  // 会话此刻很兴奋：工程事实仍然不能被染色。
  state.setSessionMood(sessionId, { emotion: { joy: 1, anger: 0, sorrow: 0, fear: 0 }, arousal: 0.9, dominance: 0.5 })

  const { id } = await memory.privateRemember({
    exec,
    content: 'Node 22 的构建终于通过了，我特别开心。',
    title: 'build green on Node 22',
    owner: 'about_project',
  })
  const entry = entryOf(binding, id)
  assert.strictEqual(entry.emotion, null, 'spec §6.1/§6.3：工程事实固定中性；bug 难修不是项目在难过')
  assert.strictEqual(entry.emotionSource, 'unknown', '没有证据就必须标 unknown，不能借会话心情冒充推断')
  assert.strictEqual(entry.dominance, 0, '工程事实不继承会话的掌控感')
  assert.strictEqual(entry.arousal, mood.BASE_AROUSAL, '工程事实不泄露会话的 arousal，必须回到 0.35')
  assert.strictEqual(entry.moodValence, 0, '中性兼容投影必须正好是 0，而不是会话 valence')
})

test('remember 的显式 emotion: null 表示明确中性（spec §6.1），不继承会话心情', async () => {
  const { exec, binding, sessionId } = setup('remember-null')
  state.setSessionMood(sessionId, { emotion: { joy: 1, anger: 0, sorrow: 0, fear: 0 }, arousal: 0.9, dominance: 0.4 })

  const { id } = await memory.privateRemember({
    exec,
    content: 'The build passed.',
    title: 'build passed',
    emotion: null,
  })
  assert.strictEqual(
    entryOf(binding, id).emotion,
    null,
    'spec §6.1：省略=继承、null=明确中性。把 null 当成省略会把整理时的心情写进事件本身',
  )
})

// ---- §6.3 事件与会话的情绪来源 ----

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const SORROW = { joy: 0, anger: 0, sorrow: 1, fear: 0 }
const JOY = { joy: 1, anger: 0, sorrow: 0, fear: 0 }

test('coding 域省略 owner：不继承会话心情（严格中性），但仍允许正文/显式情绪', async () => {
  const { binding, exec, sessionId } = setup('coding-owner-omitted')
  // 会话此刻是新鲜的强烈悲伤；旧的 resolveEntryEmotion 会把这条技术事实染成悲伤。
  setMoodAged(sessionId, { emotion: SORROW, arousal: 0.9, dominance: 0.6 }, 0)

  const neutral = await memory.privateRemember({
    exec, title: 'gzip level',
    content: 'The packer now uses ZIP_DEFLATED level 9 and passes the integrity check.',
  })
  const neutralEntry = entryOf(binding, neutral.id)
  assert.strictEqual(neutralEntry.owner, 'me', '省略 owner 时最终 owner 仍是 me，只是不继承会话心情')
  assert.strictEqual(neutralEntry.emotion, null, 'coding 域省略 owner 时技术事实必须保持中性')
  assert.strictEqual(neutralEntry.emotionSource, 'unknown', '没有证据只能是 unknown（spec §6.3）')
  assert.strictEqual(neutralEntry.dominance, 0, '不能把会话的掌控感泄进工程事实')
  assert.strictEqual(neutralEntry.arousal, mood.BASE_AROUSAL, '中性 arousal 必须回到基线 0.35')
  assert.strictEqual(neutralEntry.moodValence, 0, '中性兼容投影必须是 0')

  const positive = '今天收到朋友送的面包，太开心了！'
  const bodyEntry = entryOf(binding, (await memory.privateRemember({ exec, title: 'bread', content: positive })).id)
  assert.deepEqual(bodyEntry.emotion, JOY, 'coding 域省略 owner 仍允许正文情绪')
  assert.equal(bodyEntry.arousal, 0.75, '强度遵循事件本身，不从会话补值')
  assert.equal(bodyEntry.dominance, 0)
  assert.strictEqual(bodyEntry.emotionSource, 'content', '正文读出的情绪来源必须是 content')
})

test('明确 me/us/about_user 的个人体验保留继承，其他域不按 coding 一刀切', async () => {
  const personal = setup('coding-personal')
  setMoodAged(personal.sessionId, { emotion: SORROW, arousal: 0.9, dominance: 0.6 }, 0)
  const personalEntry = entryOf(personal.binding, (await memory.privateRemember({
    exec: personal.exec, title: 'felt tired', content: 'It was a long day.', owner: 'about_user',
  })).id)
  assert.deepEqual(personalEntry.emotion, SORROW, 'about_user 是个人体验，保留既有会话继承')
  assert.strictEqual(personalEntry.emotionSource, 'session')

  const general = setup('general-omitted')
  state.setSessionBinding(general.sessionId, { domainOverride: 'general', domainSource: 'chosen' })
  setMoodAged(general.sessionId, { emotion: SORROW, arousal: 0.6, dominance: 0 }, 0)
  const generalEntry = entryOf(general.binding, (await memory.privateRemember({
    exec: general.exec, title: 'mood lens', content: 'The hallway stayed quiet.',
  })).id)
  assert.deepEqual(generalEntry.emotion, SORROW, '其他域省略 owner 不该被一刀切地禁止继承')
  assert.strictEqual(generalEntry.emotionSource, 'session')
})

test('会话心情按真实当前时间衰减：90 分钟仍可用（辅助轴同步衰减），3h/24h 过期转中性', async () => {
  const ninety = setup('decay-90')
  setMoodAged(ninety.sessionId, { emotion: SORROW, arousal: 0.9, dominance: 0.6 }, 90 * MINUTE)
  const agedEntry = entryOf(ninety.binding, (await memory.privateRemember({
    exec: ninety.exec, title: 'hour and a half', content: 'Nothing happens here.', owner: 'me',
  })).id)
  assert.deepEqual(agedEntry.emotion, SORROW, '90 分钟 fade≈0.5 > 0.35，构成仍保留')
  assert.strictEqual(agedEntry.emotionSource, 'session')
  assert.equal(agedEntry.moodValence, -0.8, '四轴构成未过期时，投影仍从构成派生')
  assert.ok(close(agedEntry.arousal, mood.BASE_AROUSAL + (0.9 - mood.BASE_AROUSAL) * 0.5, 1e-2), `90 分钟 arousal 应衰减到约 0.625，实测 ${agedEntry.arousal}`)
  assert.ok(close(agedEntry.dominance, 0.6 * 0.5, 1e-2), `90 分钟 dominance 应减半到约 0.3，实测 ${agedEntry.dominance}`)

  for (const [label, age] of [['3h', 3 * HOUR], ['24h', 24 * HOUR]]) {
    const stale = setup('decay-' + label)
    setMoodAged(stale.sessionId, { emotion: SORROW, arousal: 0.9, dominance: 0.6 }, age)
    const entry = entryOf(stale.binding, (await memory.privateRemember({
      exec: stale.exec, title: 'stale ' + label, content: 'The invoice is due on the fourteenth.', owner: 'me',
      observedAt: new Date(Date.now() - age).toISOString(),
    })).id)
    assert.strictEqual(entry.emotion, null, `${label} 过期的四轴必须清空`)
    assert.strictEqual(entry.emotionSource, 'unknown', `${label} 过期且无正文依据时来源是 unknown`)
    assert.strictEqual(entry.dominance, 0, `${label} 过期后 dominance 必须是 0`)
    assert.strictEqual(entry.arousal, mood.BASE_AROUSAL, `${label} 过期后 arousal 必须回到 0.35`)
    assert.strictEqual(entry.moodValence, 0, `${label} 过期后 moodValence 必须是 0`)
  }
})

test('显式输入保留、显式覆盖优先、emotionSource 不可由调用方伪造', async () => {
  const explicit = setup('explicit-inputs')
  setMoodAged(explicit.sessionId, { emotion: SORROW, arousal: 0.9, dominance: 0.6 }, 0)

  // 矛盾输入：显式四轴在场时，旧 moodValence 参数不覆盖派生投影（§4.3）；伪造 emotionSource 无效。
  const joyEntry = entryOf(explicit.binding, (await memory.privateRemember({
    exec: explicit.exec, title: 'joy wins', content: 'The orchard opened in spring.',
    owner: 'me', emotion: JOY, moodValence: -0.7, emotionSource: 'session',
  })).id)
  assert.deepEqual(joyEntry.emotion, JOY, '显式情绪应覆盖会话的悲伤')
  assert.strictEqual(joyEntry.emotionSource, 'model', '审计来源由系统解析，调用方 emotionSource 无效')
  assert.ok(close(joyEntry.moodValence, 0.8, 1e-12), '四轴在场时矛盾旧 moodValence 不覆盖派生值（JOY→0.8）')

  const neutralEntry = entryOf(explicit.binding, (await memory.privateRemember({
    exec: explicit.exec, title: 'neutral wins', content: 'The kettle cooled on the counter.',
    owner: 'me', emotion: null, moodValence: 0.7, emotionSource: 'session',
  })).id)
  assert.strictEqual(neutralEntry.emotion, null, '显式 null 是明确中性')
  assert.strictEqual(neutralEntry.emotionSource, 'model', '显式 null 由模型给出，来源是 model')
  assert.strictEqual(neutralEntry.moodValence, 0, '显式中性时旧 moodValence 不得覆盖为 0.7')
  assert.equal(neutralEntry.arousal, mood.BASE_AROUSAL)
  assert.equal(neutralEntry.dominance, 0)

  const zeroEntry = entryOf(explicit.binding, (await memory.privateRemember({
    exec: explicit.exec, title: 'zero wins', content: 'A ledger sits on the shelf.',
    owner: 'me', emotion: emptyEmotion(), moodValence: 0.7,
  })).id)
  assert.strictEqual(zeroEntry.emotion, null, '全零对象规范化为 null')
  assert.equal(zeroEntry.emotionSource, 'model')
  assert.equal(zeroEntry.arousal, mood.BASE_AROUSAL)
  assert.equal(zeroEntry.dominance, 0)
  assert.strictEqual(zeroEntry.moodValence, 0, '全零中性时旧 moodValence 不得覆盖')

  const overrideEntry = entryOf(explicit.binding, (await memory.privateRemember({
    exec: explicit.exec, title: 'override aux', content: 'Rain tapped the window.',
    owner: 'me', arousal: 0, dominance: 0,
  })).id)
  assert.deepEqual(overrideEntry.emotion, SORROW, '情绪省略时仍按会话继承')
  assert.strictEqual(overrideEntry.arousal, 0, '显式 arousal=0 必须保留')
  assert.strictEqual(overrideEntry.dominance, 0, '显式 dominance=0 必须保留')

  await assert.rejects(
    () => memory.privateRemember({ exec: explicit.exec, title: 'bad owner', content: 'x', owner: null }),
    /owner/,
    'owner:null 仍是非法输入；只有 undefined 才算省略',
  )

  // 只有在「无四轴、未显式标中性」时，旧 moodValence 参数才生效。
  const valenceEntry = entryOf(explicit.binding, (await memory.privateRemember({
    exec: explicit.exec, title: 'legacy valence param', content: 'The invoice is due on the fourteenth.', moodValence: 0.3,
  })).id)
  assert.ok(close(valenceEntry.moodValence, 0.3, 1e-9), '无四轴时显式旧 moodValence 参数必须保留')
})

test('无戳 / 旧单值会话 mood 只服务召回，不转存进新记忆（无来源严格中性）', async () => {
  // 无 at 的 mood：写入必须当它不可用。
  const noStamp = setup('no-stamp')
  state.setSessionBinding(noStamp.sessionId, { mood: { emotion: SORROW, arousal: 0.9, dominance: 0.6 } })
  const noStampEntry = entryOf(noStamp.binding, (await memory.privateRemember({
    exec: noStamp.exec, title: 'no stamp', content: 'The invoice is due on the fourteenth.', owner: 'me',
  })).id)
  assert.strictEqual(noStampEntry.emotion, null, '无时间戳的 mood 不能污染写入')
  assert.strictEqual(noStampEntry.emotionSource, 'unknown')
  assert.strictEqual(noStampEntry.arousal, mood.BASE_AROUSAL, '无戳 mood 的 arousal 不能转存')
  assert.strictEqual(noStampEntry.moodValence, 0, '无戳 mood 的 valence 不能转存')

  // 会话 mood 全零（emotion 全 0）等同无四轴：走正文，而不是把 0 当情绪。
  const zeroMood = setup('session-zero')
  state.setSessionBinding(zeroMood.sessionId, { mood: { emotion: emptyEmotion(), arousal: 0.9, dominance: 0.5, at: Date.now() } })
  const zeroMoodEntry = entryOf(zeroMood.binding, (await memory.privateRemember({
    exec: zeroMood.exec, title: 'zero session', content: '今天收到朋友送的面包，太开心了！', owner: 'me',
  })).id)
  assert.ok(zeroMoodEntry.emotion && zeroMoodEntry.emotion.joy > 0, '全零会话心情视为无四轴，应走正文')
  assert.strictEqual(zeroMoodEntry.emotionSource, 'content', '全零会话不把 arousal/dominance 当情绪证据，正文来源是 content')

  // 旧单值（只有 valence）会话：写入严格中性，不把 arousal/valence 搬进无依据的新记忆。
  const legacy = setup('legacy-single-value')
  setMoodAged(legacy.sessionId, { valence: -0.6, arousal: 0.8 }, 0)
  const { id } = await memory.privateRemember({
    exec: legacy.exec, title: 'legacy single', content: 'The invoice is due on the fourteenth.', owner: 'me',
  })
  const legacyEntry = entryOf(legacy.binding, id)
  assert.strictEqual(legacyEntry.emotion, null, '旧单值会话不得反推四轴')
  assert.strictEqual(legacyEntry.emotionSource, 'unknown', '写入没有四轴来源，只能 unknown')
  assert.strictEqual(legacyEntry.arousal, mood.BASE_AROUSAL, '旧单值 arousal 不能转存新记忆')
  assert.strictEqual(legacyEntry.moodValence, 0, '旧单值 valence 不能转存新记忆')
  // 但读取/召回仍在：state 里旧 valence 保留，召回给出有限分数。
  assert.strictEqual(state.getSessionMood(legacy.sessionId).valence, -0.6, '旧 valence 仍可读回（只读兼容）')
  const recalled = await memory.privateRecall({ exec: legacy.exec, query: 'invoice due fourteenth', topK: 1, relevanceThreshold: 0, purpose: 'automatic' })
  const hit = recalled.files.find(file => file.name === id)
  assert.ok(hit, '旧会话仍能召回新写入的条目')
  assert.ok(Number.isFinite(hit.score), '旧 valence 只走召回兼容路径')
})
