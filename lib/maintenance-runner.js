import { getSettings, reviewIntervalMs, reviewBatchSize, listLibrariesAll, listSessionBindings, getSessionBinding, getLibrary, effectiveScope, loadPrivateIndex, isInternalSessionBinding } from './state.js'
import { commitmentOf, commitmentDueState, isOpenThread } from './commitment.js'
import { isMaintenanceEligible, visibleToSession, privateUpdate } from './memory.js'
import { validitySignals } from './freshness.js'
import { captureSessionSnapshot } from './consolidation-snapshot.js'
import { scopeGenerationOf } from './consolidation-ledger.js'
import { record } from './activity-log.js'
import { tokenize } from './text-retrieval.js'
import { executeReadOnlyReview, MAINTENANCE_RESULTS } from './maintenance-review.js'
import { loadMaintenanceLedger, syncMaintenanceCandidates, fairMaintenanceItems, claimMaintenanceItem, patchMaintenanceItem, deferMaintenanceItem, maintenanceEntryRevision, maintenanceEffectRevision, evidenceRevision, maintenanceStatus } from './maintenance-ledger.js'
export { maintenanceStatus } from './maintenance-ledger.js'

const DAY = 86_400_000
const iso = now => new Date(now).toISOString()
const bindingOf = sessionId => { const binding = getSessionBinding(sessionId); return binding ? { ...binding, sessionId } : null }
function archivedSessions(ctx) {
  try { return new Set(ctx?.get?.('workspaceRegistry')?.archivedSessionIds || []) } catch { return new Set() }
}
function sessionAllowed(ctx, binding, libraryId, entry, now, { allowExpired = false } = {}) {
  return Boolean(binding?.sessionId && binding.libraryId === libraryId && !isInternalSessionBinding(binding) && !binding.sessionGone && !binding.archived && entry?.marginalized !== true
    && !archivedSessions(ctx).has(binding.sessionId) && getLibrary(libraryId)?.archived !== true
    && effectiveScope(binding).useLibrary && isMaintenanceEligible(allowExpired && entry?.status === 'expired' ? { ...entry, status: 'active' } : entry, { now, automatic: true })
    && entry.visibility !== 'secret' && !['never_say', 'only_if_asked'].includes(entry.disclosure)
    && visibleToSession(entry, binding.sessionId, binding))
}
function reasonsFor(entry, now) {
  const reasons = []
  const commitment = commitmentOf(entry)
  if (commitment?.status === 'open') reasons.push(commitmentDueState(commitment, { now }).overdue ? 'commitment-overdue' : 'commitment-review')
  if (!commitment && isOpenThread(entry) && now - Date.parse(entry.updatedAt || entry.createdAt || '') >= 3 * DAY) reasons.push('open-loop-review')
  if (validitySignals(entry, { now }).reasons.some(reason => reason.startsWith('valid-to-past:'))) reasons.push('validity-ended')
  return reasons
}

function currentScope(ctx, item, generation, now, { allowClosed = false } = {}) {
  const binding = bindingOf(item.sessionId)
  const entry = loadPrivateIndex(item.libraryId).entries[item.memoryId]
  return Boolean(entry && getSettings().sleepConsolidation === true && sessionAllowed(ctx, binding, item.libraryId, entry, now, { allowExpired: allowClosed })
    && scopeGenerationOf(binding) === generation && (allowClosed || maintenanceEntryRevision(entry) === item.entryRevision))
}

// Only source user/assistant messages are evidence. Tool output, plugin injection,
// directory refs and request headers can never establish completion.
export function sourceEvidence(events, sessionId, entry, { maxEvents = 60, maxChars = 18_000 } = {}) {
  const terms = tokenize(commitmentOf(entry)?.action || entry.title || entry.content || '').filter(term => term.length > 1)
  const rows = []
  for (const event of events || []) {
    if (!Number.isSafeInteger(event?.seq) || event.seq < 0 || !['user/message', 'assistant/message'].includes(event.type)) continue
    const user = event.type === 'user/message'
    const message = user ? event.data : event.data?.message
    const eventContext = message?.context || event.data?.context || event.context
    if (eventContext && (!visibleToSession({ context: eventContext }, sessionId, { memoryContext: entry.context || {} }) || !visibleToSession(entry, sessionId, { memoryContext: eventContext }))) continue
    const source = message?.source || event.data?.source
    if (user && source?.kind !== 'user') continue
    if (!user && source?.kind && !['model', 'assistant'].includes(source.kind)) continue
    const blocks = message?.content
    if (!Array.isArray(blocks)) continue
    const text = blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
    if (!text.trim() || /<\/?(?:memory|memory-guide|memu|private-memory)|\[memory[ -](?:directory|anchor)|sourceTranscript|assignedId/i.test(text)) continue
    // Preserve complete source messages, never silently truncate a proof quote.
    if (text.length > 5000) continue
    const lower = text.toLowerCase()
    if (terms.length && !terms.some(term => lower.includes(term.toLowerCase()))) continue
    rows.push({ sessionId, seq: event.seq, role: user ? 'user' : 'assistant', text })
  }
  let chars = 0
  return rows.reverse().filter(row => { if (chars + row.text.length > maxChars) return false; chars += row.text.length; return true }).slice(0, maxEvents).reverse()
}

export function supportsMaintenanceClosure(entry, result, proofs, evidence) {
  if (!['done', 'cancelled', 'expired'].includes(result) || !Array.isArray(proofs) || !proofs.length) return false
  const action = commitmentOf(entry)?.action || entry.title || entry.content || ''
  const terms = tokenize(action).filter(term => term.length > 1)
  return proofs.some(proof => {
    if (!proof || typeof proof.quote !== 'string' || proof.quote.trim().length < 8 || proof.quote.length > 1500 || !Number.isSafeInteger(proof.seq)) return false
    const source = evidence.find(row => row.sessionId === proof.sessionId && row.seq === proof.seq && row.text.includes(proof.quote))
    if (!source || source.role !== 'user') return false
    const quote = proof.quote.trim()
    // Check the complete source: a selected affirmative fragment cannot elide its context.
    if (/[?？]|\b(?:if|will|would|planning|tomorrow|example|pretend)\b|如果|假如|要是|打算|准备|预计|明天|将会|示例|假设|测试文本|测试句/i.test(source.text)) return false
    if (result === 'cancelled' && /\b(?:not|never|haven't|hasn't|didn't)\b|没有取消|未取消|没取消|没有作废|未作废|不是/i.test(source.text)) return false
    if (result === 'expired' && /\b(?:not|never|haven't|hasn't|didn't)\b|没有过期|未过期|没过期|没有失效|未失效|没有作废|未作废|不是/i.test(source.text)) return false
    // A substring cannot hide a negation or another subject in its source.
    if (/\b(?:you said|you claimed|assistant said|example|pretend)\b|你说|你刚说|声称|据说|好像|似乎|示例|假设/i.test(source.text)) return false
    const matched = new Set(terms.filter(term => quote.toLowerCase().includes(term.toLowerCase())))
    if (matched.size < Math.max(1, Math.ceil(new Set(terms).size * 0.7))) return false
    if (result === 'done' && /\b(?:not|never|haven't|hasn't|didn't|cannot|can't|couldn't|unfinished)\b|没|未|尚|无法|不能|不曾/i.test(source.text)) return false
    if (/[?？]|\b(?:if|will|would|plan|planning|tomorrow|example|pretend)\b|如果|假如|要是|打算|准备|预计|示例|假设/i.test(quote)) return false
    if (!terms.length || !terms.some(term => quote.toLowerCase().includes(term.toLowerCase()))) return false
    if (result === 'done') return !/\b(?:not|never|haven't|hasn't|didn't|cannot|can't|couldn't|failed|pending|unfinished)\b|没|未|尚|无法|不能|未能|不曾/i.test(quote)
      && /\b(?:completed|finished|delivered|shipped|sent|paid|resolved|done)\b|完成了|已完成|做完了|已做完|已交付|已经交付|已发送|已解决|已经完成/i.test(quote)
    if (result === 'cancelled') return !/\b(?:not|never|haven't|hasn't|didn't)\b|没有取消|未取消|没取消/i.test(quote)
      && /\b(?:cancelled|canceled|abandoned)\b|已取消|取消了|不做了|已作废|作废了/i.test(quote)
    return /\b(?:expired unfulfilled|expired unfinished|lapsed unfulfilled)\b|已过期未完成|到期作废|过期未兑现|承诺已失效/i.test(quote)
  })
}

async function gatherEvidence(ctx, item, entry, bindings, now, snapshots) {
  const eligible = bindings.filter(binding => sessionAllowed(ctx, binding, item.libraryId, entry, now))
    .sort((a, b) => Number(b.sessionId === item.sessionId) - Number(a.sessionId === item.sessionId) || (Date.parse(b.lastTurnAt || '') || 0) - (Date.parse(a.lastTurnAt || '') || 0))
  const evidence = []
  const sources = []
  let reviewSource = null
  for (const binding of eligible.slice(0, 4)) {
    const generation = scopeGenerationOf(binding)
    const key = JSON.stringify([binding.sessionId, generation])
    let captured = snapshots.get(key)
    if (!captured) {
      const abort = new AbortController()
      let timer
      try {
        captured = await Promise.race([captureSessionSnapshot(ctx, binding.sessionId, { signal: abort.signal }), new Promise(resolve => { timer = setTimeout(() => { abort.abort(); resolve({ ok: false, reasonCode: 'snapshot-timeout' }) }, 15_000) })])
      } finally { clearTimeout(timer) }
      snapshots.set(key, captured)
    }
    if (!sessionAllowed(ctx, bindingOf(binding.sessionId), item.libraryId, entry, now) || scopeGenerationOf(bindingOf(binding.sessionId)) !== generation) continue
    if (!captured.ok) { sources.push({ sessionId: binding.sessionId, generation, unavailable: captured.reasonCode || 'snapshot-unavailable' }); continue }
    sources.push({ sessionId: binding.sessionId, generation })
    if (!reviewSource) reviewSource = { sessionId: binding.sessionId, generation, events: captured.events }
    evidence.push(...sourceEvidence(captured.events, binding.sessionId, entry, { maxEvents: 30, maxChars: 6000 }))
  }
  return { evidence, reviewSource, sources }
}

function settledPatch(now, result, extra = {}) {
  return { state: 'settled', result, lastReviewedAt: iso(now), nextReviewAt: iso(now + reviewIntervalMs()), lease: null, retryAt: null, attempts: 0, applyIntent: null, blockedReason: null, lastError: null, ...extra }
}

// 一批条目共用一个只读子会话：同一份 transcript 行只传一次，逐条仍按 assignedId 取结论。
function mergeEvidence(rows) {
  const seen = new Set()
  const out = []
  for (const row of rows) {
    const key = row.sessionId + '\u0000' + row.seq
    if (seen.has(key)) continue
    seen.add(key)
    out.push(row)
  }
  return out
}

// 全局攒批闸门：距上次真正复核过了间隔，或者待复核条目已经攒够一批，才发起一次。
function lastReviewAt(ledger) {
  let latest = 0
  for (const item of Object.values(ledger.items)) {
    const at = Date.parse(item.lastReviewedAt || '') || 0
    if (at > latest) latest = at
  }
  return latest
}

// Replay only an already-recorded effect, never a model judgement without proof.
// The pre/post fingerprints make a crash after privateUpdate idempotently visible.
function recoverAppliedIntents(ctx, now) {
  let recovered = 0
  for (const item of Object.values(loadMaintenanceLedger().items)) {
    const intent = item.applyIntent
    if (!intent || Date.parse(item.lease?.until || '') > now) continue
    const entry = loadPrivateIndex(item.libraryId).entries[item.memoryId]
    if (!entry || !currentScope(ctx, item, intent.scopeGeneration, now, { allowClosed: true })) continue
    if (maintenanceEffectRevision(entry) === intent.afterRevision) {
      patchMaintenanceItem(item.key, item.lease?.jobId, settledPatch(now, intent.result, { recovered: true }))
      recovered++
    } else if (maintenanceEntryRevision(entry) !== item.entryRevision) {
      patchMaintenanceItem(item.key, item.lease?.jobId, { applyIntent: null, lease: null, state: 'pending', nextReviewAt: iso(now), result: 'revision-changed' })
    }
  }
  return recovered
}

export async function runMaintenancePass(ctx, { now = Date.now(), limit = null, review = executeReadOnlyReview, log = () => {} } = {}) {
  now = new Date(now).getTime()
  const out = { scanned: 0, queued: 0, checked: 0, reviewed: 0, applied: 0, deferred: 0, blocked: 0, failed: 0, recovered: 0, rows: [] }
  // Share fixed snapshots only within this pass and authorization generation.
  // An unavailable old session must not be cold-read again for every memory.
  const snapshots = new Map()
  const report = (item, result, deferred = null, stage = null) => {
    const cause = deferred?.blockedReason || deferred?.result || null
    out.rows.push({ libraryId: item.libraryId, memoryId: item.memoryId, reason: item.reason, result })
    record({ kind: 'check', scope: 'private', libraryId: item.libraryId, sessionId: item.sessionId, ok: !['failed', 'blocked'].includes(result),
      message: '维护复查 · ' + result + (cause && cause !== result ? ' · ' + cause : ''),
      detail: { id: item.memoryId, reason: item.reason, result, ...(['create', 'restrict', 'observe', 'followup', 'wait', 'parse'].includes(stage) ? { stage } : {}), ...(deferred ? {
        state: deferred.state, reviewResult: deferred.result, blockedReason: deferred.blockedReason,
        nextReviewAt: deferred.nextReviewAt, retryAt: deferred.retryAt,
      } : {}) } })
  }
  try {
    out.recovered = recoverAppliedIntents(ctx, now)
    const bindings = listSessionBindings().sort((a, b) => (Date.parse(b.lastTurnAt || '') || 0) - (Date.parse(a.lastTurnAt || '') || 0))
    const candidates = []
    const scannedLibraries = []
    for (const library of listLibrariesAll()) {
      if (library.archived) {
        for (const item of Object.values(loadMaintenanceLedger().items).filter(item => item.libraryId === library.id && item.state !== 'settled')) candidates.push({ libraryId: item.libraryId, memoryId: item.memoryId, reason: item.reason, entryRevision: item.entryRevision, blockedReason: 'library-archived' })
        continue
      }
      const index = loadPrivateIndex(library.id)
      scannedLibraries.push(library.id)
      for (const [memoryId, entry] of Object.entries(index.entries)) {
        out.scanned++
        // Ineligible data is never handed to a child. Existing ledger metadata is
        // retained as blocked rather than silently reviving or claiming closure.
        const reasons = reasonsFor(entry, now)
        for (const reason of reasons) {
          const binding = bindings.find(binding => sessionAllowed(ctx, binding, library.id, entry, now))
          const eligible = entry.marginalized !== true && isMaintenanceEligible(entry, { now, automatic: true }) && entry.visibility !== 'secret' && !['never_say', 'only_if_asked'].includes(entry.disclosure)
          candidates.push({ libraryId: library.id, memoryId, reason, entryRevision: maintenanceEntryRevision(entry), sessionId: binding?.sessionId || null, blockedReason: !eligible ? 'entry-ineligible' : !binding ? 'no-eligible-session' : null })
        }
      }
    }
    const ledger = syncMaintenanceCandidates(candidates, { now, scannedLibraries })
    out.queued = candidates.length
    if (getSettings().sleepConsolidation !== true) return { ...out, skipped: 'disabled' }
    const settings = getSettings()
    const intervalMs = reviewIntervalMs(settings)
    const batch = reviewBatchSize(settings)
    // 显式 limit 的调用（人工触发/测试）按参数走；常规清扫按设置的每批条目数走。
    const manual = Number.isFinite(Number(limit)) && Number(limit) > 0
    const wanted = manual ? Math.max(1, Math.floor(Number(limit))) : batch
    const selected = fairMaintenanceItems(ledger, { now, limit: wanted })
    // 攒批闸门：没攒够一批、也还没到间隔，就不开新的只读子会话。这条是"别每五分钟
    // 花一次钱"的落点——复核改为按批 + 按间隔，而不是跟着清扫节拍。
    if (!selected.length) return out
    if (!manual && selected.length < batch && now - lastReviewAt(ledger) < intervalMs) {
      out.skipped = 'awaiting-batch'
      return out
    }
    const prepared = []
    for (const candidate of selected) {
      let item = claimMaintenanceItem(candidate.key, { now, entryRevision: candidate.entryRevision })
      if (!item) continue
      out.checked++
      try {
        const entry = loadPrivateIndex(item.libraryId).entries[item.memoryId]
        let generation = scopeGenerationOf(bindingOf(item.sessionId))
        if (!currentScope(ctx, item, generation, now)) { const deferred = deferMaintenanceItem(item, { now, blockedReason: 'scope-changed', intervalMs }); out.blocked++; report(item, 'blocked', deferred); continue }
        const gathered = await gatherEvidence(ctx, item, entry, bindings, now, snapshots)
        const isCurrent = () => currentScope(ctx, item, generation, now) && gathered.sources.every(source => {
          const binding = bindingOf(source.sessionId)
          return scopeGenerationOf(binding) === source.generation && sessionAllowed(ctx, binding, item.libraryId, loadPrivateIndex(item.libraryId).entries[item.memoryId], now)
        })
        if (!isCurrent()) { const deferred = deferMaintenanceItem(item, { now, blockedReason: 'scope-changed', intervalMs }); out.blocked++; report(item, 'blocked', deferred); continue }
        // Evidence and the inherited route must belong to a readable session.
        // Keep an already-prepared effect tied to its original authorization.
        if (!item.applyIntent && gathered.reviewSource && gathered.reviewSource.sessionId !== item.sessionId) {
          item = patchMaintenanceItem(item.key, item.lease.jobId, { sessionId: gathered.reviewSource.sessionId })
          if (!item) continue
          generation = gathered.reviewSource.generation
        }
        const evidenceHash = evidenceRevision(gathered.evidence)
        if (gathered.sources.length && gathered.sources.every(source => source.unavailable)) {
          const deferred = deferMaintenanceItem(item, { now, retry: true, result: 'snapshot-unavailable', error: 'snapshot-unavailable', intervalMs }); out.failed++; report(item, 'failed', deferred); continue
        }
        if (item.applyIntent) {
          const intent = item.applyIntent
          const proofSource = gathered.evidence.find(source => source.role === 'user' && source.sessionId === intent.proof.sessionId && source.seq === intent.proof.seq && evidenceRevision(source.text) === intent.proof.sourceHash)
          if (intent.scopeGeneration !== generation || intent.evidenceHash !== evidenceHash || !proofSource || !intent.update
            || maintenanceEffectRevision({ ...entry, ...intent.update, ...(intent.update.commitment ? { openLoop: false } : {}) }) !== intent.afterRevision) {
            patchMaintenanceItem(item.key, item.lease.jobId, { applyIntent: null })
            const deferred = deferMaintenanceItem(item, { now, retry: true, result: 'prepared-evidence-changed', error: 'prepared-evidence-changed', intervalMs }); out.failed++; report(item, 'failed', deferred); continue
          }
          await privateUpdate({ exec: { agent: { session: { header: { id: item.sessionId } } } }, libraryId: item.libraryId, id: item.memoryId, ...intent.update, expectedRevision: item.entryRevision, expectedScopeGeneration: generation })
          const updated = loadPrivateIndex(item.libraryId).entries[item.memoryId]
          if (!currentScope(ctx, item, generation, now, { allowClosed: true }) || maintenanceEffectRevision(updated) !== intent.afterRevision) throw new Error('apply-readback-mismatch')
          patchMaintenanceItem(item.key, item.lease.jobId, settledPatch(now, intent.result, { reviewedEvidence: evidenceHash, recovered: true }))
          out.recovered++; report(item, intent.result); continue
        }
        const alreadyReviewed = Object.values(loadMaintenanceLedger().items).some(other => other.libraryId === item.libraryId && other.memoryId === item.memoryId && other.entryRevision === item.entryRevision && other.reviewedEvidence === evidenceHash)
        if (!gathered.evidence.length || evidenceHash === item.reviewedEvidence || alreadyReviewed) {
          const deferred = deferMaintenanceItem(item, { now, result: gathered.evidence.length ? 'unchanged-evidence' : 'insufficient_evidence', evidenceHash, intervalMs })
          out.deferred++; report(item, 'deferred', deferred); continue
        }
        prepared.push({ item, entry, generation, evidence: gathered.evidence, evidenceHash, events: gathered.reviewSource?.events || [], isCurrent })
      } catch (error) {
        // Preserve applyIntent on uncertain cross-file effects; a later lease
        // recovery checks the exact post revision before ever running a model.
        const deferred = deferMaintenanceItem(item, { now, retry: true, result: 'apply-or-review-failed', error: error?.code || 'maintenance-failed', intervalMs })
        out.failed++; report(item, 'failed', deferred)
      }
    }
    if (!prepared.length) {
      out.blocked = Math.max(out.blocked, maintenanceStatus({ now }).blocked)
      return out
    }
    // 一次只读子会话吃下整批：共享同一份 sourceTranscript，结果按 assignedId 逐条验收，
    // 任何一条都不因为"和别的条目同批"而放松证据门槛。
    out.reviewed += prepared.length
    const lead = prepared.find(row => row.events.length) || prepared[0]
    const answer = await review(ctx, {
      sessionId: lead.item.sessionId,
      items: prepared.map(({ item, entry }) => ({ assignedId: item.key, memoryId: item.memoryId, libraryId: item.libraryId, entryRevision: item.entryRevision, reason: item.reason, context: entry.context || {}, title: entry.title || '', content: entry.content || '', commitment: commitmentOf(entry) })),
      evidence: mergeEvidence(prepared.flatMap(row => row.evidence)),
      events: lead.events,
      isCurrent: () => prepared.every(row => row.isCurrent()),
    })
    if (!answer?.ok) {
      // 一次失败只说明这一批没拿到结论：整批按同一原因延后，而不是每条各开一次子会话。
      for (const { item } of prepared) {
        const deferred = deferMaintenanceItem(item, { now, retry: !answer?.blockedReason, blockedReason: answer?.blockedReason, result: answer?.reasonCode || answer?.blockedReason || 'review-failed', error: answer?.reasonCode || answer?.blockedReason || 'review-failed', intervalMs })
        if (answer?.blockedReason) out.blocked++; else out.failed++
        report(item, answer?.blockedReason ? 'blocked' : 'failed', deferred, answer?.stage)
      }
      out.blocked = Math.max(out.blocked, maintenanceStatus({ now }).blocked)
      return out
    }
    for (const row of prepared) {
      const { item, entry, generation, evidenceHash, isCurrent } = row
      const sources = row.evidence
      try {
        const results = answer.results?.filter(result => result?.assignedId === item.key) || []
        const result = results[0]
        if (results.length !== 1 || result.libraryId !== item.libraryId || result.entryRevision !== item.entryRevision || !MAINTENANCE_RESULTS.includes(result.result)) {
          const deferred = deferMaintenanceItem(item, { now, retry: true, result: 'missing-or-invalid-result', intervalMs }); out.failed++; report(item, 'failed', deferred); continue
        }
        if (!isCurrent()) { const deferred = deferMaintenanceItem(item, { now, retry: true, result: 'revision-or-scope-changed', intervalMs }); out.failed++; report(item, 'failed', deferred); continue }
        if (!['done', 'cancelled', 'expired'].includes(result.result)) {
          const deferred = deferMaintenanceItem(item, { now, result: result.result, evidenceHash, intervalMs, modelReviewed: true }); out.deferred++; report(item, result.result, deferred); continue
        }
        if (!supportsMaintenanceClosure(entry, result.result, result.evidence, sources)) {
          const confirmation = result.evidence?.some(proof => sources.some(source => source.role === 'assistant' && source.sessionId === proof.sessionId && source.seq === proof.seq && source.text.includes(proof.quote)))
          const pendingResult = confirmation ? 'needs_confirmation' : 'insufficient_evidence'
          const deferred = deferMaintenanceItem(item, { now, result: pendingResult, evidenceHash, intervalMs, modelReviewed: true }); out.deferred++; report(item, pendingResult, deferred); continue
        }
        const commitment = commitmentOf(entry)
        const proof = result.evidence.find(proof => supportsMaintenanceClosure(entry, result.result, [proof], sources))
        // A user can close a legacy loop without inventing a commitment.
        const update = commitment
          ? { commitment: { ...commitment, status: result.result, closed_by: proof.sessionId, evidence_seq: proof.seq } }
          : item.reason === 'open-loop-review' ? { openLoop: false }
            : result.result === 'expired' ? { status: 'expired' } : null
        if (!update) { const deferred = deferMaintenanceItem(item, { now, result: 'needs_confirmation', evidenceHash, intervalMs, modelReviewed: true }); out.deferred++; report(item, 'needs_confirmation', deferred); continue }
        const afterRevision = maintenanceEffectRevision({ ...entry, ...update, ...(commitment ? { openLoop: false } : {}) })
        const proofSource = sources.find(source => source.sessionId === proof.sessionId && source.seq === proof.seq)
        const applyIntent = { result: result.result, scopeGeneration: generation, afterRevision, evidenceHash, update, proof: { sessionId: proof.sessionId, seq: proof.seq, quoteHash: evidenceRevision(proof.quote), sourceHash: evidenceRevision(proofSource.text) } }
        if (!patchMaintenanceItem(item.key, item.lease.jobId, { applyIntent })) throw new Error('lease-lost')
        if (!isCurrent() || loadMaintenanceLedger().items[item.key]?.lease?.jobId !== item.lease.jobId) throw new Error('revision-or-scope-changed')
        await privateUpdate({ exec: { agent: { session: { header: { id: item.sessionId } } } }, libraryId: item.libraryId, id: item.memoryId, ...update, expectedRevision: item.entryRevision, expectedScopeGeneration: generation })
        const updated = loadPrivateIndex(item.libraryId).entries[item.memoryId]
        if (!currentScope(ctx, item, generation, now, { allowClosed: true }) || maintenanceEffectRevision(updated) !== afterRevision) throw new Error('apply-readback-mismatch')
        if (!patchMaintenanceItem(item.key, item.lease.jobId, settledPatch(now, result.result, { reviewedEvidence: evidenceHash }))) throw new Error('lease-lost-after-write')
        out.applied++; report(item, result.result)
      } catch (error) {
        const deferred = deferMaintenanceItem(item, { now, retry: true, result: 'apply-or-review-failed', error: error?.code || 'maintenance-failed', intervalMs })
        out.failed++; report(item, 'failed', deferred)
      }
    }
    out.blocked = Math.max(out.blocked, maintenanceStatus({ now }).blocked)
    return out
  } catch {
    log('maintenance pass failed; pending ledger preserved')
    try { ctx?.logger?.warn?.('dsh-memu-memory: maintenance pass failed; pending ledger preserved') } catch {}
    return { ...out, failed: out.failed + 1, error: 'maintenance-pass-failed' }
  }
}
