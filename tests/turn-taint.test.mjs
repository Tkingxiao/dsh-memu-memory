import test from 'node:test'
import assert from 'node:assert/strict'

const taint = await import('../lib/turn-taint.js')

test.beforeEach(() => taint.resetTurnTaintForTests())

test('no tool output means no taint', () => {
  assert.deepEqual(taint.turnTaintState('s1', { turn: 1 }), { tainted: false, tools: [], turn: null, confirmed: false })
})

test('a tool result taints the current turn and keeps only tool names, not content', () => {
  taint.noteUserTurn('s1', { turn: 4, text: '帮我查一下文件' })
  const state = taint.noteToolResult('s1', { turn: 4, toolName: 'read_file' })
  assert.equal(state.tainted, true)
  assert.deepEqual(state.tools, ['read_file'])
  assert.equal(taint.turnTaintState('s1', { turn: 4 }).tainted, true)
  // 下一回合在未确认前仍然受约束（同/下一回合的确认例外）。
  assert.equal(taint.turnTaintState('s1', { turn: 5 }).tainted, true)
  // 再往后按回合过期。
  assert.equal(taint.turnTaintState('s1', { turn: 6 }).tainted, false)
  assert.equal(JSON.stringify(state).includes('文件内容'), false)
})

test('explicit confirmation in the same or next turn clears the taint', () => {
  taint.noteUserTurn('s2', { turn: 1, text: '查天气' })
  taint.noteToolResult('s2', { turn: 1, toolName: 'web_search' })
  assert.equal(taint.isExplicitUserConfirmation('嗯'), false)
  const view = taint.noteUserTurn('s2', { turn: 2, text: '确认，就是这样的，记下来' })
  assert.equal(view.tainted, false)
  assert.equal(view.confirmed, true)
  assert.equal(taint.turnTaintState('s2', { turn: 2 }).tainted, false)
})

test('an ordinary next-turn message does not clear a tool-tainted turn', () => {
  taint.noteUserTurn('s3', { turn: 1, text: '查资料' })
  taint.noteToolResult('s3', { turn: 1, toolName: 'web_search' })
  const view = taint.noteUserTurn('s3', { turn: 2, text: '今天天气不错' })
  assert.equal(view.tainted, true)
  assert.equal(taint.turnTaintState('s3', { turn: 2 }).tainted, true)
  // 第三回合过期。
  assert.equal(taint.turnTaintState('s3', { turn: 3 }).tainted, false)
  taint.noteUserTurn('s3', { turn: 3, text: '继续' })
  assert.equal(taint.turnTaintState('s3', { turn: 3 }).tainted, false)
})

test('confirmations require a real phrase, not just a short acknowledgement', () => {
  assert.equal(taint.isExplicitUserConfirmation('好的'), false)
  assert.equal(taint.isExplicitUserConfirmation('对'), false)
  assert.equal(taint.isExplicitUserConfirmation('确认，就是这条'), true)
  assert.equal(taint.isExplicitUserConfirmation('Yes, that is right, remember this'), true)
  assert.equal(taint.isExplicitUserConfirmation('I confirm this detail'), true)
  assert.equal(taint.isExplicitUserConfirmation(''), false)
})

test('sessions stay isolated and clearing removes only that session', () => {
  taint.noteToolResult('a', { turn: 1, toolName: 'bash' })
  taint.noteToolResult('b', { turn: 1, toolName: 'web_fetch' })
  assert.equal(taint.turnTaintState('a', { turn: 1 }).tainted, true)
  taint.clearTurnTaint('a')
  assert.equal(taint.turnTaintState('a', { turn: 1 }).tainted, false)
  assert.equal(taint.turnTaintState('b', { turn: 1 }).tainted, true)
})

test('a new tool result after an earlier confirmation re-taints the turn', () => {
  taint.noteUserTurn('s4', { turn: 1, text: '开始' })
  taint.noteToolResult('s4', { turn: 1, toolName: 'read_file' })
  taint.noteUserTurn('s4', { turn: 2, text: '确认，记下来' })
  assert.equal(taint.turnTaintState('s4', { turn: 2 }).tainted, false)
  taint.noteToolResult('s4', { turn: 2, toolName: 'web_fetch' })
  assert.equal(taint.turnTaintState('s4', { turn: 2 }).tainted, true)
})

test('the bounded session table evicts old sessions instead of growing forever', () => {
  for (let i = 0; i < 600; i += 1) taint.noteToolResult('bulk-' + i, { turn: 1, toolName: 'bash' })
  // 最早的会话被淘汰，最近的仍在。
  assert.equal(taint.turnTaintState('bulk-0', { turn: 1 }).tainted, false)
  assert.equal(taint.turnTaintState('bulk-599', { turn: 1 }).tainted, true)
})
