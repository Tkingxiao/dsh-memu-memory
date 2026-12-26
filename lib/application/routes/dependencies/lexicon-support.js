import { getLibrary, getSessionBinding } from '../../../state.js'
import { normalizeMemoryContext, contextVisible } from '../../../context.js'
import { graphDomain } from '../../../graph.js'
import { GLOBAL_LEXICON_ID } from '../../../lexicon.js'
import { requireSessionId, rpcErrorMessage } from './shared.js'

// 词典核心（lib/lexicon.js）按需加载：只有词典/导入相关路由需要完整实现，
// 路由注册与其余方法不必为它付加载成本。
let lexiconModulePromise = null
function lexiconApi() {
  if (!lexiconModulePromise) {
    lexiconModulePromise = import('../../../lexicon.js').catch((error) => {
      lexiconModulePromise = null
      throw error
    })
  }
  return lexiconModulePromise
}

// 词典 RPC 的库映射（§4.1）：显式 libraryId 必须是已存在的库——不信任客户端任意
// id——否则回落到会话绑定，与 case 'listReviews' 的入口模式一致。
function lexiconTermVisibleToSession(entry, binding) {
  if (!binding) return true
  const memoryContext = normalizeMemoryContext(binding.memoryContext)
  return contextVisible(entry?.context, memoryContext) && contextVisible({ knownBy: entry?.knownBy }, memoryContext)
}

function lexiconLibraryId(payload) {
  const id = String(payload?.libraryId || '').trim()
  if (id === GLOBAL_LEXICON_ID) return GLOBAL_LEXICON_ID
  if (id) {
    if (!getLibrary(id)) throw new Error('library not found')
    if (payload?.sessionId !== undefined) {
      const sessionId = requireSessionId(payload)
      const binding = getSessionBinding(sessionId)
      if (binding?.libraryId !== id) throw new Error('session is not authorized for this memory library')
    }
    return id
  }
  const binding = getSessionBinding(requireSessionId(payload))
  if (!binding?.libraryId || !getLibrary(binding.libraryId)) throw new Error('session is not bound to a memory library')
  return binding.libraryId
}

function lexiconTermView(e) {
  return {
    id: e.id,
    term: e.term,
    kind: e.kind || 'term',
    domain: graphDomain(e.domain || (e.libraryId === GLOBAL_LEXICON_ID ? 'unknown' : 'general')),
    meaning: String(e.meaning || '').slice(0, 2000),
    usage: String(e.usage || '').slice(0, 800),
    aliases: Array.isArray(e.aliases) ? e.aliases.slice(0, 20) : [],
    examples: Array.isArray(e.examples) ? e.examples.slice(0, 8) : [],
    context: e.context || {},
    knownBy: Array.isArray(e.knownBy) ? e.knownBy : [],
    visibility: e.visibility || 'shared',
    sensitivity: e.sensitivity || 'normal',
    strength: typeof e.strength === 'number' ? e.strength : null,
    confidence: typeof e.confidence === 'number' ? e.confidence : null,
    status: e.status || 'active',
    source: e.source || 'user',
    evidence: Array.isArray(e.evidence) ? e.evidence.slice(0, 6) : [],
    sourceMemoryId: e.sourceMemoryId || null,
    hitCounts: e.hitCounts && typeof e.hitCounts === 'object' ? e.hitCounts : { candidate: 0, injection: 0, query: 0 },
    lastInjectedAt: e.lastInjectedAt || null,
    createdAt: e.createdAt || null,
    updatedAt: e.updatedAt || null,
    reviewedAt: e.reviewedAt || null,
    reviewedBy: e.reviewedBy || null,
  }
}

// 词典列表的筛选 / 计数 / 排序 / 分页：单库与「全部词典」聚合共用同一把尺，避免两套
// 口径漂移。rows 必须已收窄到公开两态（active/archived）；每条带 id/status，聚合路径
// 另带 libraryId/libraryName。页签计数在 kind/搜索/状态筛选之前算好，标签数字不随筛选跳动。
function lexiconFilterPage(rows, payload) {
  const requestedStatus = String(payload?.status || '').trim()
  if (requestedStatus && !LEXICON_PUBLIC_STATUSES.includes(requestedStatus)) {
    throw new Error(`unknown lexicon status: ${requestedStatus}; expected active or archived`)
  }
  const includeArchived = payload?.includeArchived === true
  const status = requestedStatus || (includeArchived ? '' : 'active')
  const kind = String(payload?.kind || '')
  const sensitivity = String(payload?.sensitivity || '')
  const q = String(payload?.q || '').trim().toLowerCase()
  const domain = graphDomain(payload?.domain)
  const entryDomain = e => graphDomain(e.domain || (e.libraryId === GLOBAL_LEXICON_ID ? 'unknown' : 'general'))
  const domains = [...new Set(rows.map(entryDomain))].sort()
  const domainCounts = Object.fromEntries(domains.map(name => [name, 0]))
  const statusCounts = { active: 0, archived: 0 }
  for (const e of rows) statusCounts[e.status] += 1
  const selected = rows
    .filter((e) => !status || e.status === status)
    .filter((e) => !sensitivity || e.sensitivity === sensitivity)
    .filter((e) => !q || [e.term, e.meaning, e.usage, ...(Array.isArray(e.aliases) ? e.aliases : [])].join('\n').toLowerCase().includes(q))
  for (const e of selected) if (!kind || e.kind === kind) domainCounts[entryDomain(e)]++
  // 总览计数行只跟随 kind 以外的过滤：kind 标签上的数字才是"点了会变"的实时数。
  const counts = { slang: 0, meme: 0, trigger: 0, term: 0 }
  for (const e of selected) if ((!domain || entryDomain(e) === domain) && counts[e.kind] !== undefined) counts[e.kind] += 1
  // updatedAt 倒序；同一时间戳按 id 兜底——分页与多端渲染的顺序必须可复现。
  const filtered = selected.filter((e) => (!kind || e.kind === kind) && (!domain || entryDomain(e) === domain))
    .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''))
      || String(a.id).localeCompare(String(b.id)))
  const pageSize = Math.max(1, Math.min(200, Number(payload?.pageSize) || 50))
  const total = filtered.length
  const pages = Math.max(1, Math.ceil(total / pageSize))
  const page = Math.min(pages, Math.max(1, Number(payload?.page) || 1))
  return { rows: filtered.slice((page - 1) * pageSize, page * pageSize), total, page, pages, pageSize, counts, statusCounts, domain, domains, domainCounts }
}

// 导入合并（§4.4）。冲突判定用核心层自己的 normalizeLexeme（与存储同源，零漂移）：
// 先在本侧把包内词面对到既有词条，active 且 sensitive 的既有词条永不覆盖——跳过并
// 在结果里报告 skipped。导入以用户来源写入，所以其余词条直接应用字段（§2.1 起不再
// 产生 pending revision）；真正需要守的是墓碑：rejected 是内部防重放墓碑，导入既不
// 恢复背包里的 rejected 行，也不复活库里已有的 rejected 词条。legacy pending 按启动
// 迁移的同一口径收口（新提案 → active、敏感 → archived、revision 草稿 → archived）。
const LEXICON_KINDS = ['slang', 'meme', 'trigger', 'term']
// 导入包里可能出现的状态：pending/rejected 是 legacy/墓碑，只用于识别并按下面的口径
// 收口；公开生命周期只有 active / archived。
const LEXICON_STATUSES = ['pending', 'active', 'rejected', 'archived']
const LEXICON_PUBLIC_STATUSES = ['active', 'archived']
// 字段长度策略与 lib/lexicon.js 的直接写入保持一致：
// meaning/usage/aliases/examples 超长一律按核心的 clip 落地，导入分支不再做自己的
// 长度拒绝；唯一例外是 term 本身——term 是唯一键，截断会破坏唯一性，所以超长或
// 规范化后为空的 term 由核心 upsert 抛 typed error（LEXICON_INVALID_TERM），该条
// 进 failed。

async function mergeLexiconImport(libraryId, member) {
  if (!member || typeof member !== 'object' || Array.isArray(member)) throw new Error('lexicon member must be an object')
  if (!Array.isArray(member.terms)) throw new Error('lexicon member has no "terms" array')
  if (member.terms.length > 5000) throw new Error('lexicon member has too many terms')
  const lexicon = await lexiconApi()
  const normalize = typeof lexicon.normalizeLexeme === 'function' ? lexicon.normalizeLexeme : (value) => String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
  const data = lexicon.loadLexicon(libraryId)
  const byKey = new Map()
  for (const [termId, e] of Object.entries(data.terms || {})) {
    for (const key of [...new Set([String(e?.normalizedTerm || ''), ...((Array.isArray(e?.normalizedAliases) ? e.normalizedAliases : []).map((a) => String(a)))])].filter(Boolean)) {
      if (!byKey.has(key)) byKey.set(key, { termId, entry: e })
    }
  }
  // `addedTermIds` is what makes the import reversible: a term created by this package
  // has no memory id to find it by later, and an updated one must not be deleted on
  // revert (it existed before). Only creations are recorded.
  const report = { version: 1, applied: 0, added: 0, updated: 0, revisions: 0, addedTermIds: [], skipped: [], failed: [] }
  for (const raw of member.terms) {
    const label = typeof raw?.term === 'string' ? raw.term : ''
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('term entry must be an object')
      const term = String(raw.term || '').trim()
      const meaning = String(raw.meaning || '').trim()
      if (!term) throw new Error('term is required')
      if (!meaning) throw new Error('meaning is required')
      // 长度不再在本侧拒绝：clip 与 reject 都以核心 upsert 的策略为准（见上方注释）。
      // term 超长/规范化为空由 upsert 抛 LEXICON_INVALID_TERM，整条进 failed。
      const kind = raw.kind == null || raw.kind === '' ? 'term' : String(raw.kind)
      if (!LEXICON_KINDS.includes(kind)) throw new Error(`unknown lexicon kind: ${kind}`)
      const aliases = raw.aliases == null ? undefined : raw.aliases
      const examples = raw.examples == null ? undefined : raw.examples
      const keys = [...new Set([String(raw.normalizedTerm || ''), normalize(term), ...((Array.isArray(raw.aliases) ? raw.aliases : []).map(normalize))])].filter(Boolean)
      const target = keys.map((key) => byKey.get(key)).find(Boolean) || null
      const status = raw.status == null || raw.status === '' ? 'active' : String(raw.status)
      if (!LEXICON_STATUSES.includes(status)) throw new Error(`unknown lexicon status: ${status}`)
      // 墓碑（§2.1）：rejected 是内部防重放墓碑，导入是恢复路径也不能把它洗回生命周期；
      // 库里已有同词墓碑时同样跳过——用户来源的 upsert 会复活它并清掉拒绝指纹。
      if (status === 'rejected') {
        report.skipped.push({ term: label || term, reason: 'rejected terms are internal tombstones and are not restored by import' })
        continue
      }
      const targetStatus = target ? (target.entry?.status || 'active') : null
      if (targetStatus === 'rejected') {
        report.skipped.push({ term: label || term, termId: target.termId, reason: 'a rejected tombstone is never resurrected by import' })
        continue
      }
      if (targetStatus === 'active' && target.entry?.sensitivity === 'sensitive') {
        report.skipped.push({ term: label || term, termId: target.termId, reason: 'an active sensitive term is never overwritten by import' })
        continue
      }
      // legacy pending 与 migrateLegacyLexiconStatuses 同一口径（§2.1）：新提案 → active
      // （敏感 → archived），revision 草稿 → archived。新写只有公开两态。
      const sensitive = raw.sensitivity === 'sensitive' || (kind === 'trigger' && raw.sensitivity !== 'normal')
      const effectiveStatus = status === 'pending' ? (raw.revisionOf || sensitive ? 'archived' : 'active') : status
      // 收口成 archived 的 legacy 行如果撞上同词的 active 正条，user upsert 会把正条改写
      // 并归档（撞线语义）——迁移会保留正条，这里也跳过草稿，不让它覆盖正条。
      if (status === 'pending' && effectiveStatus === 'archived' && targetStatus === 'active') {
        report.skipped.push({ term: label || term, termId: target.termId, reason: 'legacy pending draft skipped: its active target must not be overwritten by import' })
        continue
      }
      const out = await lexicon.upsertLexiconTerm({
        libraryId,
        term,
        kind,
        meaning,
        usage: raw.usage ?? undefined,
        aliases,
        examples,
        context: raw.context ?? undefined,
        knownBy: raw.knownBy ?? undefined,
        visibility: raw.visibility ?? undefined,
        sensitivity: raw.sensitivity ?? undefined,
        confidence: raw.confidence ?? undefined,
        evidence: raw.evidence ?? undefined,
        source: 'user',
        status: effectiveStatus,
      })
      report.applied += 1
      if (out?.created === false) report.updated += 1
      else {
        report.added += 1
        const termId = out?.term?.id || out?.term?.termId || null
        if (termId) report.addedTermIds.push(String(termId))
      }
      // revisions 在当前生命周期恒为 0（§2.1 不再生成 pending revision）；字段保留只为报告
      // 形状稳定，旧客户端继续拿到一个数字。
    } catch (error) {
      report.failed.push({ term: label, reason: rpcErrorMessage(error).slice(0, 300) })
    }
  }
  return report
}

export {
  LEXICON_KINDS,
  LEXICON_PUBLIC_STATUSES,
  LEXICON_STATUSES,
  lexiconApi,
  lexiconFilterPage,
  lexiconLibraryId,
  lexiconModulePromise,
  lexiconTermView,
  lexiconTermVisibleToSession,
  mergeLexiconImport,
}
