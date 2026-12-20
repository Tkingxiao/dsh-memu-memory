import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  dataDir, librariesDir, indexDir, backupsDir, memoryRefKey,
  ensureDir, readJson, readFailure, readFailuresUnder, writeJson, withFileLock, assertJsonShape, warn, stamp, shortHash, libraryIdForScope, isSafeId,
} from './paths.js'
import {
  createBackup, deleteBackupEntry, listBackupEntries, restoreFromBackup,
} from './backup.js'
import { createBoundedCache } from './bounded-cache.js'
import { migrateIndexVisibility } from './visibility.js'
import { memuDbFor, memuGlobalDbFor, removeActiveLibrary } from './vector-profile.js'
import { normalizeEmotion, derivedValence } from './mood.js'
import { localCalendarDay } from './temporal.js'
import { normalizeMemoryContext } from './context.js'
import { integrationAuthorized, libraryAccessible } from './integration-access.js'
import { scopeGenerationOf } from './consolidation-ledger.js'

const STATE_FILE = () => path.join(dataDir(), 'state.json')
const GLOBAL_DB = () => path.join(dataDir(), 'global.sqlite3')
const GLOBAL_INDEX = () => path.join(indexDir(), 'global.json')

// Observable outcome of the last backup action; see listBackupEntries().
let lastBackupReport = null

// 新会话默认范围：off | auto | global | both。
// 生产默认 off（未作答的新对话不默认开记忆）；仓库测试以 both 为基线，由
// tests/loader-register.mjs 用 DSH_MEMU_TEST_DEFAULT_SCOPE 拨回，免得几百个
// 「默认启用记忆」的既有用例都要显式打开。
const NEW_SESSION_SCOPE_OF = {
  off: { useLibrary: false, useGlobal: false },
  auto: { useLibrary: true, useGlobal: false },
  global: { useLibrary: false, useGlobal: true },
  both: { useLibrary: true, useGlobal: true },
}

function testScopeDefault() {
  const value = String(process.env.DSH_MEMU_TEST_DEFAULT_SCOPE || '').trim()
  return ['off', 'auto', 'global', 'both'].includes(value) ? value : 'off'
}

export const DEFAULT_SETTINGS = {
  sidebarSettings: false,
  // Only these named tools may carry the explicit inbound protocol in model text.
  // Producer-owned tool meta is the preferred integration and needs no allowlist.
  inboundToolNames: [],
  autoInject: 'smart',
  // 自动关联（DESIGN §6.4）：'suggest' 不按统计写边，显式确认仍补挂提及；
  // 'deterministic' 只写由已确认实体或字段证据推出的确定性边，'off' 完全关闭。
  // allowWorkerAssertion 是 v3 的预留开关（worker 确认实体），本版不读取。
  autoLinkMode: 'suggest',
  allowWorkerAssertion: false,
  autoReviewAnchors: true,
  // 后台复核（承诺/未结案事项复查 + 实体名称复核）的节奏与模型。此前复核跟着五分钟
  // 清扫走，用户侧表现为"一直在花钱"：同一批条目每隔几分钟就重开一次只读子会话。
  // 现在两项统一按下面三个键控速——攒够 reviewBatchSize 条，或距上次复核已过
  // reviewIntervalHours 小时，才发起一次批量复核；两者都可自定义，不设硬上限。
  // reviewModel 为空 = 跟随主宿主（父会话当前的 provider/model），非空为
  // "<provider>/<model>"，直接指名宿主已激活的 route（与整理模型同一解析口径）。
  reviewIntervalHours: 12,
  reviewBatchSize: 8,
  reviewModel: '',
  // These defaults are tuned for high-density chat, where many
  // short messages arrive per minute, in fragments rather than sentences, and the
  // topic drifts every few of them. Under that cadence the failure mode is not
  // "too little memory", it is noise: a per-turn block sized for paragraph-long
  // prompts drowns the conversation it was meant to help. So the per-turn budgets
  // are small, and the windows that stop repetition are measured in many turns.
  privateTopK: 3,
  globalTopK: 2,
  // Cross-library recall: merge private candidates from other libraries that use
  // the same memory domain. Reading across folders changes the isolation boundary,
  // so it is opt-in; writes still target the bound library only.
  crossLibraryRecall: false,
  // 域隔离（1.4.6）：隔离单位从「文件夹=库」换成「域」。开启时候选源恒为
  // 「当前库 + 同域其它库」，且每一条（含当前库）都按 entry.domain 过滤——
  // 同文件夹不同域互相读不到，跨文件夹同域共享。关闭则回到 1.4.5 的库隔离口径
  // （crossLibraryRecall 只在关闭域隔离时才有意义）。
  domainIsolation: true,
  anchorTokens: 800,
  // 300 tokens for one recall block. A dense chat calls recall on almost every
  // message, so the injected block has to stay clearly smaller than the message it
  // serves. This is the recall budget, not the whole plugin-message ceiling.
  turnTokens: 300,
  // Whole plugin-message ceiling: anchor + recall + optional cue/texture + guide.
  // The guide is a real plugin message and the general page is currently about 1.9k
  // estimated tokens, so 2.2k leaves enough room for the minimum 160-token anchor.
  injectionTotalTokens: 2200,
  relevanceThreshold: 0.65,
  // Keep recently shown entries out of subsequent recall batches.
  dedupeTurns: 32,
  // Every 6 turns instead of 3: the global layer is cross-conversation and drags
  // foreign context in, and three turns of dense chat is nothing at all.
  globalEveryNTurns: 6,
  // 6 characters is about one short CJK clause. 12 skipped most of what a group
  // chat actually says — recall was off in exactly the conversations that wanted
  // it. "嗯" / "好" / "收到" (2-3 chars) still skip.
  minUserChars: 6,
  // When recall includes potentially stale memories, append a <memory-freshness> hint
  // asking models with search tools to verify them, or to say when they cannot. Enabled
  // by default; freshnessDays is the sole age threshold.
  freshnessHint: true,
  freshnessDays: 30,
  // Keep the always-on layer tight: dense chat generates many small candidates,
  // and 16 pins would eat the anchor budget before the anchor starts.
  mustRememberCap: 12,
  // Short-term layer: a memory that only has to survive the arc of one
  // conversation. It expires rather than being deleted, so the idle
  // consolidation pass still gets to promote it to long_term before it goes. 72h
  // spans "we talked about this over the weekend"; 0 disables the layer, and a
  // write with layer=short_term is then refused instead of silently becoming
  // permanent.
  shortTermTtlHours: 72,
  // Recently expired short-term notes can answer a matching topic for a brief
  // grace period. They are recalled only by relevance, never pinned to the anchor.
  expiredShortTermRecallDays: 3,
  expiredDraftRetentionDays: 30,
  // Prompt pages beyond 通用. Each one owns a set of `<key>.<domain>.md` overrides
  // and can be assigned to a conversation, so the list is data, not code.
  // All shipped pages stay enabled; a new conversation starts on RP via the
  // binding's domainOverride. Every enabled domain is also offered by the session
  // picker, so these two lists cannot drift apart.
  promptDomains: ['rp', 'coding', 'mixed'],
  // Unpin is the model's own call (see memory.js privateUnpin). These two are the
  // guardrails that replaced the human marker: a per-conversation quota and a
  // cooldown, both small on purpose.
  unpinBudgetPerSession: 2,
  unpinCooldownMinutes: 3,
  // Rolled once per user turn: at dense cadence 5% means a cue every ~20 turns,
  // which reads as constant interruption. 2% keeps it rare.
  randomCueChance: 0.02,
  newSessionPromptDismissed: false,
  // What "remember my choice" stores: off | auto | global | both.
  // 默认 off：新会话默认不启用任何一层记忆，由用户显式打开。手机端 web 面板被原生
  // 界面替换时询问弹窗根本看不见，此前的 both 会让每个未作答的新对话直接全开。
  // 仓库测试以「两层默认开」为基线（见 tests/loader-register.mjs），所以默认值允许
  // 由 DSH_MEMU_TEST_DEFAULT_SCOPE 拨回 both；生产环境没有这个变量。
  newSessionDefault: testScopeDefault(),
  curatorModel: null,
  autoInstallEngine: true,
  pipIndexes: [],
  // Where the managed engine bootstrap downloads from. 'auto' tries domestic
  // mirrors before GitHub; 'official' flips that; 'custom' uses the URLs below.
  // Rolling mirrors may serve their newest release by default, verified against
  // their sha256.sum. An explicit false keeps the pinned-only policy.
  engineSource: 'auto',
  engineUvMirror: '',
  enginePythonMirror: '',
  engineAllowUnpinned: true,
  // Fresh installs start with the plugin fully alive: auto-install, the
  // new-session prompt, domestic texture, and idle consolidation are all on.
  // These stay ordinary switches, and an existing saved choice is preserved.
  sleepConsolidation: true,
  // Ordinary idle work waits for a conversation break. The backlog path can
  // still catch up during sustained activity, subject to the completion cooldown.
  sleepAfterIdleMinutes: 45,
  // 空闲后先看新增证据，长时间无新消息再收尾。冷却从实际完成时刻算。
  activeMemoryMinScore: 0.8,
  activeMemoryStarvationMinutes: 180,
  activeMemoryCooldownMinutes: 60,
  activeMemoryRecallCooldownMinutes: 15,
  // 全局提炼的审核放行（§4.10）：'auto' 只暂扣冲突、缺证据与高风险改写；
  // 'review-all' 把全部内容操作送进复核。硬门在两档下都生效。
  curatorReviewMode: 'auto',
  autoCurateEveryHours: 0,
  autoCurateSessionLimit: 8,
  // 'local' keeps every memory on this machine; 'cloud' hands MemU's own backend
  // the storage, which is the vendor path and off by default.
  memoryMode: 'local',
  // Who turns a conversation into memory. 'agent' means the conversation's own
  // agent writes and summarizes into the JSON index, with no MemU engine and no
  // embedding API. 'api' hands the work to the configured remote MemU service.
  memoryBackend: 'agent',
  vectorSource: 'local',
  habitsInjection: true,
  // 一次性的带日期承诺过期之后的复提间隔（天）。带日期 + open_loop 的过期条目不走
  // 3 天年龄门槛，也不会因为“提过一次”永久沉默；它按这个间隔重复，直到被关闭或归档。
  // 它和普通 3 天腿共用每回合 limit 1，dated 过期腿优先。
  openLoopRemindDays: 7,
  // Explicit commitments use their own clock so a reminder before the deadline
  // cannot postpone the first overdue reminder. Missing in old profiles => 3 days.
  overdueCommitmentRemindDays: 3,
  // Scheduled anniversary wake-ups start a host turn in the bound session, so they are
  // disabled by default and require explicit user opt-in. salientWakeHour is local
  // wall-clock time (HH:mm); an empty salientWakeTimeZone follows the system, while a
  // non-empty value must be a valid IANA time zone.
  salientWake: 'off',
  salientWakeHour: '09:00',
  salientWakeTimeZone: '',
  // 整理 fork 的模型选择（三模式）。'inherit' 沿用父会话的 provider/model；'host' 用
  // consolidationModel（"<provider>/<model>"，同 curatorModel 的解析口径）指名宿主已
  // 激活的 route；'custom' 用 consolidationCustom* 在宿主 llm 注册表挂本插件私有 route
  // （lib/fork-model.js CONSOLIDATION_CUSTOM_ROUTE）。fork 的 AgentOptions 没有
  // baseURL/apiKey 通道，自定义端点只能走注册 route，所以 custom 的连接四件套存在这里。
  // apiKey 落盘在 state.json（与 ~/.memu/config.env 的 0600 同一信任域），但任何 RPC
  // 回包只给 has/tail 打码视图——rpc.js 的 redactConsolidationSettings。
  consolidationModelMode: 'inherit',
  consolidationModel: null,
  // 1.3.1：整理 fork 的思考强度独立于父会话。'inherit' 保持旧行为；'off' /
  // 'medium' / 'low' / 'high' 直接覆盖，用于成本/质量的 A/B。
  consolidationReasoningEffort: 'low',
  consolidationCustomBaseURL: '',
  consolidationCustomApiKey: '',
  consolidationCustomModel: '',
  consolidationCustomApi: 'openai-completions',
  // Incremental turn log. 'on' (default) persists each turn and provides cached context
  // for the persistent consolidation worker; it is not the completion ledger. When 'off',
  // input falls back to condenseEvents.
  consolidationTurnLog: 'on',
  // Consolidation executor: 'fork' (default) starts a fresh fork per window; 'worker'
  // reuses a persistent worker across windows. Switching back to 'fork' requires no data
  // migration; the turn log is a cache and the ledger remains authoritative.
  consolidationRunner: 'fork',
  // Worker tool-log detail: 'none' stores no tool rows, 'errors' stores error results,
  // and 'summary' stores one summary row.
  consolidationTurnLogTools: 'none',
  // Retention passes are read-only until the explicit dry-run gate is disabled.
  retentionDryRun: true,
  retentionBoundTurnLogsEnabled: true,
  retentionBoundTurnLogDays: 30,
  retentionOrphanTurnLogsEnabled: false,
  retentionOrphanTurnLogDays: 90,
  retentionMaintenanceLedgerEnabled: true,
  retentionMaintenanceLedgerDays: 180,
  retentionSessionBindingsEnabled: false,
  retentionSessionBindingDays: 180,
  retentionVectorPruneEnabled: true,
  retentionVectorKeepGenerations: 2,
  retentionVectorDays: 7,
  // A positive age marks cleanup candidates; deletion always needs a user action.
  purgeArchivedAfterDays: 0,
  // 升级后的一次性实体碎片自愈（lib/index.js startEntityRepairPass）。默认开，但它**只**合并
  // 可证明的那一类（窗口片段重建出正文里出现过的完整名）；"只是相似"的候选永远等人工确认。
  // 关掉它 = 连可证明的也不动，全部留在诊断页的手动按钮上。写入前一律先备份。
  autoRepairEntityFragments: true,
  // 回合中途补充召回（inject.js midTurnPolicy）：默认开。这些键必须注册在这里——
  // updateSettings 对 DEFAULT_SETTINGS 之外的键静默丢弃，文档里「midTurnRecall: false
  // 可关」的承诺只有落了默认值与白名单才成立。阈值口径见 docs/memory-semantics.md §8.4。
  midTurnRecall: true,
  midTurnMinSteps: 4,
  midTurnMinUnits: 3,
  midTurnMinChars: 6000,
  midTurnMaxPerTurn: 2,
  midTurnCooldownMs: 60000,
  midTurnTokens: 400,
  midTurnFullUnits: 6,
  midTurnFullChars: 15000,
  // 记忆能力优化（docs/memory-enhancements.md）：证据层、工作集、会话语用、发送前守护、
  // 软可及性与即时信号标注。全部有缺省值，旧库无需迁移；关闭后回到旧行为。
  evidenceEnabled: true,
  evidenceRetentionDays: 180,
  evidenceMaxTextChars: 12000,
  evidenceMaxSegmentMB: 32,
  workingSetEnabled: true,
  workingSetTokens: 350,
  socialLedgerEnabled: true,
  socialLedgerRetentionDays: 90,
  outboundGuardEnabled: true,
  outboundGuardCodeGuard: true,
  outboundGuardModelReview: 'off',
  outboundGuardThreshold: 0.72,
  outboundGuardPublicFailClosed: true,
  outboundGuardTools: [],
  // 默认关闭：同作用域普通对话不是受限秘密源；显式开启也只检查带受限标记的证据。
  outboundGuardEvidence: false,
  retentionSoftFade: false,
  quickSignalsEnabled: false,
  quickSignalsDailyCap: 200,
  quickSignalsMinIntervalSec: 20,
  quickSignalsModel: null,
  continuityEnabled: true,
  referBackEnabled: false,
}

function defaultState() {
  return {
    version: 1,
    memoryCostDefaults: 1,
    settings: { ...DEFAULT_SETTINGS },
    libraries: {},
    sessions: {},
    // Only the last allocated number survives binding cleanup.
    shortMemoryHighWater: {},
    // Per-folder memory switches. Keyed by the normalized scope key (the same key
    // a library uses), so a folder keeps its choice even before it has a library.
    workspacePolicies: {},
  }
}

function stripFishProjectionEvidence(raw) {
  let changed = false
  for (const binding of Object.values(raw?.sessions || {})) {
    for (const proof of Object.values(binding?.integrationEvidence || {})) {
      if (proof?.context?.projection === undefined) continue
      delete proof.context.projection
      changed = true
    }
  }
  return changed
}

// Legacy versions persisted a complete settings object, including untouched
// defaults. Map only known legacy profiles once. Explicit route, runner, opt-outs
// and stricter thresholds survive. Merge under the same lock as normal writes.
function costSettings(raw) {
  const settings = { ...raw.settings }
  if (!(raw.memoryCostDefaults >= 1)) {
    const legacy = {
      privateTopK: [5, 10], globalTopK: [5], turnTokens: [800], relevanceThreshold: [0.4], dedupeTurns: [16],
      sleepAfterIdleMinutes: [2, 3], activeMemoryStarvationMinutes: [15], activeMemoryCooldownMinutes: [0],
      consolidationReasoningEffort: ['medium', 'inherit'],
    }
    for (const [key, values] of Object.entries(legacy)) {
      if (values.includes(settings[key])) settings[key] = DEFAULT_SETTINGS[key]
    }
  }
  return settings
}

function mergeState(raw) {
  const base = defaultState()
  if (!raw || typeof raw !== 'object') return base
  const rawSettings = costSettings(raw)
  const legacyVectorSource = rawSettings.vectorSource === 'api' || rawSettings.vectorSource === 'local'
    ? rawSettings.vectorSource
    : (rawSettings.memoryMode === 'cloud' ? 'api' : 'local')
  return {
    ...base,
    ...raw,
    memoryCostDefaults: raw.memoryCostDefaults >= 1 ? raw.memoryCostDefaults : 1,
    settings: { ...base.settings, ...rawSettings, vectorSource: legacyVectorSource },
    libraries: raw.libraries && typeof raw.libraries === 'object' ? raw.libraries : {},
    sessions: raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {},
    workspacePolicies: raw.workspacePolicies && typeof raw.workspacePolicies === 'object' ? raw.workspacePolicies : {},
  }
}

// Bookkeeping writes are coalesced to avoid repeated full state.json rewrites. Memory
// indexes deliberately bypass this cache: losing an index entry is not equivalent to
// losing injection bookkeeping. Validate the cache against mtime and size so an external
// writer, such as a backup or another profile, is never silently shadowed.
const FLUSH_MS = 50
let cache = null
let dirty = false
let flushTimer = null

function statOf(file) {
  try { return fs.statSync(file) } catch { return null }
}

function adoptCache(state, fromReadFailure = false, base = null) {
  const stat = statOf(STATE_FILE())
  cache = {
    dir: dataDir(),
    state,
    base: structuredClone(base || state),
    // True when this cache content is a *fallback* built from defaults because
    // the file could not be read — not the on-disk truth. A fallback must never
    // be written back: that would replace real bindings/libraries with defaults.
    fromReadFailure,
    mtimeMs: stat ? stat.mtimeMs : 0,
    size: stat ? stat.size : -1,
  }
  return state
}

function readStateFile() {
  const raw = readJson(STATE_FILE(), null)
  if (raw === null) return null
  return assertJsonShape(STATE_FILE(), raw, value => value && typeof value === 'object' && !Array.isArray(value)
    && ['libraries', 'sessions', 'settings', 'workspacePolicies'].every(key => value[key] === undefined || value[key] && typeof value[key] === 'object' && !Array.isArray(value[key])))
}

export function loadState() {
  const dir = dataDir()
  if (cache && cache.dir === dir) {
    if (dirty) return cache.state
    const stat = statOf(STATE_FILE())
    if (!stat) {
      // Gone from disk while we hold a good copy: keep it and put it back.
      dirty = true
      scheduleFlush()
      return cache.state
    }
    // A fallback cache never satisfies the mtime check: it is not the on-disk
    // truth, so keep re-reading until the file reads cleanly again.
    if (!cache.fromReadFailure && stat.mtimeMs === cache.mtimeMs && stat.size === cache.size) return cache.state
  }
  dirty = false
  const raw = readStateFile()
  const strippedTransientProjection = stripFishProjectionEvidence(raw)
  // Distinguish "no file yet" (writing defaults is harmless) from "read failed"
  // (writing defaults would destroy the real state still on disk).
  const failed = readFailure(STATE_FILE()) !== null
  const state = adoptCache(mergeState(raw), failed)
  if (strippedTransientProjection && !failed) {
    dirty = true
    scheduleFlush()
  }
  return state
}

export function saveState(state) {
  // Carry the fallback marker over: saving new content does not make a
  // previously-failed read trustworthy.
  const previous = cache?.dir === dataDir() ? cache : null
  adoptCache(state, previous?.fromReadFailure === true, previous?.base)
  if (previous) { cache.mtimeMs = previous.mtimeMs; cache.size = previous.size }
  dirty = true
  bumpMemoryRevision()
  flushState()
  return state
}

export function updateState(fn) {
  const state = structuredClone(loadState())
  const next = fn(state) || state
  if (cache) cache.state = next
  dirty = true
  scheduleFlush()
  return next
}

// Codes that mean "the store was momentarily unavailable", not "this write can never
// succeed". Only these are re-armed; a read-only filesystem or a corrupt path would
// otherwise retry forever at FLUSH_MS.
const RETRYABLE_FLUSH_CODES = ['DSH_MEMU_STORE_BUSY', 'EPERM', 'EBUSY', 'EACCES']

function scheduleFlush() {
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    try {
      flushState()
    } catch (error) {
      warnSinkSafe(`state flush failed: ${error?.message || error}`)
      if (RETRYABLE_FLUSH_CODES.includes(error?.code)) scheduleFlush()
    }
  }, FLUSH_MS)
  flushTimer.unref?.()
}

/** Writes any pending bookkeeping change now. Safe to call when clean. */
export function flushState() {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  if (!dirty || !cache) return
  try {
    return withFileLock(STATE_FILE(), flushStateLocked)
  } catch (error) {
    // S-10: the timer was already cleared above, so a failed flush used to leave the
    // pending bookkeeping dirty with nothing scheduled — one busy lock was enough to
    // strand inbound pending / lastRecallError / sleepRetryAt in memory until the next
    // unrelated write (or a crash). Re-arm before rethrowing so the batch is retried;
    // the caller still sees the error.
    warnSinkSafe(`state flush failed: ${error?.message || error}`)
    if (RETRYABLE_FLUSH_CODES.includes(error?.code)) scheduleFlush()
    throw error
  }
}

function mergeChanges(base, local, disk) {
  if (JSON.stringify(base) === JSON.stringify(local)) return structuredClone(disk)
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  if (!object(base) || !object(local) || !object(disk)) return structuredClone(local)
  const next = { ...disk }
  for (const key of new Set([...Object.keys(base), ...Object.keys(local)])) {
    if (JSON.stringify(base[key]) === JSON.stringify(local[key])) continue
    if (!Object.hasOwn(local, key)) delete next[key]
    else next[key] = mergeChanges(base[key], local[key], disk[key])
  }
  return next
}

function flushStateLocked() {
  if (!cache.fromReadFailure) {
    // A read can race another process's rename before its post-read stat.
    // Always merge the disk truth under the lock; mtime/size is not a transaction.
    const disk = readStateFile()
    if (readFailure(STATE_FILE())) throw new Error('state.json changed but could not be read; pending changes retained')
    cache.state = mergeChanges(cache.base, cache.state, mergeState(disk))
    // Another process can still have old prompt snapshots in its copy on disk.
    stripFishProjectionEvidence(cache.state)
  }
  try {
    writeJson(STATE_FILE(), cache.state)
  } catch (error) {
    if (error?.code !== 'dsh-memu-memory/read-failed') throw error
    // The write barrier is set only while the file is unreadable. Re-probe: a
    // successful read clears it, so a transient EBUSY does not freeze the plugin
    // until restart. If it is still unreadable this write throws again.
    const diskRaw = readStateFile()
    if (readFailure(STATE_FILE()) !== null) throw error
    if (cache.fromReadFailure) {
      // The pending write was built on top of a *fallback* state, not the real
      // one. Writing it now would overwrite good data with defaults. Adopt the
      // disk truth instead and drop the pending fallback write.
      warn('state.json read failed earlier; discarding changes made against the fallback state to avoid overwriting real data')
      dirty = stripFishProjectionEvidence(diskRaw)
      adoptCache(mergeState(diskRaw), false)
      if (dirty) scheduleFlush()
      return
    }
    writeJson(STATE_FILE(), cache.state)
  }
  dirty = false
  noteMemoryWrite('state', null)
  const stat = statOf(STATE_FILE())
  cache.mtimeMs = stat ? stat.mtimeMs : 0
  cache.size = stat ? stat.size : -1
  cache.base = structuredClone(cache.state)
}

function warnSinkSafe(message) {
  warn(message)
}

export function getSettings() {
  return loadState().settings
}

/**
 * Files that failed to read and are now write-protected, plus quarantined
 * copies left behind. Surfaced by `memu_status` so a silent storage fault is
 * visible instead of becoming "my memories vanished".
 */
export function storageHealth() {
  const issues = readFailuresUnder(dataDir()).map((failure) => {
    const relative = path.relative(dataDir(), failure.file).replace(/\\/g, '/')
    const { file, ...rest } = failure
    return { file: relative, ...rest }
  })
  const quarantined = []
  for (const [dir, prefix] of [[dataDir(), ''], [indexDir(), 'index/']]) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (name.includes('.corrupt-')) quarantined.push(`${prefix}${name}`)
      }
    } catch {}
  }
  return { issues, quarantined }
}

// The default is deliberately the self-contained path: a fresh install must be
// able to remember without MemU, Ollama, or any vendor key.
export function getMemoryBackend() {
  return loadState().settings?.memoryBackend === 'api' ? 'api' : 'agent'
}

// Single route authority for automatic memory reads and writes.
export function effectiveVectorRoute(settings = loadState().settings) {
  if (settings?.memoryBackend !== 'api') return 'lexical'
  return settings?.vectorSource === 'api' ? 'remote-api' : 'managed-local'
}

export function vectorBackendEnabled(settings = loadState().settings) {
  return effectiveVectorRoute(settings) !== 'lexical'
}

/** 后台复核节奏：小时 → 毫秒；缺省/非法值回到 12 小时。 */
export function reviewIntervalMs(settings = loadState().settings) {
  const hours = Number(settings?.reviewIntervalHours)
  return Math.max(1, Number.isFinite(hours) ? hours : 12) * 3_600_000
}

/** 每批复核条目数；缺省/非法值回到 8，不设上限。 */
export function reviewBatchSize(settings = loadState().settings) {
  const size = Number(settings?.reviewBatchSize)
  return Math.max(1, Math.floor(Number.isFinite(size) ? size : 8))
}

export function updateSettings(patch) {
  const clean = {}
  const ranges = {
    privateTopK: [1, 20], globalTopK: [1, 20], anchorTokens: [160, 8000], turnTokens: [80, 8000],
    injectionTotalTokens: [160, 16000],
    relevanceThreshold: [0, 1], dedupeTurns: [0, 200], globalEveryNTurns: [0, 200], minUserChars: [0, 1000],
    freshnessDays: [1, 3650], expiredShortTermRecallDays: [0, 30],
    mustRememberCap: [1, 100], randomCueChance: [0, 1], shortTermTtlHours: [0, 8760], expiredDraftRetentionDays: [1, 36500],
    unpinBudgetPerSession: [1, 20], unpinCooldownMinutes: [0, 1440], sleepAfterIdleMinutes: [1, 1440],
    openLoopRemindDays: [1, 365], overdueCommitmentRemindDays: [1, 365],
    autoCurateEveryHours: [0, 8760], autoCurateSessionLimit: [1, 10], purgeArchivedAfterDays: [0, 36500],
    retentionBoundTurnLogDays: [1, 36500], retentionOrphanTurnLogDays: [1, 36500],
    retentionMaintenanceLedgerDays: [1, 36500], retentionSessionBindingDays: [1, 36500],
    retentionVectorKeepGenerations: [1, 100], retentionVectorDays: [1, 36500],
    activeMemoryMinScore: [0, 10], activeMemoryStarvationMinutes: [1, 1440],
    activeMemoryCooldownMinutes: [0, 10080], activeMemoryRecallCooldownMinutes: [0, 10080],
    midTurnMinSteps: [1, 64], midTurnMinUnits: [1, 200], midTurnMinChars: [0, 200000],
    midTurnMaxPerTurn: [1, 10], midTurnCooldownMs: [0, 600000], midTurnTokens: [120, 2000],
    midTurnFullUnits: [1, 200], midTurnFullChars: [0, 200000],
    evidenceRetentionDays: [0, 36500], evidenceMaxTextChars: [64, 200000], evidenceMaxSegmentMB: [1, 1024],
    workingSetTokens: [40, 2000],
    socialLedgerRetentionDays: [1, 3650],
    outboundGuardThreshold: [0.2, 1],
    quickSignalsDailyCap: [0, 10000], quickSignalsMinIntervalSec: [0, 3600],
  }
  const enums = { autoInject: ['smart', 'anchor-only', 'per-turn', 'off'], autoLinkMode: ['suggest', 'deterministic', 'off'], memoryMode: ['local', 'cloud'], memoryBackend: ['agent', 'api'], vectorSource: ['local', 'api'], newSessionDefault: ['off', 'auto', 'global', 'both'], curatorReviewMode: ['auto', 'review-all'], salientWake: ['off', 'schedule'], consolidationModelMode: ['inherit', 'host', 'custom'], consolidationReasoningEffort: ['inherit', 'off', 'low', 'medium', 'high'], consolidationCustomApi: ['openai-completions', 'openai-responses', 'anthropic-messages'], consolidationTurnLog: ['on', 'off'], consolidationTurnLogTools: ['none', 'errors', 'summary'], consolidationRunner: ['worker', 'fork'], engineSource: ['auto', 'mirror', 'official', 'custom'], outboundGuardModelReview: ['off', 'public-only'] }
  for (const [key, value] of Object.entries(patch || {})) {
    if (!Object.hasOwn(DEFAULT_SETTINGS, key)) continue
    if (enums[key]) {
      if (!enums[key].includes(value)) throw new Error(`invalid setting ${key}`)
      clean[key] = value
    } else if (ranges[key]) {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`setting ${key} must be a finite number`)
      const [min, max] = ranges[key]
      clean[key] = Math.max(min, Math.min(max, value))
    } else if (typeof DEFAULT_SETTINGS[key] === 'boolean') {
      if (typeof value !== 'boolean') throw new Error(`setting ${key} must be boolean`)
      clean[key] = value
    } else if (key === 'curatorModel' || key === 'quickSignalsModel') {
      if (value !== null && (typeof value !== 'string' || value.length > 200)) throw new Error('invalid curator model')
      clean[key] = value
    } else if (key === 'reviewIntervalHours' || key === 'reviewBatchSize') {
      // 复核节奏只要求 ≥1，不设上限：用户要更密的复核就该让他付那笔钱，
      // 写死的帽子只会把设置项变成装饰。
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) throw new Error(`setting ${key} must be a number >= 1`)
      clean[key] = value
    } else if (key === 'reviewModel') {
      // 空串 = 跟随主宿主；非空交给 fork-model 的 "<provider>/<model>" 解析口径，
      // 这里只挡类型与荒谬长度（写错的值会在复核时被拒绝并落活动日志）。
      if (typeof value !== 'string' || value.length > 200) throw new Error('invalid review model')
      clean[key] = value.trim()
    } else if (key === 'consolidationModel') {
      // host 模式的 "<provider>/<model>"。格式本身留给 lib/fork-model.js 的解析口径
      // （与 curatorModel 一致：这里只挡类型与超长），写错的值会在 fork 创建时被
      // invalid-consolidation-model 拒绝并在活动日志里说清，设置页先存的草稿不该被卡死。
      if (value !== null && (typeof value !== 'string' || value.length > 200)) throw new Error('invalid consolidation model')
      clean[key] = value
    } else if (key === 'consolidationCustomBaseURL') {
      // custom 模式的端点。空串是「还没填」，合法；非空必须是不带内嵌凭据的 http(s)
      // URL——与 pipIndexes / vision endpoint 同一把尺（宿主请求头进不了带凭据的 URL）。
      if (typeof value !== 'string') throw new Error('setting consolidationCustomBaseURL must be a string')
      const trimmed = value.trim()
      if (trimmed) {
        try {
          const url = new URL(trimmed)
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('bad protocol')
        } catch {
          throw new Error('consolidationCustomBaseURL must be an HTTP(S) URL without embedded credentials')
        }
      }
      clean[key] = trimmed
    } else if (key === 'consolidationCustomApiKey') {
      // custom 模式选填的明文 key（本地网关可以没有）。落盘在 state.json，回包只给
      // 打码视图（rpc.js）；这里只挡类型与荒谬长度，两头空白顺手去掉。
      if (typeof value !== 'string' || value.length > 500) throw new Error('invalid consolidation custom api key')
      clean[key] = value.trim()
    } else if (key === 'consolidationCustomModel') {
      // custom 模式必填的模型 id。允许 '/'（openrouter 风格的嵌套 id），只挡类型与长度。
      if (typeof value !== 'string' || value.length > 200) throw new Error('invalid consolidation custom model')
      clean[key] = value.trim()
    } else if (key === 'salientWakeHour') {
      // 定时唤醒的本地墙上时间。只收 HH:mm，不收 "9:00"：宿主的 at 输入按 HH:mm[:ss]
      // 解释，少一位会被拒或读成别的时刻，宁可在设置页就拒绝。
      if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new Error('setting salientWakeHour must be HH:mm')
      clean[key] = value
    } else if (key === 'salientWakeTimeZone') {
      // 空串是"跟随系统"，是合法配置，不在这里解析成具体城市；非空必须是有效 IANA 区，
      // 否则宿主的 at 计时会在投递时被拒（invalid_time_zone），排了也不会响。
      if (typeof value !== 'string' || value.length > 100) throw new Error('invalid salientWakeTimeZone')
      const zone = value.trim()
      if (zone) {
        try {
          new Intl.DateTimeFormat('en-US', { timeZone: zone })
        } catch {
          throw new Error(`invalid salientWakeTimeZone: ${zone}`)
        }
      }
      clean[key] = zone
    } else if (key === 'engineUvMirror' || key === 'enginePythonMirror') {
      // 空串是「没有自定义镜像」，合法；非空必须是替换 GitHub releases/download
      // 前缀的基地址（<base>/<tag>/<asset>），与 pipIndexes 同一把尺：
      // 带账号密码的 URL 会被宿主请求头拒绝，宁可在保存时就拒绝。
      if (typeof value !== 'string') throw new Error(`setting ${key} must be a string`)
      const trimmed = value.trim().replace(/\/+$/, '')
      if (trimmed) {
        try {
          const url = new URL(trimmed)
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('bad base URL')
        } catch {
          throw new Error(`${key} must be an HTTP(S) base URL without embedded credentials, query or fragment`)
        }
      }
      clean[key] = trimmed
    } else if (key === 'pipIndexes' || key === 'promptDomains' || key === 'inboundToolNames' || key === 'outboundGuardTools') {
      if (!Array.isArray(value) || value.length > 20 || value.some(item => typeof item !== 'string')) throw new Error(`invalid setting ${key}`)
      if (key === 'promptDomains' && value.some(item => !/^[a-z0-9][a-z0-9_-]{0,23}$/.test(item))) throw new Error('invalid domain id')
      if (key === 'inboundToolNames' && value.some(item => !/^[A-Za-z0-9_.:/-]{1,160}$/.test(item))) throw new Error('invalid inbound tool name')
      if (key === 'outboundGuardTools' && value.some(item => !/^[A-Za-z0-9_.:/-]{1,160}$/.test(item))) throw new Error('invalid outbound guard tool name')
      if (key === 'pipIndexes' && value.some(item => {
        try { const url = new URL(item); return !['http:', 'https:'].includes(url.protocol) || url.username || url.password } catch { return true }
      })) throw new Error('pip indexes must be HTTP(S) URLs without credentials')
      clean[key] = value.slice()
    }
  }
  return updateState((state) => {
    state.settings = { ...state.settings, ...clean }
    return state
  }).settings
}

/**
 * The prompt pages a user can edit and assign. Ids are used as file suffixes and
 * as session domains, so they are restricted to a slug alphabet; `general` is
 * implicit (the base prompt) and never appears here.
 */
export function getPromptDomains() {
  const raw = loadState().settings?.promptDomains
  const list = Array.isArray(raw) ? raw : DEFAULT_SETTINGS.promptDomains
  const seen = new Set()
  const out = []
  for (const value of list) {
    const id = String(value || '').trim().toLowerCase()
    if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(id) || id === 'general' || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

export function addPromptDomain(id) {
  const value = String(id || '').trim().toLowerCase()
  if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(value)) throw new Error('domain id must be 1-24 chars: a-z, 0-9, - or _')
  if (value === 'general') throw new Error('"general" is the built-in 通用 page')
  const list = getPromptDomains()
  if (list.includes(value)) return list
  return updateSettings({ promptDomains: [...list, value] }).promptDomains
}

export function removePromptDomain(id) {
  const value = String(id || '').trim().toLowerCase()
  const list = getPromptDomains()
  if (!list.includes(value)) return list
  return updateSettings({ promptDomains: list.filter((item) => item !== value) }).promptDomains
}

// Both switches default to on: that is the behaviour every existing folder had
// before this setting existed. Turning the private switch off means "this folder
// keeps no private library", not "delete the one it has" — nothing is ever deleted
// by a switch.
export const DEFAULT_FOLDER_POLICY = { useLibrary: true, useGlobal: true }

function policyFor(state, scopeKey) {
  return { ...DEFAULT_FOLDER_POLICY, ...(state.workspacePolicies?.[scopeKey] || {}) }
}

export function getWorkspacePolicy(scopeKey) {
  const key = normalizeCwd(scopeKey) || '__default__'
  return { scopeKey: key, ...policyFor(loadState(), key) }
}

/**
 * The folder policy is a ceiling, not an initial value. `sessions[].useLibrary`
 * records what the user chose for that conversation; the folder decides how far
 * that choice can go. Storing the wish and computing the effect separately is
 * what lets re-enabling a folder restore each conversation's own choice instead
 * of flipping everything back on.
 */
export function effectiveScope(binding, policy = null) {
  if (binding?.memoryIntegration) {
    const enabled = integrationAuthorized(binding) && binding.useLibrary !== false
    return { folder: { useLibrary: true, useGlobal: false }, useLibrary: enabled, useGlobal: false,
      libraryBlocked: !enabled, globalBlocked: true, enabled }
  }
  const folder = policy || (binding?.scopeKey ? getWorkspacePolicy(binding.scopeKey) : { ...DEFAULT_FOLDER_POLICY })
  const wantsLibrary = binding ? binding.useLibrary !== false : folder.useLibrary !== false
  const wantsGlobal = binding ? binding.useGlobal !== false : folder.useGlobal !== false
  return {
    folder,
    useLibrary: folder.useLibrary !== false && wantsLibrary,
    useGlobal: folder.useGlobal !== false && wantsGlobal,
    libraryBlocked: folder.useLibrary === false,
    globalBlocked: folder.useGlobal === false,
    enabled: (folder.useLibrary !== false && wantsLibrary) || (folder.useGlobal !== false && wantsGlobal),
  }
}

export function listWorkspacePolicies() {
  const state = loadState()
  return Object.entries(state.workspacePolicies || {})
    .map(([scopeKey, policy]) => ({ scopeKey, ...DEFAULT_FOLDER_POLICY, ...policy }))
}

export function setWorkspacePolicy(scopeKey, patch = {}) {
  const key = normalizeCwd(scopeKey) || '__default__'
  const state = updateState((draft) => {
    draft.workspacePolicies = draft.workspacePolicies || {}
    const next = { ...DEFAULT_FOLDER_POLICY, ...(draft.workspacePolicies[key] || {}) }
    for (const field of ['useLibrary', 'useGlobal']) {
      if (typeof patch[field] === 'boolean') next[field] = patch[field]
    }
    draft.workspacePolicies[key] = { ...next, updatedAt: stamp() }
    const library = Object.entries(draft.libraries)
      .find(([, lib]) => lib.scopeKey === key && lib.archived !== true)
    // Existing conversations are deliberately NOT edited: their switches record
    // what the user chose for that chat, and the folder policy above already
    // clamps them at read time. The only repair worth doing is pointing a
    // conversation at its folder's library once one exists again.
    if (patch.useLibrary === true) {
      for (const binding of Object.values(draft.sessions || {})) {
        const inFolder = binding.scopeKey === key
          || (binding.libraryId && draft.libraries[binding.libraryId]?.scopeKey === key)
        if (inFolder && binding.useLibrary !== false && !binding.libraryId && library) binding.libraryId = library[0]
      }
    }
    return draft
  })
  return { scopeKey: key, ...policyFor(state, key) }
}

export function normalizeCwd(cwd) {
  if (!cwd || typeof cwd !== 'string') return ''
  // The no-workspace placeholder is a key, not a path. Resolving it would produce
  // a machine-dependent scope like `d:/somewhere/__default__` and leak a junk
  // library into the list every time a session starts without a folder.
  if (cwd === '__default__') return '__default__'
  let resolved
  try { resolved = path.resolve(cwd) } catch { resolved = cwd }
  let text = resolved.replace(/\\/g, '/').replace(/\/+$/, '')
  if (process.platform === 'win32') text = text.toLowerCase()
  return text
}

export function messageChannelOf(source) {
  const channel = source?.kind === 'user' ? source.channel
    : /^channel[-:]/.test(source?.kind || '') ? source.kind.slice(8) : null
  return typeof channel === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(channel.trim())
    ? channel.trim().toLowerCase() : null
}

export function detectDomain({ agentPreset, cwd, messageChannel } = {}) {
  const text = `${agentPreset || ''} ${cwd || ''}`.toLowerCase()
  if (/(roleplay|role-play|character|persona|rp[-_ ]|沉浸|角色扮演)/.test(text)) return 'rp'
  if (messageChannel) return 'general'
  if (cwd) return 'coding'
  return 'general'
}

export function listLibraries() {
  const state = loadState()
  return Object.entries(state.libraries)
    .filter(([, lib]) => lib.archived !== true)
    .map(([id, lib]) => ({ id, ...lib }))
    .sort((a, b) => String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || '')))
}

export function listLibrariesAll() {
  const state = loadState()
  return Object.entries(state.libraries).map(([id, lib]) => ({ id, ...lib }))
}

export function listArchivedLibraries() {
  const state = loadState()
  return Object.entries(state.libraries)
    .filter(([, lib]) => lib.archived === true)
    .map(([id, lib]) => ({ id, ...lib }))
    // Oldest archived first: the ones nobody revived are the deletion candidates.
    .sort((a, b) => String(a.archivedAt || '').localeCompare(String(b.archivedAt || '')))
}

// A library's scope folder is gone from disk. `__default__` has no folder to check,
// so it never counts as missing.
export function libraryScopeMissing(lib) {
  const key = lib?.scopeKey
  if (!key || key === '__default__') return false
  try {
    return !fs.existsSync(key)
  } catch {
    return false
  }
}

// Hard delete: the sqlite store and its sidecar index leave with the state entry.
// Only ever called on an already-archived library, so the caller had to confirm twice.
// `force` exists for the one legitimate case the state cannot see: the caller already
// unbound every session and knows it. Without it, a library that a live conversation
// still points at cannot be deleted — the sweep used to be able to put an in-use
// library into the only state `deleteLibrary` accepts.
export function deleteLibrary(id, { force = false } = {}) {
  if (!isSafeId(id)) throw new Error('invalid library id')
  const state = loadState()
  if (!state.libraries[id]) return { ok: false, error: 'library not found' }
  if (state.libraries[id].archived !== true) return { ok: false, error: 'archive the library before deleting it' }
  // 只拦「危险归档 + 仍在用」：扫描误归档的那一类才有一键删掉全部记忆的风险。
  // 用户主动归档仍有绑定会话时照旧允许（删除会连同绑定一起清掉，这是既有语义）；
  // 冷数据的旧归档同理放行，否则本机 rp / 另一个工作区库 这类库会变成"永远删不掉"。
  if (!force && archivedWhileInUse(state.libraries[id], { inUse: inUseLibraryIds(state).has(id) })) {
    return { ok: false, error: 'this library was archived while a conversation still uses it; unbind or delete those sessions first (force overrides)' }
  }
  const activeVectorDb = removeActiveLibrary(id)
  const legacyVectorDb = path.join(librariesDir(), id + '.sqlite3')
  delete state.libraries[id]
  for (const [sessionId, binding] of Object.entries(state.sessions || {})) {
    if (binding?.libraryId === id) delete state.sessions[sessionId]
  }
  saveState(state)
  const removed = []
  const vectorPrefix = id + '.'
  const vectorGenerationFiles = fs.existsSync(librariesDir())
    ? fs.readdirSync(librariesDir()).filter(name => name.startsWith(vectorPrefix) && name.endsWith('.sqlite3')).map(name => path.join(librariesDir(), name))
    : []
  for (const file of [activeVectorDb, legacyVectorDb, ...vectorGenerationFiles, ...['json', 'entities.json', 'media.json', 'stats.json', 'link-suppression.json', 'anchor-candidates.json', 'anchor-reviews.json'].map(suffix => path.join(indexDir(), `${id}.${suffix}`))]) {
    if (!file) continue
    try {
      if (fs.existsSync(file)) { fs.rmSync(file, { force: true }); removed.push(file) }
    } catch {}
  }
  const attachments = path.join(dataDir(), 'attachments', id)
  if (!path.resolve(attachments).startsWith(path.resolve(dataDir(), 'attachments') + path.sep)) throw new Error('attachment path escaped')
  if (fs.existsSync(attachments)) fs.rmSync(attachments, { recursive: true, force: true })
  return { ok: true, id, removed }
}

export function getLibrary(id) {
  if (!id) return null
  const lib = loadState().libraries[id]
  return lib ? { id, ...lib } : null
}

function uniqueLibraryId(state, scopeKey) {
  let id = libraryIdForScope(scopeKey)
  if (state.libraries[id] && state.libraries[id].scopeKey !== scopeKey) {
    id = `${id}-${shortHash(scopeKey)}`
  }
  return id
}

export function createLibrary({ name, scopeKey, cwd } = {}) {
  const key = normalizeCwd(scopeKey || cwd || name || '__default__')
  const state = loadState()
  const id = uniqueLibraryId(state, key)
  if (state.libraries[id]) return { id, ...state.libraries[id] }
  state.libraries[id] = {
    name: String(name || path.basename(key) || 'Default').slice(0, 80),
    scopeKey: key,
    createdAt: stamp(),
    lastUsedAt: stamp(),
  }
  saveState(state)
  ensureDir(librariesDir())
  return { id, ...state.libraries[id] }
}

export function ensureLibraryForCwd(cwd) {
  const scopeKey = normalizeCwd(cwd) || '__default__'
  const state = loadState()
  const found = Object.entries(state.libraries).find(([, lib]) => !lib.memoryIntegration && lib.scopeKey === scopeKey)
  if (found) {
    found[1].lastUsedAt = stamp()
    // The folder came back: re-binding it revives the library instead of silently
    // writing new memories into an archived one.
    if (found[1].archived) {
      found[1].archived = false
      found[1].archivedAt = null
      found[1].revivedAt = stamp()
    }
    saveState(state)
    return { id: found[0], ...found[1] }
  }
  return createLibrary({ scopeKey, name: scopeKey === '__default__' ? 'Default' : path.basename(scopeKey) })
}

export function renameLibrary(id, name) {
  const state = loadState()
  if (!state.libraries[id]) return null
  state.libraries[id].name = String(name || '').trim().slice(0, 80) || state.libraries[id].name
  saveState(state)
  return { id, ...state.libraries[id] }
}

// A pre-folder build could bind a conversation before its cwd was known, leaving
// one shared "Default" bucket for every workspace. The conversation is the only
// place that still knows the real folder, so when it is opened with a cwd we
// promote that bucket in place: same id, so its memories and index stay attached,
// but the name and scope become the folder a human expects to see.
export function adoptDefaultLibrary(libraryId, cwd) {
  const key = normalizeCwd(cwd)
  if (!key || key === '__default__') return null
  const state = loadState()
  const lib = state.libraries[libraryId]
  if (!lib || normalizeCwd(lib.scopeKey || '') !== '__default__') return null
  const existing = Object.entries(state.libraries)
    .find(([id, other]) => id !== libraryId && other.scopeKey === key && other.archived !== true)
  if (existing) {
    for (const binding of Object.values(state.sessions || {})) {
      if (binding.libraryId === libraryId) {
        binding.libraryId = existing[0]
        binding.scopeKey = key
      }
    }
    // Keep the old bucket recoverable but out of the way when nothing points at it
    // any more. It is never deleted: a mis-detected cwd must not destroy memories.
    const stillBound = Object.values(state.sessions || {}).some((b) => b.libraryId === libraryId)
    if (!stillBound) {
      lib.archived = true
      lib.archivedAt = stamp()
      lib.adoptedInto = existing[0]
    }
    saveState(state)
    return { id: existing[0], ...existing[1], adopted: true, reused: true }
  }
  lib.scopeKey = key
  lib.name = key.split(/[\\/]/).filter(Boolean).pop() || lib.name || 'Default'
  lib.updatedAt = stamp()
  for (const binding of Object.values(state.sessions || {})) {
    if (binding.libraryId === libraryId) binding.scopeKey = key
  }
  saveState(state)
  return { id: libraryId, ...lib, adopted: true }
}

/**
 * Returns libraries used by a live session: any binding with `sessionGone !== true`
 * counts as active. Archive scans cannot rely only on workspaceRegistry because
 * libraries scoped to IM plugins or profiles may not be registered there.
 *
 * Use binding state rather than an age window: elapsed time cannot reliably
 * distinguish an idle library from one that was just opened. Passing state lets the
 * sweep read it once and calculate the result once.
 */
export function inUseLibraryIds(state = null) {
  const snapshot = state || loadState()
  const ids = new Set()
  for (const binding of Object.values(snapshot.sessions || {})) {
    if (!binding || binding.sessionGone === true) continue
    const libraryId = binding.libraryId
    if (!libraryId || !snapshot.libraries?.[libraryId]) continue
    ids.add(libraryId)
  }
  return ids
}


// 1.3.13 及更早的归档没有 `archivedBy`：分不清是用户点的归档还是老扫描误归档。
// 对这类库只认「还热」的（lastUsedAt 在 14 天内），冷归档按用户意图对待。
export const ARCHIVE_REVIVE_FRESH_MS = 14 * 86_400_000

/**
 * 「归档了但其实还在用」——扫描误归档的判据，同时也是删除守卫的判据。
 *
 * 用户主动归档（`archivedBy === 'user'`）永远不算；扫描归档的（`'sweep'`）永远算；
 * 旧数据按 lastUsedAt 的新鲜度判。两处共用同一个函数，避免"扫描复活、删除又放行"这种
 * 两套口径各说各话。
 */
export function archivedWhileInUse(lib, { inUse = false, now = Date.now() } = {}) {
  if (!inUse || !lib) return false
  if (lib.archivedBy === 'user') return false
  if (lib.archivedBy === 'sweep') return true
  const lastUsed = Date.parse(lib.lastUsedAt || '') || 0
  return lastUsed > 0 && now - lastUsed <= ARCHIVE_REVIVE_FRESH_MS
}

/** `by` 记录是谁归档的：用户的主动归档不该被扫描悄悄复活。 */
export function archiveLibrary(id, { by = 'user' } = {}) {
  const state = loadState()
  if (!state.libraries[id]) return false
  state.libraries[id].archived = true
  state.libraries[id].archivedAt = stamp()
  state.libraries[id].archivedBy = by
  saveState(state)
  return true
}

// Registry presence is the signal for both directions: the sweep only calls this for
// a scope that just came back into the workspace list. Checking the disk here would
// contradict the archive rule (removing a workspace keeps its folder on disk, and a
// folder can be absent for reasons that have nothing to do with DSH).
export function restoreLibrary(id) {
  const state = loadState()
  const lib = state.libraries[id]
  if (!lib) return { ok: false, error: 'library not found' }
  lib.archived = false
  lib.archivedAt = null
  lib.archivedBy = null
  lib.revivedAt = stamp()
  lib.lastUsedAt = stamp()
  saveState(state)
  return { ok: true, id, library: { id, ...lib } }
}

export function getSessionBinding(sessionId) {
  if (!sessionId) return null
  const state = loadState()
  return state.sessions[sessionId] || null
}

export function setSessionBinding(sessionId, patch) {
  return updateState((state) => {
    const previous = state.sessions[sessionId] || {}
    const next = { ...previous, ...(patch || {}) }
    for (const key of ['lastInjectedUserMessageId', 'guideRulesKey', 'guideMessageAt', 'anchorPushed']) {
      if (!Object.hasOwn(patch || {}, key)) continue
      next.injectionOwners = { ...(next.injectionOwners || {}), [key]: `legacy:${crypto.randomUUID()}` }
    }
    const scopeFields = ['libraryId', 'scopeKey', 'memoryContext', 'useLibrary', 'useGlobal', 'domainOverride', 'memoryIntegration', 'globalCurationAllowed']
    if (scopeFields.some(key => Object.hasOwn(patch || {}, key) && JSON.stringify(previous[key]) !== JSON.stringify(next[key]))) {
      next.scopeGeneration = Number(previous.scopeGeneration || 0) + 1
    }
    state.sessions[sessionId] = next
    return state
  }).sessions[sessionId]
}

// A transcript can survive unbinding, pruning and even library deletion. Keep
// only a high-water mark under a hashed session id outside the binding. A new
// scope starts after that number, with no access to the old list of targets.
function refScope(binding) {
  return `${binding.scopeGeneration || 0}:${scopeGenerationOf(binding)}`
}

function refTable(state, sessionId) {
  const binding = state.sessions[sessionId]
  if (!binding) return null
  const key = crypto.createHash('sha256').update(String(sessionId)).digest('hex')
  const counters = state.shortMemoryHighWater
  const highest = counters?.[key] === undefined ? 0 : counters[key]
  if ((counters !== undefined && (!counters || typeof counters !== 'object' || Array.isArray(counters)))
    || !Number.isSafeInteger(highest) || highest < 0) throw new Error('invalid memory reference counter')
  const scope = refScope(binding)
  const table = binding.shortMemoryRefs
  if (table !== undefined && (!table || !Array.isArray(table.slots) || !Number.isSafeInteger(table.offset)
    || table.offset < 0 || typeof table.scope !== 'string' || table.offset + table.slots.length > highest)) {
    throw new Error('invalid memory reference table')
  }
  return { key, table: table && table.scope === scope && table.offset + table.slots.length === highest
    ? table : { offset: highest, scope, slots: [] } }
}

// A locally pending update normally defers observing other hosts. Refresh an
// externally changed file before trusting a cached short number or its scope.
function currentRefState() {
  const state = loadState()
  if (dirty && !cache.fromReadFailure) {
    const stat = statOf(STATE_FILE())
    if (stat && (cache.mtimeMs !== stat.mtimeMs || cache.size !== stat.size)) {
      flushState()
      return loadState()
    }
  }
  return state
}

export function sessionMemoryRefAt(sessionId, number) {
  if (!sessionId || !Number.isSafeInteger(number) || number < 1) return null
  const table = refTable(currentRefState(), sessionId)?.table
  return table?.slots[number - table.offset - 1] ?? null
}

export function registerSessionMemoryRefs(sessionId, refs) {
  if (!sessionId || !refs?.length) return []
  const snapshot = currentRefState()
  const binding = snapshot.sessions[sessionId]
  if (!binding || cache.fromReadFailure) return []
  const keys = refs.map(memoryRefKey)
  function assign({ slots, offset }, append) {
    const positions = new Map(slots.map((key, i) => [key, offset + i + 1]))
    return keys.map(key => {
      if (!positions.has(key) && append) {
        if (!Number.isSafeInteger(offset + slots.length + 1)) throw new Error('memory reference counter exhausted')
        positions.set(key, offset + slots.push(key))
      }
      return positions.has(key) ? `M${positions.get(key)}` : null
    })
  }
  const known = assign(refTable(snapshot, sessionId).table, false)
  if (known.every(Boolean)) return known
  // An ordinary delayed state merge could assign M1 twice across hosts. Reserve
  // the entire batch on disk before the message using its names can be sent.
  return withFileLock(STATE_FILE(), () => {
    const disk = readStateFile()
    if (readFailure(STATE_FILE())) throw new Error('cannot read state to reserve memory references')
    const state = mergeChanges(cache.base, cache.state, mergeState(disk))
    stripFishProjectionEvidence(state)
    const current = state.sessions[sessionId]
    if (!current || current.mediaIncarnation !== binding.mediaIncarnation || refScope(current) !== refScope(binding)) {
      throw new Error('session changed during memory reference assignment')
    }
    const { key, table } = refTable(state, sessionId)
    const assigned = assign(table, true)
    current.shortMemoryRefs = table
    state.shortMemoryHighWater ??= {}
    state.shortMemoryHighWater[key] = table.offset + table.slots.length
    writeJson(STATE_FILE(), state)
    noteMemoryWrite('state', null)
    adoptCache(state)
    dirty = false
    return assigned
  })
}

export function ensureSession(sessionId, { cwd, agentPreset, messageSource, libraryId = null, createLibrary = true } = {}) {
  if (!sessionId) throw new Error('ensureSession requires a sessionId')
  const initial = loadState()
  const previous = initial.sessions[sessionId]
  if (previous?.memoryIntegration) return previous
  const observedChannel = messageChannelOf(messageSource)
  const messageChannel = observedChannel || previous?.messageChannel || null
  const domain = previous?.messageChannel && !observedChannel
    ? previous.domain || detectDomain({ cwd, agentPreset, messageChannel })
    : detectDomain({ cwd, agentPreset, messageChannel })
  // Channel sessions have a cwd for file access, not necessarily for programming.
  // Repair only an automatic guess; legacy or explicit choices remain authoritative.
  if (previous && messageChannel) {
    previous.messageChannel = messageChannel
    if (previous.domainSource === 'auto') {
      if (previous.domainOverride !== domain) previous.scopeGeneration = Number(previous.scopeGeneration || 0) + 1
      previous.domain = domain
      previous.domainOverride = domain
    }
  }
  if (previous?.libraryId && initial.libraries[previous.libraryId]) {
    const boundLibrary = initial.libraries[previous.libraryId]
    // 一个正在被这个会话读写的库不该停在 archived：归档的语义是「隐藏、准备清理」，
    // 而在用的库既不该消失，也不该落进 `deleteLibrary` 唯一允许删除的状态。旧版扫描
    // 只要 scope 不在 workspaceRegistry 就归档，而这条快路径从不复活，于是库能一边
    // 「归档」一边长数据 9 小时。用户主动归档（archivedBy === 'user'）除外。
    if (boundLibrary.archived === true && boundLibrary.archivedBy !== 'user') {
      restoreLibrary(previous.libraryId)
      const revived = loadState().sessions[sessionId]
      if (revived) return revived
    }
    const libraryScope = normalizeCwd(boundLibrary.scopeKey || '')
    // Repair the old placeholder bucket as soon as the live conversation reveals
    // its folder. Without this, every historical Default library stays mislabelled
    // even though new conversations are correct.
    if (libraryScope === '__default__' && normalizeCwd(cwd)) {
      const adopted = adoptDefaultLibrary(previous.libraryId, cwd)
      if (adopted) {
        const repaired = loadState().sessions[sessionId]
        if (repaired) return repaired
      }
    }
    // A library that already knows its folder but still carries the placeholder
    // name should show the folder too; this is the case the old repair missed.
    const placeholderName = !boundLibrary.name || boundLibrary.name === 'Default' || boundLibrary.name === '__default__'
    if (libraryScope && libraryScope !== '__default__' && placeholderName) {
      boundLibrary.name = libraryScope.split(/[\\/]/).filter(Boolean).pop() || boundLibrary.name || 'Default'
      boundLibrary.updatedAt = stamp()
    }
    boundLibrary.lastUsedAt = stamp()
    saveState(initial)
    return previous
  }
  const scopeKey = normalizeCwd(cwd) || '__default__'
  const policy = policyFor(initial, scopeKey)
  const requested = libraryId && initial.libraries[libraryId] && libraryAccessible(initial.libraries[libraryId], previous) ? libraryId : null
  if (libraryId && initial.libraries[libraryId]?.memoryIntegration && !requested) throw new Error('managed library requires an active integration grant')
  // A per-conversation switch is the user's choice and must survive every turn:
  // `ensureSession` runs on each step, so overwriting it from the folder policy
  // here used to reset the sidebar toggle constantly. The folder still clamps at
  // read time via effectiveScope().
  // 新会话（首次绑定）默认落在「关闭」：弹窗未作答、弹窗没出现、或根本没有当前对话，
  // 都不该预先启用记忆。来源是设置里的「不再询问时的新会话默认范围」（默认 off），
  // 想恢复旧行为把它改成 auto/global/both 即可。已有 binding 仍以用户自己的选择为准。
  const existingBinding = initial.sessions[sessionId]
  const newScope = NEW_SESSION_SCOPE_OF[String(initial.settings?.newSessionDefault || 'off')] || NEW_SESSION_SCOPE_OF.off
  const chosenPolicy = initial.workspacePolicies?.[scopeKey] || {}
  const wantsLibrary = existingBinding ? existingBinding.useLibrary !== false : (chosenPolicy.useLibrary === true || newScope.useLibrary)
  const wantsGlobal = existingBinding ? existingBinding.useGlobal !== false : (chosenPolicy.useGlobal === true || newScope.useGlobal)
  let lib = null
  if (requested) lib = { id: requested, ...initial.libraries[requested] }
  // `createLibrary` governs *creating* a library, never *adopting* one. Tying both
  // to it meant a folder that already had a library still started every new
  // conversation with `libraryId === null` whenever the caller passed
  // `createLibrary: false` — the exact shape of "my memories are gone in a new
  // chat". Re-using the folder's library is not a side effect; it is the point of
  // the folder policy. Archived libraries are skipped here (reviving one is a
  // deliberate act) and creation still needs the switch.
  // 库照旧挂载/创建：它只是「这个文件夹的记忆位置」，和「是否启用注入」是两件事。
  // 绑在一起的话，「默认关闭」会连带把库本身弄丢，侧栏只剩一个没有归属的空会话。
  else if (policy.useLibrary) {
    const folder = Object.entries(initial.libraries).find(([, l]) => !l.memoryIntegration && l.scopeKey === scopeKey && l.archived !== true)
    if (folder) lib = { id: folder[0], ...folder[1] }
    else if (createLibrary) lib = ensureLibraryForCwd(cwd || '__default__')
  }
  const state = loadState()
  const existing = state.sessions[sessionId]
  const binding = {
    ...(existing || {}),
    ...(!existing ? { scopeSource: 'auto' } : {}),
    useLibrary: requested ? true : wantsLibrary,
    useGlobal: wantsGlobal,
    scopeKey,
    ...(messageChannel ? { messageChannel } : {}),
    domain: existing?.domainSource === 'auto' && messageChannel ? domain : existing?.domain || domain,
    // 未被问过的新会话不再硬编码 RP 兜底（issue #2 缺陷 2）：领域跟随 detectDomain
    // 的文件夹/预设判定，与上方 domain 字段同一口径。弹窗或侧栏写下的显式答案会
    // 覆盖这里，并留下 domainSource:'chosen' 作为「已答」的凭据。
    domainOverride: existing?.domainSource === 'auto' && messageChannel ? domain : existing?.domainOverride ?? domain,
    domainSource: existing?.domainSource ?? (existing && Object.hasOwn(existing, 'domainOverride') ? 'chosen' : 'auto'),
    injectedIds: existing?.injectedIds || [],
    injectedAt: existing?.injectedAt || {},
    lastInjectedTurn: existing?.lastInjectedTurn ?? 0,
    reinjectPending: existing?.reinjectPending || false,
    activeCue: existing?.activeCue || null,
    libraryId: existing?.libraryId && state.libraries[existing.libraryId]
      ? existing.libraryId
      : (lib?.id || null),
  }
  state.sessions[sessionId] = binding
  saveState(state)
  return binding
}

export function deleteSessionBinding(sessionId) {
  return updateState((state) => {
    delete state.sessions[sessionId]
    return state
  })
}

// Only typed, host-admitted records prove content identity. Legacy bare ids do not.
export function recentMemoryRefs(binding, memoryClock, dedupeTurns) {
  const window = Number(dedupeTurns)
  const clock = Number(memoryClock)
  if (!(window > 0) || !Number.isFinite(clock)) return []
  const latest = new Map()
  const revoked = new Set(binding?.revokedInjectionMessages || [])
  for (const record of binding?.acceptedMemoryMessages || []) {
    if (record.generation !== Number(binding.scopeGeneration || 0)
      || record.epoch !== Number(binding.injectionEpoch || 0) || revoked.has(record.messageId)) continue
    for (const ref of record.refs || []) {
      const key = memoryRefKey(ref)
      const previous = latest.get(key)
      if (!previous || record.memoryClock >= previous.clock) latest.set(key, { ref, clock: record.memoryClock })
    }
  }
  return [...latest.values()].filter(item => item.clock <= clock && clock - item.clock < window)
    .map(item => ({ ...item.ref }))
}

// The compatibility timestamps follow the same bounded id window on both admission paths.
function pruneInjectedAt(binding) {
  const kept = new Set(binding.injectedIds || [])
  binding.injectedAt = Object.fromEntries(Object.entries(binding.injectedAt || {})
    .filter(([id]) => kept.has(id) && id !== '__anchor__').slice(-400))
}

/** Commit one immutable message after its exact body entered host history. No entry bodies. */
export function markInjectedRefs(sessionId, refs, memoryClock, options = {}) {
  if (!sessionId || typeof options.messageId !== 'string' || !Number.isFinite(Number(memoryClock))) return null
  let committed = null
  updateState(state => {
    const binding = state.sessions[sessionId]
    if (!binding) return state
    const records = binding.acceptedMemoryMessages || []
    if (records.some(record => record.messageId === options.messageId)) return state
    const generation = Number(options.generation ?? binding.scopeGeneration ?? 0)
    const epoch = Number(options.epoch ?? binding.injectionEpoch ?? 0)
    if (generation !== Number(binding.scopeGeneration || 0) || epoch !== Number(binding.injectionEpoch || 0)) return state
    const typed = (refs || []).filter(ref => ref && ['private', 'global'].includes(ref.scope)
      && typeof ref.id === 'string' && typeof ref.revision === 'string'
      && (ref.scope === 'global' || typeof ref.libraryId === 'string'))
      .map(ref => ({ scope: ref.scope, libraryId: ref.libraryId ?? null, id: ref.id, revision: ref.revision,
        ...(ref.groupKey !== undefined ? { groupKey: ref.groupKey } : {}),
        ...(ref.groupRevision !== undefined ? { groupRevision: ref.groupRevision } : {}) }))
    committed = { messageId: options.messageId, hostTurn: options.hostTurn ?? null, generation, epoch,
      memoryClock: Number(memoryClock), refs: typed, admittedAt: stamp() }
    const next = [...records, committed]
    let count = next.reduce((sum, record) => sum + record.refs.length, 0)
    while (next.length > 1 && (count > 400 || next.length > 400)) count -= next.shift().refs.length
    if (count > 400) committed.refs = committed.refs.slice(-400)
    binding.acceptedMemoryMessages = next
    // Old anchor consumers retain their compatibility view, never a typed cooldown.
    const ids = typed.map(ref => ref.id)
    if ((binding.injectedIds || []).includes('__anchor__')) binding.anchorPushed = true
    binding.injectedIds = [...new Set([...(binding.injectedIds || []).filter(id => id !== '__anchor__'), ...ids])].slice(-400)
    binding.injectedAt = { ...(binding.injectedAt || {}) }
    binding.injectionOwners = { ...(binding.injectionOwners || {}) }
    binding.injectionOwnerClocks = { ...(binding.injectionOwnerClocks || {}) }
    committed.effects = {}
    const applyEffect = (key, value, field = key, id = null) => {
      const owner = binding.injectionOwners[key]
      const priorClock = typeof owner === 'string' && owner.startsWith('legacy:')
        ? Math.max(Number(binding.lastInjectedTurn || 0), Number(binding.inbound?.clock || 0), Number(binding.injectionOwnerClocks[key] || 0))
        : binding.injectionOwnerClocks[key] ?? records.find(record => record.messageId === owner)?.memoryClock ?? -1
      if (Number(priorClock) > Number(memoryClock)) return
      const previous = id === null ? binding[field] : binding[field]?.[id]
      committed.effects[key] = { value: structuredClone(previous), owner: binding.injectionOwners[key] ?? null,
        clock: binding.injectionOwnerClocks[key] ?? null, field, id }
      if (id === null) binding[field] = structuredClone(value)
      else binding[field] = { ...(binding[field] || {}), [id]: structuredClone(value) }
      binding.injectionOwners[key] = options.messageId
      binding.injectionOwnerClocks[key] = Number(memoryClock)
    }
    for (const id of ids) applyEffect(`id:${id}`, Number(memoryClock), 'injectedAt', id)
    pruneInjectedAt(binding)
    const actions = structuredClone(options.actions || {})
    const patch = actions.patch || {}
    if (actions.anchor) { patch.anchorPushed = true; patch.reinjectPending = false }
    if (actions.cue) patch.activeCue = { id: String(actions.cue.id), text: String(actions.cue.text || '').slice(0, 500),
      sourceId: actions.cue.sourceId ? String(actions.cue.sourceId) : null,
      recallQuery: actions.cue.recallQuery ? String(actions.cue.recallQuery).slice(0, 200) : null, createdAt: stamp() }
    if (actions.lexicon?.selected?.length) patch.lexiconInjectionClock = Number(memoryClock)
    for (const [key, value] of Object.entries(patch)) applyEffect(key, value)
    for (const [id, day] of Object.entries(actions.anniversaries || {})) applyEffect(`anniversary:${id}`, day, 'anniversariesShown', id)
    for (const id of actions.nudgeIds || []) applyEffect(`nudge:${id}`, stamp(), 'openLoopRemindedAt', id)
    // An immutable proposal consumes only its displayed occurrences, never a SHA or snapshot queue.
    const media = actions.media
    if (media?.scope?.sessionId === sessionId && media.scope.libraryId === binding.libraryId
      && media.scope.incarnation === binding.mediaIncarnation
      && media.scope.contextKey === JSON.stringify(normalizeMemoryContext(binding.memoryContext))) {
      const ids = new Set((media.occurrenceIds || []).filter(id => typeof id === 'string'))
      const consumed = (binding.pendingMedia || []).filter(item => ids.has(item.occurrenceId)
        && JSON.stringify(item.mediaScope) === JSON.stringify(media.scope))
      committed.media = { scope: structuredClone(media.scope), occurrences: structuredClone(consumed) }
      const consumedIds = new Set(consumed.map(item => item.occurrenceId))
      binding.pendingMedia = (binding.pendingMedia || []).filter(item => !consumedIds.has(item.occurrenceId))
    }
    binding.lastInjectedTurn = Math.max(Number(binding.lastInjectedTurn || 0), Number(memoryClock))
    if (typed.length || actions.anchor) binding.lastInjectedAt = stamp()
    return state
  })
  if (committed) flushState()
  return committed ? structuredClone(committed) : null
}

/**
 * A durable copy of pending admission proposals. `injectionAdmissions` is an
 * in-process Map, so proposals would be lost across host restarts or when another
 * process observes the same home. Persist only minimal commit credentials keyed by
 * message-content digest so another observer can complete admission. Keep the most
 * recent 8 entries; reposts replace matching digests and older entries are evicted.
 */
const PENDING_INJECTION_MAX = 8
// 凭据只为「这一轮内的跨进程补认」服务：崩溃错过 turn/end 时它可能残留，
// 同内容重投（锚点文本高度重复）会认领到最旧那条、把 turn 归属记错。
// 读取时按 30 分钟 TTL 过滤并取最新匹配；写入时顺手清扫过期项。
const PENDING_INJECTION_TTL_MS = 30 * 60 * 1000

function pendingInjectionFresh(item, now = Date.now()) {
  const at = Date.parse(item?.at || '')
  return Number.isFinite(at) && now - at < PENDING_INJECTION_TTL_MS
}

export function rememberPendingInjection(sessionId, record = {}) {
  if (!sessionId || !record.digest || !record.messageId) return null
  return updateState((state) => {
    const binding = state.sessions[sessionId]
    if (!binding) return state
    const kept = (binding.pendingInjections || []).filter(item => item?.messageId !== record.messageId && pendingInjectionFresh(item))
    kept.push({
      digest: String(record.digest), messageId: String(record.messageId),
      turn: Number(record.turn) || 0, clock: Number(record.clock) || 0,
      generation: Number(record.generation) || 0, epoch: Number(record.epoch) || 0,
      refs: Array.isArray(record.refs) ? record.refs : [],
      actions: record.actions && typeof record.actions === 'object' ? record.actions : {},
      at: stamp(),
    })
    binding.pendingInjections = kept.slice(-PENDING_INJECTION_MAX)
    return state
  })
}

export function findPendingInjection(sessionId, digest, messageId = null) {
  if (!sessionId || !digest) return null
  const rows = (getSessionBinding(sessionId)?.pendingInjections || [])
    .filter(item => item?.digest === digest && pendingInjectionFresh(item)
      && (!item.actions?.media?.occurrenceIds?.length || item.messageId === messageId))
  return rows[rows.length - 1] || null
}

export function forgetPendingInjection(sessionId, messageId) {
  if (!sessionId || !messageId) return null
  return updateState((state) => {
    const binding = state.sessions[sessionId]
    if (!binding?.pendingInjections) return state
    const kept = binding.pendingInjections.filter(item => item?.messageId !== messageId)
    if (kept.length) binding.pendingInjections = kept
    else delete binding.pendingInjections
    return state
  })
}

export function markInjected(sessionId, ids, turn) {
  if (!sessionId) return
  return updateState((state) => {
    const binding = state.sessions[sessionId]
    if (!binding) return state
    // 锚点哨兵不进 injectedIds：它是一份常驻提示，不是会被 400 条上限挤掉的记忆 id。
    // 单独记 anchorPushed，避免长会话里周期性把 ~800 token 的锚点当新消息重投。
    const incoming = ids || []
    // 旧 binding 可能把哨兵存在 injectedIds 里：迁移为 anchorPushed，之后只按标记判断。
    const anchor = incoming.includes('__anchor__') || (binding.injectedIds || []).includes('__anchor__')
    const merged = [...new Set([
      ...(binding.injectedIds || []).filter((id) => id !== '__anchor__'),
      ...incoming.filter((id) => id !== '__anchor__'),
    ])]
    binding.injectedIds = merged.slice(-400)
    const owner = `legacy:${crypto.randomUUID()}`
    binding.injectionOwners = { ...(binding.injectionOwners || {}) }
    if (anchor) { binding.anchorPushed = true; binding.injectionOwners.anchorPushed = owner }
    const at = { ...(binding.injectedAt || {}) }
    for (const id of incoming) {
      at[id] = turn ?? Date.now()
      binding.injectionOwners[`id:${id}`] = owner
    }
    binding.injectedAt = at
    pruneInjectedAt(binding)
    binding.lastInjectedTurn = turn ?? binding.lastInjectedTurn ?? 0
    // 主动记忆抑制要一个"最近一次真正注入了记忆"的墙钟时间；turn 号不能跨会话比较。
    binding.lastInjectedAt = stamp()
    return state
  })
}

/**
 * Records why the last per-turn recall produced nothing usable. A degraded
 * recall used to be swallowed by an empty catch, which made "memory is dead"
 * indistinguishable from "nothing was relevant" (P0-1).
 */
export function setRecallError(sessionId, message) {
  if (!sessionId) return
  const next = message ? String(message).slice(0, 500) : null
  return updateState((state) => {
    const binding = state.sessions[sessionId]
    if (!binding) return state
    if (next === null) {
      // Only clear when something is there, so a healthy turn costs no write.
      if (binding.lastRecallError) {
        delete binding.lastRecallError
        delete binding.lastRecallErrorAt
      }
      return state
    }
    if (binding.lastRecallError === next) return state
    binding.lastRecallError = next
    binding.lastRecallErrorAt = stamp()
    return state
  })
}

export function releaseInjected(sessionId) {  return updateState((state) => {
    const binding = state.sessions[sessionId]
    if (binding) {
      binding.injectedIds = []
      binding.injectedAt = {}
      binding.injectionEpoch = Number(binding.injectionEpoch || 0) + 1
    }
    return state
  })
}

export function markReinjectPending(sessionId) {
  const binding = getSessionBinding(sessionId)
  return setSessionBinding(sessionId, { reinjectPending: true, injectionEpoch: Number(binding?.injectionEpoch || 0) + 1 })
}

export function clearReinjectPending(sessionId) {
  return setSessionBinding(sessionId, { reinjectPending: false })
}

export function getActiveCue(sessionId) {
  const binding = getSessionBinding(sessionId)
  const cue = binding?.activeCue
  if (!cue || typeof cue.id !== 'string') return null
  const at = Date.parse(cue.createdAt || '') || 0
  if (!at || Date.now() - at > 30 * 60 * 1000) return null
  return cue
}

export function armCue(sessionId, cue) {
  return setSessionBinding(sessionId, {
    activeCue: {
      id: String(cue.id),
      text: String(cue.text || '').slice(0, 500),
      // A derived cue remembers the memory it came out of. Kept on the binding so the
      // source is auditable while the cue is live, and so the anti-loop rule (a cue-born
      // memory never sources another cue) can be checked against what actually happened.
      sourceId: cue.sourceId ? String(cue.sourceId) : null,
      recallQuery: cue.recallQuery ? String(cue.recallQuery).slice(0, 200) : null,
      createdAt: stamp(),
    },
  })
}

export function consumeCue(sessionId, cueId) {
  const binding = getSessionBinding(sessionId)
  if (!binding?.activeCue || binding.activeCue.id !== cueId) return false
  setSessionBinding(sessionId, { activeCue: null })
  return true
}

// The session's running mood is a retrieval lens on the binding, not a fact about
// the user: it must never be recalled as a stored memory.
export function setSessionMood(sessionId, mood) {
  // 给了 emotion 就以四轴为准，valence 只是投影；只有 valence 的旧形状原样存，不反推四轴。
  const emotion = normalizeEmotion(mood?.emotion ?? null)
  const bounded = (raw, min, max) => Math.max(min, Math.min(max, Number.isFinite(raw) ? raw : 0)) // 显式 0 是读数的一部分，不能用 `|| 默认值`
  return setSessionBinding(sessionId, { mood: {
    valence: emotion ? derivedValence(emotion) : bounded(mood?.valence, -1, 1),
    emotion, arousal: bounded(mood?.arousal, 0, 1), dominance: bounded(mood?.dominance, -1, 1), at: Date.now(),
  } })
}

export function getSessionMood(sessionId) {
  return getSessionBinding(sessionId)?.mood || null
}

export function setLastSleepAt(sessionId, at) {
  return setSessionBinding(sessionId, { lastSleepAt: at || stamp() })
}

export function getLastSleepAt(sessionId) {
  return getSessionBinding(sessionId)?.lastSleepAt || null
}

export function listSessionBindings() {
  const state = loadState()
  return Object.entries(state.sessions || {}).map(([sessionId, binding]) => ({ sessionId, ...binding }))
}

// Consolidation forks created by older builds may have lost the explicit flag
// while retaining the owner link. They are still internal workers, never user
// conversations: background review passes must not wake them or a missing
// child transcript will pin the retry queue forever.
export function isInternalSessionBinding(binding, sessionId = '') {
  const id = String(binding?.sessionId || sessionId || '')
  return binding?.consolidationFork === true || Boolean(binding?.memoryOwnerSessionId)
    || id.startsWith('memu-consolidate-') || id.startsWith('memu-maintenance-')
}

// The idle clock that sleep consolidation measures against: the last turn the
// plugin actually saw for this session.
export function touchSession(sessionId) {
  return setSessionBinding(sessionId, { lastTurnAt: stamp() })
}

export function getCycleState() {
  return loadState().cycle || {}
}

export function setCycleState(patch) {
  return updateState((state) => {
    state.cycle = { ...(state.cycle || {}), ...(patch || {}) }
    return state
  }).cycle
}

// An anniversary fires once per calendar day per memory, otherwise every turn of
// the day would reopen the same feeling.
export function wasAnniversaryShown(sessionId, memoryId, dayKey) {
  const shown = getSessionBinding(sessionId)?.anniversariesShown
  return Boolean(shown && shown[memoryId] === dayKey)
}

export function markAnniversaryShown(sessionId, memoryId, dayKey) {
  const binding = getSessionBinding(sessionId)
  const shown = { ...(binding?.anniversariesShown || {}) }
  // Keep only the current day's keys so the map cannot grow without bound.
  const fresh = Object.fromEntries(Object.entries(shown).filter(([, v]) => v === dayKey))
  fresh[memoryId] = dayKey
  return setSessionBinding(sessionId, { anniversariesShown: fresh,
    injectionOwners: { ...(binding?.injectionOwners || {}), [`anniversary:${memoryId}`]: `legacy:${crypto.randomUUID()}` } })
}

// ── repeated open loops ────────────────────────────────────────────────────────
// A dated promise that has already slipped its day keeps coming back on an interval
// instead of being forgotten. The regular 3-day nudge records its ids in
// `injectedIds`, which is right for "I already mentioned this once" and wrong for
// "it was never closed"; that is why the overdue leg keeps its own clock.
//
// `openLoopRemindedAt` maps memoryId -> ISO timestamp of the last time the overdue
// nudge actually reached the prompt. Entries older than 90 days are dropped on
// write so the map cannot grow without bound (an old key would not suppress
// anything anyway — the interval has long elapsed).
const OPEN_LOOP_REMIND_PRUNE_MS = 90 * 86_400_000

function localDayKeyOf(date) {
  return localCalendarDay(date)
}

function prunedOpenLoopReminded(sessionId, now = new Date()) {
  const nowDate = now instanceof Date ? now : new Date(now)
  const nowMs = nowDate.getTime()
  const map = getSessionBinding(sessionId)?.openLoopRemindedAt
  const fresh = {}
  if (!map || typeof map !== 'object') return fresh
  for (const [memoryId, iso] of Object.entries(map)) {
    const at = Date.parse(String(iso || ''))
    if (!Number.isFinite(at)) continue
    if (nowMs - at > OPEN_LOOP_REMIND_PRUNE_MS) continue
    fresh[memoryId] = map[memoryId]
  }
  return fresh
}

/**
 * Whether an overdue open loop was already repeated on this local calendar day.
 * A session binding written before this field existed has no map: it is a first
 * reminder, not an error.
 */
export function wasOpenLoopRemindedToday(sessionId, memoryId, now = new Date()) {
  if (!sessionId || !memoryId) return false
  const iso = getSessionBinding(sessionId)?.openLoopRemindedAt?.[memoryId]
  const at = Date.parse(String(iso || ''))
  if (!Number.isFinite(at)) return false
  return localDayKeyOf(at) === localDayKeyOf(now)
}

export function markOpenLoopReminded(sessionId, memoryId, at = new Date()) {
  if (!sessionId || !memoryId) return null
  // No binding means no conversation to remind; creating a stub from here would
  // write half a session into state.json.
  if (!getSessionBinding(sessionId)) return null
  const when = at instanceof Date ? at : new Date(at)
  const reminded = prunedOpenLoopReminded(sessionId, when)
  reminded[memoryId] = when.toISOString()
  return setSessionBinding(sessionId, { openLoopRemindedAt: reminded,
    injectionOwners: { ...(getSessionBinding(sessionId)?.injectionOwners || {}), [`nudge:${memoryId}`]: `legacy:${crypto.randomUUID()}` } })
}

/**
 * 记下"这一回合投放了哪些一次性内容"，供宿主把整轮回滚时撤销记账（§3.24）。
 * 同一个 hostTurn 多次调用会把 ids 并起来：一步里可能同时投了锚点、纪念日与 nudge。
 */
export function recordInjectionRollback(sessionId, { hostTurn, ids = [], guideKey = null, nudgeIds = [], anniversaryIds = [] } = {}) {
  const turn = Number(hostTurn)
  if (!sessionId || !Number.isSafeInteger(turn) || turn < 0) return null
  if (!getSessionBinding(sessionId)) return null
  return updateState((state) => {
    const binding = state.sessions[sessionId]
    if (!binding) return state
    const previous = binding.injectionRollback
    const same = previous && previous.hostTurn === turn ? previous : { ids: [], nudgeIds: [], anniversaryIds: [] }
    binding.injectionRollback = {
      hostTurn: turn,
      epoch: Number(binding.injectionEpoch || 0),
      generation: Number(binding.scopeGeneration || 0),
      snapshot: { owners: { ...binding.injectionOwners }, injectedAt: { ...binding.injectedAt }, anchorPushed: binding.anchorPushed,
        lastInjectedUserMessageId: binding.lastInjectedUserMessageId, guideMessageAt: binding.guideMessageAt,
        anniversariesShown: { ...binding.anniversariesShown }, openLoopRemindedAt: { ...binding.openLoopRemindedAt } },
      ids: [...new Set([...(same.ids || []), ...ids])].slice(-400),
      nudgeIds: [...new Set([...(same.nudgeIds || []), ...nudgeIds])].slice(-40),
      anniversaryIds: [...new Set([...(same.anniversaryIds || []), ...anniversaryIds])].slice(-40),
      guideKey: guideKey || same.guideKey || null,
    }
    return state
  }).sessions[sessionId].injectionRollback
}

/**
 * Roll back bookkeeping for a host turn that was returned before the request was sent.
 * The plugin records admission after handing messages to the host; a failed request
 * can therefore leave one-time guide and anchor state for messages absent from the
 * transcript. Roll back only the matching hostTurn, and only when the caller has
 * evidence from the transcript that the messages were not admitted. Return the revoked
 * records so the activity log can retain an observable signal.
 */
export function rollbackInjectionForTurn(sessionId, hostTurn, { messageIds = [], epoch = null } = {}) {
  const turn = Number(hostTurn)
  if (!sessionId || !Number.isSafeInteger(turn)) return null
  let rolled = null
  updateState((state) => {
    const binding = state.sessions[sessionId]
    if (!binding) return state
    // Explicit host rollback evidence can revoke individual accepted messages. A model
    // request failure alone must never call this branch. Preserve immutable records.
    const targets = (binding.acceptedMemoryMessages || []).filter(record => record.hostTurn === turn
      && messageIds.includes(record.messageId) && (epoch === null || record.epoch === epoch))
    for (const accepted of targets.reverse()) {
      revokeAcceptedMessage(binding, accepted)
    }
    pruneInjectedAt(binding) // 回滚旧 effect 不能复活已离开 400 项窗口的时间戳。
    if (targets.length) rolled = { ids: targets.flatMap(record => record.refs.map(ref => ref.id)), guideKey: null, anniversaries: 0, nudges: 0 }
    const record = binding.injectionRollback
    if (!record || record.hostTurn !== turn) return state
    const snapshot = record.snapshot || {}
    const owners = binding.injectionOwners || {}
    const sameEpoch = record.epoch === Number(binding.injectionEpoch || 0)
      && Number(record.generation || 0) === Number(binding.scopeGeneration || 0)
    const owns = key => owners[key] === snapshot.owners?.[key] && (!owners[key] || owners[key].startsWith('legacy:'))
    const ids = new Set((record.ids || []).filter(id => sameEpoch && owns(`id:${id}`)
      && binding.injectedAt?.[id] === snapshot.injectedAt?.[id]))
    binding.injectedIds = (binding.injectedIds || []).filter(id => !ids.has(id))
    if (binding.injectedAt) for (const id of ids) delete binding.injectedAt[id]
    if (sameEpoch && ids.has('__anchor__') && owns('anchorPushed') && binding.anchorPushed === snapshot.anchorPushed) delete binding.anchorPushed
    if (sameEpoch && snapshot.lastInjectedUserMessageId !== undefined && owns('lastInjectedUserMessageId')
      && binding.lastInjectedUserMessageId === snapshot.lastInjectedUserMessageId) delete binding.lastInjectedUserMessageId
    if (sameEpoch && owns('guideRulesKey') && record.guideKey && binding.guideRulesKey === record.guideKey
      && binding.guideMessageAt === snapshot.guideMessageAt) {
      delete binding.guideRulesKey
      delete binding.guideMessageAt
    }
    if (sameEpoch && binding.anniversariesShown) for (const id of record.anniversaryIds || []) {
      if (owns(`anniversary:${id}`) && binding.anniversariesShown[id] === snapshot.anniversariesShown?.[id]) delete binding.anniversariesShown[id]
    }
    if (sameEpoch && binding.openLoopRemindedAt) for (const id of record.nudgeIds || []) {
      if (owns(`nudge:${id}`) && binding.openLoopRemindedAt[id] === snapshot.openLoopRemindedAt?.[id]) delete binding.openLoopRemindedAt[id]
    }
    rolled = {
      ids: [...ids],
      guideKey: record.guideKey || null,
      anniversaries: (record.anniversaryIds || []).length,
      nudges: (record.nudgeIds || []).length,
    }
    delete binding.injectionRollback
    return state
  })
  return rolled
}

function revokeAcceptedMessage(binding, accepted) {
  binding.revokedInjectionMessages = [...new Set([...(binding.revokedInjectionMessages || []), accepted.messageId])].slice(-400)
  if (accepted.epoch !== Number(binding.injectionEpoch || 0) || accepted.generation !== Number(binding.scopeGeneration || 0)) return
  const media = accepted.media
  if (media?.scope && media.scope.incarnation === binding.mediaIncarnation && media.scope.libraryId === binding.libraryId
    && media.scope.contextKey === JSON.stringify(normalizeMemoryContext(binding.memoryContext))) {
    const pendingIds = new Set((binding.pendingMedia || []).map(item => item.occurrenceId))
    const consumedElsewhere = new Set((binding.acceptedMemoryMessages || [])
      .filter(record => !binding.revokedInjectionMessages.includes(record.messageId))
      .flatMap(record => record.media?.occurrences?.map(item => item.occurrenceId) || []))
    binding.pendingMedia = [...(media.occurrences || []).filter(item => !pendingIds.has(item.occurrenceId)
      && !consumedElsewhere.has(item.occurrenceId)), ...(binding.pendingMedia || [])]
  }
  for (const [key, saved] of Object.entries(accepted.effects || {})) {
    if (binding.injectionOwners?.[key] !== accepted.messageId) continue
    let previous = saved
    const visited = new Set()
    while (previous.owner && binding.revokedInjectionMessages.includes(previous.owner) && !visited.has(previous.owner)) {
      visited.add(previous.owner)
      const revoked = (binding.acceptedMemoryMessages || []).find(record => record.messageId === previous.owner)
      previous = revoked?.effects?.[key] || { ...previous, value: undefined, owner: null, clock: null }
    }
    const field = previous.field || key
    if (previous.id !== undefined && previous.id !== null) {
      if (previous.value === undefined) delete binding[field]?.[previous.id]
      else binding[field] = { ...(binding[field] || {}), [previous.id]: structuredClone(previous.value) }
      if (field === 'injectedAt' && previous.value === undefined) binding.injectedIds = (binding.injectedIds || []).filter(id => id !== previous.id)
    } else if (previous.value === undefined) delete binding[field]
    else binding[field] = structuredClone(previous.value)
    if (previous.owner) binding.injectionOwners[key] = previous.owner
    else delete binding.injectionOwners[key]
    if (previous.clock !== undefined && previous.clock !== null) binding.injectionOwnerClocks[key] = previous.clock
    else delete binding.injectionOwnerClocks?.[key]
  }
  for (const ref of accepted.refs) {
    if (accepted.effects?.[`id:${ref.id}`] || binding.injectionOwners?.[`id:${ref.id}`] !== accepted.messageId) continue
    delete binding.injectedAt?.[ref.id]
    binding.injectedIds = (binding.injectedIds || []).filter(id => id !== ref.id)
    delete binding.injectionOwners[`id:${ref.id}`]
  }
  for (const key of Object.keys(binding.injectionOwners || {})) {
    if (binding.injectionOwners[key] !== accepted.messageId) continue
    if (key.startsWith('anniversary:')) delete binding.anniversariesShown?.[key.slice(12)]
    if (key.startsWith('nudge:')) delete binding.openLoopRemindedAt?.[key.slice(6)]
    delete binding.injectionOwners[key]
  }
}

function activeMemoryRefs(binding) {
  const revoked = new Set(binding.revokedInjectionMessages || [])
  const refs = new Map()
  for (const record of binding.acceptedMemoryMessages || []) {
    if (record.epoch !== Number(binding.injectionEpoch || 0) || record.generation !== Number(binding.scopeGeneration || 0)
      || revoked.has(record.messageId)) continue
    for (const ref of record.refs || []) refs.set(memoryRefKey(ref), ref.id)
  }
  return refs
}

/**
 * Revoke only the accepted plugin messages removed by an external partial fold.
 * The injection epoch stays unchanged so retained recalls, the guide and the
 * anchor keep their existing ownership and dedupe records.
 */
export function revokeAcceptedInjections(sessionId, messageIds, { guideLost = false, anchorLost = false } = {}) {
  const ids = new Set((Array.isArray(messageIds) ? messageIds : []).filter(id => typeof id === 'string' && id))
  const result = { releasedMessageIds: [], releasedMemoryIds: [] }
  const current = getSessionBinding(sessionId)
  if (!sessionId || !current) return result
  const revoked = new Set(current.revokedInjectionMessages || [])
  const hasTarget = (current.acceptedMemoryMessages || []).some(record => ids.has(record.messageId)
    && !revoked.has(record.messageId) && record.epoch === Number(current.injectionEpoch || 0)
    && record.generation === Number(current.scopeGeneration || 0))
  const changesGuide = guideLost === true && current.guideLost !== true
  const changesAnchor = anchorLost === true && (current.anchorPushed !== false || current.reinjectPending !== true)
  if (!hasTarget && !changesGuide && !changesAnchor) return result
  updateState((state) => {
    const binding = state.sessions[sessionId]
    if (!binding) return state
    const alreadyRevoked = new Set(binding.revokedInjectionMessages || [])
    const targets = (binding.acceptedMemoryMessages || []).filter(record => ids.has(record.messageId)
      && !alreadyRevoked.has(record.messageId) && record.epoch === Number(binding.injectionEpoch || 0)
      && record.generation === Number(binding.scopeGeneration || 0))
    const before = activeMemoryRefs(binding)
    for (const accepted of targets.slice().reverse()) revokeAcceptedMessage(binding, accepted)
    pruneInjectedAt(binding)
    const after = activeMemoryRefs(binding)
    result.releasedMessageIds = targets.map(record => record.messageId)
    result.releasedMemoryIds = [...new Set([...before].filter(([key]) => !after.has(key)).map(([, id]) => id))]
    if (guideLost === true && binding.guideLost !== true) binding.guideLost = true
    if (anchorLost === true) {
      if (binding.anchorPushed !== false) {
        binding.anchorPushed = false
        binding.injectionOwners = { ...(binding.injectionOwners || {}), anchorPushed: `legacy:${crypto.randomUUID()}` }
      }
      if (binding.reinjectPending !== true) binding.reinjectPending = true
    }
    return state
  })
  return result
}

/**
 * 回合收尾、但那份记账不该作废时消费掉它（正常完成，或失败时注入的消息其实已经进了转录）：
 * 东西已经投出去了，之后再来一条迟到的 error 事件也不该把它撤回（否则就是凭空的第二次锚点/规则消息）。
 */
export function consumeInjectionRollback(sessionId, hostTurn) {
  const turn = Number(hostTurn)
  if (!sessionId || !Number.isSafeInteger(turn)) return false
  let consumed = false
  updateState((state) => {
    const binding = state.sessions[sessionId]
    if (!binding?.injectionRollback || binding.injectionRollback.hostTurn !== turn) return state
    delete binding.injectionRollback
    consumed = true
    return state
  })
  return consumed
}

export function memoryDbPath(libraryId) {
  ensureDir(librariesDir())
  return effectiveVectorRoute() === 'managed-local' ? memuDbFor(libraryId) : path.join(librariesDir(), `${libraryId}.sqlite3`)
}

export function globalDbPath() {
  ensureDir(dataDir())
  return effectiveVectorRoute() === 'managed-local' ? memuGlobalDbFor() : GLOBAL_DB()
}

// Index files are parsed on every folder in the sidebar, and the parse (full
// memory text) is the expensive part. Validity is mtime+size, so an external
// change is always picked up. Callers mutate the returned object and save it
// straight away — that is the shape every writer already had.
const indexCache = createBoundedCache({ name: 'index', maxBytes: 256 * 1024 * 1024, maxEntries: 64, ttlMs: 300000 })
const indexBases = new WeakMap()
const indexRevisions = new WeakMap()
const indexExpiryTimes = new WeakMap()
const indexRevisionWindows = new WeakMap()
const readOnlyViews = new WeakSet()
const INDEX_OBSERVATION_FIELDS = new Set(['injectCount', 'lastInjectAt', 'lastAccessAt', 'accessCount', 'vector', 'vectorPending'])

export function indexCacheStats() { return indexCache.stats() }
export function indexDataRevision(index) { return indexRevisions.get(index) || null }
export function indexReadRevision(index) {
  const revision = indexRevisions.get(index)
  if (!revision) return null
  const now = Date.now()
  const day = localCalendarDay(new Date(now))
  const cached = indexRevisionWindows.get(index)
  // Hot reads are O(1); only an exact expiry crossing or clock rollback searches.
  if (cached && cached.day === day && now >= cached.start && now < cached.end) return cached.key
  const times = indexExpiryTimes.get(index) || []
  let lo = 0, hi = times.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (times[mid] <= now) lo = mid + 1
    else hi = mid
  }
  // valid_from/valid_to use the host calendar day, independent of decay buckets.
  const key = `${revision}:${day}:${lo}`
  indexRevisionWindows.set(index, { day, start: lo ? times[lo - 1] : -Infinity, end: times[lo] ?? Infinity, key })
  return key
}

function freezeIndex(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const child of Object.values(value)) freezeIndex(child)
  return Object.freeze(value)
}

// P1: O(N) content/qualification hashing belongs to cold admission and successful
// writes, never hot query hits. Observational writes retain the same corpus key.
function indexContentRevision(index) {
  const hash = crypto.createHash('sha256')
  for (const [id, entry] of Object.entries(index.entries || {})) {
    const semantic = { ...entry }
    for (const key of INDEX_OBSERVATION_FIELDS) delete semantic[key]
    hash.update(id).update('\u0000').update(JSON.stringify(semantic)).update('\u0000')
  }
  return hash.digest('hex')
}

function indexStat(file) {
  try {
    const stat = fs.statSync(file, { bigint: true })
    return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`
  } catch { return null }
}

function indexRecord(index, stat) {
  const revision = indexContentRevision(index)
  freezeIndex(index)
  const expiries = Object.values(index.entries || {}).filter(entry => entry.expiresAt)
    .map(entry => Date.parse(entry.expiresAt) || 0).sort((a, b) => a - b)
  indexRevisions.set(index, revision)
  indexExpiryTimes.set(index, expiries)
  return { stat, index, revision, expiries, view: null }
}

// The sidebar paints a snapshot of both indexes, and nothing used to tell it when
// that snapshot had gone stale: a memory written by a tool call, or from the
// settings pane, stayed invisible until the tab was remounted. Readers poll this
// counter and refetch only when it moves, so the cheap path is a single number —
// no entry bodies, no disk read. In-process only; it resets on restart, and that
// is fine because readers compare it against the number they last painted.
let sidebarRevision = 0

export function bumpMemoryRevision() {
  sidebarRevision += 1
  return sidebarRevision
}

/** Monotonic within this process; see bumpMemoryRevision. */
export function memoryRevision() {
  return sidebarRevision
}

// Task E observability. A heartbeat is a client poll; a write event is a save that
// actually reached disk. Both are in-process timestamps (they reset with the host),
// and `memu_status` prints them so "the pane is stale" can be told apart from
// "nothing was written" and from "the pane never polled".
let lastBeatAt = null
let lastWriteEvent = null

export function noteMemoryBeat() {
  lastBeatAt = Date.now()
}

function noteMemoryWrite(kind, libraryId) {
  lastWriteEvent = { kind, libraryId: libraryId || null, at: Date.now() }
}

export function syncActivity() {
  return { lastBeatAt, lastWrite: lastWriteEvent }
}

// The counter above is per-process, and not every write happens in this process:
// a tool call served by another module instance, a curator job, or a second window
// can save an index while this counter stays put. That is exactly how the sidebar
// ended up needing a manual Refresh — the heartbeat compared a number only the
// writer's process could move. This fingerprint is the half both processes share:
// size and mtime of every file a memory write touches. A handful of statSync calls
// is cheaper than parsing one index, and it cannot go stale.
export function memoryStamp() {
  const parts = []
  const add = (file, label) => {
    try {
      const info = fs.statSync(file)
      parts.push(label + ":" + info.size + ":" + Math.round(info.mtimeMs))
    } catch {
      parts.push(label + ":-")
    }
  }
  add(STATE_FILE(), "state")
  add(GLOBAL_INDEX(), "global")
  let names = []
  try { names = fs.readdirSync(indexDir()).filter((name) => name.endsWith(".json")).sort() } catch {}
  for (const name of names) add(path.join(indexDir(), name), name)
  return parts.join("|")
}

function cachedIndex(file, loader, normalize, readOnly = false) {
  const stat = indexStat(file)
  let record = indexCache.get(file)
  if (!record || !stat || record.stat !== stat) {
    const index = loader()
    record = indexRecord(index, stat)
    // A failed-read fallback must never shadow a recovered real file.
    if (stat && !readFailure(file)) indexCache.set(file, record)
  }
  if (readOnly && process.env.DSH_MEMU_INDEX_COW !== '0') {
    if (!record.view) {
      let view = record.index
      if (normalize && Object.values(view.entries).some(entry => entry.visibility === 'session' || 'sessionId' in entry)) {
        view = structuredClone(view)
        normalize(view)
        freezeIndex(view)
      }
      indexRevisions.set(view, record.revision)
      indexExpiryTimes.set(view, record.expiries)
      readOnlyViews.add(view)
      record.view = view
      // A migrated view has separate retained bodies and must be accounted too.
      if (view !== record.index && stat && !readFailure(file)) indexCache.set(file, record)
    }
    return record.view
  }
  return indexSnapshot(record.index, normalize)
}

// Writers keep an isolated mutable clone and the exact raw baseline for CAS.
// Pure readers explicitly opt into the frozen view; migration only changes it.
function indexSnapshot(index, normalize) {
  const baseline = process.env.DSH_MEMU_INDEX_COW === '0' ? structuredClone(index) : index
  const copy = structuredClone(index)
  if (normalize) normalize(copy)
  indexBases.set(copy, baseline)
  indexRevisions.set(copy, indexRevisions.get(index))
  indexExpiryTimes.set(copy, indexExpiryTimes.get(index))
  return copy
}

function rememberIndex(file, index) {
  const stat = indexStat(file)
  if (stat) indexCache.set(file, indexRecord(structuredClone(index), stat))
}

const indexWriteListeners = new Set()
const indexCommitListeners = new Set()
export function onIndexCommit(listener) {
  indexCommitListeners.add(listener)
  return () => indexCommitListeners.delete(listener)
}
function notifyIndexCommit(libraryId, before, after) {
  if (!indexCommitListeners.size) return
  for (const listener of indexCommitListeners) {
    try { listener({ libraryId, before, after }) }
    catch (error) { warn(`derived index update failed: ${error?.code || 'RT_UPDATE_FAILED'}`) }
  }
}
export function onPrivateIndexWrite(listener) {
  indexWriteListeners.add(listener)
  return () => indexWriteListeners.delete(listener)
}

function writeIndex(file, index) {
  if (readOnlyViews.has(index)) throw new TypeError('read-only index view cannot be saved; load a mutable snapshot')
  return withFileLock(file, () => {
    const base = indexBases.get(index)
    let next = index
    if (base) {
      const fresh = readJson(file, { version: 1, entries: {} })
      if (!validIndex(fresh)) {
        assertJsonShape(file, fresh, validIndex)
        throw new Error('memory index changed to an invalid shape; restore it before writing')
      }
      next = { ...fresh, entries: { ...(fresh.entries || {}) } }
      const before = base.entries || {}
      for (const id of new Set([...Object.keys(before), ...Object.keys(index.entries || {})])) {
        const value = index.entries?.[id]
        if (JSON.stringify(before[id]) === JSON.stringify(value)) continue
        if (JSON.stringify(before[id]) !== JSON.stringify(next.entries[id])) {
          const error = new Error(`memory ${id} changed concurrently; reload and retry`)
          error.code = 'DSH_MEMU_CONCURRENT_MODIFICATION'
          throw error
        }
        if (value === undefined) delete next.entries[id]
        else next.entries[id] = structuredClone(value)
      }
    }
    writeJson(file, next)
    rememberIndex(file, next)
    return next
  })
}

export function loadPrivateIndex(libraryId, { readOnly = false } = {}) {
  if (!isSafeId(libraryId)) throw new Error('invalid library id')
  const file = path.join(indexDir(), `${libraryId}.json`)
  return cachedIndex(file, () => {
    let raw = readJson(file, null)
    if (raw !== null) raw = assertJsonShape(file, raw, validIndex)
    return raw && typeof raw === 'object' ? { version: 1, entries: raw.entries || {} } : { version: 1, entries: {} }
  }, (index) => {
    // An older version stored `visibility: 'session'` (a lease on one conversation).
    // That level is gone; libraries written by it are read as `shared` here — the one
    // chokepoint every reader and writer passes through — so no consumer has to know
    // the level ever existed. Only the view is upgraded; the baseline stays the raw file
    // so the next ordinary write persists the conversion (see `indexSnapshot`).
    migrateIndexVisibility(index, stamp())
  }, readOnly)
}

export function readPrivateIndex(libraryId) {
  return loadPrivateIndex(libraryId, { readOnly: true })
}

/**
 * Persist one library index.
 *
 * `bumpRevision: false` exists for writes that cannot change what recall would find:
 * the injector's own bookkeeping (injectCount / lastInjectAt) runs *after* every
 * successful injection, so bumping the revision there guaranteed that the next turn's
 * recall and BM25 corpus both missed. The write still happens, still notifies
 * listeners and still records the write event — only the "something a cached result
 * depends on changed" claim is withheld, because it is not true.
 */
export function savePrivateIndex(libraryId, index, { bumpRevision = true } = {}) {
  if (!isSafeId(libraryId)) throw new Error('invalid library id')
  if (!validIndex(index)) throw new Error('invalid memory index shape')
  const file = path.join(indexDir(), `${libraryId}.json`)
  const before = indexCommitListeners.size ? readPrivateIndex(libraryId) : null
  const saved = writeIndex(file, index)
  if (before) {
    try { notifyIndexCommit(libraryId, before, readPrivateIndex(libraryId)) }
    catch (error) { warn(`derived index notification failed: ${error?.code || 'RT_UPDATE_FAILED'}`) }
  }
  if (bumpRevision) bumpMemoryRevision()
  noteMemoryWrite('private', libraryId)
  for (const listener of indexWriteListeners) {
    try { listener(libraryId, saved) } catch (error) { warn(`memory sidecar update failed: ${error?.message || error}`) }
  }
}

export function loadGlobalIndex({ readOnly = false } = {}) {
  return cachedIndex(GLOBAL_INDEX(), () => {
    let raw = readJson(GLOBAL_INDEX(), null)
    if (raw !== null) raw = assertJsonShape(GLOBAL_INDEX(), raw, validIndex)
    return raw && typeof raw === 'object' ? { version: 1, entries: raw.entries || {} } : { version: 1, entries: {} }
  }, undefined, readOnly)
}

export function readGlobalIndex() {
  return loadGlobalIndex({ readOnly: true })
}

function validIndex(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && value.entries && typeof value.entries === 'object' && !Array.isArray(value.entries)
    && Object.values(value.entries).every(entry => entry && typeof entry === 'object' && !Array.isArray(entry))
}

export function saveGlobalIndex(index, { bumpRevision = true } = {}) {
  if (!validIndex(index)) throw new Error('invalid memory index shape')
  const before = indexCommitListeners.size ? readGlobalIndex() : null
  writeIndex(GLOBAL_INDEX(), index)
  if (before) {
    try { notifyIndexCommit(null, before, readGlobalIndex()) }
    catch (error) { warn(`derived index notification failed: ${error?.code || 'RT_UPDATE_FAILED'}`) }
  }
  if (bumpRevision) bumpMemoryRevision()
  noteMemoryWrite('global', null)
}

/** Counts only — no titles, no text. Cheap enough to call per folder. */
export function summarizeIndex(index) {
  const entries = Object.values(index?.entries || {})
  const live = entries.filter((e) => e && !['archived', 'suppressed', 'expired', 'pending_review', 'superseded'].includes(e.status)
    && (!e.expiresAt || Date.parse(e.expiresAt) > Date.now()))
  return {
    total: entries.length,
    active: live.length,
    pinned: live.filter((e) => e.layer === 'must_remember').length,
    marginalized: entries.filter((e) => e.marginalized === true).length,
    openLoop: live.filter((e) => e.openLoop === true).length,
    archived: entries.filter((e) => e.status === 'archived').length,
  }
}

/**
 * Read-modify-write of one library index. The mutator is synchronous, so two
 * calls can never interleave. Callers that await a backend write (MemU commit,
 * a consolidation job) must reach for this *after* the await — reading before it
 * and saving afterward leaves a lost-update window this lock closes.
 */
export function updatePrivateIndex(libraryId, mutator) {
  if (!isSafeId(libraryId)) throw new Error('invalid library id')
  return withFileLock(path.join(indexDir(), `${libraryId}.json`), () => {
    indexCache.delete(path.join(indexDir(), `${libraryId}.json`))
    const index = loadPrivateIndex(libraryId)
    const next = mutator(index) || index
    if (next?.then) throw new Error('index mutators must be synchronous')
    savePrivateIndex(libraryId, next)
    return next
  })
}

/** A synchronous single-entry transaction. Unchanged frozen bodies are shared
 *  while preparing the write; the file lock protects the complete snapshot. */
export function updatePrivateEntry(libraryId, id, mutator) {
  if (!isSafeId(libraryId)) throw new Error('invalid library id')
  return withFileLock(path.join(indexDir(), `${libraryId}.json`), () => {
    const current = readPrivateIndex(libraryId)
    if (!Object.hasOwn(current.entries, id)) throw new Error(`unknown memory: ${id}`)
    const entry = structuredClone(current.entries[id])
    const result = mutator(entry)
    if (result?.then) throw new Error('index mutators must be synchronous')
    if (result !== false) {
      // No await or external work may separate the locked read and publication.
      savePrivateIndex(libraryId, { ...current, entries: { ...current.entries, [id]: entry } })
    }
    return entry
  })
}

export function updateGlobalIndex(mutator) {
  return withFileLock(GLOBAL_INDEX(), () => {
    indexCache.delete(GLOBAL_INDEX())
    const index = loadGlobalIndex()
    const next = mutator(index) || index
    if (next?.then) throw new Error('index mutators must be synchronous')
    saveGlobalIndex(next)
    return next
  })
}

export function newMemoryId(prefix = 'mem') {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`
}

/**
 * Creates a managed backup of the local memory stores (plugin state, indexes,
 * prompts, attachments, the vector journal and every MemU database), then keeps
 * the newest BACKUP_KEEP complete ones. Retention, staging, checksums, atomic
 * publish and the shared lock all live in lib/backup.js so there is exactly one
 * place that decides what a backup is and which backup may be deleted.
 *
 * Returns the published directory: callers (engine switch, library delete,
 * scripts) treat the return value as a path.
 */
export async function backupDatabases(options = {}) {
  // Pending bookkeeping changes live in memory for up to 50ms; a backup taken
  // before a flush would silently capture the previous state.
  let report
  try {
    const { checkpointMaintenanceLedger } = await import('./maintenance-ledger.js')
    report = await createBackup({ ...options, flushState, checkpointMaintenance: checkpointMaintenanceLedger })
  } catch (error) {
    // A refusal is the safety property working, not something to swallow: a
    // database the engine could not snapshot aborts the backup, and the reason
    // has to stay visible on the same channel the panel already reads.
    lastBackupReport = {
      at: stamp(),
      action: 'create',
      status: 'failed',
      code: error?.code || null,
      error: String(error?.message || error),
      name: null,
      dir: null,
      files: 0,
      bytes: 0,
      snapshots: [],
      pruned: [],
      pruneFailed: [],
      pendingCleanup: 0,
      notice: null,
    }
    throw error
  }
  lastBackupReport = { at: stamp(), action: 'create', ...report }
  return report.dir
}

/** What the last backup/restore/prune did, so the outcome stays observable. */
export function lastBackupReportView() {
  return lastBackupReport ? { ...lastBackupReport } : null
}

/** Newest first, including entries that failed to complete (reported, never deleted). */
export function listBackups() {
  return listBackupEntries()
}

/** Removes one backup directory. The name is validated, never used as a path. */
export function deleteBackup(name) {
  const result = deleteBackupEntry(name)
  lastBackupReport = { at: stamp(), action: 'delete', ...result }
  return { deleted: result.deleted, status: result.status }
}

/**
 * Puts a backup back. The target is leased and its whole inventory is verified
 * before anything is written; the live root is saved as a safety backup next;
 * only then are files replaced. Failure leaves a recovery path: the safety
 * backup holds the state that was replaced and retention may not delete it.
 * A backup that predates the vector journal also retires the stale live
 * vector-active pointer, so recall falls back to text instead of querying
 * databases that no longer match the restored index.
 */
export async function restoreBackup(name, { beforeRestore = null, keep = undefined } = {}) {
  const result = await restoreFromBackup(name, { beforeRestore, flushState, clearCaches, keep })
  lastBackupReport = { at: stamp(), action: 'restore', ...result }
  return result
}

/** Drops the in-memory mirrors so the next read comes from disk. */
export function clearCaches() {
  cache = null
  dirty = false
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null }
  indexCache.clear()
  // A restore or an external edit replaced the files under us; the sidebar must
  // not keep painting what it read before.
  bumpMemoryRevision()
  noteMemoryWrite('restore', null)
}

/**
 * Explicit session-binding cleanup. Idle time is not an automatic deletion trigger;
 * this is a dry-run-first maintenance call. A binding with no parseable lastTurnAt
 * is never a candidate.
 */
/**
 * Session-binding garbage collection.
 *
 * This deletes bindings, which is not recoverable. Three guards, because the old
 * version had none and a `--days 0` invocation wiped every binding in the store:
 *
 *   · `olderThanDays` must be strictly positive. Zero/negative is a mistake, not a
 *     "clean everything" request, so it throws instead of quietly becoming one.
 *   · `isBusy(sessionId)` lets the caller veto a candidate: a session with a live
 *     consolidation lease is in the middle of writing, and lastTurnAt is not the only
 *     clock that matters.
 *   · the apply pass re-reads each candidate inside `updateState`. A dry-run and an
 *     apply are two separate loads, and a conversation that woke up in between must
 *     not be deleted on the strength of the earlier snapshot.
 */
export function pruneSessionBindings({ olderThanDays = 30, dryRun = true, now = Date.now(), isBusy = null } = {}) {
  const days = Number(olderThanDays)
  if (!Number.isFinite(days) || days <= 0) throw new Error('olderThanDays must be a positive number of days')
  const cutoff = Number(now) - days * 86_400_000
  const state = loadState()
  const candidates = []
  const skipped = []
  for (const [sessionId, binding] of Object.entries(state.sessions || {})) {
    const at = Date.parse(String(binding?.lastTurnAt || ''))
    if (!Number.isFinite(at) || at >= cutoff) continue
    if (typeof isBusy === 'function') {
      let busy = false
      try { busy = isBusy(sessionId) === true } catch (error) {
        // An unreadable lease file is not permission to delete: treat it as busy.
        busy = true
        warn(`prune-session-bindings: liveness check failed for ${sessionId} (${error?.message || error}); kept`)
      }
      if (busy) {
        skipped.push({ sessionId, reason: 'a consolidation lease is still live' })
        continue
      }
    }
    candidates.push({ sessionId, lastTurnAt: binding.lastTurnAt, libraryId: binding.libraryId || null })
  }
  const base = {
    dryRun: dryRun !== false,
    olderThanDays: days,
    cutoff: new Date(cutoff).toISOString(),
    candidates,
    skipped,
  }
  if (dryRun !== false || candidates.length === 0) return { ...base, removed: [] }
  const removed = []
  const revalidated = []
  updateState((next) => {
    for (const item of candidates) {
      const current = next.sessions?.[item.sessionId]
      if (!current) continue
      const at = Date.parse(String(current.lastTurnAt || ''))
      // Same predicate as the candidate pass, on the fresh copy: `at < cutoff` alone
      // would still delete a binding that just came back with a stale lastTurnAt.
      if (!Number.isFinite(at) || at >= cutoff) { revalidated.push(item.sessionId); continue }
      if (typeof isBusy === 'function') {
        let busy = false
        try { busy = isBusy(item.sessionId) === true } catch (error) {
          busy = true
          warn(`prune-session-bindings: apply liveness check failed for ${item.sessionId} (${error?.message || error}); kept`)
        }
        if (busy) { revalidated.push(item.sessionId); continue }
      }
      delete next.sessions[item.sessionId]
      removed.push(item.sessionId)
    }
    return next
  })
  return { ...base, removed, revalidated }
}
