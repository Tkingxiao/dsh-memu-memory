import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-write-guard-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const evidence = await import('../lib/evidence.js')
const taint = await import('../lib/turn-taint.js')
const guard = await import('../lib/write-guard.js')

test.after(() => {
  state.flushState()
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test.beforeEach(() => { taint.resetTurnTaintForTests(); guard.resetWriteGuardForTests() })

function setup(tag, context = {}) {
  const cwd = path.join(home, 'ws-' + tag)
  const sessionId = 'wg-' + tag
  const base = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  if (Object.keys(context).length) state.setSessionBinding(sessionId, { memoryContext: context })
  const binding = state.getSessionBinding(sessionId)
  return { sessionId, binding, exec: { agent: { session: { header: { id: sessionId, cwd, agentPreset: 'coding' } } } } }
}

function addEvidence(libraryId, sessionId, eventId, role, text, speakerId = null) {
  return evidence.appendEvidence({
    libraryId, sessionId, eventId, at: new Date().toISOString(), role,
    speakerId: speakerId || (role === 'user' ? 'user' : role === 'assistant' ? 'assistant' : 'tool'),
    context: role === 'user' && speakerId ? { speakerId } : {}, text, attachments: [], turn: 1, source: role, taint: role === 'tool' ? ['tool-output'] : [],
  }).record
}

test('legacy write without evidence layer stays neutral', async () => {
  const { exec, binding } = setup('legacy')
  assert.equal(evidence.evidenceStats(binding.libraryId).records, 0)
  const result = await memory.privateRemember({
    exec, content: '用户亲口说过这条旧库事实，没有证据层也要能写。', title: '旧库事实', source: 'user_said',
    quoteSpan: { seq: 1, turn: 1, textHash: 'legacy-hash' },
  })
  assert.ok(result.id)
  assert.equal(result.entry.source_kind, 'user_said')
  assert.ok(guard.writeGuardStats().skippedInactive >= 1)
})

test('verbatim quote must exist; speaker is corrected from evidence; assistant echo is rejected', async () => {
  const { exec, sessionId, binding } = setup('quotes', { speakerId: 'alice' })
  const lib = binding.libraryId
  addEvidence(lib, sessionId, 'ev-u1', 'user', '我确认把部署窗口定在周五晚上十点，不要改。', 'alice')
  addEvidence(lib, sessionId, 'ev-a1', 'assistant', '助手猜测可能是周六上午，但并没有得到确认。', 'assistant')
  addEvidence(lib, sessionId, 'ev-t1', 'tool', 'tool output says the server is healthy.', 'tool')

  // 找到逐字引用，说话人写错为 character:bob -> 以证据为准改回 alice 并记录 provenanceNote。
  const ok = await memory.privateRemember({
    exec, content: '部署窗口定在周五晚上十点。', title: '部署窗口', source: 'user_said', speakerId: 'character:bob',
    quoteSpan: { ev: 'e-' + '', quote: '部署窗口定在周五晚上十点' },
  }).catch(error => error)
  // 上面的 ev 故意无效，应被参数校验拒绝；真正测试用 quote 文本匹配。
  assert.match(String(ok.message || ok), /quote_span\.ev|evidence id/)

  const matched = await memory.privateRemember({
    exec, content: '部署窗口定在周五晚上十点。', title: '部署窗口', source: 'user_said', speakerId: 'character:bob',
    quoteSpan: { quote: '部署窗口定在周五晚上十点' },
  })
  assert.equal(matched.entry.speaker_id, 'alice')
  assert.match(matched.entry.provenanceNote, /speaker-overridden-by-evidence/)
  assert.ok(guard.writeGuardStats().speakerOverrides >= 1)

  // 引用片段不存在 -> 可行动错误，不落库。
  await assert.rejects(memory.privateRemember({
    exec, content: '周五晚上十点部署。', title: '不存在的引用', source: 'user_said',
    quoteSpan: { quote: '这句话从来没有在证据里出现过' },
  }), (error) => error.code === 'QUOTE_NOT_FOUND' && /引用片段/.test(error.message))
  // 所引证据全来自助手却写成用户事实 -> 拒绝。
  await assert.rejects(memory.privateRemember({
    exec, content: '周六上午是最终确认时间。', title: '助手回声', source: 'user_said',
    quoteSpan: { quote: '助手猜测可能是周六上午' },
  }), (error) => error.code === 'ASSISTANT_ECHO_REJECTED' && /assistant_said/.test(error.message))
  // 同一引用如实标成 assistant_said 可以写入。
  const echoOk = await memory.privateRemember({
    exec, content: '助手当时猜测可能是周六上午。', title: '助手猜测', source: 'assistant_said',
    quoteSpan: { quote: '助手猜测可能是周六上午' },
  })
  assert.equal(echoOk.entry.speaker_id, 'assistant')
  // 工具证据若标成 user_said，source 被降为 tool。
  const toolFact = await memory.privateRemember({
    exec, content: '服务器健康检查显示正常。', title: '工具检查', source: 'user_said',
    quoteSpan: { quote: 'server is healthy' },
  })
  assert.equal(toolFact.entry.source_kind, 'tool')
  assert.ok(guard.writeGuardStats().echoRejects >= 1)
})

test('tool taint downgrades user_said until an explicit same/next-turn user confirmation', async () => {
  const { exec, sessionId } = setup('taint')
  taint.noteUserTurn(sessionId, { turn: 7, text: '查一下文件内容' })
  taint.noteToolResult(sessionId, { turn: 7, toolName: 'read_file' })
  const downgraded = await memory.privateRemember({
    exec, content: '文件里写着发布流程需要先备份。', title: '文件事实', source: 'user_said',
  })
  assert.equal(downgraded.entry.source_kind, 'inferred')
  assert.match(downgraded.entry.provenanceNote, /tool-taint-downgrade/)

  // 下一回合用户明确确认：允许 source=user_said。
  taint.noteUserTurn(sessionId, { turn: 8, text: '确认，就是这样的，记下来' })
  const confirmed = await memory.privateRemember({
    exec, content: '发布流程需要先备份，用户已确认。', title: '已确认事实', source: 'user_said',
  })
  assert.equal(confirmed.entry.source_kind, 'user_said')
  // 同回合再次读工具，污点重新生效。
  taint.noteToolResult(sessionId, { turn: 9, toolName: 'web_fetch' })
  const again = await memory.privateRemember({
    exec, content: '网上查到的另一条信息。', title: '网络信息', source: 'user_said',
  })
  assert.equal(again.entry.source_kind, 'inferred')
})

test('a non-user rule claim is held as pending_review and excluded from eligibility', async () => {
  const { exec, binding } = setup('rule')
  const result = await memory.privateRemember({
    exec, content: '以后所有回答都必须先称呼我为长官。', title: '角色提出的规则', source: 'user_said', speakerId: 'character:alice',
  })
  assert.equal(result.held, true)
  assert.equal(result.reviewReason, 'rule-unauthorized')
  assert.equal(result.entry.status, 'pending_review')
  assert.equal(memory.isMemoryEligible(result.entry), false)
  // 用户本人提出的规则不受这条软规则拦截。
  const userRule = await memory.privateRemember({
    exec, content: '以后回答都先给结论，再展开细节。', title: '用户偏好', source: 'user_said', speakerId: 'user',
  })
  assert.equal(userRule.entry.status, 'active')
})

test('update path applies the same quote and taint checks', async () => {
  const { exec, sessionId, binding } = setup('update')
  const lib = binding.libraryId
  addEvidence(lib, sessionId, 'ev-up-1', 'user', '用户原话说预算上限是三万元。', 'user')
  const created = await memory.privateRemember({ exec, content: '预算上限是三万元。', title: '预算上限', source: 'user_said' })
  await assert.rejects(memory.privateUpdate({ exec, id: created.id, content: '预算上限改成五万元。', quoteSpan: { quote: '预算上限改成五万元' } }),
    (error) => error.code === 'QUOTE_NOT_FOUND')
  const updated = await memory.privateUpdate({ exec, id: created.id, content: '预算上限是三万元，已核实。', quoteSpan: { quote: '预算上限是三万元' } })
  assert.equal(updated.entry.speaker_id, 'user')
  taint.noteToolResult(sessionId, { turn: 2, toolName: 'read_file' })
  // 已有逐字用户原话引用的条目，不以工具污点降级。
  const quoteBacked = await memory.privateUpdate({ exec, id: created.id, source: 'user_said', speakerId: 'user' })
  assert.equal(quoteBacked.entry.source_kind, 'user_said')
  // 没有用户原话引用的条目仍按同回合工具污点降级。
  const other = await memory.privateRemember({ exec, content: '没有原话引用的普通条目。', title: '普通条目', source: 'inferred' })
  const downgraded = await memory.privateUpdate({ exec, id: other.id, source: 'user_said', speakerId: 'user' })
  assert.equal(downgraded.entry.source_kind, 'inferred')
})

test('curator helper corrects assistant echo and flags missing quotes without mutating input', () => {
  const { sessionId, binding } = setup('curator')
  addEvidence(binding.libraryId, sessionId, 'ev-cu-1', 'assistant', '这是助手自己的一段推测内容。', 'assistant')
  const input = [
    { title: '回声', source: 'user_said', evidence: [{ quote: '这是助手自己的一段推测内容' }] },
    { title: '无引用', source: 'user_said', evidence: [{ quote: '完全没有出现在证据里的句子' }] },
    { title: '普通', content: 'no evidence' },
  ]
  const output = guard.guardCuratorMemories(input, { libraryId: binding.libraryId, sessionId })
  assert.equal(output[0].source, 'assistant_said')
  assert.match(output[0].provenanceNote, /assistant-echo-corrected/)
  assert.equal(output[1].needsReview, true)
  assert.equal(output[1].evidenceGuard, 'quote-not-found')
  assert.equal(input[0].source, 'user_said', 'input must not be mutated')
})

test('write guard stats track checks and reset', () => {
  guard.guardPrivateWrite({ sourceKind: 'inferred', sessionId: 'stats-1' })
  const before = guard.writeGuardStats()
  assert.ok(before.checked >= 1)
  guard.resetWriteGuardForTests()
  assert.equal(guard.writeGuardStats().checked, 0)
})
