import { commitmentDueState, commitmentOf, isOpenThread } from './commitment.js'
import { localCalendarDay } from './temporal.js'

// Read-only classification. A suspected legacy deadline is not proof of an error.
export function auditLifecycleEntries(index, { libraryId = null, now = Date.now(), timeZone, includeTitles = false } = {}) {
  const findings = []
  const today = timeZone
    ? new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now))
    : localCalendarDay(now)
  const dateOnly = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null
  for (const [id, entry] of Object.entries(index?.entries || {})) {
    if (!entry || typeof entry !== 'object') continue
    const reasons = []
    const commitment = commitmentOf(entry)
    if (commitment?.status === 'open') {
      const due = commitmentDueState(commitment, { now, timeZone })
      if (due.overdue) reasons.push('open-commitment-past-due')
      if (dateOnly(commitment.due_at) && dateOnly(commitment.due_at) === dateOnly(entry.absolute_date)
          && commitment.action === (entry.title || entry.content)) reasons.push('suspected-event-date-deadline')
      if (!commitment.due_at) reasons.push('open-commitment-without-deadline')
    } else if (!commitment && isOpenThread(entry)) reasons.push('unfinished-thread-without-commitment')
    const validTo = dateOnly(entry.valid_to ?? entry.validTo)
    if (validTo && validTo < today && !['archived', 'superseded', 'suppressed'].includes(entry.status)) reasons.push('validity-ended')
    const expiry = Date.parse(entry.expiresAt || '')
    if (entry.layer === 'short_term' && Number.isFinite(expiry) && expiry <= Number(now)) {
      reasons.push(['pending_review', 'superseded'].includes(entry.status) ? 'expired-draft-with-protected-status' : 'short-term-deadline-passed')
    }
    if (!reasons.length) continue
    findings.push({ libraryId, id, status: entry.status || 'active', layer: entry.layer || 'long_term',
      reasons, dueAt: commitment?.due_at || null, validTo, expiresAt: entry.expiresAt || null,
      action: 'review-only', ...(includeTitles ? { title: String(entry.title || '') } : {}) })
  }
  findings.sort((a, b) => a.id.localeCompare(b.id))
  const byReason = {}
  for (const item of findings) for (const reason of item.reasons) byReason[reason] = (byReason[reason] || 0) + 1
  return { schemaVersion: 1, dryRun: true, scanned: Object.keys(index?.entries || {}).length, total: findings.length, byReason, findings }
}
