export const WORKER_EPOCH_USAGE_FIELDS = Object.freeze([
  'inputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'outputTokens',
  'reasoningTokens',
])

/**
 * Own the in-process worker epoch registry, accounting and retirement sequence.
 * State, activity logging, host lookup and model-output policy are injected so
 * the worker pool remains the only composition root and the dependency remains
 * one-way.
 */
export function createWorkerEpochService(dependencies = {}) {
  const {
    getSessionBinding,
    setSessionBinding,
    deleteSessionBinding,
    recordActivity,
    getAgents,
    warn,
    workerOutputFactor,
    observeWorkerOutputFactor,
    cancelAgent = () => false,
  } = dependencies
  const retireIdleWaitMs = dependencies.retireIdleWaitMs === undefined
    ? 5_000
    : Number(dependencies.retireIdleWaitMs)
  const required = {
    getSessionBinding,
    setSessionBinding,
    deleteSessionBinding,
    recordActivity,
    getAgents,
    warn,
    workerOutputFactor,
    observeWorkerOutputFactor,
  }
  for (const [name, value] of Object.entries(required)) {
    if (typeof value !== 'function') throw new TypeError(`createWorkerEpochService requires ${name}`)
  }

  // attach/restrict 的 disposer 是插件侧闭包，必须活过整个 epoch（跨窗复用、退役时统一
  // dispose）。进程内 Map：重启后注册表随进程消失，resume 回来的 worker 由 acquireWorker
  // 重新挂一次工具面（宿主的工具注册也是进程内的，本来就非重挂不可）。
  const epochDisposables = new Map()

  function disposablesOf(forkId) {
    return epochDisposables.get(forkId) || null
  }

  function setDisposables(forkId, disposables) {
    epochDisposables.set(forkId, disposables)
    return disposables
  }

  function deleteDisposables(forkId) {
    epochDisposables.delete(forkId)
  }

  // 有界等 whenIdle：返回是否真的落到 idle（true=可安全复用/已收敛；false=时限内仍忙）。
  // whenIdle 缺失视为 idle（老宿主/mock 无此能力时不阻塞）；reject 也视为 idle（多半已 dispose）。
  async function waitWorkerIdle(handle, idleWaitMs) {
    if (!handle?.agent || typeof handle.agent.whenIdle !== 'function') return true
    let idle = false
    let timer = null
    try {
      await Promise.race([
        Promise.resolve(handle.agent.whenIdle()).then(() => { idle = true }, () => { idle = true }),
        new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, Number(idleWaitMs) || 0)) }),
      ])
    } catch {} finally { if (timer) clearTimeout(timer) }
    return idle
  }

  // —— 退役（§4.5 退役动作）———————————————————————————————————————
  // 先 abort epoch 控制器（取消在跑回合）→ 等 idle（有上限）→ dispose 工具 restriction/handle
  // → dispose agent → 删子绑定 → 清父绑定 workerEpoch → 活动日志记 epoch 结束。
  // reason ∈ 'scope-change' | 'char-limit' | 'window-limit' | 'idle-ttl' | 'failure' | 'timeout-x2'；
  // scope-change / failure 不做交接（不带病工作），其余默认交接——交接包由下一窗初生时组装。
  async function retireWorker(ctx, forkId, reason, { handoff, now = Date.now(), idleWaitMs = retireIdleWaitMs } = {}) {
    const agents = (() => { try { return getAgents(ctx) || null } catch { return null } })()
    const binding = (() => { try { return getSessionBinding(forkId) } catch { return null } })()
    const epoch = binding?.workerEpoch && typeof binding.workerEpoch === 'object' ? binding.workerEpoch : null
    const parentSessionId = epoch?.parentSession || binding?.parentSessionId || null
    const disposables = disposablesOf(forkId)
    let handle = null
    try { handle = agents?.get?.(forkId) || null } catch { handle = null }
    // 0. 先取消在跑回合。现代宿主的创建 signal 在发布后即脱离 Agent，
    //    必须走 agent.cancel；旧宿主没有该接口时继续用 epoch abort。
    try { cancelAgent(handle?.agent || handle, String(reason || 'worker retired')) } catch {}
    try { disposables?.abort?.abort() } catch {}
    // 1. 等 whenIdle（有上限）：超时退役后 worker 可能还在跑上一回合的工具。
    await waitWorkerIdle(handle, idleWaitMs)
    // 2. dispose 工具面（本模块注册表）+ agent 本体。找不到 handle（已死/已重启）就跳过，
    //    剩下的清理照做——「视为已死，冷启动」（§4.5 非条件项）。
    epochDisposables.delete(forkId)
    try { disposables?.restriction?.dispose?.() } catch {}
    try { disposables?.tools?.dispose?.() } catch {}
    try { await ((handle?.agent) || handle)?.dispose?.() } catch {}
    // 3. 删子绑定；turn-log 不删（§3.4：日志比 worker 活得长）。
    try { deleteSessionBinding(forkId) } catch {}
    // 4. 父绑定 epoch 清零（binding.workerEpoch 清零 → 下窗走初生路径）。
    if (parentSessionId) {
      try {
        const parent = getSessionBinding(parentSessionId)
        if (parent?.workerEpoch?.forkSessionId === forkId) setSessionBinding(parentSessionId, { workerEpoch: null })
      } catch {}
    }
    // 5. 活动日志记 epoch 结束（退役是常规操作而非故障：qq-bridge 类长会话周期性到点换新，§6）。
    try {
      recordActivity({
        kind: 'check',
        scope: 'private',
        sessionId: parentSessionId || forkId,
        libraryId: binding?.libraryId || null,
        ok: true,
        message: '整理 worker 退役 · ' + String(reason || 'unknown')
          + (handoff === true ? ' · 交接（下窗交接包冷启动）' : ' · 不交接')
          + ' · epoch ' + (Number(epoch?.index) || '?') + ' · ' + (Number(epoch?.windows) || 0) + ' 窗 / ' + (Number(epoch?.chars) || 0) + ' 字符',
        detail: { forkId, reason: reason || null, handoff: handoff === true, epoch: epoch ? { index: epoch.index, chars: epoch.chars, windows: epoch.windows } : null },
      })
    } catch {}
    return { ok: true, forkId, reason, handoff: handoff === true, hadHandle: Boolean(handle) }
  }

  // —— epoch 记账 ——————————————————————————————————————————————————————
  // 每窗一次：chars += 增量 + 观测到的 worker 产出（监听器顺手累计的 assistant/tool 体积）；
  // windows += 1；结算成功清超时计数；超时 +1（连续 2 次 → 退役，§4.4）；idleAt 记
  // whenIdle 完成时刻（条件 4 的 TTL 起算点）。binding 传父会话的（内部重读最新值再写，
  // 避免覆盖并发的绑定补丁）；子绑定里的 epoch 副本同步刷新。
  function recordEpochProgress(binding, { reviewOnlyBirth, measurement = null, incrementChars = 0, workerOutputChars = 0, idleAt = null, settled = false, timeout = false, progress = true, countWindow = true, usageTotals = false, now = Date.now() } = {}) {
    const sessionId = binding?.sessionId
    if (!sessionId) return null
    const current = (() => { try { return getSessionBinding(sessionId) || binding } catch { return binding } })()
    const epoch = current?.workerEpoch
    if (!epoch || typeof epoch !== 'object' || !epoch.forkSessionId) return null
    const timeouts = Number(epoch.timeouts) || 0
    const inputChars = measurement ? measurement.dispatched.inputChars : incrementChars
    const outputChars = measurement
      ? ['outputTextChars', 'toolArgumentsChars', 'toolResultsChars'].reduce((sum, key) => sum + (measurement.observed[key] ?? 0), 0)
      : workerOutputChars
    const usage = { ...(epoch.usage || Object.fromEntries(WORKER_EPOCH_USAGE_FIELDS.map(key => [key, null]))) }
    if (progress && measurement) {
      for (const key of WORKER_EPOCH_USAGE_FIELDS) {
        usage[key] = usageTotals ? measurement.usage[key]
          : measurement.usage[key] === null || ((Number(epoch.windows) || 0) > 0 && usage[key] === null)
            ? null : (usage[key] ?? 0) + measurement.usage[key]
      }
    }
    const outputFactorDomain = epoch.outputFactorDomain || current.domainOverride || current.domain || 'general'
    const observedKeys = ['outputTextChars', 'toolArgumentsChars', 'toolResultsChars']
    // Real callers report progress first and settlement later. Keep only numeric
    // provisional evidence; commit it once the window settles, discard on timeout.
    let outputFactorPending = epoch.outputFactorPending || null
    if (progress && countWindow) {
      outputFactorPending = !usageTotals && measurement && measurement.serializationErrors === 0
        && Number.isSafeInteger(inputChars) && inputChars > 0
        && observedKeys.every(key => Number.isSafeInteger(measurement.observed[key]) && measurement.observed[key] >= 0)
        ? { inputChars, outputChars } : null
    }
    if (timeout) outputFactorPending = null
    if (settled && !timeout && outputFactorPending) {
      observeWorkerOutputFactor(outputFactorDomain, outputFactorPending.inputChars, outputFactorPending.outputChars)
      outputFactorPending = null
    }
    const next = {
      ...epoch,
      outputFactorDomain,
      outputFactorPending,
      outputFactor: workerOutputFactor(outputFactorDomain),
      chars: Math.max(0, Number(epoch.chars) || 0)
        + (progress ? Math.max(0, Number(inputChars) || 0) + Math.max(0, Number(outputChars) || 0) : 0),
      // Legacy callers/unknown serialization must never certify a partially measured epoch.
      measurementVersion: progress ? (measurement && measurement.serializationErrors === 0 ? 2 : null) : epoch.measurementVersion,
      estimatedTokens: progress
        ? (!measurement || epoch.estimatedTokens === null || measurement.observed.estimatedTokens === null ? null
          : (Number(epoch.estimatedTokens) || 0) + measurement.dispatched.estimatedTokens + measurement.observed.estimatedTokens)
        : epoch.estimatedTokens ?? null,
      usage,
      lastEventSeq: measurement?.lastEventSeq ?? epoch.lastEventSeq ?? null,
      lateOutputChars: (Number(epoch.lateOutputChars) || 0) + (progress && !countWindow ? outputChars : 0),
      ...(reviewOnlyBirth === undefined ? {} : { reviewOnlyBirth }),
      windows: (Number(epoch.windows) || 0) + (progress && countWindow ? 1 : 0),
      timeouts: timeout ? timeouts + 1 : (settled ? 0 : timeouts),
      lastIdleAt: idleAt ? new Date(Number(idleAt) || now).toISOString() : (epoch.lastIdleAt || null),
    }
    try { setSessionBinding(sessionId, { workerEpoch: next }) } catch (error) {
      try { warn('worker epoch progress write failed: ' + String(error?.message || error)) } catch {}
      return null
    }
    try {
      const child = getSessionBinding(epoch.forkSessionId)
      if (child) setSessionBinding(epoch.forkSessionId, { workerEpoch: next })
    } catch {}
    return next
  }

  return {
    disposablesOf,
    setDisposables,
    deleteDisposables,
    waitWorkerIdle,
    retireWorker,
    recordEpochProgress,
  }
}
