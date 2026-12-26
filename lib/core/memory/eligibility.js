import { validitySignals } from '../semantics/freshness.js'

export function isMemoryEligible(entry, { automatic = false, now = Date.now(), timeZone, allowFaded = false, allowHistorical = false } = {}) {
  if (!entry) return false
  // 派生摘要：被判定失效/回退不可用的条目立即退出自动注入与召回资格。
  if (entry.stale === true || entry.injectable === false) return false
  // pending_review is a held claim: it must not compete in recall or reach a
  // prompt until a human (or the next consolidation pass) settles it — same rule
  // as the anchor and the anniversary injections.
  if (entry.status === 'archived' || entry.status === 'suppressed' || entry.status === 'expired' || entry.status === 'pending_review') return false
  // A claim waiting for review is not yet a memory. Injecting it before a human
  // settles the conflict would put both halves of a contradiction into the prompt
  // and let the model pick a side on its own.
  if (entry.status === 'superseded' && allowHistorical !== true) return false
  // 软淡化：faded 不参与自动注入/锚点；只有显式检索允许传入 allowFaded 作为末尾候选。
  if (entry.status === 'faded' && (automatic || allowFaded !== true)) return false
  // Defensive second gate: the sweep runs on a timer, so between two sweeps the
  // deadline itself has to be authoritative. An expired draft must never reach a
  // prompt just because the cleaner has not run yet.
  if (entry.status !== 'faded' && entry.expiresAt && (Date.parse(entry.expiresAt) || 0) <= now) return false
  // S1 有效窗口：只有显式写下的 valid_from/valid_to 才参与；缺字段的旧数据照常召回。
  const validity = validitySignals(entry, { now, timeZone })
  if (!validity.valid) {
    const onlyPastValidTo = validity.reasons.every(reason => reason.startsWith('valid-to-past:'))
    if (!(allowHistorical === true && onlyPastValidTo)) return false
  }
  if (automatic && entry.visibility === 'secret') return false
  // S6：never_say 不自动进入任何注入面（召回、锚点、提醒）；显式工具召回仍可读。
  if (automatic && entry.disclosure === 'never_say') return false
  return true
}

/** `only_if_asked` is automatically injected only when the user asks about it. */
export function isDisclosureEligible(entry, { automatic = false, asked = false } = {}) {
  if (!automatic) return true
  const disclosure = entry?.disclosure || 'can_tell'
  if (disclosure === 'never_say') return false
  if (disclosure === 'only_if_asked') return asked === true
  return true
}

/** Maintenance never releases held claims. Context is checked separately with
 * visibleToSession; expiry and past valid_to are reasons to review a candidate.
 */
export function isMaintenanceEligible(entry, { automatic = true, now = Date.now(), timeZone } = {}) {
  if (!entry) return false
  if (['archived', 'suppressed', 'superseded', 'pending_review'].includes(entry.status)) return false
  if (entry.status === 'expired' && entry.layer !== 'short_term') return false
  if (validitySignals(entry, { now, timeZone }).reasons.some(reason => reason.startsWith('valid-from-future:'))) return false
  if (automatic && entry.visibility === 'secret') return false
  return isDisclosureEligible(entry, { automatic, asked: false })
}
