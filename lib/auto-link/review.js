import fs from 'node:fs'
import { getSettings, reviewIntervalMs, reviewBatchSize, listSessionBindings, listLibrariesAll, effectiveScope, loadPrivateIndex, setSessionBinding, getSessionBinding, isInternalSessionBinding } from '../state.js'
import { listEntities, createEntity, confirmEntities, hasCompleteEntityName } from '../graph.js'
import { archivedSessionIdsOf, isConsolidating } from '../private.js'
import { captureSessionSnapshot } from '../consolidation-snapshot.js'
import { scopeGenerationOf, clearSessionState } from '../consolidation-ledger.js'
import { isGoneSessionError } from '../session-errors.js'
import { executeReadOnlyReview } from '../maintenance-review.js'
import { generateAnchorCandidates, resetAnchorCandidatesCache } from './candidates.js'
import { anchorReviewSnapshot, prepareAnchorReviewRows, anchorReviewResult, anchorReviewDraft, readAnchorReviews, saveAnchorReview } from './review-state.js'
import { mentionCount } from './normalize.js'
import { record } from '../activity-log.js'
import { redactSecrets } from '../paths.js'

let reviewInstructions

function packet(row, index) {
  const evidence = row.snapshot.rows.slice(0, 4).map(item => {
    const text = `${item.title}\n${item.content}`
    const at = Math.max(0, text.toLowerCase().indexOf(row.term.toLowerCase()) - 150)
    return { memoryId: item.id, text: text.slice(at, at + 1400), source: item.source }
  })
  return { assignedId: String(index), term: row.term, kind: row.entity?.kind || null, evidence }
}

export function anchorReviewPrompt(items) {
  reviewInstructions ??= fs.readFileSync(new URL('../prompts/entity-name-review.md', import.meta.url), 'utf8')
  return reviewInstructions + '\n' + JSON.stringify({ assigned: items })
}

export async function runAnchorReviewPass(ctx, { now = Date.now(), limit = 1, review = executeReadOnlyReview, capture = captureSessionSnapshot, log = () => {} } = {}) {
  const settings = getSettings()
  const out = { reviewed: 0, confirmed: 0, dismissed: 0, held: 0, failed: 0 }
  if (!settings.sleepConsolidation || !settings.autoReviewAnchors || settings.autoLinkMode === 'off') return { ...out, skipped: 'disabled' }
  // 名称复核与承诺复核共用同一组节奏设置：每批条目数、以及"下一次再看这个会话"的间隔。
  // 之前的 5 分钟重排会被用户读成"后台一直在花钱"，现在默认 12 小时，间隔可自定义。
  const intervalMs = reviewIntervalMs(settings)
  const batch = reviewBatchSize(settings)
  const libraries = new Set(listLibrariesAll().filter(lib => !lib.archived).map(lib => lib.id))
  const archived = archivedSessionIdsOf(ctx)
  const claimed = new Set()
  const sessions = listSessionBindings().filter(binding => !isInternalSessionBinding(binding) && !binding.sessionGone
    && !binding.archived && !archived?.has(binding.sessionId) && libraries.has(binding.libraryId) && effectiveScope(binding).useLibrary)
    .sort((a, b) => String(a.anchorReviewRetryAt || '').localeCompare(String(b.anchorReviewRetryAt || ''))
      || String(b.lastTurnAt || '').localeCompare(String(a.lastTurnAt || '')))
  let scanned = 0
  for (const binding of sessions) {
    if (claimed.size >= Math.max(1, Math.floor(Number(limit) || 1)) || scanned >= 20) break
    if (claimed.has(binding.libraryId) || isConsolidating(binding.sessionId) || Date.parse(binding.anchorReviewRetryAt || '') > now) continue
    const activeAt = Math.max(...['lastTurnAt', 'lastInboundAt', 'lastAgentIdleAt'].map(key => Date.parse(binding[key] || '') || 0))
    let agent
    try { agent = ctx.get?.('agents')?.get?.(binding.sessionId) } catch {}
    if (agent?.status === 'running' || now - activeAt < settings.sleepAfterIdleMinutes * 60_000 || binding.inbound?.pending?.length && now - activeAt < 900_000) continue
    scanned++
    const exec = { agent: { session: { header: { id: binding.sessionId } } } }
    try {
      const generation = scopeGenerationOf(binding)
      const candidates = generateAnchorCandidates({ exec, libraryId: binding.libraryId })
      const entities = listEntities({ exec, libraryId: binding.libraryId }).items
      const index = loadPrivateIndex(binding.libraryId)
      const store = readAnchorReviews(binding.libraryId)
      const preparedRows = prepareAnchorReviewRows({ index, binding, sessionId: binding.sessionId })
      const pending = [
        ...entities.filter(entity => entity.status === 'provisional').map(entity => ({ entity, term: entity.name })),
        ...[...candidates.tiers.tier1, ...candidates.tiers.tier2].filter(row => !row.entityId && !row.draft).map(row => ({ term: row.term })),
      ].map(row => ({ ...row, snapshot: anchorReviewSnapshot({ ...row, index, binding, sessionId: binding.sessionId, preparedRows }) }))
        .filter(row => !anchorReviewResult(store, row.snapshot)).slice(0, batch)
      if (!pending.length) {
        setSessionBinding(binding.sessionId, { anchorReviewRetryAt: new Date(now + intervalMs).toISOString() })
        continue
      }
      // Reserve only a library with work. An unreadable old owner may yield to
      // another session in that library on the same sweep.
      const controller = new AbortController()
      let timer
      let captured
      try {
        captured = await Promise.race([capture(ctx, binding.sessionId, { signal: controller.signal }),
          new Promise(resolve => { timer = setTimeout(() => { controller.abort(); resolve({ ok: false, reasonCode: 'snapshot-timeout' }) }, 15_000) })])
      } finally { clearTimeout(timer) }
      if (!captured.ok) {
        if (isGoneSessionError(captured.error)) {
          setSessionBinding(binding.sessionId, {
            sessionGone: true, sessionGoneAt: new Date(now).toISOString(),
            anchorReviewRetryAt: null, anchorReviewAttempts: 0, lastAnchorReviewError: null,
            sleepRetryAt: null, sleepAttempts: 0, lastSleepError: null,
          })
          try { clearSessionState(binding.sessionId) } catch {}
          log(`anchor review dropped ${binding.sessionId}: the conversation no longer exists`)
          record({ kind: 'check', scope: 'private', libraryId: binding.libraryId, sessionId: binding.sessionId, ok: true,
            message: '对话已删除，跳过自动实体复核', detail: { reasonCode: 'session-gone' } })
          continue
        }
        setSessionBinding(binding.sessionId, { anchorReviewRetryAt: new Date(now + 3_600_000).toISOString(), lastAnchorReviewError: captured.reasonCode || 'snapshot-unavailable' })
        continue
      }
      claimed.add(binding.libraryId)
      setSessionBinding(binding.sessionId, { anchorReviewRetryAt: new Date(now + intervalMs).toISOString() })
      const isCurrent = () => getSettings().sleepConsolidation && getSettings().autoReviewAnchors
        && getSettings().autoLinkMode !== 'off' && getSessionBinding(binding.sessionId)?.libraryId === binding.libraryId
        && effectiveScope(getSessionBinding(binding.sessionId)).useLibrary
        && scopeGenerationOf(getSessionBinding(binding.sessionId)) === generation
        && listLibrariesAll().some(lib => lib.id === binding.libraryId && !lib.archived)
        && !archivedSessionIdsOf(ctx)?.has(binding.sessionId)
      if (!isCurrent()) continue
      const items = pending.map(packet)
      const answer = await review(ctx, { sessionId: binding.sessionId, items, evidence: [], events: captured.events || [], isCurrent,
        prompt: anchorReviewPrompt(items) })
      if (!answer?.ok) throw new Error(answer?.blockedReason || answer?.reasonCode || 'entity assertion review failed')
      if (!isCurrent()) continue
      const results = answer.results
      if (!Array.isArray(results) || results.length !== pending.length || new Set(results.map(row => row.assignedId)).size !== pending.length
        || results.some(row => !items.some(item => item.assignedId === row.assignedId) || !['confirm', 'dismiss', 'hold'].includes(row.result))) {
        throw new Error('entity assertion review did not cover the assigned batch')
      }
      for (let i = 0; i < pending.length; i++) {
        if (!isCurrent()) break
        const row = pending[i], result = results.find(item => item.assignedId === String(i))
        const currentEntity = row.entity ? listEntities({ exec, libraryId: binding.libraryId, entityId: row.entity.id }).items[0] : null
        if (row.entity && !currentEntity) continue
        const fresh = anchorReviewSnapshot({ index: loadPrivateIndex(binding.libraryId), entity: currentEntity, term: row.term, binding, sessionId: binding.sessionId })
        if (fresh.signature !== row.snapshot.signature) continue
        const untouched = () => {
          const latest = readAnchorReviews(binding.libraryId)
          return !anchorReviewResult(latest, row.snapshot) && !anchorReviewDraft(latest, row.snapshot)
        }
        if (!untouched()) continue
        const proofs = Array.isArray(result.evidence) ? result.evidence : []
        const proven = new Set(proofs.filter(proof => typeof proof.quote === 'string' && proof.quote.trim().length >= 8
          && proof.quote.length <= 1400 && mentionCount(proof.quote, row.term) > 0
          && items[i].evidence.some(item => item.memoryId === proof.memoryId && item.text.includes(proof.quote)))
          .map(proof => proof.memoryId))
        const complete = fresh.rows.some(item => proven.has(item.id)
          && (hasCompleteEntityName(row.term, item.title) || hasCompleteEntityName(row.term, item.content)))
        let decision = result.result
        if (!Number.isFinite(result.confidence) || result.confidence < .9) decision = 'hold'
        if (decision === 'confirm' && (proven.size < 2 || !complete || !['person', 'place', 'thing', 'org'].includes(result.kind)
          || currentEntity && currentEntity.kind !== result.kind)) decision = 'hold'
        if (decision === 'confirm') {
          const entity = currentEntity || createEntity({ exec, libraryId: binding.libraryId, name: row.term, kind: result.kind, origin: 'worker' })
          confirmEntities({ exec, libraryId: binding.libraryId, entityIds: [entity.id], by: 'worker',
            assertCurrent: () => {
              if (!isCurrent() || !untouched() || anchorReviewSnapshot({ index: loadPrivateIndex(binding.libraryId), entity: currentEntity, term: row.term,
                binding, sessionId: binding.sessionId }).signature !== row.snapshot.signature) throw new Error('entity assertion evidence changed')
            } })
          out.confirmed++
        } else if (decision === 'dismiss') out.dismissed++
        else out.held++
        saveAnchorReview(binding.libraryId, row.snapshot, decision, now)
        out.reviewed++
      }
      resetAnchorCandidatesCache()
      setSessionBinding(binding.sessionId, { lastAnchorReviewAt: new Date(now).toISOString(), lastAnchorReviewError: null, anchorReviewAttempts: 0 })
      record({ kind: 'check', scope: 'private', libraryId: binding.libraryId, sessionId: binding.sessionId, ok: true,
        message: `实体名称自动复核 · 确认 ${out.confirmed} / 忽略 ${out.dismissed} / 待补证 ${out.held}`, detail: { ...out } })
    } catch (error) {
      out.failed++
      const attempts = Math.min(6, Number(binding.anchorReviewAttempts || 0) + 1)
      const message = redactSecrets(String(error?.message || error)).slice(0, 500)
      setSessionBinding(binding.sessionId, { anchorReviewAttempts: attempts, lastAnchorReviewError: message,
        anchorReviewRetryAt: new Date(now + Math.min(60, 2 ** attempts) * 60_000).toISOString() })
      log('entity assertion review failed: ' + message)
      record({ kind: 'check', scope: 'private', libraryId: binding.libraryId, sessionId: binding.sessionId, ok: false,
        message: '实体名称自动复核失败，将退避重试', detail: { error: message } })
    }
  }
  return out
}
