// 软可及性：短期记忆到期时默认仍按旧行为硬过期；只有显式打开
// `settings.retentionSoftFade === true`，才把已到期的 active short_term 条目标记为
// 「已淡化」（status = 'faded'），保留正文与全部原字段，等待整理/晋升。
//
// 纯函数模块：不读写状态、不读全局设置；是否开启由调用方把 settings 传进来。
//
// 契约：
//   - 默认关闭：retentionSoftFade 缺省 false；关闭时 shouldSoftFade 恒 false
//   - 只处理 layer === 'short_term' 且 status === 'active' 的到期条目；
//     must_remember 永不淡化；archived/suppressed/expired/fragment/pending_review/
//     superseded/faded 一律不由本模块改动
//   - 已到期的未结案承诺（commitment.status === 'open'）与旧 openLoop 线索不淡化：
//     它们由提醒/到期扫描单独保护，软淡化不能把欠账藏起来
//   - 已淡化条目绝不进入自动注入、锚点或自动召回；只在显式检索（asked）或高相关
//     查询（relevance >= 0.82）里作为末尾候选出现，并带「 · 已淡化」标注
//   - 淡化只改状态与元数据，不删除正文；原字段（标题、正文、附件、context、链接等）全保留
//
// 接入说明（由 lib/memory.js 接线；本模块不直接改 memory.js）：
//   1. expireShortTerm：拿到 settings = getSettings()。对原本满足到期条件的 active
//      short_term 条目先问 shouldSoftFade(entry, { now, settings })；为 true 时把条目
//      原地合并 fadeEntry(entry, now) 并记入单独的 faded 结果桶（不要混进 expired）。
//      为 false 时保持现有硬过期逻辑（写 status='expired'、expiredAt、updatedAt）。
//      fragment 等非 active 状态保持旧行为，不因开关改变。
//   2. isMemoryEligible：automatic 路径遇到 status === 'faded' 必须返回 false；
//      显式路径需额外 opt-in 才放行，并且跳过已过期的 expiresAt 硬闸，随后由调用方用
//      isFadedRecallable / fadedRecallCandidate 限制为高相关末尾候选。
//   3. privateWeighted / recallScore：在乘积里加入 attentionMultiplier(entry)
//      （0.8–1.25 有界乘数）；淡化候选不进自动候选池、不参加 MMR，只在显式结果尾部
//      附加并带 fadeLabel(entry)，排序时放在正常候选之后。
//   4. 锚点、提醒、自动召回：不读取 faded 条目（由 automatic 资格挡住）；
//      short_term -> long_term 晋升时若需恢复展示状态，调用 restoreFadedEntry。
//   5. must_remember 的写入、衰减地板与置顶逻辑完全不变。

import { isOpenThread } from './commitment.js'

export const SOFT_FADE_STATUS = 'faded'
export const SOFT_FADE_REASON = 'short-term-expired-soft'
export const SOFT_FADE_MIN_RELEVANCE = 0.82
const SOFT_FADE_LABEL = ' · 已淡化'

function nowMillis(now) {
  if (now instanceof Date) return now.getTime()
  if (typeof now === 'number') return now
  return Number(now)
}

/** 只有显式 settings.retentionSoftFade === true 才开启；缺省/缺 settings 一律关闭。 */
export function softFadeEnabled(settings) {
  return settings?.retentionSoftFade === true
}

export function isSoftFade(entry) {
  return entry?.status === SOFT_FADE_STATUS
}

/** 未结案的承诺或旧 openLoop 线索由提醒路径保护，不参与软淡化。 */
export function isSoftFadeProtected(entry) {
  if (!entry || typeof entry !== 'object') return false
  return isOpenThread(entry) || entry.openLoop === true
}

/**
 * 是否应把该条目软淡化而不是硬过期。
 * 条件全部满足才为 true：开关打开、short_term、active、非 must_remember、
 * expiresAt 有效且 <= now、不是受保护的未结案线程。
 */
export function shouldSoftFade(entry, { now = Date.now(), settings } = {}) {
  if (!entry || typeof entry !== 'object') return false
  if (!softFadeEnabled(settings)) return false
  if (entry.layer === 'must_remember') return false
  if (entry.layer !== 'short_term') return false
  if (entry.status !== 'active') return false
  if (isSoftFadeProtected(entry)) return false
  const at = nowMillis(now)
  const deadline = Date.parse(entry.expiresAt || '')
  if (!Number.isFinite(at) || !Number.isFinite(deadline) || deadline <= 0) return false
  return deadline <= at
}

/**
 * 返回淡化后的浅拷贝：只新增/更新 status、fadedAt、fadeReason，保留全部原字段与正文。
 * must_remember 与已淡化条目原样返回；不修改入参对象。
 */
export function fadeEntry(entry, now = Date.now()) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
  if (entry.layer === 'must_remember') return entry
  if (entry.status === SOFT_FADE_STATUS) return entry
  const at = nowMillis(now)
  const stamp = new Date(Number.isFinite(at) ? at : Date.now())
  return {
    ...entry,
    status: SOFT_FADE_STATUS,
    fadedAt: stamp.toISOString(),
    fadeReason: SOFT_FADE_REASON,
  }
}

/**
 * 恢复被淡化的条目（例如 short_term 被晋升/重新激活时）：status 回到 active，
 * 删除 fadedAt / fadeReason，其余字段原样保留。非淡化条目原样返回。
 */
export function restoreFadedEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
  if (entry.status !== SOFT_FADE_STATUS) return entry
  const next = { ...entry, status: 'active' }
  delete next.fadedAt
  delete next.fadeReason
  return next
}

/**
 * 淡化条目是否可作为本次召回的末尾候选：
 *   - 非淡化条目 → false（本函数只回答淡化条目的放行问题）
 *   - automatic === true → 永远 false（自动注入/锚点/自动召回绝不出现淡化条目）
 *   - asked === true（用户/调用方显式点名检索）→ true
 *   - 否则要求 relevance 有限且 >= minRelevance（默认 0.82）
 */
export function isFadedRecallable(entry, { automatic = false, asked = false, relevance = 0, minRelevance = SOFT_FADE_MIN_RELEVANCE } = {}) {
  if (!isSoftFade(entry)) return false
  if (automatic === true) return false
  if (asked === true) return true
  const rel = Number(relevance)
  const min = Number(minRelevance)
  if (!Number.isFinite(rel) || !Number.isFinite(min)) return false
  return rel >= min
}

/** fadedRecallCandidate 是 isFadedRecallable 的 threshold 命名别名，便于排序层调用。 */
export function fadedRecallCandidate(entry, { automatic = false, relevance = 0, threshold = SOFT_FADE_MIN_RELEVANCE, asked = false } = {}) {
  return isFadedRecallable(entry, { automatic, asked, relevance, minRelevance: threshold })
}

/** 展示标注：淡化条目追加「 · 已淡化」，其余返回空串。 */
export function fadeLabel(entry) {
  return isSoftFade(entry) ? SOFT_FADE_LABEL : ''
}

/** 淡化数量统计（纯计数，便于状态面板/测试对账）。 */
export function softFadeStats(entries) {
  const list = Array.isArray(entries) ? entries : []
  let faded = 0
  for (const entry of list) if (isSoftFade(entry)) faded += 1
  return { faded }
}
