/**
 * Application boundary for consolidation lease and settlement orchestration.
 *
 * The ledger module owns the locked JSON file. This service owns the run-level
 * policy around it: lease duration, conflict results, monotonic sleep cursors,
 * retry/defer accounting, carry-forward candidates and post-settlement hooks.
 * Every state, worker and host capability is injected so this module cannot
 * import private.js or state.js and form a dependency cycle.
 */
export const CONSOLIDATION_LEASE_GRACE_MS = 90_000

export function createConsolidationRunService(dependencies = {}) {
  const {
    beginJob,
    completeJob,
    failJob,
    deferJob,
    releaseEntityReviewJob,
    recoverStaleJobs,
    recordOperation,
    skipRange,
    getSessionBinding,
    setSessionBinding,
    clearConsolidationPause,
    recordEpochProgress,
    planCarryCandidates,
    setCarryCandidates,
    autoLinkPrivateMemories,
    recordDiagnostic,
    warn,
    carryMaxWindows = 2,
  } = dependencies

  const required = {
    beginJob,
    completeJob,
    failJob,
    deferJob,
    releaseEntityReviewJob,
    recoverStaleJobs,
    recordOperation,
    skipRange,
    getSessionBinding,
    setSessionBinding,
    clearConsolidationPause,
    recordEpochProgress,
    planCarryCandidates,
    setCarryCandidates,
    autoLinkPrivateMemories,
    recordDiagnostic,
    warn,
  }
  for (const [name, value] of Object.entries(required)) {
    if (typeof value !== 'function') throw new TypeError(`createConsolidationRunService requires ${name}`)
  }

  function guard(action, fallback = null) {
    try {
      return action()
    } catch (error) {
      try { warn('consolidation ledger: ' + String(error?.message || error)) } catch {}
      return fallback
    }
  }

  function leaseMsForBudget(budgetMs) {
    const budget = Number(budgetMs)
    if (!Number.isFinite(budget) || budget <= 0) throw new TypeError('leaseMsForBudget requires a positive budget')
    return Math.floor(budget) + CONSOLIDATION_LEASE_GRACE_MS
  }

  /**
   * A cursor can only move forward. A manual tail recheck may select an older
   * range than the already settled tail, and writing it back would regress
   * lastSleepSeq.
   */
  function advanceCursor(sessionId, seq, patch = {}) {
    const next = Number(seq)
    if (!Number.isSafeInteger(next) || next < 0) return null
    const current = (() => {
      try { return Number(getSessionBinding(sessionId)?.lastSleepSeq) } catch { return NaN }
    })()
    const value = Number.isSafeInteger(current) && current >= 0 ? Math.max(current, next) : next
    setSessionBinding(sessionId, { lastSleepSeq: value, ...patch })
    return value
  }

  function recoverStaleLeases() {
    return guard(() => recoverStaleJobs(), []) || []
  }

  /**
   * Claim the session lease. Recovery margin always follows the execution
   * budget (+90s) so a killed process does not block retries for 15 minutes.
   * The returned failures are complete use-case results with the public reason
   * codes and fields consumed by callers.
   */
  function beginLease({
    sessionId,
    jobId,
    snapshot,
    binding,
    budgetMs,
    kind = 'consolidate',
    expectedExternalFoldVersion = null,
    now = Date.now(),
  }) {
    const begun = guard(() => beginJob({
      sessionId,
      jobId,
      snapshot,
      binding,
      leaseMs: leaseMsForBudget(budgetMs),
      kind,
      expectedExternalFoldVersion,
      now,
    }))
    if (!begun) {
      return {
        ok: false, sessionId, settled: false, retryable: true, reasonCode: 'ledger-unavailable',
        error: 'the consolidation lease could not be persisted; no worker was created',
      }
    }
    if (begun.ok === true) return { ...begun, ok: true }
    if (begun.reasonCode === 'external-fold-changed') {
      return {
        ok: false, sessionId, running: false, settled: false, retryable: true, reasonCode: 'external-fold-changed',
        error: 'an external history fold changed after this consolidation snapshot was captured; the stale snapshot was not dispatched',
      }
    }
    if (begun.reasonCode === 'external-fold-held') {
      return {
        ok: false, sessionId, running: true, settled: false, reasonCode: 'external-fold-held',
        error: 'an external history fold holds this session until ' + new Date(begun.leaseUntil).toISOString() + '; consolidation was not started',
      }
    }
    return {
      ok: false, sessionId, running: true, settled: false, reasonCode: 'lease-held',
      error: 'this session already holds a consolidation lease (' + String(begun.jobId) + ' until ' + new Date(begun.leaseUntil).toISOString() + '); the previous run is still unaccounted for — the lease self-heals when it expires, then the range is retried on the next sweep',
    }
  }

  /**
   * Terminal policy skip (no value / small talk). The checked range advances in
   * the ledger and the legacy cursor advances with it so the same greetings do
   * not become permanent backlog.
   */
  function skipWindow({ sessionId, snapshot, reasonCode = 'no-value' }) {
    guard(() => skipRange({ sessionId, snapshot, reasonCode }))
    return advanceCursor(sessionId, snapshot.throughSeq)
  }

  function failLease(args) {
    return guard(() => failJob(args))
  }

  function releaseEntityReviewLease({ sessionId, jobId }) {
    return guard(() => releaseEntityReviewJob({ sessionId, jobId }))
  }

  function deferWindow({ sessionId, jobId, decision, snapshot }) {
    const reasonCode = decision.reasonCode || 'window-deferred'
    guard(() => deferJob({ sessionId, jobId, reasonCode, error: decision.error || null }))
    return {
      ok: false, sessionId, settled: false, deferred: true, retryable: true,
      status: 'deferred', reasonCode, snapshot,
      error: decision.error || 'consolidation worker deferred this window',
    }
  }

  /**
   * Credit a verified receipt. forever failures/deferrals never call this, and
   * a stale or non-advanced ledger completion stops before any cursor/hook side
   * effect. Post-settlement work is intentionally best-effort and cannot turn a
   * verified window into a failed one.
   */
  async function settleReceipt({
    sessionId,
    jobId,
    snapshot,
    operationKey,
    decision,
    route,
    accounting,
    workerMode,
    mustCover,
    binding,
    index,
  }) {
    const completion = guard(() => completeJob({
      sessionId,
      jobId,
      snapshot,
      covered: decision.covered,
      status: decision.status,
      outcome: decision.outcome,
      reasonCode: decision.reasonCode,
      retryable: decision.retryable === true,
      counts: decision.counted,
      receipt: decision.receipt,
    }))
    if (!completion?.advanced) return { completion, advanced: false }

    clearConsolidationPause(sessionId, route, accounting.measurement.logicalToolCalls > 0 || accounting.measurement.toolEvents > 0)
    advanceCursor(sessionId, snapshot.throughSeq, {
      consolidationSingleOnly: false,
      lastConsolidationCompletedAt: new Date().toISOString(),
      lastSleepError: null,
      sleepAttempts: 0,
      sleepRetryAt: null,
    })
    let epoch = null
    if (workerMode) {
      epoch = recordEpochProgress({ sessionId }, { settled: true, progress: false })
      setSessionBinding(sessionId, { consolidationPending: null })
    }

    const writtenIds = [...(decision.createdIds || []), ...(decision.updatedIds || []), ...(decision.heldIds || [])]
    const carryPlan = planCarryCandidates(mustCover, writtenIds, index, { sessionId, binding })
    guard(() => setCarryCandidates(sessionId, carryPlan.deferred))
    if (carryPlan.expired.length > 0 || carryPlan.deferred.some((candidate) => candidate.carried === true)) {
      recordDiagnostic({
        level: carryPlan.expired.length > 0 ? 'warn' : 'info',
        scope: 'workers',
        code: carryPlan.expired.length > 0 ? 'CONSOLIDATION_CARRY_EXPIRED' : 'CONSOLIDATION_CARRY_DEFERRED',
        message: carryPlan.expired.length > 0
          ? `整理顺延候选超过上限，已丢弃 ${carryPlan.expired.length} 条`
          : `整理必写候选仍有 ${carryPlan.deferred.filter((candidate) => candidate.carried === true).length} 条未覆盖，继续顺延`,
        detail: {
          deferred: carryPlan.deferred.length,
          carried: carryPlan.deferred.filter((candidate) => candidate.carried === true).length,
          expired: carryPlan.expired.length,
          maxWindows: carryMaxWindows,
        },
        hint: '顺延候选会带着原始事件时间进入下一窗；连续多窗仍未覆盖的候选会被丢弃并留在这里，避免旧候选永久占位或被写成当前日期。',
        source: 'consolidation',
        operation: 'consolidation',
        context: { sessionId },
        alert: false,
      })
    }
    guard(() => recordOperation({ sessionId, key: operationKey, outcome: decision.status, ids: writtenIds }))

    const linkIds = [...(decision.createdIds || []), ...(decision.updatedIds || [])]
    if (linkIds.length) {
      try {
        await autoLinkPrivateMemories({ libraryId: binding.libraryId, sessionId, ids: linkIds })
      } catch (error) {
        try { warn('private auto-link after consolidation skipped: ' + String(error?.message || error)) } catch {}
      }
    }
    return { completion, advanced: true, carryPlan, epoch }
  }

  return Object.freeze({
    leaseMsForBudget,
    advanceCursor,
    recoverStaleLeases,
    beginLease,
    skipWindow,
    failLease,
    releaseEntityReviewLease,
    deferWindow,
    settleReceipt,
  })
}
