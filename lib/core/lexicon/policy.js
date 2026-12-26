import { sameFactContext } from '../semantics/context.js'

// active 条目的敏感字段（§2.3 + 契约）：这些字段变化时不许非用户来源静默覆盖。
// usage/aliases/examples/confidence/strength/evidence 属于非敏感字段，原地更新。
export const SENSITIVE_FIELDS = ['term', 'kind', 'sensitivity', 'context', 'meaning']

export function sensitiveDelta(existing, next) {
  const changed = []
  for (const field of SENSITIVE_FIELDS) {
    const before = field === 'context' ? JSON.stringify(existing.context || {}) : String(existing[field] ?? '')
    const after = field === 'context' ? JSON.stringify(next.context || {}) : String(next[field] ?? '')
    if (before !== after) changed.push(field)
  }
  return changed
}

/**
 * 同一规范化 term/alias 在同一可见范围内的冲突检查。返回撞线的既有条目或 null。
 * 可见范围 = sameFactContext（channel/speaker/character/world/branch 身份组一致）。
 *
 * 状态口径（§2.1）：
 *   * includeArchived=false：归档条目完全不参与（旧口径；恢复检查用）。
 *   * includeArchived=true：归档条目按 term 等值参与（via: 'archived'）——归档不占
 *     别名位置，但同规范词的新写入必须看见它，否则用户/模型会在归档条目旁边建出
 *     一条同词重复，之后 restore 必然撞线。
 *   * skipRejected=true：rejected 是墓碑，不占命名空间（恢复一个归档条目时，墓碑
 *     不该阻止它回到 active）。
 *   * legacy revision 草稿（带 revisionOf）排在普通词条之后：同词同时存在目标与草稿
 *     时，撞线对象永远是目标词条，草稿只作为兜底被看见。
 */
export function findScopeCollision(terms, {
  normalizedTerm, normalizedAliases, context, ignoreTermId = null, includeArchived = false, skipRejected = false,
}) {
  let best = null
  let bestRank = Infinity
  for (const [termId, entry] of Object.entries(terms)) {
    if (termId === ignoreTermId) continue
    const status = entry.status || 'active'
    let via = null
    if (status === 'archived') {
      if (!includeArchived) continue
      // 归档词条同样受 context 边界约束：角色 B 不得覆盖角色 A 的归档词条 context/meaning。
      if (entry.normalizedTerm === normalizedTerm && sameFactContext(entry.context || {}, context || {})) via = 'archived'
    } else if (status === 'rejected' && skipRejected) {
      continue
    } else if (sameFactContext(entry.context || {}, context || {})) {
      if (entry.normalizedTerm === normalizedTerm) via = 'term'
      else if ((entry.normalizedAliases || []).includes(normalizedTerm)) via = 'alias'
      else if (normalizedAliases.includes(entry.normalizedTerm)) via = 'new-alias-is-term'
      else if ((entry.normalizedAliases || []).some(alias => normalizedAliases.includes(alias))) via = 'alias'
    }
    if (!via) continue
    const rank = (status === 'archived' ? 1 : 0) + (entry.revisionOf ? 2 : 0)
    if (rank < bestRank) { best = { termId, entry, via }; bestRank = rank }
  }
  return best
}
