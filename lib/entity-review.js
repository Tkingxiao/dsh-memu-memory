import { getSettings, getLibrary, listSessionBindings, listLibrariesAll, effectiveScope, setSessionBinding, updateState, isInternalSessionBinding } from './state.js'
import { suggestEntityMerges, pendingEntityReviewPairs } from './graph.js'
import { requestPrivateConsolidation, archivedSessionIdsOf, isConsolidating } from './private.js'
import { sweepToolPause } from './consolidation-guard.js'
import { record } from './activity-log.js'
import { redactSecrets } from './paths.js'

const STALLED_LIMIT = 3
const MINUTE = 60_000

// A single library may serve many QQ conversations. Persist only opaque keys
// and clocks. A stalled pair remains available for manual review, and new
// semantic evidence gives it a different key without touching its decision.
function updateReviewQueue(libraryId, pairs, change) {
  updateState(state => {
    const library = state.libraries[libraryId]
    if (!library) return
    const queue = { ...library.entityReviewQueue }
    for (const { reviewKey } of pairs) {
      const next = change(queue[reviewKey] || {}, reviewKey)
      if (next) queue[reviewKey] = next
      else delete queue[reviewKey]
    }
    library.entityReviewQueue = Object.fromEntries(Object.entries(queue)
      .sort((a, b) => b[1].at - a[1].at).slice(0, 1000))
  })
}

// Reuse the normal executor and the owning session's model. The persisted retry
// clock also covers interruptions; an idle model that did nothing is not success.
export async function runEntityReviewPass(ctx, { now = Date.now(), limit = 2, log = () => {}, request = requestPrivateConsolidation } = {}) {
  const settings = getSettings()
  if (settings.sleepConsolidation !== true) return { ran: 0, skipped: 'disabled' }
  const libraries = new Map(listLibrariesAll().filter(lib => !lib.archived).map(lib => [lib.id, lib]))
  const archived = archivedSessionIdsOf(ctx)
  const sessions = listSessionBindings().filter(binding => !isInternalSessionBinding(binding) && !binding.sessionGone
    && libraries.has(binding.libraryId) && !archived?.has(binding.sessionId) && effectiveScope(binding).useLibrary)
    .sort((a, b) => String(a.entityReviewRetryAt || '').localeCompare(String(b.entityReviewRetryAt || ''))
      || String(b.lastTurnAt || '').localeCompare(String(a.lastTurnAt || '')))
  const claimed = new Set()
  let ran = 0, scanned = 0
  for (const binding of sessions) {
    if (ran >= Math.max(1, Math.min(10, limit)) || scanned >= 20) break
    if (claimed.has(binding.libraryId) || isConsolidating(binding.sessionId)
      || (Date.parse(binding.entityReviewRetryAt || '') || 0) > now) continue
    let agent = null
    try { agent = ctx.get?.('agents')?.get?.(binding.sessionId) } catch {}
    if (agent?.status === 'running') continue
    const activeAt = Math.max(Date.parse(binding.lastTurnAt) || 0, Date.parse(binding.lastInboundAt) || 0,
      Date.parse(binding.lastAgentIdleAt) || 0)
    if (sweepToolPause(ctx, binding, settings, now, true)) continue
    const completed = Math.max(Date.parse(binding.lastEntityReviewAt) || 0, Date.parse(binding.lastConsolidationCompletedAt) || 0)
    if (completed && now - completed < settings.activeMemoryCooldownMinutes * MINUTE) continue
    if (now - activeAt < settings.sleepAfterIdleMinutes * MINUTE || binding.inbound?.pending?.length && now - activeAt < 15 * 60_000) continue
    scanned++
    const exec = { agent: { session: { header: { id: binding.sessionId } } } }
    let pairs = [], pending = null, stalled = false
    try {
      const queue = getLibrary(binding.libraryId)?.entityReviewQueue || {}
      const blockedReviewKeys = new Set(Object.keys(queue).filter(key => queue[key].paused || queue[key].retryAt > now))
      const scan = { exec, libraryId: binding.libraryId, reviewState: 'model', blockedReviewKeys }
      let page
      try { page = suggestEntityMerges({ ...scan, cursor: binding.entityReviewCursor }) }
      catch (error) {
        if (error?.code !== 'ENTITY_MERGE_SCAN_STALE') throw error
        page = suggestEntityMerges(scan)
      }
      if (!page.items.length) {
        setSessionBinding(binding.sessionId, { entityReviewCursor: page.nextCursor || null,
          entityReviewRetryAt: new Date(now + (page.nextCursor ? 5 : 15) * 60_000).toISOString() })
        continue
      }
      claimed.add(binding.libraryId)
      ran++
      // Claim before awaiting so another host sweep/restart observes the lease.
      pairs = page.items.slice(0, 4)
      updateReviewQueue(binding.libraryId, pairs, old => ({ ...old, at: now, retryAt: now + 12 * MINUTE }))
      setSessionBinding(binding.sessionId, { entityReviewRetryAt: new Date(now + 12 * MINUTE).toISOString() })
      const result = await request(ctx, binding.sessionId, { entityReviewOnly: true,
        entityReviewPairs: pairs.map(({ reviewKey, ...pair }) => pair), trigger: 'entity-review' })
      pending = new Set(pendingEntityReviewPairs({ exec, libraryId: binding.libraryId, pairs, verify: true }).map(row => row.reviewKey))
      stalled = result?.reasonCode === 'entity-review-not-settled' || result?.reasonCode === 'entity-review-tools-missing'
        || (result?.ok === true && !result.deferred && pending.size > 0)
      if (result?.ok !== true || result.settled !== true || pending.size) throw new Error(result?.error || result?.reasonCode || 'entity review was not verified')
      updateReviewQueue(binding.libraryId, pairs, () => null)
      setSessionBinding(binding.sessionId, { entityReviewCursor: null, entityReviewAttempts: 0, lastEntityReviewError: null,
        lastEntityReviewAt: new Date(now).toISOString(), entityReviewRetryAt: new Date(now + 5 * 60_000).toISOString() })
    } catch (error) {
      let attempts = pairs.length ? 0 : Math.min(6, Number(binding.entityReviewAttempts || 0) + 1)
      let paused = 0
      if (pairs.length) updateReviewQueue(binding.libraryId, pairs, (old, key) => {
        if (pending && !pending.has(key)) return null
        const failures = Math.min(6, (old.failures || 0) + 1)
        const misses = stalled ? (old.misses || 0) + 1 : 0
        attempts = Math.max(attempts, failures)
        if (misses >= STALLED_LIMIT) paused++
        return { failures, misses, at: now, paused: misses >= STALLED_LIMIT, retryAt: now + Math.min(60, 2 ** failures) * MINUTE }
      })
      attempts ||= 1
      const message = redactSecrets(String(error?.message || error)).slice(0, 1000)
      setSessionBinding(binding.sessionId, { entityReviewCursor: null, entityReviewAttempts: attempts,
        lastEntityReviewError: message, entityReviewRetryAt: new Date(now + Math.min(60, 2 ** attempts) * 60_000).toISOString() })
      log(`entity review failed for ${binding.sessionId}: ${message}`)
      try { ctx.logger?.warn?.(`dsh-memu-memory entity review: ${message}`) } catch {}
      record({ kind: 'consolidate', scope: 'private', libraryId: binding.libraryId, sessionId: binding.sessionId,
        ok: false, level: 'warn', message: paused ? `实体自动裁决未落盘，暂停 ${paused} 对，等待人工处理或证据变化` : '实体自动裁决失败，将退避重试',
        detail: { phase: 'entity-review', error: message, paused } })
    }
  }
  return { ran, scanned }
}
