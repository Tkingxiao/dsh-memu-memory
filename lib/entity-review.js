import { getSettings, listSessionBindings, listLibrariesAll, effectiveScope, setSessionBinding } from './state.js'
import { suggestEntityMerges } from './graph.js'
import { requestPrivateConsolidation, archivedSessionIdsOf, isConsolidating } from './private.js'
import { record } from './activity-log.js'
import { redactSecrets } from './paths.js'

// Reuse the normal executor and the owning session's model. The persisted retry
// clock also covers interruptions; an idle model that did nothing is not success.
export async function runEntityReviewPass(ctx, { now = Date.now(), limit = 2, log = () => {}, request = requestPrivateConsolidation } = {}) {
  if (getSettings().sleepConsolidation !== true) return { ran: 0, skipped: 'disabled' }
  const libraries = new Map(listLibrariesAll().filter(lib => !lib.archived).map(lib => [lib.id, lib]))
  const archived = archivedSessionIdsOf(ctx)
  const sessions = listSessionBindings().filter(binding => !binding.consolidationFork && !binding.sessionGone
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
    if (now - activeAt < 60_000 || binding.inbound?.pending?.length && now - activeAt < 15 * 60_000) continue
    scanned++
    const exec = { agent: { session: { header: { id: binding.sessionId } } } }
    try {
      let page
      try { page = suggestEntityMerges({ exec, libraryId: binding.libraryId, reviewState: 'model', cursor: binding.entityReviewCursor }) }
      catch (error) {
        if (error?.code !== 'ENTITY_MERGE_SCAN_STALE') throw error
        page = suggestEntityMerges({ exec, libraryId: binding.libraryId, reviewState: 'model' })
      }
      if (!page.items.length) {
        setSessionBinding(binding.sessionId, { entityReviewCursor: page.nextCursor || null,
          entityReviewRetryAt: new Date(now + (page.nextCursor ? 5 : 15) * 60_000).toISOString() })
        continue
      }
      claimed.add(binding.libraryId)
      ran++
      // Claim before awaiting so another host sweep/restart observes the lease.
      setSessionBinding(binding.sessionId, { entityReviewRetryAt: new Date(now + 12 * 60_000).toISOString() })
      const result = await request(ctx, binding.sessionId, { entityReviewOnly: true,
        entityReviewPairs: page.items.slice(0, 4), trigger: 'entity-review' })
      if (result?.ok !== true || result.settled !== true) throw new Error(result?.error || result?.reasonCode || 'entity review was not verified')
      setSessionBinding(binding.sessionId, { entityReviewCursor: null, entityReviewAttempts: 0, lastEntityReviewError: null,
        lastEntityReviewAt: new Date(now).toISOString(), entityReviewRetryAt: new Date(now + 5 * 60_000).toISOString() })
    } catch (error) {
      const attempts = Math.min(6, Number(binding.entityReviewAttempts || 0) + 1)
      const message = redactSecrets(String(error?.message || error)).slice(0, 1000)
      setSessionBinding(binding.sessionId, { entityReviewCursor: null, entityReviewAttempts: attempts,
        lastEntityReviewError: message, entityReviewRetryAt: new Date(now + Math.min(60, 2 ** attempts) * 60_000).toISOString() })
      log(`entity review failed for ${binding.sessionId}: ${message}`)
      try { ctx.logger?.warn?.(`dsh-memu-memory entity review: ${message}`) } catch {}
      record({ kind: 'consolidate', scope: 'private', libraryId: binding.libraryId, sessionId: binding.sessionId,
        ok: false, level: 'warn', message: '实体自动裁决失败，将退避重试', detail: { phase: 'entity-review', error: message } })
    }
  }
  return { ran, scanned }
}
