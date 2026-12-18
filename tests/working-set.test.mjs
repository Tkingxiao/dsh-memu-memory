import test from 'node:test'
import assert from 'node:assert/strict'

import {
  WORKING_SET_DEFAULT_TOKENS,
  WORKING_SET_MAX_MESSAGES,
  WORKING_SET_DEFAULT_MESSAGES,
  buildWorkingSet,
  workingSetEnabled,
} from '../lib/working-set.js'
import { estTokens } from '../lib/budget.js'

// ── 测试夹具：宿主形态的消息 ────────────────────────────────────────────────────
const user = (id, text, extra = {}) => ({
  id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }], ...extra,
})
const assistant = (id, text, extra = {}) => ({
  id, role: 'assistant', source: { kind: 'assistant' }, content: [{ type: 'text', text }], ...extra,
})
const toolUseMessage = (id, extra = {}) => ({
  id,
  role: 'assistant',
  source: { kind: 'assistant' },
  content: [{ type: 'tool_use', id: `call-${id}`, name: 'weather', input: { city: '上海', token: '工具参数机密_TOKEN' } }],
  ...extra,
})

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

function pairs(count, label = '') {
  const messages = []
  for (let i = 1; i <= count; i++) messages.push(user(`u${i}`, `${label}问题${i}`), assistant(`a${i}`, `${label}回答${i}`))
  return messages
}

// ── 常量与开关 ────────────────────────────────────────────────────────────────
test('常量与 workingSetEnabled：默认值、显式关闭、token<=0', () => {
  assert.equal(WORKING_SET_DEFAULT_TOKENS, 350)
  assert.equal(WORKING_SET_MAX_MESSAGES, 16)
  assert.equal(WORKING_SET_DEFAULT_MESSAGES, 8)
  assert.equal(workingSetEnabled(undefined), true)
  assert.equal(workingSetEnabled({}), true)
  assert.equal(workingSetEnabled({ workingSetEnabled: true, workingSetTokens: 350 }), true)
  assert.equal(workingSetEnabled({ workingSetEnabled: false, workingSetTokens: 350 }), false)
  assert.equal(workingSetEnabled({ workingSetEnabled: true, workingSetTokens: 0 }), false)
  assert.equal(workingSetEnabled({ workingSetTokens: '0' }), false)
  assert.equal(workingSetEnabled({ workingSetTokens: -5 }), false)
})

// ── 默认窗口 + 配对 ───────────────────────────────────────────────────────────
test('默认取最近 8 条，保持 human→assistant 顺序与固定 <memory-working> 格式', () => {
  const messages = pairs(6)
  const r = buildWorkingSet({ messages })
  assert.deepEqual(r.ids, ['u3', 'a3', 'u4', 'a4', 'u5', 'a5', 'u6', 'a6'])
  assert.equal(r.count, 8)
  assert.equal(r.count, r.ids.length)
  assert.deepEqual(r.messages.map(m => m.id), r.ids)
  assert.equal(r.tokens, estTokens(r.text))
  assert.ok(r.tokens <= WORKING_SET_DEFAULT_TOKENS)
  assert.equal(r.text, [
    '<memory-working>',
    '当前会话工作集（最近 8 条，仅作为眼前对话上下文）',
    '- [user] 问题3',
    '- [assistant] 回答3',
    '- [user] 问题4',
    '- [assistant] 回答4',
    '- [user] 问题5',
    '- [assistant] 回答5',
    '- [user] 问题6',
    '- [assistant] 回答6',
    '</memory-working>',
  ].join('\n'))
  assert.equal(r.diagnostics.droppedByWindow, 4)
  assert.equal(r.diagnostics.droppedByBudget, 0)
  assert.equal(r.diagnostics.droppedPrivate, 0)
})

test('选窗不切开 user→assistant 这一对：窗口首条是孤立助手回复时把提问一并带上', () => {
  const messages = pairs(2) // u1,a1,u2,a2
  // 最近 3 条本来是 a1,u2,a2（把 u1 和 a1 切开了）→ 补回 u1
  const r = buildWorkingSet({ messages }, { maxMessages: 3 })
  assert.deepEqual(r.ids, ['u1', 'a1', 'u2', 'a2'])
  assert.equal(r.diagnostics.droppedByWindow, 0)
  // 最近一条是单独的人类提问（还没回复）时，就只留这一条，不强行补旧对
  const lone = buildWorkingSet({ messages: [user('u1', '问'), assistant('a1', '答'), user('u2', '新问题')] }, { maxMessages: 1 })
  assert.deepEqual(lone.ids, ['u2'])
})

test('maxMessages 封顶 16（硬上限），options 优先于 settings，0 表示不取', () => {
  const messages = pairs(12) // 24 条
  const capped = buildWorkingSet({ messages }, { maxMessages: 99 })
  assert.equal(capped.ids.length, 16)
  assert.equal(capped.ids[0], 'u5')
  assert.equal(capped.ids.at(-1), 'a12')
  assert.ok(capped.ids.length <= WORKING_SET_MAX_MESSAGES)

  const bySetting = buildWorkingSet({ messages, settings: { workingSetMaxMessages: 4 } })
  assert.deepEqual(bySetting.ids, ['u11', 'a11', 'u12', 'a12'])
  const optionWins = buildWorkingSet({ messages, settings: { workingSetMaxMessages: 4 } }, { maxMessages: 2 })
  assert.deepEqual(optionWins.ids, ['u12', 'a12'])
  const badNumber = buildWorkingSet({ messages }, { maxMessages: 'abc' })
  assert.equal(badNumber.ids.length, WORKING_SET_DEFAULT_MESSAGES)

  const zero = buildWorkingSet({ messages }, { maxMessages: 0 })
  assert.equal(zero.text, '')
  assert.equal(zero.count, 0)
  assert.deepEqual(zero.ids, [])
  assert.equal(zero.diagnostics.droppedByWindow, 24)

  // 17 条（u1,a1,…,u8,a8,u9）取 16 条会切到 a1|u1：到硬上限补不回来，宁可丢掉孤立 a1 也不切对
  const odd = [...pairs(8), user('u9', '最后追问')]
  const atCap = buildWorkingSet({ messages: odd }, { maxMessages: 16 })
  assert.equal(atCap.ids.length, 15)
  assert.equal(atCap.ids[0], 'u2')
  assert.equal(atCap.ids.at(-1), 'u9')
})

// ── 预算 ────────────────────────────────────────────────────────────────────
test('预算不足时从最旧的一整对开始丢，tokens 按最终 text 估算且不超过预算', () => {
  const messages = [
    user('u1', '第一个问题：' + '细节'.repeat(12)), assistant('a1', '第一个回答：' + '说明'.repeat(12)),
    user('u2', '第二个问题：' + '细节'.repeat(10)), assistant('a2', '第二个回答：' + '说明'.repeat(10)),
    user('u3', '第三个问题：' + '细节'.repeat(8)), assistant('a3', '第三个回答：' + '说明'.repeat(8)),
  ]
  const full = buildWorkingSet({ messages })
  const four = buildWorkingSet({ messages }, { maxMessages: 4 })
  const two = buildWorkingSet({ messages }, { maxMessages: 2 })
  assert.deepEqual(four.ids, ['u2', 'a2', 'u3', 'a3'])
  assert.deepEqual(two.ids, ['u3', 'a3'])

  // 预算刚好等于 4 条窗口：丢掉最旧一整对 [u1,a1]，留下 [u2,a2,u3,a3]
  const r4 = buildWorkingSet({ messages }, { maxMessages: 6, tokens: four.tokens })
  assert.deepEqual(r4.ids, ['u2', 'a2', 'u3', 'a3'])
  assert.equal(r4.tokens, four.tokens)
  assert.equal(r4.tokens, estTokens(r4.text))
  assert.ok(r4.tokens <= four.tokens)
  assert.equal(r4.diagnostics.droppedByBudget, 2)
  assert.ok(!r4.text.includes('第一个问题'))

  // 再少 1 个 token：4 条放不下，必须再丢一整对 [u2,a2]，绝不留下半对
  const r3 = buildWorkingSet({ messages }, { maxMessages: 6, tokens: four.tokens - 1 })
  assert.deepEqual(r3.ids, ['u3', 'a3'])
  assert.equal(r3.diagnostics.droppedByBudget, 4)
  assert.equal(r3.tokens, estTokens(r3.text))
  assert.ok(r3.tokens <= four.tokens - 1)

  // 预算刚好等于 2 条窗口
  const r2 = buildWorkingSet({ messages }, { maxMessages: 6, tokens: two.tokens })
  assert.deepEqual(r2.ids, ['u3', 'a3'])
  assert.equal(r2.tokens, two.tokens)
  assert.equal(r2.diagnostics.droppedByBudget, 4)

  // 默认 350 预算下完整 6 条本就放得下；比 full 少 1 时只丢最旧一对
  assert.ok(full.tokens <= WORKING_SET_DEFAULT_TOKENS)
  const almost = buildWorkingSet({ messages }, { tokens: full.tokens - 1 })
  assert.deepEqual(almost.ids, ['u2', 'a2', 'u3', 'a3'])
  assert.equal(almost.diagnostics.droppedByBudget, 2)
  assert.ok(almost.tokens <= full.tokens - 1)
})

test('只剩最后一条时也不整条丢弃：保留最新并截短正文；太小则整块返回空', () => {
  const messages = [
    user('u1', '很长的旧问题' + '旧'.repeat(80)),
    assistant('a1', '很长的旧回答' + '旧'.repeat(80)),
    user('u2', '最新追问'),
  ]
  const one = buildWorkingSet({ messages: [user('u2', '最新追问')] })
  const r = buildWorkingSet({ messages }, { tokens: one.tokens })
  assert.deepEqual(r.ids, ['u2'])
  assert.equal(r.tokens, one.tokens)
  assert.equal(r.diagnostics.droppedByBudget, 2)
  assert.ok(r.text.includes('- [user] 最新追问'))

  // 一问一答是最新一对且放不下：优先截短较早那条把整对保下来（完整 47 token，给 46）
  const pair = buildWorkingSet({ messages: pairs(1) }, { tokens: 46 })
  assert.deepEqual(pair.ids, ['u1', 'a1'])
  assert.ok(pair.tokens <= 46)
  assert.equal(pair.tokens, estTokens(pair.text))
  assert.equal(pair.diagnostics.clipped, true)
  assert.ok(pair.text.includes('- [user] 问…'))
  assert.ok(pair.text.includes('- [assistant] 回答1'))

  // 较早那条已短到无法再截：改为保住它、截短较新那条
  const longReply = buildWorkingSet({ messages: [user('u1', '问'), assistant('a1', '答'.repeat(300))] }, { tokens: 120 })
  assert.deepEqual(longReply.ids, ['u1', 'a1'])
  assert.ok(longReply.tokens <= 120)
  assert.ok(longReply.text.includes('- [user] 问'))
  assert.ok(longReply.messages[1].text.endsWith('…'))

  // 连标题行都放不下：返回空结构，tokens 0，不计入 ids
  const none = buildWorkingSet({ messages: pairs(3) }, { tokens: 20 })
  assert.equal(none.text, '')
  assert.deepEqual(none.ids, [])
  assert.equal(none.count, 0)
  assert.equal(none.tokens, 0)
  assert.equal(none.diagnostics.droppedByBudget, 6)
})

test('options.tokens / options.room / settings.workingSetTokens 决定预算', () => {
  const messages = pairs(4)
  const bySetting = buildWorkingSet({ messages, settings: { workingSetTokens: 70 } })
  assert.ok(bySetting.tokens <= 70)
  assert.ok(bySetting.ids.length < 8)
  // options.tokens 优先于 settings
  const byOption = buildWorkingSet({ messages, settings: { workingSetTokens: 70 } }, { tokens: 1000 })
  assert.deepEqual(byOption.ids, messages.map(m => m.id))
  // room 取更小者
  const byRoom = buildWorkingSet({ messages }, { tokens: 1000, room: 61 })
  assert.ok(byRoom.tokens <= 61)
  assert.equal(byRoom.tokens, estTokens(byRoom.text))
  // tokens 0 / room 0：禁用预算，返回空
  const zero = buildWorkingSet({ messages }, { tokens: 0 })
  assert.equal(zero.text, '')
  assert.equal(zero.tokens, 0)
  assert.equal(zero.diagnostics.droppedByBudget, 8)
  const roomZero = buildWorkingSet({ messages }, { room: 0 })
  assert.equal(roomZero.text, '')
  assert.equal(roomZero.tokens, 0)
})

// ── 回复/引用 ────────────────────────────────────────────────────────────────
test('回复/引用目标：从 history 补入被引用消息，最多 2 条不重复；缺失目标只标注 id', () => {
  const history = [
    user('h1', '旧问题一：预算怎么定'),
    assistant('h2', '旧回答一：按 350 token'),
    user('h3', '旧问题二：谁来审批'),
  ]
  const messages = [
    user('r2', '回到刚才那个问题', { replyTo: 'h1' }),
    user('r3', '还有这个呢', { quoted: { id: 'h2', text: '不应直接使用这里的引用正文' } }),
    user('r4', '再补充一下', { quotedMessage: { id: 'h3' } }),
    user('r5', '找不到的目标', { reply_to: 'missing-9' }),
  ]
  const r = buildWorkingSet({ history, messages }, { maxMessages: 4 })
  // 主窗口 = 最近 4 条（r2..r5）；额外引用从最新引用往前取：h3、h2 入选，h1 超上限只标注
  assert.deepEqual(r.ids, ['r2', 'r3', 'h2', 'r4', 'h3', 'r5'])
  assert.deepEqual(r.messages.map(m => m.id), r.ids)
  assert.equal(r.count, 6)
  assert.ok(r.text.includes('当前会话工作集（最近 6 条，仅作为眼前对话上下文）'))
  assert.ok(r.text.includes('- [user] 再补充一下 ↪ 回复 [h3]'))
  assert.ok(r.text.includes('↪ 回复 [h3] [user] 旧问题二：谁来审批'))
  assert.ok(r.text.includes('↪ 回复 [h2] [assistant] 旧回答一：按 350 token'))
  assert.ok(r.text.includes('- [user] 回到刚才那个问题 ↪ 回复 h1'))
  assert.ok(r.text.includes('- [user] 找不到的目标 ↪ 回复 missing-9'))
  assert.ok(!r.text.includes('不应直接使用这里的引用正文'))
  assert.ok(!r.text.includes('旧问题一：预算怎么定'))
  assert.ok(r.tokens <= WORKING_SET_DEFAULT_TOKENS)
})

test('引用目标已在窗口内时不重复带入；source.metadata.replyTo 也识别；引用补充也吃预算', () => {
  const messages = [
    user('q1', '原来的问题'),
    assistant('a1', '原来的回答'),
    user('q2', '追问它', { source: { kind: 'channel-qq', metadata: { replyTo: 'q1' } } }),
    assistant('a2', '追问的回答', { source: { kind: 'assistant', replyTo: { id: 'q1' } } }),
  ]
  const r = buildWorkingSet({ messages })
  assert.deepEqual(r.ids, ['q1', 'a1', 'q2', 'a2'])
  assert.equal(r.count, 4)
  assert.equal(r.text.split('原来的问题').length - 1, 1)
  assert.ok(r.text.includes('- [user] 追问它 ↪ 回复 [q1]'))
  assert.ok(r.text.includes('- [assistant] 追问的回答 ↪ 回复 [q1]'))

  // 预算只够主窗口、不够带引用补充消息时：先丢补充消息（主消息保留），标注降级为纯 id
  const history = [user('h1', '被引用的旧问题')]
  const tail = [user('m1', '主窗口里的一句话', { replyTo: 'h1' })]
  const withoutExtra = buildWorkingSet({ messages: [user('m1', '主窗口里的一句话')] }, { maxMessages: 1 })
  const withBudget = buildWorkingSet({ history, messages: tail }, { maxMessages: 1, tokens: withoutExtra.tokens })
  assert.deepEqual(withBudget.ids, ['m1'])
  assert.ok(withBudget.text.includes('↪ 回复 h1'))
  assert.ok(!withBudget.text.includes('被引用的旧问题'))
  assert.equal(withBudget.diagnostics.droppedByBudget, 1)
})

// ── 工具步 ──────────────────────────────────────────────────────────────────
test('工具步：锚定最近一条人类文本，只带助手文本摘要，不带工具块正文', () => {
  const toolResult = {
    id: 'tr1', role: 'tool', source: { kind: 'tool' },
    content: [{ type: 'tool_result', tool_use_id: 'call-ta1', content: '工具结果机密_RAINBOW' }],
  }
  const toolMsg = toolUseMessage('ta1')

  // a) 最新消息是只有 tool_use 的 assistant：自动判定工具步，锚点人类 + 最新助手文本都在
  const a = buildWorkingSet({ messages: [user('u1', '上海今天天气怎么样？'), assistant('a1', '我先查一下。'), toolResult, toolMsg] })
  assert.equal(a.diagnostics.toolTurn, true)
  assert.deepEqual(a.ids, ['u1', 'a1'])
  assert.ok(a.text.includes('- [user] 上海今天天气怎么样？'))
  assert.ok(a.text.includes('- [assistant] 我先查一下。'))
  assert.ok(!JSON.stringify(a).includes('工具结果机密_RAINBOW'))
  assert.ok(!JSON.stringify(a).includes('工具参数机密_TOKEN'))
  assert.ok(!a.text.includes('tool_use'))

  // b) 人类锚点被挤出普通窗口（后面跟了一堆助手文本）时仍锚定它，并带上最新助手摘要
  const history = [user('anchor', '最初的需求：记住锚点'), ...Array.from({ length: 10 }, (_, i) => assistant(`x${i + 1}`, `中间摘要${i + 1}`))]
  const b = buildWorkingSet({ messages: [toolMsg], history }, { maxMessages: 4 })
  assert.equal(b.diagnostics.toolTurn, true)
  assert.equal(b.ids.length, 4)
  assert.equal(b.ids[0], 'anchor')
  assert.equal(b.ids.at(-1), 'x10')
  assert.ok(!b.ids.includes('ta1'))
  assert.ok(b.text.includes('- [user] 最初的需求：记住锚点'))

  // c) role=tool 作为最新消息也算工具步；options.isToolTurn 显式指定同理
  const c = buildWorkingSet({ messages: [user('u1', '查一下'), assistant('a1', '好'), toolResult] })
  assert.equal(c.diagnostics.toolTurn, true)
  assert.deepEqual(c.ids, ['u1', 'a1'])
  const d = buildWorkingSet({ messages: [user('u1', '问'), assistant('a1', '答')] }, { isToolTurn: true })
  assert.equal(d.diagnostics.toolTurn, true)
  assert.equal(buildWorkingSet({ messages: pairs(1) }).diagnostics.toolTurn, false)

  // d) 助手文本 + tool_use 混合时只取文本块
  const mixed = {
    id: 'm1', role: 'assistant', source: { kind: 'assistant' },
    content: [{ type: 'text', text: '可见摘要' }, { type: 'tool_use', id: 'c2', name: 'search', input: { q: '机密查询_QUERY' } }],
  }
  const e = buildWorkingSet({ messages: [user('u1', '问'), mixed] })
  assert.deepEqual(e.ids, ['u1', 'm1'])
  assert.ok(e.text.includes('可见摘要'))
  assert.ok(!JSON.stringify(e).includes('机密查询_QUERY'))
})

// ── 多人 / 受话人 ────────────────────────────────────────────────────────────
test('多人群聊：逐条标注 speaker 与助手回复对象，addressee 取最新人类发言者', () => {
  const messages = [
    user('u1', '大家好', { speakerId: 'bob', source: { kind: 'channel-qq', speakerId: 'bob' } }),
    assistant('a1', '你好 bob'),
    user('u2', '@助手 帮我看下', { source: { kind: 'channel-qq', speakerId: 'carol' } }),
    assistant('a2', '好的 carol'),
  ]
  const r = buildWorkingSet({ messages })
  assert.equal(r.text, [
    '<memory-working>',
    '当前会话工作集（最近 4 条，仅作为眼前对话上下文）',
    '- [user/bob] 大家好',
    '- [assistant→bob] 你好 bob',
    '- [user/carol] @助手 帮我看下',
    '- [assistant→carol] 好的 carol',
    '</memory-working>',
  ].join('\n'))
  assert.equal(r.diagnostics.addressee, 'carol')
  assert.equal(r.diagnostics.addresseeSource, 'message')
  assert.equal(r.diagnostics.selfTriggered, false)

  // 时间戳（ISO 直接取 HH:MM，不依赖本机时区）
  const withTime = buildWorkingSet({
    messages: [
      user('u1', '早', { speakerId: 'alice', timestamp: '2026-12-17T02:30:00Z' }),
      assistant('a1', '早呀', { timestamp: '2026-12-17T02:31:05Z' }),
    ],
  })
  assert.ok(withTime.text.includes('- [user/alice 02:30] 早'))
  assert.ok(withTime.text.includes('- [assistant→alice 02:31] 早呀'))
  assert.equal(withTime.messages[0].at, '02:30')
  assert.equal(withTime.messages[1].at, '02:31')

  // 显式 targetContext.speakerId 优先于消息 speaker；助手气泡的历史回复对象仍按对应人类标注
  const explicit = buildWorkingSet({ messages }, { targetContext: { speakerId: 'dave' } })
  assert.equal(explicit.diagnostics.addressee, 'dave')
  assert.equal(explicit.diagnostics.addresseeSource, 'explicit')
  assert.equal(explicit.diagnostics.selfTriggered, true)
  // 显式目标只在自触发/定时口径下使用：助手气泡按显式目标标注，人类消息仍按各自 speaker
  assert.ok(explicit.text.includes('- [user/bob] 大家好'))
  assert.ok(explicit.text.includes('- [user/carol] @助手 帮我看下'))
  assert.ok(explicit.text.includes('- [assistant→dave] 你好 bob'))
  assert.ok(explicit.text.includes('- [assistant→dave] 好的 carol'))

  // 无 speaker 时回退 binding.memoryContext.speakerId（普通轮）
  const fallback = buildWorkingSet({
    messages: [user('u1', '在吗'), assistant('a1', '在的')],
    binding: { memoryContext: { speakerId: 'erin' } },
  })
  assert.equal(fallback.diagnostics.addressee, 'erin')
  assert.equal(fallback.diagnostics.addresseeSource, 'binding')
  assert.ok(fallback.text.includes('- [assistant→erin] 在的'))
})

// ── 定时 / 自触发 ───────────────────────────────────────────────────────────
test('定时/自触发：无明确 speaker 时 addressee=unknown，不继承旧 speaker 或 binding', () => {
  const history = [
    user('old-u', '昨天说的事', { speakerId: 'alice', source: { kind: 'channel-qq', speakerId: 'alice' }, timestamp: '2026-12-16T09:00:00Z' }),
    assistant('old-a', '记得，昨天说的事', { timestamp: '2026-12-16T09:01:00Z' }),
  ]
  const binding = { selfTriggered: true, memoryContext: { speakerId: 'alice', characterId: 'alice', channelId: 'c1' } }

  const r = buildWorkingSet({ history, messages: [], binding, agentPreset: 'scheduled-task' })
  assert.equal(r.diagnostics.selfTriggered, true)
  assert.equal(r.diagnostics.addressee, 'unknown')
  assert.equal(r.diagnostics.addresseeSource, 'unknown')
  assert.ok(!r.text.includes('assistant→alice'))
  assert.ok(!r.text.includes('→alice'))
  // 历史里人类消息自身的 speaker 是事实，照实标注
  assert.ok(r.text.includes('- [user/alice 09:00] 昨天说的事'))
  assert.ok(r.text.includes('- [assistant 09:01] 记得，昨天说的事'))

  // 仅凭 agentPreset / heartbeat 也识别为自触发，即使 binding 没有 selfTriggered 标记
  const byPreset = buildWorkingSet({ history, messages: [], binding: { memoryContext: { speakerId: 'alice' } }, agentPreset: 'heartbeat' })
  assert.equal(byPreset.diagnostics.selfTriggered, true)
  assert.equal(byPreset.diagnostics.addressee, 'unknown')
  assert.ok(!byPreset.text.includes('→alice'))

  // 对照：同样输入按普通轮会回退 binding.memoryContext.speakerId
  const normal = buildWorkingSet({ history, messages: [user('new-u', '我回来了')], binding: { memoryContext: { speakerId: 'alice' } } })
  assert.equal(normal.diagnostics.selfTriggered, false)
  assert.equal(normal.diagnostics.addressee, 'alice')
  assert.equal(normal.diagnostics.addresseeSource, 'binding')
  assert.ok(normal.text.includes('- [assistant→alice 09:01] 记得，昨天说的事'))

  // targetContext 提供 speaker 时用显式目标，历史助手气泡也按显式目标标注（不再出现旧 speaker）
  const targeted = buildWorkingSet({ history, messages: [], binding, targetContext: { speakerId: 'bob' } })
  assert.equal(targeted.diagnostics.selfTriggered, true)
  assert.equal(targeted.diagnostics.addressee, 'bob')
  assert.equal(targeted.diagnostics.addresseeSource, 'explicit')
  assert.ok(targeted.text.includes('- [assistant→bob 09:01] 记得，昨天说的事'))
  assert.ok(!targeted.text.includes('→alice'))
  // targetContext.addressee 字段同样生效；空 targetContext 仍是 unknown
  assert.equal(buildWorkingSet({ history, messages: [], binding, targetContext: { addressee: 'carol' } }).diagnostics.addressee, 'carol')
  assert.equal(buildWorkingSet({ history, messages: [], binding, targetContext: {} }).diagnostics.addressee, 'unknown')
  // 自触发但本步批次消息里明确带 speaker 时可用它（来源 message）
  const batchSpeaker = buildWorkingSet({ history, messages: [user('t1', '定时提醒正文', { speakerId: 'dora' })], binding: { selfTriggered: true, memoryContext: { speakerId: 'alice' } } })
  assert.equal(batchSpeaker.diagnostics.addressee, 'dora')
  assert.equal(batchSpeaker.diagnostics.addresseeSource, 'message')
})

// ── 隐私过滤矩阵 ────────────────────────────────────────────────────────────
test('隐私过滤矩阵：secret/never_say/only_if_asked/hidden/restricted/private/context/knownBy', () => {
  const scope = { characterId: 'alice', channelId: 'room-1', worldId: 'w1' }
  const mk = (id, tag, patch = {}) => {
    const secret = `绝密_${tag}_不外泄`
    return { secret, message: { ...user(id, `正文 ${secret}`), ...patch } }
  }
  const onlyIfAsked = mk('oa', 'OA', { disclosure: 'only_if_asked' })
  const cases = [
    { name: 'visibility=secret', ...mk('p1', 'VIS', { visibility: 'secret' }), visible: false },
    { name: 'metadata.visibility=secret', ...mk('p2', 'META_VIS', { metadata: { visibility: 'secret' } }), visible: false },
    { name: 'disclosure=never_say', ...mk('p3', 'NEVER', { disclosure: 'never_say' }), visible: false },
    { name: 'metadata.disclosure=never_say', ...mk('p4', 'META_NEVER', { metadata: { disclosure: 'never_say' } }), visible: false },
    { name: 'only_if_asked（未 asked）', ...onlyIfAsked, visible: false },
    { name: 'only_if_asked + asked=true', ...onlyIfAsked, visible: true, options: { asked: true } },
    { name: 'only_if_asked + asked=false', ...onlyIfAsked, visible: false, options: { asked: false } },
    { name: 'only_if_asked + metadata + asked=true', ...mk('p5', 'META_OA', { metadata: { disclosure: 'only_if_asked' } }), visible: true, options: { asked: true } },
    { name: 'secret 即使 asked=true 仍排除', ...mk('p6', 'VIS_ASKED', { visibility: 'secret', disclosure: 'only_if_asked' }), visible: false, options: { asked: true } },
    { name: 'hidden=true', ...mk('p7', 'HIDDEN', { hidden: true }), visible: false },
    { name: 'restricted=true', ...mk('p8', 'RESTRICTED', { restricted: true }), visible: false },
    { name: 'private=true', ...mk('p9', 'PRIVATE', { private: true }), visible: false },
    { name: 'context channelId 不符', ...mk('p10', 'CTX_CHANNEL', { context: { channelId: 'room-2' } }), visible: false },
    { name: 'context channelId 相符', ...mk('p11', 'CTX_OK', { context: { channelId: 'room-1' } }), visible: true },
    { name: 'context worldId 不符', ...mk('p12', 'CTX_WORLD', { context: { worldId: 'w2' } }), visible: false },
    { name: 'context characterId 不符', ...mk('p13', 'CTX_CHAR', { context: { characterId: 'bob' } }), visible: false },
    { name: 'context.knownBy 含当前角色', ...mk('p14', 'CTX_KB_OK', { context: { knownBy: ['alice'] } }), visible: true },
    { name: 'context.knownBy 不含当前角色', ...mk('p15', 'CTX_KB_NO', { context: { knownBy: ['bob'] } }), visible: false },
    { name: 'knownBy 不含当前角色', ...mk('p16', 'KB_NO', { knownBy: ['bob'] }), visible: false },
    { name: 'knownBy 含当前角色', ...mk('p17', 'KB_OK', { knownBy: ['alice'] }), visible: true },
    { name: 'knownBy 但没有任何 scope 身份', ...mk('p18', 'KB_NOSCOPE', { knownBy: ['alice'] }), visible: false, noScope: true },
    { name: 'context.knownBy 但没有任何 scope 身份', ...mk('p19', 'CTX_KB_NOSCOPE', { context: { knownBy: ['alice'] } }), visible: false, noScope: true },
    { name: 'metadata.knownBy 不含当前角色', ...mk('p20', 'META_KB_NO', { metadata: { knownBy: ['bob'] } }), visible: false },
  ]

  for (const c of cases) {
    const messages = [user('pub-before', '公开的上一条'), c.message, assistant('pub-after', '公开的回复')]
    const binding = c.noScope ? {} : { memoryContext: scope }
    const r = buildWorkingSet({ messages, binding }, c.options || {})
    const serialized = JSON.stringify(r)
    if (c.visible) {
      assert.ok(r.ids.includes(c.message.id), `${c.name}: 应被纳入`)
      assert.ok(r.text.includes(c.secret), `${c.name}: 应出现在正文`)
      assert.equal(r.diagnostics.droppedPrivate, 0, `${c.name}: 不应算作隐私剔除`)
    } else {
      assert.ok(!r.ids.includes(c.message.id), `${c.name}: 不应出现在 ids`)
      assert.ok(!r.messages.some(m => m.id === c.message.id), `${c.name}: 不应出现在 messages`)
      assert.ok(!r.text.includes(c.secret), `${c.name}: 正文不能泄露`)
      assert.ok(!serialized.includes(c.secret), `${c.name}: 任何返回字段都不能泄露`)
      assert.equal(r.diagnostics.droppedPrivate, 1, `${c.name}: droppedPrivate 应为 1`)
    }
  }

  // options.scopeContext 同样生效（优先于 binding.memoryContext）
  const scopedByOption = buildWorkingSet({
    messages: [user('s1', '选项作用域内', { context: { channelId: 'room-9' } })],
    binding: { memoryContext: { channelId: 'room-1' } },
  }, { scopeContext: { channelId: 'room-9' } })
  assert.deepEqual(scopedByOption.ids, ['s1'])

  // 多条隐私消息混在一起：全部剔除，droppedPrivate 计数正确，JSON 里无任何秘密串
  const combined = buildWorkingSet({
    messages: [
      user('ok1', '正常一问'),
      mk('s1', '组合一', { visibility: 'secret' }).message,
      mk('s2', '组合二', { disclosure: 'only_if_asked' }).message,
      mk('s3', '组合三', { context: { channelId: 'room-9' } }).message,
      mk('s4', '组合四', { knownBy: ['bob'] }).message,
      assistant('ok2', '正常一答'),
    ],
    binding: { memoryContext: scope },
  })
  assert.deepEqual(combined.ids, ['ok1', 'ok2'])
  assert.equal(combined.diagnostics.droppedPrivate, 4)
  const combinedJson = JSON.stringify(combined)
  for (const tag of ['组合一', '组合二', '组合三', '组合四']) assert.ok(!combinedJson.includes(`绝密_${tag}`))
})

test('隐私消息作为回复目标时不会被补进正文，只留 id 标注；被剔除消息的标题也不泄露', () => {
  const hiddenTarget = {
    ...user('secret-target', '秘密原文_不能出现'),
    title: '机密标题_不能出现',
    visibility: 'secret',
  }
  const reply = user('reply1', '回复那条旧消息', { replyTo: 'secret-target' })
  const r = buildWorkingSet({ messages: [hiddenTarget, reply] })
  assert.deepEqual(r.ids, ['reply1'])
  assert.equal(r.count, 1)
  assert.ok(r.text.includes('- [user] 回复那条旧消息 ↪ 回复 secret-target'))
  assert.ok(!r.text.includes('秘密原文_不能出现'))
  const serialized = JSON.stringify(r)
  assert.ok(!serialized.includes('秘密原文_不能出现'))
  assert.ok(!serialized.includes('机密标题_不能出现'))
  assert.equal(r.diagnostics.droppedPrivate, 1)
})

// ── 非对话消息排除 ──────────────────────────────────────────────────────────
test('只收人类与助手文本：插件/运行时上下文/系统/工具及注入前缀一律排除', () => {
  const secrets = [
    'PLUGIN_SECRET', 'RT_SECRET', 'SKILL_SECRET', 'TIME_SECRET', 'INST_SECRET', 'RULES_SECRET',
    'NOTICE_SECRET', 'PREFIX_SECRET', 'PROGRESS_SECRET', 'SYSTEM_SECRET', 'TOOL_SECRET', 'TOOLBLOCK_SECRET',
  ]
  const messages = [
    user('plugin1', `<memory-recall>插件注入的召回块 PLUGIN_SECRET</memory-recall>`, { source: { kind: 'plugin:dsh-memu-memory', form: 'recall' } }),
    user('rt', '运行时上下文 RT_SECRET', { source: { kind: 'runtime-context' } }),
    user('skill', '技能目录 SKILL_SECRET', { source: { kind: 'skill-catalog' } }),
    user('time', '时间上下文 TIME_SECRET', { source: { kind: 'time-context' } }),
    user('inst', '指令 INST_SECRET', { source: { kind: 'agent-instructions' } }),
    user('rules', '纪律 RULES_SECRET', { source: { kind: 'progress-rules' } }),
    user('notice', '<system-reminder>提醒 NOTICE_SECRET</system-reminder>'),
    user('prefix', '[Plugin context from dsh] 注入前缀 PREFIX_SECRET'),
    user('progress', '（过程纪律提醒）…… PROGRESS_SECRET'),
    { id: 'sys', role: 'system', content: '系统提示 SYSTEM_SECRET' },
    { id: 'tool1', role: 'tool', source: { kind: 'tool' }, content: [{ type: 'tool_result', tool_use_id: 'c1', content: '工具结果 TOOL_SECRET' }] },
    { id: 'toolonly', role: 'assistant', content: [{ type: 'tool_use', id: 'c2', name: 'lookup', input: { query: 'TOOLBLOCK_SECRET' } }] },
    user('plain', '纯文本的人类发言一'),
    assistant('mixed', '助手可见文本'),
    { id: 'plain2', role: 'user', content: '字符串 content 的人类发言二' },
    { id: 'blocks', role: 'user', source: { kind: 'channel-qq' }, content: [{ type: 'text', text: '第一段' }, { type: 'image', url: 'has-TOOLBLOCK_SECRET-in-url' }, { type: 'text', text: '第二段' }] },
    // 有后缀的 harness 来源同样排除（memory-anchor-nudge 之类）
    user('harnessSuffix', '锚点后缀 ANCHOR_SECRET', { source: { kind: 'memory-anchor-nudge' } }),
  ]
  const r = buildWorkingSet({ messages, settings: { workingSetTokens: 1000 } }, { tokens: 1000 })
  assert.deepEqual(r.ids, ['plain', 'mixed', 'plain2', 'blocks'])
  assert.deepEqual(r.messages.map(m => m.id), r.ids)
  assert.equal(r.count, 4)
  assert.equal(r.diagnostics.droppedPrivate, 0)
  const serialized = JSON.stringify(r)
  for (const secret of [...secrets, 'ANCHOR_SECRET', 'has-TOOLBLOCK_SECRET-in-url']) {
    assert.ok(!serialized.includes(secret), `不应泄露/包含 ${secret}`)
  }
  assert.ok(r.text.includes('- [user] 纯文本的人类发言一'))
  assert.ok(r.text.includes('- [assistant] 助手可见文本'))
  assert.ok(r.text.includes('- [user] 字符串 content 的人类发言二'))
  assert.ok(r.text.includes('- [user] 第一段 第二段'))
  assert.ok(!r.text.includes('image'))
})

// ── 消息形状 / 去重 / 合成 id ────────────────────────────────────────────────
test('消息形状：history 与 messages 按 id 去重（messages 版本优先），缺 id 时用确定性合成 id', () => {
  const history = [user('u1', '历史版本'), assistant('a1', '答')]
  const messages = [user('u1', '以 messages 版本为准'), assistant('a1', '答'), { role: 'user', content: '没有 id 的消息' }]
  const r = buildWorkingSet({ history, messages })
  assert.deepEqual(r.ids, ['u1', 'a1', 'anon-1'])
  assert.equal(r.count, 3)
  assert.ok(r.text.includes('- [user] 以 messages 版本为准'))
  assert.ok(!r.text.includes('历史版本'))
  assert.deepEqual(r.messages.map(m => m.id), r.ids)

  // 没有 id 的同一对象在 history / messages 各出现一次：只算一条
  const noId = { role: 'user', content: '无 id 的同一对象' }
  const deduped = buildWorkingSet({ history: [noId], messages: [noId] })
  assert.deepEqual(deduped.ids, ['anon-1'])
  assert.equal(deduped.count, 1)

  // 返回的 messages 只有 id/role/at?/text，不带原始 content/source 等字段
  const pub = buildWorkingSet({
    messages: [user('u1', '正文', { timestamp: '2026-12-17T03:04:05Z', source: { kind: 'user', secretMeta: '不该带出的元数据' } })],
  })
  assert.deepEqual(Object.keys(pub.messages[0]).sort(), ['at', 'id', 'role', 'text'])
  assert.ok(!JSON.stringify(pub).includes('不该带出的元数据'))
  const noAt = buildWorkingSet({ messages: [user('u2', '无时间戳')] })
  assert.deepEqual(Object.keys(noAt.messages[0]).sort(), ['id', 'role', 'text'])
})

test('正文规整与裁剪：折叠空白成单行、默认 400 码点上限、不拆代理对', () => {
  const r = buildWorkingSet({ messages: [user('u1', '第一行\n第二行\t第三行')] })
  assert.ok(r.text.includes('- [user] 第一行 第二行 第三行'))
  assert.ok(!r.text.includes('\n- [user] 第一行\n'))
  assert.equal(r.diagnostics.clipped, false)

  const long = '长'.repeat(1000)
  const clipped = buildWorkingSet({ messages: [user('u1', long)] }, { tokens: 1000 })
  assert.deepEqual(clipped.ids, ['u1'])
  assert.equal([...clipped.messages[0].text].length, 401)
  assert.ok(clipped.messages[0].text.endsWith('…'))
  assert.equal(clipped.diagnostics.clipped, true)
  assert.ok(!clipped.text.includes(long))
  assert.equal(clipped.tokens, estTokens(clipped.text))
  assert.ok(clipped.tokens <= 1000)

  const emoji = '😀'.repeat(500)
  const e = buildWorkingSet({ messages: [user('u1', emoji)] }, { tokens: 2000 })
  assert.equal([...e.messages[0].text].length, 401)
  assert.ok(e.messages[0].text.endsWith('…'))
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(e.messages[0].text))

  // 默认预算 350 下，超长一问一答仍保留为一对，正文被截短到放得下
  const pair = buildWorkingSet({ messages: [user('u1', long), assistant('a1', '收到')] })
  assert.deepEqual(pair.ids, ['u1', 'a1'])
  assert.ok(pair.tokens <= WORKING_SET_DEFAULT_TOKENS)
  assert.equal(pair.tokens, estTokens(pair.text))
  assert.equal(pair.diagnostics.clipped, true)
  assert.ok(pair.messages[0].text.endsWith('…'))
  assert.ok(pair.text.includes('- [assistant] 收到'))
})

// ── 确定性 / 空输入 ─────────────────────────────────────────────────────────
test('确定性：同一输入输出完全一致，不修改（可冻结的）入参', () => {
  const input = deepFreeze({
    messages: [
      user('u1', '在吗', { speakerId: 'alice', timestamp: '2026-12-17T01:00:00Z' }),
      assistant('a1', '在的', { timestamp: '2026-12-17T01:00:05Z' }),
      user('u2', '刚才说什么来着', { replyTo: 'a1' }),
      assistant('a2', '说我在呢', { reply_to: 'u1' }),
    ],
    history: [user('h1', '更早的话'), assistant('h2', '更早的回复')],
    binding: { memoryContext: { speakerId: 'alice', characterId: 'alice' } },
    settings: { workingSetTokens: 200, workingSetMaxMessages: 6 },
    query: '刚才说什么',
  })
  const a = buildWorkingSet(input)
  const b = buildWorkingSet(input)
  assert.equal(JSON.stringify(a), JSON.stringify(b))
  assert.equal(a.text, b.text)
  const c = buildWorkingSet(JSON.parse(JSON.stringify(input)))
  assert.deepEqual(a, c)
  // 同一对象重复调用，结果不随调用次数漂移
  assert.equal(buildWorkingSet(input).tokens, a.tokens)
})

test('空输入 / 无可用消息：返回空结构，diagnostics 字段齐全', () => {
  const inputs = [
    undefined, {}, { messages: [] }, { messages: [], history: [] },
    { messages: [user('u1', '')] }, { messages: [user('u1', '   \n\t ')] },
    { messages: [{ id: 'x', role: 'system', content: '系统消息' }] },
  ]
  for (const input of inputs) {
    const r = buildWorkingSet(input)
    assert.equal(r.text, '')
    assert.equal(r.tokens, 0)
    assert.deepEqual(r.ids, [])
    assert.equal(r.count, 0)
    assert.deepEqual(r.messages, [])
    assert.equal(r.diagnostics.addressee, 'unknown')
    assert.equal(r.diagnostics.addresseeSource, 'unknown')
    assert.equal(r.diagnostics.droppedByBudget, 0)
    assert.equal(r.diagnostics.droppedPrivate, 0)
    assert.equal(r.diagnostics.droppedByWindow, 0)
    assert.equal(r.diagnostics.toolTurn, false)
    assert.equal(r.diagnostics.selfTriggered, false)
    assert.equal(r.diagnostics.clipped, false)
  }
  assert.equal(buildWorkingSet().text, '')
  assert.equal(buildWorkingSet(null, null).text, '')
  assert.equal(buildWorkingSet('not-an-object', 42).text, '')
})
