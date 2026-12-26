import { DEFAULT_TIME_ZONE } from '../semantics/temporal.js'
import { tokenize, numericSet, polarityAt } from '../retrieval/text-retrieval.js'

// The consolidation worker only sees the transcript as text. Without a visible
// per-turn clock it falls back to the wall clock (or a single batch sceneTime),
// which is exactly how "前天" gets written months away from the scene. The seed
// event keeps the replayed logical time; surface it as a leading text block so
// the worker can pass that turn's observed_at to the write tools.
function eventTimeLabel(event) {
  const explicit = event?.data?.sceneTime
  const at = explicit ? new Date(explicit) : (Number.isFinite(event?.time) ? new Date(event.time) : null)
  if (!at || !Number.isFinite(at.getTime())) return null
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: DEFAULT_TIME_ZONE,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(at)
  const pick = (type) => parts.find((part) => part.type === type)?.value || ''
  return `${pick('year')}-${pick('month')}-${pick('day')} ${pick('hour')}:${pick('minute')}`
}

const SEED_TOOL_RESULT_CHARS = 1_100
const SEED_TOOL_CALL_CHARS = 500
// 编码域的修改重点就在工具结果与调用参数（diff、错误签名、编译输出）里；
// 1.1k/0.5k 只够留下开头。放宽后整窗仍有 ≤500 事件与 12k 文本/条的上限兜着。
const SEED_TOOL_RESULT_CHARS_CODING = 2_200
const SEED_TOOL_CALL_CHARS_CODING = 1_000
const SEED_TEXT_CHARS = 12_000
export const SEED_CATALOG_ENTRIES = 18
export const CARRY_MAX_WINDOWS_DEFAULT = 2

export function seedLimitsFor(domain) {
  return String(domain) === 'coding'
    ? { toolResultChars: SEED_TOOL_RESULT_CHARS_CODING, toolCallChars: SEED_TOOL_CALL_CHARS_CODING }
    : { toolResultChars: SEED_TOOL_RESULT_CHARS, toolCallChars: SEED_TOOL_CALL_CHARS }
}

// 「真实人类消息」的判定在纯模块内的本地副本（lib/media.js 有 IO，不能从 core 引用）。
function isHumanMessageEvent(event) {
  if (event?.type !== 'user/message') return false
  const data = event.data || {}
  return data.source?.kind === 'user' || data.producer === 'host.user'
}

// Types that carry conversation, plus the structural events a seeded Session
// replays. Everything else is host bookkeeping: request headers, permissions,
// runtime snapshots and the plugin's own recall messages. Feeding those to the
// summarizer is how a memory ends up citing its own earlier injection as a user
// fact, so they never enter the seed.
const SEED_EVENT_TYPES = new Set([
  'user/message', 'assistant/message', 'tool/call', 'tool/result',
  'turn/start', 'turn/end', 'step/start', 'step/end',
])

// The subset that joins the host's model-visible surface: every one of these
// must carry a surfaceOp marker, and their seqs form the fold a replacement cites.
const SEED_SURFACE_TYPES = new Set(['system/message', 'user/message', 'assistant/message', 'tool/result'])

function hasNonEmptySystemContent(event) {
  if (event?.type !== 'system/message') return false
  const content = event?.data?.message?.content
  return Array.isArray(content) && content.some((block) => block?.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0)
}

function isFullSystemHeadEvent(event) {
  if (!hasNonEmptySystemContent(event)) return false
  const source = event?.data?.message?.source
  if (!source || !Array.isArray(source.sections)) return true
  return source.reset === true || source.complete === true
}

export function selectSeedSystemHead(allEvents, windowEvents = null) {
  const win = Array.isArray(windowEvents) ? windowEvents : []
  const all = Array.isArray(allEvents) ? allEvents : []
  // Later turns in DSH incremental system-prompt logs carry single-section deltas or
  // empty retired markers. Only pick a window-local system/message if it is a full
  // reset/complete frame; otherwise pull the authoritative full head from the session log.
  for (let i = win.length - 1; i >= 0; i -= 1) {
    if (isFullSystemHeadEvent(win[i])) return win[i]
  }
  const winFirstSeq = Number(win[0]?.seq)
  let bestBeforeWindow = null
  let firstFull = null
  let firstNonEmpty = null
  for (const event of all) {
    if (!hasNonEmptySystemContent(event)) continue
    if (!firstNonEmpty) firstNonEmpty = event
    const isFull = isFullSystemHeadEvent(event)
    if (isFull && !firstFull) firstFull = event
    if (Number.isFinite(winFirstSeq) && Number.isFinite(Number(event.seq)) && Number(event.seq) <= winFirstSeq) {
      if (isFull || !bestBeforeWindow) bestBeforeWindow = event
    }
  }
  if (bestBeforeWindow) return bestBeforeWindow
  if (firstFull) return firstFull
  if (firstNonEmpty) return firstNonEmpty
  return win.find(hasNonEmptySystemContent) || null
}

export function capSeedText(value, limit = SEED_TEXT_CHARS) {
  const text = String(value ?? '')
  return text.length > limit ? text.slice(0, limit) + '…[已截断]' : text
}

function cloneSeedBlocks(blocks, caps = {}, seenToolText = null) {
  const textCap = Number(caps.text) > 0 ? Number(caps.text) : SEED_TEXT_CHARS
  const toolCap = Number(caps.tool) > 0 ? Number(caps.tool) : SEED_TOOL_CALL_CHARS
  const out = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'reasoning') continue
    if (block.type === 'image') { out.push({ type: 'text', text: '[图片/附件]' }); continue }
    if (block.type !== 'text' && block.type !== 'tool-call') { out.push(block); continue }
    if (block.type === 'tool-call') {
      out.push({ ...block, arguments: capSeedText(block.arguments, toolCap) })
      continue
    }
    const text = String(block.text || '')
    // Role cards, emoji catalogs and full unread snapshots repeat verbatim across
    // turns; one copy is enough to summarise what the tool returned.
    if (seenToolText && text && seenToolText.has(text)) {
      out.push({ ...block, text: '[与前面相同的工具输出，已省略]' })
      continue
    }
    if (seenToolText && text) seenToolText.add(text)
    out.push({ ...block, text: capSeedText(text, textCap) })
  }
  return out
}

// Renumber survivors and rewrite every citation to its final index. A replace
// whose endpoints did not survive cannot be replayed at all; report it so the
// caller drops it before seqs are handed out (dropping after renumbering is what
// left holes the host rejected with "seed event at index N has seq M").
function buildSeedEvents(pending, offset) {
  const index = new Map()
  pending.forEach((event, i) => index.set(Number(event.seq), i + offset))
  const prepared = []
  const origins = []
  let dropped = false
  pending.forEach((event, origin) => {
    const next = { ...event, seq: index.get(Number(event.seq)) }
    if (Array.isArray(next.sourceEventSeqs)) {
      const mapped = [...new Set(next.sourceEventSeqs
        .map(value => index.get(Number(value)))
        .filter(value => Number.isInteger(value) && value < next.seq))]
        .sort((a, b) => a - b)
      if (mapped.length) next.sourceEventSeqs = mapped
      else delete next.sourceEventSeqs
    }
    if (next.surfaceOp && typeof next.surfaceOp === 'object' && !Array.isArray(next.surfaceOp)) {
      const start = index.get(Number(next.surfaceOp.startSeq))
      const end = index.get(Number(next.surfaceOp.endSeq))
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || !Array.isArray(next.sourceEventSeqs)) {
        dropped = true
        return
      }
      next.surfaceOp = { op: 'replace', startSeq: start, endSeq: end }
    }
    prepared.push(next)
    origins.push(origin)
  })
  return { prepared, origins, dropped }
}

// Mirror the host's surface-fold checks (session `validateNext`) over a candidate
// seed. A replacement is only accepted when both endpoints are current nodes and
// sourceEventSeqs cite every node the range shadows — dropping a replacement can
// reveal nodes it had shadowed, which is why this must run on the whole seed and
// not just the event being rewritten. Returns the prepared indices that failed.
function seedSurfaceIssues(events) {
  const nodes = []
  const issues = []
  events.forEach((event, index) => {
    if (!SEED_SURFACE_TYPES.has(event.type)) return
    const op = event.surfaceOp
    if (op === 'append') {
      nodes.push(event.seq)
      return
    }
    if (!op || typeof op !== 'object' || Array.isArray(op) || op.op !== 'replace') {
      issues.push(index)
      return
    }
    const startSeq = Number(op.startSeq)
    const endSeq = Number(op.endSeq)
    const startIdx = nodes.indexOf(startSeq)
    const endIdx = nodes.indexOf(endSeq)
    const sources = Array.isArray(event.sourceEventSeqs) ? event.sourceEventSeqs : []
    const cited = new Set(sources)
    if (startSeq >= event.seq || endSeq >= event.seq
      || startIdx < 0 || endIdx < startIdx
      || sources.length === 0 || sources.length !== cited.size
      || sources.some(seq => Number(seq) >= event.seq)
      || nodes.slice(startIdx, endIdx + 1).some(seq => !cited.has(seq))) {
      issues.push(index)
      return
    }
    nodes.splice(startIdx, endIdx - startIdx + 1)
    nodes.push(event.seq)
  })
  return issues
}

/**
 * Build the seed body for one window: only conversation events, with reasoning /
 * replay state / repeated tool output removed, then renumbered seq 0..n so
 * Session's "contiguous from zero" rule holds. The optional catalog event takes
 * seq 0 and is the only synthetic message.
 *
 * Surface replacements are not append-only: their surfaceOp cites the range they
 * shadow, and the host validates those citations while replaying the seed. When
 * the noise filter drops neighbours (or the window starts inside a compacted
 * range), an unremapped startSeq/endSeq points forward or at a node the seed no
 * longer contains and the whole fork is refused. Resolve every replacement
 * against the surviving events, drop the ones that cannot be replayed, and only
 * renumber once the survivor set is stable.
 */
export function compactSeedEvents(events, prelude = null, options = {}) {
  const toolResultChars = Number(options.toolResultChars) > 0 ? Number(options.toolResultChars) : SEED_TOOL_RESULT_CHARS
  const toolCallChars = Number(options.toolCallChars) > 0 ? Number(options.toolCallChars) : SEED_TOOL_CALL_CHARS
  const rawPreludeEvents = (Array.isArray(prelude) ? prelude : (prelude ? [prelude] : []))
    .filter((event) => event && typeof event === 'object')
  const kept = []
  const seenToolText = new Set()
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object' || !SEED_EVENT_TYPES.has(event.type)) continue
    if (event.type === 'user/message' && !isHumanMessageEvent(event)) continue
    const clone = { ...event, data: { ...(event.data || {}) } }
    if (event.type === 'assistant/message') {
      const message = { ...(event.data?.message || {}) }
      const source = { ...(message.source || {}) }
      // The replay state duplicates the response body; it is not conversation.
      delete source.replayState
      message.source = source
      message.content = cloneSeedBlocks(message.content, { text: SEED_TEXT_CHARS, tool: toolCallChars })
      if (message.content.length === 0) message.content = [{ type: 'text', text: '（本轮没有可读的正文）' }]
      clone.data.message = message
      // data.stream is the raw chunk log, not the message the model saw. It must
      // stay present as an (empty) array: DSH 0.2.2-rc.1's seed validation
      // (assertAssistantSettlementShape) requires data.stream to be an array, and
      // deleting it made every consolidation fork seed fail with "invalid
      // settlement fields". An empty array keeps the noise-down intent — the
      // chunks never enter the seed — while satisfying the newer host check;
      // older hosts don't validate the field at all, so this is inert there.
      // Keep an empty array to satisfy the host's assistant-settlement validation.
      clone.data.stream = []
    } else if (event.type === 'tool/result') {
      const message = { ...(event.data?.message || {}) }
      message.content = cloneSeedBlocks(message.content, { text: toolResultChars, tool: toolCallChars }, seenToolText)
      if (message.content.length === 0) message.content = [{ type: 'text', text: '[空工具输出]' }]
      clone.data.message = message
    } else if (event.type === 'tool/call') {
      clone.data.arguments = capSeedText(event.data?.arguments, toolCallChars)
    } else if (event.type === 'user/message') {
      clone.data.content = cloneSeedBlocks(event.data?.content, { text: SEED_TEXT_CHARS })
      const timeLabel = eventTimeLabel(event)
      if (timeLabel) clone.data.content.unshift({ type: 'text', text: `[事件时间 ${timeLabel}]` })
    }
    // Legacy logs can omit the marker; the host refuses a
    // surface-eligible event without one, and inside a seed it can only append.
    if (clone.surfaceOp === undefined && SEED_SURFACE_TYPES.has(clone.type)) clone.surfaceOp = 'append'
    kept.push(clone)
  }

  const sysHead = hasNonEmptySystemContent(options?.systemHead) ? options.systemHead : null
  let firstStepIdx = sysHead ? kept.findIndex((event) => event?.type === 'step/start') : -1
  const firstStep = firstStepIdx >= 0 ? kept[firstStepIdx] : null
  const headTurn = Number(firstStep?.data?.turn)
  const headStep = Number(firstStep?.data?.step)
  const preStepEvents = firstStepIdx > 0 ? kept.slice(0, firstStepIdx) : []
  const preStepSurface = preStepEvents.filter((event) => SEED_SURFACE_TYPES.has(event?.type))
  const canRelocatePreStepUsers = preStepSurface.length > 0
    && preStepSurface.every((event) => event?.type === 'user/message' && (event.surfaceOp === undefined || event.surfaceOp === 'append'))
  const canInjectHead = Boolean(
    sysHead
    && firstStepIdx >= 0
    && Number.isSafeInteger(headTurn) && headTurn >= 1
    && Number.isSafeInteger(headStep) && headStep >= 1
    && (preStepSurface.length === 0 || canRelocatePreStepUsers),
  )
  let preludeEvents
  let offset
  if (canInjectHead) {
    let relocatedUsers = []
    if (canRelocatePreStepUsers) {
      const keptBeforeStep = []
      for (let i = 0; i < firstStepIdx; i += 1) {
        if (SEED_SURFACE_TYPES.has(kept[i]?.type)) relocatedUsers.push(kept[i])
        else keptBeforeStep.push(kept[i])
      }
      kept.splice(0, firstStepIdx, ...keptBeforeStep)
      firstStepIdx = keptBeforeStep.length
    }
    const headBase = [
      {
        type: 'system/message',
        time: sysHead.time ?? firstStep.time ?? Date.now(),
        surfaceOp: 'append',
        data: { turn: headTurn, step: headStep, message: structuredClone(sysHead.data.message) },
      },
      ...rawPreludeEvents.map((event) => ({
        ...event,
        surfaceOp: SEED_SURFACE_TYPES.has(event.type) ? 'append' : event.surfaceOp,
      })),
      ...relocatedUsers,
    ]
    const headEvents = headBase.map((event, idx) => ({ ...event, seq: -(headBase.length - idx) }))
    kept.splice(firstStepIdx + 1, 0, ...headEvents)
    preludeEvents = []
    offset = 0
  } else {
    preludeEvents = rawPreludeEvents.map((event, index) => {
      // Preludes are synthetic and sit at the head, so they can only append: a
      // replacement marker there would cite positions that do not exist yet. The
      // host also refuses a surface-eligible event without a marker at all.
      const surfaceOp = SEED_SURFACE_TYPES.has(event.type) ? 'append' : event.surfaceOp
      return { ...event, seq: index, surfaceOp }
    })
    offset = preludeEvents.length
  }

  let pending = kept
  for (;;) {
    const { prepared, origins, dropped } = buildSeedEvents(pending, offset)
    const issues = seedSurfaceIssues([...preludeEvents, ...prepared])
    if (!dropped && issues.length === 0) return [...preludeEvents, ...prepared]
    // Each pass removes at least one event, so this converges; two passes cover
    // the replacement-cites-a-replacement case the host rejects first.
    const survivors = new Set(origins)
    const doomed = new Set()
    pending.forEach((_, origin) => { if (!survivors.has(origin)) doomed.add(origin) })
    for (const index of issues) doomed.add(origins[index - offset])
    pending = pending.filter((_, origin) => !doomed.has(origin))
  }
}

// A zero-token local filter prioritizes turns likely to produce durable memories.
// Strong signals (dates, promises, corrections, identities) count double; generic
// preference and social words count once. Keep whole turns with adjacent context. If
// nothing stands out, keep the full window rather than silently dropping it.
//
// Select strength terms by domainOf(binding), with unknown domains falling back to
// general. Keep CJK substring matching and use case-insensitive word boundaries for
// Latin terms. Preserve score weights: strong signals count double, weak signals once.
const latin = (words) => words.map((word) => `\\b(?:${word})\\b`)

// 生活/中性对话：现状全域表逐字保留（顺序不变，保证中文得分与旧代码一致）+ 英文补充。
const GENERAL_STRONG = [
  '今天', '明天', '昨天', '前天', '后天', '大后天', '下周', '上周', '这周', '月底', '月初', '年初', '年底',
  '生日', '纪念日', '周年', '星期[一二三四五六日天]', '周[一二三四五六日天]',
  '\\d{1,2}\\s*[月日号]', '\\d{4}\\s*[-/年]', '\\d{1,2}\\s*[点时]',
  '答应', '约定', '说好', '提醒', '帮我', '帮忙', '欠', '借', '还', '截止', '到期', '记得', '别忘', '改口', '说错', '更正', '其实', '矛盾', '两版', '之前说',
  ...latin(['birthday', 'anniversary', 'promised?', 'deadline', 'due', 'owe', 'borrowed', 'changed my mind', 'corrected', 'actually']),
]
const GENERAL_WEAK = [
  '喜欢', '讨厌', '不吃', '不要', '不能', '不想', '边界', '秘密', '别说', '打算', '计划', '准备', '要去', '想去', '叫', '称呼', '名字', '岁', '住', '工作', '职业', '负责', '接手', '登记', '换', '孩子', '父亲', '母亲', '老公', '老婆', '朋友', '同事', '邻居',
  ...latin(['prefers?', 'allergic', "can['’]t eat", 'boundaries?', 'secrets?', 'plans?', 'planned', 'called', 'named', 'ages?', 'lives at', 'works at', 'friends?', 'colleagues?']),
]
// 剧情人际：现状表即 rp 向（沿用 general 的生活词 + 现有人际词），补剧情词与英文同人词。
const RP_STRONG = [...GENERAL_STRONG]
const RP_WEAK = [
  ...GENERAL_WEAK,
  '上位', '下位', '设定', '世界观', '剧情', '人设',
  ...latin(['personas?', 'canon', 'lore', 'headcanons?', 'backstory', 'in character', 'out of character']),
]
// 工程事实（新表）：改了什么/为什么/什么时候上线。bugs 与截止日来自 §6.1 设计表。
const CODING_STRONG = [
  '修复', '修好', '发布', '上线', '部署', '版本', '回滚', '迁移', '破坏性', '依赖升级', '环境变量', '报错', '崩溃', '回归', '截止日',
  ...latin([
    'bugs?', 'fixed', 'fixes', 'fix\\b(?!ture|ing)', 'broke', 'broken', 'deploy(?:ed|s|ing)?', 'release[ds]?',
    'shipped?', 'hotfix(?:es|ed)?', 'rollback(?:ed|s)?', 'migrat(?:e|ed|ion|ing)s?', 'breaking changes?', 'root causes?', 'crash(?:ed|es)?', 'regressions?',
  ]),
]
const CODING_WEAK = [
  '重构', '优化', '测试', '文档', '依赖', '配置', '接口', '日志', '构建', '打包', '命名',
  ...latin(['refactor(?:ed|s|ing)?', 'optimiz(?:e|ed|ing)', 'config(?:s|uration)?', 'env', 'dependenc(?:y|ies)', 'builds?', 'lints?', 'rename[ds]?', 'apis?']),
]
// mixed：rp ∪ coding 并集去重。
const MIXED_STRONG = [...new Set([...RP_STRONG, ...CODING_STRONG])]
const MIXED_WEAK = [...new Set([...RP_WEAK, ...CODING_WEAK])]
const compileSalience = (parts) => new RegExp(parts.join('|'), 'gi')
const SALIENCE_TABLE = {
  general: { strong: compileSalience(GENERAL_STRONG), weak: compileSalience(GENERAL_WEAK) },
  rp: { strong: compileSalience(RP_STRONG), weak: compileSalience(RP_WEAK) },
  coding: { strong: compileSalience(CODING_STRONG), weak: compileSalience(CODING_WEAK) },
  mixed: { strong: compileSalience(MIXED_STRONG), weak: compileSalience(MIXED_WEAK) },
}

function turnText(events) {
  const parts = []
  for (const event of events) {
    if (event.type === 'user/message') {
      for (const block of event.data?.content || []) if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    } else if (event.type === 'assistant/message') {
      for (const block of event.data?.message?.content || []) if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

/** 强 ×2 + 弱 ×1；domain 取 domainOf(binding)（四域），未知域回退 general。 */
export function salienceScore(text, domain = 'general') {
  const table = SALIENCE_TABLE[domain] || SALIENCE_TABLE.general
  const value = String(text)
  const strong = (value.match(table.strong) || []).length
  const weak = (value.match(table.weak) || []).length
  return strong * 2 + weak
}

/**
 * Keep salient complete turns and one neighbour on each side. Coding keeps more:
 * weak signals, every turn that touched a tool, and a doubled turn cap — the
 * change itself lives in the tool calls, not in the prose around them.
 */
export function candidateSeedEvents(events, { maxTurns = 60, domain = 'general' } = {}) {
  const coding = String(domain) === 'coding'
  // 编码域的改动发生在工具调用里，正文常常只有一句「改这个函数」；salience 词表
  // 命中不了就整回合丢掉，种子只剩关键词最多的闲聊。coding 因此放宽：弱词也算数，
  // 带工具调用的回合一律保留，回合上限翻倍。
  const threshold = coding ? 1 : 2
  const cap = coding ? Math.max(Number(maxTurns) || 0, 120) : maxTurns
  const groups = []
  let current = null
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type === 'turn/start' || current === null) {
      current = []
      groups.push(current)
    }
    current.push(event)
    if (event?.type === 'turn/end') current = null
  }
  const kept = new Set()
  groups.forEach((group, index) => {
    const scored = salienceScore(turnText(group), domain) >= threshold
    const worked = coding && group.some((event) => event?.type === 'tool/call')
    if (scored || worked) kept.add(index)
  })
  if (kept.size === 0) return Array.isArray(events) ? [...events] : []
  const expanded = new Set(kept)
  for (const index of kept) {
    if (index > 0) expanded.add(index - 1)
    if (index + 1 < groups.length) expanded.add(index + 1)
  }
  const selected = [...expanded].sort((a, b) => a - b).slice(0, cap)
  const covered = selected.reduce((sum, index) => sum + groups[index].length, 0)
  if (covered >= events.length * 0.8) return [...events]
  return selected.flatMap((index) => groups[index])
}

// Build a zero-token list of required candidates for this window. Topic selection can
// omit new people, handoffs, or brief agreements even when their salience is high. Give
// the worker a short seq-keyed list and require each item to be written or explicitly
// accounted for in the receipt.
const MUST_COVER_PERSON = /叫|自称|称呼|换|接手|改成|换成|新来|同事|师傅|阿姨|房东|店长|老板|邻居|朋友|家人/

/** 频道信封（[私聊:...] 昵称(QQ)[角色] #消息号：正文）与模板尾注不是事实内容。 */
export function candidateSourceText(value) {
  let text = String(value ?? '').replace(/\r/g, '')
  text = text
    .replace(/【本会话是[\s\S]*?(?:】|$)/g, ' ')
    .replace(/【[^】]*(?:QQ私聊|QQ群聊|回复 isGroup)[\s\S]*?(?:】|$)/g, ' ')
    .replace(/（若你此前有未完成的任务清单[\s\S]*?(?:）|$)/g, ' ')
    .replace(/（字数要求：[\s\S]*?(?:）|$)/g, ' ')
    .replace(/\[(?:私聊|群聊)[^\]]*\]\s*(?:\d{1,2}:\d{2}\s+)?[^：\n]{0,120}?#-?\d+\s*[：:]\s*/g, ' ')
    .replace(/\[(?:私聊|群聊)[^\]]*\]/g, ' ')
  const body = text.split('\n').map((line) => line.trim()).filter(Boolean).join(' ')
  return body.replace(/\s+/g, ' ').trim()
}

export function mustCoverCandidates(events, { max = 8, minScore = 3, domain = 'general' } = {}) {
  const groups = []
  let current = null
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type === 'turn/start' || current === null) {
      current = []
      groups.push(current)
    }
    current.push(event)
    if (event?.type === 'turn/end') current = null
  }
  const rows = []
  const seen = new Set()
  groups.forEach((group) => {
    const text = turnText(group)
    const score = salienceScore(text, domain)
    if (score < minScore) return
    const userEvents = group
      .filter((event) => event?.type === 'user/message' && event.data?.source?.kind === 'user')
    const userText = userEvents
      .flatMap((event) => (event.data?.content || []).filter((block) => block?.type === 'text').map((block) => String(block.text || '')))
      .map(candidateSourceText)
      .filter(Boolean)
      .join(' ')
    // 没有真人文本的回合（定时提醒、主动私聊、纯工具回合）不能进必写候选。
    if (!userText) return
    const source = userText.replace(/\s+/g, ' ').trim().slice(0, 90)
    if (!source || /^(?:\[SCHEDULE REMINDER BATCH\]|（当前时间[：:]|【(?:今日计划|主动私聊|定时提醒))/.test(source)) return
    if (seen.has(source)) return
    seen.add(source)
    const observedAt = userEvents
      .map((event) => event.data?.sceneTime || eventTimeLabel(event))
      .find((value) => typeof value === 'string' && value) || null
    rows.push({
      fromSeq: Number(group[0]?.seq),
      throughSeq: Number(group[group.length - 1]?.seq),
      score,
      tag: MUST_COVER_PERSON.test(text) ? '人物/关系' : '事实',
      text: source,
      observedAt,
    })
  })
  return rows
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Number(max) || 8))
    .sort((a, b) => a.fromSeq - b.fromSeq)
}

/** 顺延候选优先占位，但最多 4 条；其余名额留给本窗新候选。 */
export function mergeMustCover(carry, fresh, { max = 8, carryMax = 4 } = {}) {
  const rows = []
  const seen = new Set()
  const add = (row) => {
    if (!row || typeof row.text !== 'string') return
    const key = candidateSourceText(row.text).replace(/\s+/g, '').slice(0, 60)
    if (!key || seen.has(key)) return
    seen.add(key)
    rows.push(row)
  }
  for (const row of (Array.isArray(carry) ? carry : []).slice(0, Math.max(0, Number(carryMax) || 0))) {
    add({ ...row, carried: true })
  }
  for (const row of Array.isArray(fresh) ? fresh : []) add(row)
  return rows.slice(0, Math.max(1, Number(max) || 8))
}

const COVER_DATE_RE = /\d{4}-\d{2}-\d{2}|\d{1,2}\s*月\s*\d{1,2}\s*[日号]?|\d{1,2}\s*[月日号]/g
const COVER_STOP = new Set([
  '我们', '他们', '你们', '现在', '已经', '可以', '什么', '这个', '那个',
  '时候', '今天', '明天', '昨天', '一下', '一个', '还是', '不是', '就是',
])
const COVER_TOKEN_RECALL = 0.55
const COVER_STOP_ATOMS = new Set([
  '我', '你', '他', '她', '它', '们', '咱', '的', '了', '吗', '呢', '吧', '啊', '呀', '哦', '嗯',
  '别', '不', '没', '要', '会', '能', '可', '请', '帮', '给', '把', '被', '让', '在', '有', '是', '就', '都', '也',
])
function coverText(text) {
  // 相对日词由 temporal/numericSet 归一化为日期值核对，单字「昨/明/天」不再作为字面原子要求逐字出现。
  return String(text || '').normalize('NFKC').toLowerCase()
    .replace(COVER_DATE_RE, ' ')
    .replace(/(?:昨天|今天|明天|后天|前天)/g, ' ')
}

const COVER_DISCOURSE_PREFIX_RE = /^(?:请|帮我|拜托)?(?:记住|记下|记一下|记录一下|帮我记住|顺便说一下|顺便一提|顺便补充一下|顺便|补充一下|跟你说一下|跟你讲|我跟你讲|我跟你说|跟你说个事|千万记住|别忘记|对了|其实|另外)[，,：:\s]*/u
function stripCoverDiscourse(text) {
  let out = String(text || '').trim()
  for (let i = 0; i < 3; i += 1) {
    const next = out.replace(COVER_DISCOURSE_PREFIX_RE, '').trim()
    if (next === out) break
    out = next
  }
  return out
}
function coverTokens(text) {
  return new Set(tokenize(text)
    .filter((token) => typeof token === 'string' && token.length >= 2 && !/\d/.test(token) && !COVER_STOP.has(token)))
}
function coverAtoms(text) {
  return new Set(text.match(/[\p{Script=Han}]|[a-z]+/gu) || [])
}
/** Conservative local evidence check; uncertainty keeps the candidate in carry. */
export function candidateCovered(candidate, writtenIds, index) {
  const entries = index?.entries || {}
  const rawText = candidateSourceText(candidate?.text)
  const text = stripCoverDiscourse(rawText) || rawText
  if (!text) return true
  const normalized = coverText(text)
  const wanted = coverTokens(normalized)
  const atoms = coverAtoms(normalized)
  const values = numericSet(text)
  // A date or an uninformative fragment cannot prove a fact was written.
  if (wanted.size < 2 || atoms.size === 0) return false
  for (const id of Array.isArray(writtenIds) ? writtenIds : []) {
    const entry = entries[id]
    if (!entry) continue
    const body = String(entry.title || '') + ' ' + String(entry.content || '')
    const haveValues = numericSet(body)
    if ([...values].some((value) => !haveValues.has(value))) continue
    const normalizedBody = coverText(body)
    const haveAtoms = coverAtoms(normalizedBody)
    if ([...atoms].some((atom) => !COVER_STOP_ATOMS.has(atom) && !haveAtoms.has(atom))) continue
    const have = coverTokens(normalizedBody)
    const shared = [...wanted].filter((token) => have.has(token))
    if (shared.length < Math.min(3, wanted.size) || shared.length / wanted.size < COVER_TOKEN_RECALL) continue
    if (shared.some((token) => polarityAt(text, token) !== polarityAt(body, token))) continue
    return true
  }
  return false
}

/**
 * Pure carry planner: callers inject memory eligibility, session visibility and
 * domain predicates so the scheduling rules stay free of state/memory imports.
 */
export function planCarryCandidatesWith(mustCover, writtenIds, index, {
  maxWindows = CARRY_MAX_WINDOWS_DEFAULT,
  isEligible = (entry) => Boolean(entry),
  visible = (entry) => entry?.visibility !== 'secret',
  inDomain = null,
} = {}) {
  const activeIds = Object.entries(index?.entries || {})
    .filter(([, entry]) => entry && isEligible(entry))
    .filter(([, entry]) => visible(entry))
    .filter(([, entry]) => (!inDomain || inDomain(entry)))
    .map(([id]) => id)
  const coverageIds = [...new Set([
    ...(Array.isArray(writtenIds) ? writtenIds : []),
    ...activeIds,
  ])]
  const deferred = []
  const expired = []
  for (const candidate of Array.isArray(mustCover) ? mustCover : []) {
    if (!candidate || typeof candidate !== 'object') continue
    if (candidateCovered(candidate, coverageIds, index)) continue
    const carriedWindows = (candidate.carried === true ? Number(candidate.carriedWindows) || 0 : 0) + 1
    if (carriedWindows > maxWindows) { expired.push(candidate); continue }
    deferred.push({ ...candidate, carriedWindows })
  }
  return { deferred, expired }
}
