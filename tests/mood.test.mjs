import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-mood-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const state = await import('../lib/state.js')
const mood = await import('../lib/mood.js')
const { normalizeSalientDate } = await import('../lib/memory.js')
const inject = await import('../lib/inject.js')

test.after(() => {
  state.flushState()
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test('readMood signs the present state without reading meaning', () => {
  assert.ok(mood.readMood('今天太开心了，测试全部通过').valence > 0)
  assert.ok(mood.readMood('我很难受，一点都跑不起来').valence < 0)
  assert.equal(mood.readMood('把 index.js 里的 import 改成相对路径').valence, 0)
})

test('single-char affect words do not fire inside neutral compounds', () => {
  const neutral = [
    '视频脚本要求：前 4 幕讲清特点，语气谦虚，总时长三分半',
    '整条片子全是过日子：蒸笼、纸箱、快递点，烟火气很足',
    '这个问题有点困难，累计跑了三次基准测试',
    '这段时间积累了不少经验，别被拖累',
    '他恐怕来不了，哪怕提前说',
    '这让人困扰，也很困惑，陷入困境',
    '你困了自己会睡',
    '空气', '运气', '帅气', '力气', '麻烦', '别客气', '好气色', '有点麻烦',
    '不满足条件', '哪怕死了', '恐怕出事', '很困难', '累积', '我累计',
    '很气派', '我儿子很气派', '请求超时，需求待确认',
  ]
  for (const text of neutral) {
    assert.equal(mood.readMood(text).emotion, null, `neutral compound must not read as emotion: ${text}`)
  }
  const weather = mood.readMood('今天天气不错，对方挺客气的')
  assert.ok(weather.valence >= 0, 'pleasant weather + politeness must not read as negative')
  assert.equal(weather.emotion ? weather.emotion.anger : 0, 0, 'weather/客气 must not feed the anger axis')

  const script = mood.readMood('视频脚本要求：前 4 幕讲清特点，语气谦虚，总时长三分半')
  assert.equal(script.emotion, null)
  assert.equal(script.dominance, 0, '要求/需求 must not trip low dominance')
  assert.equal(mood.emotionActive(script), false, 'neutral instruction must not activate emotion')
  assert.ok(mood.readMood('求你别走').dominance < 0, '求你 keeps a reliable low-dominance cue')
  assert.ok(mood.readMood('在线求助').dominance < 0, '求助 keeps a reliable low-dominance cue')
})

test('explicit and standalone single-char affect words still read', () => {
  const cases = [
    ['好气', 'anger'], ['很气', 'anger'], ['生气', 'anger'], ['好烦', 'anger'], ['问就烦', 'anger'],
    ['烦恼', 'anger'], ['烦躁', 'anger'],
    ['气', 'anger'], ['烦', 'anger'], ['气。', 'anger'], ['烦！', 'anger'],
    ['我很累', 'sorrow'], ['心累', 'sorrow'], ['累', 'sorrow'], ['困', 'sorrow'], ['累。', 'sorrow'], ['困！', 'sorrow'],
    ['我累了', 'sorrow'], ['我困了', 'sorrow'], ['我好累', 'sorrow'], ['劳累', 'sorrow'],
    ['我有点儿累', 'sorrow'], ['我有点儿困', 'sorrow'], ['今天累死了', 'sorrow'],
    ['我今天累了', 'sorrow'], ['我今天困了', 'sorrow'],
    ['我怕黑', 'fear'], ['我最怕', 'fear'], ['好慌', 'fear'], ['不敢', 'fear'],
    ['我怕你', 'fear'],
  ]
  for (const [text, axis] of cases) {
    const emotion = mood.readMood(text).emotion
    assert.ok(emotion, `${text} must read as emotion`)
    assert.equal(emotion[axis], 1, `${text} must be a pure ${axis} reading, got ${JSON.stringify(emotion)}`)
  }
  const angryShaking = mood.readMood('气得发抖').emotion
  assert.ok(angryShaking && angryShaking.anger > 0, '气得发抖 keeps anger (fear may accompany it)')
  const indignant = mood.readMood('不甘').emotion
  assert.ok(indignant && indignant.anger > indignant.sorrow, '不甘 keeps its anger-dominant compound preset')
  const wronged = mood.readMood('委屈').emotion
  assert.ok(wronged && wronged.sorrow > wronged.anger, '委屈 keeps its sorrow-dominant compound preset')
})

test('negated negative words read neutral instead of strong negative', () => {
  const neutral = [
    '我这边不困，也不需要睡',
    '不累，别担心，不慌',
    '不怕，不气了，不委屈',
    '不烦', '不失望', '不紧张', '不担心', '没生气', '没难过',
    '并不生气', '一点也不慌', '没有担心', '不害怕', '不太困',
    '一点也不担心', '没那么累', '不是特别担心',
  ]
  for (const text of neutral) {
    assert.equal(mood.readMood(text).emotion, null, `negated emotion must read neutral: ${text}`)
  }
})

test('multi-char affect words survive single-char tightening', () => {
  const restored = [
    ['我感到气愤', 'anger'], ['今天很愤怒', 'anger'],
    ['今天心烦', 'anger'], ['这事让我心烦意乱', 'anger'],
    ['这让我感到疲累', 'sorrow'], ['又累又困', 'sorrow'], ['常常犯困', 'sorrow'],
    ['我心里发慌', 'fear'], ['好慌张', 'fear'], ['我感到慌张', 'fear'],
  ]
  for (const [text, axis] of restored) {
    const emotion = mood.readMood(text).emotion
    assert.ok(emotion, `${text} must read as emotion`)
    assert.equal(emotion[axis], 1, `${text} must be a pure ${axis} reading, got ${JSON.stringify(emotion)}`)
  }
  // Restoring the multi-char forms must not re-open a bare single character.
  for (const text of ['气体', '气象预报', '很气派', '累计测试', '有困难', '恐怕来不了']) {
    assert.equal(mood.readMood(text).emotion, null, `bare single char must stay closed: ${text}`)
  }
})

test('lexified and opinion negations stay neutral without erasing real feeling', () => {
  const neutral = [
    '没必要担心', '不需要担心', '不必担心', '请勿担心', '无需担心', '无须担心',
    '我并不觉得难过', '我不觉得很难过', '我并不觉得开心', '这点不值得担心',
    'I am not very angry', 'I am not really sad', 'I am not particularly sad',
  ]
  for (const text of neutral) {
    assert.equal(mood.readMood(text).emotion, null, `negated fear/opinion must read neutral: ${text}`)
  }

  // Negating one clause must not cancel a genuine emotion elsewhere in the sentence.
  const reassuranceThenJoy = mood.readMood('我不需要担心，今天非常开心')
  assert.ok(reassuranceThenJoy.emotion && reassuranceThenJoy.emotion.joy > 0.9, 'real joy survives a negated 担心 clause')
  assert.equal(reassuranceThenJoy.emotion.fear, 0, '不需要担心 must not leave residual fear')

  // A qualified positive need not mean sorrow, but it must not count as joy.
  for (const text of ['我不是很开心', '我没那么开心', '我不是很高兴']) {
    const reading = mood.readMood(text)
    assert.ok(reading.valence <= 0, `${text} must not read as positive`)
    assert.equal(reading.emotion ? reading.emotion.joy : 0, 0, `${text} must not feed the joy axis`)
  }

  // Preserved behaviors the tighter rules must not disturb.
  assert.ok(mood.readMood('我今天不开心').valence < 0, 'original 不开心 stays negative')
  const neverHappy = mood.readMood('我从来没这么开心过')
  assert.ok(neverHappy.emotion && neverHappy.emotion.joy > 0.9, '从来没这么开心 stays emphatic joy')
  assert.equal(mood.readMood('我从来没有那么开心过').emotion?.joy, 1)
  const neverSad = mood.readMood('我从来没有这么难过')
  assert.ok(neverSad.emotion && neverSad.emotion.sorrow > 0.9, '从来没有这么难过 keeps its sorrow')
  const mixed = mood.readMood('别担心，我还是很难过')
  assert.equal(mixed.emotion ? mixed.emotion.fear : 0, 0, 'negated 担心 stays neutral')
  assert.ok(mixed.emotion && mixed.emotion.sorrow > 0, '难过 in the same sentence still reads sorrow')
})

test('technical 不安 and request verbs do not fake fear or low control', () => {
  for (const text of ['这个地址不安全', '他不安装任何插件', '不安排任务', '不要写不安全的内容']) {
    const reading = mood.readMood(text)
    assert.equal(reading.emotion, null, `不安 split across a technical word must not read fear: ${text}`)
  }
  for (const text of ['请求帮助', '要完成用户要求你做的任务', '收到你的请求']) {
    assert.equal(mood.readMood(text).dominance, 0, `task-neutral 请求/要求 must not read as low control: ${text}`)
  }

  // Genuine unease and genuine help-seeking stay.
  assert.ok(mood.readMood('真令人不安').emotion.fear > 0, 'real 令人不安 keeps fear')
  assert.ok(mood.readMood('我有点不安').emotion.fear > 0, 'standing 不安 keeps fear')
  for (const text of ['我是来求助的', '在线求助', '求你别走']) {
    assert.ok(mood.readMood(text).dominance < 0, `genuine help-seeking keeps low control: ${text}`)
  }
})

test('repeated punctuation raises arousal only on the emotion clause it follows', () => {
  assert.equal(mood.readMood('我很难过').arousal, mood.BASE_AROUSAL, 'no punctuation stays at the resting arousal')
  assert.equal(mood.readMood('我很难过！！！').arousal, 0.8, 'repeated ! after a real emotion clause hits the 0.8 peak')
  assert.equal(mood.readMood('我很难过！').arousal, mood.BASE_AROUSAL, 'a single ! does not cross the repeated-punctuation threshold')
  assert.equal(mood.readMood('今天很开心！！').arousal, 0.8, 'repeated ! after joy hits the 0.8 peak')
  assert.equal(mood.readMood('I feel sad!?').arousal, 0.8, 'mixed repeated !? counts as emphatic punctuation')

  const neutralFirst = mood.readMood('文件！！我很难过。')
  assert.ok(neutralFirst.emotion && neutralFirst.emotion.sorrow === 1, 'the real emotion is still read')
  assert.equal(neutralFirst.arousal, mood.BASE_AROUSAL, 'punctuation on a neutral clause must not raise another clause')
  assert.equal(mood.readMood('我今天很开心，累计超时 20 分钟！！').arousal, mood.BASE_AROUSAL)
  assert.equal(mood.readMood('我不太紧张，今天很开心。').arousal, mood.BASE_AROUSAL)

  assert.equal(mood.readMood('不难过！！！').emotion, null, 'negated clause with !!! stays neutral')
  assert.equal(mood.readMood('“我很难过！！！”').emotion, null, 'quoted !!! is ignored with the quote')

  const punctuationBefore = mood.readMood('我？！？很开心')
  assert.ok(punctuationBefore.emotion && punctuationBefore.emotion.joy > 0.9, 'joy survives punctuation before it')
  assert.equal(punctuationBefore.arousal, mood.BASE_AROUSAL, 'punctuation before the emotion does not raise arousal')

  const mixed = mood.readMood('我很难过，而且很开心！！')
  assert.ok(mixed.emotion && mixed.emotion.joy > 0 && mixed.emotion.sorrow > 0, 'both feelings remain in a mixed message')
  assert.equal(mixed.arousal, 0.8, 'the trailing !! belongs to the joy clause and raises arousal')

  // The original intensity threshold is untouched: 太 alone is still 0.75, not 0.8.
  assert.equal(mood.readMood('今天太开心了').arousal, 0.75, 'intensity-word arousal stays at its prior 0.75 peak')

  const negatedThenReal = mood.readMood('不难过！！！但我很累')
  assert.ok(negatedThenReal.emotion && negatedThenReal.emotion.sorrow > 0, 'the real 累 still reads sorrow')
  assert.equal(negatedThenReal.arousal, mood.BASE_AROUSAL, '!!! on the negated clause does not raise the real emotion')
})

test('negation only clears the negated word, not real emotion nearby', () => {
  const tired = mood.readMood('不困，但很累')
  assert.ok(tired.emotion && tired.emotion.sorrow === 1, 'negated 困 must not clear 很累')
  assert.equal(tired.emotion.anger, 0)

  const sad = mood.readMood('别担心，我还是很难过')
  assert.ok(sad.emotion && sad.emotion.sorrow > 0.5, 'negated 担心 must not clear 难过')
  assert.ok(sad.valence < 0)

  const letdown = mood.readMood('并不生气，只是有点失望')
  assert.equal(letdown.emotion ? letdown.emotion.anger : 0, 0, 'negated 生气 stays neutral')
  assert.ok(letdown.emotion && letdown.emotion.sorrow > 0, '失望 in the next clause survives')

  const calmButSad = mood.readMood('我一点也不慌，但是很难过')
  assert.equal(calmButSad.emotion ? calmButSad.emotion.fear : 0, 0, 'negated 慌 stays neutral')
  assert.ok(calmButSad.emotion && calmButSad.emotion.sorrow > 0, '难过 survives the next clause')

  const annoyed = mood.readMood('不累，但心里有点气')
  assert.equal(annoyed.emotion ? annoyed.emotion.sorrow : 0, 0, 'negated 累 stays neutral')
  assert.ok(annoyed.emotion && annoyed.emotion.anger > 0, '有点气 still reads anger')

  const notOnly = mood.readMood('不但开心，而且很期待')
  assert.ok(notOnly.emotion && notOnly.emotion.joy > 0.9, '不但 is not a negation of the joy that follows')

  const happyAnyway = mood.readMood('别担心，我很开心')
  assert.equal(happyAnyway.emotion ? happyAnyway.emotion.fear : 0, 0, '别担心 must not clear the joy clause')
  assert.ok(happyAnyway.emotion && happyAnyway.emotion.joy > 0.9, '我很开心 survives a separate negated clause')

  const neverThisHappy = mood.readMood('我从没这么开心过')
  assert.ok(neverThisHappy.emotion && neverThisHappy.emotion.joy > 0.9, '从没这么开心 is emphatic joy, not a negation')

  const neverThisSad = mood.readMood('我从没这么难过')
  assert.ok(neverThisSad.emotion && neverThisSad.emotion.sorrow > 0.9, '从没这么难过 keeps its sorrow')

  const neverThisSadLong = mood.readMood('我从来没有这么难过')
  assert.ok(neverThisSadLong.emotion && neverThisSadLong.emotion.sorrow > 0.9, '从来没有这么难过 keeps its emphasis')

  const neverThisAngryLong = mood.readMood('我从来没有这么生气过')
  assert.ok(neverThisAngryLong.emotion && neverThisAngryLong.emotion.anger > 0.9, '从来没有这么生气 keeps its emphasis')

  assert.ok(mood.readMood('我今天不开心').valence < 0, 'original 不开心 stays negative')
  assert.ok(mood.readMood('我不太开心').valence < 0, '不太开心 follows the negative path')
  assert.ok(mood.readMood('我不舒服').valence < 0, '不舒服 follows the negative path')
})

test('English affect, English negation and quoted text keep prior behavior', () => {
  assert.ok(mood.readMood('I feel very sad today').emotion.sorrow > 0.9)
  assert.ok(mood.readMood('I am so angry right now').emotion.anger > 0.9)
  assert.ok(mood.readMood('I am worried about it').emotion.fear > 0.9)
  assert.ok(mood.readMood('I FEEL SAD TODAY').emotion.sorrow > 0.9, 'English matching is case-insensitive')
  assert.ok(mood.readMood('I am SO ANGRY').emotion.anger > 0.9, 'uppercase angry is a real expression')
  assert.ok(mood.readMood('this is HATE').emotion.anger > 0.9, 'uppercase hate is a real expression')
  assert.ok(mood.readMood('I am WORRIED').emotion.fear > 0.9, 'uppercase worried is a real expression')
  assert.equal(mood.readMood('whatever').emotion, null, 'whatever must not contain hate')
  assert.equal(mood.readMood('saddle').emotion, null, 'saddle must not contain sad')
  assert.equal(mood.readMood('const hateoas = true').emotion, null, 'identifiers like hateoas must not read as hate')
  assert.equal(mood.readMood('I am not sad').emotion, null, 'English negation clears sad')
  assert.ok(mood.readMood("I don't like this").valence < 0, 'negated English positive still reads negative')
  assert.ok(mood.readMood('他说“开心极了”，但我没有这种感觉。').valence <= 0, 'quoted joy is ignored')
})

test('不可能/怎么可能 double negation cancels without inventing emotion', () => {
  // Outer negation + inner 不 = double negation: the negative feeling holds.
  for (const text of ['我不可能不担心', '这件事我不可能不害怕', '不可能不担心']) {
    const reading = mood.readMood(text)
    assert.ok(reading.emotion && reading.emotion.fear > 0.9, `${text} must read fear`)
  }
  // Double negation of a negated positive cancels back out; it must not read as sorrow.
  for (const text of ['我不可能不开心', '我怎么可能不开心']) {
    assert.equal(mood.readMood(text).emotion?.joy, 1, `${text} affirms joy`)
  }
  // A single outer negation of a bare positive must not read as joy.
  assert.equal(mood.readMood('我不可能很开心').emotion, null, '不可能很开心 must not read joy')
  // Technical phrases carry no emotion word and must stay neutral.
  for (const text of ['我不可能不安装', '我不可能不安排']) {
    assert.equal(mood.readMood(text).emotion, null, `${text} must stay neutral`)
  }
  // Ordinary negation is untouched: plain 不开心 is negative, 我没有不开心 is neutral.
  assert.ok(mood.readMood('我不开心').valence < 0, 'plain 不开心 stays negative')
  assert.equal(mood.readMood('我没有不开心').emotion, null, '我没有不开心 stays neutral')
})

test('emotionActive arousal gate is symmetric at the ±0.1 boundary', () => {
  assert.equal(mood.emotionActive(), false, 'missing arousal is baseline')
  assert.equal(mood.emotionActive({ arousal: mood.BASE_AROUSAL }), false, 'exact baseline is off')
  assert.equal(mood.emotionActive({ arousal: null }), false, 'null arousal falls back to baseline')

  // Exactly 0.1 from baseline on both sides must be active.
  assert.equal(mood.emotionActive({ arousal: 0.25 }), true, 'low boundary 0.25 must be active')
  assert.equal(mood.emotionActive({ arousal: 0.45 }), true, 'high boundary 0.45 must be active')
  // Just outside vs just inside the band on both sides.
  assert.equal(mood.emotionActive({ arousal: 0.24 }), true)
  assert.equal(mood.emotionActive({ arousal: 0.46 }), true)
  assert.equal(mood.emotionActive({ arousal: 0.26 }), false, '0.26 is only 0.09 from baseline')
  assert.equal(mood.emotionActive({ arousal: 0.44 }), false, '0.44 is only 0.09 from baseline')
  // A small but real change must stay distinguishable from rounding error.
  assert.equal(mood.emotionActive({ arousal: 0.25 + 1e-12 }), false)
  assert.equal(mood.emotionActive({ arousal: 0.45 - 1e-12 }), false)
  assert.equal(mood.emotionActive({ arousal: 0.249999 }), true)
  assert.equal(mood.emotionActive({ arousal: 0.250001 }), false)
  assert.equal(mood.emotionActive({ arousal: 0.449999 }), false)
  assert.equal(mood.emotionActive({ arousal: 0.450001 }), true)
  // An explicit 0 is a real reading, not standing in for the baseline.
  assert.equal(mood.emotionActive({ arousal: 0 }), true, 'explicit arousal 0 is preserved as a real value')
})

test('normalizeEmotion rescales overflowed sums instead of zeroing every axis', () => {
  const huge = mood.normalizeEmotion({ joy: 1e308, anger: 1e308, sorrow: 0, fear: 0 })
  assert.ok(huge, 'a positive-composition input must normalise, never return null')
  assert.ok(Math.abs(huge.joy - 0.5) < 1e-12 && Math.abs(huge.anger - 0.5) < 1e-12, `overflow must keep the true 1:1 ratio, got ${JSON.stringify(huge)}`)
  assert.ok(Math.abs(huge.sorrow) < 1e-12 && Math.abs(huge.fear) < 1e-12)
  const sum = huge.joy + huge.anger + huge.sorrow + huge.fear
  assert.ok(Math.abs(sum - 1) < 1e-9, 'rescaled composition must land on the simplex')

  // Ordinary finite input keeps the direct-division result.
  const finite = mood.normalizeEmotion({ joy: 3, anger: 1, sorrow: 0, fear: 0 })
  assert.ok(Math.abs(finite.joy - 0.75) < 1e-12 && Math.abs(finite.anger - 0.25) < 1e-12)
  // All-zero stays the canonical neutral, and illegal input is still rejected.
  assert.strictEqual(mood.normalizeEmotion({ joy: 0, anger: 0, sorrow: 0, fear: 0 }), null)
  assert.throws(() => mood.normalizeEmotion({ joy: Infinity, anger: 1, sorrow: 0, fear: 0 }), /emotion/)
})

test('mood congruence pulls same-signed memories up and pushes opposites down', () => {
  assert.ok(mood.moodCongruence(-0.8, -0.6) > 0)
  assert.ok(mood.moodCongruence(0.8, -0.6) < 0)
  assert.equal(mood.moodCongruence(0.8, 0), 0)
})

test('mood fades to neutral instead of holding all day', () => {
  const now = Date.now()
  const fresh = mood.moodDecay({ valence: -0.8, arousal: 0.9, at: now }, now)
  const later = mood.moodDecay({ valence: -0.8, arousal: 0.9, at: now }, now + 6 * 60 * 60 * 1000)
  assert.ok(Math.abs(later.valence) < Math.abs(fresh.valence))
  assert.ok(later.arousal < fresh.arousal && later.arousal >= 0.35)
  assert.equal(mood.moodDecay(null, now).valence, 0)
})

test('moodDecay ignores invalid timestamps and distinguishes missing arousal from zero', () => {
  const reading = { emotion: { joy: 0, anger: 1, sorrow: 0, fear: 0 }, valence: -0.8, arousal: 0.9, dominance: -0.4 }
  const baseline = { valence: 0, emotion: null, arousal: mood.BASE_AROUSAL, dominance: 0 }
  for (const at of [undefined, null, '0', NaN, Infinity, -Infinity]) {
    assert.deepEqual(mood.moodDecay({ ...reading, at }, 0), baseline)
  }
  assert.equal(mood.moodDecay({ at: 0, arousal: null }, 0).arousal, mood.BASE_AROUSAL)
  assert.equal(mood.moodDecay({ at: 0, arousal: 0 }, 0).arousal, 0)
})

test('salient dates keep the year when one is given and refuse anything unparseable', () => {
  assert.equal(normalizeSalientDate('3-05'), '03-05')
  // A full date keeps its year: it is one day, not an anniversary that recurs.
  assert.equal(normalizeSalientDate('2026-03-05T00:00:00.000Z'), '2026-03-05')
  assert.equal(normalizeSalientDate('下次再说'), null)
  assert.equal(normalizeSalientDate('13-40'), null)
  assert.equal(normalizeSalientDate(null), null)
})

test('an anniversary fires once per day and not again', () => {
  const binding = state.ensureSession('mood-anniv', { cwd: path.join(home, 'p-anniv'), agentPreset: 'rp' })
  const now = new Date()
  const md = `${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const index = state.loadPrivateIndex(binding.libraryId)
  index.entries['mem-anniv'] = {
    track: 'memory', layer: 'long_term', title: '第一次一起看海', content: '那天下着小雨。',
    status: 'active', salientDate: md, createdAt: now.toISOString(), updatedAt: now.toISOString(),
  }
  state.savePrivateIndex(binding.libraryId, index)

  const first = inject.buildAnniversary('mood-anniv', binding, now)
  assert.match(first.text, /memory-anniversary/)
  assert.match(first.text, /第一次一起看海/)
  assert.deepEqual(first.ids, ['mem-anniv'])

  state.markAnniversaryShown('mood-anniv', 'mem-anniv', first.dayKey)
  const second = inject.buildAnniversary('mood-anniv', binding, now)
  assert.equal(second.text, '')
})

test('an anniversary on a different day stays silent', () => {
  const binding = state.ensureSession('mood-anniv2', { cwd: path.join(home, 'p-anniv2'), agentPreset: 'rp' })
  const index = state.loadPrivateIndex(binding.libraryId)
  index.entries['mem-someday'] = {
    track: 'memory', layer: 'long_term', title: '某个九月', content: '', status: 'active',
    salientDate: '09-21', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }
  state.savePrivateIndex(binding.libraryId, index)
  const out = inject.buildAnniversary('mood-anniv2', binding, new Date('2026-03-05T12:00:00'))
  assert.equal(out.text, '')
})

test('low-confidence memory is injected as a hedge, not a fact', () => {
  const binding = state.ensureSession('mood-fuzzy', { cwd: path.join(home, 'p-fuzzy'), agentPreset: 'rp' })
  const index = state.loadPrivateIndex(binding.libraryId)
  index.entries['mem-fuzzy'] = {
    track: 'memory', layer: 'long_term', title: '也许养过一只猫', content: '记不清了。',
    status: 'active', confidence: 0.3, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }
  index.entries['mem-solid'] = {
    track: 'memory', layer: 'must_remember', title: '对花生过敏', content: '确定。',
    status: 'active', confidence: 0.95, pinReason: '安全相关', pinSource: 'user_explicit',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }
  state.savePrivateIndex(binding.libraryId, index)
  const anchor = inject.buildAnchor(binding, { ...state.getSettings(), anchorTokens: 1200 })
  const fuzzyLine = anchor.text.split('\n').find((l) => l.includes('mem-fuzzy'))
  const solidLine = anchor.text.split('\n').find((l) => l.includes('mem-solid'))
  assert.match(fuzzyLine, /记忆模糊/)
  assert.doesNotMatch(solidLine, /记忆模糊/)
})

test('session mood is stored on the binding and read back', () => {
  state.ensureSession('mood-store', { cwd: path.join(home, 'p-store'), agentPreset: 'rp' })
  state.setSessionMood('mood-store', { valence: -0.6, arousal: 0.8 })
  const stored = state.getSessionMood('mood-store')
  assert.equal(stored.valence, -0.6)
  assert.equal(stored.arousal, 0.8)
  assert.ok(typeof stored.at === 'number')
})
