import { WILSON_Z } from './constants.js'

function clamp01(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.min(1, n))
}

/**
 * Wilson 下界作为有界频率先验，分子与分母使用同一数据来源。
 *
 * 分母 n 优先取 priorAttempts——「该词条被召回的总尝试次数」这一同源计数；
 * 成功数 success = injection + query，即「被召回后确实被注入/查询命中」的
 * 同源事件。缺失 priorAttempts 时采用下述有界近似，不将其解释为严格的使用概率。
 *
 * 兼容近似：当前写入路径还没有记录 priorAttempts，缺失（或非正数）时退回
 * candidate 作为分母，并在此文档化这一假设——candidate 是「进过匹配结果」的
 * 次数，是现有数据里与「被召回」最接近的代理；success 仍被 min(n, ...) 钳住，
 * 公式保持有界。写入侧按同源事件补上 priorAttempts 后，先验自动切换到严格口径。
 *
 * 设计约束不变：
 *   * n=0 → 0（从未候选过的词条没有任何频率证据，因子取下限 0.85）。
 *   * 1/1 的下界 ≈ 0.207，因子最多 ~3% 差距——一条偶发命中压不过长期稳定使用的词。
 *   * 100/120 的下界明显更高——长期被真正使用的词条温和提升。
 *   * 输出 clamp 到 [0,1]，与 strength/confidence 的 clamp01 同口径；乘上
 *     (0.85 + 0.15 * lb) 后 effective 因子恒在 [0.85,1.00]，不 runaway。
 */
export function usageLowerBound(counts) {
  const attempts = Math.max(0, Math.floor(Number(counts?.priorAttempts) || 0))
  const n = attempts > 0 ? attempts : Math.max(0, Math.floor(Number(counts?.candidate) || 0))
  if (n === 0) return 0
  const success = Math.min(n, Math.max(0, (Number(counts?.injection) || 0) + (Number(counts?.query) || 0)))
  const p = success / n
  const z = WILSON_Z, z2 = z * z
  const lb = (p + z2 / (2 * n) - z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / (1 + z2 / n)
  return clamp01(lb)
}

/**
 * effective 展示权重（§6.3 排序键）：strength × confidence × (0.85 + 0.15 × Wilson
 * 下界)。因子固定在 [0.85,1.00]，只做温和的先验，绝不压过 exact/alias/Dice 的
 * 匹配层级——那三层在 stableRank 里先于 effective 生效。
 */
export function effectiveWeight(hit) {
  return clamp01(hit.strength) * clamp01(hit.confidence) * (0.85 + 0.15 * usageLowerBound(hit.hitCounts))
}

/** §3.2 稳定排序：排序键固定，末位 id 字典序，绝不用当前时间或遍历序做 tie-break。 */
export function stableRank(hits) {
  return [...hits].sort((a, b) => {
    const sa = sensitivityRank(a), sb = sensitivityRank(b)
    if (sa !== sb) return sb - sa
    const ea = exactRank(a.kindOfHit), eb = exactRank(b.kindOfHit)
    if (ea !== eb) return eb - ea
    if (ea === 1 && Math.abs((b.score || 0) - (a.score || 0)) > 1e-9) return (b.score || 0) - (a.score || 0)
    const wa = effectiveWeight(a), wb = effectiveWeight(b)
    if (Math.abs(wb - wa) > 1e-9) return wb - wa
    const ga = scopeSpecificity(a.context), gb = scopeSpecificity(b.context)
    if (ga !== gb) return gb - ga
    const ta = String(a.updatedAt || ''), tb = String(b.updatedAt || '')
    if (ta !== tb) return tb.localeCompare(ta)
    return String(a.termId).localeCompare(String(b.termId))
  })
}

// 与 lexiconAnchorSummary 使用相同的敏感优先规则：只按 sensitivity 判定，
// 不额外要求 kind === 'trigger'；写入侧仍为 trigger 默认设置 sensitive。
export function sensitivityRank(hit) {
  return hit.sensitivity === 'sensitive' ? 1 : 0
}

// exact term > exact alias > dice（§3.2 的 2-4 键）。
export function exactRank(kindOfHit) {
  if (kindOfHit === 'exact-term') return 3
  if (kindOfHit === 'exact-alias') return 2
  return 1
}

// 作用域具体度（§3.2 排序键之一，显式定义）：词条 context 里已定义的身份字段个数。
// 字段集与 lib/context.js 的 IDENTITIES 完全同组（channelId/speakerId/characterId/
// worldId/branchId），非空数越多越具体，具体者优先。knownBy 是可见性边界
// （contextVisible 的事），不是作用域，不计入；空白 context = 全场景共享，具体度
// 0，排在任何带作用域的词条之后。
export function scopeSpecificity(context) {
  if (!context || typeof context !== 'object') return 0
  return ['channelId', 'speakerId', 'characterId', 'worldId', 'branchId'].filter(key => context[key]).length
}

/** §3.2 稳定排序的对外出口：跨源合并后必须用同一把尺重排，不许调用方自定排序。 */
export function rankLexiconHits(hits) {
  return stableRank(hits)
}

// 展示序：strength → updatedAt → termId（构建索引与 merged 列表共用同一把尺）。
export function displayRank(a, b) {
  return (Number(b.entry.strength) || 0) - (Number(a.entry.strength) || 0)
    || String(b.entry.updatedAt || '').localeCompare(String(a.entry.updatedAt || ''))
    || String(a.termId).localeCompare(String(b.termId))
}
