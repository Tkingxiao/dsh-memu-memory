// 承诺 / 欠账。
//
// `commitment.status` 是权威，`open_loop` 只保留做旧数据兼容：
//   open → 还没兑现；done → 已兑现；cancelled → 明确取消；expired → 过期未完成。
// Date-only deadlines use a local calendar day; ISO deadlines use their instant.

import { localCalendarDay, localDateKeyInZone } from './temporal.js'

export const COMMITMENT_STATUSES = ['open', 'done', 'cancelled', 'expired']

const DAY_MS = 86_400_000
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/

function cleanText(value, max) {
  if (value === undefined || value === null) return ''
  return String(value).replace(/\s+/g, ' ').trim().slice(0, max)
}

function validDateOnly(text) {
  const match = DATE_ONLY_RE.exec(text)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1) return false
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate()
}

/** YYYY-MM-DD or an ISO timestamp; anything else is refused. */
export function normalizeDueAt(value) {
  if (value === undefined || value === null) return null
  const text = String(value).trim()
  if (!text) return null
  if (DATE_ONLY_RE.test(text)) {
    if (!validDateOnly(text)) throw new Error('commitment.due_at must be YYYY-MM-DD or an ISO date/time')
    return text
  }
  // datetime 分支严格限定 ISO YYYY-MM-DDTHH:mm[:ss[.sss]][Z|±HH:mm]，核对真实日历日与偏移范围，
  // 拒绝裸 Date.parse 把 2026-02-30 进位或把 12/25/2026 / Dec 25 2026 等歧义格式悄悄收下。
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(text)
  if (!m || !validDateOnly(m[1])) throw new Error('commitment.due_at must be YYYY-MM-DD or an ISO date/time')
  if (Number(m[2]) > 23 || Number(m[3]) > 59 || Number(m[4] || 0) > 59) throw new Error('commitment.due_at must be YYYY-MM-DD or an ISO date/time')
  if (m[6] && m[6] !== 'Z' && m[6] !== 'z') {
    const digits = m[6].slice(1).replace(':', '')
    if (Number(digits.slice(0, 2)) > 14 || Number(digits.slice(2)) > 59) throw new Error('commitment.due_at must be YYYY-MM-DD or an ISO date/time')
  }
  const at = Date.parse(text)
  if (!Number.isFinite(at)) throw new Error('commitment.due_at must be YYYY-MM-DD or an ISO date/time')
  return new Date(at).toISOString()
}

function localDateKey(now, timeZone) {
  const at = now instanceof Date ? now : new Date(now)
  if (!Number.isFinite(at.getTime())) return null
  if (timeZone) {
    try {
      new Intl.DateTimeFormat('en', { timeZone }).format(at)
      return localDateKeyInZone(at, timeZone)
    } catch {} // Invalid/unknown zones use the host calendar, never an invented zone.
  }
  return localCalendarDay(at)
}

function dueDateText(value, timeZone) {
  if (!value) return null
  if (DATE_ONLY_RE.test(value)) return validDateOnly(value) ? value : null
  return localDateKey(value, timeZone)
}

function daysBetween(fromKey, toKey) {
  if (!fromKey || !toKey) return null
  const from = Date.UTC(...fromKey.split('-').map((part, index) => index === 1 ? Number(part) - 1 : Number(part)))
  const to = Date.UTC(...toKey.split('-').map((part, index) => index === 1 ? Number(part) - 1 : Number(part)))
  return Math.round((to - from) / DAY_MS)
}

/**
 * 归一一条承诺。显式传对象时字段错误会抛（写盘前拒绝，不静默改），
 * 读取旧数据用 commitmentOf 的宽容口径。
 */
export function normalizeCommitment(value, { fallbackAction = '', fallbackDueAt = null } = {}) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('commitment must be an object')
  const status = value.status === undefined || value.status === null || value.status === ''
    ? 'open' : String(value.status)
  if (!COMMITMENT_STATUSES.includes(status)) {
    throw new Error(`commitment.status must be ${COMMITMENT_STATUSES.join(', ')}`)
  }
  const action = cleanText(value.action ?? fallbackAction, 500)
  if (!action) throw new Error('commitment.action is required')
  const counterparty = cleanText(value.counterparty, 128) || null
  const due = value.due_at !== undefined ? value.due_at : value.dueAt !== undefined ? value.dueAt : fallbackDueAt
  const dueAt = normalizeDueAt(due)
  const closedByRaw = value.closed_by ?? value.closedBy ?? null
  const evidenceRaw = value.evidence_seq ?? value.evidenceSeq ?? null
  return {
    counterparty,
    action,
    due_at: dueAt,
    status,
    closed_by: closedByRaw === null || closedByRaw === undefined || closedByRaw === ''
      ? null : String(closedByRaw).slice(0, 128),
    evidence_seq: evidenceRaw === null || evidenceRaw === undefined || evidenceRaw === ''
      ? null : (Number.isSafeInteger(Number(evidenceRaw)) ? Number(evidenceRaw) : String(evidenceRaw).slice(0, 128)),
  }
}

/** Patch compatible with callers that still send a complete object.
 * Missing fields keep their value; null due_at clears it. Reopening starts a new
 * obligation: its old deadline and closure evidence do not apply automatically.
 */
export function patchCommitment(previous, patch) {
  if (patch === null) return null
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('commitment must be an object')
  const current = commitmentOf({ commitment: previous })
  const next = { ...(current || {}) }
  for (const key of ['counterparty', 'action', 'status']) {
    if (patch[key] !== undefined) next[key] = patch[key]
  }
  for (const [key, alias] of [['due_at', 'dueAt'], ['closed_by', 'closedBy'], ['evidence_seq', 'evidenceSeq']]) {
    if (patch[key] !== undefined) next[key] = patch[key]
    else if (patch[alias] !== undefined) next[key] = patch[alias]
  }
  const normalized = normalizeCommitment(next)
  const reopened = current && current.status !== 'open' && normalized.status === 'open'
  if (reopened) {
    if (patch.due_at === undefined && patch.dueAt === undefined) normalized.due_at = null
    normalized.closed_by = null
    normalized.evidence_seq = null
  }
  return normalized
}

/** Tolerant read for stored entries; a malformed object never crashes recall. */
export function commitmentOf(entry) {
  if (!entry || typeof entry !== 'object' || !entry.commitment || typeof entry.commitment !== 'object') return null
  try {
    return normalizeCommitment(entry.commitment)
  } catch {
    return null
  }
}

/** open_loop 兼容口径：有 commitment 就看 status，没有才看旧布尔值。 */
export function isOpenThread(entry) {
  const commitment = commitmentOf(entry)
  if (commitment) return commitment.status === 'open'
  return entry?.openLoop === true
}

/** 承诺的到期日（YYYY-MM-DD）；没有 due_at 返回 null。 */
export function commitmentDueDate(entry, { timeZone } = {}) {
  const commitment = commitmentOf(entry)
  if (!commitment) return null
  return dueDateText(commitment.due_at, timeZone)
}

/**
 * 到期状态。`dueSoon` 只覆盖今天和明天：一张每回合都出现的承诺卡会变成噪声，
 * 真正的“到期/逾期”才值得占预算。
 */
export function commitmentDueState(entryOrCommitment, { now = Date.now(), timeZone } = {}) {
  const commitment = entryOrCommitment?.status && entryOrCommitment?.action
    ? entryOrCommitment
    : commitmentOf(entryOrCommitment)
  const empty = { open: commitment?.status === 'open', dueAt: null, daysUntil: null, overdue: false, dueSoon: false }
  if (!commitment || commitment.status !== 'open' || !commitment.due_at) return empty
  const today = localDateKey(now, timeZone)
  const dueDate = dueDateText(commitment.due_at, timeZone)
  const daysUntil = daysBetween(today, dueDate)
  if (daysUntil === null) return empty
  const dateOnly = DATE_ONLY_RE.test(commitment.due_at)
  const elapsed = new Date(now).getTime() - Date.parse(commitment.due_at)
  const overdue = dateOnly ? daysUntil < 0 : Number.isFinite(elapsed) && elapsed > 0
  const daysOverdue = overdue ? (dateOnly ? -daysUntil : Math.floor(elapsed / DAY_MS)) : 0
  return {
    open: true,
    dueAt: commitment.due_at,
    dueDate,
    daysUntil,
    daysOverdue,
    overdue,
    dueSoon: overdue || daysUntil <= 1,
  }
}

export const OVERDUE_REVIEW_DAYS = 3

export function overdueReminderInterval(daysOverdue, remindDays = OVERDUE_REVIEW_DAYS) {
  const minimum = daysOverdue > 30 ? 14 : daysOverdue >= 15 ? 7 : 1
  return Math.max(minimum, Number(remindDays) || OVERDUE_REVIEW_DAYS) * DAY_MS
}

// Interpret the existing admission timestamp against the deadline. Old sessions
// have a single clock for both phases, so no migration or second clock is needed.
export function commitmentReminderDue(commitment, due, { now, timeZone, remindedAt, remindDays = 3 }) {
  if (!due.open || !due.dueSoon) return false
  const last = Date.parse(remindedAt || '')
  if (!Number.isFinite(last)) return true
  if (last > now) return false
  if (!due.overdue) return localDateKey(last, timeZone) !== localDateKey(now, timeZone)
  // A same-day ISO deadline can pass after the morning's due-today reminder.
  if (!commitmentDueState(commitment, { now: last, timeZone }).overdue) return true
  return now - last >= overdueReminderInterval(due.daysOverdue, remindDays) && localDateKey(last, timeZone) !== localDateKey(now, timeZone)
}

/**
 * True only when an explicit open commitment has reached its short-term deadline.
 * Reminder callers may project this row as active for the reminder surface only;
 * ordinary retrieval and anchor eligibility must continue to enforce expiry.
 */
export function isExpiredShortTermOpenCommitment(entry, { now = Date.now() } = {}) {
  if (entry?.layer !== 'short_term' || !['active', 'fragment', 'expired'].includes(entry.status)) return false
  if (commitmentOf(entry)?.status !== 'open') return false
  const deadline = Date.parse(entry.expiresAt || (entry.status === 'expired' ? entry.expiredAt : '') || '')
  const at = now instanceof Date ? now.getTime() : Number(now)
  return Number.isFinite(deadline) && deadline > 0 && Number.isFinite(at) && deadline <= at
}

export { DAY_MS }
