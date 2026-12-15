/**
 * 主动记忆判定：根据新增证据与空闲时间决定是否整理。
 *
 * 三条输入都是"结构性"的，不做关键词判定：
 *   H 真人回合数（宿主用户或明确标为 host.user 的桥接输入，含纯图片）
 *   C 新增证据量（真人文字 + 助手结论 + 去重后的工具结果，按字符估算）
 *   U 有效工具工作单元（去重的成功工具结果；轮询、空输出、重复错误只算一次）
 *
 * 触发规则（可被 settings 覆盖）：
 *   - 会话空闲 < activeMemoryStarvationMinutes：分数必须 >= minScore；
 *   - 空闲 >= 饥饿阈值：小整理窗口无条件检查（保证不会永远轮不到）；
 *   - 大窗口（>= largeTranscriptEvents）仍要求分数达标，
 *     避免新增证据很少时重复处理完整转录；
 *   - 近期刚整理过 / 刚注入过记忆：直接抑制，避免"记忆后立刻再 fork 一次"。
 *
 * 纯函数，无 IO，便于回放标定与单测。
 */

import { createHash } from 'node:crypto'
import { imageTurn, isHumanMessageEvent } from './media.js'
import { queryEvidence, querySample } from './human-text.js'

export const ACTIVE_MEMORY_VERSION = 1

export const ACTIVE_MEMORY_POLICY = Object.freeze({
  version: ACTIVE_MEMORY_VERSION,
  minScore: 0.8,
  starvationMinutes: 180,
  consolidatedCooldownMinutes: 60,
  recallCooldownMinutes: 15,
  humanTurnsCap: 3,
  evidenceCharsCap: 4000,
  toolUnitsCap: 20,
  partCap: 2,
  // 实际整理窗口超过这个规模时，饥饿不再单独构成理由。
  largeTranscriptEvents: 2000,
  // 待整理事件达到此上限时忽略分数阈值，保证游标最终推进，限制整理延迟。
  maxPendingEvents: 600,
  weights: Object.freeze({ human: 0.35, content: 0.45, tool: 0.2 }),
  // 单个工具结果计入证据量的上限；整段工具日志不能挤掉真人说的话。
  toolResultCharsCap: 2000,
})

function textOfContent(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join(' ')
    .trim()
}

// Tool output often shares a long preamble. Compare the whole result while
// retaining only its digest across steps.
export function toolEvidenceKey(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 24)
}

/**
 * 从一个事件窗口里收集证据。窗口应当只包含"上次检查之后"的事件；
 * 调用方负责裁剪，这里不猜测边界。
 */
export function collectEvidence(events, policy = ACTIVE_MEMORY_POLICY) {
  const evidence = {
    humanTurns: 0,
    humanChars: 0,
    assistantChars: 0,
    toolChars: 0,
    toolUnits: 0,
    toolCalls: 0,
    lastHumanText: '',
  }
  const seenUnits = new Set()
  const samples = []
  for (const event of events || []) {
    const type = event?.type
    if (type === 'user/message') {
      if (!isHumanMessageEvent(event)) continue
      const { text, imageCount } = imageTurn(event.data)
      if (!text && !imageCount) continue
      evidence.humanTurns += 1
      const sample = querySample(text)
      evidence.humanChars += queryEvidence(text, samples, sample).length
      if (sample) {
        samples.push(sample)
        if (samples.length > 6) samples.shift()
      }
      evidence.lastHumanText = text
      continue
    }
    if (type === 'assistant/message') {
      const blocks = event.data?.message?.content
      if (!Array.isArray(blocks)) continue
      for (const block of blocks) {
        if (block?.type === 'tool-call') evidence.toolCalls += 1
        else if (block?.type === 'text' && typeof block.text === 'string') evidence.assistantChars += block.text.trim().length
      }
      continue
    }
    if (type === 'tool/call') {
      evidence.toolCalls += 1
      continue
    }
    if (type === 'tool/result') {
      const message = event.data?.message || {}
      if (message.isError === true) continue
      const text = textOfContent(message.content)
      if (!text) continue
      // 同一份结果重复出现（轮询、重读、重试）只算一次工作单元。
      const key = toolEvidenceKey(text)
      if (seenUnits.has(key)) continue
      seenUnits.add(key)
      evidence.toolUnits += 1
      evidence.toolChars += Math.min(text.length, policy.toolResultCharsCap)
    }
  }
  return evidence
}

/** 可解释评分：每个分项封顶，避免"只刷工具次数"把分数拉满。 */
export function scoreEvidence(evidence, policy = ACTIVE_MEMORY_POLICY) {
  const human = Number(evidence?.humanTurns) || 0
  const contentChars = (Number(evidence?.humanChars) || 0) + (Number(evidence?.assistantChars) || 0) + (Number(evidence?.toolChars) || 0)
  const units = Number(evidence?.toolUnits) || 0
  const h = Math.min(human / policy.humanTurnsCap, policy.partCap)
  const c = Math.min(contentChars / policy.evidenceCharsCap, policy.partCap)
  const u = Math.min(units / policy.toolUnitsCap, policy.partCap)
  const score = policy.weights.human * h + policy.weights.content * c + policy.weights.tool * u
  return {
    score: Math.round(score * 1000) / 1000,
    parts: { human: h, content: c, tool: u, humanTurns: human, contentChars, toolUnits: units },
  }
}

/**
 * 是否唤醒检查。真人回合是硬门槛（纯工具轮询不构成检查理由），
 * 其余交给分数；`starved` 由调用方按空闲时长传入。
 * `windowEvents` 是实际待处理窗口；未提供时沿用 `transcriptEvents`，兼容整段回放。
 */
export function assessWake({ evidence, starved = false, transcriptEvents = 0, windowEvents = transcriptEvents, pendingEvents = 0, policy = ACTIVE_MEMORY_POLICY } = {}) {
  const scored = scoreEvidence(evidence, policy)
  if ((Number(evidence?.humanTurns) || 0) === 0) {
    return { wake: false, reason: 'no-human-turn', ...scored }
  }
  // 积压优先于守卫：守卫的理由是「为一句轻话重种整段转录不划算」，但当整段转录本身
  // 还没整理过时，那不是重种，是欠着。没有这条，一个大 transcript 只要每轮都是轻话，
  // 就永远等不到检查——延迟没有上界，长会话的早期决定再也进不了记忆。
  if (Number(pendingEvents) >= Number(policy.maxPendingEvents || Infinity)) {
    return { wake: true, reason: 'backlog', ...scored }
  }
  const large = (Number(windowEvents) || 0) >= policy.largeTranscriptEvents
  if (starved && !large) return { wake: true, reason: 'starved', ...scored }
  if (scored.score < policy.minScore) {
    return { wake: false, reason: large && starved ? 'large-transcript-thin' : 'low-score', ...scored }
  }
  return { wake: true, reason: 'score', ...scored }
}

/**
 * 抑制原因：近期整理过（避免记忆后马上再 fork）或近期注入过记忆。
 * 返回 null 表示不抑制。
 */
export function suppressionReason({
  now = Date.now(),
  lastSleepAt = null,
  lastInjectedAt = null,
  consolidatedCooldownMinutes = ACTIVE_MEMORY_POLICY.consolidatedCooldownMinutes,
  recallCooldownMinutes = ACTIVE_MEMORY_POLICY.recallCooldownMinutes,
} = {}) {
  const sleep = Date.parse(lastSleepAt || '') || 0
  if (sleep && now - sleep < consolidatedCooldownMinutes * 60_000) return 'recent-consolidation'
  const recalled = Date.parse(lastInjectedAt || '') || 0
  if (recalled && now - recalled < recallCooldownMinutes * 60_000) return 'recent-recall'
  return null
}
