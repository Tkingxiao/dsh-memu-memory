import { getSettings, listSessionBindings, pruneSessionBindings } from './state.js'
import { gcTurnLogs, listOrphanTurnLogs, deleteOrphanTurnLog } from './turn-log.js'
import { pruneSettledMaintenanceItems } from './maintenance-ledger.js'
import { sessionState, clearSessionState } from './consolidation-ledger.js'
import { pruneVectorArtifacts } from './vector-profile.js'
import { pruneRtArtifacts } from './rt-index-retention.js'
import path from 'node:path'
import { dataDir, readFailure } from './paths.js'

const DAY = 86_400_000

function notify(log, text) {
  try { log?.(text) } catch {}
}

function disabled(reason = 'disabled') {
  return { skipped: reason, candidates: [], removed: [] }
}

function busySession(ctx, sessionId, now) {
  try {
    const ledger = sessionState(sessionId)
    if ((Number(ledger?.inflight?.leaseUntil) || 0) > now) return true
  } catch {
    return true
  }
  // If the host agent registry is unavailable, liveness is unknown; fail safe.
  let agents
  try { agents = ctx?.get?.('agents') } catch { return true }
  if (!agents || typeof agents.get !== 'function') return true
  try { return Boolean(agents.get(sessionId)) } catch { return true }
}

function runStep(name, fn, errors, log) {
  try { return fn() } catch (error) {
    const message = String(error?.message || error)
    errors.push({ step: name, error: message })
    notify(log, `retention ${name} failed: ${message}`)
    return { error: message, candidates: [], removed: [] }
  }
}

function reliableBindings() {
  const bindings = listSessionBindings()
  if (readFailure(path.join(dataDir(), 'state.json')) || !Array.isArray(bindings)) {
    throw new Error('session registry could not be read reliably')
  }
  return bindings
}

/**
 * Read-only by default. No memory entry is ever deleted by this pass.
 * Applying any cleanup requires retentionDryRun=false; orphan turn logs additionally
 * require retentionOrphanTurnLogsEnabled=true. Session bindings are rechecked under
 * the state lock and carry a host-agent + consolidation-lease liveness veto.
 */
export function runRetentionPass(ctx, { now = Date.now(), log = () => {} } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now)
  const errors = []
  if (!Number.isFinite(nowMs)) return { dryRun: true, errors: [{ step: 'pass', error: 'invalid now' }] }
  let settings
  try { settings = getSettings() } catch (error) {
    return { dryRun: true, errors: [{ step: 'settings', error: String(error?.message || error) }] }
  }
  const dryRun = settings.retentionDryRun !== false
  let bindings = []
  try { bindings = reliableBindings() } catch (error) {
    errors.push({ step: 'bindings-read', error: String(error?.message || error) })
  }
  const result = { dryRun, errors }

  result.boundTurnLogs = settings.retentionBoundTurnLogsEnabled === true
    ? runStep('bound-turn-logs', () => gcTurnLogs(bindings, {
      now: nowMs, olderThanDays: settings.retentionBoundTurnLogDays, dryRun,
    }), errors, log)
    : { ...disabled(), dryRun }

  result.orphanTurnLogs = settings.retentionOrphanTurnLogsEnabled === true
    ? runStep('orphan-turn-logs', () => {
      const days = settings.retentionOrphanTurnLogDays
      const plan = listOrphanTurnLogs(reliableBindings(), { now: nowMs, olderThanDays: days })
      const removed = []
      const kept = [...plan.kept]
      if (!dryRun) {
        for (const candidate of plan.candidates) {
          // Refresh the binding snapshot immediately before each unlink. The log module
          // also checks the exact file identity, age, and regular-file status again.
          let currentBindings
          try { currentBindings = reliableBindings() } catch (error) {
            const message = String(error?.message || error)
            kept.push({ name: candidate.name, reason: `bindings-unreadable:${message}` })
            errors.push({ step: 'orphan-turn-logs', error: message })
            notify(log, `retention orphan-turn-logs failed: ${message}`)
            continue
          }
          const outcome = deleteOrphanTurnLog(candidate, currentBindings, { now: nowMs, olderThanDays: days })
          if (outcome.ok) removed.push(candidate.name)
          else kept.push({ name: candidate.name, reason: outcome.reason })
        }
      }
      return { dryRun, olderThanDays: plan.olderThanDays, candidates: plan.candidates, removed, kept }
    }, errors, log)
    : { ...disabled('explicit-opt-in-required'), dryRun }

  result.maintenanceLedger = settings.retentionMaintenanceLedgerEnabled === true
    ? runStep('maintenance-ledger', () => pruneSettledMaintenanceItems({
      now: nowMs, olderThanDays: settings.retentionMaintenanceLedgerDays, dryRun,
    }), errors, log)
    : { ...disabled(), dryRun }

  result.sessionBindings = settings.retentionSessionBindingsEnabled === true
    ? runStep('session-bindings', () => {
      const isBusy = sessionId => busySession(ctx, sessionId, nowMs)
      const plan = pruneSessionBindings({
        now: nowMs, olderThanDays: settings.retentionSessionBindingDays, dryRun: true, isBusy,
      })
      if (dryRun) return plan
      const applied = pruneSessionBindings({
        now: nowMs, olderThanDays: settings.retentionSessionBindingDays, dryRun: false, isBusy,
      })
      for (const sessionId of applied.removed || []) {
        try { clearSessionState(sessionId) } catch (error) {
          notify(log, `retention session state cleanup failed for ${sessionId}: ${error?.message || error}`)
        }
      }
      return { ...applied, planned: plan.candidates }
    }, errors, log)
    : { ...disabled(), dryRun }

  result.vectors = settings.retentionVectorPruneEnabled === true
    ? runStep('vectors', () => pruneVectorArtifacts({
      now: nowMs,
      keepGenerations: settings.retentionVectorKeepGenerations,
      olderThanDays: settings.retentionVectorDays,
      apply: !dryRun,
    }), errors, log)
    : { ...disabled(), dryRun }

  result.rtIndex = settings.retentionVectorPruneEnabled === true
    ? runStep('rt-index', () => pruneRtArtifacts({ now: nowMs,
      olderThanDays: settings.retentionVectorDays, dryRun,
    }), errors, log)
    : { ...disabled(), dryRun }

  const totalCandidates = [
    result.boundTurnLogs?.deleted?.length || 0,
    result.orphanTurnLogs?.candidates?.length || 0,
    result.maintenanceLedger?.candidates?.length || 0,
    result.sessionBindings?.candidates?.length || 0,
    result.vectors?.candidates?.length || 0,
    result.rtIndex?.candidates?.length || 0,
  ].reduce((sum, count) => sum + count, 0)
  result.candidateCount = totalCandidates
  if (totalCandidates > 0) notify(log, `retention pass ${dryRun ? 'dry-run' : 'apply'}: ${totalCandidates} candidate(s)`)
  return result
}

export const RETENTION_DEFAULTS = Object.freeze({
  dryRun: true,
  boundTurnLogsEnabled: true,
  boundTurnLogDays: 30,
  orphanTurnLogsEnabled: false,
  orphanTurnLogDays: 90,
  maintenanceLedgerEnabled: true,
  maintenanceLedgerDays: 180,
  sessionBindingsEnabled: false,
  sessionBindingDays: 180,
  vectorPruneEnabled: true,
  vectorKeepGenerations: 2,
  vectorDays: 7,
})

export { DAY as RETENTION_DAY_MS }
