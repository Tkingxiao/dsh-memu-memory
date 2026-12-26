import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { getSessionBinding, getLibrary, getSettings, setSessionBinding, deleteSessionBinding, loadPrivateIndex, effectiveScope } from './state.js'
import { domainOf, privateDomainFilter, isMemoryEligible, visibleToSession, overdueOpenCommitments } from './memory.js'
import { cancelAgent, createConsolidationAgent, getSessionQuery, loadForkSeedBuilder, sessionQueryCapabilities } from './host/index.js'
export {
  CONSOLIDATION_BACKLOG_EVENTS,
  CONSOLIDATION_BACKLOG_TURNS,
  CONSOLIDATION_MIN_HUMAN_TURNS,
  CONSOLIDATION_WINDOW_EVENTS,
  WORKER_WINDOW_EXTEND_EVENTS,
  alignWindowToTurn,
  assessConsolidationValue,
  selectConsolidationImageWindow,
  selectConsolidationWindow,
  selectTailTurnWindow,
  selectWorkerWindow,
  unconsolidatedEvents,
} from './application/consolidation-window-service.js'
import { loadPromptForDomain, CONSOLIDATION_CONTRACTS } from './prompts.js'
import { policyPrompt } from './memory-policy.js'
import { record } from './activity-log.js'
import { recordDiagnostic, recordErrorDiagnostic } from './diagnostics.js'
import { ACTIVE_MEMORY_POLICY, assessWake, collectEvidence } from './active-memory.js'
import { consolidationMediaContext, consolidationImageParts, consolidationImageError } from './media.js'
import {
  SEED_CATALOG_ENTRIES,
  capSeedText,
  planCarryCandidatesWith,
} from './core/consolidation/seed.js'
export {
  candidateCovered,
  candidateSeedEvents,
  candidateSourceText,
  compactSeedEvents,
  mergeMustCover,
  mustCoverCandidates,
  salienceScore,
  seedLimitsFor,
  selectSeedSystemHead,
} from './core/consolidation/seed.js'
import { isConsolidationRunning } from './session-coordination.js'
import { createConsolidationExecutionService } from './application/consolidation-execution-service.js'
import { warn } from './paths.js'
export { effortRefusalOf, markEffortRefused, isEffortRefused } from './effort-policy.js'
import { captureSessionSnapshot, eventSeq, snapshotHash } from './consolidation-snapshot.js'
import { pendingEntityReviewPairs } from './graph.js'
import { CARRY_MAX_WINDOWS } from './consolidation-ledger.js'
// worker-pool.js owns worker acquisition, retirement, epoch tracking, package assembly,
// and tool mounting; the 'fork' path uses the same tool-mount implementation.
import {
  acquireWorker, workerSurface, attachWorkerTools, buildHandoffPack, buildIncrementPack, loadWorkerIncrement, ensureEntityReviewTools, restrictWindowTools,
  recordEpochProgress, retireWorker, restrictWorkerTools, WORKER_TIMEOUT_LIMIT,
  resolveConsolidationCwd, measurePacket, packetBudgetFit, createConsolidationMeasurement,
} from './worker-pool.js'
import { tokenize, buildCorpus, bm25 } from './text-retrieval.js'
import { isGoneSessionError } from './cycle.js'
import { autoLinkPrivateMemories } from './private-links.js'

import { consolidationRoute, consolidationPause, toolFailure, pauseConsolidation, clearConsolidationPause, extraToolNames } from './consolidation-guard.js'

// Short-term entries expire on a clock, so the idle pass is the last moment anyone
// can decide what they were worth. The list is generated in code rather than added
// to the editable prompt body: it is per-library data plus a protocol (which tool
// call means "promote"), and a user editing the template must not be able to break
// the tool names the model is told to use.
export function shortTermBrief(binding, { now = Date.now() } = {}) {
  if (!binding?.libraryId || binding.useLibrary === false) return ''
  let index = null
  try { index = loadPrivateIndex(binding.libraryId) } catch { return '' }
  const inDomain = privateDomainFilter({ binding })
  const rows = Object.entries(index.entries || {})
    .filter(([, e]) => e && inDomain(e) && e.layer === 'short_term' && isMemoryEligible(e, { automatic: true, now }) && visibleToSession(e, binding.sessionId, binding))
    .map(([id, e]) => ({
      id,
      title: e.title || '(untitled)',
      left: Math.max(0, Math.round(((Date.parse(e.expiresAt || '') || 0) - now) / 3_600_000)),
    }))
    .filter((row) => row.left > 0)
    .sort((a, b) => a.left - b.left)
    .slice(0, 20)
  if (rows.length === 0) return ''
  return [
    '[short_term · 快到期了]',
    '下面这些是你近期记下的短期条目，到期会自己消失。逐条决定：',
    '值得留下的升级 —— memu_private_update id=<id> layer=long_term（要补充的正文这次一并写上）；',
    '不重要的归档 —— memu_private_update id=<id> status=archived；',
    '还说不清的别动，它自己会过期。',
    ...rows.map((row) => `- [${row.id}] ${row.title} · 约 ${row.left} 小时后过期`),
  ].join('\n')
}

export function buildPrivateConsolidationPrompt(sessionId) {
  const binding = getSessionBinding(sessionId)
  const library = binding?.libraryId ? getLibrary(binding.libraryId) : null
  const settings = getSettings()
  // One shared body for both backends; only the output contract differs.
  return [
    policyPrompt(binding, 'private-consolidation', {
      libraryName: library ? `${library.name} (${library.id})` : '(unbound)',
    }, () => loadPromptForDomain('private-consolidation', {
      libraryName: library ? `${library.name} (${library.id})` : '(unbound)',
      domain: domainOf(binding),
      mustRememberCap: settings.mustRememberCap,
      shortTermTtlHours: settings.shortTermTtlHours ?? 72,
    }, domainOf(binding))).text,
    '',
    CONSOLIDATION_CONTRACTS.local,
    shortTermBrief({ ...binding, sessionId }),
  ].filter((part) => part && part.trim()).join('\n')
}

/**
 * 一句话说清一个失败原因。
 *
 * 早先这里只写 "... failed" 就返回：诊断页照着这条去查什么也查不到，等于把
 * 报错留在原地。带上 code + message，诊断记录本身就有可复制的证据。
 */
function describeError(error) {
  if (!error) return 'unknown error'
  const code = typeof error.code === 'string' ? error.code : ''
  const message = String(error.message || error)
  return code && !message.startsWith(code) ? code + ': ' + message : message
}
// 把本窗图片随同一条 followup 交给模型：主模型多模态后，fork/worker 直接看像素，
// 不再依赖预先生成的一句描述。图片未全部准入时保留待处理范围，不能拿纯文本成功
// 冒充读图成功；像素只用于理解，attachments 引用仍然只接受 sha256。
export async function dispatchConsolidation(ctx, handle, text, summary, imageParts) {
  const source = { kind: 'plugin:dsh-memu-memory', form: 'notice', summary }
  if (!Array.isArray(imageParts) || imageParts.length === 0) {
    await handle.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source }))
    return 0
  }
  let attachments = null
  try { attachments = ctx?.attachments || null } catch {}
  if (!attachments) { try { attachments = ctx?.get?.('attachments') || null } catch {} }
  if (typeof attachments?.admitPromptContent !== 'function') {
    throw consolidationImageError('admission', 'host attachments.admitPromptContent is unavailable; images remain pending')
  }
  let admitted
  try {
    admitted = await attachments.admitPromptContent([{ type: 'text', text }, ...imageParts])
  } catch (error) {
    throw consolidationImageError('admission', 'host refused consolidation images: ' + describeError(error))
  }
  if (!Array.isArray(admitted) || admitted.filter(part => part?.type === 'image' && part.attachment?.attachmentId).length !== imageParts.length) {
    throw consolidationImageError('admission', 'host did not admit every consolidation image; the range stays pending')
  }
  await handle.agent.followup(createUserMessage({ content: admitted, source }))
  return imageParts.length
}

export const CONSOLIDATION_PROBE_MINUTES = 15
export const CONSOLIDATION_SNAPSHOT_FAILURE_LIMIT = 2
// 冻结冷却（issue #4 缺陷 1）：同一快照失败到上限后熔断——但熔断不该是永久锁死。
// 外部条件可能恢复（归档被解除、服务商恢复、effortRefusal 自愈），冷却到期后清零
// 连击、放行一次真实重试；仍失败则按上限重新冻结并重新计时。每个冷却期最多
// LIMIT 次真实 fork，成本有界。
export const CONSOLIDATION_SNAPSHOT_FAILURE_COOLDOWN_MS = 6 * 60 * 60 * 1000

/** 本窗结束后计算下一窗顺延：已覆盖（含库里已有条目）的剔除，超窗丢弃，其余累加次数。 */
export function planCarryCandidates(mustCover, writtenIds, index, { maxWindows = CARRY_MAX_WINDOWS, sessionId = null, binding = null } = {}) {
  const inDomain = binding ? privateDomainFilter({ binding, libraryId: binding.libraryId, primary: true }) : null
  return planCarryCandidatesWith(mustCover, writtenIds, index, {
    maxWindows,
    isEligible: (entry) => isMemoryEligible(entry, { automatic: false }),
    visible: (entry) => (sessionId ? visibleToSession(entry, sessionId, binding) : entry.visibility !== 'secret'),
    inDomain,
  })
}

/** Existing entries, compact, for dedupe/update instead of duplicate writes. */
export function memoryCatalogEvent(binding, now = Date.now()) {
  if (!binding?.libraryId) return null
  let entries = []
  try { entries = Object.entries(loadPrivateIndex(binding.libraryId).entries || {}) } catch { return null }
  const inDomain = privateDomainFilter({ binding })
  const rows = entries
    .filter(([, entry]) => entry && isMemoryEligible(entry, { automatic: true, now }))
    .filter(([, entry]) => inDomain(entry) && visibleToSession(entry, binding.sessionId, binding))
    .sort((a, b) => String(b[1].updatedAt || b[1].createdAt || '').localeCompare(String(a[1].updatedAt || a[1].createdAt || '')))
    .slice(0, SEED_CATALOG_ENTRIES)
    .map(([id, entry]) => `- [${id}] ${capSeedText(entry.title || '(untitled)', 120)} · ${entry.layer || 'long_term'} · ${entry.status || 'active'}`)
  // 欠账单列：目录按更新时间截断，逾期的承诺很可能不在前 N 条里，而整理必须看见它。
  const overdueRows = overdueOpenCommitments({ libraryId: binding.libraryId, now, minOverdueDays: 0, limit: 8, sessionId: binding.sessionId, binding })
    .map(({ id, entry, commitment, dueAt, daysOverdue }) => {
      const who = commitment.counterparty ? `对 ${capSeedText(commitment.counterparty, 40)}：` : ''
      return `- [${id}] ${capSeedText(entry.title || '(untitled)', 80)} · due=${dueAt} · 已逾期 ${daysOverdue} 天 · ${who}${capSeedText(commitment.action, 120)}`
    })
  if (rows.length === 0 && overdueRows.length === 0) return null
  const text = [
    '[memory-catalog · 已有记忆目录（只读上下文，不是用户发言，也不属于本轮转录）]',
    '下面这些是本次整理之前已经写入本库的条目。不要当作用户说过的话，也不要重复创建；同一事实用 memu_private_update id=<id> 合并，真正新增的内容才用 memu_private_remember。',
    ...rows,
    ...(overdueRows.length > 0
      ? ['欠账（status=open 且已过 due_at）：整理时按本轮转录证据结案——兑现写 done、明确取消写 cancelled、确实作废写 expired；没有证据就保留 open，并在正文写明仍欠着谁。',
        ...overdueRows]
      : []),
  ].join('\n')
  return {
    type: 'user/message',
    seq: 0,
    time: now,
    data: createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'plugin:dsh-memu-memory', form: 'notice', summary: 'memory-catalog' },
    }),
    surfaceOp: 'append',
  }
}

function recentUserText(events, limit = 6) {
  const parts = []
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user') continue
    for (const block of event.data?.content || []) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) parts.push(block.text.trim())
    }
  }
  return parts.slice(-limit).join('\n')
}

/**
 * 1.3.1：本窗候选的本地召回命中。worker 不再获得 recall/list 工具，去重所需的
 * 旧条目必须在种子里就给出；这里用插件现有的 BM25 词法腿做零 Token 预召回，
 * 只给 id + 标题 + 一段正文，够 worker 判断 update 还是 remember。
 */
export function memoryRecallEvent({ binding = null, candidates = [], events = [], now = Date.now(), topK = 6 } = {}) {
  if (!binding?.libraryId) return null
  let rows = []
  const inDomain = privateDomainFilter({ binding })
  try {
    rows = Object.entries(loadPrivateIndex(binding.libraryId).entries || {})
      .filter(([, entry]) => entry && isMemoryEligible(entry, { automatic: true, now }))
      .filter(([, entry]) => inDomain(entry) && visibleToSession(entry, binding.sessionId, binding))
      .map(([id, entry]) => ({ ...entry, id }))
  } catch { return null }
  if (rows.length === 0) return null
  const query = [
    ...(Array.isArray(candidates) ? candidates.map((item) => item?.text) : []),
    recentUserText(events),
  ].filter(Boolean).join('\n')
  const tokens = tokenize(query)
  if (tokens.length === 0) return null
  const corpus = buildCorpus(rows)
  const scored = rows
    .map((entry) => ({ entry, score: bm25(tokens, corpus.docs.get(entry.id), corpus) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Number(topK) || 6))
  if (scored.length === 0) return null
  const text = [
    '[memory-recall · 本地召回命中（只读上下文，不是用户发言，也不属于本轮转录）]',
    '下面是与本窗候选最相关的已有条目；只用于去重/合并，不是用户说过的话，也不是新证据。',
    ...scored.map(({ entry }) => `- [${entry.id}] ${capSeedText(entry.title || '(untitled)', 80)}${entry.fact_key ? ` (fact_key=${entry.fact_key})` : ''} — ${capSeedText(entry.content || '', 90)}`),
  ].join('\n')
  return {
    type: 'user/message',
    seq: 0,
    time: now,
    data: createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'plugin:dsh-memu-memory', form: 'notice', summary: 'memory-recall' },
    }),
    surfaceOp: 'append',
  }
}

// 归档会话集合（issue #4 缺陷 3）：宿主 workspaceRegistry 的 archivedSessionIds 是
// 使命名数组；包装成 Set 供 cycle.js 与 private.js 入口共用。注册表缺失/异常时返回
// null（无信息，不做拦截），与 rpc.js 的读法一致。
export function archivedSessionIdsOf(ctx) {
  try {
    return new Set((ctx?.get?.('workspaceRegistry')?.archivedSessionIds || []).map(String))
  } catch {
    return null
  }
}

export async function requestPrivateConsolidation(ctx, sessionId, options = {}) {
  const binding = getSessionBinding(sessionId)
  if (!binding) return { ok: false, error: 'session is not bound to a memory library; bind it first' }
  if (!binding.libraryId || !effectiveScope(binding).useLibrary) return { ok: false, error: 'private memory is disabled for this session or folder' }
  // 归档会话在宿主 agent/pre-step 必被拒（"the fork turn ended blocked"），fork 只会
  // 白建一次再计两次失败踩进冻结。cycle.js 已在候选阶段事前跳过；这里拦手动调用，
  // 给出明确的 reasonCode 而不是让用户等到失败回执。
  const archived = archivedSessionIdsOf(ctx)
  if (archived?.size && archived.has(String(sessionId))) {
    return {
      ok: false, skipped: 'session-archived', settled: false, reasonCode: 'session-archived',
      error: 'session is archived; unarchive it before consolidating',
    }
  }
  // Always a fork, never the live session's own inbox. `agent.followup` on the
  // chat the user is looking at does queue a real turn — but the host renders a
  // queued next-turn message as a pending draft above the composer (editable,
  // deletable, sent on demand), and once it runs it stays in that transcript
  // forever, re-sent on every later turn. A live session is no exception: the
  // fork seeds the same transcript, so recall quality is unchanged, while the
  // housekeeping turn lands in a scratch subagent session (origin: subagent —
  // out of the window list and out of the injection path) that is disposed.
  if (options.runnerOverride) return requestHistoricalConsolidation(ctx, sessionId, options)
  const configuredWorker = getSettings().consolidationRunner === 'worker'
  const auto = binding.consolidationRunnerAuto
  // 用户明确切到 worker 就不再需要会话级自动回退标记；之后若切回 fork，
  // 会重新验证 fork 路径，而不是永久把用户选择覆盖掉。
  if (configuredWorker && auto) setSessionBinding(sessionId, { consolidationRunnerAuto: null })
  if (!configuredWorker && auto?.runner === 'worker' && auto?.reasonCode === 'guarded-extra-tools') {
    const result = await requestHistoricalConsolidation(ctx, sessionId, {
      ...options, runnerOverride: 'worker', runnerFallback: true,
    })
    return {
      ...result,
      runnerFallback: { from: 'fork', to: 'worker', automatic: true, persisted: true,
        reasonCode: auto.reasonCode, extras: Array.isArray(auto.extras) ? auto.extras : [] },
    }
  }
  const first = await requestHistoricalConsolidation(ctx, sessionId, options)
  // 只有 fork 子会话被“额外工具”污染过的失败才自动改走 worker：已有 guard 诊断、
  // 或该快照因 fork turn blocked 进入冻结（没有重新创建 fork，因此没有 guardExtras）。
  const blockedByGuardedTools = first?.runner === 'fork' && first?.ok === false
    && ((Array.isArray(first.guardExtras) && first.guardExtras.length > 0)
      || /fork turn ended blocked/i.test(String(first.error || '')))
  const frozenAfterGuardedTools = first?.skipped === 'snapshot-failed'
    && /fork turn ended blocked/i.test(String(first.lastError || ''))
  // 派生“只带父人格”预设的 fork 有两条自己的失败出口：子工具面还有 extras、
  // 或宿主编不出工具面（不能把未验证当成功）。它们都还没派发任何 prompt，
  // 回退 worker 的代价只是重建一个隔离执行器。
  const derivedForkFallback = first?.runner === 'fork' && first?.ok === false
    && ['derived-fork-extra-tools', 'derived-fork-unverified'].includes(String(first.reasonCode || ''))
  if (!blockedByGuardedTools && !frozenAfterGuardedTools && !derivedForkFallback) return first
  const extras = Array.isArray(first.guardExtras) ? first.guardExtras.slice(0, 24) : []
  // 有具体额外工具名单（或旧版冻结的 blocked 回执）才值得把这个会话钉在 worker 上；
  // 仅仅“验不了工具面”可能是宿主形态问题，下一次仍给 fork 一次机会，不做永久降级。
  const persistFallback = String(first.reasonCode || '') !== 'derived-fork-unverified'
  const second = await requestHistoricalConsolidation(ctx, sessionId, {
    ...options, runnerOverride: 'worker', runnerFallback: true,
  })
  // 只有 worker 这次真的跑成功，才把会话钉在 worker 上。以前是在等 worker 返回前就先
  // 落盘，worker 碰巧也失败时会话已被永久锁到 worker，且日志说的"本次及后续改用
  // worker"与事实不符（要手动切一次整理执行器才能清掉）。
  const persisted = persistFallback && second?.ok === true
  if (persisted) {
    setSessionBinding(sessionId, {
      consolidationRunnerAuto: { runner: 'worker', reasonCode: 'guarded-extra-tools', at: new Date().toISOString(), extras },
    })
  }
  try {
    record({ kind: 'check', scope: 'private', sessionId, libraryId: binding.libraryId || null, ok: true, level: 'info',
      message: !persistFallback
        ? '整理执行器自动回退：派生 fork 的工具面无法验证，本次改用隔离 worker'
        : persisted
          ? '整理执行器自动回退：fork 子会话仍可见额外工具，本次及后续改用隔离 worker'
          : '整理执行器自动回退：fork 子会话仍可见额外工具，本次改用隔离 worker（本次未成功，不写入会话级回退标记）',
      detail: { from: 'fork', to: 'worker', reasonCode: first.reasonCode || first.skipped || null, extras, persisted } })
  } catch {}
  return {
    ...second,
    runnerFallback: { from: 'fork', to: 'worker', automatic: true, persisted,
      reasonCode: first.reasonCode || 'guarded-extra-tools', extras,
      firstReasonCode: first.reasonCode || first.skipped || null, firstError: first.error || first.lastError || null },
  }
}

// attachWorkerTools / restrictWorkerTools are shared implementations in worker-pool.js;
// both persistent workers and the 'fork' path import them from that module.

// 一次整理要等多长时间，取决于它要读多少转录：fork 的种子是整段会话，worker 读完才
// Forks read the seeded transcript before writing, so the wait budget must account for
// window size. The 600-second budget covers the configured window; the worker lease
// extends 90 seconds beyond it so stale work can be recovered. Calls that explicitly
// pass maxWaitMs retain that override.
export const CONSOLIDATION_WAIT_POLICY = Object.freeze({
  baseMs: 120_000,
  perEventMs: 350,
  minMs: 600_000,
  maxMs: 600_000,
})

export function consolidationWaitBudget(eventCount, policy = CONSOLIDATION_WAIT_POLICY) {
  const count = Number.isFinite(Number(eventCount)) ? Math.max(0, Math.floor(Number(eventCount))) : 0
  const raw = policy.baseMs + count * policy.perEventMs
  return Math.min(policy.maxMs, Math.max(policy.minMs, raw))
}

// The single execution-service instance composes private.js's state, memory, host and
// worker-pool capabilities into the historical consolidation orchestrator. `private.js`
// keeps the live-session entry point and the public exports; the request itself lives in
// application/consolidation-execution-service.js so no cycle reaches back here.
const consolidationExecution = createConsolidationExecutionService({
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
  cancelAgent,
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
})

export async function requestHistoricalConsolidation(ctx, sessionId, options = {}) {
  return consolidationExecution.requestHistoricalConsolidation(ctx, sessionId, options)
}
export function isConsolidating(sessionId) {
  return isConsolidationRunning(sessionId)
}
