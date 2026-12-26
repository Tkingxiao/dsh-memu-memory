// 回合污点记账：当前回合读过工具结果 / 文件 / 网络内容时，写入必须降级为
// tool/inferred，除非同一或下一回合用户明确确认。污点只活在进程内、按回合过期，
// 不写进记忆条目，也不保存工具输出正文（只记工具名）。
//
// 独立成模块是为了让 memory.js 的写入路径不需要知道事件流细节，也便于纯单测。

const MAX_SESSIONS = 512
const states = new Map() // sessionId -> { turn, tainted, tools, at, confirmedTurn }
const READ_ONLY_MEMORY_TOOLS = new Set([
  'memu_private_recall', 'memu_global_recall', 'memu_private_list', 'memu_global_list',
  'memu_status', 'memu_lexicon_search',
])

export function isReadOnlyMemoryTool(toolName) {
  return READ_ONLY_MEMORY_TOOLS.has(String(toolName || '').trim().toLowerCase())
}

const CONFIRM_PATTERNS = [
  /(?:^|[\s，。,.!！?？])(?:确认|确定|没错|对[，,]?\s*就是|说对了|就是这样|正是如此|属实|记住了|请记住|记下来)(?:[\s，。,.!！?？]|$)/u,
  /(?:确认一下|我确认|确实是这样|就是这样的|可以记|记这条|记下这条)/u,
  /\b(?:confirm(?:ed)?|correct|exactly|yes[,\s]+that(?:'s| is) right|remember (?:this|that)|that(?:'s| is) right)\b/iu,
]

function trimText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

export function isExplicitUserConfirmation(text) {
  const value = trimText(text)
  if (!value) return false
  // 很短的"嗯/好/对"不算明确确认：它们可能只是应答，不足以把工具内容抬成用户事实。
  if (value.length < 2) return false
  return CONFIRM_PATTERNS.some((pattern) => pattern.test(value))
}

function boundedSet(sessionId, state) {
  if (!sessionId) return
  if (states.has(sessionId)) states.delete(sessionId)
  states.set(sessionId, state)
  while (states.size > MAX_SESSIONS) states.delete(states.keys().next().value)
}

function normalizedTurn(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

// 新的人类消息：清掉上一回合的临时状态，但若上一回合有工具污点且这条消息是明确确认，
// 记下 confirmedTurn，使同一/下一回合的写入可以恢复 user_said。
export function noteUserTurn(sessionId, { turn = null, text = '', at = Date.now() } = {}) {
  if (!sessionId) return null
  const previous = states.get(sessionId) || null
  const nextTurn = normalizedTurn(turn)
  const userTurnSeq = (previous?.userTurnSeq || 0) + 1
  const latestTurn = nextTurn !== null
    ? Math.max(nextTurn, Number.isFinite(previous?.latestTurn) ? previous.latestTurn : nextTurn)
    : (previous?.latestTurn ?? null)
  let tainted = previous?.tainted === true
  let sourceTurn = previous?.turn ?? null
  let confirmedTurn = previous?.confirmedTurn ?? null
  let confirmedSeq = previous?.confirmedSeq ?? null
  if (tainted && isExplicitUserConfirmation(text)) {
    confirmedTurn = nextTurn ?? (Number.isFinite(sourceTurn) ? sourceTurn + 1 : null)
    confirmedSeq = userTurnSeq
    tainted = false
  }
  // 污点最多影响到下一回合；再往后自动过期。无数值 turn 时用 userTurnSeq 单调推进。
  if (tainted && nextTurn !== null && Number.isFinite(sourceTurn) && nextTurn > sourceTurn + 1) {
    tainted = false
    sourceTurn = null
  }
  if (tainted && userTurnSeq - (previous?.taintAtUserSeq ?? userTurnSeq) > 1) {
    tainted = false
    if (!Number.isFinite(nextTurn)) sourceTurn = null
  }
  if (confirmedTurn !== null && nextTurn !== null && nextTurn > confirmedTurn + 1) confirmedTurn = null
  if (confirmedSeq !== null && userTurnSeq > confirmedSeq + 1) confirmedSeq = null
  const state = { turn: sourceTurn ?? nextTurn, tainted, tools: tainted ? (previous?.tools || []) : [], at, confirmedTurn, confirmedSeq, userTurnSeq, taintAtUserSeq: previous?.taintAtUserSeq ?? 0, latestTurn }
  boundedSet(sessionId, state)
  return stateView(sessionId, { turn: nextTurn })
}

export function noteToolResult(sessionId, { turn = null, toolName = '', at = Date.now() } = {}) {
  if (!sessionId) return null
  // 记忆自身的只读查询不把外部不可信内容带进上下文，不应污染用户原话。
  if (isReadOnlyMemoryTool(toolName)) return stateView(sessionId, { turn })
  const previous = states.get(sessionId) || {}
  const number = normalizedTurn(turn)
  const userTurnSeq = previous.userTurnSeq || 0
  const latestTurn = number !== null
    ? Math.max(number, Number.isFinite(previous.latestTurn) ? previous.latestTurn : number)
    : (previous.latestTurn ?? null)
  const sameTurn = number !== null && previous.tainted && previous.turn === number
  const tools = sameTurn ? [...(previous.tools || [])] : []
  if (toolName && !tools.includes(String(toolName))) tools.push(String(toolName))
  const state = {
    turn: number ?? previous.turn ?? null,
    tainted: true,
    tools: tools.slice(-16),
    at,
    userTurnSeq,
    taintAtUserSeq: userTurnSeq,
    latestTurn,
    // 同一回合里用户在工具调用前刚做的确认只覆盖之前的工具结果，不覆盖之后的新结果。
    confirmedTurn: sameTurn ? previous.confirmedTurn ?? null : (number !== null && previous.confirmedTurn === number ? null : previous.confirmedTurn ?? null),
    confirmedSeq: null,
  }
  if (number !== null && previous.confirmedTurn === number && !sameTurn) state.confirmedTurn = null
  boundedSet(sessionId, state)
  return stateView(sessionId, { turn: number })
}

function stateView(sessionId, { turn = null } = {}) {
  const state = states.get(sessionId)
  if (!state) return { tainted: false, tools: [], turn: null, confirmed: false }
  const explicitQuery = normalizedTurn(turn)
  const queryTurn = explicitQuery ?? (Number.isFinite(state.latestTurn) ? state.latestTurn : state.turn)
  let validTurn
  if (Number.isFinite(state.turn) && queryTurn !== null) {
    const nextTurnConfirmed = state.confirmedTurn !== null && queryTurn === state.turn + 1
    validTurn = queryTurn === state.turn || ((state.tainted || nextTurnConfirmed) && queryTurn === state.turn + 1)
  } else {
    // 宿主无数值 turn：按准入的人类消息计数窗口限制污点只覆盖当前及紧挨着的下一轮。
    validTurn = ((state.userTurnSeq || 0) - (state.taintAtUserSeq ?? 0)) <= 1
  }
  if (!validTurn) return { tainted: false, tools: [], turn: state.turn, confirmed: false }
  const confirmed = Number.isFinite(state.turn)
    ? (state.confirmedTurn !== null && (state.confirmedTurn === state.turn || state.confirmedTurn === state.turn + 1 || state.confirmedTurn === queryTurn))
    : (state.confirmedSeq !== null && (state.userTurnSeq || 0) - state.confirmedSeq <= 1)
  return {
    tainted: state.tainted === true && !confirmed,
    tools: (state.tools || []).slice(),
    turn: state.turn,
    confirmed,
  }
}

// 返回当前对写入有约束力的污点状态。confirmed=true 表示同/下一回合已明确确认。
export function turnTaintState(sessionId, { turn = null } = {}) {
  if (!sessionId) return { tainted: false, tools: [], turn: null, confirmed: false }
  return stateView(sessionId, { turn })
}

export function clearTurnTaint(sessionId) {
  if (sessionId) states.delete(sessionId)
}

export function resetTurnTaintForTests() {
  states.clear()
}
