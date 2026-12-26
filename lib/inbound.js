import { queryEvidence, querySample } from './human-text.js'
import crypto from 'node:crypto'
import { getSessionBinding, setSessionBinding, setInboundError, getSettings, effectiveScope, flushState } from './state.js'
import { normalizeMemoryContext, contextVisible } from './context.js'
import { captureMessageMedia, mediaSessionScope, selectMediaOccurrences } from './media.js'
import { redactSecrets } from './paths.js'

export const INBOUND_TYPE = 'dsh-memu-memory/inbound-batch'
const MAX_MESSAGES = 32
const MAX_TEXT = 4000
const MAX_PENDING_BYTES = 96 * 1024
const MAX_SEEN = 2048
const mediaJobs = new Map()
const calls = new Map()
const sessions = new Map()

function identity(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 160 || /[\u0000-\u001f]/.test(value)) throw new Error(`${label} must be a stable 1-160 character id`)
  return value
}

function imageReference(ref = {}) {
  return { attachmentId: ref.attachmentId, mediaType: ref.mediaType, bytes: ref.bytes, width: ref.width, height: ref.height,
    ...(typeof ref.name === 'string' ? { name: ref.name.slice(0, 120) } : {}) }
}

export function normalizeInboundBatch(batch) {
  if (!batch || batch.type !== INBOUND_TYPE || batch.version !== 1) throw new Error('unsupported inbound message protocol')
  const batchId = identity(batch.batchId, 'batchId')
  const producer = identity(batch.producer, 'producer')
  if (!Array.isArray(batch.messages) || batch.messages.length > MAX_MESSAGES) throw new Error('inbound batch must contain at most 32 messages')
  const messages = batch.messages.map(message => {
    if (message?.role !== 'user') throw new Error('only explicit human user messages can trigger continuation memory')
    const id = identity(message.id, 'message id')
    const context = normalizeMemoryContext(message.context)
    if (!Array.isArray(message.content) || message.content.length > 16) throw new Error('inbound message content must contain at most 16 blocks')
    const content = message.content.map(block => {
      if (block?.type === 'text' && typeof block.text === 'string') {
        if (block.text.length > MAX_TEXT) throw new Error('inbound text exceeds 4000 characters; split the message batch')
        return { type: 'text', text: redactSecrets(block.text) }
      }
      if (block?.type === 'image' && block.attachment) {
        const ref = block.attachment
        identity(ref.attachmentId, 'attachmentId')
        if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(ref.mediaType)
          || !Number.isSafeInteger(ref.bytes) || ref.bytes <= 0
          || !Number.isSafeInteger(ref.width) || ref.width <= 0 || !Number.isSafeInteger(ref.height) || ref.height <= 0) throw new Error('image must use a host-admitted attachment reference')
        return { type: 'image', attachment: imageReference(ref) }
      }
      throw new Error('inbound content only accepts text and host image references, not paths, URLs, tool logs or instructions')
    })
    if (!content.some(block => block.type === 'image' || block.text.trim())) throw new Error('inbound messages must not be empty')
    return { id, role: 'user', context, content, producer }
  })
  if (Buffer.byteLength(JSON.stringify(messages)) > MAX_PENDING_BYTES) throw new Error('inbound batch exceeds the 96 KB queue limit')
  return { type: INBOUND_TYPE, version: 1, producer, batchId, messages }
}

function messageKey(message) {
  return crypto.createHash('sha256').update(JSON.stringify([
    message.producer || 'host.user', message.context?.channelId || '', message.context?.speakerId || '', message.id,
  ])).digest('hex')
}

function deliveryClaim(batch) {
  return crypto.createHash('sha256').update(JSON.stringify([batch.producer, batch.batchId])).digest('hex')
}

function journal(binding) {
  return { seen: [], claimed: [], pending: [], clock: 0, ...(binding?.inbound || {}) }
}

function sampleScope(binding, item) {
  const context = item?.context || binding?.memoryContext || {}
  return crypto.createHash('sha256').update(JSON.stringify([
    binding?.libraryId, binding?.scopeGeneration, item?.producer || 'host.user',
    context.channelId, context.speakerId, context.characterId, context.worldId, context.branchId, context.knownBy,
  ])).digest('hex').slice(0, 24)
}

// Store only fingerprints of distinct observations. A replay must neither
// count as a second witness nor evict a different message from this small window.
function samplePatch(binding, messages) {
  const samples = Array.isArray(binding.querySamples) ? [...binding.querySamples] : []
  let changed = false
  for (const message of messages) {
    const sample = querySample((message.content || []).filter(block => block.type === 'text').map(block => block.text).join(' ').trim())
    if (!sample) continue
    const scope = sampleScope(binding, message)
    if (samples.some(row => row?.scope === scope && row.id === sample.id)) continue
    samples.push({ ...sample, scope })
    changed = true
  }
  return changed ? { querySamples: samples.slice(-6) } : {}
}

export function inboundQueryEvidence(binding, text, item) {
  const sample = querySample(text)
  if (!sample || !Array.isArray(binding?.querySamples)) return queryEvidence(text, [], sample)
  const scope = sampleScope(binding, item)
  return queryEvidence(text, binding.querySamples.filter(row => row?.scope === scope), sample)
}

export function nativeInboundMessage(message) {
  let images = 0
  const raw = Array.isArray(message?.content) ? message.content
    : typeof message?.content === 'string' ? [{ type: 'text', text: message.content }] : []
  const content = raw
    .filter(block => block?.type === 'text' || (block?.type === 'image' && block.attachment && typeof block.attachment === 'object'))
    .filter(block => block.type !== 'image' || ++images <= 8).slice(0, 16)
    .map(block => block.type === 'text' ? { type: 'text', text: redactSecrets(String(block.text || '').slice(0, MAX_TEXT)) }
      : { type: 'image', attachment: imageReference(block.attachment) })
  return content.some(block => block.type === 'image' || block.text.trim()) ? { id: message.id, role: 'user', content } : null
}

function currentSession(sessionId, session) {
  return session || sessions.get(sessionId) || { header: { id: sessionId } }
}

function beginCapture(ctx, sessionId, session, items) {
  if (!ctx || !items.some(item => item.content.some(block => block.type === 'image'))) return
  const previous = mediaJobs.get(sessionId) || Promise.resolve()
  const task = previous.catch(() => {}).then(async () => {
    for (const item of items) {
      const binding = getSessionBinding(sessionId)
      if (!binding || binding.libraryId !== item.libraryId || !effectiveScope(binding).useLibrary
        || !contextVisible(item.context, binding.memoryContext)
        || (item.mediaScope && item.mediaScope.incarnation !== binding.mediaIncarnation)) continue
      await captureMessageMedia(ctx, currentSession(sessionId, session), item, { eventKey: item.mediaEventKey || `inbound:${item.key}` })
    }
  }).catch(error => {
    if (getSessionBinding(sessionId)) setInboundError(sessionId, `attachment capture failed: ${redactSecrets(error?.message || error)}`)
  })
  mediaJobs.set(sessionId, task)
  void task.finally(() => { if (mediaJobs.get(sessionId) === task) mediaJobs.delete(sessionId) })
}

/** Explicit producer bridge. No model invocation, inbox message or memory creation. */
export function ingestInboundBatch({ sessionId, batch, session, ctx, now = Date.now(), mediaEventKey = null }) {
  const binding = getSessionBinding(sessionId)
  if (!binding) throw new Error('bind the conversation before submitting an inbound batch')
  if (session?.header?.origin === 'subagent') throw new Error('subagents cannot submit external human message batches')
  const normalized = normalizeInboundBatch(batch)
  const before = journal(binding)
  const seen = new Set(before.seen)
  const existing = new Set(before.pending.map(item => item.key))
  const accepted = []
  for (const message of normalized.messages) {
    const context = { ...binding.memoryContext, ...message.context }
    // A producer cannot use the bridge to move a conversation across worlds/groups.
    if (!contextVisible({ ...context, knownBy: [] }, binding.memoryContext)
      || ['channelId', 'characterId', 'worldId', 'branchId'].some(key => binding.memoryContext?.[key] && context[key] !== binding.memoryContext[key])) throw new Error('inbound message is outside the conversation memory context')
    const item = { ...message, context, libraryId: binding.libraryId || null, batchId: normalized.batchId,
      mediaScope: mediaSessionScope(currentSession(sessionId, session), binding), ...(mediaEventKey ? { mediaEventKey } : {}) }
    item.key = messageKey(item)
    if (!seen.has(item.key) && !existing.has(item.key)) { accepted.push(item); existing.add(item.key) }
  }
  if (!accepted.length) return { accepted: 0, duplicate: normalized.messages.length, pending: before.pending.length }
  const pending = [...before.pending, ...accepted]
  const imageCount = pending.reduce((count, item) => count + item.content.filter(block => block.type === 'image').length, 0)
  if (pending.length > MAX_MESSAGES || imageCount > 8 || Buffer.byteLength(JSON.stringify(pending)) > MAX_PENDING_BYTES) {
    throw Object.assign(new Error('inbound queue is full; drain it before submitting another batch (32 messages / 8 images / 96 KB)'), { code: 'INBOUND_QUEUE_FULL' })
  }
  const at = new Date(now).toISOString()
  setSessionBinding(sessionId, {
    ...samplePatch(binding, accepted.filter(item => item.producer !== 'host.user')),
    inbound: { ...before, pending, retryAt: null }, lastInboundAt: at, lastTurnAt: at,
    lastInboundError: null, lastInboundErrorAt: null,
    // A message just came out of this conversation, so it exists. Clears the mark
    // the sleep pass puts on a session the host reported as deleted (a fork/session
    // can be recreated under the same id after a restore).
    sessionGone: false, sessionGoneAt: null,
    ...(binding.sessionGone ? { lastSleepError: null, sleepRetryAt: null, sleepAttempts: 0,
      lastAnchorReviewError: null, anchorReviewRetryAt: null, anchorReviewAttempts: 0 } : {}),
  })
  flushState()
  if (session) sessions.set(sessionId, session)
  if (effectiveScope(binding).useLibrary) beginCapture(ctx, sessionId, session, accepted)
  return { accepted: accepted.length, duplicate: normalized.messages.length - accepted.length, pending: pending.length }
}

export function noteNativeUserMessages(sessionId, messages, { now = Date.now(), admitted = false } = {}) {
  if (!admitted) return
  const binding = getSessionBinding(sessionId)
  if (!binding) return
  const before = journal(binding)
  const native = messages.filter(message => message?.source?.kind === 'user' && message.role === 'user' && typeof message.id === 'string')
  const keys = native.map(message => messageKey({ id: message.id, context: binding.memoryContext }))
  const seen = [...new Set([...before.seen, ...keys])].slice(-MAX_SEEN)
  setSessionBinding(sessionId, {
    ...samplePatch(binding, native),
    inbound: { ...before, seen, pending: before.pending.map(item => native.some(message => item.producer === 'host.user'
      && item.id === message.id && JSON.stringify(item.content) === JSON.stringify(nativeInboundMessage(message)?.content))
      ? { ...item, nativeAdmitted: true } : item) },
    lastTurnAt: new Date(now).toISOString(),
    sessionGone: false, sessionGoneAt: null,
    ...(binding.sessionGone ? { lastSleepError: null, sleepRetryAt: null, sleepAttempts: 0,
      lastAnchorReviewError: null, anchorReviewRetryAt: null, anchorReviewAttempts: 0 } : {}),
  })
  const outcome = getSessionBinding(sessionId)?.lastInboundOutcome
  if (outcome?.keys?.length) finishInbound(sessionId, outcome.keys, outcome.clock, outcome)
  // A newer batch may have replaced lastInboundOutcome before this human event
  // arrived. Its own accepted memory receipt still proves that recall is done.
  for (const item of getSessionBinding(sessionId)?.inbound?.pending || []) {
    if (item.nativeAdmitted && item.memoryAdmission) finishInbound(sessionId, [item.key],
      item.memoryAdmission.clock, item.memoryAdmission.outcome)
  }
}

export function hasPendingInbound(sessionId) {
  const inbound = getSessionBinding(sessionId)?.inbound
  return Boolean(inbound?.pending?.length) && !(Date.parse(inbound.retryAt || '') > Date.now())
}

/** Only current native proposals or history-admitted humans can start recall. */
export function selectRecallableInbound(binding, messages = []) {
  if (!binding?.inbound?.pending?.length) return []
  const native = new Map((Array.isArray(messages) ? messages : []).filter(message => message?.role === 'user' && message?.source?.kind === 'user')
    .map(message => [message.id, nativeInboundMessage(message)]).filter(([, item]) => item))
  return (binding?.inbound?.pending || []).filter(item => {
    if (item.producer !== 'host.user') return true
    const current = native.get(item.id)
    if (!item.nativeAdmitted && (!current || JSON.stringify(current.content) !== JSON.stringify(item.content))) return false
    return !item.memoryAdmission || Boolean(item.mediaScope
      && selectMediaOccurrences(binding.pendingMedia, [item], item.mediaScope).length)
  })
}

/**
 * 本轮真实用户消息的纯文本，取自可召回的 inbound journal（pending 队列）。
 *
 * 词典命中的唯一文本源（docs/memory-semantics.md §8.13）：队列里的每一条都是
 * ingestInboundBatch 校验过的显式人类消息，所以插件通知、工具结果、assistant
 * 自言自语结构上进不来。调用方要在 noteNativeUserMessages 把原生消息从 pending
 * 摘走**之前**取（inject.js 的顺序就是这样的）。
 */
export function inboundUserTexts(binding, messages = []) {
  return selectRecallableInbound(binding, messages).filter(item => !item.memoryAdmission)
    .map(item => inboundQueryEvidence(binding, (Array.isArray(item?.content) ? item.content : [])
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text.trim())
      .filter(Boolean)
      .join(' '), item))
    .filter(Boolean)
}

export async function pendingInbound(sessionId, ctx, session) {
  const first = journal(getSessionBinding(sessionId)).pending
  // Persisted queues can recover media collection after a restart.
  beginCapture(ctx, sessionId, session, first)
  await mediaJobs.get(sessionId)
  const stillPending = new Set(journal(getSessionBinding(sessionId)).pending.map(item => item.key))
  return first.filter(item => stillPending.has(item.key))
}

export function finishInbound(sessionId, keys, clock, outcome) {
  const binding = getSessionBinding(sessionId)
  if (!binding) return []
  const before = journal(binding)
  const done = new Set(keys)
  const pending = before.pending.map(item => done.has(item.key) && item.producer === 'host.user' && outcome?.admitted === true
    ? { ...item, memoryAdmission: { clock, outcome: { reason: outcome.reason, injectedCount: outcome.injectedCount, admitted: true } } } : item)
  const matched = pending.filter(item => done.has(item.key))
  if (!matched.length) return []
  const ready = matched.filter(item => (item.producer === 'host.user' ? item.nativeAdmitted === true : outcome?.admitted === true)
    && !selectMediaOccurrences(binding.pendingMedia, [item], item.mediaScope || mediaSessionScope(currentSession(sessionId), binding)).length)
  if (ready.length !== matched.length) {
    setSessionBinding(sessionId, { inbound: { ...before, pending }, lastInboundOutcome: { ...structuredClone(outcome), status: 'proposed',
      keys: [...keys], clock, at: new Date().toISOString(), count: matched.length } })
  }
  if (!ready.length) {
    if (outcome?.admitted === true) flushState()
    return []
  }
  const readyKeys = new Set(ready.map(item => item.key))
  const claims = ready.map(item => deliveryClaim({ producer: item.producer, batchId: item.batchId }))
  setSessionBinding(sessionId, {
    inbound: { ...before, seen: [...new Set([...before.seen, ...readyKeys])].slice(-MAX_SEEN), claimed: [...new Set([...before.claimed, ...claims])].slice(-MAX_SEEN), pending: pending.filter(item => !readyKeys.has(item.key)), clock: Math.max(Number(before.clock || 0), Number(clock) || 0), retryAt: null },
    lastInboundOutcome: { ...structuredClone(outcome), keys: [...keys], clock, at: new Date().toISOString(), count: ready.length },
  })
  flushState()
  // The caller uses this to decide which process-local "already served" marks may be
  // dropped. Keys that stayed pending must keep theirs, or the next step re-injects them.
  return [...readyKeys]
}

export function nextMemoryClock(binding, turn) {
  const prior = Math.max(0, Number(binding?.inbound?.clock || 0), Number(binding?.lastInjectedTurn || 0),
    ...Object.values(binding?.injectedAt || {}).map(value => Number(value) || 0))
  return Math.max(Number(turn) || 0, prior + 1)
}

export function advanceMemoryClock(sessionId, clock) {
  const binding = getSessionBinding(sessionId)
  if (binding) setSessionBinding(sessionId, { inbound: { ...journal(binding), clock } })
}

export function inboundProtocolFromResult(event, toolName) {
  const message = event?.data?.message
  if (message?.isError || message?.role !== 'tool') return null
  // Metadata belongs to the producing tool, unlike a JSON snippet quoted in a log.
  const declared = event.data?.meta?.memoryInbound
  if (declared !== undefined) return normalizeInboundBatch(declared)
  const allowed = Array.isArray(getSettings().inboundToolNames) ? getSettings().inboundToolNames : []
  if (!toolName || !allowed.includes(toolName)) return null
  const text = (message.content || []).filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
  if (!text || Buffer.byteLength(text, 'utf8') > MAX_PENDING_BYTES) return null
  let value
  try { value = JSON.parse(text) } catch { return null }
  // Never search inside arbitrary logs/code fences or guess that sleep text is speech.
  return value?.type === INBOUND_TYPE ? normalizeInboundBatch(value) : null
}

export function observeInboundEvent(ctx, session, event) {
  const id = session?.header?.id
  if (!id || session.header.origin === 'subagent') return
  if (getSessionBinding(id)) {
    sessions.set(id, session)
    while (sessions.size > 256) sessions.delete(sessions.keys().next().value)
  }
  if (event?.type === 'tool/call') {
    const map = calls.get(id) || new Map()
    map.set(event.data.callId, event.data.name)
    if (map.size > 128) map.delete(map.keys().next().value)
    calls.set(id, map)
  } else if (event?.type === 'tool/result') {
    const callId = event.data?.message?.toolCallId || event.data?.message?.source?.callId
    const name = calls.get(id)?.get(callId)
    try {
      const batch = inboundProtocolFromResult(event, name)
      if (batch) ingestInboundBatch({ sessionId: id, batch, session, ctx })
      else if (getSessionBinding(id) && (getSettings().inboundToolNames || []).includes(name)) {
        setSessionBinding(id, { lastInboundOutcome: {
          reason: event.data?.message?.isError ? 'tool-error' : 'unstructured-tool-result',
          at: new Date().toISOString(), count: 0, injectedCount: 0,
        } })
      }
    } finally { calls.get(id)?.delete(callId) }
  } else if (event?.type === 'user/message' && event.data?.source?.kind === 'user') {
    const binding = getSessionBinding(id)
    if (!binding || !event.data.id) return
    const message = nativeInboundMessage(event.data)
    if (!message) { noteNativeUserMessages(id, [event.data], { admitted: true }); return }
    ingestInboundBatch({ sessionId: id, session, ctx, batch: {
      type: INBOUND_TYPE, version: 1, producer: 'host.user', batchId: `user:${event.data.id}`,
      messages: [message],
    }, mediaEventKey: event.seq !== undefined ? `seq:${event.seq}` : `id:${event.data.id}` })
    noteNativeUserMessages(id, [event.data], { admitted: true })
  } else if (event?.type === 'turn/end') {
    calls.delete(id)
  }
}

/**
 * 记忆/注入关闭时的结算：宿主原生消息在本会话永远不会被召回，留在 journal 里只会
 * 把 32 条队列撑满，之后每一步、每条消息都报 INBOUND_QUEUE_FULL（而且因为
 * finishInbound 只在注入路径上调用，关闭状态下一页都清不掉）。这里按"已读入 seen"
 * 结算掉它们；外部 producer 的条目保持不动，它们仍要等宿主重试。
 */
export function settleNativeInbound(sessionId, reason = 'disabled') {
  const binding = getSessionBinding(sessionId)
  if (!binding) return 0
  const before = journal(binding)
  const nativeItems = before.pending.filter(item => item.producer === 'host.user')
  if (!nativeItems.length) return 0
  const keys = nativeItems.map(item => item.key)
  setSessionBinding(sessionId, {
    inbound: { ...before, pending: before.pending.filter(item => item.producer !== 'host.user'),
      seen: [...new Set([...before.seen, ...keys])].slice(-MAX_SEEN), retryAt: null },
    lastInboundOutcome: { reason, count: keys.length, injectedCount: 0, at: new Date().toISOString() },
  })
  flushState()
  return keys.length
}

export function releaseInboundSession(sessionId) {
  calls.delete(sessionId)
  sessions.delete(sessionId)
  mediaJobs.delete(sessionId)
}
