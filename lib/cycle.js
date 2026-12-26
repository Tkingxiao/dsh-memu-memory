import {
  getSettings, listSessionBindings, getLastSleepAt, setLastSleepAt,
  getCycleState, setCycleState, listLibrariesAll, archiveLibrary, setSessionBinding,
  deleteLibrary, restoreLibrary, normalizeCwd, inUseLibraryIds, archivedWhileInUse,
  effectiveScope, isInternalSessionBinding,
} from './state.js'
import { OVERDUE_REVIEW_DAYS, commitmentDueState, overdueReminderInterval } from './commitment.js'
import { expireShortTerm, archiveExpiredDrafts, overdueOpenCommitments, EXPIRED_DRAFT_RETENTION_DAYS } from './memory.js'
import { requestPrivateConsolidation, archivedSessionIdsOf, CONSOLIDATION_BACKLOG_EVENTS, CONSOLIDATION_PROBE_MINUTES } from './private.js'
import { gcTurnLogs } from './turn-log.js'
import { runRetentionPass } from './retention.js'
import { startGlobalCuration, getCurationJob } from './curator.js'
import { globalCurationAllowed } from './integration-access.js'
import { isGoneSessionError } from './session-errors.js'
export { isGoneSessionError } from './session-errors.js'
import { runVisibilityMigrationPass } from './migrate.js'
import { runSalientWakePass } from './salient-wake.js'
import { runMaintenancePass } from './maintenance-runner.js'
import { runEntityReviewPass } from './entity-review.js'
import { runAnchorReviewPass } from './auto-link/review.js'
export { runMaintenancePass } from './maintenance-runner.js'
import { record } from './activity-log.js'
import { sweepToolPause } from './consolidation-guard.js'
import { ACTIVE_MEMORY_POLICY, suppressionReason } from './active-memory.js'
import { clearSessionState, loadLedger, sessionState } from './consolidation-ledger.js'
import { workspaceDirectories } from './host/index.js'

const SWEEP_MS = 5 * 60 * 1000
// A failed global curation is retried well before the next user-configured
// interval, but not on every five-minute sweep when the provider is down.
const CURATION_FAILURE_RETRY_MS = 30 * 60 * 1000
// Long enough that the host has restored its session list and the agent objects
// the fork needs, short enough that a user who opens the app and reads for a minute
// still gets the catch-up before they type their next message.
const STARTUP_SWEEP_MS = 8000
// 「inbound 队列非空就跳过整理」只该挡住「会话马上要进下一回合」的抢跑（issue #5）。
// 队列只在用户再次发言时才被排空（inject.js 在召回错误/abort/超预算时都会留下
// pending + 30s retryAt），一次召回异常 + 用户从此不再发言 = pending 永久残留。
// 所以只有队列非空 **且** 最近一次入站活动在热窗内才让路；凉掉的残骸不再永久阻断。
const INBOUND_PENDING_HOT_MS = 15 * 60 * 1000

function liveAgent(ctx, sessionId) {
  try {
    const agents = ctx.get?.('agents')
    return agents?.get?.(sessionId) || null
  } catch {
    return null
  }
}

function older(a, b) {
  const ta = Date.parse(a || '') || 0
  const tb = Date.parse(b || '') || 0
  return ta - tb
}

// Short-term expiry. Runs before the sleep pass on purpose: a draft that is already
// past its deadline must not be offered to consolidation as something worth keeping,
// and promoting a dead entry would resurrect text nobody asked for again.
// 过期之后的保留期也在同一趟里结算：超期草稿改标 archived（不删除），
// 免得"第二机会"变成永久占位。
export function runShortTermPass(_ctx, { now = Date.now(), log = () => {} } = {}) {
  try {
    const result = expireShortTerm({ now })
    if (result.expired.length > 0) {
      log(`expired ${result.expired.length} short-term memor${result.expired.length === 1 ? 'y' : 'ies'} in ${result.libraries.length} library(ies)`)
    }
    let archived = { archived: [], libraries: [], skipped: 0 }
    try {
      const retentionDays = getSettings().expiredDraftRetentionDays ?? EXPIRED_DRAFT_RETENTION_DAYS
      archived = archiveExpiredDrafts({ now, retentionDays })
      if (archived.archived.length > 0) {
        log(`archived ${archived.archived.length} expired draft(s) past the retention window`)
        record({
          kind: 'check',
          scope: 'private',
          ok: true,
          message: `过期草稿归档 · ${archived.archived.length} 条（保留期 ${retentionDays} 天，不删除正文）`,
          detail: { ids: archived.archived.map((row) => row.id), libraries: archived.libraries },
        })
      }
    } catch (error) {
      archived.skipped += 1
      log(`expired draft archiving failed: ${error?.message || error}`)
    }
    const previous = getCycleState().lastLifecycleCheck
    if (!previous || now - Date.parse(previous.at || '') >= 24 * 3_600_000 || result.expired.length || archived.archived.length || result.skipped || archived.skipped) {
      const summary = { at: new Date(now).toISOString(), expired: result.expired.length,
        archived: archived.archived.length, skipped: result.skipped + archived.skipped,
        retentionDays: getSettings().expiredDraftRetentionDays ?? EXPIRED_DRAFT_RETENTION_DAYS }
      setCycleState({ lastLifecycleCheck: summary })
      record({ kind: 'check', scope: 'private', ok: summary.skipped === 0,
        message: `生命周期检查 · 过期 ${summary.expired} / 归档 ${summary.archived} / 跳过 ${summary.skipped}`,
        detail: summary })
    }
    return { ...result, archived }
  } catch (error) {
    log(`short-term expiry failed: ${error?.message || error}`)
    return { expired: [], libraries: [], skipped: 0, archived: { archived: [], libraries: [], skipped: 0 }, error: String(error?.message || error) }
  }
}

// 逾期承诺的周期提醒：只写一条活动日志提示"该结案了"，绝不改 status。
// 承诺有没有兑现要靠转录证据（由整理任务书交给 worker），清理策略不替人裁决。
// 与会话提醒共用复提间隔，但日志时钟不会消费会话的首次提醒。
const OVERDUE_REVIEW_KEYS = 500

export function runOverdueReviewPass(_ctx, { now = Date.now(), log = () => {} } = {}) {
  try {
    const intervalDays = getSettings().overdueCommitmentRemindDays
    const seen = { ...(getCycleState().overdueReviewAt || {}) }
    const cursors = { ...(getCycleState().overdueReviewCursor || {}) }
    const noted = []
    const liveKeys = new Map()
    for (const lib of listLibrariesAll()) {
      if (lib.archived === true) continue
      const rows = overdueOpenCommitments({ libraryId: lib.id, now, minOverdueDays: OVERDUE_REVIEW_DAYS, allCandidates: true })
        .sort((a, b) => a.id.localeCompare(b.id))
      for (const row of rows) liveKeys.set(`${lib.id}:${row.id}`, lib.id)
      const cursor = cursors[lib.id] || {}
      // A full traversal may span many passes. Freeze the fallback timestamp
      // until its last page, so evicting a prefix cannot hide the unread tail.
      const after = cursor.completedAt ? null : cursor.lastId
      const evictedAt = cursor.evictedAt || cursor.completedAt
      const fallback = Date.parse(evictedAt || '') || 0
      const due = rows.filter(row => {
        if (after && row.id.localeCompare(after) <= 0) return false
        const last = Date.parse(seen[`${lib.id}:${row.id}`] || '') || 0
        const interval = overdueReminderInterval(row.daysOverdue, intervalDays)
        if (last) return now - last >= interval
        if (!fallback || now - fallback >= interval || Date.parse(row.entry.createdAt) > fallback) return true
        // A newly eligible promise has no previous reminder to throttle.
        return (commitmentDueState(row.commitment, { now: fallback }).daysOverdue ?? 0) < OVERDUE_REVIEW_DAYS
      }).slice(0, 20)
      const lastId = due.at(-1)?.id
      if (due.length === 20 && rows.at(-1).id !== lastId) cursors[lib.id] = { lastId, evictedAt, pendingAt: cursor.pendingAt }
      else if (cursor.pendingAt || evictedAt) cursors[lib.id] = { evictedAt: cursor.pendingAt || evictedAt }
      else delete cursors[lib.id]
      if (due.length === 0) continue
      const at = new Date(now).toISOString()
      for (const row of due) {
        seen[`${lib.id}:${row.id}`] = at
        noted.push({ libraryId: lib.id, id: row.id, daysOverdue: row.daysOverdue })
      }
      record({
        kind: 'check',
        scope: 'private',
        libraryId: lib.id,
        ok: true,
        message: `欠账待结案 · ${due.length} 条承诺逾期 ≥${OVERDUE_REVIEW_DAYS} 天（整理时按证据结案）`,
        detail: { ids: due.map((row) => row.id), daysOverdue: due.map((row) => row.daysOverdue) },
      })
      log(`overdue commitments in ${lib.id}: ${due.length} past ${OVERDUE_REVIEW_DAYS} days`)
    }
    // 标记表只留还欠着的 + 60 天内的记录，上限 500，避免无限长。
    const cutoff = now - 60 * 86_400_000
    const recent = Object.entries(seen)
      .filter(([key, at]) => liveKeys.has(key) || (Date.parse(at) || 0) >= cutoff)
      .sort((a, b) => (Date.parse(b[1]) || 0) - (Date.parse(a[1]) || 0))
    const kept = recent.slice(0, OVERDUE_REVIEW_KEYS)
    // The cap is global. Even a small library can lose its oldest timestamps.
    for (const [key, at] of recent.slice(OVERDUE_REVIEW_KEYS)) {
      const libraryId = liveKeys.get(key)
      if (!libraryId) continue
      const cursor = cursors[libraryId] ??= {}
      const id = key.slice(libraryId.length + 1)
      const field = cursor.lastId && id.localeCompare(cursor.lastId) <= 0 ? 'pendingAt' : 'evictedAt'
      if (!cursor[field] || at > cursor[field]) cursor[field] = at
    }
    if (noted.length > 0 || kept.length !== Object.keys(seen).length || JSON.stringify(cursors) !== JSON.stringify(getCycleState().overdueReviewCursor || {})) {
      setCycleState({ overdueReviewAt: Object.fromEntries(kept), overdueReviewCursor: cursors })
    }
    return { noted: noted.length, rows: noted }
  } catch (error) {
    log(`overdue commitment review failed: ${error?.message || error}`)
    return { noted: 0, rows: [], error: String(error?.message || error) }
  }
}

// Sleep consolidation: after a conversation has been quiet for a while, the agent
// gets one instruction to tidy the library it wrote during it. Failed attempts
// back off, but never pretend that an unread transcript was consolidated.
//
// Two things this pass must not do. It must not wake a conversation that no longer
// exists: the host answers "session not found" for it forever, and the retry curve
// tops out at one hour, so one deleted chat used to be retried for the life of the
// install. And it must not read "there are new turns" as "there is something worth
// remembering" — `assessConsolidationValue` inspects the transcript first, and a
// session that only exchanged greetings is marked asleep instead of being forked.
function clearSleepFailure(binding) {
  if (!binding || !(binding.lastSleepError || binding.sleepRetryAt || binding.sleepAttempts || binding.sleepFrozenUntil || binding.sleepFrozenAt)) return
  setSessionBinding(binding.sessionId, { lastSleepError: null, sleepRetryAt: null, sleepAttempts: 0, sleepFrozenUntil: null, sleepFrozenAt: null })
}

export async function runSleepPass(ctx, { now = Date.now(), log = () => {}, limit = 2 } = {}) {
  const settings = getSettings()
  if (settings.sleepConsolidation !== true) return { ran: 0, skipped: 'disabled' }
  const idleMs = Math.max(1, Number(settings.sleepAfterIdleMinutes) || 45) * 60_000
  const probeMs = Math.max(1, Number(CONSOLIDATION_PROBE_MINUTES) || 15) * 60_000
  // One ledger read per sweep: pending backlog is the cheap水位 signal that does
  // not need a transcript read.
  let ledger = null
  try { ledger = loadLedger() } catch { ledger = null }
  // 宿主会在 agent/pre-step 拒绝祖先含归档会话的 subagent；提前过滤，
  // 避免将确定不可执行的整理记为 snapshot-failed。
  // 在候选阶段直接 continue：不占 budget 名额、不计失败、不推进游标。空注册表 =
  // 无成员信息，与 rpc.js 的读法一致，不当成「全是归档」。
  const archived = archivedSessionIdsOf(ctx)
  // 归档库同样不该再整理：宿主侧 archivedSessionIds 只覆盖「会话被归档」，拿不到
  // workspaceRegistry 时它为空集，因此还需检查库的归档状态，防止向归档库继续写入。
  const libraries = new Map(listLibrariesAll().map(lib => [lib.id, lib]))
  const candidates = []
  for (const binding of listSessionBindings()) {
    if (isInternalSessionBinding(binding) || !binding.lastTurnAt) continue
    if (binding.sessionGone) continue
    if (binding.libraryId && libraries.get(binding.libraryId)?.archived === true) { clearSleepFailure(binding); continue }
    if (archived?.size && archived.has(String(binding.sessionId))) { clearSleepFailure(binding); continue }
    const lastSleepAt = getLastSleepAt(binding.sessionId)
    const activeAt = Math.max(Date.parse(binding.lastTurnAt) || 0, Date.parse(binding.lastInboundAt) || 0, Date.parse(binding.lastAgentIdleAt) || 0)
    const idle = now - activeAt >= idleMs
    const newActivity = older(lastSleepAt, binding.lastTurnAt) < 0
    const state = ledger ? sessionState(binding.sessionId, ledger) : null
    // The ledger's backoff used to be write-only: failJob stored retryAt and nothing
    // ever read it, so a session that failed three times was retried on the very next
    // sweep, five minutes later, forever. `sleepRetryAt` below is a different clock —
    // that one delays the next *window*, this one delays the retry after a *failure*.
    if (sweepToolPause(ctx, binding, settings, now)) continue
    const retryForPausedJob = binding.consolidationToolPause?.jobId &&
      binding.consolidationToolPause.jobId === state?.history?.at(-1)?.jobId
    if (!retryForPausedJob && (Date.parse(state?.retryAt || '') || 0) > now) continue
    const pendingEvents = state?.pending && (!state.checked || state.pending.throughSeq > state.checked.throughSeq)
      ? Number(state.pending.throughSeq) - (Number.isSafeInteger(Number(state.checked?.throughSeq)) ? Number(state.checked.throughSeq) : -1)
      : 0
    const backlog = pendingEvents >= CONSOLIDATION_BACKLOG_EVENTS
    const neverSlept = !lastSleepAt
    const lastProbe = Date.parse(binding.lastConsolidationProbeAt || '') || 0
    const probeDue = newActivity && now - lastProbe >= probeMs
    if (!backlog && binding.sleepRecheckAt && Date.parse(binding.sleepRecheckAt) > now && activeAt <= lastProbe) continue
    // Idle time alone is not new evidence: after a successful window the sleep
    // stamp already covers the transcript, so a quiet idle sweep must not fork it again.
    if (!newActivity && !backlog) continue
    // Three independent reasons to look: idle (normal), a real pending backlog
    // (watermark), or a bounded probe when new activity has arrived but not enough
    // to know its size yet. The probe reads the transcript and decides without a
    // fork, so it costs CPU, not tokens.
    if (!idle && !backlog && !neverSlept && !probeDue) continue
    // Running includes a long-lived asynchronous tool. Waiting is not proof that
    // the conversation ended, and a fork should not race its active agent.
    if (liveAgent(ctx, binding.sessionId)?.status === 'running') continue
    // Fresh inbound queue = a step may be about to race the fork. A queue that has
    // gone cold (no inbound activity within INBOUND_PENDING_HOT_MS) is residue from
    // a recall error that only the user's next message would drain — it must not
    // block idle consolidation forever (issue #5).
    const inboundFreshAt = Math.max(Date.parse(binding.lastInboundAt) || 0, Date.parse(binding.lastInboundOutcome?.at) || 0)
    if (binding.inbound?.pending?.length && now - inboundFreshAt < INBOUND_PENDING_HOT_MS) continue
    if ((Date.parse(binding.sleepRetryAt || '') || 0) > now) continue
    // 冻结退避（1.3.10）：snapshot-failed 熔断期不再每扫重读快照/种子、不占 budget 名额。
    // 但冻结后来了新真人回合（lastTurnAt 越过 frozenAt）立刻让路——新事件改快照哈希、
    // 闸门本就会放行；退避只挡「无新活动的重复扫入」，不惩罚新活动。独立字段，不碰
    // sleepRetryAt（后者不因新消息清零，复用它会挡死冻结期新活动）。
    const frozenUntil = Date.parse(binding.sleepFrozenUntil || '') || 0
    if (frozenUntil > now && (Date.parse(binding.lastTurnAt) || 0) <= (Date.parse(binding.sleepFrozenAt) || 0)) continue
    // Backlog first, then real idle, then cheap probes: a sweep with a limited
    // budget must not let probe-only sessions crowd out work that is actually due.
    candidates.push({ binding, activeAt, trigger: idle ? 'idle' : 'backlog', priority: backlog ? 3 : idle ? 2 : 1 })
  }
  // Newest first within the same priority: a catch-up run after the app was closed
  // should tidy what the user just lived through, not a week-old chat that has
  // already waited this long.
  candidates.sort((a, b) => (b.priority - a.priority) || (b.activeAt - a.activeAt))
  const budget = Math.max(1, Math.min(10, Number(limit) || 2))
  let ran = 0
  let used = 0
  for (const { binding, trigger, activeAt } of candidates) {
    if (used >= budget) break
    if (!binding.libraryId || !effectiveScope(binding).useLibrary) {
      setLastSleepAt(binding.sessionId)
      if (binding.lastSleepError || binding.sleepRetryAt || binding.sleepAttempts) {
        setSessionBinding(binding.sessionId, { lastSleepError: null, sleepRetryAt: null, sleepAttempts: 0 })
      }
      continue
    }
    // One path for every session: both backends now read the transcript
    // themselves and neither touches the user's own chat — remote through the
    // configured endpoint, agent through a seeded fork (requestHistoricalConsolidation).
    // A live session used to be consolidated in place, which is exactly what put
    // a queued draft above the user's composer and then left a housekeeping turn
    // in their transcript for good.
    const suppression = suppressionReason({
      now,
      lastSleepAt: binding.lastConsolidationCompletedAt || getLastSleepAt(binding.sessionId),
      lastInjectedAt: binding.lastInjectedAt || null,
      consolidatedCooldownMinutes: Number(settings.activeMemoryCooldownMinutes ?? ACTIVE_MEMORY_POLICY.consolidatedCooldownMinutes),
      recallCooldownMinutes: Number(settings.activeMemoryRecallCooldownMinutes ?? ACTIVE_MEMORY_POLICY.recallCooldownMinutes),
    })
    // 「刚注入过记忆」只压空闲收尾，不压水位/探针：后者先读转录再决定，不合并不 fork。
    const blocked = suppression && !(trigger === 'backlog' && suppression === 'recent-recall')
    if (blocked) {
      log(`sleep consolidation suppressed for ${binding.sessionId}: ${suppression}`)
      record({
        kind: 'check', scope: 'private', sessionId: binding.sessionId, libraryId: binding.libraryId || null, ok: true,
        message: '闲时检查抑制：' + suppression,
        detail: { trigger, reason: suppression, lastSleepAt: getLastSleepAt(binding.sessionId), lastInjectedAt: binding.lastInjectedAt || null },
      })
      continue
    }
    try {
      used++
      const result = await requestPrivateConsolidation(ctx, binding.sessionId, { trigger, now })
      if (result?.ok) {
        // 证据不足（low-score）不是"已整理"：不推进游标、不计数，等空闲越过饥饿阈值
        // 或后续证据变多再检查。否则这句话会被永久跳过。
        if (result.settled === false) {
          // 任何没结算的结果都要记探针时间，不只是「水位不足」那两种：low-score 也
          // 会读一遍转录并打分，不记就会在每次 5 分钟扫描里把同一段重读一遍。
          const patch = { lastConsolidationProbeAt: new Date(now).toISOString(), sleepFrozenUntil: null, sleepFrozenAt: null, sleepRecheckAt: null }
          if (['low-score', 'below-min-turns'].includes(result.skipped)) {
            const starvation = activeAt + Number(settings.activeMemoryStarvationMinutes) * 60_000
            patch.sleepRecheckAt = new Date(starvation > now ? starvation : now + probeMs).toISOString()
          } else if (result.skipped === 'backlog-below-threshold') {
            patch.sleepRecheckAt = new Date(Math.min(activeAt + idleMs, now + probeMs)).toISOString()
          }
          // snapshot-failed 冻结：写独立退避字段，候选阶段守卫据此跳过无新活动的重复
          // 扫入；新真人回合到来即让路。非冻结的 deferral 顺手清掉可能残留的冻结字段。
          if (result.reasonCode === 'snapshot-failed-too-many' && result.cooldownUntil) {
            patch.sleepFrozenUntil = result.cooldownUntil
            patch.sleepFrozenAt = result.frozenAt || null
          }
          setSessionBinding(binding.sessionId, patch)
          log(`sleep consolidation deferred for ${binding.sessionId}: ${result.skipped || 'not settled'}`)
          continue
        }
        // Only cover activity this pass began with, not new messages during it.
        // 多窗收口（issue #4 缺陷 2）：`settled` 是「本窗完成」的语义，ledger 的
        // lastSleepSeq 已随本窗回执结算推进（application/consolidation-execution-service.js），不会重扫；
        // 但粗游标 lastSleepAt 只有在整段（remaining === 0）扫完时才推平——否则
        // 尾段 < 200 事件（backlog 够不着）的会话会在候选阶段 `!newActivity && !backlog` 处被永久跳过。
        if (!(Number(result.remaining) > 0)) {
          setLastSleepAt(binding.sessionId, binding.lastTurnAt)
        }
        setSessionBinding(binding.sessionId, {
          sleepRetryAt: null, sleepAttempts: 0, lastSleepError: null, sleepRecheckAt: null,
          sleepFrozenUntil: null, sleepFrozenAt: null,
          lastConsolidationProbeAt: new Date(now).toISOString(),
        })
        // A terminal policy skip (greetings, no new events) advances the sleep stamp
        // but is not a verified worker run; `ran` must keep that distinction.
        if (!result.skipped) ran += 1
      } else if (result?.toolsPaused) {
        // The tool pause owns this retry, including route changes. Do not shrink
        // the pending window or schedule an independent hourly retry.
        log(`sleep consolidation paused for ${binding.sessionId}: ${result.reasonCode}`)
      } else if (result?.skipped === 'session-archived' || result?.reasonCode === 'session-archived') {
        // 归档会话是终态跳过，不是失败：清掉旧错误，避免它永久把 workers 诊断钉在 degraded。
        clearSleepFailure(binding)
        log(`sleep consolidation skipped for ${binding.sessionId}: session-archived`)
      } else if (isGoneSessionError(result?.error)) {
        setSessionBinding(binding.sessionId, { sessionGone: true, sessionGoneAt: new Date(now).toISOString(), sleepRetryAt: null, sleepAttempts: 0, sleepFrozenUntil: null, sleepFrozenAt: null, lastSleepError: null })
        try { clearSessionState(binding.sessionId) } catch {}
        log(`sleep consolidation dropped ${binding.sessionId}: the conversation no longer exists`)
      } else {
        const attempts = Number(binding.sleepAttempts || 0) + 1
        setSessionBinding(binding.sessionId, { sleepAttempts: attempts, lastSleepError: result?.error || 'not settled', sleepRetryAt: new Date(now + Math.min(60, 2 ** Math.min(attempts, 6)) * 60_000).toISOString() })
        log(`sleep consolidation skipped for ${binding.sessionId}: ${result?.error || 'not queued'}`)
      }
    } catch (error) {
      if (isGoneSessionError(error?.message)) {
        setSessionBinding(binding.sessionId, { sessionGone: true, sessionGoneAt: new Date(now).toISOString(), sleepRetryAt: null, sleepAttempts: 0, sleepFrozenUntil: null, sleepFrozenAt: null, lastSleepError: null })
        try { clearSessionState(binding.sessionId) } catch {}
        continue
      }
      // A missing service or transient file failure can heal without a new turn.
      const attempts = Number(binding.sleepAttempts || 0) + 1
      setSessionBinding(binding.sessionId, { sleepAttempts: attempts, lastSleepError: String(error?.message || error), sleepRetryAt: new Date(now + Math.min(60, 2 ** Math.min(attempts, 6)) * 60_000).toISOString() })
      log(`sleep consolidation failed for ${binding.sessionId}: ${error?.message || error}`)
    }
  }
  return { ran, considered: candidates.length }
}

// Compatibility surface: the unified retention pass is used by the cycle; direct callers
// of the legacy turn-log helper only inspect or prune bound turn logs under the same gate.

// Background global curation: turn the conversations that happened since the last
// run into shared memory, using whichever session is live as the curator's parent.
export async function runCurationPass(ctx, { now = Date.now(), log = () => {}, start = startGlobalCuration } = {}) {
  const settings = getSettings()
  const hours = Number(settings.autoCurateEveryHours) || 0
  if (!(hours > 0)) return { ran: 0, skipped: 'disabled' }
  const cycle = getCycleState()
  if (cycle.lastCurateJob) {
    const active = getCurationJob(cycle.lastCurateJob)
    if (active?.status === 'running') return { ran: 0, skipped: 'already-running' }
  }
  if ((Date.parse(cycle.curationRetryAt || '') || 0) > now) return { ran: 0, skipped: 'retry-wait' }
  const lastRunAt = Date.parse(cycle.lastCurateAt || '') || 0
  if (now - lastRunAt < hours * 3_600_000) return { ran: 0, skipped: 'not-due' }

  const limit = Math.max(1, Math.min(30, Number(settings.autoCurateSessionLimit) || 8))
  const due = listSessionBindings()
    .filter((b) => !isInternalSessionBinding(b) && !b.sessionGone && globalCurationAllowed(b) && effectiveScope(b).useGlobal === true && b.lastTurnAt && older(b.lastTurnAt, new Date(lastRunAt).toISOString()) > 0)
    .sort((a, b) => String(a.lastTurnAt).localeCompare(String(b.lastTurnAt)))
    .slice(0, limit)
    .map((b) => b.sessionId)
  if (due.length === 0) return { ran: 0, skipped: 'no-new-sessions' }

  const parent = due.find((id) => liveAgent(ctx, id))
    || listSessionBindings().filter((b) => !isInternalSessionBinding(b)).map((b) => b.sessionId).find((id) => liveAgent(ctx, id))
  if (!parent) {
    // Deliberately not recording the attempt: the next sweep retries, and a run
    // that never started must not push the schedule forward.
    log('auto curation waiting for a live session to host the curator')
    return { ran: 0, skipped: 'no-live-parent' }
  }
  try {
    const job = await start(ctx, {
      sessionIds: due,
      parentSessionId: parent,
      model: settings.curatorModel,
      onSettled: (outcome) => {
        if (outcome?.ok) {
          setCycleState({
            // 只推进到实际进入 prompt 的会话最大 lastTurnAt；预算截断/读取失败跳过的会话仍保持 due。
            lastCurateAt: outcome.job?.result?.coveredLastTurnAt || new Date(now).toISOString(),
            lastCurateJob: outcome.job?.id || null,
            curationRetryAt: null,
            lastCurateError: null,
          })
        } else if (!outcome?.aborted) {
          setCycleState({
            lastCurateJob: outcome?.job?.id || null,
            curationRetryAt: new Date(now + CURATION_FAILURE_RETRY_MS).toISOString(),
            lastCurateError: String(outcome?.error || 'curation failed').slice(0, 240),
          })
        }
      },
    })
    setCycleState({ lastCurateJob: job?.id || getCycleState().lastCurateJob || null, lastCurateStartedAt: new Date(now).toISOString() })
    record({ kind: 'curate', scope: 'global', ok: true, message: `自动提炼启动：${due.length} 个会话`, detail: { sessions: due.length, jobId: job?.id || null, parent } })
    return { ran: due.length, job }
  } catch (error) {
    setCycleState({ curationRetryAt: new Date(now + CURATION_FAILURE_RETRY_MS).toISOString(), lastCurateError: String(error?.message || error).slice(0, 240) })
    log(`auto curation failed: ${error?.message || error}`)
    record({ kind: 'curate', scope: 'global', ok: false, level: 'error', message: '自动提炼失败：' + String(error?.message || error), detail: { sessions: due.length } })
    return { ran: 0, error: String(error?.message || error) }
  }
}

// A library leaves daily use when its workspace is removed from DSH — which is a
// pure unregister: the folder and every session log stay on disk. So the trigger is
// the workspace registry, never `fs.existsSync`. A deleted folder is not "removed
// from DSH", and a folder taken out of the sidebar still exists.
function registeredScopes(ctx) {
  let registry = null
  try { registry = ctx.get?.('workspaceRegistry') } catch { return null }
  if (!registry || typeof registry.list !== 'function') return null
  let list
  try { list = registry.list() } catch { return null }
  if (!Array.isArray(list)) return null
  // An empty registry is not trusted: a fresh install with no workspace yet must not
  // archive every library ever created.
  const scopes = []
  for (const ws of list) {
    for (const dir of workspaceDirectories(registry, ws)) {
      const norm = normalizeCwd(dir)
      if (norm) scopes.push(norm)
    }
  }
  return { scopes: new Set(scopes), trustworthy: scopes.length > 0 }
}

// 同一个库每 5 分钟重复一条「因为在用所以没归档」只会把宿主日志淹掉，说一次就够；
// 归档或复活都会清掉这个标记。
const inUseSkipNotified = new Set()

function noteInUseSkip(libraryId, scopeKey, log) {
  if (inUseSkipNotified.has(libraryId)) return
  inUseSkipNotified.add(libraryId)
  log(`kept library ${libraryId}: workspace ${scopeKey} is not in the DSH registry, but a live conversation still uses it`)
}

export function runLibraryHousekeeping(ctx, { now = Date.now(), log = () => {} } = {}) {
  const settings = getSettings()
  const archived = []
  const revived = []
  const purged = []
  const skippedInUse = []
  const purgeCandidates = []
  const registry = registeredScopes(ctx)
  // 一次读盘算出「哪些库还有存活绑定」。这是归档判定缺的那一半：注册表只回答
  // 「这个目录是不是 DSH 工作区」，不回答「这个库还有没有人用」。
  const inUse = inUseLibraryIds()

  for (const lib of listLibrariesAll()) {
    const used = inUse.has(lib.id)
    if (lib.archived === true) {
      const scopeBack = Boolean(registry?.trustworthy && registry.scopes.has(lib.scopeKey))
      // 误归档（旧版扫描把在用的非工作区库归档了）：库还在被读取写入，就该回到列表。
      // 用户主动归档（archivedBy === 'user'）不动——那是用户的决定。
      const misArchived = archivedWhileInUse(lib, { inUse: used, now })
      if (scopeBack || misArchived) {
        if (restoreLibrary(lib.id).ok) {
          revived.push(lib.id)
          inUseSkipNotified.delete(lib.id)
          if (misArchived && !scopeBack) log(`revived library ${lib.id}: a live conversation still uses it`)
        }
        continue
      }
      const days = Number(settings.purgeArchivedAfterDays) || 0
      // 在用的库永不进入清理候选：purge 只看年龄，一旦把活跃库算进去就是数据丢失。
      if (days > 0 && !used && lib.archivedAt && (now - (Date.parse(lib.archivedAt) || now)) / 86_400_000 >= days) {
        purgeCandidates.push(lib.id)
      }
      continue
    }
    if (!registry?.trustworthy) continue
    if (!lib.scopeKey || lib.scopeKey === '__default__') continue
    if (!registry.scopes.has(lib.scopeKey)) {
      // 关键判据：不在工作区注册表 ≠ 没人用。IM 插件数据目录、profile 下的目录都不在
      // 注册表里，却可能有会话正在高频读写（2026-11-21 报告：建成 176 秒被归档，之后
      // 9 小时 172 条活动、6 次召回全成功，而 UI 里库已消失）。
      if (used) {
        skippedInUse.push(lib.id)
        noteInUseSkip(lib.id, lib.scopeKey, log)
        continue
      }
      archiveLibrary(lib.id, { by: 'sweep' })
      inUseSkipNotified.delete(lib.id)
      archived.push(lib.id)
      log(`archived library ${lib.id}: workspace ${lib.scopeKey} is no longer registered in DSH`)
    }
  }
  return { archived, revived, purged, purgeCandidates, skippedInUse, registrySeen: Boolean(registry?.trustworthy) }
}

export async function runCyclePasses(ctx, options = {}) {
  const shortTerm = runShortTermPass(ctx, options)
  const overdue = runOverdueReviewPass(ctx, options)
  const retention = runRetentionPass(ctx, options)
  const turnLogs = retention.boundTurnLogs
  const maintenance = await runMaintenancePass(ctx, options)
  const sleep = await runSleepPass(ctx, options)
  const entityReview = await runEntityReviewPass(ctx, options)
  const anchorReview = await runAnchorReviewPass(ctx, options)
  const curate = await runCurationPass(ctx, options)
  const libraries = runLibraryHousekeeping(ctx, options)
  // A library can still be on disk in the removed `session` format when the plugin
  // updated mid-flight. Reads are already normalized, so this only keeps the files in
  // step with the code (see lib/migrate.js); it is cheap and idempotent.
  const migrated = runVisibilityMigrationPass({ log: options.log })
  // 日期唤醒放在最后：它使用可选的宿主 schedule 服务，宿主没有
  // 这个服务时只返回 `{skipped:'service'}`；即使它整体失败，上面的短期过期、睡眠整理、
  // 自动提炼和库迁移已经跑完，下一次 sweep 照常重试。
  const salientWake = await runSalientWakePass(ctx, { now: options.now ?? new Date(), log: options.log }).catch((error) => {
    try { options.log?.(`salient wake pass failed: ${error?.message || error}`) } catch {}
    return { created: 0, cleaned: 0, skipped: 0, errors: 1 }
  })
  return { shortTerm, overdue, turnLogs, retention, maintenance, sleep, entityReview, anchorReview, curate, libraries, migrated, salientWake }
}

// DSH has no host scheduler a plugin can register a *global* job with
// (`ctx.schedule` is session-bound and delivers a prompt into that session, which
// is the wrong shape for a plugin-wide sweep), so this owns a plain interval.
// Cordis' own `ctx.interval` is preferred because the host disposes it with the
// plugin scope; the raw fallback is unref'd so a plugin timer can never be the
// reason the app stays alive. Everything this reads is a persisted timestamp, so a
// missed sweep is recovered on the next one.
export function registerCycle(ctx, { log = () => {} } = {}) {
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try {
      await runCyclePasses(ctx, { log })
    } catch (error) {
      log(`cycle sweep failed: ${error?.message || error}`)
    } finally {
      running = false
    }
  }
  // One catch-up sweep shortly after load. The sweep timer only exists while the app
  // is open, so a conversation that ended while it was closed used to wait for the
  // next idle window — and the next message always resets that clock, which is how a
  // whole evening could pass without a single consolidation. The delay lets the host
  // finish restoring sessions and agents first; the pass itself is bounded (two
  // sessions) so a long list of stale bindings cannot turn startup into a stampede.
  const startup = setTimeout(() => { void tick() }, STARTUP_SWEEP_MS)
  startup.unref?.()
  // Property access on an uninjected service throws in cordis, so the probe itself
  // is guarded; a host without the timer service falls back instead of failing.
  let scoped = null
  try { scoped = typeof ctx.interval === 'function' ? ctx : null } catch { scoped = null }
  if (scoped) {
    // cordis' ctx.interval returns a *disposer function*, not a Node timer id —
    // clearInterval() on it is a silent no-op and the sweep would keep running
    // after plugin unload/HMR. Call the disposer.
    const dispose = scoped.interval(() => { void tick() }, SWEEP_MS)
    return () => { try { clearTimeout(startup) } catch {} try { dispose?.() } catch {} }
  }
  const timer = setInterval(() => { void tick() }, SWEEP_MS)
  timer.unref?.()
  return () => { clearTimeout(startup); clearInterval(timer) }
}
