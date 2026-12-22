import { createUserMessage } from '@deepseek-ai/dsh-llm'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { getSessionBinding, getLibrary, getSettings, setSessionBinding, deleteSessionBinding, loadPrivateIndex, effectiveScope } from './state.js'
import { domainOf, privateRemember, privateDomainFilter, isMemoryEligible, visibleToSession, overdueOpenCommitments } from './memory.js'
import { agentPresetForHeader, presetSetupFor, resolveConsolidationPreset } from './preset-mount.js'
import { prepareConsolidationForkPreset, disposeConsolidationForkPreset, derivedPresetSelection } from './fork-preset.js'
import { loadPromptForDomain, CONSOLIDATION_CONTRACTS } from './prompts.js'
import { policyPrompt } from './memory-policy.js'
import { integrationEvents } from './integration-evidence.js'
import { summarizeRemote } from './remote-summary.js'
import { condenseEvents, condenseLimitsFor, readSessionSnapshot } from './curator.js'
import { record } from './activity-log.js'
import { recordDiagnostic, recordErrorDiagnostic } from './diagnostics.js'
import { ACTIVE_MEMORY_POLICY, assessWake, collectEvidence } from './active-memory.js'
import { entryFingerprint } from './consolidation-receipt.js'
import { DEFAULT_TIME_ZONE } from './temporal.js'
import { consolidationMediaContext, consolidationImageParts, consolidationImageError, CONSOLIDATION_IMAGE_LIMIT, imageTurn, isHumanMessageEvent } from './media.js'
import { claimConsolidationRun, finishConsolidationRun, isConsolidationRunning } from './session-coordination.js'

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

// Short-term entries expire on a clock, so the idle pass is the last moment anyone
// can decide what they were worth. The list is generated in code rather than added
// to the editable prompt body: it is per-library data plus a protocol (which tool
// call means "promote"), and a user editing the template must not be able to break
// the tool names the model is told to use.
export function shortTermBrief(binding, { now = Date.now() } = {}) {
  if (!binding?.libraryId || binding.useLibrary === false) return ''
  let index = null
  try { index = loadPrivateIndex(binding.libraryId) } catch { return '' }
  const inDomain = privateDomainFilter({ binding })
  const rows = Object.entries(index.entries || {})
    .filter(([, e]) => e && inDomain(e) && e.layer === 'short_term' && isMemoryEligible(e, { automatic: true, now }) && visibleToSession(e, binding.sessionId, binding))
    .map(([id, e]) => ({
      id,
      title: e.title || '(untitled)',
      left: Math.max(0, Math.round(((Date.parse(e.expiresAt || '') || 0) - now) / 3_600_000)),
    }))
    .filter((row) => row.left > 0)
    .sort((a, b) => a.left - b.left)
    .slice(0, 20)
  if (rows.length === 0) return ''
  return [
    '[short_term · 快到期了]',
    '下面这些是你近期记下的短期条目，到期会自己消失。逐条决定：',
    '值得留下的升级 —— memu_private_update id=<id> layer=long_term（要补充的正文这次一并写上）；',
    '不重要的归档 —— memu_private_update id=<id> status=archived；',
    '还说不清的别动，它自己会过期。',
    ...rows.map((row) => `- [${row.id}] ${row.title} · 约 ${row.left} 小时后过期`),
  ].join('\n')
}

export function buildPrivateConsolidationPrompt(sessionId) {
  const binding = getSessionBinding(sessionId)
  const library = binding?.libraryId ? getLibrary(binding.libraryId) : null
  const settings = getSettings()
  // One shared body for both backends; only the output contract differs.
  return [
    policyPrompt(binding, 'private-consolidation', {
      libraryName: library ? `${library.name} (${library.id})` : '(unbound)',
    }, () => loadPromptForDomain('private-consolidation', {
      libraryName: library ? `${library.name} (${library.id})` : '(unbound)',
      domain: domainOf(binding),
      mustRememberCap: settings.mustRememberCap,
      shortTermTtlHours: settings.shortTermTtlHours ?? 72,
    }, domainOf(binding))).text,
    '',
    CONSOLIDATION_CONTRACTS.local,
    shortTermBrief({ ...binding, sessionId }),
  ].filter((part) => part && part.trim()).join('\n')
}

/**
 * 一句话说清一个失败原因。
 *
 * 早先这里只写 "... failed" 就返回：诊断页照着这条去查什么也查不到，等于把
 * 报错留在原地。带上 code + message，诊断记录本身就有可复制的证据。
 */
function describeError(error) {
  if (!error) return 'unknown error'
  const code = typeof error.code === 'string' ? error.code : ''
  const message = String(error.message || error)
  return code && !message.startsWith(code) ? code + ': ' + message : message
}
// 把本窗图片随同一条 followup 交给模型：主模型多模态后，fork/worker 直接看像素，
// 不再依赖预先生成的一句描述。图片未全部准入时保留待处理范围，不能拿纯文本成功
// 冒充读图成功；像素只用于理解，attachments 引用仍然只接受 sha256。
export async function dispatchConsolidation(ctx, handle, text, summary, imageParts) {
  const source = { kind: 'plugin:dsh-memu-memory', form: 'notice', summary }
  if (!Array.isArray(imageParts) || imageParts.length === 0) {
    await handle.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source }))
    return 0
  }
  let attachments = null
  try { attachments = ctx?.attachments || null } catch {}
  if (!attachments) { try { attachments = ctx?.get?.('attachments') || null } catch {} }
  if (typeof attachments?.admitPromptContent !== 'function') {
    throw consolidationImageError('admission', 'host attachments.admitPromptContent is unavailable; images remain pending')
  }
  let admitted
  try {
    admitted = await attachments.admitPromptContent([{ type: 'text', text }, ...imageParts])
  } catch (error) {
    throw consolidationImageError('admission', 'host refused consolidation images: ' + describeError(error))
  }
  if (!Array.isArray(admitted) || admitted.filter(part => part?.type === 'image' && part.attachment?.attachmentId).length !== imageParts.length) {
    throw consolidationImageError('admission', 'host did not admit every consolidation image; the range stays pending')
  }
  await handle.agent.followup(createUserMessage({ content: admitted, source }))
  return imageParts.length
}

function noticeMessage(text, summary) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'plugin:dsh-memu-memory', form: 'notice', summary },
  })
}

// "There were new turns" is not the same question as "there is something worth
// keeping". A conversation of greetings, acknowledgements and one-line lookups costs
// a fork (a whole seeded transcript, one model turn) and returns nothing; doing that
// after every idle window is how an automatic pass becomes noise the user turns off.
// This answers the cheap half of the question locally, before a fork exists: is the
// part of the transcript since the last consolidation substantive at all? It has to
// err on the side of running — a false "worth it" costs one model turn, a false
// "skip" silently throws away the only record of a decision — so the bar is low and
// Score only the unprocessed human increment.
import { isAcknowledgement } from './human-text.js'

// Only the events after the last consolidation: a session that has been asleep once
// already keeps all of its old material in the transcript, and scoring the whole file
// again would make every later turn "worth it" forever.
export function unconsolidatedEvents(binding, events) {
  const since = Number(binding?.lastSleepSeq)
  if (!Number.isFinite(since) || since < 0) return Array.isArray(events) ? events : []
  return (events || []).filter((event) => Number(event?.seq) > since)
}

export function assessConsolidationValue(events) {
  let humanTurns = 0
  let humanChars = 0
  let substantive = false
  let humanImages = 0
  let toolCalls = 0
  for (const event of events || []) {
    if (event?.type === 'user/message') {
      // The same rule the transcript condenser uses: only a message the person
      // actually typed counts. Plugin notices, tool output and heartbeats all arrive
      // as messages too, and none of them is a reason to spend a fork.
      if (!isHumanMessageEvent(event)) continue
      const { text, imageCount: images } = imageTurn(event.data)
      if (!text && !images) continue
      humanTurns += 1
      humanChars += text.length
      humanImages += images
      if (text && !isAcknowledgement(text)) substantive = true
      continue
    }
    if (event?.type === 'assistant/message') {
      const blocks = event.data?.message?.content
      if (Array.isArray(blocks)) toolCalls += blocks.filter((block) => block?.type === 'tool-call').length
      continue
    }
    if (event?.type === 'tool/call') toolCalls += 1
  }
  const facts = { humanTurns, humanChars, toolCalls }
  if (humanTurns === 0) return { worth: false, reason: 'no-human-turn', ...facts }
  if (humanImages === 0 && toolCalls === 0 && !substantive) {
    return { worth: false, reason: 'small-talk', ...facts }
  }
  return { worth: true, reason: 'substantive', ...facts }
}

// ---- incremental consolidation window --------------------------------------
// A consolidation fork used to seed the whole transcript up to the snapshot cut,
// so every run re-read the same old tool logs and the model's attention spread
// Forks may reread prior context as conversations grow. Keep each fork bounded: seed
// only the unconsolidated tail, compact noise, and leave the remaining range for the
// next window.
export const CONSOLIDATION_BACKLOG_EVENTS = 200
export const CONSOLIDATION_BACKLOG_TURNS = 10
// 小增量顺延：非手动整理时，少于 3 个真人回合的增量先不 fork。它不推进游标，
// 下一次触发会把顺延的事件一起带上；上限仍由上面的水位常量兜底，饥饿时放行。
export const CONSOLIDATION_MIN_HUMAN_TURNS = 3
// Use a 500-event window and a 600-second budget so slower reasoning can complete a
// window without reducing its scope. Unprocessed events remain pending; retry windows
// use 250 events.
export const CONSOLIDATION_WINDOW_EVENTS = 500
// worker 模式按回合扩展窗口：500 事件切在回合中间时，向后补到该回合的 turn/end。
// worker 的包是 turn-log 记录（单条最多 4000 字符），扩展窗口不会放大模型上下文；
// 它只避免同一回合被连续两窗整条重发。20k 事件是防御上限，正常回合远小于它。
export const WORKER_WINDOW_EXTEND_EVENTS = 20_000
export const CONSOLIDATION_PROBE_MINUTES = 15
export const CONSOLIDATION_SNAPSHOT_FAILURE_LIMIT = 2
// 冻结冷却（issue #4 缺陷 1）：同一快照失败到上限后熔断——但熔断不该是永久锁死。
// 外部条件可能恢复（归档被解除、服务商恢复、effortRefusal 自愈），冷却到期后清零
// 连击、放行一次真实重试；仍失败则按上限重新冻结并重新计时。每个冷却期最多
// LIMIT 次真实 fork，成本有界。
export const CONSOLIDATION_SNAPSHOT_FAILURE_COOLDOWN_MS = 6 * 60 * 60 * 1000
const SEED_TOOL_RESULT_CHARS = 1_100
const SEED_TOOL_CALL_CHARS = 500
// 编码域的修改重点就在工具结果与调用参数（diff、错误签名、编译输出）里；
// 1.1k/0.5k 只够留下开头。放宽后整窗仍有 ≤500 事件与 12k 文本/条的上限兜着。
const SEED_TOOL_RESULT_CHARS_CODING = 2_200
const SEED_TOOL_CALL_CHARS_CODING = 1_000
const SEED_TEXT_CHARS = 12_000
const SEED_CATALOG_ENTRIES = 18

export function seedLimitsFor(domain) {
  return String(domain) === 'coding'
    ? { toolResultChars: SEED_TOOL_RESULT_CHARS_CODING, toolCallChars: SEED_TOOL_CALL_CHARS_CODING }
    : { toolResultChars: SEED_TOOL_RESULT_CHARS, toolCallChars: SEED_TOOL_CALL_CHARS }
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
const SEED_SURFACE_TYPES = new Set(['user/message', 'assistant/message', 'tool/result'])

function capSeedText(value, limit = SEED_TEXT_CHARS) {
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
  const preludeEvents = (Array.isArray(prelude) ? prelude : (prelude ? [prelude] : []))
    .filter((event) => event && typeof event === 'object')
    .map((event, index) => {
      // Preludes are synthetic and sit at the head, so they can only append: a
      // replacement marker there would cite positions that do not exist yet. The
      // host also refuses a surface-eligible event without a marker at all.
      const surfaceOp = SEED_SURFACE_TYPES.has(event.type) ? 'append' : event.surfaceOp
      return { ...event, seq: index, surfaceOp }
    })
  const offset = preludeEvents.length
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

/** 本窗结束后计算下一窗顺延：已覆盖（含库里已有条目）的剔除，超窗丢弃，其余累加次数。 */
export function planCarryCandidates(mustCover, writtenIds, index, { maxWindows = CARRY_MAX_WINDOWS } = {}) {
  const coverageIds = [...new Set([
    ...(Array.isArray(writtenIds) ? writtenIds : []),
    ...Object.keys(index?.entries || {}),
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

const COVER_DATE_RE = /\d{4}-\d{2}-\d{2}|\d{1,2}\s*月\s*\d{1,2}\s*[日号]?|\d{1,2}\s*[月日号]/g
const COVER_STOP = new Set([
  '我们', '他们', '你们', '现在', '已经', '可以', '什么', '这个', '那个',
  '时候', '今天', '明天', '昨天', '一下', '一个', '还是', '不是', '就是',
])
const COVER_TOKEN_RECALL = 0.55
function coverText(text) {
  return String(text || '').normalize('NFKC').toLowerCase().replace(COVER_DATE_RE, ' ')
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
  const text = candidateSourceText(candidate?.text)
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
    // Missing names, actions or objects are not covered by a matching topic/date.
    if ([...atoms].some((atom) => !haveAtoms.has(atom))) continue
    const have = coverTokens(normalizedBody)
    const shared = [...wanted].filter((token) => have.has(token))
    if (shared.length < Math.min(3, wanted.size) || shared.length / wanted.size < COVER_TOKEN_RECALL) continue
    if (shared.some((token) => polarityAt(text, token) !== polarityAt(body, token))) continue
    return true
  }
  return false
}

/** Existing entries, compact, for dedupe/update instead of duplicate writes. */
export function memoryCatalogEvent(binding, now = Date.now()) {
  if (!binding?.libraryId) return null
  let entries = []
  try { entries = Object.entries(loadPrivateIndex(binding.libraryId).entries || {}) } catch { return null }
  const inDomain = privateDomainFilter({ binding })
  const rows = entries
    .filter(([, entry]) => entry && isMemoryEligible(entry, { automatic: true, now }))
    .filter(([, entry]) => inDomain(entry) && visibleToSession(entry, binding.sessionId, binding))
    .sort((a, b) => String(b[1].updatedAt || b[1].createdAt || '').localeCompare(String(a[1].updatedAt || a[1].createdAt || '')))
    .slice(0, SEED_CATALOG_ENTRIES)
    .map(([id, entry]) => `- [${id}] ${capSeedText(entry.title || '(untitled)', 120)} · ${entry.layer || 'long_term'} · ${entry.status || 'active'}`)
  // 欠账单列：目录按更新时间截断，逾期的承诺很可能不在前 N 条里，而整理必须看见它。
  const overdueRows = overdueOpenCommitments({ libraryId: binding.libraryId, now, minOverdueDays: 0, limit: 8, sessionId: binding.sessionId, binding })
    .map(({ id, entry, commitment, dueAt, daysOverdue }) => {
      const who = commitment.counterparty ? `对 ${capSeedText(commitment.counterparty, 40)}：` : ''
      return `- [${id}] ${capSeedText(entry.title || '(untitled)', 80)} · due=${dueAt} · 已逾期 ${daysOverdue} 天 · ${who}${capSeedText(commitment.action, 120)}`
    })
  if (rows.length === 0 && overdueRows.length === 0) return null
  const text = [
    '[memory-catalog · 已有记忆目录（只读上下文，不是用户发言，也不属于本轮转录）]',
    '下面这些是本次整理之前已经写入本库的条目。不要当作用户说过的话，也不要重复创建；同一事实用 memu_private_update id=<id> 合并，真正新增的内容才用 memu_private_remember。',
    ...rows,
    ...(overdueRows.length > 0
      ? ['欠账（status=open 且已过 due_at）：整理时按本轮转录证据结案——兑现写 done、明确取消写 cancelled、确实作废写 expired；没有证据就保留 open，并在正文写明仍欠着谁。',
        ...overdueRows]
      : []),
  ].join('\n')
  return {
    type: 'user/message',
    seq: 0,
    time: now,
    data: createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'plugin:dsh-memu-memory', form: 'notice', summary: 'memory-catalog' },
    }),
    surfaceOp: 'append',
  }
}

function recentUserText(events, limit = 6) {
  const parts = []
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user') continue
    for (const block of event.data?.content || []) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) parts.push(block.text.trim())
    }
  }
  return parts.slice(-limit).join('\n')
}

/**
 * 1.3.1：本窗候选的本地召回命中。worker 不再获得 recall/list 工具，去重所需的
 * 旧条目必须在种子里就给出；这里用插件现有的 BM25 词法腿做零 Token 预召回，
 * 只给 id + 标题 + 一段正文，够 worker 判断 update 还是 remember。
 */
export function memoryRecallEvent({ binding = null, candidates = [], events = [], now = Date.now(), topK = 6 } = {}) {
  if (!binding?.libraryId) return null
  let rows = []
  const inDomain = privateDomainFilter({ binding })
  try {
    rows = Object.entries(loadPrivateIndex(binding.libraryId).entries || {})
      .filter(([, entry]) => entry && isMemoryEligible(entry, { automatic: true, now }))
      .filter(([, entry]) => inDomain(entry) && visibleToSession(entry, binding.sessionId, binding))
      .map(([id, entry]) => ({ ...entry, id }))
  } catch { return null }
  if (rows.length === 0) return null
  const query = [
    ...(Array.isArray(candidates) ? candidates.map((item) => item?.text) : []),
    recentUserText(events),
  ].filter(Boolean).join('\n')
  const tokens = tokenize(query)
  if (tokens.length === 0) return null
  const corpus = buildCorpus(rows)
  const scored = rows
    .map((entry) => ({ entry, score: bm25(tokens, corpus.docs.get(entry.id), corpus) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Number(topK) || 6))
  if (scored.length === 0) return null
  const text = [
    '[memory-recall · 本地召回命中（只读上下文，不是用户发言，也不属于本轮转录）]',
    '下面是与本窗候选最相关的已有条目；只用于去重/合并，不是用户说过的话，也不是新证据。',
    ...scored.map(({ entry }) => `- [${entry.id}] ${capSeedText(entry.title || '(untitled)', 80)} — ${capSeedText(entry.content || '', 90)}`),
  ].join('\n')
  return {
    type: 'user/message',
    seq: 0,
    time: now,
    data: createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'plugin:dsh-memu-memory', form: 'notice', summary: 'memory-recall' },
    }),
    surfaceOp: 'append',
  }
}

/** First `limit` events, trimmed back to a complete turn so a fork never sees half a step. */
export function selectConsolidationWindow(events, limit = CONSOLIDATION_WINDOW_EVENTS) {
  const list = (Array.isArray(events) ? events : []).filter(event => eventSeq(event) !== null)
  if (list.length === 0) return { events: [], fromSeq: null, throughSeq: null, remaining: 0 }
  if (list.length <= limit) return { events: list, fromSeq: eventSeq(list[0]), throughSeq: eventSeq(list[list.length - 1]), remaining: 0 }
  const cutSeq = eventSeq(list[Math.max(0, limit - 1)])
  const sliced = list.filter(event => eventSeq(event) <= cutSeq)
  const safe = safePrefix(sliced, { requireClosedTurn: false })
  const window = safe.ok && safe.events.length > 0 ? safe.events : sliced
  const throughSeq = eventSeq(window[window.length - 1])
  return {
    events: window,
    fromSeq: eventSeq(window[0]),
    throughSeq,
    remaining: list.filter(event => eventSeq(event) > throughSeq).length,
  }
}

/** Bound pixels before fixing the credited snapshot. Never cut inside a message. */
export function selectConsolidationImageWindow(window, limit = CONSOLIDATION_IMAGE_LIMIT) {
  const seen = new Set()
  for (let i = 0; i < window.events.length; i++) {
    const event = window.events[i]
    if (!isHumanMessageEvent(event)) continue
    for (const block of imageTurn(event.data).images) seen.add(block.attachment.attachmentId)
    if (seen.size <= limit) continue
    const prefix = safePrefix(window.events.slice(0, i), { requireClosedTurn: false })
    if (!prefix.ok) throw consolidationImageError('limit', `one message exceeds the ${limit}-image window; the range stays pending`)
    return { ...window, events: prefix.events, throughSeq: prefix.throughSeq, mediaSplit: true,
      remaining: window.remaining + window.events.length - prefix.events.length }
  }
  return window
}

/** Align worker windows to completed turns. If a window ends mid-turn, move that
 * turn to the next window so adjacent windows do not resend it. Return the original
 * range when there is no completed turn for alignment; the caller handles fallback.
 * This applies only to the worker path. Do not move the cursor backward when only a
 * session-level event follows the last turn; a new turn has started only if a
 * turn/start follows the last turn/end. */
export function alignWindowToTurn(window) {
  const events = Array.isArray(window?.events) ? window.events : []
  let lastEnd = null
  for (const event of events) {
    if (event?.type !== 'turn/end') continue
    const seq = eventSeq(event)
    if (seq !== null && (lastEnd === null || seq > lastEnd)) lastEnd = seq
  }
  if (lastEnd === null || lastEnd === window.throughSeq) return window
  const trailing = events.filter((event) => {
    const seq = eventSeq(event)
    return seq !== null && seq > lastEnd
  })
  // 最后回合结束后只剩宿主元数据：整段保留，别为了对齐丢掉转录末尾的事件。
  if (!trailing.some((event) => event?.type === 'turn/start')) return window
  const aligned = events.filter((event) => {
    const seq = eventSeq(event)
    return seq !== null && seq <= lastEnd
  })
  if (aligned.length === 0) return window
  return {
    events: aligned,
    fromSeq: window.fromSeq,
    throughSeq: lastEnd,
    remaining: (Number(window.remaining) || 0) + (events.length - aligned.length),
  }
}

/** Select a worker window by event count, then extend it through the current turn's
 * turn/end. Turn-log entries represent whole turns, so leaving a partial turn for the
 * next window would resend that turn in full. The worker package is bounded by record
 * size, so completing the turn does not enlarge its context. If the extension exceeds
 * the defensive limit, retain the original window.
 */
export function selectWorkerWindow(events, limit = CONSOLIDATION_WINDOW_EVENTS, maxExtend = WORKER_WINDOW_EXTEND_EVENTS) {
  const list = (Array.isArray(events) ? events : []).filter((event) => eventSeq(event) !== null)
  const initial = selectConsolidationWindow(list, limit)
  if (!initial.events || initial.events.length === 0) return initial
  const lastEndIndex = (() => {
    for (let i = initial.events.length - 1; i >= 0; i -= 1) {
      if (initial.events[i]?.type === 'turn/end') return i
    }
    return -1
  })()
  const openAfter = lastEndIndex < 0
    || initial.events.slice(lastEndIndex + 1).some((event) => event?.type === 'turn/start')
  if (!openAfter) return alignWindowToTurn(initial)
  const extraBudget = Math.max(0, Number(maxExtend) || 0)
  if (extraBudget === 0) return alignWindowToTurn(initial)
  const nextEnd = list
    .filter((event) => eventSeq(event) > initial.throughSeq)
    .slice(0, extraBudget)
    .find((event) => event?.type === 'turn/end')
  if (!nextEnd) return alignWindowToTurn(initial)
  const through = eventSeq(nextEnd)
  const extended = list.filter((event) => {
    const seq = eventSeq(event)
    return seq >= initial.fromSeq && seq <= through
  })
  const safe = safePrefix(extended, { requireClosedTurn: false })
  const chosen = safe.ok && safe.events.length > 0 ? safe.events : extended
  const chosenThrough = eventSeq(chosen[chosen.length - 1])
  return {
    events: chosen,
    fromSeq: eventSeq(chosen[0]),
    throughSeq: chosenThrough,
    remaining: list.filter((event) => eventSeq(event) > chosenThrough).length,
  }
}

/** Last complete turn window, for a manual re-check when the cursor is already at the end. */
export function selectTailTurnWindow(events, limit = CONSOLIDATION_WINDOW_EVENTS) {
  const list = (Array.isArray(events) ? events : []).filter(event => eventSeq(event) !== null)
  const slice = list.slice(-limit)
  if (slice.length === 0) return { events: [], fromSeq: null, throughSeq: null, remaining: 0 }
  let start = slice.findIndex(event => event.type === 'turn/start')
  if (start < 0) start = slice.findIndex(event => event.type === 'user/message')
  if (start < 0) return { events: [], fromSeq: null, throughSeq: null, remaining: 0 }
  for (let i = start - 1; i >= 0; i -= 1) {
    if (slice[i].type === 'user/message' && slice[i].data?.source?.kind === 'user') { start = i; break }
    if (slice[i].type === 'turn/end' || slice[i].type === 'turn/start') break
  }
  const window = slice.slice(start)
  const safe = safePrefix(window, { requireClosedTurn: false })
  const chosen = safe.ok && safe.events.length > 0 ? safe.events : window
  return { events: chosen, fromSeq: eventSeq(chosen[0]), throughSeq: eventSeq(chosen[chosen.length - 1]), remaining: 0 }
}

/**
 * 整理游标只能前进：尾部人工重检选中最后一个回合时，窗口可能比已有游标更靠前
 * （例如已经结算过 turn/end 后的 session/end-seed），直接写回会把 lastSleepSeq
 * 从 5099 拉回 5098。统一走这里，取当前值与新值的较大者。
 */
function advanceSleepCursor(sessionId, seq, patch = {}) {
  const next = Number(seq)
  if (!Number.isSafeInteger(next) || next < 0) return null
  const current = (() => {
    try { return Number(getSessionBinding(sessionId)?.lastSleepSeq) } catch { return NaN }
  })()
  const value = Number.isSafeInteger(current) && current >= 0 ? Math.max(current, next) : next
  setSessionBinding(sessionId, { lastSleepSeq: value, ...patch })
  return value
}

// 归档会话集合（issue #4 缺陷 3）：宿主 workspaceRegistry 的 archivedSessionIds 是
// 使命名数组；包装成 Set 供 cycle.js 与 private.js 入口共用。注册表缺失/异常时返回
// null（无信息，不做拦截），与 rpc.js 的读法一致。
export function archivedSessionIdsOf(ctx) {
  try {
    return new Set((ctx?.get?.('workspaceRegistry')?.archivedSessionIds || []).map(String))
  } catch {
    return null
  }
}

export async function requestPrivateConsolidation(ctx, sessionId, options = {}) {
  const binding = getSessionBinding(sessionId)
  if (!binding) return { ok: false, error: 'session is not bound to a memory library; bind it first' }
  if (!binding.libraryId || !effectiveScope(binding).useLibrary) return { ok: false, error: 'private memory is disabled for this session or folder' }
  // 归档会话在宿主 agent/pre-step 必被拒（"the fork turn ended blocked"），fork 只会
  // 白建一次再计两次失败踩进冻结。cycle.js 已在候选阶段事前跳过；这里拦手动调用，
  // 给出明确的 reasonCode 而不是让用户等到失败回执。
  const archived = archivedSessionIdsOf(ctx)
  if (archived?.size && archived.has(String(sessionId))) {
    return {
      ok: false, skipped: 'session-archived', settled: false, reasonCode: 'session-archived',
      error: 'session is archived; unarchive it before consolidating',
    }
  }
  // Always a fork, never the live session's own inbox. `agent.followup` on the
  // chat the user is looking at does queue a real turn — but the host renders a
  // queued next-turn message as a pending draft above the composer (editable,
  // deletable, sent on demand), and once it runs it stays in that transcript
  // forever, re-sent on every later turn. A live session is no exception: the
  // fork seeds the same transcript, so recall quality is unchanged, while the
  // housekeeping turn lands in a scratch subagent session (origin: subagent —
  // out of the window list and out of the injection path) that is disposed.
  if (options.runnerOverride) return requestHistoricalConsolidation(ctx, sessionId, options)
  const configuredWorker = getSettings().consolidationRunner === 'worker'
  const auto = binding.consolidationRunnerAuto
  // 用户明确切到 worker 就不再需要会话级自动回退标记；之后若切回 fork，
  // 会重新验证 fork 路径，而不是永久把用户选择覆盖掉。
  if (configuredWorker && auto) setSessionBinding(sessionId, { consolidationRunnerAuto: null })
  if (!configuredWorker && auto?.runner === 'worker' && auto?.reasonCode === 'guarded-extra-tools') {
    const result = await requestHistoricalConsolidation(ctx, sessionId, {
      ...options, runnerOverride: 'worker', runnerFallback: true,
    })
    return {
      ...result,
      runnerFallback: { from: 'fork', to: 'worker', automatic: true, persisted: true,
        reasonCode: auto.reasonCode, extras: Array.isArray(auto.extras) ? auto.extras : [] },
    }
  }
  const first = await requestHistoricalConsolidation(ctx, sessionId, options)
  // 只有 fork 子会话被“额外工具”污染过的失败才自动改走 worker：已有 guard 诊断、
  // 或该快照因 fork turn blocked 进入冻结（没有重新创建 fork，因此没有 guardExtras）。
  const blockedByGuardedTools = first?.runner === 'fork' && first?.ok === false
    && ((Array.isArray(first.guardExtras) && first.guardExtras.length > 0)
      || /fork turn ended blocked/i.test(String(first.error || '')))
  const frozenAfterGuardedTools = first?.skipped === 'snapshot-failed'
    && /fork turn ended blocked/i.test(String(first.lastError || ''))
  // 派生“只带父人格”预设的 fork 有两条自己的失败出口：子工具面还有 extras、
  // 或宿主编不出工具面（不能把未验证当成功）。它们都还没派发任何 prompt，
  // 回退 worker 的代价只是重建一个隔离执行器。
  const derivedForkFallback = first?.runner === 'fork' && first?.ok === false
    && ['derived-fork-extra-tools', 'derived-fork-unverified'].includes(String(first.reasonCode || ''))
  if (!blockedByGuardedTools && !frozenAfterGuardedTools && !derivedForkFallback) return first
  const extras = Array.isArray(first.guardExtras) ? first.guardExtras.slice(0, 24) : []
  // 有具体额外工具名单（或旧版冻结的 blocked 回执）才值得把这个会话钉在 worker 上；
  // 仅仅“验不了工具面”可能是宿主形态问题，下一次仍给 fork 一次机会，不做永久降级。
  const persistFallback = String(first.reasonCode || '') !== 'derived-fork-unverified'
  const second = await requestHistoricalConsolidation(ctx, sessionId, {
    ...options, runnerOverride: 'worker', runnerFallback: true,
  })
  // 只有 worker 这次真的跑成功，才把会话钉在 worker 上。以前是在等 worker 返回前就先
  // 落盘，worker 碰巧也失败时会话已被永久锁到 worker，且日志说的"本次及后续改用
  // worker"与事实不符（要手动切一次整理执行器才能清掉）。
  const persisted = persistFallback && second?.ok === true
  if (persisted) {
    setSessionBinding(sessionId, {
      consolidationRunnerAuto: { runner: 'worker', reasonCode: 'guarded-extra-tools', at: new Date().toISOString(), extras },
    })
  }
  try {
    record({ kind: 'check', scope: 'private', sessionId, libraryId: binding.libraryId || null, ok: true, level: 'info',
      message: !persistFallback
        ? '整理执行器自动回退：派生 fork 的工具面无法验证，本次改用隔离 worker'
        : persisted
          ? '整理执行器自动回退：fork 子会话仍可见额外工具，本次及后续改用隔离 worker'
          : '整理执行器自动回退：fork 子会话仍可见额外工具，本次改用隔离 worker（本次未成功，不写入会话级回退标记）',
      detail: { from: 'fork', to: 'worker', reasonCode: first.reasonCode || first.skipped || null, extras, persisted } })
  } catch {}
  return {
    ...second,
    runnerFallback: { from: 'fork', to: 'worker', automatic: true, persisted,
      reasonCode: first.reasonCode || 'guarded-extra-tools', extras,
      firstReasonCode: first.reasonCode || first.skipped || null, firstError: first.error || first.lastError || null },
  }
}

// Remote mode: the configured remote chat endpoint writes the memories, then they
// are committed through the same backend. No local agent or tool chain is touched.
export async function requestRemoteConsolidation(ctx, sessionId, { signal, timeoutMs, force = false } = {}) {
  const binding = getSessionBinding(sessionId)
  if (!binding) return { ok: false, error: 'session is not bound to a memory library; bind it first' }
  if (!binding.libraryId || !effectiveScope(binding).useLibrary) return { ok: false, error: 'private memory is disabled for this session or folder' }
  const sessionQuery = ctx.get?.('sessionQuery')
  if (!sessionQuery) return { ok: false, error: 'host has no sessionQuery; cannot read this conversation' }
  try {
    const snapshot = await readSessionSnapshot(sessionQuery, sessionId)
    const events = integrationEvents(sessionId, Array.isArray(snapshot?.events) ? snapshot.events : [])
    if (events.length === 0) return { ok: false, error: 'this session has no content to consolidate' }
    const fresh = unconsolidatedEvents(binding, events)
    if (!force) {
      const value = assessConsolidationValue(fresh)
      if (!value.worth) return { ok: true, sessionId, backend: 'api', count: 0, skipped: value.reason, assessment: value }
    }
    const transcript = condenseEvents(fresh, 60_000, condenseLimitsFor(domainOf(binding)))
    const library = binding.libraryId ? getLibrary(binding.libraryId) : null
    const memories = await summarizeRemote({
      transcript,
      libraryName: library ? `${library.name} (${library.id})` : '(unbound)',
      domain: domainOf(binding),
      signal,
      binding,
      timeoutMs,
    })
    // 写入计数必须说真话：`memories` 是模型给的清单，逐条 privateRemember 可能被
    // 事实级去重拒绝（deduped，不落库）或因矛盾暂扣（pending_review，仅入索引）。
    // count 只数真正落库的；被拒/暂扣分列进 detail，否则"写入 N 条"就是误报。
    let written = 0
    let deduped = 0
    let held = 0
    for (const memory of memories) {
      const outcome = await privateRemember({
        ...memory,
        exec: { agent: { session: { header: { id: sessionId } } } },
        content: memory.content,
        title: memory.title || memory.content,
        tags: memory.tags,
        openLoop: memory.openLoop,
        confidence: memory.confidence,
        source: memory.source || 'inferred',
      })
      if (outcome?.deduped === true) deduped += 1
      else if (outcome?.entry?.status === 'pending_review') held += 1
      else written += 1
    }
    advanceSleepCursor(sessionId, events[events.length - 1]?.seq)
    const result = { ok: true, sessionId, backend: 'api', count: written, deduped, held }
    record({
      kind: 'consolidate', scope: 'private', sessionId, libraryId: binding.libraryId || null, ok: true,
      message: `整理完成（远程）· 写入 ${written}`
        + (deduped ? ` · 去重拦下 ${deduped}` : '')
        + (held ? ` · 待复核 ${held}` : ''),
      detail: { ...result, forced: force },
    })
    return result
  } catch (error) {
    record({
      kind: 'consolidate', scope: 'private', sessionId, libraryId: binding.libraryId || null, ok: false, level: 'error',
      message: '整理失败（远程）：' + String(error?.message || error),
      detail: { forced: force },
    })
    return { ok: false, error: String(error?.message || error) }
  }
}

// `buildForkSeed` lives in dsh-session, which this plugin does not need for
// anything else. Imported lazily so a host that does not expose it loses only
// historical consolidation, not the whole plugin half.
async function loadBuildForkSeed() {
  try {
    const mod = await import('@deepseek-ai/dsh-session')
    return typeof mod?.buildForkSeed === 'function' ? mod.buildForkSeed : null
  } catch {
    return null
  }
}

function agentOptionsFromConfig(config) {
  if (!config || typeof config !== 'object') return null
  const provider = typeof config.provider === 'string' ? config.provider.trim() : ''
  const model = typeof config.model === 'string' ? config.model.trim() : ''
  if (!provider || !model) return null
  const options = { provider, model }
  if (typeof config.reasoningEffort === 'string' && config.reasoningEffort) options.reasoningEffort = config.reasoningEffort
  if (Number.isSafeInteger(config.maxTokens) && config.maxTokens > 0) options.maxTokens = config.maxTokens
  return options
}

// A fork starts a new agent loop and does not inherit the parent's Agent options.
// Use the live request header for an active session or its latest recorded request for
// a closed session. If neither is available, the standard preset cannot resolve
// {{model}}, so do not create the fork. A session with externally appended history may
// have no request header; use the public resume() API to re-register its own loop when
// available. If that capability is unavailable or fails, return null and refuse the fork.
async function inheritedAgentOptions(ctx, sessionId, events) {
  let agents = null
  try { agents = ctx.get?.('agents') || null } catch {}
  const probe = (agent) => {
    try {
      const fromRequest = liveAgentOptions(agent)
      if (fromRequest) return fromRequest
    } catch {}
    return agentOptionsFromConfig(agent?.options)
  }
  let live = null
  try { live = agents?.get?.(sessionId) || null } catch {}
  const direct = probe(live)
  if (direct) return direct
  if (agents && typeof agents.resume === 'function') {
    try {
      const resumed = await agents.resume({ resumeSessionId: sessionId })
      const fromResumed = probe(resumed?.agent || resumed)
      if (fromResumed) return fromResumed
    } catch {}
  }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type !== 'request/header') continue
    const fromEvent = agentOptionsFromConfig(events[i]?.data?.header?.config)
    if (fromEvent) return fromEvent
  }
  return null
}

function turnEndFailure(event) {
  const reason = event?.data?.reason
  if (!reason || typeof reason !== 'object') return 'the fork produced no turn/end event'
  if (reason.kind === 'completed') return null
  const message = reason?.error?.message || reason?.reason?.message || reason?.message
  return 'the fork turn ended ' + (reason.kind || 'without a reason') + (message ? ': ' + message : '')
}

// attachWorkerTools / restrictWorkerTools are shared implementations in worker-pool.js;
// both persistent workers and the 'fork' path import them from that module.

// 活动日志"整理已开始"条目的挂载元数据口径（workerTools* 三件）：
//   workerToolsAttached  实际注册成功的工具名数组；null = 挂载没有完成或无法确认
//                        （fork ctx 无 tools 服务、register 抛错、宿主没回名单），
//                        与"挂全了"严格区分——这正是旧字段把 wanted 全量误报成
//                        已挂载的教训。
//   workerToolsRequested 请求挂载的完整 wanted 名单；与 attached 全等才是全量挂载。
//   workerToolsPartial   true = 未证明 worker 拿到完整 wanted 集（子集、空集、或挂载
//                        整体失败）。刻意把"一件都没挂上"也标 true：若失败标 false，
//                        false 会被一眼读成"全量挂载"，元数据又不准了。
function workerToolsMeta(workerTools, entityReviewOnly) {
  const wanted = entityReviewOnly ? REVIEW_TOOLS : CONSOLIDATION_TOOLS
  if (!workerTools) {
    return { workerToolsAttached: null, workerToolsRequested: wanted, workerToolsPartial: true }
  }
  return {
    workerToolsAttached: Array.isArray(workerTools.attached) ? workerTools.attached : null,
    workerToolsRequested: Array.isArray(workerTools.requested) ? workerTools.requested : wanted,
    workerToolsPartial: workerTools.partial === true,
  }
}

// How long a cancelled fork gets to finish the tool call it was in the middle of.
// Bounded on purpose: a child that ignores the cancel must not hang the sweep, and
// the alternative — disposing immediately — is what let a write land after the range
// was already handed back to pending.
const WORKER_STOP_GRACE_MS = 5_000

import { warn } from './paths.js'
import { effortRefusalOf, markEffortRefused, isEffortRefused } from './effort-policy.js'
export { effortRefusalOf, markEffortRefused, isEffortRefused } from './effort-policy.js'
import { captureSessionSnapshot, eventSeq, safePrefix, snapshotHash } from './consolidation-snapshot.js'
import {
  beginJob, completeJob, failJob, releaseEntityReviewJob, findOperation, noteEvidence, operationKey, sessionState,
  recoverStaleJobs, recordOperation, scopeGenerationOf, clearSessionState, skipRange,
  readCarryCandidates, setCarryCandidates, CARRY_MAX_WINDOWS,
} from './consolidation-ledger.js'
import { decideCompletion, receiptContractText } from './consolidation-receipt.js'
import { buildWorkerBrief, buildEntityReviewBrief, probeToolSurface, CONSOLIDATION_TOOLS, REVIEW_TOOLS, WORKER_WRAPUP_ROUND, WORKER_HARD_STOP_ROUND, workerRoundGuidance, HOST_PROGRAM_ENTRIES } from './consolidation-worker.js'
import { pendingEntityReviewPairs } from './graph.js'
// worker-pool.js owns worker acquisition, retirement, epoch tracking, package assembly,
// and tool mounting; the 'fork' path uses the same tool-mount implementation.
import {
  acquireWorker, workerSurface, attachWorkerTools, buildHandoffPack, buildIncrementPack, loadWorkerIncrement, ensureEntityReviewTools, restrictWindowTools,
  recordEpochProgress, retireWorker, restrictWorkerTools, WORKER_TIMEOUT_LIMIT,
  resolveConsolidationCwd, measurePacket, packetBudgetFit, createConsolidationMeasurement,
} from './worker-pool.js'
import { tokenize, buildCorpus, bm25, numericSet, polarityAt } from './text-retrieval.js'
import { isGoneSessionError } from './cycle.js'
import { autoLinkPrivateMemories } from './private-links.js'
import { resolveConsolidationAgentOptions, ensureConsolidationRoute, consolidationModelInfo, compatibleEffortOptions } from './fork-model.js'

import { consolidationRoute, consolidationPause, toolFailure, pauseConsolidation, clearConsolidationPause, extraToolNames } from './consolidation-guard.js'

function liveAgentOptions(agent) {
  const options = agent?.options
  let request = null
  try { request = agentOptionsFromConfig(agent?.session?.requestHeader?.()?.config) } catch {}
  if (!request) return agentOptionsFromConfig(options)
  const sameRoute = (!options?.provider || options.provider.trim() === request.provider) && (!options?.model || options.model.trim() === request.model)
  if (sameRoute && Number.isSafeInteger(options?.maxTokens) && options.maxTokens > 0) return { ...request, maxTokens: options.maxTokens }
  return request
}

async function consolidationExecutionContext(ctx, sessionId, settings, events, inheritedOptions = null, resolvedInfo) {
  const mode = settings.consolidationModelMode || 'inherit'
  let inherited = inheritedOptions
  if (mode !== 'host' && mode !== 'custom' && !inherited) {
    try {
      const agent = ctx.get?.('agents')?.get?.(sessionId)
      inherited = liveAgentOptions(agent)
    } catch {}
    if (!inherited) {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i]?.type !== 'request/header') continue
        inherited = agentOptionsFromConfig(events[i]?.data?.header?.config)
        if (inherited) break
      }
    }
  }
  const { options } = resolveConsolidationAgentOptions(settings, inherited)
  const configuredEffort = settings.consolidationReasoningEffort
  let effort = configuredEffort && configuredEffort !== 'inherit' ? configuredEffort : options?.reasoningEffort ?? null
  if (options && effort && isEffortRefused([options.provider, options.model, effort].join('|'))) effort = null
  let maxTokens = options?.maxTokens ?? null
  const settingsKey = crypto.createHash('sha256').update(JSON.stringify({
    mode, runner: settings.consolidationRunner || 'fork',
    provider: options?.provider ?? null, model: options?.model ?? null, maxTokens, effort,
  })).digest('hex')
  const info = resolvedInfo === undefined ? await consolidationModelInfo(ctx, options) : resolvedInfo
  if (options && effort && !compatibleEffortOptions({ ...options, reasoningEffort: effort }, info).reasoningEffort) effort = null
  const defaultsComparable = (maxTokens !== null && effort !== null) || (!!info && typeof info === 'object')
  if (maxTokens === null && Number.isSafeInteger(info?.defaultMaxTokens) && info.defaultMaxTokens > 0) maxTokens = info.defaultMaxTokens
  if (effort === null && typeof info?.reasoning?.defaultEffort === 'string') effort = info.reasoning.defaultEffort
  const key = crypto.createHash('sha256').update(JSON.stringify({ settingsKey, maxTokens, effort })).digest('hex')
  return { key, settingsKey, defaultsComparable, maxTokens }
}

// 账本异常必须可见；调用方只有拿到明确的持久租约才可启动 worker。
// 其余读写失败返回保守结果，不得据此推进已确认边界。
function safeLedger(action, fallback = null) {
  try {
    return action()
  } catch (error) {
    try { warn('consolidation ledger: ' + String(error?.message || error)) } catch {}
    return fallback
  }
}

// 交给结果日志的快照身份：有 hash、有边界、没有正文。
function snapshotMetaOf(snapshot) {
  if (!snapshot) return null
  return {
    hash: snapshot.hash,
    source: snapshot.source,
    fromSeq: snapshot.fromSeq,
    throughSeq: snapshot.throughSeq,
    eventCount: snapshot.eventCount,
    droppedEvents: snapshot.droppedEvents,
    capturedAt: snapshot.capturedAt,
  }
}

// Every agent-backend consolidation runs here, live sessions included: the same
// main agent, on a seeded copy of the transcript, writing into the library the
// original used. In-place consolidation would append a housekeeping turn to the
// user's own chat — a queued draft until it runs, then a permanent resident of
// that transcript — so the one visible difference between a live and a closed
// session is that a closed one has to be read back from disk first.
// 一次整理要等多长时间，取决于它要读多少转录：fork 的种子是整段会话，worker 读完才
// Forks read the seeded transcript before writing, so the wait budget must account for
// window size. The 600-second budget covers the configured window; the worker lease
// extends 90 seconds beyond it so stale work can be recovered. Calls that explicitly
// pass maxWaitMs retain that override.
export const CONSOLIDATION_WAIT_POLICY = Object.freeze({
  baseMs: 120_000,
  perEventMs: 350,
  minMs: 600_000,
  maxMs: 600_000,
})

// Deduplicate activity logs during a snapshot-failure freeze: record one entry per
// operation key and timestamp, then ignore repeated sweeps. The in-memory cache may
// reset on restart, allowing one additional record.
const frozenLogStamps = new Map()

export function consolidationWaitBudget(eventCount, policy = CONSOLIDATION_WAIT_POLICY) {
  const count = Number.isFinite(Number(eventCount)) ? Math.max(0, Math.floor(Number(eventCount))) : 0
  const raw = policy.baseMs + count * policy.perEventMs
  return Math.min(policy.maxMs, Math.max(policy.minMs, raw))
}

export async function requestHistoricalConsolidation(ctx, sessionId, options = {}) {
  const { maxWaitMs = null, force = false, trigger = null, runnerOverride = null, runnerFallback = false } = options
  const entityReviewOnly = options.entityReviewOnly === true
  const entityReviewPairs = entityReviewOnly ? (options.entityReviewPairs || []).slice(0, 20) : []
  let binding = getSessionBinding(sessionId)
  if (!binding) return { ok: false, error: 'session is not bound to a memory library; bind it first' }
  if (!binding.libraryId || !effectiveScope(binding).useLibrary) return { ok: false, error: 'private memory is disabled for this session or folder' }

  // The session is claimed before the first await. readSession and agents.create
  // both yield, so two callers arriving in the same tick used to pass the guard
  // together and fork the same transcript twice.
  const abort = new AbortController()
  const claimed = claimConsolidationRun(sessionId, abort, { kind: entityReviewOnly ? 'entity-review' : 'consolidate' })
  if (!claimed.ok) {
    return {
      ok: false,
      running: true,
      reasonCode: claimed.reasonCode,
      error: claimed.reasonCode === 'external-fold-held'
        ? 'an external history fold is in progress for this session'
        : 'this session is already being consolidated',
      ...(claimed.leaseUntil ? { leaseUntil: claimed.leaseUntil } : {}),
    }
  }
  let externalFoldVersion = 0
  try {
    const ledgerAtStart = sessionState(sessionId)
    if (Number(ledgerAtStart.externalFold?.leaseUntil) > Date.now()) {
      finishConsolidationRun(sessionId)
      return {
        ok: false, running: true, reasonCode: 'external-fold-held',
        leaseUntil: Number(ledgerAtStart.externalFold.leaseUntil),
        error: 'an external history fold is in progress for this session',
      }
    }
    externalFoldVersion = Number(ledgerAtStart.externalFoldVersion) || 0
  } catch (error) {
    finishConsolidationRun(sessionId)
    return {
      ok: false, settled: false, retryable: true, reasonCode: 'ledger-unavailable',
      error: 'the consolidation coordination state could not be read: ' + String(error?.message || error),
    }
  }
  let handle = null
  let offSession = null
  // N3：worker 工具循环的软/硬上限。软上限追加收尾提示，硬上限停掉 fork；
  // 已经写入库的条目不会因为硬停被撤销（游标不推进，下一窗重试剩余范围）。
  let workerToolRounds = 0
  const workerToolCalls = new Set()
  let idle = null
  // Stopped once, callable twice: the timeout path and `finally` both need it.
  let stopped = false
  // The host's own order is cancel -> whenIdle -> dispose. dispose() alone does not
  // wait for a tool call in flight, and this fork writes memories *through tools*, so
  // "the fork was stopped" was not true when the timeout path returned: failJob had
  // already handed the range back and the next pass could fork the same window while
  // the old child was still writing. Bounded, because a child that ignores the cancel
  // must not hang the sweep.
  const stopWorker = async () => {
    if (stopped) return
    stopped = true
    try { abort.abort() } catch {}
    try { offSession?.() } catch {}
    if (idle) {
      let graceTimer
      try {
        await Promise.race([
          idle.then(() => {}, () => {}),
          // Deliberately NOT unref'd: this promise is what we are awaiting, so an
          // unref'd timer lets the event loop drain while the await is still pending
          // and the caller (or the test runner) is left holding a promise that can
          // never settle. A <=5s hold on the loop is the correct trade.
          new Promise((resolve) => { graceTimer = setTimeout(resolve, WORKER_STOP_GRACE_MS) }),
        ])
      } catch {} finally { clearTimeout(graceTimer) }
    }
    try { await handle?.dispose?.() } catch {}
  }
  let turnEnd = null
  let jobId = null
  let scopeChanged = null
  let workerTools = null
  let workerRestriction = null
  let reviewTools = null
  let releaseWindowTools = null
  // 派生“只带父人格”的临时预设：生命周期跨 create，失败路径与 finally 都要注销。
  let forkPresetLease = null
  let derivedFork = false
  let forkPresetRows = 0
  // 执行器选择在 try 内赋值；finally 需要 workerMode 来决定清理口径（worker 模式
  // 不销毁 worker——它的生命周期归 epoch，见 §15.2 改动点 6）。
  let workerMode = false
  // worker 生命周期上绑定的 epoch abort（acquireWorker 返回）。续窗的硬停/重验必须
  // abort 它才停得住持久 worker——窗口级 abort 只在出生那次被宿主接进生命周期。
  let workerEpochAbort = null
  const assistantTexts = []
  let childId = null
  let accounting = null
  let executionContext = null
  let route = null
  let guardedExtras = []
  // 每次整理都要在活动日志里留一条：谁触发（手动/空闲）、fork 有没有建、结果是完成、
  // 超时还是失败。否则"点了没反应"只能靠翻会话文件才知道发生了什么。
  const finish = (result) => {
    result = { ...result, runner: workerMode ? 'worker' : 'fork', measurement: accounting?.measurement || null,
      ...(derivedFork ? { presetDerived: true, personaRows: forkPresetRows } : {}),
      ...(guardedExtras.length ? { guardExtras: guardedExtras.slice() } : {}) }
    const ok = result?.ok === true
    const skipped = Boolean(result?.skipped)
    const skipText = !skipped
      ? ''
      : (['small-talk', 'no-human-turn', 'no-value', 'no-new-events'].includes(result.skipped)
        ? '跳过（没有值得记的内容）'
        : '跳过 · ' + result.skipped)
    record({
      kind: 'consolidate',
      scope: 'private',
      sessionId,
      libraryId: binding.libraryId || null,
      ok,
      level: ok ? 'info' : (result?.timedOut ? 'warn' : 'error'),
      message: (entityReviewOnly ? '实体自动裁决' : '整理') + (ok ? (skipped ? skipText : '完成') : (result?.timedOut ? '超时' : '失败'))
        + (entityReviewOnly ? '' : force ? ' · 手动' : (options.trigger === 'backlog' ? ' · 水位' : ' · 空闲'))
        + (result?.childId ? ' · fork ' + result.childId.slice(-8) : '')
        + (result?.reasonCode ? ' · ' + result.reasonCode : '')
        + (result?.error ? '：' + String(result.error) : '')
        + (result?.count !== undefined ? ' · 写入 ' + result.count : '')
        + (result?.wrote !== null && result?.wrote !== undefined ? ' · 索引 +' + result.wrote : '')
        + (result?.scanned !== undefined ? ' · 扫描 ' + result.scanned + ' 事件 / 新 ' + (result.fresh ?? '?') : ''),
      detail: { force, jobId, ...result },
      refs: [],
    })
    return result
  }
  try {
    const baseSettings = getSettings()
    const settings = runnerOverride === 'worker' ? { ...baseSettings, consolidationRunner: 'worker' } : baseSettings
    workerMode = settings.consolidationRunner === 'worker'
    accounting = createConsolidationMeasurement(workerMode ? 'worker' : 'fork')
    // 僵尸租约先回收：进程被杀之后 inflight 会留在账本里，不能让一条死记录永久挡住这个会话。
    safeLedger(() => {
      const recovered = recoverStaleJobs()
      if (recovered.length > 0) {
        record({ kind: 'check', scope: 'private', ok: true, message: '回收 ' + recovered.length + ' 个过期整理租约', detail: { recovered } })
      }
      return recovered
    })

    // 读不到会话就什么都不用谈，所以先确认快照能力，再确认 fork 能力——
    // 失败信息要说清缺的是哪一个（readSession/observeSession 还是 agents.create）。
    const sessionQuery = (() => { try { return ctx.get?.('sessionQuery') || null } catch { return null } })()
    if (!sessionQuery || (typeof sessionQuery.readSession !== 'function' && typeof sessionQuery.observeSession !== 'function')) {
      return finish({
        ok: false, sessionId, code: 'unavailable', reasonCode: 'no-session-query', settled: false,
        error: 'host has no sessionQuery.readSession / observeSession; historical consolidation is unavailable',
      })
    }
    const agents = ctx.get?.('agents')
    if (typeof agents?.create !== 'function') {
      return finish({ ok: false, sessionId, code: 'unavailable', reasonCode: 'no-agents-service', settled: false, error: 'host has no agents.create; historical consolidation is unavailable' })
    }
    const buildForkSeed = workerMode || entityReviewOnly ? null : await loadBuildForkSeed()
    if (!workerMode && !entityReviewOnly && !buildForkSeed) {
      return finish({ ok: false, sessionId, code: 'unavailable', reasonCode: 'no-fork-seed', settled: false, error: 'dsh-session buildForkSeed is unavailable' })
    }

    // 安全快照：cut 固定、身份可核验。未闭合的回合、没配对的工具调用、半截 step 在这里就被挡住，
    // rather than pass them to the worker as evidence. If a safe snapshot is unavailable,
    // defer the job.
    const captured = await captureSessionSnapshot(ctx, sessionId, { signal: abort.signal })
    if (!captured.ok) {
      if (captured.code === 'deferred') {
        return finish({ ok: true, sessionId, skipped: captured.reasonCode, settled: false, deferred: true, reasonCode: captured.reasonCode, detail: captured.error })
      }
      // 会话已被删除（host 回答 not found）是正常生命周期，不是整理故障：标记
      // sessionGone（空闲扫描从此跳过）、记 info 级 check 而不是 error——删除的
      // Deleted sessions are a normal lifecycle state, not a consolidation failure.
      if (isGoneSessionError(captured.error)) {
        setSessionBinding(sessionId, { sessionGone: true, sessionGoneAt: new Date().toISOString(), sleepRetryAt: null, sleepAttempts: 0, lastSleepError: null })
        try { clearSessionState(sessionId) } catch {}
        record({
          kind: 'check', scope: 'private', sessionId, libraryId: binding.libraryId || null, ok: true,
          message: '对话已删除，不再整理（session not found）',
          detail: { reasonCode: 'session-gone' },
        })
        return { ok: false, sessionId, code: 'session-gone', reasonCode: 'session-gone', settled: false, retryable: false, error: captured.error }
      }
      return finish({
        ok: false, sessionId, code: captured.code, reasonCode: captured.reasonCode, settled: false,
        retryable: captured.retryable === true, error: captured.error,
      })
    }
    const fullSnapshot = captured.snapshot
    const events = captured.events
    const modelModeSetting = settings.consolidationModelMode || 'inherit'
    let inherited = null
    if (modelModeSetting === 'inherit') {
      try { inherited = liveAgentOptions(agents.get?.(sessionId)) } catch {}
      if (!inherited) inherited = agentOptionsFromConfig(events.findLast(event => event?.type === 'request/header')?.data?.header?.config)
    }
    route = consolidationRoute(settings, inherited, entityReviewOnly)
    const pause = !force && consolidationPause(binding, route, options.now)
    if (pause) return { ok: true, sessionId, skipped: 'tools-paused', deferred: true, settled: false, retryable: false,
      reasonCode: pause.reasonCode, cooldownUntil: new Date(pause.until).toISOString() }
    const failTools = async (reasonCode, failure) => {
      if (workerMode && childId) await retireWorker(ctx, childId, 'failure', { handoff: false })
      if (jobId) safeLedger(() => failJob({ sessionId, jobId, reasonCode, retryable: false, error: failure.error }))
      pauseConsolidation({ ...binding, sessionId }, route, reasonCode, failure, options.now, jobId)
      return finish({ ok: false, code: 'unavailable', sessionId, childId, reasonCode, settled: false, retryable: false, toolsPaused: true,
        entityReviewOnly, error: failure.error, ...(entityReviewOnly ? { processed: 0, pending: entityReviewPairs.length } : {}) })
    }
    const storedCursor = Number(binding.lastSleepSeq)
    if (!entityReviewOnly && storedCursor > fullSnapshot.throughSeq) {
      const ledgerState = safeLedger(() => sessionState(sessionId))
      const checked = ledgerState?.checked
      const checkedEvents = checked ? events.filter(event => event.seq >= checked.fromSeq && event.seq <= checked.throughSeq) : []
      const verified = checked && !(Number(ledgerState.inflight?.leaseUntil) > Date.now()) && ['completed', 'skipped'].includes(checked.status)
        && Number.isSafeInteger(checked.fromSeq) && Number.isSafeInteger(checked.throughSeq)
        && checked.fromSeq >= 0 && checked.throughSeq >= checked.fromSeq && checked.throughSeq <= fullSnapshot.throughSeq
        && checkedEvents.length === checked.eventCount && eventSeq(checkedEvents[0]) === checked.fromSeq
        && eventSeq(checkedEvents.at(-1)) === checked.throughSeq
        && checked.snapshotHash === snapshotHash(checkedEvents, checked.fromSeq, checked.throughSeq)
      const current = getSessionBinding(sessionId)
      if (!verified || current?.lastSleepSeq !== binding.lastSleepSeq || scopeGenerationOf(current) !== scopeGenerationOf(binding)) {
        return finish({ ok: false, sessionId, settled: false, retryable: true, reasonCode: 'cursor-ahead-of-snapshot',
          snapshot: snapshotMetaOf(fullSnapshot), error: 'the consolidation cursor is ahead of the transcript and no matching checked snapshot can prove a recovery point' })
      }
      binding = setSessionBinding(sessionId, { lastSleepSeq: checked.throughSeq })
      warn('consolidation cursor recovered for ' + sessionId + ': ' + storedCursor + ' -> ' + checked.throughSeq + ' (checked snapshot verified)')
      record({ kind: 'check', scope: 'private', sessionId, libraryId: binding.libraryId, ok: true,
        message: '整理游标已从核验通过的账本恢复', detail: { reasonCode: 'cursor-recovered', previousSeq: storedCursor, throughSeq: checked.throughSeq, snapshotHash: checked.snapshotHash } })
    }
    const fresh = unconsolidatedEvents(binding, events)
    if (events.length === 0) return finish({ ok: false, sessionId, reasonCode: 'empty-snapshot', settled: false, error: 'this session has no content to consolidate' })
    // A manual click on an already-settled session still re-checks the tail instead
    // of replaying megabytes; automatic runs only look at what the cursor has not
    // covered. Either way the fork gets one bounded window, not the whole log.
    const candidateEvents = entityReviewOnly || force && fresh.length === 0 ? selectTailTurnWindow(events).events : fresh
    if (candidateEvents.length === 0) {
      return finish({ ok: true, sessionId, skipped: 'no-new-events', settled: true, snapshot: snapshotMetaOf(fullSnapshot) })
    }
    const generationAtStart = scopeGenerationOf(binding)
    // 待检查边界与已确认边界分开记：证据到达就记一次，失败不回退。
    if (!entityReviewOnly) safeLedger(() => noteEvidence({ sessionId, fromSeq: fullSnapshot.fromSeq, throughSeq: fullSnapshot.throughSeq }))

    let value = null
    if (!force && !entityReviewOnly) {
      value = assessConsolidationValue(candidateEvents)
      // 这一批里没有真人回合、或只有一句「好的继续」：这一段确实没什么可整理的，
      // 是终态而不是 deferral——写入完成边界由 cycle 落到 lastSleepAt，下一次真人
      // 消息到达前不再重扫同一个寒暄窗口。
      if (!value.worth) {
        // A terminal policy skip advances the coarse cursor and checked range:
        // otherwise the same greetings stay pending forever and the sweep keeps
        // treating them as a real backlog.
        safeLedger(() => skipRange({ sessionId, snapshot: fullSnapshot, reasonCode: value.reason }))
        advanceSleepCursor(sessionId, fullSnapshot.throughSeq)
        return finish({
          ok: true, sessionId, skipped: value.reason, settled: true, deferred: false,
          reasonCode: value.reason, assessment: value, snapshot: snapshotMetaOf(fullSnapshot),
        })
      }
      // 事件/回合水位：积压到一定规模就直接整理，不再等评分。它和空闲触发是
      // 两条腿：空闲保证收尾，水位保证一场持续几小时的会话不会攒到几千条才动。
      const backlog = candidateEvents.length >= CONSOLIDATION_BACKLOG_EVENTS
        || Number(value.humanTurns) >= CONSOLIDATION_BACKLOG_TURNS
      if (options.trigger === 'backlog' && !backlog) {
        return finish({
          ok: true, sessionId, skipped: 'backlog-below-threshold', settled: false, deferred: true,
          reasonCode: 'backlog-below-threshold', assessment: value, snapshot: snapshotMetaOf(fullSnapshot),
          trigger: options.trigger,
        })
      }
      if (!backlog) {
        // 加权判定：短空闲要求分数达标，长空闲（饥饿阈值）无条件放行；
        // 阈值与权重集中在 lib/active-memory.js，可根据回放标定。
        const activeAt = Math.max(...[binding.lastTurnAt, binding.lastInboundAt, binding.lastAgentIdleAt].map(at => Date.parse(at) || 0))
        const idleMinutes = activeAt ? ((options.now ?? Date.now()) - activeAt) / 60_000 : Infinity
        const starved = idleMinutes >= Number(settings.activeMemoryStarvationMinutes ?? ACTIVE_MEMORY_POLICY.starvationMinutes)
        // 小增量顺延：不 fork、不推进游标；下一次触发把这段一起带上。
        // 首次整理（还没有成功游标）不受限，尽快建立记忆基线；饥饿（长时间空闲）
        // 仍然放行，保证收尾；force 手动路径不经过这里。
        const firstPass = binding.lastSleepSeq == null
        if (!starved && !firstPass && Number(value.humanTurns) < CONSOLIDATION_MIN_HUMAN_TURNS) {
          return finish({
            ok: true, sessionId, skipped: 'below-min-turns', settled: false, deferred: true,
            reasonCode: 'below-min-turns', assessment: value, snapshot: snapshotMetaOf(fullSnapshot),
            trigger: options.trigger,
          })
        }
        const evidence = collectEvidence(candidateEvents)
        const wake = assessWake({
          evidence,
          starved,
          transcriptEvents: events.length,
          // No backlog means this entire increment fits in one bounded window.
          windowEvents: candidateEvents.length,
          pendingEvents: candidateEvents.length,
          policy: { ...ACTIVE_MEMORY_POLICY, minScore: Number(settings.activeMemoryMinScore ?? ACTIVE_MEMORY_POLICY.minScore) },
        })
        record({
          kind: 'check',
          scope: 'private',
          sessionId,
          libraryId: binding.libraryId || null,
          ok: wake.wake,
          message: (wake.wake ? '主动检查触发' : '主动检查跳过')
            + ' · score ' + wake.score
            + ' · ' + wake.reason
            + ' · 空闲 ' + (Number.isFinite(idleMinutes) ? Math.round(idleMinutes) + ' 分钟' : '未知')
            + ' · 会话 ' + events.length + ' 事件'
            + ' · 待整理 ' + candidateEvents.length + ' 事件'
            + ' · 快照 ' + fullSnapshot.hash,
          detail: { trigger: options.trigger || 'idle', reason: wake.reason, score: wake.score, parts: wake.parts, starved, transcriptEvents: events.length, pendingEvents: candidateEvents.length, snapshot: snapshotMetaOf(fullSnapshot) },
        })
        if (!wake.wake) return finish({ ok: true, sessionId, skipped: 'low-score', settled: false, assessment: value, score: wake.score, parts: wake.parts, snapshot: snapshotMetaOf(fullSnapshot) })
      }
    }

    // One bounded window per run: the next sweep continues from the new cursor.
    // 失败重试（sleepAttempts>0）时窗口减半：同一游标反复超时不该每次都付整窗成本，
    // 前半段先结算，剩余留给下一次。
    const sleepAttempt = Number(binding.sleepAttempts || 0)
    const windowLimit = sleepAttempt > 0 ? Math.floor(CONSOLIDATION_WINDOW_EVENTS / 2) : CONSOLIDATION_WINDOW_EVENTS
    // Runner and model route use the same settings snapshot captured before awaits.
    // worker 模式按回合取窗（切在回合中间时向后补到 turn/end，避免同一回合
    // 被连续两窗整条重发）；fork 路径窗口定义不变。
    let window = workerMode
      ? selectWorkerWindow(candidateEvents, windowLimit)
      : selectConsolidationWindow(candidateEvents, windowLimit)
    if (window.events.length === 0) {
      return finish({ ok: true, sessionId, skipped: 'empty-window', settled: true, snapshot: snapshotMetaOf(fullSnapshot) })
    }
    if (!entityReviewOnly) window = selectConsolidationImageWindow(window)
    const imageParts = entityReviewOnly ? [] : await consolidationImageParts({ ...binding, sessionId }, window.events)
    const windowSnapshot = {
      ...fullSnapshot,
      fromSeq: window.fromSeq,
      throughSeq: window.throughSeq,
      eventCount: window.events.length,
      hash: snapshotHash(window.events, window.fromSeq, window.throughSeq),
    }
    const snapshot = windowSnapshot
    const snapshotMeta = snapshotMetaOf(windowSnapshot)
    // 范围大小决定等多久：显式给了就听调用方的，没给按这一窗的事件数推。
    const budgetMs = Number.isInteger(maxWaitMs) && maxWaitMs > 0 ? maxWaitMs : consolidationWaitBudget(window.events.length)
    // 幂等：同一份固定快照已经结算过就不再 fork 一次（失败的部分写入靠操作键判同再试，
    // 而不是靠"同一个主题就跳过"）。
    const opKey = operationKey({ sessionId, libraryId: binding.libraryId, snapshotHash: windowSnapshot.hash, scopeGeneration: generationAtStart,
      kind: entityReviewOnly ? 'entity-review' : 'consolidate' })
    const previous = entityReviewOnly ? null : safeLedger(() => findOperation(sessionId, opKey))
    if (previous && (previous.outcome === 'completed' || previous.outcome === 'skipped')) {
      return finish({ ok: true, sessionId, skipped: 'already-consolidated', settled: true, snapshot: snapshotMeta, credential: previous })
    }
    // 同一份快照连续失败到上限就不再「自动」重跑：窗口已经很小，重试成本可控，但
    // 没有新事件的同一段转录不值得无限重试。手动整理（force）是明确的一次再决定，
    // 不受上限约束——否则冻结回放/用户重试都会被永久卡在同一个窗口。新消息会改变
    // 快照哈希，自动路径也重新获得机会。
    const runnerFallbackRetry = runnerOverride === 'worker' && runnerFallback === true && previous?.reasonCode === 'fork-turn-failed'
    if (!force && !runnerFallbackRetry && !['tools-unavailable', 'worker-tools-missing', 'worker-tools-unfiltered'].includes(previous?.reasonCode) && previous?.outcome === 'failed' && Number(previous.failures) >= CONSOLIDATION_SNAPSHOT_FAILURE_LIMIT) {
      // Learn unsupported effort combinations before clearing the freeze and retrying.
      // 清连击，本次直接放行 fork（fork 起点读不到拒绝表就会带档失败——放行前先学习，
      // effort 应用处读到拒绝表即不带档）。已冻结的会话由此自愈，不必等手动 force。
      const failureState = safeLedger(() => sessionState(sessionId), null)
      const lastError = failureState?.lastError ?? null
      const staleRefusal = effortRefusalOf(lastError)
      const newRefusal = staleRefusal && !isEffortRefused(staleRefusal.key)
      const legacyOutputLimit = (previous.reasonCode ?? failureState?.lastReasonCode) === 'fork-turn-failed'
        && /^the fork turn ended max-tokens(?::|$)/.test(String(lastError || ''))
      const outputLimited = previous.reasonCode === 'model-output-limit' || legacyOutputLimit
      const execution = outputLimited ? await consolidationExecutionContext(ctx, sessionId, settings, events) : null
      const changedExecution = execution && (!previous.executionSettingsKey || execution.settingsKey !== previous.executionSettingsKey
        || execution.defaultsComparable && execution.key !== previous.executionKey)
      if (!newRefusal && !changedExecution) {
        // 冷却（issue #4 缺陷 1）：冻结超过冷却期就放行一次真实重试——连击清零交给
        // 下方与 newRefusal/changedExecution 共用的 recordOperation；否则维持熔断。
        const frozenAt = Date.parse(previous.at || '') || 0
        if (Date.now() - frozenAt >= CONSOLIDATION_SNAPSHOT_FAILURE_COOLDOWN_MS) {
          warn('consolidation freeze expired: ' + String(previous.reasonCode || 'snapshot-failed') + ' streak reset after cooldown; retrying this window')
        } else {
          // settled: false（不再假装这段已整理——那是失败熔断，不是终态跳过）：
          // cycle.js 走 deferred 路径，不推 lastSleepAt、不清 lastSleepError，
          // 「整理提醒」里保持可见；冷却到期后闸门自动放行重试。
          const result = {
            ok: true, sessionId, skipped: 'snapshot-failed', settled: false, deferred: true,
            reasonCode: 'snapshot-failed-too-many', cooldownUntil: new Date(frozenAt + CONSOLIDATION_SNAPSHOT_FAILURE_COOLDOWN_MS).toISOString(),
            frozenAt: previous.at || null, snapshot: snapshotMeta, failures: Number(previous.failures) || 0, lastError,
          }
          // 冻结期活动日志去重：同一份冻结记录（按 previous.at 判同）只落一条。
          // cycle.js 现已用 sleepFrozenUntil 在候选阶段退避，正常不再每扫扫入；这里的
          // 去重兜住「冻结期新活动让路后、同哈希再次冻结」的重复返回，避免刷屏。
          const freezeStamp = String(previous.at || '')
          if (frozenLogStamps.get(opKey) !== freezeStamp) {
            frozenLogStamps.set(opKey, freezeStamp)
            return finish(result)
          }
          return result
        }
      }
      if (newRefusal) {
        warn('consolidation unfrozen: ' + staleRefusal.key + ' was refused by the model; retrying this window without the effort')
        markEffortRefused(staleRefusal.key)
      }
      if (changedExecution) warn('consolidation output-limit retry: execution configuration changed or needs its first fingerprint')
      safeLedger(() => recordOperation({ sessionId, key: opKey, outcome: 'failed', ids: previous.ids || [] }))
    }

    // 工具面必须可验证：父会话这一轮真实发给模型的工具表里若没有记忆写工具，
    // A safe snapshot and a verified write-tool surface are required before starting work.
    const probe = probeToolSurface({ ctx, sessionId, events })
    if (!probe.ok && !entityReviewOnly) return await failTools(probe.reasonCode, toolFailure(probe.reasonCode, route, false))

    // 1.3.1：目录与本地召回命中在种子开头一次给全，worker 不再开只读回合。
    const carry = entityReviewOnly ? [] : safeLedger(() => readCarryCandidates(sessionId), [])
    const domain = domainOf(binding)
    const mustCover = entityReviewOnly ? [] : mergeMustCover(carry, mustCoverCandidates(window.events, { domain }))
    const mediaContext = entityReviewOnly ? '' : consolidationMediaContext({ ...binding, sessionId }, window.events)
    const seedEvents = workerMode || entityReviewOnly ? null : compactSeedEvents(candidateSeedEvents(window.events, { domain }), [
      memoryCatalogEvent({ ...binding, sessionId }),
      memoryRecallEvent({ binding: { ...binding, sessionId }, candidates: mustCover, events: window.events }),
      ...(mediaContext ? [{ type: 'user/message', time: Date.now(),
        data: createUserMessage({ content: [{ type: 'text', text: mediaContext }],
          source: { kind: 'plugin:dsh-memu-memory', form: 'notice', summary: 'memory-media' } }) }] : []),
    ], seedLimitsFor(domain))
    if (seedEvents && seedEvents.length === 0) {
      return finish({ ok: true, sessionId, skipped: 'empty-seed', settled: true, snapshot: snapshotMeta })
    }

    jobId = 'cons-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex')
    // Let the lease track the execution budget plus its recovery margin.
    // 走不到超时路径就死的任务（插件重启 / fork 被外力杀掉）不会调 failJob，
    // 固定 15 分钟租约让该会话的重试一直撞 lease-held；预算封顶 600s，
    // 租约最迟在真死后 ~90s 由 recoverStaleJobs 回收，而不是再等 9 分钟。
    const begun = safeLedger(() => beginJob({ sessionId, jobId, snapshot, binding, leaseMs: budgetMs + 90_000,
      kind: entityReviewOnly ? 'entity-review' : 'consolidate', expectedExternalFoldVersion: externalFoldVersion }))
    if (!begun) {
      return finish({
        ok: false, sessionId, settled: false, retryable: true, reasonCode: 'ledger-unavailable',
        error: 'the consolidation lease could not be persisted; no worker was created',
      })
    }
    if (begun.ok !== true) {
      if (begun.reasonCode === 'external-fold-changed') {
        return finish({
          ok: false, sessionId, running: false, settled: false, retryable: true, reasonCode: 'external-fold-changed',
          error: 'an external history fold changed after this consolidation snapshot was captured; the stale snapshot was not dispatched',
        })
      }
      if (begun.reasonCode === 'external-fold-held') {
        return finish({
          ok: false, sessionId, running: true, settled: false, reasonCode: 'external-fold-held',
          error: 'an external history fold holds this session until ' + new Date(begun.leaseUntil).toISOString() + '; consolidation was not started',
        })
      }
      return finish({
        ok: false, sessionId, running: true, settled: false, reasonCode: 'lease-held',
        error: 'this session already holds a consolidation lease (' + String(begun.jobId) + ' until ' + new Date(begun.leaseUntil).toISOString() + '); the previous run is still unaccounted for — the lease self-heals when it expires, then the range is retried on the next sweep',
      })
    }

    const header = captured.header || {}
    // 每次整理都留"看了多少、新的多少、真正写了几条"，否则"0 记忆"无法定位是
    // 没触发、被门挡住还是提取空转。
    const freshCount = fresh.length
    let beforeIds = null
    let beforeEntries = null
    try {
      const beforeIndex = loadPrivateIndex(binding.libraryId)
      beforeIds = new Set(Object.keys(beforeIndex.entries))
      beforeEntries = Object.fromEntries(Object.entries(beforeIndex.entries).map(([id, entry]) => [id, entryFingerprint(entry)]))
    } catch { beforeIds = null; beforeEntries = null }

    // 整理 fork 的模型选择（三模式，lib/fork-model.js）。inherit 保持原路径逐字节一致；
    // host 直接指名宿主已激活 route；custom 要先在宿主 llm 注册表确认本插件私有 route
    // 可用（能力缺失/注册失败/服务性探测不过 → 降级回 inherit 或拒绝本次整理，warn 一
    // 行，绝不 fail closed）。fork 的 AgentOptions 没有 baseURL/apiKey 通道，custom 的
    // 自定义端点只能走注册 route。（settings 已在窗口选择处读取。）
    //
    // host/custom 不需要父会话 route：这里不探测父会话，也避免 inheritedAgentOptions 的
    // resume 回退把父会话挂成宿主活视图——活视图会钉住 sessionQuery 的快照，外部追加的
    // persistent log would remain unread. Probe lazily only if the custom route fails.
    if (modelModeSetting === 'inherit' && !inherited) {
      inherited = await inheritedAgentOptions(ctx, sessionId, events)
    }
    const resolved = resolveConsolidationAgentOptions(settings, inherited)
    let agentOptions = resolved.options
    let modelMode = resolved.reason
    if (!agentOptions) {
      // no-inherited-route 与旧失败路径逐字节一致（inherit 模式语义不变）；host/custom
      // 的坏配置各自带 reasonCode，整理提醒能直接说清是哪个配置面写错了。
      if (resolved.reason === 'no-inherited-route') {
        safeLedger(() => failJob({ sessionId, jobId, reasonCode: 'no-parent-route', retryable: true, error: 'cannot inherit the parent model/provider' }))
        return finish({ ok: false, sessionId, reasonCode: 'no-parent-route', settled: false, error: 'cannot inherit the parent model/provider; consolidation fork was not created' })
      }
      safeLedger(() => failJob({ sessionId, jobId, reasonCode: resolved.reason, retryable: true, error: 'cannot resolve the consolidation model (' + resolved.reason + ')' }))
      return finish({ ok: false, sessionId, reasonCode: resolved.reason, settled: false, error: 'cannot resolve the consolidation model (' + resolved.reason + '); consolidation fork was not created' })
    }
    if (resolved.reason === 'custom') {
      // 每次整理都重挂一次（先卸旧再注册，设置变更自然生效）；成功后才允许 fork 指名
      // dsh-memu-custom。失败降级：有父 route 就回 inherit，没有就只能拒绝。
      const ensured = await ensureConsolidationRoute(ctx, settings)
      if (!ensured.ok) {
        warn('consolidation custom model route unavailable (' + ensured.reason + (ensured.error ? ': ' + ensured.error : '') + '); falling back to the inherited route')
        if (!inherited) inherited = await inheritedAgentOptions(ctx, sessionId, events)
        if (inherited) {
          agentOptions = inherited
          modelMode = 'inherit-fallback'
        } else {
          safeLedger(() => failJob({ sessionId, jobId, reasonCode: 'custom-route-unavailable', retryable: true, error: 'the custom consolidation route is unavailable (' + ensured.reason + ')' }))
          return finish({ ok: false, sessionId, reasonCode: 'custom-route-unavailable', settled: false, error: 'the custom consolidation route is unavailable (' + ensured.reason + '); consolidation fork was not created' })
        }
      }
    }

    // 最终 route（含 custom 回退）确定后再覆盖档位、过滤实际生效的组合。
    // inherit 也可能从父 options 带入被拒档位；只克隆子 options，不改父对象或其它参数。
    const effectiveRoute = consolidationRoute(modelMode === 'inherit-fallback' ? { ...settings, consolidationModelMode: 'inherit' } : settings, agentOptions, entityReviewOnly)
    if (effectiveRoute.key !== route.key) {
      route = effectiveRoute
      const latePause = !force && consolidationPause(binding, route)
      if (latePause) {
        safeLedger(() => failJob({ sessionId, jobId, reasonCode: latePause.reasonCode, retryable: false }))
        return finish({ ok: true, sessionId, settled: false, deferred: true, skipped: 'tools-paused', retryable: false,
          reasonCode: latePause.reasonCode, cooldownUntil: new Date(latePause.until).toISOString() })
      }
    }
    const effort = settings.consolidationReasoningEffort
    if (effort && effort !== 'inherit') agentOptions = { ...agentOptions, reasoningEffort: effort }
    const effectiveEffort = agentOptions.reasoningEffort
    if (effectiveEffort && isEffortRefused([agentOptions.provider, agentOptions.model, effectiveEffort].join('|'))) {
      warn('consolidation reasoning effort ' + effectiveEffort + ' previously refused by ' + agentOptions.provider + '/' + agentOptions.model + ' — starting the worker/fork without it')
      agentOptions = { ...agentOptions }
      delete agentOptions.reasoningEffort
    }

    // The executor mode is determined when the window is selected. 'fork' remains the
    // default; an explicit 'worker' selection uses the persistent worker pool.
    const modelInfo = await consolidationModelInfo(ctx, agentOptions)
    executionContext = await consolidationExecutionContext(ctx, sessionId, settings, events, modelMode === 'inherit' ? agentOptions : null, modelInfo)
    agentOptions = compatibleEffortOptions(agentOptions, modelInfo)
    let workerAcquired = null
    let workerEpochRecord = null
    let workerIncrement = null
    let dispatchText = null
    let dispatchKind = 'fork'
    if (workerMode) {
      const workerBinding = { ...binding, sessionId }
      workerIncrement = entityReviewOnly ? { records: [], text: '实体候选证据由工具读取。' }
        : loadWorkerIncrement({ sessionId, binding: workerBinding, window, events: window.events })
      if (!workerIncrement.text.trim()) {
        safeLedger(() => failJob({ sessionId, jobId, reasonCode: 'empty-increment', retryable: true }))
        return finish({ ok: false, sessionId, settled: false, retryable: true, reasonCode: 'empty-increment', error: 'no readable worker increment; the range stays pending' })
      }
      const current = getSessionBinding(sessionId) || binding
      const privatePrompt = entityReviewOnly ? '' : buildPrivateConsolidationPrompt(sessionId)
      const common = {
        sessionId, binding: workerBinding, snapshot, probe, jobId,
        reason: force ? 'manual' : 'auto', singleOnly: Boolean(binding.consolidationSingleOnly), mustCover,
        contract: receiptContractText({ jobId, snapshotHash: snapshot.hash, autoReceipt: true }),
        incrementRecords: workerIncrement.records,
        incrementText: workerIncrement.source === 'fallback' ? workerIncrement.text : null,
        digest: workerIncrement.digest, catalog: entityReviewOnly ? null : memoryCatalogEvent(workerBinding), mediaContext,
        domain,
        sceneTime: current.sceneTime || binding.sceneTime || null,
        pendingNote: Boolean(current.consolidationPending), pendingHash: current.consolidationPending?.snapshotHash || null,
        carry: mustCover, lastSleepSeq: binding.lastSleepSeq ?? null,
      }
      const buildPacket = (acquired) => {
        common.probe = workerSurface(agents, acquired.forkId, probe, acquired.tools, acquired.restriction)
        dispatchKind = acquired.birth ? 'handoff' : 'increment'
        if (entityReviewOnly) return buildEntityReviewBrief({ pairs: entityReviewPairs })
        const needsBrief = acquired.birth || acquired.epoch?.reviewOnlyBirth === true
        if (needsBrief) dispatchKind = 'handoff'
        const pack = needsBrief ? buildHandoffPack({
          ...common, includeTail: acquired.handoff !== false, writtenRows: acquired.handoff === false ? [] : null,
        }) : buildIncrementPack(common)
        return needsBrief ? [privatePrompt, '', pack].join('\n') : pack
      }
      const acquireOptions = { settings, probe, agentOptions, header, agentPreset: captured.agentPreset, entityReviewOnly }
      workerAcquired = await acquireWorker(ctx, workerBinding, acquireOptions)
      if (workerAcquired.ok) {
        dispatchText = buildPacket(workerAcquired)
        let packet = measurePacket(dispatchText, dispatchKind)
        if (!packetBudgetFit(workerAcquired.epoch, packet, settings) && !workerAcquired.birth) {
          // The final text, not just the pending increment, must fit. Rebuild at
          // most once, since a handoff includes extra identity/settled-tail text.
          await retireWorker(ctx, workerAcquired.forkId, 'packet-budget', { handoff: true })
          workerAcquired = await acquireWorker(ctx, workerBinding, { ...acquireOptions, afterEpochIndex: workerAcquired.epoch.index })
          if (workerAcquired.ok) {
            dispatchText = buildPacket(workerAcquired)
            packet = measurePacket(dispatchText, dispatchKind)
          }
        }
        if (workerAcquired.ok && !packetBudgetFit(workerAcquired.epoch, packet, settings)) {
          accounting.measurement.packet = { ...packet, dispatched: false }
          await retireWorker(ctx, workerAcquired.forkId, 'packet-too-large', { handoff: false })
          safeLedger(() => failJob({ sessionId, jobId, reasonCode: 'packet-too-large', retryable: true, error: 'the complete first packet exceeds the worker epoch budget' }))
          return finish({ ok: false, sessionId, childId: workerAcquired.forkId, settled: false, retryable: true, reasonCode: 'packet-too-large', error: 'the complete worker packet is too large; the range stays pending (no automatic unsafe truncation)' })
        }
      }
      if (!workerAcquired.ok) {
        safeLedger(() => failJob({ sessionId, jobId, reasonCode: workerAcquired.reasonCode || 'worker-acquire-failed', retryable: true, error: workerAcquired.error || null }))
        return finish({
          ok: false, sessionId, settled: false, retryable: true,
          reasonCode: workerAcquired.reasonCode || 'worker-acquire-failed',
          error: workerAcquired.error || 'the consolidation worker could not be acquired',
        })
      }
      childId = workerAcquired.forkId
      handle = workerAcquired.handle
      workerTools = workerAcquired.tools
      workerRestriction = workerAcquired.restriction
      workerEpochRecord = workerAcquired.epoch
      workerEpochAbort = workerAcquired.epochAbort || null
      accounting = createConsolidationMeasurement('worker', { sessionId: childId, afterSeq: workerAcquired.eventCursor ?? workerEpochRecord.lastEventSeq })
    } else {
      childId = 'memu-consolidate-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex')
      // 种子只种这一窗：worker 看到的世界就是它要对账的那一段，窗口之外的事件
      // 留给下一批。seq 已按 compactSeedEvents 重排成从 0 连续，inheritedEventCount
      // 必须等于种子长度（不是父会话的 throughSeq），否则宿主会拒绝这份种子。
      // 保留仍存在的会话 cwd；旧目录失效时回退 dataDir，避免宿主拒绝启动回合。
      const forkCwd = resolveConsolidationCwd(header.cwd)
      const parentSelection = resolveConsolidationPreset(ctx, { sessionId, presetId: captured.agentPreset })
      // 父预设里的工具插件行会跟着挂进 fork 自己的组合：restrict 遮不住本作用域自己的
      // 注册，guard 只拦执行不改模型请求的工具表，模型照着父转录调用就得到 blocked 回合。
      // 能派生就只挂人格行；派生不可用（宿主没有私有定义表、父预设没有人格行、注册失败）
      // 时退回原来挂父预设的 fork，绝不比旧版差。
      forkPresetLease = await prepareConsolidationForkPreset(ctx, { sessionId, parentPresetId: parentSelection.presetId })
      const presetSelection = derivedPresetSelection(forkPresetLease) || parentSelection
      derivedFork = forkPresetLease?.ok === true
      forkPresetRows = forkPresetLease?.personaRowCount || 0
      try {
        handle = await agents.create({
          sessionId: childId,
          meta: {
            cwd: forkCwd,
            parentSession: sessionId,
            isSeeded: !entityReviewOnly,
            // Without this the fork is treated as an ordinary user conversation by
            // the injection path and the sidebar session lists.
            origin: 'subagent',
            // Use the session's active preset rather than immutable creation metadata.
            // Later preset selections are recorded by agent-preset/selected events.
            // Apply the event projection when choosing the fork preset.
            agentPreset: agentPresetForHeader(presetSelection.presetId),
          },
          ...(seedEvents ? { inheritedEventCount: seedEvents.length, seed: buildForkSeed(seedEvents, seedEvents.length - 1) } : {}),
          agentOptions,
          // 只写 meta.agentPreset 不会挂载预设（agent-loop 从不读它），fork 会跑根组合、
          // 整理出来的记忆不带那个人格的口吻。setup 里 mount 才是真挂上。
          setup: presetSetupFor(ctx, { selection: presetSelection, log: message => { try { ctx.logger?.warn?.('dsh-memu-memory: ' + message) } catch {} }, }),
          signal: abort.signal,
        })
      } catch (error) {
        // 宿主拒绝种子时最需要的诊断信息就在这条错误里（"seed event at index …"），
        // 用独立 reasonCode 写进活动日志，别让它塌成一句 exception。
        const failure = String(error?.message || error)
        await disposeConsolidationForkPreset(forkPresetLease)
        forkPresetLease = null
        recordErrorDiagnostic(error, { code: 'CONSOLIDATION_FORK_CREATE_FAILED', scope: 'workers', source: 'consolidation', operation: 'create', context: { sessionId }, alert: false })
        safeLedger(() => failJob({ sessionId, jobId, reasonCode: 'fork-create-failed', retryable: true, error: failure }))
        return finish({
          ok: false, sessionId, childId, settled: false, retryable: true,
          reasonCode: 'fork-create-failed',
          error: 'the host rejected the consolidation fork: ' + failure,
        })
      }
      if (derivedFork) {
        // 宿主 registry 在子 Agent 持有 binding 期间保留这个 generation（users > 0 时
        // collect 不会 dispose），所以创建返回就能注销：预设列表不会长时间出现内部
        // 条目，而子组合仍然挂在保留的 revision 上。finally 会幂等地再兜一次。
        await disposeConsolidationForkPreset(forkPresetLease)
        forkPresetLease = null
      }
    }

    // header 无法证明 worker 有写工具时（PTC 会话名单只有 run_code / 旧会话没有名单），
    // 把 worker 读写面挂进 fork 自己的 scope，保证 SDK 面（PTC）与原生面（普通会话）都真能写入。
    // 标准 preset 的 fork 名单里已有 memu_*（probe.hasWrite === true），不重复挂。
    // 持久 worker 切换任务时由 acquireWorker 在空闲后更换工具，实体复核只临时挂复核工具。
    // 派生“只带父人格”预设的 fork 例外：组合里没有任何记忆工具行，父名单有写工具
    // 也不代表子组合有，必须强制挂载。
    if (!workerMode) {
      if (!entityReviewOnly && (derivedFork || probe.hasWrite !== true)) {
        workerTools = await attachWorkerTools(agents, childId, sessionId)
      }
      workerRestriction = await restrictWorkerTools(agents, childId, sessionId, entityReviewOnly ? REVIEW_TOOLS : CONSOLIDATION_TOOLS)
    }
    if (entityReviewOnly) {
      reviewTools = await ensureEntityReviewTools(agents, childId, sessionId, workerTools)
      if (reviewTools.missing?.length) return await failTools('entity-review-tools-missing', toolFailure('entity-review-tools-missing', route, false))
    }
    releaseWindowTools = restrictWindowTools(agents, childId, entityReviewOnly)
    const surface = workerSurface(agents, childId, probe, workerTools, workerRestriction, entityReviewOnly ? REVIEW_TOOLS : CONSOLIDATION_TOOLS)
    if (!entityReviewOnly && surface.verified && !surface.hasWrite) {
      return await failTools('worker-tools-missing', toolFailure('worker-tools-missing', route, false))
    }
    const extraNames = extraToolNames(surface.extras)
    // 宿主自己按 agent 作用域挂的程序入口（cua_run_code / run_code）既不是预设行，也
    // 不受 restrict 裁剪：派生 fork 一定看得到它们，不算父工作工具泄漏（任务书里另
    // 有“只使用列出的工具”）。除此之外的 extras 仍然说明派生组合没起作用。
    const hostEntries = extraNames.filter(name => HOST_PROGRAM_ENTRIES.includes(name))
    const unmasked = extraNames.filter(name => !HOST_PROGRAM_ENTRIES.includes(name))
    // 派生 fork 的契约是“工具面干净”：还有 extras 说明派生组合没起作用，验不出工具面
    // 则不能把未验证当成功。两种情况都不派发 prompt，直接让入口层改走隔离 worker——
    // 比启动一个模型仍看得见工作工具的 fork 更安全。
    if (derivedFork && !entityReviewOnly && (surface.verified !== true || unmasked.length > 0)) {
      const reasonCode = unmasked.length > 0 ? 'derived-fork-extra-tools' : 'derived-fork-unverified'
      guardedExtras = unmasked.slice()
      recordDiagnostic({ level: 'warn', code: 'CONSOLIDATION_DERIVED_FORK_UNSAFE', scope: 'workers', operation: 'consolidation', source: 'consolidation',
        message: reasonCode === 'derived-fork-extra-tools'
          ? `派生整理预设的子会话仍可见 ${unmasked.length} 个额外工具（${unmasked.join('、')}），本次未派发。`
          : '派生整理预设的子会话工具面无法验证，本次未派发。',
        alert: false })
      try { await handle?.dispose?.() } catch {}
      safeLedger(() => failJob({ sessionId, jobId, reasonCode, retryable: true,
        error: reasonCode === 'derived-fork-extra-tools'
          ? 'the derived consolidation fork still exposes extra tools: ' + unmasked.join(',')
          : 'the derived consolidation fork tool surface could not be verified' }))
      return finish({
        ok: false, sessionId, childId, settled: false, retryable: true, reasonCode,
        derivedPreset: true, snapshot: snapshotMeta,
        ...(unmasked.length ? { workerToolsGuarded: unmasked } : {}),
        error: reasonCode === 'derived-fork-extra-tools'
          ? 'the derived consolidation fork still exposed extra tools; nothing was dispatched'
          : 'the derived consolidation fork tool surface could not be verified; nothing was dispatched',
      })
    }
    if (derivedFork && hostEntries.length) {
      recordDiagnostic({ level: 'info', code: 'CONSOLIDATION_DERIVED_FORK_HOST_ENTRY', scope: 'workers', operation: 'consolidation', source: 'consolidation',
        message: `派生整理 fork 仍可见宿主程序入口（${hostEntries.join('、')}）；本任务书已限定只使用列出的记忆工具。`,
        alert: false })
    }
    if (extraNames.length && !derivedFork) {
      guardedExtras = extraNames.slice()
      if (!workerRestriction?.guarded) return await failTools('worker-tools-unfiltered', toolFailure('worker-tools-unfiltered', route, false, extraNames))
      recordDiagnostic({ level: 'warn', code: 'CONSOLIDATION_GUARDED_TOOLS', scope: 'workers', operation: 'consolidation', source: 'consolidation',
        message: `整理子会话仍可见 ${surface.extras.length} 个额外工具，已禁止执行（${extraNames.join('、')}）。`, alert: false })
    }
    // Counters are shared by fork/worker; only the latter persists an epoch.
    if (!workerMode) {
      accounting = createConsolidationMeasurement('fork', { sessionId: childId })
      const brief = buildWorkerBrief({
        snapshot, probe: surface, jobId, mustCover, autoReceipt: true, domain,
        contract: receiptContractText({ jobId, snapshotHash: snapshot.hash, autoReceipt: true }),
        reason: force ? 'manual' : 'auto', singleOnly: Boolean(binding.consolidationSingleOnly),
      })
      dispatchText = entityReviewOnly ? buildEntityReviewBrief({ pairs: entityReviewPairs })
        : [buildPrivateConsolidationPrompt(sessionId), '', brief].join('\n')
    }
    accounting.measurement.packet = measurePacket(dispatchText, dispatchKind)

    // 先记"已开始"再等结果：一个大会话的 fork 可能跑好几分钟，没有这条记录，
    // 侧边栏和日志页在等待期间只会显示上一次的结果，用户会以为按钮没生效。
    record({
      kind: 'consolidate',
      scope: 'private',
      sessionId,
      libraryId: binding.libraryId || null,
      ok: true,
      message: (entityReviewOnly ? '实体自动裁决已开始' : '整理已开始 · ' + (force ? '手动' : (options.trigger === 'backlog' ? '水位' : '空闲')))
        + ' · fork ' + childId.slice(-8)
        + ' · 窗口 ' + window.events.length + ' 条事件（父会话 ' + events.length + ' 条 / 新 ' + freshCount + ' 条）'
        + (window.remaining > 0 ? ' · 还余 ' + window.remaining : '')
        + ' · 预算 ' + Math.round(budgetMs / 1000) + 's · 快照 ' + snapshot.hash,
      detail: { childId, jobId, force, trigger: options.trigger || 'idle', events: window.events.length, transcriptEvents: events.length, fresh: freshCount, remaining: window.remaining, budgetMs, phase: 'started', snapshot: snapshotMeta,
        modelMode, runner: workerMode ? 'worker' : 'fork', measurement: accounting.measurement,
        ...(derivedFork ? { presetDerived: true, personaRows: forkPresetRows } : {}),
        workerToolsVisible: surface.tools, workerToolsVerified: surface.verified,
        ...(unmasked.length ? { workerToolsGuarded: unmasked } : {}),
        ...(hostEntries.length ? { workerToolsHostEntries: hostEntries } : {}),
        probe: { source: probe.source, hasWrite: probe.hasWrite, ptc: probe.ptcObserved === true },
        ...(reviewTools ? { reviewToolsAttached: reviewTools.attached, reviewToolsVerified: reviewTools.missing !== null } : {}),
        ...workerToolsMeta(workerTools, entityReviewOnly) },
    })

    // turn/end 是这一轮的唯一权威结果；whenIdle 只说明 driver 停了（失败的回合也停）。
    // 顺带从同一个公共事件流里收三样东西：worker 的正文（回执在里面）、
    // 它的工具动作（用来在写入途中重验父授权），以及父会话自己是否动过。
    const childSession = handle?.agent?.session
    const parentAgent = (() => { try { return agents.get?.(sessionId) || null } catch { return null } })()
    const parentLive = parentAgent?.session || null
    const isParentSession = (session) => session === parentLive || (session && parentLive === null && session?.id === sessionId)
    const revalidate = (source) => {
      if (scopeChanged) return
      const now = scopeGenerationOf(getSessionBinding(sessionId))
      if (!generationAtStart || now === generationAtStart) return
      scopeChanged = { source, expected: generationAtStart, actual: now }
      record({
        kind: 'consolidate', scope: 'private', sessionId, libraryId: binding.libraryId || null, ok: false, level: 'warn',
        message: '整理作废：父会话授权变化（' + source + '）',
        detail: { jobId, childId, ...scopeChanged },
      })
      try { (workerMode && workerEpochAbort ? workerEpochAbort : abort).abort() } catch {}
    }
    if (typeof ctx.on === 'function' && childSession) {
      try {
        offSession = ctx.on('session/event', (session, event) => {
          if (session === childSession) {
            if (!accounting.observe(event)) return
            if (event?.type === 'turn/end') { turnEnd = event; return }
            if (event?.type === 'assistant/message') {
              const blocks = event?.data?.message?.content
              if (Array.isArray(blocks)) {
                for (const block of blocks) {
                  if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
                    assistantTexts.push(block.text)
                  }
                }
              }
              return
            }
            // 工具动作是写入的落点：每出现一次就重验一次父授权，变了立刻停掉这条 fork。
            if (event?.type === 'tool/call' || event?.type === 'tool/result' || event?.type === 'tool/ptc-dispatch' || event?.type === 'tool/ptc-dispatch-start') {
              revalidate('worker-write')
              // Native and PTC calls each produce a start and a result. Count the
              // operation once, but revalidate parent scope on both events.
              const data = event.data
              const id = data?.subCallId ?? data?.callId ?? data?.message?.toolCallId ?? data?.message?.source?.callId ?? data?.message?.callId
              if (id != null) {
                const key = JSON.stringify([event.type.startsWith('tool/ptc-'), id])
                if (workerToolCalls.has(key)) return
                workerToolCalls.add(key)
              }
              workerToolRounds += 1
              const hardStopRounds = entityReviewOnly ? Math.max(WORKER_HARD_STOP_ROUND, (entityReviewPairs.length + 1) * 4) : WORKER_HARD_STOP_ROUND
              if (workerToolRounds >= hardStopRounds) {
                // worker 模式 abort 的是绑在生命周期上的 epoch 控制器，硬停才真正生效；
                // 回合以 aborted 收尾 → turnEndFailure → 退役。fork 模式仍 abort 窗口 signal。
                try { (workerMode && workerEpochAbort ? workerEpochAbort : abort).abort() } catch {}
              } else {
                const guidance = workerRoundGuidance(workerToolRounds)
                if (!entityReviewOnly && guidance && workerToolRounds === WORKER_WRAPUP_ROUND) {
                  try {
                    const queued = handle.agent.followup(noticeMessage(guidance.text, '整理收尾提示'))
                    Promise.resolve(queued)
                      .then(() => accounting.dispatch(guidance.text, 'wrapup'))
                      .catch((error) => warn('consolidation wrapup followup failed: ' + describeError(error)))
                  } catch (error) { warn('consolidation wrapup followup failed: ' + describeError(error)) }
                }
              }
              return
            }
            return
          }
          // 用户又说话了：父会话的库/域/上下文可能已经被切换，重新比一次指纹。
          if (isParentSession(session) && (event?.type === 'turn/start' || event?.type === 'user/message')) revalidate('parent-activity')
        })
      } catch {}
    }

    // The fork must write into the parent's library, not derive one from its own
    // freshly minted session id.
    setSessionBinding(childId, {
      libraryId: binding.libraryId,
      consolidationFork: true,
      entityReviewOnly,
      entityReviewPairs: entityReviewOnly ? entityReviewPairs : null,
      // 整理发生在几小时后，父会话此刻的心境不是这段转录里那件事的情绪，所以 fork
      // 不继承 mood。显式写 null 而不是留空：缺字段和「这一刻是中性」在写入时都走
      // 同一条兜底，但只有 null 能把「后台 worker 没有当下心境」说清楚。
      mood: null,
      // The fork writes memories on the same logical clock as its parent. Without
      // this the worker falls back to the wall clock at fork time; the per-turn
      // [事件时间] markers in the seed remain the authoritative override.
      sceneTime: binding.sceneTime || null,
      parentSessionId: sessionId,
      parentScopeGeneration: generationAtStart,
      snapshotHash: snapshot.hash,
      // 调试/测试用：worker 的回执范围必须和这两项一致，否则 completeJob 不会推进。
      snapshotFromSeq: snapshot.fromSeq,
      snapshotThroughSeq: snapshot.throughSeq,
      snapshotEventCount: snapshot.eventCount,
      jobId,
      scopeKey: binding.scopeKey,
      memoryOwnerSessionId: binding.memoryOwnerSessionId || sessionId,
      memoryContext: binding.memoryContext || {},
      memoryIntegration: binding.memoryIntegration || null,
      globalCurationAllowed: binding.globalCurationAllowed,
      useLibrary: true,
      useGlobal: binding.useGlobal === true,
      domain: binding.domain,
      domainOverride: binding.domainOverride || null,
    })
    // worker 模式（§15.2 改动点 3）：子绑定补 epoch 副本；sceneTime 每窗重读父绑定
    // （RP 剧情可能推进；现状 fork 是诞生时定死一次，worker 路径每窗刷新，§6）。
    if (workerMode && workerEpochRecord) {
      const sceneTimeNow = (() => {
        try { return getSessionBinding(sessionId)?.sceneTime || binding.sceneTime || null } catch { return binding.sceneTime || null }
      })()
      setSessionBinding(childId, { workerEpoch: workerEpochRecord, sceneTime: sceneTimeNow })
    }

    // 写入前最后一次重验：这次的授权还成立吗？不成立就别把 prompt 发出去。
    revalidate('pre-dispatch')
    if (scopeChanged) {
      // worker 模式：scope 已污染，立即退役且不交接（§4.5 条件 1）。
      if (workerMode && childId) { try { await retireWorker(ctx, childId, 'scope-change', { handoff: false }) } catch {} }
      safeLedger(() => failJob({ sessionId, jobId, reasonCode: 'parent-scope-changed', retryable: false, error: 'the parent conversation changed scope before dispatch' }))
      return finish({
        ok: false, sessionId, childId, settled: false, retryable: false, reasonCode: 'parent-scope-changed',
        error: 'the parent conversation switched library, scope or memory context before the worker was dispatched; nothing was credited',
      })
    }

    // 本窗图片全部随任务书投递；失败不结算，未入本窗的图片留给后续窗口。
    const finalDispatch = imageParts.length
      ? `本次任务附带 ${imageParts.length} 张图片（按本窗出现顺序，可直接看像素理解内容；attachments 引用仍只接受 sha256）。\n${dispatchText}`
      : dispatchText
    // Measure exactly the final followup text, including all separators/briefs.
    await dispatchConsolidation(ctx, handle, finalDispatch, '整理这场对话的私有记忆', imageParts)
    accounting.dispatch(finalDispatch, dispatchKind)
    // followup only queues. whenIdle says the driver stopped; turn/end says
    // whether that turn actually succeeded, so both are checked below.
    idle = typeof handle.agent.whenIdle === 'function' ? handle.agent.whenIdle() : Promise.resolve()
    let timer = null
    let outcome
    try {
      const wait = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), budgetMs) })
      outcome = await Promise.race([idle.then(() => 'done'), wait])
    } finally { clearTimeout(timer) }

    // worker 模式 epoch 记账（§4.5/§15.2 改动点 3）：本窗增量 + 观测到的 worker 产出
    // 并入 chars、windows +1；whenIdle 正常完成记 lastIdleAt（条件 4 的 TTL 起算点）。
    // 结算成功后的超时清零在 completeJob 之后单独落一次。
    if (workerMode) {
      workerEpochRecord = recordEpochProgress({ sessionId }, {
        measurement: accounting.measurement,
        reviewOnlyBirth: entityReviewOnly && (workerAcquired.birth || workerAcquired.epoch?.reviewOnlyBirth === true),
        idleAt: outcome === 'done' ? Date.now() : null,
      }) || workerEpochRecord
    }

    let wrote = null
    let decision = null
    let completion = null
    if (outcome === 'done') {
      const failure = turnEndFailure(turnEnd)
      if (failure) {
        // batch 参数的 JSON 畸形是模型生成问题，不是整理逻辑故障：标记下一次
        // 只用逐条 remember，并让重试路径接住（consolidateAll 已有 2 次重试）。
        const batchJsonInvalid = /memu_private_remember_batch/.test(String(failure))
          && /JSON|Expected ','|after array element/.test(String(failure))
        const outputLimited = turnEnd?.data?.reason?.kind === 'max-tokens'
        const execution = outputLimited ? executionContext : null
        const reasonCode = outputLimited ? 'model-output-limit' : batchJsonInvalid ? 'batch-json-invalid' : 'fork-turn-failed'
        const outputLimitError = outputLimited
          ? failure + '; 输出预算不足（含思考/剩余上下文限制），请调整宿主最大输出 token 或使用模型支持的思考档位；待处理范围未结算'
          : failure
        // 思考强度不被支持 = 配置与模型不匹配，失败发生在回合起点、代价极小：
        // 学习该组合（下次 fork 不带档）并把本次标记可重试，让下一次扫描很快接住。
        const effortRefusal = effortRefusalOf(failure)
        if (effortRefusal) {
          markEffortRefused(effortRefusal.key)
          // 同时清掉该快照的失败连击：失败是配置不匹配（已学习），不是这段转录有病——
          // 不清零的话 snapshot-failed-too-many 闸门会让自动重试永远进不来。
          safeLedger(() => recordOperation({ sessionId, key: opKey, outcome: 'failed', ids: [] }))
        }
        if (batchJsonInvalid) setSessionBinding(sessionId, { consolidationSingleOnly: true })
        // worker 模式：回合失败即退役条件 5，不带病工作、不做交接（§4.5）。
        if (workerMode && childId) { try { await retireWorker(ctx, childId, 'failure', { handoff: false }) } catch {} }
        const retryable = outputLimited || batchJsonInvalid || Boolean(effortRefusal)
        safeLedger(() => failJob({ sessionId, jobId, reasonCode, retryable, error: outputLimitError, executionKey: execution?.key || null, executionSettingsKey: execution?.settingsKey || null, executionDefaultsComparable: execution?.defaultsComparable ?? true }))
        return finish({
          ok: false, error: 'consolidation fork failed: ' + outputLimitError, sessionId, childId,
          settled: false, timedOut: false, retryable, reasonCode,
          ...(outputLimited ? { configuredMaxTokens: agentOptions.maxTokens ?? execution.maxTokens } : {}),
        })
      }
      // 父授权重验：写入可能已经落了一部分，但凭证只有在授权还成立时才算数。
      const generationNow = scopeGenerationOf(getSessionBinding(sessionId))
      if (scopeChanged || (generationAtStart && generationNow !== generationAtStart)) {
        if (workerMode && childId) { try { await retireWorker(ctx, childId, 'scope-change', { handoff: false }) } catch {} }
        safeLedger(() => failJob({ sessionId, jobId, reasonCode: 'parent-scope-changed', retryable: false, error: 'the parent conversation changed scope during consolidation' }))
        return finish({
          ok: false, sessionId, childId, settled: false, retryable: false, reasonCode: 'parent-scope-changed',
          error: 'the parent conversation switched library, scope or memory context while the worker was running; the result was not credited (writes that already landed stay in the library, the range stays pending)',
        })
      }
      // 兼容字段 lastSleepSeq 只能跟着凭证走：没有对账过的结果就不算整理过，
      // Otherwise the legacy cursor could mark failed work as completed.
      if (entityReviewOnly) {
        const pending = pendingEntityReviewPairs({ exec: { agent: { session: { header: { id: sessionId } } } },
          libraryId: binding.libraryId, pairs: entityReviewPairs, verify: true })
        const noActions = accounting.measurement.logicalToolCalls === 0 && accounting.measurement.toolEvents === 0
        if (pending.length && noActions && route.proxy) {
          return await failTools('receipt-unverified', toolFailure('receipt-unverified', route, true))
        }
        if (!pending.length) clearConsolidationPause(sessionId, route, !noActions)
        if (workerMode && !pending.length) recordEpochProgress({ sessionId }, { settled: true, progress: false })
        safeLedger(() => releaseEntityReviewJob({ sessionId, jobId }))
        return finish({ ok: pending.length === 0, sessionId, childId, entityReviewOnly: true,
          settled: pending.length === 0, processed: entityReviewPairs.length - pending.length, pending: pending.length,
          ...(pending.length ? { reasonCode: 'entity-review-not-settled', error: 'some entity candidates have no persisted decision; retry with backoff' } : {}) })
      }
      if (beforeIds) {
        try {
          const afterIds = Object.keys(loadPrivateIndex(binding.libraryId).entries)
          wrote = afterIds.filter((id) => !beforeIds.has(id)).length
        } catch { wrote = null }
      }
      let index = null
      try { index = loadPrivateIndex(binding.libraryId) } catch { index = null }
      // 完成不是"没报错"：worker 的回执 + 库里的真实变化，两边对上才结算。
      const workerText = assistantTexts.join('\n')
      const zeroCalls = accounting.measurement.logicalToolCalls === 0 && accounting.measurement.toolEvents === 0
      decision = decideCompletion({
        text: workerText,
        // A concurrent change in a shared library cannot certify a silent child.
        wrote: zeroCalls ? 0 : wrote,
        index: zeroCalls ? { entries: {} } : index,
        beforeIds,
        beforeEntries,
        expectedJobId: jobId,
        expectedSnapshotHash: snapshot.hash,
        autoReceipt: { jobId, snapshotHash: snapshot.hash, checkedRange: { fromSeq: snapshot.fromSeq, throughSeq: snapshot.throughSeq } },
      })

      if (!decision.advance) {
        const failure = toolFailure(decision.reasonCode, route, zeroCalls)
        if (failure) return await failTools(decision.reasonCode, failure)
        // worker 模式：对账不过 = 退役条件 5（无交接）；已写入的条目保留，区间回 pending。
        if (workerMode && childId) { try { await retireWorker(ctx, childId, 'failure', { handoff: false }) } catch {} }
        safeLedger(() => failJob({
          sessionId, jobId, reasonCode: decision.reasonCode || 'not-settled',
          retryable: decision.retryable !== false, error: decision.error || null,
        }))
        return finish({
          ok: false, sessionId, childId, settled: false, retryable: decision.retryable !== false,
          status: decision.status, outcome: decision.outcome, reasonCode: decision.reasonCode,
          counts: decision.counted || null, snapshot: snapshotMeta,
          error: decision.error || ('consolidation result was not verified: ' + String(decision.reasonCode || 'unknown')),
        })
      }
      completion = safeLedger(() => completeJob({
        sessionId, jobId, snapshot,
        covered: decision.covered,
        status: decision.status,
        outcome: decision.outcome,
        reasonCode: decision.reasonCode,
        retryable: decision.retryable === true,
        counts: decision.counted,
        receipt: decision.receipt,
      }))
      if (!completion?.advanced) {
        return finish({ ok: false, sessionId, childId, settled: false, retryable: true,
          reasonCode: 'ledger-not-advanced', snapshot: snapshotMeta,
          error: 'the consolidation ledger could not verify the covered snapshot range' })
      }
      clearConsolidationPause(sessionId, route, accounting.measurement.logicalToolCalls > 0 || accounting.measurement.toolEvents > 0)
      advanceSleepCursor(sessionId, snapshot.throughSeq, { consolidationSingleOnly: false,
        lastConsolidationCompletedAt: new Date().toISOString(), lastSleepError: null, sleepAttempts: 0, sleepRetryAt: null })
      // worker 模式：结算成功清超时连击、清「上窗未结算」标记（下一窗增量包不再带核对说明）。
      if (workerMode) {
        workerEpochRecord = recordEpochProgress({ sessionId }, { settled: true, progress: false }) || workerEpochRecord
        setSessionBinding(sessionId, { consolidationPending: null })
      }
      // 候选跨窗顺延：本窗没写进库的候选留给下一窗的必写清单；最后一窗也在同一份
      // brief 里见到它们，不需要为了补写再开一次整窗 fork。核验纯本地，0 Token。
      const writtenIds = [...(decision.createdIds || []), ...(decision.updatedIds || []), ...(decision.heldIds || [])]
      const carryPlan = planCarryCandidates(mustCover, writtenIds, index)
      safeLedger(() => setCarryCandidates(sessionId, carryPlan.deferred))
      if (carryPlan.expired.length > 0 || carryPlan.deferred.some((candidate) => candidate.carried === true)) {
        recordDiagnostic({
          level: carryPlan.expired.length > 0 ? 'warn' : 'info',
          scope: 'workers',
          code: carryPlan.expired.length > 0 ? 'CONSOLIDATION_CARRY_EXPIRED' : 'CONSOLIDATION_CARRY_DEFERRED',
          message: carryPlan.expired.length > 0
            ? `整理顺延候选超过上限，已丢弃 ${carryPlan.expired.length} 条`
            : `整理必写候选仍有 ${carryPlan.deferred.filter((candidate) => candidate.carried === true).length} 条未覆盖，继续顺延`,
          detail: {
            deferred: carryPlan.deferred.length,
            carried: carryPlan.deferred.filter((candidate) => candidate.carried === true).length,
            expired: carryPlan.expired.length,
            maxWindows: CARRY_MAX_WINDOWS,
          },
          hint: '顺延候选会带着原始事件时间进入下一窗；连续多窗仍未覆盖的候选会被丢弃并留在这里，避免旧候选永久占位或被写成当前日期。',
          source: 'consolidation',
          operation: 'consolidation',
          context: { sessionId },
          alert: false,
        })
      }
      // 摘要要覆盖 created/updated/held 全部落库 id（设计 §4.2），不只 created——
      // 否则续窗 worker 看不到已 update/held 的条目，可能重复尝试。ids 仅供摘要，不参与判同。
      safeLedger(() => recordOperation({ sessionId, key: opKey, outcome: decision.status, ids: writtenIds }))
      // 私有自动关联（§5.6 兜底）：只在整理真的对账并推进边界之后跑，纯算法，
      // 0 token。worker 若已调用 memu_private_link_suggest，这一遍是幂等的（已有的
      // relation/person 边会跳过）。link 只是图元数据：失败只记 warn，绝不能让一次
      // 已经成功的整理变成失败；timeout / unsettled / ledger-not-advanced 三条路径
      // 走不到这里，所以它们不会触发自动关联。
      const linkIds = [...(decision.createdIds || []), ...(decision.updatedIds || [])]
      if (linkIds.length) {
        try {
          await autoLinkPrivateMemories({ libraryId: binding.libraryId, sessionId, ids: linkIds })
        } catch (error) {
          // autoLinkPrivateMemories 自己已捕获操作性失败；这里只兜"意料之外"的抛错。
          try { warn('private auto-link after consolidation skipped: ' + String(error?.message || error)) } catch {}
        }
      }
    }
    // A timeout is not success: the fork may still be mid-write. It has to come
    // back with a message, not just `timedOut` — the settings button renders
    // `result.error` and an empty string there is indistinguishable from a click
    // that did nothing at all (observed: two clicks, no feedback, no memories).
    if (outcome === 'timeout') {
      if (workerMode) {
        // 持久模式（§4.4）：超时 = 废弃本回合的结算，不废弃 worker。已写入的条目保留
        // （本来如此）；游标不进（failJob 照旧）；区间回 pending；下一窗增量包开头带
        // 「上窗未结算」核对说明（consolidationPending 标记）。连续 2 次超时升级退役
        // （防反复卡死吃窗口），退役允许交接——worker 上下文没坏，只是慢。
        workerEpochRecord = recordEpochProgress({ sessionId }, { timeout: true, progress: false }) || workerEpochRecord
        if (!entityReviewOnly) setSessionBinding(sessionId, { consolidationPending: { snapshotHash: snapshot.hash, jobId, at: new Date().toISOString() } })
        if ((Number(workerEpochRecord?.timeouts) || 0) >= WORKER_TIMEOUT_LIMIT) {
          try { await retireWorker(ctx, childId, 'timeout-x2', { handoff: true }) } catch {}
        }
      } else {
        // Stop the writer before releasing the range, not after. Waiting matters here
        // because a tool call already in flight can still land a memory on disk, and the
        // range going back to pending is what lets the next pass redo this window.
        await stopWorker()
      }
      safeLedger(() => failJob({
        sessionId, jobId, reasonCode: 'timeout',
        error: workerMode
          ? 'timed out before a receipt; the turn was abandoned and the range is pending again (a tool call already in flight may have written; the worker is kept for the next window)'
          : 'timed out before a receipt; the worker was stopped first, but a tool call already in flight may have written',
      }))
      return finish({
        ok: false,
        sessionId,
        childId,
        settled: false,
        timedOut: true,
        reasonCode: 'timeout',
        // The next pass must not assume this window left nothing behind: the range is
        // pending again and some writes may already have landed.
        partialWritesPossible: true,
        error: workerMode
          ? 'consolidation timed out after ' + Math.round(budgetMs / 1000) + 's over ' + window.events.length + ' events; the turn was abandoned and the range was released (memories written before the timeout are kept, the worker is kept). Retry, or consolidate a shorter conversation.'
          : 'consolidation timed out after ' + Math.round(budgetMs / 1000) + 's over ' + window.events.length + ' events; the fork was stopped before the range was released (memories written before the timeout are kept). Retry, or consolidate a shorter conversation.',
      })
    }
    return finish({
      ok: outcome === 'done',
      sessionId,
      childId,
      settled: outcome === 'done',
      timedOut: false,
      status: decision?.status || null,
      outcome: decision?.outcome || null,
      reasonCode: decision?.reasonCode || null,
      counts: decision?.counted || null,
      createdIds: decision?.createdIds || [],
      updatedIds: decision?.updatedIds || [],
      heldIds: decision?.heldIds || [],
      receipt: decision?.receipt
        ? { status: decision.receipt.status, outcome: decision.receipt.outcome, reasonCode: decision.receipt.reasonCode }
        : null,
      credential: completion?.checked ? { checked: completion.checked, pending: completion.pending } : null,
      snapshot: snapshotMeta,
      scanned: window.events.length,
      fresh: freshCount,
      remaining: window.remaining,
      window: { fromSeq: window.fromSeq, throughSeq: window.throughSeq },
      wrote,
    })
  } catch (error) {
    // worker 模式：异常 = 退役条件 5（无交接）；fork 模式的销毁留给 finally。
    recordErrorDiagnostic(error, { code: 'CONSOLIDATION_EXECUTION_FAILED', scope: 'workers', source: 'consolidation', operation: 'dispatch', context: { sessionId }, alert: false })
    if (workerMode && childId && handle) { try { await retireWorker(ctx, childId, 'failure', { handoff: false }) } catch {} }
    const imageFailure = String(error?.code || '').startsWith('consolidation-image-')
    const reasonCode = imageFailure ? error.code : 'exception'
    if (imageFailure) warn(reasonCode + ': ' + describeError(error))
    if (jobId) safeLedger(() => failJob({ sessionId, jobId, reasonCode, ...(imageFailure ? { retryable: true } : {}), error: String(error?.message || error) }))
    return finish({ ok: false, sessionId, settled: false, ...(imageFailure ? { retryable: true } : {}), reasonCode, error: String(error?.message || error) })
  } finally {
    try { await disposeConsolidationForkPreset(forkPresetLease) } catch {}
    forkPresetLease = null
    try { releaseWindowTools?.() } catch {}
    try { reviewTools?.dispose?.() } catch {}
    if (entityReviewOnly && jobId) safeLedger(() => releaseEntityReviewJob({ sessionId, jobId }))
    finishConsolidationRun(sessionId)
    if (workerMode) {
      // 持久 worker（§15.2 改动点 6）：每窗 finally 只清 inFlight 与本轮局部资源——
      // per-window 重验监听随窗摘除；worker 本体、工具面与子绑定留给 epoch
      // （retireWorker 与插件停用负责销毁）。'fork' 路径的清理原样保留。
      try { offSession?.() } catch {}
    } else {
      try { await stopWorker() } catch {}
      try { workerTools?.dispose?.() } catch {}
      try { workerRestriction?.dispose?.() } catch {}
      try { if (childId) deleteSessionBinding(childId) } catch {}
    }
  }
}
export function isConsolidating(sessionId) {
  return isConsolidationRunning(sessionId)
}
