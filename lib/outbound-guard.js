// 发送前披露守护（Pre-speak Guard）。
//
// 代码近逐字检查（默认开、零模型）：只对识别出的外发消息工具执行；把待发文本与当前库中
// 被标记为受限（secret / never_say / only_if_asked / 带第三方 context 边界）的记忆，
// 以及证据层原文做归一化 n-gram 覆盖率比对；若当前受众全部被在场/告知账本证明已知，则放行。
//
// 安全纪律：所有审计/错误只记决策类型、工具名、耗时、命中类型与分数，不记录待发正文或秘密；
// 拒绝理由是一句固定、可行动但不含秘密内容的话。所有异常 fail-open。
// 宿主能力探测：优先 tools/pre-execute（可异步读取证据源）；没有则退回 ctx.tools.guard
// （同步代码检查）；再没有则禁用并留诊断，不修改宿主源码。
import { getSettings, loadPrivateIndex, loadGlobalIndex, effectiveScope } from './state.js'
import { peekBinding, memorySourcesFor, domainOf } from './memory.js'
import { knownTo, presenceAt, scopeOf } from './social-ledger.js'
import { redactSecrets } from './paths.js'
import { contextVisible, effectiveEntryContext } from './context.js'
import { hasPreExecuteGuard, hasToolGuard, registerPreExecuteGuard, registerToolGuard } from './host/tool-guards.js'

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
const MIN_SECRET_CHARS = 16
const MAX_DRAFT_CHARS = 100_000

const stats = {
  checked: 0, allowed: 0, blocked: 0, warnings: 0, errors: 0, timeouts: 0,
  audienceKnown: 0,
}
const audit = []
let auditSink = null
let diagnosticSink = null
// 同一 execution 若已穿过 pre-execute，后面的同步 guard 不再重复判定。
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
  const draftGramSet = new Set(draftGrams)
  let hit = 0
  for (const gram of grams) if (draftGramSet.has(gram)) hit += 1
  // 两个方向取较大：既覆盖"整条秘密被几乎完整复述"，也覆盖"秘密里的一个完整片段被复述"。
  // 分母取较小集合，避免长秘密只泄露前一段时覆盖率被整条长度稀释。
  // 但"草稿覆盖率"这一侧对短回复不成立：重复叠字会把去重后的 3-gram 分母压到个位数，
  // 必须要求草稿本身有足够多不同 trigram（>=22）才启用片段复述判定。
  const byDraft = draftGrams.length >= 22 ? hit / draftGrams.length : 0
  const ratio = Math.max(hit / grams.length, byDraft)
  // 片段直出兜底：从受限长文中截取 16+ 归一化字连续片段嵌入长寒暄，双向覆盖率都会被稀释到
  // 阈值以下；但 16 字逐字重合已超出日常偶合长度，单独作为命中信号（9 字日常短回复不受影响）。
  if (ratio < 0.78 && hasVerbatimFragment(draft, secret, MIN_SECRET_CHARS)) return 0.78
  return ratio
}

function hasVerbatimFragment(draft, secret, minChars = MIN_SECRET_CHARS) {
  const a = Array.from(draft)
  const b = Array.from(secret)
  if (a.length < minChars || b.length < minChars) return false
  const grams = new Set()
  const limit = Math.min(b.length - minChars, 6000)
  for (let i = 0; i <= limit; i += 1) grams.add(b.slice(i, i + minChars).join(''))
  for (let i = 0; i <= a.length - minChars; i += 1) if (grams.has(a.slice(i, i + minChars).join(''))) return true
  return false
}

const PRIMARY_TEXT_KEYS = new Set(['text', 'message', 'content', 'body', 'markdown', 'caption'])

function collectStrings(value, key = '', out = [], depth = 0) {
  if (out.length >= 512 || depth > 6) return out
  if (typeof value === 'string') {
    if (!SKIP_ARG_KEYS.has(key) && value.trim()) out.push(value)
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, key, out, depth + 1)
    return out
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
    entries.sort(([a], [b]) => Number(PRIMARY_TEXT_KEYS.has(b)) - Number(PRIMARY_TEXT_KEYS.has(a)))
    for (const [childKey, child] of entries) {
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
  const hasGroupTarget = (value) => (typeof value === 'string' && value.trim().length > 0) || (typeof value === 'number' && Number.isFinite(value))
  const groupChannel = !publicChannel
    && (args?.isGroup === true || args?.channel === 'group' || args?.visibility === 'group'
      || hasGroupTarget(args?.group_id) || hasGroupTarget(args?.groupId))
  const texts = extractDraftTexts(args)
  const totalChars = texts.reduce((sum, text) => sum + text.length, 0)
  const warning = !recognized && totalChars >= 400 ? 'unclassified-tool-long-text' : null
  return { toolName: name, recognized, channel: publicChannel ? 'public' : groupChannel ? 'group' : 'non-public', texts, totalChars, warning }
}

function restrictedMemorySources(libraryId, binding) {
  const out = []
  const collect = (entries, ownerLibraryId) => {
    for (const [id, entry] of Object.entries(entries || {})) {
      if (!entry || entry.hidden === true) continue
      // 覆盖显式召回可达的历史/软淡化/过期旧秘密（allowHistorical 不再限于 active），
      // 但不把尚未裁决的 pending_review 或用户归档条目当秘密源。
      if (['pending_review', 'archived', 'suppressed', 'rejected'].includes(entry.status || 'active')) continue
      const entryScope = effectiveEntryContext(entry)
      const restricted = entry.visibility === 'secret' || entry.disclosure === 'never_say' || entry.disclosure === 'only_if_asked'
        || Boolean(entryScope && (entryScope.knownBy?.length || entryScope.channelId || entryScope.characterId || entryScope.worldId || entryScope.branchId))
      if (!restricted) continue
      // 跨 context 的受限秘密同样纳入外发检查：模型读到别的频道的秘密后在别处外发，
      // 不能因 entry.context 与当前频道不同就被 continue 放行。
      const text = `${entry.title || ''}\n${entry.content || ''}`
      if (text.trim()) out.push({
        kind: 'memory', id, memoryId: id, ownerLibraryId: ownerLibraryId || null, scope: entryScope || {},
        text, createdAt: entry.createdAt || entry.observed_at || null,
        secret: entry.visibility === 'secret', neverSay: entry.disclosure === 'never_say',
      })
    }
  }
  if (binding?.libraryId && !libraryId) libraryId = binding.libraryId
  const privateIds = new Set()
  if (libraryId) privateIds.add(libraryId)
  if (binding) {
    try {
      for (const source of memorySourcesFor(binding, domainOf(binding))) {
        if (source?.libraryId) privateIds.add(source.libraryId)
      }
    } catch {}
  }
  for (const id of privateIds) {
    try { collect(loadPrivateIndex(id).entries, id) } catch {}
  }
  if (!binding || effectiveScope(binding).useGlobal !== false) {
    try { collect(loadGlobalIndex().entries, null) } catch {}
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
      .filter(item => item && item.text && contextVisible(item.context, binding?.memoryContext) && (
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

const EXPLICIT_TARGET_KEYS = [
  'target', 'to', 'recipient', 'recipients', 'user_id', 'userId',
  'channel_id', 'channelId', 'chat_id', 'chatId', 'peer', 'peerId', 'room', 'roomId',
]

function normalizeAudienceToken(value) {
  return String(value ?? '').trim().toLowerCase()
}

function addAudienceAliases(set, raw) {
  const token = normalizeAudienceToken(raw)
  if (!token) return
  set.add(token)
  const colonIdx = token.indexOf(':')
  if (colonIdx > 0 && colonIdx < token.length - 1) {
    set.add(token.slice(colonIdx + 1))
  }
}

function outboundTargetMatchesSession(args, binding, actors) {
  if (!args || typeof args !== 'object') return true
  const specified = []
  for (const key of EXPLICIT_TARGET_KEYS) {
    const val = args[key]
    if (typeof val === 'string' && val.trim()) specified.push(val.trim())
    else if (typeof val === 'number' && Number.isFinite(val)) specified.push(String(val))
    else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim()) specified.push(item.trim())
        else if (typeof item === 'number' && Number.isFinite(item)) specified.push(String(item))
      }
    }
  }
  if (!specified.length) return true
  const allowed = new Set()
  const ctx = binding?.memoryContext || {}
  addAudienceAliases(allowed, ctx.channelId)
  addAudienceAliases(allowed, ctx.characterId)
  addAudienceAliases(allowed, ctx.speakerId)
  for (const actor of actors || []) addAudienceAliases(allowed, actor)
  if (!allowed.size) return false
  return specified.every((target) => {
    const norm = normalizeAudienceToken(target)
    if (allowed.has(norm)) return true
    const idx = norm.indexOf(':')
    if (idx > 0 && idx < norm.length - 1 && allowed.has(norm.slice(idx + 1))) return true
    return false
  })
}

function audienceAlreadyKnows({ libraryId, source, binding, args = null, now, socialApi, channel = 'non-public' }) {
  // 只证明「当前私聊对象已知」：群发（group）与公开发布（public）不凭本会话在场记录放行。
  if (channel !== 'non-public') return false
  if (!libraryId || !binding?.memoryContext) return false
  const scope = scopeOf(binding.memoryContext)
  let present
  try { present = socialApi.presenceAt(libraryId, scope, now) } catch { return false }
  const actors = Array.isArray(present?.actors) ? present.actors.filter(Boolean) : []
  if (!actors.length) return false
  if (!outboundTargetMatchesSession(args, binding, actors)) return false
  if (!source.memoryId) return false
  let known
  let knownNow
  try {
    // 「起始在场者」= 记忆形成时刻的在场者，而不是事后才进房间的人。
    known = socialApi.knownTo(libraryId, source.memoryId, scope, { at: source.createdAt || now })
    knownNow = source.createdAt ? socialApi.knownTo(libraryId, source.memoryId, scope, { at: now }) : known
  } catch { return false }
  if (!source.createdAt && !(known?.fromDisclosure?.length)) return false
  if (source.secret || source.neverSay) {
    // secret/never_say 不能只凭「90 天内出现过/在场」放行，必须有明确告知记录（或显式 knownBy）；
    // 群发与公开渠道已在上方拦截，不会把私聊知情误用到群。
    const disclosed = new Set([...(known?.fromDisclosure || []), ...(knownNow?.fromDisclosure || []), ...(source.scope?.knownBy || [])])
    return actors.every(actor => disclosed.has(actor))
  }
  const holders = new Set([...(known?.fromPresence || []), ...(knownNow?.fromDisclosure || []), ...(source.scope?.knownBy || [])])
  return actors.every(actor => holders.has(actor))
}

/**
 * 执行一次发送前检查。返回 {decision:'allow'|'deny', reason?, code?, channel, score, warning?}
 * 本函数不会抛出：内部异常一律转成 allow + code OUTBOUND_GUARD_ERROR（fail-open）。
 */
export async function checkOutbound({
  toolName, args = {}, binding = null, libraryId = null, settings = getSettings(), now = Date.now(),
  sources = null, socialApi = null,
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
        if (audienceAlreadyKnows({ libraryId: source.ownerLibraryId ?? libraryId, source, binding, args, now, socialApi: ledger, channel: classification.channel })) {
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
    const result = { ...base, decision: 'allow', code: 'ALLOWED', score: best.score, durationMs: Date.now() - started }
    stats.allowed += 1
    recordDecision(result)
    return result
  } catch (error) {
    stats.errors += 1
    if (error?.code === 'TIMEOUT') stats.timeouts += 1
    const result = { ...base, decision: 'allow', code: 'OUTBOUND_GUARD_ERROR', warning: redactSecrets(String(error?.message || error)).slice(0, 160), score: null, durationMs: Date.now() - started }
    recordDecision(result)
    return result
  }
}

export async function checkOutboundForExecution(exec, { settings = getSettings(), now = Date.now(), ...rest } = {}) {
  const toolName = exec?.name || exec?.definition?.name
  let args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
  if (typeof exec?.arguments === 'string' && exec.arguments.trim()) {
    try { const parsed = JSON.parse(exec.arguments); if (parsed && typeof parsed === 'object') args = parsed } catch {}
  }
  const agent = exec?.agent
  const sessionId = agent?.session?.header?.id || null
  let binding = null
  try { binding = peekBinding({ agent }) } catch {}
  return checkOutbound({ toolName, args, binding, libraryId: binding?.libraryId || null, settings, now, ...rest })
}

export function outboundGuardSurface(ctx) {
  // Cordis 的 ctx.on 是通用能力，不能证明宿主实现了 tools/pre-execute。
  // 有 tools.guard 时以它为可靠主面（同步、单调）；pre-execute 仍会并行注册用于异步复核。
  if (hasToolGuard(ctx)) return 'guard'
  if (hasPreExecuteGuard(ctx)) return 'pre-execute'
  return 'none'
}

/**
 * 注册到宿主公开钩子。返回 disposer（附 .surface 与 .available）。
 * 缺少能力时不抛错、不阻断聊天：禁用守护并返回原因供诊断页记录。
 */
export function registerOutboundGuard(ctx, { now = () => Date.now() } = {}) {
  const canPreExecute = hasPreExecuteGuard(ctx)
  const canGuard = hasToolGuard(ctx)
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
      const dispose = registerPreExecuteGuard(ctx, async (exec, next) => {
      // 下游 next() 自身异常交回宿主 waterfall 处理（不改写为 deny，也不把原始错误透给模型）；
      // 只有本插件自己的检查失败才 fail-open 放行。
      const gate = await next()
      if (gate && gate.kind !== 'allow') return gate
      try { if (exec && typeof exec === 'object') handledByPreExecute.add(exec) } catch {}
      try {
        const settings = getSettings()
        const result = await checkOutboundForExecution(exec, { settings, now: now() })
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
      const dispose = registerToolGuard(ctx, (execution) => {
      if (execution && handledByPreExecute.has(execution)) return undefined
      try {
        const settings = getSettings()
        const classification = classifyOutboundTool(execution?.name, execution?.arguments || {}, settings)
        if (settings.outboundGuardEnabled === false || settings.outboundGuardCodeGuard === false || !classification.recognized) return undefined
        // 这条同步路径只能做「受限来源代码比对」：它是同步回调，等不了异步证据源。
        if (!syncCoverageWarned && settings.outboundGuardEvidence === true) {
          syncCoverageWarned = true
          try {
            ctx.logger?.warn?.('dsh-memu-memory: outbound guard sync path covers restricted sources only; evidence checks need tools/pre-execute')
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
          if (audienceAlreadyKnows({ libraryId: source.ownerLibraryId ?? libraryId, source, binding, args: execution?.arguments || null, now: now(), socialApi: { presenceAt, knownTo }, channel: classification.channel })) continue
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
