/**
 * Application boundary for historical/window consolidation execution.
 *
 * Owns one consolidation request end to end: the process-local claim, snapshot
 * capture, worker/fork executor selection and fallbacks, tool mounting and
 * restrictions, turn observation, receipt verification, lease settlement,
 * timeout/backoff and child cleanup. Every state, memory, worker-pool, host and
 * curator capability arrives through dependency injection so this module never
 * imports private.js or forms a dependency cycle.
 */
import crypto from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createConsolidationRunService } from './consolidation-run-service.js'
import {
  CONSOLIDATION_BACKLOG_EVENTS,
  CONSOLIDATION_BACKLOG_TURNS,
  CONSOLIDATION_MIN_HUMAN_TURNS,
  assessConsolidationValue,
  planConsolidationWindow,
  prepareConsolidationCandidates,
} from './consolidation-window-service.js'
import {
  CONSOLIDATION_TOOLS,
  REVIEW_TOOLS,
  WORKER_WRITE_TOOLS,
  WORKER_WRAPUP_ROUND,
  WORKER_HARD_STOP_ROUND,
  HOST_PROGRAM_ENTRIES,
  buildWorkerBrief,
  buildEntityReviewBrief,
  probeToolSurface,
  workerRoundGuidance,
} from '../consolidation-worker.js'
import { decideCompletion, entryFingerprint, receiptContractText } from '../consolidation-receipt.js'
import {
  beginJob,
  completeJob,
  failJob,
  deferJob,
  releaseEntityReviewJob,
  findOperation,
  noteEvidence,
  operationKey,
  sessionState,
  recoverStaleJobs,
  recordOperation,
  scopeGenerationOf,
  clearSessionState,
  skipRange,
  readCarryCandidates,
  setCarryCandidates,
  CARRY_MAX_WINDOWS,
} from '../consolidation-ledger.js'
import { claimConsolidationRun, finishConsolidationRun } from '../session-coordination.js'
import {
  agentOptionsFromConfig,
  createConsolidationFork,
  inheritedAgentOptions,
  liveAgentOptions,
} from './consolidation-service.js'
import { disposeConsolidationForkPreset } from '../fork-preset.js'
import { effortRefusalOf, markEffortRefused, isEffortRefused } from '../effort-policy.js'
import {
  resolveConsolidationAgentOptions,
  ensureConsolidationRoute,
  consolidationModelInfo,
  compatibleEffortOptions,
} from '../fork-model.js'
import {
  candidateSeedEvents,
  compactSeedEvents,
  mergeMustCover,
  mustCoverCandidates,
  selectSeedSystemHead,
  seedLimitsFor,
} from '../core/consolidation/seed.js'

const REQUIRED_DEPENDENCIES = [
  'getSessionBinding', 'setSessionBinding', 'deleteSessionBinding', 'getSettings', 'loadPrivateIndex', 'effectiveScope',
  'domainOf', 'privateDomainFilter', 'isMemoryEligible', 'visibleToSession',
  'createConsolidationAgent', 'getSessionQuery', 'loadForkSeedBuilder', 'sessionQueryCapabilities',
  'acquireWorker', 'workerSurface', 'attachWorkerTools', 'buildHandoffPack', 'buildIncrementPack', 'loadWorkerIncrement',
  'ensureEntityReviewTools', 'restrictWindowTools', 'recordEpochProgress', 'retireWorker', 'restrictWorkerTools',
  'resolveConsolidationCwd', 'measurePacket', 'packetBudgetFit', 'createConsolidationMeasurement',
  'captureSessionSnapshot', 'eventSeq', 'snapshotHash',
  'record', 'recordDiagnostic', 'recordErrorDiagnostic', 'warn',
  'dispatchConsolidation', 'memoryCatalogEvent', 'memoryRecallEvent', 'buildPrivateConsolidationPrompt',
  'planCarryCandidates', 'autoLinkPrivateMemories', 'describeError', 'consolidationWaitBudget',
  'isGoneSessionError', 'pendingEntityReviewPairs',
  'assessWake', 'collectEvidence',
  'consolidationMediaContext', 'consolidationImageParts',
  'consolidationRoute', 'consolidationPause', 'toolFailure', 'pauseConsolidation', 'clearConsolidationPause', 'extraToolNames',
]

// How long a cancelled fork gets to finish the tool call it was in the middle of.
// Bounded on purpose: a child that ignores the cancel must not hang the sweep, and
// the alternative — disposing immediately — is what let a write land after the range
// was already handed back to pending.
const WORKER_STOP_GRACE_MS = 5_000

// Deduplicate activity logs during a snapshot-failure freeze: record one entry per
// operation key and timestamp, then ignore repeated sweeps. The in-memory cache may
// reset on restart, allowing one additional record.
const frozenLogStamps = new Map()

export function createConsolidationExecutionService(dependencies = {}) {
  for (const name of REQUIRED_DEPENDENCIES) {
    if (typeof dependencies[name] !== 'function') {
      throw new TypeError(`createConsolidationExecutionService requires ${name}`)
    }
  }
  const {
    getSessionBinding,
    setSessionBinding,
    deleteSessionBinding,
    getSettings,
    loadPrivateIndex,
    effectiveScope,
    domainOf,
    privateDomainFilter,
    isMemoryEligible,
    visibleToSession,
    createConsolidationAgent,
    cancelAgent = () => false,
    getSessionQuery,
    loadForkSeedBuilder,
    sessionQueryCapabilities,
    acquireWorker,
    workerSurface,
    attachWorkerTools,
    buildHandoffPack,
    buildIncrementPack,
    loadWorkerIncrement,
    ensureEntityReviewTools,
    restrictWindowTools,
    recordEpochProgress,
    retireWorker,
    restrictWorkerTools,
    resolveConsolidationCwd,
    measurePacket,
    packetBudgetFit,
    createConsolidationMeasurement,
    captureSessionSnapshot,
    eventSeq,
    snapshotHash,
    record,
    recordDiagnostic,
    recordErrorDiagnostic,
    warn,
    dispatchConsolidation,
    memoryCatalogEvent,
    memoryRecallEvent,
    buildPrivateConsolidationPrompt,
    planCarryCandidates,
    autoLinkPrivateMemories,
    describeError,
    consolidationWaitBudget,
    isGoneSessionError,
    pendingEntityReviewPairs,
    ACTIVE_MEMORY_POLICY,
    assessWake,
    collectEvidence,
    consolidationMediaContext,
    consolidationImageParts,
    consolidationRoute,
    consolidationPause,
    toolFailure,
    pauseConsolidation,
    clearConsolidationPause,
    extraToolNames,
    WORKER_TIMEOUT_LIMIT,
    CONSOLIDATION_SNAPSHOT_FAILURE_LIMIT,
    CONSOLIDATION_SNAPSHOT_FAILURE_COOLDOWN_MS,
  } = dependencies

  const consolidationRuns = createConsolidationRunService({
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
    carryMaxWindows: CARRY_MAX_WINDOWS,
  })

  function noticeMessage(text, summary) {
    return createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'plugin:dsh-memu-memory', form: 'notice', summary },
    })
  }

  function turnEndFailure(event) {
    const reason = event?.data?.reason
    if (!reason || typeof reason !== 'object') return 'the fork produced no turn/end event'
    if (reason.kind === 'completed') return null
    const message = reason?.error?.message || reason?.reason?.message || reason?.message
    return 'the fork turn ended ' + (reason.kind || 'without a reason') + (message ? ': ' + message : '')
  }

  // 活动日志"整理已开始"条目的挂载元数据口径（workerTools* 三件）：
  //   workerToolsAttached  实际注册成功的工具名数组；null = 挂载没有完成或无法确认
  //                        （fork ctx 无 tools 服务、register 抛错、宿主没回名单），
  //                        与"挂全了"严格区分——这正是旧字段把 wanted 全量误报成
  //                        已挂载的教训。
  //   workerToolsRequested 请求挂载的完整 wanted 名单；与 attached 全等才是全量挂载。
  //   workerToolsPartial   true = 未证明 worker 拿到完整 wanted 集（子集、空集、或挂载
  //                        整体失败）。刻意把"一件都没挂上"也标 true：若失败标 false，
  //                        false 会被一眼读成"全量挂载"，元数据又不准了。
  function workerToolsMeta(workerTools, entityReviewOnly) {
    const wanted = entityReviewOnly ? REVIEW_TOOLS : CONSOLIDATION_TOOLS
    if (!workerTools) {
      return { workerToolsAttached: null, workerToolsRequested: wanted, workerToolsPartial: true }
    }
    return {
      workerToolsAttached: Array.isArray(workerTools.attached) ? workerTools.attached : null,
      workerToolsRequested: Array.isArray(workerTools.requested) ? workerTools.requested : wanted,
      workerToolsPartial: workerTools.partial === true,
    }
  }

  async function consolidationExecutionContext(ctx, sessionId, settings, events, inheritedOptions = null, resolvedInfo) {
    const mode = settings.consolidationModelMode || 'inherit'
    let inherited = inheritedOptions
    if (mode !== 'host' && mode !== 'custom' && !inherited) {
      try {
        const agent = ctx.get?.('agents')?.get?.(sessionId)
        inherited = liveAgentOptions(agent)
      } catch {}
      if (!inherited) {
        for (let i = events.length - 1; i >= 0; i -= 1) {
          if (events[i]?.type !== 'request/header') continue
          inherited = agentOptionsFromConfig(events[i]?.data?.header?.config)
          if (inherited) break
        }
      }
    }
    const { options } = resolveConsolidationAgentOptions(settings, inherited)
    const configuredEffort = settings.consolidationReasoningEffort
    let effort = configuredEffort && configuredEffort !== 'inherit' ? configuredEffort : options?.reasoningEffort ?? null
    if (options && effort && isEffortRefused([options.provider, options.model, effort].join('|'))) effort = null
    let maxTokens = options?.maxTokens ?? null
    const settingsKey = crypto.createHash('sha256').update(JSON.stringify({
      mode, runner: settings.consolidationRunner || 'fork',
      provider: options?.provider ?? null, model: options?.model ?? null, maxTokens, effort,
    })).digest('hex')
    const info = resolvedInfo === undefined ? await consolidationModelInfo(ctx, options) : resolvedInfo
    if (options && effort && !compatibleEffortOptions({ ...options, reasoningEffort: effort }, info).reasoningEffort) effort = null
    const defaultsComparable = (maxTokens !== null && effort !== null) || (!!info && typeof info === 'object')
    if (maxTokens === null && Number.isSafeInteger(info?.defaultMaxTokens) && info.defaultMaxTokens > 0) maxTokens = info.defaultMaxTokens
    if (effort === null && typeof info?.reasoning?.defaultEffort === 'string') effort = info.reasoning.defaultEffort
    const key = crypto.createHash('sha256').update(JSON.stringify({ settingsKey, maxTokens, effort })).digest('hex')
    return { key, settingsKey, defaultsComparable, maxTokens }
  }

  // 账本异常必须可见；调用方只有拿到明确的持久租约才可启动 worker。
  // 其余读写失败返回保守结果，不得据此推进已确认边界。
  function safeLedger(action, fallback = null) {
    try {
      return action()
    } catch (error) {
      try { warn('consolidation ledger: ' + String(error?.message || error)) } catch {}
      return fallback
    }
  }

  // 交给结果日志的快照身份：有 hash、有边界、没有正文。
  function snapshotMetaOf(snapshot) {
    if (!snapshot) return null
    return {
      hash: snapshot.hash,
      source: snapshot.source,
      fromSeq: snapshot.fromSeq,
      throughSeq: snapshot.throughSeq,
      eventCount: snapshot.eventCount,
      droppedEvents: snapshot.droppedEvents,
      capturedAt: snapshot.capturedAt,
    }
  }

  // Every agent-backend consolidation runs here, live sessions included: the same
  // main agent, on a seeded copy of the transcript, writing into the library the
  // original used. In-place consolidation would append a housekeeping turn to the
  // user's own chat — a queued draft until it runs, then a permanent resident of
  // that transcript — so the one visible difference between a live and a closed
  // session is that a closed one has to be read back from disk first.
  // 一次整理要等多长时间，取决于它要读多少转录：fork 的种子是整段会话，worker 读完才
  // Forks read the seeded transcript before writing, so the wait budget must account for
  // window size. The 600-second budget covers the configured window; the worker lease
  // extends 90 seconds beyond it so stale work can be recovered. Calls that explicitly
  // pass maxWaitMs retain that override.
  async function requestHistoricalConsolidation(ctx, sessionId, options = {}) {
    const { maxWaitMs = null, force = false, trigger = null, runnerOverride = null, runnerFallback = false } = options
    const entityReviewOnly = options.entityReviewOnly === true
    const entityReviewPairs = entityReviewOnly ? (options.entityReviewPairs || []).slice(0, 20) : []
    let binding = getSessionBinding(sessionId)
    if (!binding) return { ok: false, error: 'session is not bound to a memory library; bind it first' }
    if (!binding.libraryId || !effectiveScope(binding).useLibrary) return { ok: false, error: 'private memory is disabled for this session or folder' }

    // The session is claimed before the first await. readSession and agents.create
    // both yield, so two callers arriving in the same tick used to pass the guard
    // together and fork the same transcript twice.
    const abort = new AbortController()
    const claimed = claimConsolidationRun(sessionId, abort, { kind: entityReviewOnly ? 'entity-review' : 'consolidate' })
    if (!claimed.ok) {
      return {
        ok: false,
        running: true,
        reasonCode: claimed.reasonCode,
        error: claimed.reasonCode === 'external-fold-held'
          ? 'an external history fold is in progress for this session'
          : 'this session is already being consolidated',
        ...(claimed.leaseUntil ? { leaseUntil: claimed.leaseUntil } : {}),
      }
    }
    let externalFoldVersion = 0
    try {
      const ledgerAtStart = sessionState(sessionId)
      if (Number(ledgerAtStart.externalFold?.leaseUntil) > Date.now()) {
        finishConsolidationRun(sessionId)
        return {
          ok: false, running: true, reasonCode: 'external-fold-held',
          leaseUntil: Number(ledgerAtStart.externalFold.leaseUntil),
          error: 'an external history fold is in progress for this session',
        }
      }
      externalFoldVersion = Number(ledgerAtStart.externalFoldVersion) || 0
    } catch (error) {
      finishConsolidationRun(sessionId)
      return {
        ok: false, settled: false, retryable: true, reasonCode: 'ledger-unavailable',
        error: 'the consolidation coordination state could not be read: ' + String(error?.message || error),
      }
    }
    let handle = null
    let offSession = null
    // N3：worker 工具循环的软/硬上限。软上限追加收尾提示，硬上限停掉 fork；
    // 已经写入库的条目不会因为硬停被撤销（游标不推进，下一窗重试剩余范围）。
    let workerToolRounds = 0
    let workerToolCallsTotal = 0
    let workerToolBurstOpen = false
    let wrapupSent = false
    let hardStopTriggered = false
    const workerToolCalls = new Set()
    const workerWriteToolCalls = new Set()
    const writeToolNameSet = new Set(WORKER_WRITE_TOOLS)
    let idle = null
    // Stopped once, callable twice: the timeout path and `finally` both need it.
    let stopped = false
    const cancelActiveWorker = (reason) => {
      try { cancelAgent(handle?.agent || handle, reason) } catch {}
      try { abort.abort() } catch {}
      if (workerMode && workerEpochAbort && workerEpochAbort !== abort) {
        try { workerEpochAbort.abort() } catch {}
      }
    }
    // The host's own order is cancel -> whenIdle -> dispose. dispose() alone does not
    // wait for a tool call in flight, and this fork writes memories *through tools*, so
    // "the fork was stopped" was not true when the timeout path returned: failJob had
    // already handed the range back and the next pass could fork the same window while
    // the old child was still writing. Bounded, because a child that ignores the cancel
    // must not hang the sweep.
    const stopWorker = async () => {
      if (stopped) return
      stopped = true
      cancelActiveWorker('consolidation worker stopped')
      try { offSession?.() } catch {}
      if (idle) {
        let graceTimer
        try {
          await Promise.race([
            idle.then(() => {}, () => {}),
            // Deliberately NOT unref'd: this promise is what we are awaiting, so an
            // unref'd timer lets the event loop drain while the await is still pending
            // and the caller (or the test runner) is left holding a promise that can
            // never settle. A <=5s hold on the loop is the correct trade.
            new Promise((resolve) => { graceTimer = setTimeout(resolve, WORKER_STOP_GRACE_MS) }),
          ])
        } catch {} finally { clearTimeout(graceTimer) }
      }
      try { await handle?.dispose?.() } catch {}
    }
    let turnEnd = null
    let jobId = null
    let scopeChanged = null
    let workerTools = null
    let workerRestriction = null
    let reviewTools = null
    let releaseWindowTools = null
    // 派生“只带父人格”的临时预设：生命周期跨 create，失败路径与 finally 都要注销。
    let forkPresetLease = null
    let derivedFork = false
    let forkPresetRows = 0
    // 执行器选择在 try 内赋值；finally 需要 workerMode 来决定清理口径（worker 模式
    // 不销毁 worker——它的生命周期归 epoch，见 §15.2 改动点 6）。
    let workerMode = false
    // Persistent-worker epoch cancellation state returned by acquireWorker.
    // Live Agents are cancelled through agent.cancel(); abort remains the
    // creation and legacy-host fallback.
    let workerEpochAbort = null
    const assistantTexts = []
    let childId = null
    let accounting = null
    let executionContext = null
    let route = null
    let guardedExtras = []
    // 每次整理都要在活动日志里留一条：谁触发（手动/空闲）、fork 有没有建、结果是完成、
    // 超时还是失败。否则"点了没反应"只能靠翻会话文件才知道发生了什么。
    const finish = (result) => {
      result = { ...result, runner: workerMode ? 'worker' : 'fork', measurement: accounting?.measurement || null,
        ...(derivedFork ? { presetDerived: true, personaRows: forkPresetRows } : {}),
        ...(guardedExtras.length ? { guardExtras: guardedExtras.slice() } : {}) }
      const ok = result?.ok === true
      const skipped = Boolean(result?.skipped)
      const skipText = !skipped
        ? ''
        : (['small-talk', 'no-human-turn', 'no-value', 'no-new-events'].includes(result.skipped)
          ? '跳过（没有值得记的内容）'
          : '跳过 · ' + result.skipped)
      record({
        kind: 'consolidate',
        scope: 'private',
        sessionId,
        libraryId: binding.libraryId || null,
        ok,
        level: ok ? 'info' : (result?.timedOut ? 'warn' : 'error'),
        message: (entityReviewOnly ? '实体自动裁决' : '整理') + (ok ? (skipped ? skipText : '完成') : (result?.timedOut ? '超时' : '失败'))
          + (entityReviewOnly ? '' : force ? ' · 手动' : (options.trigger === 'backlog' ? ' · 水位' : ' · 空闲'))
          + (result?.childId ? ' · fork ' + result.childId.slice(-8) : '')
          + (result?.reasonCode ? ' · ' + result.reasonCode : '')
          + (result?.error ? '：' + String(result.error) : '')
          + (result?.count !== undefined ? ' · 写入 ' + result.count : '')
          + (result?.wrote !== null && result?.wrote !== undefined ? ' · 索引 +' + result.wrote : '')
          + (result?.scanned !== undefined ? ' · 扫描 ' + result.scanned + ' 事件 / 新 ' + (result.fresh ?? '?') : ''),
        detail: { force, jobId, ...result },
        refs: [],
      })
      return result
    }
    try {
      const baseSettings = getSettings()
      const settings = runnerOverride === 'worker' ? { ...baseSettings, consolidationRunner: 'worker' } : baseSettings
      workerMode = settings.consolidationRunner === 'worker'
      accounting = createConsolidationMeasurement(workerMode ? 'worker' : 'fork')
      // 僵尸租约先回收：进程被杀之后 inflight 会留在账本里，不能让一条死记录永久挡住这个会话。
      const recovered = consolidationRuns.recoverStaleLeases()
      if (recovered.length > 0) {
        safeLedger(() => record({ kind: 'check', scope: 'private', ok: true, message: '回收 ' + recovered.length + ' 个过期整理租约', detail: { recovered } }))
      }

      // 读不到会话就什么都不用谈，所以先确认快照能力，再确认 fork 能力——
      // 失败信息要说清缺的是哪一个（readSession/observeSession 还是 agents.create）。
      const sessionQuery = getSessionQuery(ctx)
      const sessionCapabilities = sessionQueryCapabilities(sessionQuery)
      if (!sessionQuery || (!sessionCapabilities.readSession && !sessionCapabilities.observeSession)) {
        return finish({
          ok: false, sessionId, code: 'unavailable', reasonCode: 'no-session-query', settled: false,
          error: 'host has no sessionQuery.readSession / observeSession; historical consolidation is unavailable',
        })
      }
      const agents = ctx.get?.('agents')
      if (typeof agents?.create !== 'function' && typeof agents?.createFromData !== 'function') {
        return finish({ ok: false, sessionId, code: 'unavailable', reasonCode: 'no-agents-service', settled: false, error: 'host has no agents.create; historical consolidation is unavailable' })
      }
      const buildForkSeed = workerMode || entityReviewOnly ? null : await loadForkSeedBuilder()
      if (!workerMode && !entityReviewOnly && !buildForkSeed) {
        return finish({ ok: false, sessionId, code: 'unavailable', reasonCode: 'no-fork-seed', settled: false, error: 'dsh-session buildForkSeed is unavailable' })
      }

      // 安全快照：cut 固定、身份可核验。未闭合的回合、没配对的工具调用、半截 step 在这里就被挡住，
      // rather than pass them to the worker as evidence. If a safe snapshot is unavailable,
      // defer the job.
      const captured = await captureSessionSnapshot(ctx, sessionId, { signal: abort.signal })
      if (!captured.ok) {
        if (captured.code === 'deferred') {
          return finish({ ok: true, sessionId, skipped: captured.reasonCode, settled: false, deferred: true, reasonCode: captured.reasonCode, detail: captured.error })
        }
        // 会话已被删除（host 回答 not found）是正常生命周期，不是整理故障：标记
        // sessionGone（空闲扫描从此跳过）、记 info 级 check 而不是 error——删除的
        // Deleted sessions are a normal lifecycle state, not a consolidation failure.
        if (isGoneSessionError(captured.error)) {
          setSessionBinding(sessionId, { sessionGone: true, sessionGoneAt: new Date().toISOString(), sleepRetryAt: null, sleepAttempts: 0, lastSleepError: null })
          try { clearSessionState(sessionId) } catch {}
          record({
            kind: 'check', scope: 'private', sessionId, libraryId: binding.libraryId || null, ok: true,
            message: '对话已删除，不再整理（session not found）',
            detail: { reasonCode: 'session-gone' },
          })
          return { ok: false, sessionId, code: 'session-gone', reasonCode: 'session-gone', settled: false, retryable: false, error: captured.error }
        }
        return finish({
          ok: false, sessionId, code: captured.code, reasonCode: captured.reasonCode, settled: false,
          retryable: captured.retryable === true, error: captured.error,
        })
      }
      const fullSnapshot = captured.snapshot
      const events = captured.events
      const modelModeSetting = settings.consolidationModelMode || 'inherit'
      let inherited = null
      if (modelModeSetting === 'inherit') {
        try { inherited = liveAgentOptions(agents.get?.(sessionId)) } catch {}
        if (!inherited) inherited = agentOptionsFromConfig(events.findLast(event => event?.type === 'request/header')?.data?.header?.config)
      }
      route = consolidationRoute(settings, inherited, entityReviewOnly)
      const pause = !force && consolidationPause(binding, route, options.now)
      if (pause) return { ok: true, sessionId, skipped: 'tools-paused', deferred: true, settled: false, retryable: false,
        reasonCode: pause.reasonCode, cooldownUntil: new Date(pause.until).toISOString() }
      const failTools = async (reasonCode, failure) => {
        if (workerMode && childId) await retireWorker(ctx, childId, 'failure', { handoff: false })
        if (jobId) consolidationRuns.failLease({ sessionId, jobId, reasonCode, retryable: false, error: failure.error })
        pauseConsolidation({ ...binding, sessionId }, route, reasonCode, failure, options.now, jobId)
        return finish({ ok: false, code: 'unavailable', sessionId, childId, reasonCode, settled: false, retryable: false, toolsPaused: true,
          entityReviewOnly, error: failure.error, ...(entityReviewOnly ? { processed: 0, pending: entityReviewPairs.length } : {}) })
      }
      const storedCursor = Number(binding.lastSleepSeq)
      if (!entityReviewOnly && storedCursor > fullSnapshot.throughSeq) {
        const ledgerState = safeLedger(() => sessionState(sessionId))
        const checked = ledgerState?.checked
        const checkedEvents = checked ? events.filter(event => event.seq >= checked.fromSeq && event.seq <= checked.throughSeq) : []
        const verified = checked && !(Number(ledgerState.inflight?.leaseUntil) > Date.now()) && ['completed', 'skipped'].includes(checked.status)
          && Number.isSafeInteger(checked.fromSeq) && Number.isSafeInteger(checked.throughSeq)
          && checked.fromSeq >= 0 && checked.throughSeq >= checked.fromSeq && checked.throughSeq <= fullSnapshot.throughSeq
          && checkedEvents.length === checked.eventCount && eventSeq(checkedEvents[0]) === checked.fromSeq
          && eventSeq(checkedEvents.at(-1)) === checked.throughSeq
          && checked.snapshotHash === snapshotHash(checkedEvents, checked.fromSeq, checked.throughSeq)
        const current = getSessionBinding(sessionId)
        if (!verified || current?.lastSleepSeq !== binding.lastSleepSeq || scopeGenerationOf(current) !== scopeGenerationOf(binding)) {
          return finish({ ok: false, sessionId, settled: false, retryable: true, reasonCode: 'cursor-ahead-of-snapshot',
            snapshot: snapshotMetaOf(fullSnapshot), error: 'the consolidation cursor is ahead of the transcript and no matching checked snapshot can prove a recovery point' })
        }
        binding = setSessionBinding(sessionId, { lastSleepSeq: checked.throughSeq })
        warn('consolidation cursor recovered for ' + sessionId + ': ' + storedCursor + ' -> ' + checked.throughSeq + ' (checked snapshot verified)')
        record({ kind: 'check', scope: 'private', sessionId, libraryId: binding.libraryId, ok: true,
          message: '整理游标已从核验通过的账本恢复', detail: { reasonCode: 'cursor-recovered', previousSeq: storedCursor, throughSeq: checked.throughSeq, snapshotHash: checked.snapshotHash } })
      }
      const { fresh, candidateEvents } = prepareConsolidationCandidates({ binding, events, force, entityReviewOnly })
      if (events.length === 0) return finish({ ok: false, sessionId, reasonCode: 'empty-snapshot', settled: false, error: 'this session has no content to consolidate' })
      if (candidateEvents.length === 0) {
        return finish({ ok: true, sessionId, skipped: 'no-new-events', settled: true, snapshot: snapshotMetaOf(fullSnapshot) })
      }
      const generationAtStart = scopeGenerationOf(binding)
      // 待检查边界与已确认边界分开记：证据到达就记一次，失败不回退。
      if (!entityReviewOnly) safeLedger(() => noteEvidence({ sessionId, fromSeq: fullSnapshot.fromSeq, throughSeq: fullSnapshot.throughSeq }))

      let value = null
      if (!force && !entityReviewOnly) {
        value = assessConsolidationValue(candidateEvents)
        // 这一批里没有真人回合、或只有一句「好的继续」：这一段确实没什么可整理的，
        // 是终态而不是 deferral——写入完成边界由 cycle 落到 lastSleepAt，下一次真人
        // 消息到达前不再重扫同一个寒暄窗口。
        if (!value.worth) {
          // A terminal policy skip advances the coarse cursor and checked range:
          // otherwise the same greetings stay pending forever and the sweep keeps
          // treating them as a real backlog.
          consolidationRuns.skipWindow({ sessionId, snapshot: fullSnapshot, reasonCode: value.reason })
          return finish({
            ok: true, sessionId, skipped: value.reason, settled: true, deferred: false,
            reasonCode: value.reason, assessment: value, snapshot: snapshotMetaOf(fullSnapshot),
          })
        }
        // 事件/回合水位：积压到一定规模就直接整理，不再等评分。它和空闲触发是
        // 两条腿：空闲保证收尾，水位保证一场持续几小时的会话不会攒到几千条才动。
        const backlog = candidateEvents.length >= CONSOLIDATION_BACKLOG_EVENTS
          || Number(value.humanTurns) >= CONSOLIDATION_BACKLOG_TURNS
        if (options.trigger === 'backlog' && !backlog) {
          return finish({
            ok: true, sessionId, skipped: 'backlog-below-threshold', settled: false, deferred: true,
            reasonCode: 'backlog-below-threshold', assessment: value, snapshot: snapshotMetaOf(fullSnapshot),
            trigger: options.trigger,
          })
        }
        if (!backlog) {
          // 加权判定：短空闲要求分数达标，长空闲（饥饿阈值）无条件放行；
          // 阈值与权重集中在 lib/active-memory.js，可根据回放标定。
          const activeAt = Math.max(...[binding.lastTurnAt, binding.lastInboundAt, binding.lastAgentIdleAt].map(at => Date.parse(at) || 0))
          const idleMinutes = activeAt ? ((options.now ?? Date.now()) - activeAt) / 60_000 : Infinity
          const starved = idleMinutes >= Number(settings.activeMemoryStarvationMinutes ?? ACTIVE_MEMORY_POLICY.starvationMinutes)
          // 小增量顺延：不 fork、不推进游标；下一次触发把这段一起带上。
          // 首次整理（还没有成功游标）不受限，尽快建立记忆基线；饥饿（长时间空闲）
          // 仍然放行，保证收尾；force 手动路径不经过这里。
          const firstPass = binding.lastSleepSeq == null
          if (!starved && !firstPass && Number(value.humanTurns) < CONSOLIDATION_MIN_HUMAN_TURNS) {
            return finish({
              ok: true, sessionId, skipped: 'below-min-turns', settled: false, deferred: true,
              reasonCode: 'below-min-turns', assessment: value, snapshot: snapshotMetaOf(fullSnapshot),
              trigger: options.trigger,
            })
          }
          const evidence = collectEvidence(candidateEvents)
          const wake = assessWake({
            evidence,
            starved,
            transcriptEvents: events.length,
            // No backlog means this entire increment fits in one bounded window.
            windowEvents: candidateEvents.length,
            pendingEvents: candidateEvents.length,
            policy: { ...ACTIVE_MEMORY_POLICY, minScore: Number(settings.activeMemoryMinScore ?? ACTIVE_MEMORY_POLICY.minScore) },
          })
          record({
            kind: 'check',
            scope: 'private',
            sessionId,
            libraryId: binding.libraryId || null,
            ok: wake.wake,
            message: (wake.wake ? '主动检查触发' : '主动检查跳过')
              + ' · score ' + wake.score
              + ' · ' + wake.reason
              + ' · 空闲 ' + (Number.isFinite(idleMinutes) ? Math.round(idleMinutes) + ' 分钟' : '未知')
              + ' · 会话 ' + events.length + ' 事件'
              + ' · 待整理 ' + candidateEvents.length + ' 事件'
              + ' · 快照 ' + fullSnapshot.hash,
            detail: { trigger: options.trigger || 'idle', reason: wake.reason, score: wake.score, parts: wake.parts, starved, transcriptEvents: events.length, pendingEvents: candidateEvents.length, snapshot: snapshotMetaOf(fullSnapshot) },
          })
          if (!wake.wake) return finish({ ok: true, sessionId, skipped: 'low-score', settled: false, assessment: value, score: wake.score, parts: wake.parts, snapshot: snapshotMetaOf(fullSnapshot) })
        }
      }

      const window = planConsolidationWindow(candidateEvents, {
        workerMode,
        entityReviewOnly,
        sleepAttempt: Number(binding.sleepAttempts || 0),
      })
      if (window.events.length === 0) {
        return finish({ ok: true, sessionId, skipped: 'empty-window', settled: true, snapshot: snapshotMetaOf(fullSnapshot) })
      }
      const imageParts = entityReviewOnly ? [] : await consolidationImageParts({ ...binding, sessionId }, window.events)
      const windowSnapshot = {
        ...fullSnapshot,
        fromSeq: window.fromSeq,
        throughSeq: window.throughSeq,
        eventCount: window.events.length,
        hash: snapshotHash(window.events, window.fromSeq, window.throughSeq),
      }
      const snapshot = windowSnapshot
      const snapshotMeta = snapshotMetaOf(windowSnapshot)
      // 范围大小决定等多久：显式给了就听调用方的，没给按这一窗的事件数推。
      const budgetMs = Number.isInteger(maxWaitMs) && maxWaitMs > 0 ? maxWaitMs : consolidationWaitBudget(window.events.length)
      // 幂等：同一份固定快照已经结算过就不再 fork 一次（失败的部分写入靠操作键判同再试，
      // 而不是靠"同一个主题就跳过"）。
      const opKey = operationKey({ sessionId, libraryId: binding.libraryId, snapshotHash: windowSnapshot.hash, scopeGeneration: generationAtStart,
        kind: entityReviewOnly ? 'entity-review' : 'consolidate' })
      const previous = entityReviewOnly ? null : safeLedger(() => findOperation(sessionId, opKey))
      if (previous && (previous.outcome === 'completed' || previous.outcome === 'skipped')) {
        return finish({ ok: true, sessionId, skipped: 'already-consolidated', settled: true, snapshot: snapshotMeta, credential: previous })
      }
      // 同一份快照连续失败到上限就不再「自动」重跑：窗口已经很小，重试成本可控，但
      // 没有新事件的同一段转录不值得无限重试。手动整理（force）是明确的一次再决定，
      // 不受上限约束——否则冻结回放/用户重试都会被永久卡在同一个窗口。新消息会改变
      // 快照哈希，自动路径也重新获得机会。
      const runnerFallbackRetry = runnerOverride === 'worker' && runnerFallback === true && previous?.reasonCode === 'fork-turn-failed'
      if (!force && !runnerFallbackRetry && !['tools-unavailable', 'worker-tools-missing', 'worker-tools-unfiltered'].includes(previous?.reasonCode) && previous?.outcome === 'failed' && Number(previous.failures) >= CONSOLIDATION_SNAPSHOT_FAILURE_LIMIT) {
        // Learn unsupported effort combinations before clearing the freeze and retrying.
        // 清连击，本次直接放行 fork（fork 起点读不到拒绝表就会带档失败——放行前先学习，
        // effort 应用处读到拒绝表即不带档）。已冻结的会话由此自愈，不必等手动 force。
        const failureState = safeLedger(() => sessionState(sessionId), null)
        const lastError = failureState?.lastError ?? null
        const staleRefusal = effortRefusalOf(lastError)
        const newRefusal = staleRefusal && !isEffortRefused(staleRefusal.key)
        const legacyOutputLimit = (previous.reasonCode ?? failureState?.lastReasonCode) === 'fork-turn-failed'
          && /^the fork turn ended max-tokens(?::|$)/.test(String(lastError || ''))
        const outputLimited = previous.reasonCode === 'model-output-limit' || legacyOutputLimit
        const execution = outputLimited ? await consolidationExecutionContext(ctx, sessionId, settings, events) : null
        const changedExecution = execution && (!previous.executionSettingsKey || execution.settingsKey !== previous.executionSettingsKey
          || execution.defaultsComparable && execution.key !== previous.executionKey)
        if (!newRefusal && !changedExecution) {
          // 冷却（issue #4 缺陷 1）：冻结超过冷却期就放行一次真实重试——连击清零交给
          // 下方与 newRefusal/changedExecution 共用的 recordOperation；否则维持熔断。
          const frozenAt = Date.parse(previous.at || '') || 0
          if (Date.now() - frozenAt >= CONSOLIDATION_SNAPSHOT_FAILURE_COOLDOWN_MS) {
            warn('consolidation freeze expired: ' + String(previous.reasonCode || 'snapshot-failed') + ' streak reset after cooldown; retrying this window')
          } else {
            // settled: false（不再假装这段已整理——那是失败熔断，不是终态跳过）：
            // cycle.js 走 deferred 路径，不推 lastSleepAt、不清 lastSleepError，
            // 「整理提醒」里保持可见；冷却到期后闸门自动放行重试。
            const result = {
              ok: true, sessionId, skipped: 'snapshot-failed', settled: false, deferred: true,
              reasonCode: 'snapshot-failed-too-many', cooldownUntil: new Date(frozenAt + CONSOLIDATION_SNAPSHOT_FAILURE_COOLDOWN_MS).toISOString(),
              frozenAt: previous.at || null, snapshot: snapshotMeta, failures: Number(previous.failures) || 0, lastError,
            }
            // 冻结期活动日志去重：同一份冻结记录（按 previous.at 判同）只落一条。
            // cycle.js 现已用 sleepFrozenUntil 在候选阶段退避，正常不再每扫扫入；这里的
            // 去重兜住「冻结期新活动让路后、同哈希再次冻结」的重复返回，避免刷屏。
            const freezeStamp = String(previous.at || '')
            if (frozenLogStamps.get(opKey) !== freezeStamp) {
              frozenLogStamps.set(opKey, freezeStamp)
              return finish(result)
            }
            return result
          }
        }
        if (newRefusal) {
          warn('consolidation unfrozen: ' + staleRefusal.key + ' was refused by the model; retrying this window without the effort')
          markEffortRefused(staleRefusal.key)
        }
        if (changedExecution) warn('consolidation output-limit retry: execution configuration changed or needs its first fingerprint')
        safeLedger(() => recordOperation({ sessionId, key: opKey, outcome: 'failed', ids: previous.ids || [] }))
      }

      // 工具面必须可验证：父会话这一轮真实发给模型的工具表里若没有记忆写工具，
      // A safe snapshot and a verified write-tool surface are required before starting work.
      const probe = probeToolSurface({ ctx, sessionId, events })
      if (!probe.ok && !entityReviewOnly) return await failTools(probe.reasonCode, toolFailure(probe.reasonCode, route, false))

      // 1.3.1：目录与本地召回命中在种子开头一次给全，worker 不再开只读回合。
      const carry = entityReviewOnly ? [] : safeLedger(() => readCarryCandidates(sessionId), [])
      const domain = domainOf(binding)
      const mustCover = entityReviewOnly ? [] : mergeMustCover(carry, mustCoverCandidates(window.events, { domain }))
      const mediaContext = entityReviewOnly ? '' : consolidationMediaContext({ ...binding, sessionId }, window.events)
      const systemHead = selectSeedSystemHead(events, window.events)
      const seedEvents = workerMode || entityReviewOnly ? null : compactSeedEvents(candidateSeedEvents(window.events, { domain }), [
        memoryCatalogEvent({ ...binding, sessionId }),
        memoryRecallEvent({ binding: { ...binding, sessionId }, candidates: mustCover, events: window.events }),
        ...(mediaContext ? [{ type: 'user/message', time: Date.now(),
          data: createUserMessage({ content: [{ type: 'text', text: mediaContext }],
            source: { kind: 'plugin:dsh-memu-memory', form: 'notice', summary: 'memory-media' } }) }] : []),
      ], { ...seedLimitsFor(domain), systemHead })
      if (seedEvents && seedEvents.length === 0) {
        return finish({ ok: true, sessionId, skipped: 'empty-seed', settled: true, snapshot: snapshotMeta })
      }

      jobId = 'cons-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex')
      // Let the lease track the execution budget plus its recovery margin.
      // 走不到超时路径就死的任务（插件重启 / fork 被外力杀掉）不会调 failJob，
      // 固定 15 分钟租约让该会话的重试一直撞 lease-held；预算封顶 600s，
      // 租约最迟在真死后 ~90s 由 recoverStaleJobs 回收，而不是再等 9 分钟。
      const begun = consolidationRuns.beginLease({
        sessionId, jobId, snapshot, binding, budgetMs,
        kind: entityReviewOnly ? 'entity-review' : 'consolidate',
        expectedExternalFoldVersion: externalFoldVersion,
      })
      if (!begun.ok) return finish(begun)

      const header = captured.header || {}
      // 每次整理都留"看了多少、新的多少、真正写了几条"，否则"0 记忆"无法定位是
      // 没触发、被门挡住还是提取空转。
      const freshCount = fresh.length
      let beforeIds = null
      let beforeEntries = null
      try {
        const beforeIndex = loadPrivateIndex(binding.libraryId)
        beforeIds = new Set(Object.keys(beforeIndex.entries))
        beforeEntries = Object.fromEntries(Object.entries(beforeIndex.entries).map(([id, entry]) => [id, entryFingerprint(entry)]))
      } catch { beforeIds = null; beforeEntries = null }

      // 整理 fork 的模型选择（三模式，lib/fork-model.js）。inherit 保持原路径逐字节一致；
      // host 直接指名宿主已激活 route；custom 要先在宿主 llm 注册表确认本插件私有 route
      // 可用（能力缺失/注册失败/服务性探测不过 → 降级回 inherit 或拒绝本次整理，warn 一
      // 行，绝不 fail closed）。fork 的 AgentOptions 没有 baseURL/apiKey 通道，custom 的
      // 自定义端点只能走注册 route。（settings 已在窗口选择处读取。）
      //
      // host/custom 不需要父会话 route：这里不探测父会话，也避免 inheritedAgentOptions 的
      // resume 回退把父会话挂成宿主活视图——活视图会钉住 sessionQuery 的快照，外部追加的
      // persistent log would remain unread. Probe lazily only if the custom route fails.
      if (modelModeSetting === 'inherit' && !inherited) {
        inherited = await inheritedAgentOptions(ctx, sessionId, events)
      }
      const resolved = resolveConsolidationAgentOptions(settings, inherited)
      let agentOptions = resolved.options
      let modelMode = resolved.reason
      if (!agentOptions) {
        // no-inherited-route 与旧失败路径逐字节一致（inherit 模式语义不变）；host/custom
        // 的坏配置各自带 reasonCode，整理提醒能直接说清是哪个配置面写错了。
        if (resolved.reason === 'no-inherited-route') {
          consolidationRuns.failLease({ sessionId, jobId, reasonCode: 'no-parent-route', retryable: true, error: 'cannot inherit the parent model/provider' })
          return finish({ ok: false, sessionId, reasonCode: 'no-parent-route', settled: false, error: 'cannot inherit the parent model/provider; consolidation fork was not created' })
        }
        consolidationRuns.failLease({ sessionId, jobId, reasonCode: resolved.reason, retryable: true, error: 'cannot resolve the consolidation model (' + resolved.reason + ')' })
        return finish({ ok: false, sessionId, reasonCode: resolved.reason, settled: false, error: 'cannot resolve the consolidation model (' + resolved.reason + '); consolidation fork was not created' })
      }
      if (resolved.reason === 'custom') {
        // 每次整理都重挂一次（先卸旧再注册，设置变更自然生效）；成功后才允许 fork 指名
        // dsh-memu-custom。失败降级：有父 route 就回 inherit，没有就只能拒绝。
        const ensured = await ensureConsolidationRoute(ctx, settings)
        if (!ensured.ok) {
          warn('consolidation custom model route unavailable (' + ensured.reason + (ensured.error ? ': ' + ensured.error : '') + '); falling back to the inherited route')
          if (!inherited) inherited = await inheritedAgentOptions(ctx, sessionId, events)
          if (inherited) {
            agentOptions = inherited
            modelMode = 'inherit-fallback'
          } else {
            consolidationRuns.failLease({ sessionId, jobId, reasonCode: 'custom-route-unavailable', retryable: true, error: 'the custom consolidation route is unavailable (' + ensured.reason + ')' })
            return finish({ ok: false, sessionId, reasonCode: 'custom-route-unavailable', settled: false, error: 'the custom consolidation route is unavailable (' + ensured.reason + '); consolidation fork was not created' })
          }
        }
      }

      // 最终 route（含 custom 回退）确定后再覆盖档位、过滤实际生效的组合。
      // inherit 也可能从父 options 带入被拒档位；只克隆子 options，不改父对象或其它参数。
      const effectiveRoute = consolidationRoute(modelMode === 'inherit-fallback' ? { ...settings, consolidationModelMode: 'inherit' } : settings, agentOptions, entityReviewOnly)
      if (effectiveRoute.key !== route.key) {
        route = effectiveRoute
        const latePause = !force && consolidationPause(binding, route)
        if (latePause) {
          consolidationRuns.failLease({ sessionId, jobId, reasonCode: latePause.reasonCode, retryable: false })
          return finish({ ok: true, sessionId, settled: false, deferred: true, skipped: 'tools-paused', retryable: false,
            reasonCode: latePause.reasonCode, cooldownUntil: new Date(latePause.until).toISOString() })
        }
      }
      const effort = settings.consolidationReasoningEffort
      if (effort && effort !== 'inherit') agentOptions = { ...agentOptions, reasoningEffort: effort }
      const effectiveEffort = agentOptions.reasoningEffort
      if (effectiveEffort && isEffortRefused([agentOptions.provider, agentOptions.model, effectiveEffort].join('|'))) {
        warn('consolidation reasoning effort ' + effectiveEffort + ' previously refused by ' + agentOptions.provider + '/' + agentOptions.model + ' — starting the worker/fork without it')
        agentOptions = { ...agentOptions }
        delete agentOptions.reasoningEffort
      }

      // The executor mode is determined when the window is selected. 'fork' remains the
      // default; an explicit 'worker' selection uses the persistent worker pool.
      const modelInfo = await consolidationModelInfo(ctx, agentOptions)
      executionContext = await consolidationExecutionContext(ctx, sessionId, settings, events, modelMode === 'inherit' ? agentOptions : null, modelInfo)
      agentOptions = compatibleEffortOptions(agentOptions, modelInfo)
      let workerAcquired = null
      let workerEpochRecord = null
      let workerIncrement = null
      let dispatchText = null
      let dispatchKind = 'fork'
      if (workerMode) {
        const workerBinding = { ...binding, sessionId }
        workerIncrement = entityReviewOnly ? { records: [], text: '实体候选证据由工具读取。' }
          : loadWorkerIncrement({ sessionId, binding: workerBinding, window, events: window.events })
        if (!workerIncrement.text.trim()) {
          consolidationRuns.failLease({ sessionId, jobId, reasonCode: 'empty-increment', retryable: true })
          return finish({ ok: false, sessionId, settled: false, retryable: true, reasonCode: 'empty-increment', error: 'no readable worker increment; the range stays pending' })
        }
        const current = getSessionBinding(sessionId) || binding
        const privatePrompt = entityReviewOnly ? '' : buildPrivateConsolidationPrompt(sessionId)
        const common = {
          sessionId, binding: workerBinding, snapshot, probe, jobId,
          reason: force ? 'manual' : 'auto', singleOnly: Boolean(binding.consolidationSingleOnly), mustCover,
          contract: receiptContractText({ jobId, snapshotHash: snapshot.hash, autoReceipt: true }),
          incrementRecords: workerIncrement.records,
          incrementText: workerIncrement.source === 'fallback' ? workerIncrement.text : null,
          digest: workerIncrement.digest, catalog: entityReviewOnly ? null : memoryCatalogEvent(workerBinding),
          recall: entityReviewOnly ? null : memoryRecallEvent({ binding: workerBinding, candidates: mustCover, events: window.events }),
          mediaContext,
          domain,
          sceneTime: current.sceneTime || binding.sceneTime || null,
          pendingNote: Boolean(current.consolidationPending), pendingHash: current.consolidationPending?.snapshotHash || null,
          carry: mustCover, lastSleepSeq: binding.lastSleepSeq ?? null,
        }
        const buildPacket = (acquired) => {
          common.probe = workerSurface(agents, acquired.forkId, probe, acquired.tools, acquired.restriction)
          dispatchKind = acquired.birth ? 'handoff' : 'increment'
          if (entityReviewOnly) return buildEntityReviewBrief({ pairs: entityReviewPairs })
          const needsBrief = acquired.birth || acquired.epoch?.reviewOnlyBirth === true
          if (needsBrief) dispatchKind = 'handoff'
          const pack = needsBrief ? buildHandoffPack({
            ...common, includeTail: acquired.handoff !== false, writtenRows: acquired.handoff === false ? [] : null,
          }) : buildIncrementPack(common)
          return needsBrief ? [privatePrompt, '', pack].join('\n') : pack
        }
        const acquireOptions = { settings, probe, agentOptions, header, agentPreset: captured.agentPreset, entityReviewOnly }
        workerAcquired = await acquireWorker(ctx, workerBinding, acquireOptions)
        if (workerAcquired.ok) {
          dispatchText = buildPacket(workerAcquired)
          let packet = measurePacket(dispatchText, dispatchKind)
          if (!packetBudgetFit(workerAcquired.epoch, packet, settings) && !workerAcquired.birth) {
            // The final text, not just the pending increment, must fit. Rebuild at
            // most once, since a handoff includes extra identity/settled-tail text.
            await retireWorker(ctx, workerAcquired.forkId, 'packet-budget', { handoff: true })
            workerAcquired = await acquireWorker(ctx, workerBinding, { ...acquireOptions, afterEpochIndex: workerAcquired.epoch.index })
            if (workerAcquired.ok) {
              dispatchText = buildPacket(workerAcquired)
              packet = measurePacket(dispatchText, dispatchKind)
            }
          }
          if (workerAcquired.ok && !packetBudgetFit(workerAcquired.epoch, packet, settings)) {
            accounting.measurement.packet = { ...packet, dispatched: false }
            await retireWorker(ctx, workerAcquired.forkId, 'packet-too-large', { handoff: false })
            consolidationRuns.failLease({ sessionId, jobId, reasonCode: 'packet-too-large', retryable: true, error: 'the complete first packet exceeds the worker epoch budget' })
            return finish({ ok: false, sessionId, childId: workerAcquired.forkId, settled: false, retryable: true, reasonCode: 'packet-too-large', error: 'the complete worker packet is too large; the range stays pending (no automatic unsafe truncation)' })
          }
        }
        if (!workerAcquired.ok) {
          consolidationRuns.failLease({ sessionId, jobId, reasonCode: workerAcquired.reasonCode || 'worker-acquire-failed', retryable: true, error: workerAcquired.error || null })
          return finish({
            ok: false, sessionId, settled: false, retryable: true,
            reasonCode: workerAcquired.reasonCode || 'worker-acquire-failed',
            error: workerAcquired.error || 'the consolidation worker could not be acquired',
          })
        }
        childId = workerAcquired.forkId
        handle = workerAcquired.handle
        workerTools = workerAcquired.tools
        workerRestriction = workerAcquired.restriction
        workerEpochRecord = workerAcquired.epoch
        workerEpochAbort = workerAcquired.epochAbort || null
        accounting = createConsolidationMeasurement('worker', { sessionId: childId, afterSeq: workerAcquired.eventCursor ?? workerEpochRecord.lastEventSeq })
      } else {
        childId = 'memu-consolidate-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex')
        // 种子只种这一窗：worker 看到的世界就是它要对账的那一段，窗口之外的事件
        // 留给下一批。seq 已按 compactSeedEvents 重排成从 0 连续，inheritedEventCount
        // 必须等于种子长度（不是父会话的 throughSeq），否则宿主会拒绝这份种子。
        // 保留仍存在的会话 cwd；旧目录失效时回退 dataDir，避免宿主拒绝启动回合。
        const forkCwd = resolveConsolidationCwd(header.cwd)
        const created = await createConsolidationFork(ctx, {
          agents,
          childId,
          cwd: forkCwd,
          parentSessionId: sessionId,
          parentPresetId: captured.agentPreset,
          seedEvents,
          buildForkSeed,
          createAgent: createConsolidationAgent,
          agentOptions,
          signal: abort.signal,
        })
        forkPresetLease = created.forkPresetLease
        derivedFork = created.derivedFork
        forkPresetRows = created.personaRowCount
        if (!created.ok) {
          const failure = String(created.error?.message || created.error)
          recordErrorDiagnostic(created.error, { code: 'CONSOLIDATION_FORK_CREATE_FAILED', scope: 'workers', source: 'consolidation', operation: 'create', context: { sessionId }, alert: false })
          consolidationRuns.failLease({ sessionId, jobId, reasonCode: 'fork-create-failed', retryable: true, error: failure })
          return finish({
            ok: false, sessionId, childId, settled: false, retryable: true,
            reasonCode: 'fork-create-failed',
            error: 'the host rejected the consolidation fork: ' + failure,
          })
        }
        handle = created.handle
      }

      // header 无法证明 worker 有写工具时（PTC 会话名单只有 run_code / 旧会话没有名单），
      // 把 worker 读写面挂进 fork 自己的 scope，保证 SDK 面（PTC）与原生面（普通会话）都真能写入。
      // 标准 preset 的 fork 名单里已有 memu_*（probe.hasWrite === true），不重复挂。
      // 持久 worker 切换任务时由 acquireWorker 在空闲后更换工具，实体复核只临时挂复核工具。
      // 派生“只带父人格”预设的 fork 例外：组合里没有任何记忆工具行，父名单有写工具
      // 也不代表子组合有，必须强制挂载。
      if (!workerMode) {
        if (!entityReviewOnly && (derivedFork || probe.hasWrite !== true)) {
          workerTools = await attachWorkerTools(agents, childId, sessionId)
        }
        workerRestriction = await restrictWorkerTools(agents, childId, sessionId, entityReviewOnly ? REVIEW_TOOLS : CONSOLIDATION_TOOLS)
      }
      if (entityReviewOnly) {
        reviewTools = await ensureEntityReviewTools(agents, childId, sessionId, workerTools)
        if (reviewTools.missing?.length) return await failTools('entity-review-tools-missing', toolFailure('entity-review-tools-missing', route, false))
      }
      releaseWindowTools = restrictWindowTools(agents, childId, entityReviewOnly)
      const surface = workerSurface(agents, childId, probe, workerTools, workerRestriction, entityReviewOnly ? REVIEW_TOOLS : CONSOLIDATION_TOOLS)
      if (!entityReviewOnly && surface.verified && !surface.hasWrite) {
        return await failTools('worker-tools-missing', toolFailure('worker-tools-missing', route, false))
      }
      const extraNames = extraToolNames(surface.extras)
      // 宿主自己按 agent 作用域挂的程序入口（cua_run_code / run_code）既不是预设行，也
      // 不受 restrict 裁剪：派生 fork 一定看得到它们，不算父工作工具泄漏（任务书里另
      // 有“只使用列出的工具”）。除此之外的 extras 仍然说明派生组合没起作用。
      const hostEntries = extraNames.filter(name => HOST_PROGRAM_ENTRIES.includes(name))
      const unmasked = extraNames.filter(name => !HOST_PROGRAM_ENTRIES.includes(name))
      // 派生 fork 的契约是“工具面干净”：还有 extras 说明派生组合没起作用，验不出工具面
      // 则不能把未验证当成功。两种情况都不派发 prompt，直接让入口层改走隔离 worker——
      // 比启动一个模型仍看得见工作工具的 fork 更安全。
      if (derivedFork && !entityReviewOnly && (surface.verified !== true || unmasked.length > 0)) {
        const reasonCode = unmasked.length > 0 ? 'derived-fork-extra-tools' : 'derived-fork-unverified'
        guardedExtras = unmasked.slice()
        recordDiagnostic({ level: 'warn', code: 'CONSOLIDATION_DERIVED_FORK_UNSAFE', scope: 'workers', operation: 'consolidation', source: 'consolidation',
          message: reasonCode === 'derived-fork-extra-tools'
            ? `派生整理预设的子会话仍可见 ${unmasked.length} 个额外工具（${unmasked.join('、')}），本次未派发。`
            : '派生整理预设的子会话工具面无法验证，本次未派发。',
          alert: false })
        try { await handle?.dispose?.() } catch {}
        consolidationRuns.failLease({ sessionId, jobId, reasonCode, retryable: true,
          error: reasonCode === 'derived-fork-extra-tools'
            ? 'the derived consolidation fork still exposes extra tools: ' + unmasked.join(',')
            : 'the derived consolidation fork tool surface could not be verified' })
        return finish({
          ok: false, sessionId, childId, settled: false, retryable: true, reasonCode,
          derivedPreset: true, snapshot: snapshotMeta,
          ...(unmasked.length ? { workerToolsGuarded: unmasked } : {}),
          error: reasonCode === 'derived-fork-extra-tools'
            ? 'the derived consolidation fork still exposed extra tools; nothing was dispatched'
            : 'the derived consolidation fork tool surface could not be verified; nothing was dispatched',
        })
      }
      if (derivedFork && hostEntries.length) {
        recordDiagnostic({ level: 'info', code: 'CONSOLIDATION_DERIVED_FORK_HOST_ENTRY', scope: 'workers', operation: 'consolidation', source: 'consolidation',
          message: `派生整理 fork 仍可见宿主程序入口（${hostEntries.join('、')}）；本任务书已限定只使用列出的记忆工具。`,
          alert: false })
      }
      if (extraNames.length && !derivedFork) {
        guardedExtras = extraNames.slice()
        if (!workerRestriction?.guarded) return await failTools('worker-tools-unfiltered', toolFailure('worker-tools-unfiltered', route, false, extraNames))
        recordDiagnostic({ level: 'warn', code: 'CONSOLIDATION_GUARDED_TOOLS', scope: 'workers', operation: 'consolidation', source: 'consolidation',
          message: `整理子会话仍可见 ${surface.extras.length} 个额外工具，已禁止执行（${extraNames.join('、')}）。`, alert: false })
      }
      // Counters are shared by fork/worker; only the latter persists an epoch.
      if (!workerMode) {
        accounting = createConsolidationMeasurement('fork', { sessionId: childId })
        const brief = buildWorkerBrief({
          snapshot, probe: surface, jobId, mustCover, autoReceipt: true, domain,
          contract: receiptContractText({ jobId, snapshotHash: snapshot.hash, autoReceipt: true }),
          reason: force ? 'manual' : 'auto', singleOnly: Boolean(binding.consolidationSingleOnly),
        })
        dispatchText = entityReviewOnly ? buildEntityReviewBrief({ pairs: entityReviewPairs })
          : [buildPrivateConsolidationPrompt(sessionId), '', brief].join('\n')
      }
      accounting.measurement.packet = measurePacket(dispatchText, dispatchKind)

      // 先记"已开始"再等结果：一个大会话的 fork 可能跑好几分钟，没有这条记录，
      // 侧边栏和日志页在等待期间只会显示上一次的结果，用户会以为按钮没生效。
      record({
        kind: 'consolidate',
        scope: 'private',
        sessionId,
        libraryId: binding.libraryId || null,
        ok: true,
        message: (entityReviewOnly ? '实体自动裁决已开始' : '整理已开始 · ' + (force ? '手动' : (options.trigger === 'backlog' ? '水位' : '空闲')))
          + ' · fork ' + childId.slice(-8)
          + ' · 窗口 ' + window.events.length + ' 条事件（父会话 ' + events.length + ' 条 / 新 ' + freshCount + ' 条）'
          + (window.remaining > 0 ? ' · 还余 ' + window.remaining : '')
          + ' · 预算 ' + Math.round(budgetMs / 1000) + 's · 快照 ' + snapshot.hash,
        detail: { childId, jobId, force, trigger: options.trigger || 'idle', events: window.events.length, transcriptEvents: events.length, fresh: freshCount, remaining: window.remaining, budgetMs, phase: 'started', snapshot: snapshotMeta,
          modelMode, runner: workerMode ? 'worker' : 'fork', measurement: accounting.measurement,
          ...(derivedFork ? { presetDerived: true, personaRows: forkPresetRows } : {}),
          workerToolsVisible: surface.tools, workerToolsVerified: surface.verified,
          ...(unmasked.length ? { workerToolsGuarded: unmasked } : {}),
          ...(hostEntries.length ? { workerToolsHostEntries: hostEntries } : {}),
          probe: { source: probe.source, hasWrite: probe.hasWrite, ptc: probe.ptcObserved === true },
          ...(reviewTools ? { reviewToolsAttached: reviewTools.attached, reviewToolsVerified: reviewTools.missing !== null } : {}),
          ...workerToolsMeta(workerTools, entityReviewOnly) },
      })

      // turn/end 是这一轮的唯一权威结果；whenIdle 只说明 driver 停了（失败的回合也停）。
      // 顺带从同一个公共事件流里收三样东西：worker 的正文（回执在里面）、
      // 它的工具动作（用来在写入途中重验父授权），以及父会话自己是否动过。
      const childSession = handle?.agent?.session
      const parentAgent = (() => { try { return agents.get?.(sessionId) || null } catch { return null } })()
      const parentLive = parentAgent?.session || null
      const isParentSession = (session) => session === parentLive || (session && parentLive === null && session?.id === sessionId)
      const revalidate = (source) => {
        if (scopeChanged) return
        const now = scopeGenerationOf(getSessionBinding(sessionId))
        if (!generationAtStart || now === generationAtStart) return
        scopeChanged = { source, expected: generationAtStart, actual: now }
        record({
          kind: 'consolidate', scope: 'private', sessionId, libraryId: binding.libraryId || null, ok: false, level: 'warn',
          message: '整理作废：父会话授权变化（' + source + '）',
          detail: { jobId, childId, ...scopeChanged },
        })
        cancelActiveWorker('parent authorization changed')
      }
      if (typeof ctx.on === 'function' && childSession) {
        try {
          offSession = ctx.on('session/event', (session, event) => {
            if (session === childSession) {
              if (!accounting.observe(event)) return
              if (event?.type === 'turn/end') { turnEnd = event; return }
              // 软上限提示按工具调用计数触发；硬停按「模型工具轮次」（assistant 含工具调用消息或独立 burst）触发，
              // 一轮内并行 16 个工具调用只触发收尾提示，不会被误判成 16 轮模型循环而自残 abort。
              const sendWrapupGuidance = () => {
                if (wrapupSent || entityReviewOnly) return
                wrapupSent = true
                const guidance = workerRoundGuidance(WORKER_WRAPUP_ROUND)
                if (guidance) {
                  try {
                    const queued = handle.agent.followup(noticeMessage(guidance.text, '整理收尾提示'))
                    Promise.resolve(queued)
                      .then(() => accounting.dispatch(guidance.text, 'wrapup'))
                      .catch((error) => warn('consolidation wrapup followup failed: ' + describeError(error)))
                  } catch (error) { warn('consolidation wrapup followup failed: ' + describeError(error)) }
                }
              }
              const bumpToolRound = () => {
                workerToolRounds += 1
                const hardStopRounds = entityReviewOnly ? Math.max(WORKER_HARD_STOP_ROUND, (entityReviewPairs.length + 1) * 4) : WORKER_HARD_STOP_ROUND
                if (workerToolRounds >= hardStopRounds) {
                  hardStopTriggered = true
                  cancelActiveWorker('consolidation worker tool-round limit')
                }
              }
              if (event?.type === 'turn/start' || event?.type === 'step/start' || event?.type === 'step/end' || event?.type === 'turn/end') workerToolBurstOpen = false
              if (event?.type === 'assistant/message') {
                workerToolBurstOpen = false
                const blocks = event?.data?.message?.content
                if (Array.isArray(blocks)) {
                  if (blocks.some(block => block?.type === 'tool-call')) {
                    workerToolBurstOpen = true
                    bumpToolRound()
                  }
                  for (const block of blocks) {
                    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
                      assistantTexts.push(block.text)
                    }
                  }
                }
                return
              }
              // 工具动作是写入的落点：每出现一次就重验一次父授权，变了立刻停掉这条 fork。
              if (event?.type === 'tool/call' || event?.type === 'tool/result' || event?.type === 'tool/ptc-dispatch' || event?.type === 'tool/ptc-dispatch-start') {
                revalidate('worker-write')
                const data = event.data
                const id = data?.subCallId ?? data?.callId ?? data?.message?.toolCallId ?? data?.message?.source?.callId ?? data?.message?.callId
                const toolName = String(data?.name || data?.toolName || event?.name || '')
                if ((event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/ptc-dispatch') && writeToolNameSet.has(toolName)) {
                  workerWriteToolCalls.add(id != null ? `${event.type}|${id}` : `anon:${workerWriteToolCalls.size}`)
                }
                if (event.type === 'tool/call') {
                  workerToolCallsTotal += 1
                  if (!wrapupSent && !entityReviewOnly && workerToolCallsTotal >= WORKER_WRAPUP_ROUND) sendWrapupGuidance()
                  if (!workerToolBurstOpen) {
                    workerToolBurstOpen = true
                    bumpToolRound()
                  }
                }
                if (id != null) {
                  const key = JSON.stringify([event.type.startsWith('tool/ptc-'), id])
                  if (workerToolCalls.has(key)) return
                  workerToolCalls.add(key)
                }
                return
              }
              return
            }
            // 用户又说话了：父会话的库/域/上下文可能已经被切换，重新比一次指纹。
            if (isParentSession(session) && (event?.type === 'turn/start' || event?.type === 'user/message')) revalidate('parent-activity')
          })
        } catch {}
      }

      // The fork must write into the parent's library, not derive one from its own
      // freshly minted session id.
      setSessionBinding(childId, {
        libraryId: binding.libraryId,
        consolidationFork: true,
        entityReviewOnly,
        entityReviewPairs: entityReviewOnly ? entityReviewPairs : null,
        // 整理发生在几小时后，父会话此刻的心境不是这段转录里那件事的情绪，所以 fork
        // 不继承 mood。显式写 null 而不是留空：缺字段和「这一刻是中性」在写入时都走
        // 同一条兜底，但只有 null 能把「后台 worker 没有当下心境」说清楚。
        mood: null,
        // The fork writes memories on the same logical clock as its parent. Without
        // this the worker falls back to the wall clock at fork time; the per-turn
        // [事件时间] markers in the seed remain the authoritative override.
        sceneTime: binding.sceneTime || null,
        parentSessionId: sessionId,
        parentScopeGeneration: generationAtStart,
        snapshotHash: snapshot.hash,
        // 调试/测试用：worker 的回执范围必须和这两项一致，否则 completeJob 不会推进。
        snapshotFromSeq: snapshot.fromSeq,
        snapshotThroughSeq: snapshot.throughSeq,
        snapshotEventCount: snapshot.eventCount,
        jobId,
        scopeKey: binding.scopeKey,
        memoryOwnerSessionId: binding.memoryOwnerSessionId || sessionId,
        memoryContext: binding.memoryContext || {},
        memoryIntegration: binding.memoryIntegration || null,
        globalCurationAllowed: binding.globalCurationAllowed,
        useLibrary: true,
        useGlobal: binding.useGlobal === true,
        domain: binding.domain,
        domainOverride: binding.domainOverride || null,
      })
      // worker 模式（§15.2 改动点 3）：子绑定补 epoch 副本；sceneTime 每窗重读父绑定
      // （RP 剧情可能推进；现状 fork 是诞生时定死一次，worker 路径每窗刷新，§6）。
      if (workerMode && workerEpochRecord) {
        const sceneTimeNow = (() => {
          try { return getSessionBinding(sessionId)?.sceneTime || binding.sceneTime || null } catch { return binding.sceneTime || null }
        })()
        setSessionBinding(childId, { workerEpoch: workerEpochRecord, sceneTime: sceneTimeNow })
      }

      // 写入前最后一次重验：这次的授权还成立吗？不成立就别把 prompt 发出去。
      revalidate('pre-dispatch')
      if (scopeChanged) {
        // worker 模式：scope 已污染，立即退役且不交接（§4.5 条件 1）。
        if (workerMode && childId) { try { await retireWorker(ctx, childId, 'scope-change', { handoff: false }) } catch {} }
        consolidationRuns.failLease({ sessionId, jobId, reasonCode: 'parent-scope-changed', retryable: false, error: 'the parent conversation changed scope before dispatch' })
        return finish({
          ok: false, sessionId, childId, settled: false, retryable: false, reasonCode: 'parent-scope-changed',
          error: 'the parent conversation switched library, scope or memory context before the worker was dispatched; nothing was credited',
        })
      }

      // 本窗图片全部随任务书投递；失败不结算，未入本窗的图片留给后续窗口。
      const finalDispatch = imageParts.length
        ? `本次任务附带 ${imageParts.length} 张图片（按本窗出现顺序，可直接看像素理解内容；attachments 引用仍只接受 sha256）。\n${dispatchText}`
        : dispatchText
      // Measure exactly the final followup text, including all separators/briefs.
      await dispatchConsolidation(ctx, handle, finalDispatch, '整理这场对话的私有记忆', imageParts)
      accounting.dispatch(finalDispatch, dispatchKind)
      // followup only queues. whenIdle says the driver stopped; turn/end says
      // whether that turn actually succeeded, so both are checked below.
      idle = typeof handle.agent.whenIdle === 'function' ? handle.agent.whenIdle() : Promise.resolve()
      let timer = null
      let outcome
      try {
        const wait = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), budgetMs) })
        outcome = await Promise.race([idle.then(() => 'done'), wait])
      } finally { clearTimeout(timer) }

      // worker 模式 epoch 记账（§4.5/§15.2 改动点 3）：本窗增量 + 观测到的 worker 产出
      // 并入 chars、windows +1；whenIdle 正常完成记 lastIdleAt（条件 4 的 TTL 起算点）。
      // 结算成功后的超时清零在 completeJob 之后单独落一次。
      if (workerMode) {
        workerEpochRecord = recordEpochProgress({ sessionId }, {
          measurement: accounting.measurement,
          reviewOnlyBirth: entityReviewOnly && (workerAcquired.birth || workerAcquired.epoch?.reviewOnlyBirth === true),
          idleAt: outcome === 'done' ? Date.now() : null,
        }) || workerEpochRecord
      }

      let wrote = null
      let decision = null
      let completion = null
      if (outcome === 'done') {
        const failure = turnEndFailure(turnEnd)
        if (failure) {
          // batch 参数的 JSON 畸形是模型生成问题，不是整理逻辑故障：标记下一次
          // 只用逐条 remember，并让重试路径接住（consolidateAll 已有 2 次重试）。
          const batchJsonInvalid = /memu_private_remember_batch/.test(String(failure))
            && /JSON|Expected ','|after array element/.test(String(failure))
          const outputLimited = turnEnd?.data?.reason?.kind === 'max-tokens'
          const execution = outputLimited ? executionContext : null
          const reasonCode = hardStopTriggered ? 'tool-loop-hard-stop' : outputLimited ? 'model-output-limit' : batchJsonInvalid ? 'batch-json-invalid' : 'fork-turn-failed'
          const outputLimitError = outputLimited
            ? failure + '; 输出预算不足（含思考/剩余上下文限制），请调整宿主最大输出 token 或使用模型支持的思考档位；待处理范围未结算'
            : failure
          // 思考强度不被支持 = 配置与模型不匹配，失败发生在回合起点、代价极小：
          // 学习该组合（下次 fork 不带档）并把本次标记可重试，让下一次扫描很快接住。
          const effortRefusal = effortRefusalOf(failure)
          if (effortRefusal) {
            markEffortRefused(effortRefusal.key)
            // 同时清掉该快照的失败连击：失败是配置不匹配（已学习），不是这段转录有病——
            // 不清零的话 snapshot-failed-too-many 闸门会让自动重试永远进不来。
            safeLedger(() => recordOperation({ sessionId, key: opKey, outcome: 'failed', ids: [] }))
          }
          if (batchJsonInvalid) setSessionBinding(sessionId, { consolidationSingleOnly: true })
          // worker 模式：回合失败即退役条件 5，不带病工作、不做交接（§4.5）。
          if (workerMode && childId) { try { await retireWorker(ctx, childId, 'failure', { handoff: false }) } catch {} }
          const retryable = hardStopTriggered || outputLimited || batchJsonInvalid || Boolean(effortRefusal)
          consolidationRuns.failLease({ sessionId, jobId, reasonCode, retryable, error: outputLimitError, executionKey: execution?.key || null, executionSettingsKey: execution?.settingsKey || null, executionDefaultsComparable: execution?.defaultsComparable ?? true })
          return finish({
            ok: false, error: 'consolidation fork failed: ' + outputLimitError, sessionId, childId,
            settled: false, timedOut: false, retryable, reasonCode,
            ...(outputLimited ? { configuredMaxTokens: agentOptions.maxTokens ?? execution.maxTokens } : {}),
          })
        }
        // 父授权重验：写入可能已经落了一部分，但凭证只有在授权还成立时才算数。
        const generationNow = scopeGenerationOf(getSessionBinding(sessionId))
        if (scopeChanged || (generationAtStart && generationNow !== generationAtStart)) {
          if (workerMode && childId) { try { await retireWorker(ctx, childId, 'scope-change', { handoff: false }) } catch {} }
          consolidationRuns.failLease({ sessionId, jobId, reasonCode: 'parent-scope-changed', retryable: false, error: 'the parent conversation changed scope during consolidation' })
          return finish({
            ok: false, sessionId, childId, settled: false, retryable: false, reasonCode: 'parent-scope-changed',
            error: 'the parent conversation switched library, scope or memory context while the worker was running; the result was not credited (writes that already landed stay in the library, the range stays pending)',
          })
        }
        // 兼容字段 lastSleepSeq 只能跟着凭证走：没有对账过的结果就不算整理过，
        // Otherwise the legacy cursor could mark failed work as completed.
        if (entityReviewOnly) {
          const pending = pendingEntityReviewPairs({ exec: { agent: { session: { header: { id: sessionId } } } },
            libraryId: binding.libraryId, pairs: entityReviewPairs, verify: true })
          const noActions = accounting.measurement.logicalToolCalls === 0 && accounting.measurement.toolEvents === 0
          if (pending.length && noActions && route.proxy) {
            return await failTools('receipt-unverified', toolFailure('receipt-unverified', route, true))
          }
          if (!pending.length) clearConsolidationPause(sessionId, route, !noActions)
          if (workerMode && !pending.length) recordEpochProgress({ sessionId }, { settled: true, progress: false })
          consolidationRuns.releaseEntityReviewLease({ sessionId, jobId })
          return finish({ ok: pending.length === 0, sessionId, childId, entityReviewOnly: true,
            settled: pending.length === 0, processed: entityReviewPairs.length - pending.length, pending: pending.length,
            ...(pending.length ? { reasonCode: 'entity-review-not-settled', error: 'some entity candidates have no persisted decision; retry with backoff' } : {}) })
        }
        if (beforeIds) {
          try {
            const afterIds = Object.keys(loadPrivateIndex(binding.libraryId).entries)
            wrote = afterIds.filter((id) => !beforeIds.has(id)).length
          } catch { wrote = null }
        }
        let index = null
        try { index = loadPrivateIndex(binding.libraryId) } catch { index = null }
        // 完成不是"没报错"：worker 的回执 + 库里的真实变化，两边对上才结算。
        const workerText = assistantTexts.join('\n')
        const finalWorkerText = assistantTexts.length ? assistantTexts[assistantTexts.length - 1] : ''
        const zeroCalls = accounting.measurement.logicalToolCalls === 0 && accounting.measurement.toolEvents === 0
        // 只读工具（如 link_suggest / recall）或非写调用留下的整库 diff 不归因给本 worker：只有实际调过写工具才比对库 diff。
        const noWriteCalls = workerWriteToolCalls.size === 0
        decision = decideCompletion({
          text: workerText,
          finalText: finalWorkerText,
          wrote: noWriteCalls ? 0 : wrote,
          index: noWriteCalls ? { entries: {} } : index,
          beforeIds,
          beforeEntries,
          expectedJobId: jobId,
          expectedSnapshotHash: snapshot.hash,
          autoReceipt: { jobId, snapshotHash: snapshot.hash, checkedRange: { fromSeq: snapshot.fromSeq, throughSeq: snapshot.throughSeq } },
        })

        if (!decision.advance) {
          if (decision.status === 'deferred') {
            // 显式延后不是失败：写退避 retryAt、保留 pending，不记 failed、不增失败连击、不触发冻结，也不退役健康 worker。
            const deferred = consolidationRuns.deferWindow({ sessionId, jobId, decision, snapshot: snapshotMeta })
            return finish({ ...deferred, childId })
          }
          const failure = toolFailure(decision.reasonCode, route, zeroCalls)
          if (failure) return await failTools(decision.reasonCode, failure)
          // worker 模式：对账不过 = 退役条件 5（无交接）；已写入的条目保留，区间回 pending。
          if (workerMode && childId) { try { await retireWorker(ctx, childId, 'failure', { handoff: false }) } catch {} }
          consolidationRuns.failLease({
            sessionId, jobId, reasonCode: decision.reasonCode || 'not-settled',
            retryable: decision.retryable !== false, error: decision.error || null,
          })
          return finish({
            ok: false, sessionId, childId, settled: false, retryable: decision.retryable !== false,
            status: decision.status, outcome: decision.outcome, reasonCode: decision.reasonCode,
            counts: decision.counted || null, snapshot: snapshotMeta,
            error: decision.error || ('consolidation result was not verified: ' + String(decision.reasonCode || 'unknown')),
          })
        }
        const settlement = await consolidationRuns.settleReceipt({
          sessionId, jobId, snapshot, operationKey: opKey,
          decision, route, accounting, workerMode, mustCover, binding, index,
        })
        completion = settlement.completion
        if (!completion?.advanced) {
          return finish({ ok: false, sessionId, childId, settled: false, retryable: true,
            reasonCode: 'ledger-not-advanced', snapshot: snapshotMeta,
            error: 'the consolidation ledger could not verify the covered snapshot range' })
        }
        if (workerMode) workerEpochRecord = settlement.epoch || workerEpochRecord
      }
      // A timeout is not success: the fork may still be mid-write. It has to come
      // back with a message, not just `timedOut` — the settings button renders
      // `result.error` and an empty string there is indistinguishable from a click
      // that did nothing at all (observed: two clicks, no feedback, no memories).
      if (outcome === 'timeout') {
        if (workerMode) {
          // 持久模式（§4.4）：超时 = 废弃本回合的结算，不废弃 worker。已写入的条目保留
          // （本来如此）；游标不进（failJob 照旧）；区间回 pending；下一窗增量包开头带
          // 「上窗未结算」核对说明（consolidationPending 标记）。连续 2 次超时升级退役
          // （防反复卡死吃窗口），退役允许交接——worker 上下文没坏，只是慢。
          workerEpochRecord = recordEpochProgress({ sessionId }, { timeout: true, progress: false }) || workerEpochRecord
          if (!entityReviewOnly) setSessionBinding(sessionId, { consolidationPending: { snapshotHash: snapshot.hash, jobId, at: new Date().toISOString() } })
          if ((Number(workerEpochRecord?.timeouts) || 0) >= WORKER_TIMEOUT_LIMIT) {
            try { await retireWorker(ctx, childId, 'timeout-x2', { handoff: true }) } catch {}
          }
        } else {
          // Stop the writer before releasing the range, not after. Waiting matters here
          // because a tool call already in flight can still land a memory on disk, and the
          // range going back to pending is what lets the next pass redo this window.
          await stopWorker()
        }
        consolidationRuns.failLease({
          sessionId, jobId, reasonCode: 'timeout',
          error: workerMode
            ? 'timed out before a receipt; the turn was abandoned and the range is pending again (a tool call already in flight may have written; the worker is kept for the next window)'
            : 'timed out before a receipt; the worker was stopped first, but a tool call already in flight may have written',
        })
        return finish({
          ok: false,
          sessionId,
          childId,
          settled: false,
          timedOut: true,
          reasonCode: 'timeout',
          // The next pass must not assume this window left nothing behind: the range is
          // pending again and some writes may already have landed.
          partialWritesPossible: true,
          error: workerMode
            ? 'consolidation timed out after ' + Math.round(budgetMs / 1000) + 's over ' + window.events.length + ' events; the turn was abandoned and the range was released (memories written before the timeout are kept, the worker is kept). Retry, or consolidate a shorter conversation.'
            : 'consolidation timed out after ' + Math.round(budgetMs / 1000) + 's over ' + window.events.length + ' events; the fork was stopped before the range was released (memories written before the timeout are kept). Retry, or consolidate a shorter conversation.',
        })
      }
      return finish({
        ok: outcome === 'done',
        sessionId,
        childId,
        settled: outcome === 'done',
        timedOut: false,
        status: decision?.status || null,
        outcome: decision?.outcome || null,
        reasonCode: decision?.reasonCode || null,
        counts: decision?.counted || null,
        createdIds: decision?.createdIds || [],
        updatedIds: decision?.updatedIds || [],
        heldIds: decision?.heldIds || [],
        receipt: decision?.receipt
          ? { status: decision.receipt.status, outcome: decision.receipt.outcome, reasonCode: decision.receipt.reasonCode }
          : null,
        credential: completion?.checked ? { checked: completion.checked, pending: completion.pending } : null,
        snapshot: snapshotMeta,
        scanned: window.events.length,
        fresh: freshCount,
        remaining: window.remaining,
        window: { fromSeq: window.fromSeq, throughSeq: window.throughSeq },
        wrote,
      })
    } catch (error) {
      // worker 模式：异常 = 退役条件 5（无交接）；fork 模式的销毁留给 finally。
      recordErrorDiagnostic(error, { code: 'CONSOLIDATION_EXECUTION_FAILED', scope: 'workers', source: 'consolidation', operation: 'dispatch', context: { sessionId }, alert: false })
      if (workerMode && childId && handle) { try { await retireWorker(ctx, childId, 'failure', { handoff: false }) } catch {} }
      const imageFailure = String(error?.code || '').startsWith('consolidation-image-')
      const reasonCode = imageFailure ? error.code : 'exception'
      if (imageFailure) warn(reasonCode + ': ' + describeError(error))
      if (jobId) consolidationRuns.failLease({ sessionId, jobId, reasonCode, ...(imageFailure ? { retryable: true } : {}), error: String(error?.message || error) })
      return finish({ ok: false, sessionId, settled: false, ...(imageFailure ? { retryable: true } : {}), reasonCode, error: String(error?.message || error) })
    } finally {
      try { await disposeConsolidationForkPreset(forkPresetLease) } catch {}
      forkPresetLease = null
      try { releaseWindowTools?.() } catch {}
      try { reviewTools?.dispose?.() } catch {}
      if (entityReviewOnly && jobId) consolidationRuns.releaseEntityReviewLease({ sessionId, jobId })
      finishConsolidationRun(sessionId)
      if (workerMode) {
        // 持久 worker（§15.2 改动点 6）：每窗 finally 只清 inFlight 与本轮局部资源——
        // per-window 重验监听随窗摘除；worker 本体、工具面与子绑定留给 epoch
        // （retireWorker 与插件停用负责销毁）。'fork' 路径的清理原样保留。
        try { offSession?.() } catch {}
      } else {
        try { await stopWorker() } catch {}
        try { workerTools?.dispose?.() } catch {}
        try { workerRestriction?.dispose?.() } catch {}
        try { if (childId) deleteSessionBinding(childId) } catch {}
      }
    }
  }

  return { requestHistoricalConsolidation }
}
