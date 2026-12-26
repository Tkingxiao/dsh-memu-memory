import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-consolidation-seed-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const core = await import('../lib/core/consolidation/seed.js')
const coreIndex = await import('../lib/core/consolidation/index.js')
const privateApi = await import('../lib/private.js')

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

const PUBLIC_EXPORTS = [
  'seedLimitsFor',
  'selectSeedSystemHead',
  'compactSeedEvents',
  'salienceScore',
  'candidateSeedEvents',
  'candidateSourceText',
  'mustCoverCandidates',
  'mergeMustCover',
  'candidateCovered',
]

test('private.js re-exports the exact same pure bindings as core/consolidation/seed.js', () => {
  for (const name of PUBLIC_EXPORTS) {
    assert.equal(typeof core[name], 'function', `${name} must be exported from core`)
    assert.equal(privateApi[name], core[name], `private.js must re-export core ${name}`)
    assert.equal(coreIndex[name], core[name], `consolidation/index.js must re-export core ${name}`)
  }
  assert.equal(privateApi.planCarryCandidates === core.planCarryCandidatesWith, false,
    'planCarryCandidates keeps its wrapper so state/memory predicates stay injected')
})

test('core/consolidation/seed.js stays free of filesystem, state, memory and env access', () => {
  const source = fs.readFileSync(new URL('../lib/core/consolidation/seed.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /from\s+['"]node:fs['"]|from\s+['"]fs['"]/)
  assert.doesNotMatch(source, /from\s+['"][^'"]*lib\/(?:state|memory)\.js['"]/)
  assert.doesNotMatch(source, /\bprocess\s*\.\s*env\b/)
  assert.doesNotMatch(source, /node:sqlite/)
  assert.doesNotMatch(source, /consolidation-ledger\.js/)
  assert.doesNotMatch(source, /from\s+['"]\.\.?\/.*media\.js['"]/)
})

test('seedLimitsFor keeps the general/coding tool budgets', () => {
  assert.deepEqual(core.seedLimitsFor('general'), { toolResultChars: 1_100, toolCallChars: 500 })
  assert.deepEqual(core.seedLimitsFor('coding'), { toolResultChars: 2_200, toolCallChars: 1_000 })
  assert.deepEqual(core.seedLimitsFor(undefined), { toolResultChars: 1_100, toolCallChars: 500 })
})

test('selectSeedSystemHead only trusts a full window-local frame and otherwise uses the log head', () => {
  const full = (seq) => ({
    seq, type: 'system/message',
    data: { message: { content: [{ type: 'text', text: '完整系统提示' }], source: { reset: true } } },
  })
  const delta = (seq) => ({
    seq, type: 'system/message',
    data: { message: { content: [{ type: 'text', text: '增量段' }], source: { sections: ['s1'] } } },
  })
  const all = [full(1), delta(5)]
  const winFull = full(3)

  assert.equal(core.selectSeedSystemHead(all, [delta(5)]), all[0], 'delta in window falls back to the full log head')
  assert.equal(core.selectSeedSystemHead([full(1), winFull], [winFull]), winFull, 'a full reset frame inside the window wins')
  assert.equal(core.selectSeedSystemHead([], [delta(5)]).seq, 5, 'no full head anywhere falls back to first non-empty')
  assert.equal(core.selectSeedSystemHead([], []), null)
})

test('compactSeedEvents keeps human turns, renumbers from zero and strips replay noise', () => {
  const plugin = { seq: 0, type: 'user/message', data: { source: { kind: 'plugin:dsh-memu-memory', form: 'recall' }, content: [{ type: 'text', text: '旧召回' }] } }
  const runtime = { seq: 1, type: 'user/message', data: { source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: '运行时快照' }] } }
  const header = { seq: 2, type: 'request/header', data: { header: {} } }
  const user = { seq: 3, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '记住：我不吃香菜' }] } }
  const bridged = { seq: 4, type: 'user/message', data: { producer: 'host.user', content: [{ type: 'text', text: '桥接人类消息' }] } }
  const assistant = { seq: 5, type: 'assistant/message', data: {
    message: {
      source: { provider: 'p', model: 'm', replayState: { huge: 'x'.repeat(400) } },
      content: [{ type: 'reasoning', text: '思考过程' }, { type: 'text', text: '好的' }, { type: 'tool-call', name: 'read', arguments: 'x'.repeat(2000) }],
    },
    stream: { blob: 'y'.repeat(400) },
  } }
  const repeated = 'R'.repeat(4000)
  const tool1 = { seq: 6, type: 'tool/result', data: { message: { content: [{ type: 'text', text: repeated }] } } }
  const tool2 = { seq: 7, type: 'tool/result', data: { message: { content: [{ type: 'text', text: repeated }] } } }
  const catalog = {
    type: 'user/message', seq: 0, time: 1, surfaceOp: 'append',
    data: { role: 'user', source: { kind: 'plugin:dsh-memu-memory', form: 'notice' }, content: [{ type: 'text', text: '已有记忆目录' }] },
  }

  const seed = core.compactSeedEvents([plugin, runtime, header, user, bridged, assistant, tool1, tool2], catalog)
  assert.deepEqual(seed.map(event => event.seq), [0, 1, 2, 3, 4, 5], 'contiguous from zero, catalog at 0')
  assert.match(seed[0].data.content[0].text, /已有记忆目录/)
  assert.equal(seed[1].data.source.kind, 'user')
  assert.equal(seed[2].data.producer, 'host.user', 'producer=host.user is still a human message')
  const msg = seed[3].data.message
  assert.equal(msg.content.some(block => block.type === 'reasoning'), false)
  assert.equal(msg.source.replayState, undefined)
  assert.deepEqual(seed[3].data.stream, [])
  assert.match(msg.content.find(block => block.type === 'tool-call').arguments, /已截断/)
  assert.match(seed[4].data.message.content[0].text, /已截断/)
  assert.match(seed[5].data.message.content[0].text, /与前面相同的工具输出/)
})

test('compactSeedEvents carries the logical event time and honours coding budgets', () => {
  const user = {
    seq: 0, type: 'user/message', time: Date.parse('2026-11-29T14:06:32.513Z'),
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '记住周末拍照' }] },
  }
  const general = core.compactSeedEvents([user])
  assert.equal(general[0].data.content[0].text, '[事件时间 2026-11-29 22:06]')

  const big = { seq: 1, type: 'tool/call', data: { arguments: 'a'.repeat(3000) } }
  const normal = core.compactSeedEvents([user, big])
  const coding = core.compactSeedEvents([user, big], null, core.seedLimitsFor('coding'))
  const argLength = (seed) => seed.find(event => event.type === 'tool/call').data.arguments.length
  assert.ok(argLength(coding) > argLength(normal), 'coding keeps more tool-call arguments')
})

test('salience scoring and candidate selection keep domain behaviour in core', () => {
  assert.equal(core.salienceScore('说好周末拿给阿兰换伞骨，记得带过去。'), 5)
  assert.equal(core.salienceScore('Deployed the hotfix after a crash', 'coding'), 6)
  assert.equal(core.salienceScore('人设和世界观都更新了', 'general'), 0)
  assert.equal(core.salienceScore('人设和世界观都更新了', 'rp'), 2)

  const events = [
    { seq: 0, type: 'turn/start', data: {} },
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '改这个函数' }] } },
    { seq: 2, type: 'tool/call', data: { arguments: 'x' } },
    { seq: 3, type: 'turn/end', data: {} },
    { seq: 4, type: 'turn/start', data: {} },
    { seq: 5, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '今天天气不错。' }] } },
    { seq: 6, type: 'turn/end', data: {} },
  ]
  const coding = core.candidateSeedEvents(events, { domain: 'coding' })
  assert.ok(coding.some(event => event.type === 'tool/call'), 'coding keeps the tool turn even without salience words')
})

test('must-cover, merge, source cleanup and coverage checks work from the pure module', () => {
  const events = [
    { seq: 0, type: 'turn/start', time: Date.parse('2026-11-29T14:06:32.513Z'), data: {} },
    { seq: 1, type: 'user/message', time: Date.parse('2026-11-29T14:06:32.513Z'), data: {
      source: { kind: 'user', channel: 'qq' },
      content: [{ type: 'text', text: '[私聊:1299772830]22:06 Kingxiao(1299772830)[主人] #-1667275811：雪见，你知道什么是李嘉诚三件套吗，说好周末一起拍照别忘带相机\n【本会话是QQ私聊：QQ1299772830→回复 isGroup=false target=1299772830；发言用 qq_send 发到本会话，无话不发送】\n（字数要求：回复正文控制在 1~100 字。）' }],
    } },
    { seq: 2, type: 'turn/end', data: {} },
  ]
  const rows = core.mustCoverCandidates(events)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].text, '雪见，你知道什么是李嘉诚三件套吗，说好周末一起拍照别忘带相机')
  assert.equal(rows[0].observedAt, '2026-11-29 22:06')
  assert.equal(core.candidateSourceText(rows[0].text), rows[0].text)

  const merged = core.mergeMustCover(
    [{ text: 'carry0' }, { text: 'carry1' }, { text: 'carry2' }, { text: 'carry3' }, { text: 'carry4' }],
    [{ text: 'fresh0' }, { text: 'carry0' }],
  )
  assert.deepEqual(merged.map(row => row.text), ['carry0', 'carry1', 'carry2', 'carry3', 'fresh0'])

  const index = { entries: {
    'mem-1': { title: '主人考李嘉诚三件套', content: '22:06 主人问「雪见，你知道什么是李嘉诚三件套吗」' },
    'mem-2': { title: '同事叶楠生日是八月十八号', content: '叶楠生日八月十八号。' },
  } }
  assert.equal(core.candidateCovered({ text: '雪见，你知道什么是李嘉诚三件套吗' }, ['mem-1'], index), true)
  assert.equal(core.candidateCovered({ text: '父亲不吃芹菜' }, ['mem-1'], index), false)
  assert.equal(core.candidateCovered({ text: '父亲不吃芹菜' }, [], index), false)
})

test('planCarryCandidatesWith filters via injected predicates and honours the carry window', () => {
  const index = { entries: {
    'mem-active': { title: '父亲忌口', content: '父亲不吃芹菜，母亲喜欢白菜', status: 'active' },
    'mem-secret': { title: '秘密', content: '秘密', visibility: 'secret' },
    'mem-other-domain': { title: '别的域', content: '别的域', domain: 'other' },
  } }
  const predicateCalls = []
  const result = core.planCarryCandidatesWith(
    [{ fromSeq: 1, text: '父亲不吃芹菜', carried: true, carriedWindows: 1 }],
    [],
    index,
    {
      maxWindows: 2,
      isEligible: (entry) => { predicateCalls.push(['eligible', entry.title]); return entry.status === 'active' },
      visible: (entry) => { predicateCalls.push(['visible', entry.title]); return entry.visibility !== 'secret' },
      inDomain: (entry) => { predicateCalls.push(['domain', entry.title]); return entry.domain !== 'other' },
    },
  )
  assert.deepEqual(result, { deferred: [], expired: [] }, 'the active entry covers the carried candidate')
  assert.ok(predicateCalls.some(([kind]) => kind === 'eligible'))
  assert.ok(predicateCalls.some(([kind]) => kind === 'visible'))
  assert.ok(predicateCalls.some(([kind]) => kind === 'domain'))

  const fresh = core.planCarryCandidatesWith([{ text: '父亲不吃芹菜' }], [], { entries: {} })
  assert.equal(fresh.deferred[0].carriedWindows, 1)
  const second = core.planCarryCandidatesWith([{ ...fresh.deferred[0], carried: true }], [], { entries: {} })
  assert.equal(second.deferred[0].carriedWindows, 2)
  const third = core.planCarryCandidatesWith([{ ...second.deferred[0], carried: true }], [], { entries: {} })
  assert.equal(third.deferred.length, 0)
  assert.equal(third.expired.length, 1)
})

test('private planCarryCandidates wrapper keeps the original default and memory predicates', () => {
  const index = { entries: {
    'mem-1': { id: 'mem-1', title: '主人考李嘉诚三件套', content: '22:06 主人问「雪见，你知道什么是李嘉诚三件套吗」', status: 'active', layer: 'long_term' },
    'mem-arch': { id: 'mem-arch', title: '旧饮食', content: '我不吃香菜也不吃折耳根', status: 'archived', layer: 'long_term' },
  } }
  const covered = privateApi.planCarryCandidates([
    { fromSeq: 1, text: '[私聊:1]22:06 A[主人] #1：雪见，你知道什么是李嘉诚三件套吗', carried: true, carriedWindows: 1 },
  ], [], index)
  assert.deepEqual(covered, { deferred: [], expired: [] })

  const fresh = privateApi.planCarryCandidates([{ fromSeq: 2, text: '父亲不吃芹菜', carried: false }], [], { entries: {} })
  assert.equal(fresh.deferred[0].carriedWindows, 1)
  const again = privateApi.planCarryCandidates([{ ...fresh.deferred[0], carried: true }], [], { entries: {} })
  assert.equal(again.deferred[0].carriedWindows, 2)
  const last = privateApi.planCarryCandidates([{ ...again.deferred[0], carried: true }], [], { entries: {} })
  assert.equal(last.deferred.length, 0)
  assert.equal(last.expired.length, 1)
})
