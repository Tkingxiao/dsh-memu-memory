// 会话智能采集器（证据层 + 在场/告知账本 + 回合污点）。
//
// 只订阅宿主已准入的 session/event：
// - 原生 user/message（source.kind === 'user'，且通过 integrationHumanAllowed）→ 证据 + 在场 + 用户回合污点清算；
// - assistant/message 的纯文本 → 证据 + 告知事件（不保存推理/工具入参）；
// - tool/result 的文本结果 → 证据（taint:['tool-output']）+ 回合污点（只记工具名，不记内容）；
// - 插件注入消息、合成上下文（source.kind 非 user）不入证据层。
// 所有写入 fail-open：失败只记诊断/警告，绝不回滚或阻断聊天；不记录正文到日志。

import { getSessionBinding, getSettings, effectiveScope } from './state.js'
import { integrationHumanAllowed, integrationAuthorized } from './integration-access.js'
import { appendEvidence, pruneEvidence } from './evidence.js'
import { recordPresence, recordDisclosure, pruneSocialLedger, socialLedgerEnabled, scopeOf } from './social-ledger.js'
import { noteUserTurn, noteToolResult, clearTurnTaint } from './turn-taint.js'
import { recordDiagnostic } from './diagnostics.js'
import { runQuickSignalsBatch } from './quick-signals.js'

const turns = new Map() // sessionId -> current turn number
const calls = new Map() // sessionId -> Map(callId -> toolName)
const lastPrune = new Map() // sessionId -> ms
const warned = new Map() // key -> last ms
let warnedSink = null
const quickQueues = new Map() // sessionId -> { libraryId, scopeKey, messages: [] }
const quickInflight = new Map() // sessionId -> Promise
let quickSignalsModelCall = null

export function setQuickSignalsModelCall(fn) {
  quickSignalsModelCall = typeof fn === 'function' ? fn : null
}

function enqueueQuickSignal(sessionId, libraryId, message, scopeContext, now) {
  let queue = quickQueues.get(sessionId)
  const scopeKey = JSON.stringify(scopeContext || {})
  // 绑定切换库或记忆上下文后绝不把上一作用域的文本送给新库/新模型。
  if (!queue || queue.libraryId !== libraryId || queue.scopeKey !== scopeKey) {
    queue = { libraryId, scopeKey, messages: [] }
    quickQueues.set(sessionId, queue)
  }
  queue.libraryId = libraryId
  const text = messageTextForEvidence(message)
  if (!text) return
  queue.messages.push({
    id: message?.id || `q-${now}-${queue.messages.length}`,
    role: 'user', source: { kind: 'user' }, content: message?.content || [{ type: 'text', text }],
    text, speakerId: scopeContext?.speakerId || null, at: new Date(now).toISOString(),
  })
  if (queue.messages.length > 8) queue.messages = queue.messages.slice(-8)
}

// 冲刷某个会话累计的人类消息批次。返回结构化结果，不抛错；预算/间隔跳过时保留队列。
export async function flushQuickSignals(sessionId, { settings = null, modelCall = null, now = Date.now() } = {}) {
  const running = quickInflight.get(sessionId)
  if (running) return running
  const task = flushQuickSignalsOnce(sessionId, { settings, modelCall, now })
  quickInflight.set(sessionId, task)
  try { return await task } finally { if (quickInflight.get(sessionId) === task) quickInflight.delete(sessionId) }
}

async function flushQuickSignalsOnce(sessionId, { settings = null, modelCall = null, now = Date.now() } = {}) {
  const queue = quickQueues.get(sessionId)
  if (!queue || !queue.messages.length) return { skipped: 'empty', annotation: null }
  const current = settings || getSettings()
  if (current.quickSignalsEnabled !== true) return { skipped: 'disabled', annotation: null }
  const call = typeof modelCall === 'function' ? modelCall : quickSignalsModelCall
  if (typeof call !== 'function') return { skipped: 'model-unavailable', annotation: null }
  let result
  let batchIds = null
  try {
    const batch = queue.messages.slice(-8)
    batchIds = new Set(batch.map(item => item.id))
    result = await runQuickSignalsBatch({
      libraryId: queue.libraryId, sessionId, messages: batch,
      settings: current, modelCall: call, now,
    })
  } catch (error) {
    warnOnce(null, 'quick-signals', String(error?.message || error))
    return { skipped: 'error', annotation: null }
  }
  if (result?.skipped && ['interval', 'daily-cap', 'per-minute', 'busy'].includes(result.skipped)) return result
  // 只移除本次实际处理的消息；等待模型期间新到的消息留给下一次冲刷。
  const currentQueue = batchIds ? quickQueues.get(sessionId) : null
  if (currentQueue === queue) {
    queue.messages = queue.messages.filter(item => !batchIds.has(item.id))
    if (!queue.messages.length) quickQueues.delete(sessionId)
  }
  return result
}

function warnOnce(ctx, key, message) {
  const now = Date.now()
  if ((warned.get(key) || 0) + 60_000 > now) return
  warned.set(key, now)
  if (warned.size > 256) warned.delete(warned.keys().next().value)
  try { ctx?.logger?.warn?.(`dsh-memu-memory: session intelligence: ${message}`) } catch {}
  try { warnedSink?.(`${key}: ${message}`) } catch {}
}

export function setSessionIntelligenceWarnSink(fn) { warnedSink = typeof fn === 'function' ? fn : null }

function blockText(node, depth = 0) {
  if (depth > 5 || node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(item => blockText(item, depth + 1)).filter(Boolean).join('\n')
  if (typeof node !== 'object') return ''
  // 只取模型可见的文本 / 工具结果文本；不取 reasoning、tool_use 入参或图片二进制。
  if (node.type === 'text' && typeof node.text === 'string') return node.text
  if (node.type === 'tool_result') return blockText(node.content ?? node.result ?? '', depth + 1)
  if (typeof node.content === 'string') return node.content
  if (Array.isArray(node.content)) return blockText(node.content, depth + 1)
  return ''
}

export function messageTextForEvidence(message) {
  const content = message?.content
  if (typeof content === 'string') return content.trim()
  return blockText(content).trim()
}

function eventTurn(sessionId, event) {
  if (event?.type === 'turn/start' || event?.type === 'turn/end') {
    const number = Number(event?.data?.turn)
    if (Number.isFinite(number)) turns.set(sessionId, number)
  }
  const dataTurn = Number(event?.data?.turn)
  if (Number.isFinite(dataTurn)) return dataTurn
  return turns.get(sessionId) ?? null
}

function eventIdOf(event, sessionId, kind) {
  const data = event?.data
  const direct = data?.id || data?.message?.id
  if (direct) return String(direct)
  if (event?.seq !== undefined && event?.seq !== null) return `seq:${event.seq}:${kind}`
  return `${kind}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}:${sessionId}`
}

function safeCall(ctx, key, libraryId, sessionId, action) {
  try {
    const result = action()
    if (result && result.ok === false && result.error && !['disabled', 'duplicate'].includes(result.disabled ? 'disabled' : '')) {
      if (result.error !== 'disabled') warnOnce(ctx, key, `${result.error}`)
    }
    return result
  } catch (error) {
    const message = String(error?.message || error)
    warnOnce(ctx, key, message)
    recordDiagnostic({
      level: 'warn', scope: 'plugin', code: key.toUpperCase().replace(/[^A-Z0-9]+/g, '_'),
      message: 'memory enhancement side-channel write failed (fail-open)', detail: { sessionId, libraryId, error: String(error?.code || error?.name || 'error') },
      source: 'session-intelligence', operation: 'write', alert: false,
    })
    return null
  }
}

function maybePrune(ctx, libraryId, sessionId, settings, now) {
  if (!libraryId) return
  const last = lastPrune.get(sessionId) || 0
  if (now - last < 3_600_000) return
  lastPrune.set(sessionId, now)
  if (lastPrune.size > 256) lastPrune.delete(lastPrune.keys().next().value)
  try {
    pruneEvidence({ libraryId, retentionDays: Number(settings.evidenceRetentionDays ?? 180), now })
    pruneSocialLedger({ libraryId, retentionDays: Number(settings.socialLedgerRetentionDays ?? 90), now })
  } catch (error) {
    warnOnce(ctx, 'prune', String(error?.message || error))
  }
}

export function ingestSessionEvent(session, event, { ctx = null, now = Date.now() } = {}) {
  const sessionId = session?.header?.id
  if (!sessionId || session?.header?.origin === 'subagent' || !event) return { recorded: false }
  const type = event.type
  try {
    if (type === 'turn/start') {
      eventTurn(sessionId, event)
      return { recorded: false }
    }
    if (type === 'turn/end') {
      eventTurn(sessionId, event)
      calls.delete(sessionId)
      const binding = getSessionBinding(sessionId)
      if (binding?.libraryId) maybePrune(ctx, binding.libraryId, sessionId, getSettings(), now)
      void flushQuickSignals(sessionId, { now }).catch(() => {})
      return { recorded: false }
    }
    if (type === 'session/disposed') return { recorded: false }
    if (type === 'tool/call') {
      const map = calls.get(sessionId) || new Map()
      map.set(event.data?.callId, event.data?.name || 'tool')
      if (map.size > 128) map.delete(map.keys().next().value)
      calls.set(sessionId, map)
      return { recorded: false }
    }
    if (!['user/message', 'assistant/message', 'tool/result'].includes(type)) return { recorded: false }
    const binding = getSessionBinding(sessionId)
    if (!binding || effectiveScope(binding).useLibrary !== true) return { recorded: false }
    if (binding.memoryIntegration && !integrationAuthorized(binding)) return { recorded: false }
    const libraryId = binding?.libraryId
    if (!libraryId) return { recorded: false }
    const settings = getSettings()
    const scopeKey = scopeOf(binding.memoryContext || {})
    const scopeContext = binding.memoryContext || {}
    const at = new Date(now).toISOString()
    const turn = eventTurn(sessionId, event)

    if (type === 'user/message') {
      const message = event.data
      // 只收录宿主已准入的原生人类消息；合成/插件消息（response/notice/skill 等）不入证据层。
      if (message?.role !== 'user' || message?.source?.kind !== 'user') return { recorded: false }
      if (!integrationHumanAllowed(binding, message)) return { recorded: false }
      const text = messageTextForEvidence(message)
      if (!text) return { recorded: false }
      const eventId = eventIdOf(event, sessionId, 'user')
      if (turn !== null) noteUserTurn(sessionId, { turn, text, at: now })
      let evidence = null
      if (settings.evidenceEnabled !== false) {
        evidence = safeCall(ctx, 'evidence-append', libraryId, sessionId, () => appendEvidence({
          libraryId, sessionId, eventId, at, role: 'user',
          speakerId: scopeContext.speakerId || 'user', context: scopeContext,
          text, attachments: [], turn, source: 'host.user', taint: [], hidden: false,
        }, { now, settings }))
      }
      if (settings.socialLedgerEnabled !== false && socialLedgerEnabled(settings)) {
        safeCall(ctx, 'social-presence', libraryId, sessionId, () => recordPresence({
          libraryId, at, scopeKey, actors: [scopeContext.speakerId || 'user'],
          sourceEventId: evidence?.record?.ev || eventId, basis: 'event-metadata', settings, now,
        }))
      }
      if (settings.quickSignalsEnabled === true) {
        try { enqueueQuickSignal(sessionId, libraryId, message, scopeContext, now) } catch {}
      }
      return { recorded: Boolean(evidence?.ok), evidence: evidence?.record?.ev || null }
    }

    if (type === 'assistant/message') {
      const message = event.data?.message || event.data
      const text = messageTextForEvidence(message)
      if (!text) return { recorded: false }
      const eventId = eventIdOf(event, sessionId, 'assistant')
      let evidence = null
      if (settings.evidenceEnabled !== false) {
        evidence = safeCall(ctx, 'evidence-append', libraryId, sessionId, () => appendEvidence({
          libraryId, sessionId, eventId, at, role: 'assistant', speakerId: 'assistant', context: scopeContext,
          text, attachments: [], turn, source: 'assistant', taint: [], hidden: false,
        }, { now, settings }))
      }
      if (settings.socialLedgerEnabled !== false && socialLedgerEnabled(settings)) {
        safeCall(ctx, 'social-disclosure', libraryId, sessionId, () => recordDisclosure({
          libraryId, at, memoryId: null, evidenceId: evidence?.record?.ev || null,
          audience: [scopeContext.speakerId || 'user'], scopeKey,
          sourceEventId: evidence?.record?.ev || eventId, kind: 'assistant-said', settings, now,
        }))
      }
      return { recorded: Boolean(evidence?.ok), evidence: evidence?.record?.ev || null }
    }

    if (type === 'tool/result') {
      const message = event.data?.message
      const text = messageTextForEvidence(message)
      const callId = message?.toolCallId || message?.source?.callId
      const toolName = calls.get(sessionId)?.get(callId) || event.data?.name || 'tool'
      const taintState = noteToolResult(sessionId, { turn, toolName, at: now })
      const tainted = taintState?.tainted === true
      if (!text) return { recorded: false, tainted }
      let evidence = null
      if (settings.evidenceEnabled !== false) {
        evidence = safeCall(ctx, 'evidence-append', libraryId, sessionId, () => appendEvidence({
          libraryId, sessionId, eventId: eventIdOf(event, sessionId, 'tool'), at, role: 'tool',
          speakerId: 'tool', context: scopeContext, text, attachments: [], turn,
          source: 'tool', taint: ['tool-output'], hidden: false,
        }, { now, settings }))
      }
      return { recorded: Boolean(evidence?.ok), evidence: evidence?.record?.ev || null, tainted }
    }
  } catch (error) {
    warnOnce(ctx, 'observer', String(error?.message || error))
    recordDiagnostic({
      level: 'warn', scope: 'plugin', code: 'SESSION_INTELLIGENCE_FAILED', message: 'session intelligence observer failed (fail-open)',
      detail: { sessionId, type, error: String(error?.code || error?.name || 'error') }, source: 'session-intelligence', operation: 'observe', alert: false,
    })
  }
  return { recorded: false }
}

export function registerSessionIntelligence(ctx, { now = () => Date.now() } = {}) {
  if (!ctx || typeof ctx.on !== 'function') return () => {}
  const offSession = ctx.on('session/event', (session, event) => {
    ingestSessionEvent(session, event, { ctx, now: now() })
  })
  const offDisposed = ctx.on('session/disposed', (session) => {
    const id = session?.header?.id
    if (!id) return
    turns.delete(id)
    calls.delete(id)
    lastPrune.delete(id)
    clearTurnTaint(id)
    quickQueues.delete(id)
    quickInflight.delete(id)
  })
  const dispose = () => {
    try { offSession?.() } catch {}
    try { offDisposed?.() } catch {}
  }
  return dispose
}

export function resetSessionIntelligenceForTests() {
  turns.clear(); calls.clear(); lastPrune.clear(); warned.clear(); quickQueues.clear(); quickInflight.clear(); quickSignalsModelCall = null
}
