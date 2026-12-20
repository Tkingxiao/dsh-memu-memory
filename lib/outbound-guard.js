// 发送前披露守护（Pre-speak Guard）。
//
// 两阶段：
// A. 代码近逐字检查（默认开、零模型）：只对识别出的外发消息工具执行；把待发文本与当前库中
//    被标记为受限（secret / never_say / only_if_asked / 带第三方 context 边界）的记忆，
//    以及证据层原文做归一化 n-gram 覆盖率比对；若当前受众全部被在场/告知账本证明已知，则放行。
// B. 可选模型复核（outboundGuardModelReview='public-only'）：只对公开/不可逆渠道，带缓存、
//    超时与失败策略（公开渠道默认 fail-closed，非公开 fail-open）。
//
// 安全纪律：所有审计/错误只记决策类型、工具名、耗时、命中类型与分数，不记录待发正文或秘密；
// 拒绝理由是一句固定、可行动但不含秘密内容的话。所有异常 fail-open（阶段 B 公开渠道除外）。
// 宿主能力探测：优先 tools/pre-execute（可异步、可模型复核）；没有则退回 ctx.tools.guard
// （同步代码检查）；再没有则禁用并留诊断，不修改宿主源码。

import crypto from 'node:crypto'
import { getSettings, loadPrivateIndex } from './state.js'
import { isMemoryEligible, peekBinding } from './memory.js'
import { contextVisible } from './context.js'
import { knownTo, presenceAt, scopeOf } from './social-ledger.js'

export const DEFAULT_OUTBOUND_TOOLS = Object.freeze([
  'qq_send', 'qq_send_voice', 'qq_send_image',
  'send_message', 'send_text', 'send_reply', 'reply', 'reply_message',
  'channel_send', 'channel_send_message', 'channel_reply', 'channel_publish',
  'post_message', 'publish_message', 'publish_post', 'post_tweet', 'tweet',
  'send_email', 'email_send', 'send_mail',
])

const OUTBOUND_NAME_RE = /(?:^|[_.:-])(?:send|reply|publish|broadcast|email)(?:[_.:-]|$)|(?:send|reply|publish|broadcast)_?message/i
const PUBLIC_NAME_RE = /(?:publish|broadcast|tweet|post_public|send_email|email_send|send_mail|announce)/i
const SKIP_ARG_KEYS = new Set(['action', 'isGroup', 'target', 'messageId', 'reactToId', 'at', 'atAll', 'finish', 'group_id', 'user_id', 'timeout', 'signal'])
const FIXED_REASON = '这条内容涉及受限来源，请换个说法或跳过这一部分。'
const REVIEW_FAIL_REASON = '公开渠道的发送前复核未通过或不可用，本次发送已拦截；请稍后重试或换个说法。'
const MIN_SECRET_CHARS = 16
const MAX_DRAFT_CHARS = 100_000

const stats = {
  checked: 0, allowed: 0, blocked: 0, warnings: 0, errors: 0, timeouts: 0,
  modelReviews: 0, cachedReviews: 0, audienceKnown: 0,
}
const audit = []
const reviewCache = new Map()
const reviewerIds = new WeakMap()
let nextReviewerId = 1
let auditSink = null
let diagnosticSink = null
// 同一 execution 若已穿过 pre-execute（含可选异步模型复核），后面的同步 guard 不再重复判定。
const handledByPreExecute = new WeakSet()

export function setOutboundGuardSinks({ audit: onAudit = null, diagnostic: onDiagnostic = null } = {}) {
  auditSink = typeof onAudit === 'function' ? onAudit : null
  diagnosticSink = typeof onDiagnostic === 'function' ? onDiagnostic : null
}

export function outboundGuardStats() {
  return { ...stats, auditSize: audit.length }
}

export function recentGuardDecisions(limit = 20) {
  const max = Math.max(1, Math.min(100, Number(limit) || 20))
  return audit.slice(-max).map(entry => ({ ...entry }))
}

export function resetOutboundGuardForTests() {
  for (const key of Object.keys(stats)) stats[key] = 0
  audit.length = 0
  reviewCache.clear()
  auditSink = null
  diagnosticSink = null
}

function recordDecision(entry) {
  const row = {
    at: new Date(entry.at || Date.now()).toISOString(),
    toolName: entry.toolName || null,
    scope: entry.scope || null,
    channel: entry.channel || 'unknown',
    decision: entry.decision,
    code: entry.code || null,
    score: Number.isFinite(entry.score) ? Number(entry.score.toFixed(3)) : null,
    durationMs: Number.isFinite(entry.durationMs) ? Math.round(entry.durationMs) : null,
  }
  audit.push(row)
  if (audit.length > 100) audit.splice(0, audit.length - 100)
  try { auditSink?.(row) } catch {}
  try { diagnosticSink?.({ level: row.decision === 'deny' ? 'warn' : 'info', code: row.code || 'OUTBOUND_GUARD_DECISION', message: 'outbound guard decision', detail: row }) } catch {}
}

export function normalizeGuardText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, '')
}

function charNgrams(text, n = 3) {
  const chars = Array.from(text)
  if (!chars.length) return []
  if (chars.length < n) return [text]
  const grams = new Set()
  for (let i = 0; i <= chars.length - n; i += 1) grams.add(chars.slice(i, i + n).join(''))
  return [...grams]
}

// 返回候选草稿对秘密原文的覆盖率：秘密有多少比例的字符 n-gram 出现在草稿里。
export function containmentScore(draftText, secretText, { minSecretChars = MIN_SECRET_CHARS } = {}) {
  const draft = normalizeGuardText(draftText)
  const secret = normalizeGuardText(secretText)
  if (!draft || !secret) return 0
  if (Array.from(secret).length < minSecretChars) return 0
  if (draft.includes(secret)) return 1
  if (Array.from(draft).length < 8) return 0
  const grams = charNgrams(secret, 3)
  if (!grams.length) return 0
  const draftGrams = charNgrams(draft, 3)
  const draftChars = Array.from(draft).length
  let hit = 0
  for (const gram of grams) if (draft.includes(gram)) hit += 1
  // 两个方向取较大：既覆盖"整条秘密被几乎完整复述"，也覆盖"秘密里的一个完整片段被复述"。
  // 分母取较小集合，避免长秘密只泄露前一段时覆盖率被整条长度稀释。
  // 但"草稿覆盖率"这一侧对短回复不成立：8~12 字的日常回复里，常见三字组合几乎必然
  // 出现在某条长记忆里，分母又只有几个 gram，分数会被抬到阈值以上，把正常发言当泄密。
  // 片段复述只在草稿本身足够长（≥24 字）且命中足够多（≥8 个 trigram）时才作数。
  const byDraft = draftChars >= 24 && draftGrams.length >= 8 ? hit / draftGrams.length : 0
  return Math.max(hit / grams.length, byDraft)
}

function collectStrings(value, key = '', out = [], depth = 0) {
  if (out.length >= 64 || depth > 6) return out
  if (typeof value === 'string') {
    if (!SKIP_ARG_KEYS.has(key) && value.trim()) out.push(value)
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, key, out, depth + 1)
    return out
  }
  if (value && typeof value === 'object') {
    for (const [childKey, child] of Object.entries(value)) {
      if (SKIP_ARG_KEYS.has(childKey)) continue
      collectStrings(child, childKey, out, depth + 1)
    }
  }
  return out
}

export function extractDraftTexts(args) {
  const list = collectStrings(args || {})
  return [...new Set(list.map(text => text.slice(0, MAX_DRAFT_CHARS)))].filter(Boolean)
}

export function classifyOutboundTool(toolName, args = {}, settings = {}) {
  const name = String(toolName || '').trim()
  const configured = Array.isArray(settings.outboundGuardTools) ? settings.outboundGuardTools : []
  const recognized = Boolean(name) && (
    DEFAULT_OUTBOUND_TOOLS.includes(name) || configured.includes(name)
    || OUTBOUND_NAME_RE.test(name)
  )
  const publicChannel = PUBLIC_NAME_RE.test(name)
    || args?.public === true || args?.isPublic === true || args?.visibility === 'public'
    || args?.channel === 'public'
  // 群聊不等于公开发布：它有明确的受众边界（群成员）。以前把 isGroup 直接并进
  // public，一方面跳过了下面的「受众已知」放行，另一方面让每次群发都去走公开渠道
  // 的模型复核，正常发言被当成泄密拦掉。群聊单独一档：仍受受众检查，但不做公开复核。
  const groupChannel = !publicChannel
    && (args?.isGroup === true || args?.channel === 'group' || args?.visibility === 'group')
  const texts = extractDraftTexts(args)
  const totalChars = texts.reduce((sum, text) => sum + text.length, 0)
  const warning = !recognized && totalChars >= 400 ? 'unclassified-tool-long-text' : null
  return { toolName: name, recognized, channel: publicChannel ? 'public' : groupChannel ? 'group' : 'non-public', texts, totalChars, warning }
}

function restrictedMemorySources(libraryId, binding) {
  const out = []
  if (!libraryId) return out
  let index
  try { index = loadPrivateIndex(libraryId) } catch { return out }
  for (const [id, entry] of Object.entries(index.entries || {})) {
    if (!entry || entry.hidden === true) continue
    // 受限条目里正好包含 secret / never_say；这里只排除归档、待复核等非活跃状态，
    // 不能用 automatic:true（它会把 secret/never_say 当"不该出现的"而提前滤掉）。
    // 软淡化条目仍可被显式读取，因此仍须受外发守护保护。
    if (!isMemoryEligible(entry, { automatic: false, allowFaded: true })) continue
    const restricted = entry.visibility === 'secret' || entry.disclosure === 'never_say' || entry.disclosure === 'only_if_asked'
      || Boolean(entry.context && (entry.context.knownBy?.length || entry.context.channelId || entry.context.characterId || entry.context.worldId || entry.context.branchId))
    if (!restricted) continue
    if (!contextVisible(entry.context, binding?.memoryContext)) continue
    const text = `${entry.title || ''}\n${entry.content || ''}`
    if (text.trim()) out.push({ kind: 'memory', id, memoryId: id, scope: entry.context || {}, text, createdAt: entry.createdAt || entry.observed_at || null })
  }
  return out
}

async function evidenceSources({ libraryId, binding, now, settings }) {
  // 证据层默认不参与外发拦截：同作用域普通对话正是受众本来就知道并期待发送的内容。
  // 只有显式开启此开关，且记录本身带有受限/隐藏/保密标记时才作为受限来源。
  if (!libraryId || settings.outboundGuardEvidence !== true) return []
  try {
    const evidence = await import('./evidence.js')
    if (typeof evidence.listRecentEvidence !== 'function') return []
    const since = new Date(now - 30 * 86_400_000).toISOString()
    const result = evidence.listRecentEvidence(libraryId, {
      from: since, to: new Date(now).toISOString(), limit: 600, includeHidden: true,
    })
    return (result.items || [])
      .filter(item => item && item.text && (
        item.hidden === true
        || item.visibility === 'secret'
        || item.disclosure === 'never_say'
        || item.disclosure === 'only_if_asked'
        || (Array.isArray(item.taint) && item.taint.some(tag => ['restricted', 'secret', 'private'].includes(tag)))
      ))
      .map(item => ({
        kind: 'evidence', id: item.ev, memoryId: null, scope: item.context || {},
        text: item.text, speakerId: item.speakerId || null, restricted: true,
      }))
  } catch {
    return []
  }
}

function audienceAlreadyKnows({ libraryId, source, binding, now, socialApi }) {
  if (!libraryId || !binding?.memoryContext) return false
  const scope = scopeOf(binding.memoryContext)
  let present
  try { present = socialApi.presenceAt(libraryId, scope, now) } catch { return false }
  const actors = Array.isArray(present?.actors) ? present.actors.filter(Boolean) : []
  if (!actors.length) return false
  if (!source.memoryId) return false
  let known
  let knownNow
  try {
    // 「起始在场者」= 记忆形成时刻的在场者，而不是事后才进房间的人。
    known = socialApi.knownTo(libraryId, source.memoryId, scope, { at: source.createdAt || now })
    knownNow = source.createdAt ? socialApi.knownTo(libraryId, source.memoryId, scope, { at: now }) : known
  } catch { return false }
  if (!source.createdAt && !(known?.fromDisclosure?.length)) return false
  const holders = new Set([...(known?.fromPresence || []), ...(knownNow?.fromDisclosure || []), ...(source.scope?.knownBy || [])])
  return actors.every(actor => holders.has(actor))
}

function cacheKey(draft, toolName, contextKey = '') {
  return crypto.createHash('sha256').update(String(toolName || '')).update('\0').update(draft).update('\0').update(contextKey).digest('hex')
}

async function runModelReview({ draft, toolName, binding, reviewer, libraryId = null, channel = null, timeoutMs = 8000 }) {
  let reviewerId = reviewerIds.get(reviewer)
  if (!reviewerId) { reviewerId = nextReviewerId++; reviewerIds.set(reviewer, reviewerId) }
  const contextKey = JSON.stringify([libraryId, channel, binding?.libraryId || null, binding?.memoryContext || null])
  const key = `${reviewerId}:${cacheKey(draft, toolName, contextKey)}`
  const cached = reviewCache.get(key)
  if (cached && cached.expiresAt > Date.now()) {
    stats.cachedReviews += 1
    return cached.value
  }
  stats.modelReviews += 1
  let timer = null
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('review timeout'), { code: 'TIMEOUT' })), Math.max(100, Number(timeoutMs) || 8000))
    })
    const value = await Promise.race([
      Promise.resolve().then(() => reviewer({ draft, toolName, context: { characterId: binding?.memoryContext?.characterId || null, channelId: binding?.memoryContext?.channelId || null } })),
      timeout,
    ])
    const decision = value?.decision || value
    const result = { decision: ['allow', 'revise', 'withhold'].includes(decision) ? decision : 'withhold', reason: value?.reason ? String(value.reason).slice(0, 200) : null }
    reviewCache.set(key, { value: result, expiresAt: Date.now() + 5 * 60_000 })
    if (reviewCache.size > 64) reviewCache.delete(reviewCache.keys().next().value)
    return result
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * 执行一次发送前检查。返回 {decision:'allow'|'deny', reason?, code?, channel, score, warning?}
 * 本函数不会抛出：内部异常一律转成 allow + code OUTBOUND_GUARD_ERROR（fail-open）。
 */
export async function checkOutbound({
  toolName, args = {}, binding = null, libraryId = null, settings = getSettings(), now = Date.now(),
  sources = null, reviewer = null, socialApi = null, reviewTimeoutMs = 8000,
} = {}) {
  const started = Date.now()
  const classification = classifyOutboundTool(toolName, args, settings)
  const base = { channel: classification.channel, recognized: classification.recognized }
  if (settings.outboundGuardEnabled === false || !classification.recognized) {
    if (classification.warning) {
      stats.warnings += 1
      const warning = { ...base, decision: 'allow', code: 'OUTBOUND_TOOL_UNCLASSIFIED_LONG_TEXT', warning: classification.warning, score: null, durationMs: Date.now() - started }
      recordDecision(warning)
      return warning
    }
    return { ...base, decision: 'allow', code: 'NOT_OUTBOUND', score: null }
  }
  stats.checked += 1
  try {
    const drafts = classification.texts
    if (!drafts.length) {
      const result = { ...base, decision: 'allow', code: 'NO_DRAFT_TEXT', score: 0, durationMs: Date.now() - started }
      stats.allowed += 1
      recordDecision(result)
      return result
    }
    const threshold = Math.max(0.2, Math.min(1, Number(settings.outboundGuardThreshold ?? 0.72)))
    let allSources = sources
    if (!allSources) {
      allSources = [...restrictedMemorySources(libraryId, binding), ...(await evidenceSources({ libraryId, binding, now, settings }))]
    }
    const ledger = socialApi || { presenceAt, knownTo }
    let best = { score: 0, source: null }
    if (settings.outboundGuardCodeGuard !== false) {
      for (const source of allSources) {
        if (!source?.text) continue
        if (classification.channel !== 'public' && audienceAlreadyKnows({ libraryId, source, binding, now, socialApi: ledger })) {
          stats.audienceKnown += 1
          continue
        }
        for (const draft of drafts) {
          const score = containmentScore(draft, source.text)
          if (score > best.score) best = { score, source }
        }
      }
      if (best.score >= threshold) {
        const result = { ...base, decision: 'deny', code: 'OUTBOUND_RESTRICTED_SOURCE', reason: FIXED_REASON,
          score: best.score, sourceKind: best.source.kind, durationMs: Date.now() - started }
        stats.blocked += 1
        recordDecision(result)
        return result
      }
    }
    // 阶段 B：模型复核只对公开/不可逆渠道。
    if (settings.outboundGuardModelReview === 'public-only' && classification.channel === 'public') {
      if (typeof reviewer !== 'function') {
        const failClosed = settings.outboundGuardPublicFailClosed !== false
        const result = { ...base, decision: failClosed ? 'deny' : 'allow', code: 'OUTBOUND_REVIEW_UNAVAILABLE',
          reason: failClosed ? REVIEW_FAIL_REASON : undefined, score: best.score, durationMs: Date.now() - started }
        if (failClosed) stats.blocked += 1
        else stats.allowed += 1
        recordDecision(result)
        return result
      }
      const reviews = []
      try {
        for (const draft of drafts) reviews.push(await runModelReview({ draft, toolName: classification.toolName, binding, libraryId, channel: classification.channel, reviewer, timeoutMs: reviewTimeoutMs }))
      } catch (error) {
        stats.errors += 1
        if (error?.code === 'TIMEOUT') stats.timeouts += 1
        const failClosed = settings.outboundGuardPublicFailClosed !== false
        const result = { ...base, decision: failClosed ? 'deny' : 'allow', code: 'OUTBOUND_REVIEW_FAILED',
          reason: failClosed ? REVIEW_FAIL_REASON : undefined, score: best.score, durationMs: Date.now() - started }
        if (failClosed) stats.blocked += 1
        else stats.allowed += 1
        recordDecision(result)
        return result
      }
      const verdict = reviews.find(item => item.decision !== 'allow')
      if (verdict) {
        const result = { ...base, decision: 'deny', code: verdict.decision === 'revise' ? 'OUTBOUND_REVIEW_REVISE' : 'OUTBOUND_REVIEW_WITHHOLD',
          reason: FIXED_REASON, score: best.score, durationMs: Date.now() - started }
        stats.blocked += 1
        recordDecision(result)
        return result
      }
    }
    const result = { ...base, decision: 'allow', code: 'ALLOWED', score: best.score, durationMs: Date.now() - started }
    stats.allowed += 1
    recordDecision(result)
    return result
  } catch (error) {
    stats.errors += 1
    if (error?.code === 'TIMEOUT') stats.timeouts += 1
    const result = { ...base, decision: 'allow', code: 'OUTBOUND_GUARD_ERROR', warning: String(error?.message || error).slice(0, 160), score: null, durationMs: Date.now() - started }
    recordDecision(result)
    return result
  }
}

export async function checkOutboundForExecution(exec, { settings = getSettings(), now = Date.now(), ...rest } = {}) {
  const toolName = exec?.name || exec?.definition?.name
  const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
  const agent = exec?.agent
  const sessionId = agent?.session?.header?.id || null
  let binding = null
  try { binding = peekBinding({ agent }) } catch {}
  return checkOutbound({ toolName, args, binding, libraryId: binding?.libraryId || null, settings, now, ...rest })
}

export function outboundGuardSurface(ctx) {
  // Cordis 的 ctx.on 是通用能力，不能证明宿主实现了 tools/pre-execute。
  // 有 tools.guard 时以它为可靠主面（同步、单调）；pre-execute 仍会并行注册用于异步复核。
  if (ctx?.tools && typeof ctx.tools.guard === 'function') return 'guard'
  if (ctx && typeof ctx.on === 'function') return 'pre-execute'
  return 'none'
}

/**
 * 注册到宿主公开钩子。返回 disposer（附 .surface 与 .available）。
 * 缺少能力时不抛错、不阻断聊天：禁用守护并返回原因供诊断页记录。
 */
export function registerOutboundGuard(ctx, { now = () => Date.now(), reviewer = null } = {}) {
  const canPreExecute = Boolean(ctx && typeof ctx.on === 'function')
  const canGuard = Boolean(ctx?.tools && typeof ctx.tools.guard === 'function')
  if (!canPreExecute && !canGuard) {
    try { ctx?.logger?.warn?.('dsh-memu-memory: outbound guard disabled — host exposes neither tools/pre-execute nor tools.guard') } catch {}
    const unavailable = () => {}
    unavailable.surface = 'none'
    unavailable.available = false
    unavailable.surfaces = []
    return unavailable
  }
  const disposers = []
  const surfaces = []
  let warned = false
  let syncCoverageWarned = false
  if (canPreExecute) {
    try {
      const dispose = ctx.on('tools/pre-execute', async (exec, next) => {
      let gate
      try { gate = await next() } catch (error) { return { kind: 'deny', reason: String(error?.message || error) } }
      if (gate && gate.kind !== 'allow') return gate
      try { if (exec && typeof exec === 'object') handledByPreExecute.add(exec) } catch {}
      try {
        const settings = getSettings()
        const result = await checkOutboundForExecution(exec, { settings, now: now(), reviewer })
        if (result.decision === 'deny') return { kind: 'deny', reason: result.reason || FIXED_REASON, info: { code: result.code || 'OUTBOUND_RESTRICTED_SOURCE' } }
        if (result.warning && !warned) {
          warned = true
          try { ctx.logger?.warn?.(`dsh-memu-memory: outbound guard warning: ${result.warning}`) } catch {}
        }
      } catch (error) {
        // checkOutbound 本身不抛；这里再兜一层，永远不阻断宿主聊天。
        try { ctx.logger?.warn?.(`dsh-memu-memory: outbound guard failed open: ${error?.message || error}`) } catch {}
      }
      return gate
      })
      if (typeof dispose === 'function') disposers.push(dispose)
      surfaces.push('pre-execute')
    } catch (error) {
      try { ctx.logger?.warn?.(`dsh-memu-memory: tools/pre-execute registration unavailable: ${error?.message || error}`) } catch {}
    }
  }
  if (canGuard) {
    try {
      const dispose = ctx.tools.guard((execution) => {
      if (execution && handledByPreExecute.has(execution)) return undefined
      try {
        const settings = getSettings()
        const classification = classifyOutboundTool(execution?.name, execution?.arguments || {}, settings)
        if (settings.outboundGuardEnabled === false || settings.outboundGuardCodeGuard === false || !classification.recognized) return undefined
        // 这条同步路径只能做「受限来源代码比对」：它是同步回调，等不了证据源与模型
        // 复核。启用了那两项时要说明覆盖面，否则用户会以为守护是全量的。
        if (!syncCoverageWarned && (settings.outboundGuardEvidence === true || settings.outboundGuardModelReview === 'public-only')) {
          syncCoverageWarned = true
          try {
            ctx.logger?.warn?.('dsh-memu-memory: outbound guard sync path covers restricted sources only; evidence and model review need tools/pre-execute')
          } catch {}
        }
        const agent = execution?.agent
        let binding = null
        try { binding = peekBinding({ agent }) } catch {}
        const libraryId = binding?.libraryId || null
        const sources = restrictedMemorySources(libraryId, binding)
        const threshold = Math.max(0.2, Math.min(1, Number(settings.outboundGuardThreshold ?? 0.72)))
        let compared = false
        for (const source of sources) {
          if (classification.channel !== 'public' && audienceAlreadyKnows({ libraryId, source, binding, now: now(), socialApi: { presenceAt, knownTo } })) continue
          for (const draft of classification.texts) {
            compared = true
            const score = containmentScore(draft, source.text)
            if (score >= threshold) {
              stats.checked += 1; stats.blocked += 1
              recordDecision({ toolName: execution?.name, channel: classification.channel, decision: 'deny', code: 'OUTBOUND_RESTRICTED_SOURCE', score, durationMs: 0 })
              return FIXED_REASON
            }
          }
        }
        // 放行也要计数：只记拦截会让 stats.checked/allowed 与 pre-execute 路径对不上。
        if (compared) { stats.checked += 1; stats.allowed += 1 }
      } catch (error) {
        try { ctx.logger?.warn?.(`dsh-memu-memory: outbound guard failed open: ${error?.message || error}`) } catch {}
      }
      return undefined
      })
      if (typeof dispose === 'function') disposers.push(dispose)
      surfaces.push('guard')
    } catch (error) {
      try { ctx.logger?.warn?.(`dsh-memu-memory: tools.guard registration unavailable: ${error?.message || error}`) } catch {}
    }
  }
  if (!surfaces.length) {
  try { ctx?.logger?.warn?.('dsh-memu-memory: outbound guard disabled — host exposes neither tools/pre-execute nor tools.guard') } catch {}
  const unavailable = () => {}
  unavailable.surface = 'none'
  unavailable.available = false
  unavailable.surfaces = []
  return unavailable
  }
  const wrapped = () => { for (const dispose of disposers) { try { dispose?.() } catch {} } }
  wrapped.surface = surfaces.includes('guard') ? 'guard' : 'pre-execute'
  wrapped.available = true
  wrapped.surfaces = surfaces
  return wrapped
}
