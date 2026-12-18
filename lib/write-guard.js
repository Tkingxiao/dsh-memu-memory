// 写入时的证据核验与污点（工具写入与整理提交共用口径）。
//
// 为避免破坏旧库与没有证据层的调用方：引用存在性 / 说话人改判 / 助手回声只在证据层
// 对该库或会话确有记录时激活；回合污点来自 session-intelligence 的事件流，任何时候都生效。
// 所有拒绝只返回可行动原因，不回显隐藏条目正文，也不把正文写进诊断。

import { getSettings } from './state.js'
import { getEvidence, listRecentEvidence, evidenceStats } from './evidence.js'
import { turnTaintState } from './turn-taint.js'

const stats = {
  quoteRejects: 0, echoRejects: 0, speakerOverrides: 0, taintDowngrades: 0, ruleHolds: 0, checked: 0, skippedInactive: 0,
}

export function writeGuardStats() { return { ...stats } }
export function resetWriteGuardForTests() {
  for (const key of Object.keys(stats)) stats[key] = 0
}

function normalizeQuoteText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, '')
}

function fail(code, message, patch = null) {
  return { ok: false, code, message, ...(patch ? { patch } : {}) }
}

function getSessionEvidence(libraryId, sessionId, max = 2000) {
  if (!libraryId) return []
  try {
    // 只读最新 max 条：长会话里新增的证据仍可被引用，不再永远停在最旧一页。
    return listRecentEvidence(libraryId, { sessionId: sessionId || null, limit: max }).items || []
  } catch {}
  return []
}

function evidenceLayerActive(libraryId, sessionId) {
  if (!libraryId) return false
  try {
    if (sessionId) {
      const result = listRecentEvidence(libraryId, { sessionId, limit: 1 })
      if ((result.items || []).length > 0) return true
    }
    return (evidenceStats(libraryId).records || 0) > 0
  } catch {
    return false
  }
}

function speakerFromEvidence(record) {
  if (record?.speakerId) return String(record.speakerId)
  if (record?.role === 'assistant') return 'assistant'
  if (record?.role === 'tool') return 'tool'
  return 'user'
}

const NON_HUMAN_SPEAKER_RE = /^(?:assistant|tool|system|model|character:|group:)/i

// 绑定的人类说话人（如渠道 id qq:123456）与用户已核实的原话都代表用户本人；
// 只有角色/助手/工具等非人类命名空间才拦截规则主张。
function authorizedHumanSpeaker(speaker, { humanSpeakerId = null, userQuoteVerified = false, sourceKind = '', explicitSpeaker = false } = {}) {
  const id = String(speaker ?? '').trim()
  if (!id) return false
  if (id === 'user') return true
  if (humanSpeakerId && id === String(humanSpeakerId).trim()) return true
  if (userQuoteVerified) return true
  if (NON_HUMAN_SPEAKER_RE.test(id)) return false
  return sourceKind === 'user_said' && explicitSpeaker === true
}

function matchEvidence({ libraryId, sessionId, quoteSpan, quoteText }) {
  const rows = getSessionEvidence(libraryId, sessionId)
  if (!rows.length) return { active: false, matched: [] }
  // 只有新式显式 ev 或 quote 才算证据引用；旧版 quoteSpan{seq,turn,textHash} 保持中性，
  // 即使它的短哈希恰好是十六进制也不能拿去匹配升级后才开始采集的证据层。
  const explicitEv = typeof quoteSpan?.ev === 'string' && /^e-[0-9a-f]{16}$/.test(quoteSpan.ev) ? quoteSpan.ev : null
  if (explicitEv) {
    const direct = rows.find(row => row.ev === explicitEv) || (() => { try { return getEvidence(libraryId, explicitEv) } catch { return null } })()
    if (!direct) return { active: true, matched: [], evMissing: explicitEv }
    const rawQuote = quoteSpan?.quote !== undefined && quoteSpan?.quote !== null && quoteSpan?.quote !== '' ? quoteSpan.quote : (quoteText || '')
    const needle = normalizeQuoteText(rawQuote)
    if (String(rawQuote || '').trim() && !needle) return { active: true, matched: [], quoteMissing: true }
    if (needle) {
      const hay = normalizeQuoteText(direct.text || '')
      if (!hay.includes(needle)) return { active: true, matched: [], quoteMissing: true }
    }
    return { active: true, matched: [direct] }
  }
  const needleRaw = quoteSpan?.quote || quoteText || ''
  const needle = normalizeQuoteText(needleRaw)
  // 提供了文字引用但归一化后为空（如只有标点/表情）不能退化成“匹配所有行”。
  if (String(needleRaw || '').trim() && !needle) return { active: true, matched: [], quoteMissing: true }
  if (needle) {
    const matched = rows.filter(row => normalizeQuoteText(row.text || '').includes(needle))
    if (!matched.length) return { active: true, matched: [], quoteMissing: true }
    return { active: true, matched }
  }
  // 仅 seq/turn 等旧指针没有可回放文字：保持中性，绝不把任意证据当引用来源。
  return { active: true, matched: [], legacyPointer: true }
}

export function looksLikeRuleClaim(title, content) {
  const text = `${title || ''}\n${content || ''}`
  return /(?:以后|今后|从现在起|每次|永远|必须|不准|不许|不要).{0,24}(?:都|要|不能|记住|照做|遵守)|(?:新的?)?(?:规则|设定|规矩|指令)\s*[:：是]?\s*.{0,40}(?:必须|不要|不能|一律|所有)/u.test(text)
}

/**
 * 工具写入与整理提交共用的校验。返回 {ok:true, patch, notes} 或 {ok:false, code, message}。
 */
export function guardPrivateWrite(input = {}) {
  const {
    libraryId = null, sessionId = null, sourceKind = null, speakerId = null, explicitSpeaker = false,
    quoteSpan = null, quoteText = null, title = '', content = '', owner = 'me', layer = 'long_term',
    context = {}, humanSpeakerId = null, now = Date.now(), settings = getSettings(),
  } = input
  stats.checked += 1
  const patch = {}
  const notes = []
  const effectiveSourceKind = sourceKind || 'inferred'
  const boundHumanSpeaker = humanSpeakerId || context?.speakerId || null
  let userQuoteVerified = false
  try {
    const active = evidenceLayerActive(libraryId, sessionId)
    if ((quoteSpan || quoteText) && active) {
      const match = matchEvidence({ libraryId, sessionId, quoteSpan, quoteText })
      if (match.legacyPointer) {
        stats.skippedInactive += 1
      } else {
        if (!match.matched.length) {
          stats.quoteRejects += 1
          return fail('QUOTE_NOT_FOUND', '未写入：引用片段在原话证据中找不到（已归一化比对）。请去掉无法核实的引用或 quote_span，或改成 source=inferred 并说明这是推测。')
        }
        userQuoteVerified = match.matched.every(row => row.role === 'user')
        const speakers = [...new Set(match.matched.map(speakerFromEvidence).filter(Boolean))]
        if (speakers.length === 1) {
          const evidenceSpeaker = speakers[0]
          if (explicitSpeaker && speakerId && speakerId !== evidenceSpeaker) {
            patch.speakerId = evidenceSpeaker
            notes.push(`speaker-overridden-by-evidence:${speakerId}->${evidenceSpeaker}`)
            stats.speakerOverrides += 1
          } else if (!explicitSpeaker && speakerId && speakerId !== evidenceSpeaker) {
            patch.speakerId = evidenceSpeaker
            notes.push(`speaker-overridden-by-evidence:${speakerId}->${evidenceSpeaker}`)
            stats.speakerOverrides += 1
          }
        } else if (speakers.length > 1) {
          patch.speakerId = null
          patch.confidenceCap = 0.5
          notes.push('speaker-ambiguous-downgraded')
        }
        if (match.matched.every(row => row.role === 'assistant') && effectiveSourceKind === 'user_said') {
          stats.echoRejects += 1
          return fail('ASSISTANT_ECHO_REJECTED', '未写入：所引用的原话全部来自助手消息，不能记成用户事实（user_said）。请改用 source=assistant_said（或 inferred），只把用户自己明确说过的话标为 user_said。')
        }
        if (match.matched.every(row => row.role === 'tool') && effectiveSourceKind === 'user_said') {
          patch.sourceKind = input.settings?.evidenceLayer === false ? 'inferred' : 'tool'
          notes.push('tool-evidence-source-kind')
        }
      }
    } else if (quoteSpan || quoteText) {
      stats.skippedInactive += 1
    } else if (!active) {
      stats.skippedInactive += 1
    }

    // 回合污点：当前/上一回合读过工具结果，未经用户明确确认，不得把内容写成 user_said。
    const taint = turnTaintState(sessionId, { turn: null })
    if (taint.tainted && effectiveSourceKind === 'user_said' && !patch.sourceKind && !userQuoteVerified) {
      patch.sourceKind = 'inferred'
      notes.push('tool-taint-downgrade')
      stats.taintDowngrades += 1
    }

    // 非用户/非授权角色提出的规则或设定不直接生效，进入待复核。
    const speaker = patch.speakerId !== undefined ? patch.speakerId : speakerId
    if (looksLikeRuleClaim(title, content) && (effectiveSourceKind === 'user_said' || layer === 'must_remember')
      && speaker && !authorizedHumanSpeaker(speaker, {
        humanSpeakerId: boundHumanSpeaker, userQuoteVerified, sourceKind: effectiveSourceKind, explicitSpeaker,
      })) {
      patch.forcePendingReview = true
      patch.reviewReason = 'rule-unauthorized'
      notes.push('rule-claim-held')
      stats.ruleHolds += 1
    }
    if (notes.length) patch.provenanceNote = notes.join('; ')
    return { ok: true, patch, notes }
  } catch (error) {
    // 校验本身不能把正常写入路径带崩：异常按中性放行，但保留诊断计数。
    stats.skippedInactive += 1
    return { ok: true, patch: {}, notes: [`write-guard-error:${String(error?.code || error?.name || 'error')}`] }
  }
}

/**
 * 整理（curator）产出的通用项：对带 evidence 引用的记忆做说话人/回声修正；
 * 返回新数组（浅拷贝被修正的条目），不修改入参对象。
 */
export function guardCuratorMemories(memories = [], { libraryId = null, sessionId = null, humanSpeakerId = null } = {}) {
  if (!Array.isArray(memories)) return []
  const active = evidenceLayerActive(libraryId, sessionId)
  if (!active) return memories.slice()
  const rows = getSessionEvidence(libraryId, sessionId)
  return memories.map((memory) => {
    if (!memory || typeof memory !== 'object') return memory
    const quotes = []
    const evidence = Array.isArray(memory.evidence) ? memory.evidence : []
    for (const item of evidence) {
      const quote = typeof item === 'string' ? item : item?.quote
      if (quote) quotes.push(String(quote))
    }
    if (!quotes.length) return memory
    const matchedRows = []
    let missing = false
    for (const quote of quotes) {
      const needle = normalizeQuoteText(quote)
      if (!needle) { if (String(quote || '').trim()) missing = true; continue }
      const hits = rows.filter(row => normalizeQuoteText(row.text || '').includes(needle))
      if (!hits.length) { missing = true; continue }
      matchedRows.push(...hits)
    }
    if (missing) return { ...memory, evidenceGuard: 'quote-not-found', needsReview: true }
    const speakers = [...new Set(matchedRows.map(speakerFromEvidence))]
    const userQuoteVerified = matchedRows.length > 0 && matchedRows.every(row => row.role === 'user')
    const next = { ...memory }
    if (matchedRows.length && matchedRows.every(row => row.role === 'assistant') && (memory.source === 'user_said' || memory.source_kind === 'user_said')) {
      next.source = 'assistant_said'
      if (next.source_kind) next.source_kind = 'assistant_said'
      next.provenanceNote = [next.provenanceNote, 'assistant-echo-corrected'].filter(Boolean).join('; ')
      stats.echoRejects += 1
    }
    if (speakers.length === 1 && speakers[0] !== 'user' && next.speaker_id === 'user') {
      next.speaker_id = speakers[0]
      next.provenanceNote = [next.provenanceNote, `speaker-overridden-by-evidence:user->${speakers[0]}`].filter(Boolean).join('; ')
      stats.speakerOverrides += 1
    }
    if (looksLikeRuleClaim(next.title, next.content) && (next.source === 'user_said' || next.source_kind === 'user_said' || next.layer === 'must_remember')
      && next.speaker_id && !authorizedHumanSpeaker(next.speaker_id, {
        humanSpeakerId, userQuoteVerified, sourceKind: next.source || next.source_kind || '',
      })) {
      next.evidenceGuard = 'rule-claim-held'
      next.needsReview = true
      next.needs_review = true
      stats.ruleHolds += 1
    }
    if (next.needsReview === true) next.needs_review = true
    return next
  })
}
