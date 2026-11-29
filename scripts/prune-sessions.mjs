#!/usr/bin/env node
// Explicit session-binding GC. Dry-run by default; --apply removes old bindings
// and their consolidation-ledger state.
//
// Retention checks both lastTurnAt and the consolidation lease. A session with
// an unexpired lease is skipped and reported to avoid removing a binding in use.
import { pruneSessionBindings } from '../lib/state.js'
import { clearSessionState, sessionState } from '../lib/consolidation-ledger.js'

const args = process.argv.slice(2)
const apply = args.includes('--apply')
const daysFlag = args.indexOf('--days')
const days = daysFlag >= 0 ? Number(args[daysFlag + 1]) : 30
// Require a positive retention window so an accidental zero cannot select every binding.
if (!Number.isFinite(days) || days <= 0) {
  console.error('prune-sessions: --days must be a positive number of days (0 is not "all")')
  process.exit(2)
}

const isBusy = (sessionId) => {
  const leaseUntil = Number(sessionState(sessionId)?.inflight?.leaseUntil) || 0
  return leaseUntil > Date.now()
}

const result = pruneSessionBindings({ olderThanDays: days, dryRun: !apply, isBusy })
if (apply) {
  for (const sessionId of result.removed || []) {
    try { clearSessionState(sessionId) } catch {}
  }
}
console.log(JSON.stringify(result, null, 2))
