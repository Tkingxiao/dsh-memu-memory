import crypto from 'node:crypto'
import { createSessionBindingStore, effectiveDomainOf } from './session-binding-store.js'

function ownGet(object, key) {
  return object && key != null && Object.hasOwn(object, key) ? object[key] : undefined
}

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

const PENDING_INJECTION_MAX = 8
// 凭据只为「这一轮内的跨进程补认」服务：崩溃错过 turn/end 时它可能残留，
// 同内容重投（锚点文本高度重复）会认领到最旧那条、把 turn 归属记错。
// 读取时按 30 分钟 TTL 过滤并取最新匹配；写入时顺手清扫过期项。
const PENDING_INJECTION_TTL_MS = 30 * 60 * 1000

const OPEN_LOOP_REMIND_PRUNE_MS = 90 * 86_400_000

export function createSessionStateStore({
  loadState,
  saveState,
  updateState,
  flushState = () => {},
  pendingCacheExternallyChanged = () => false,
  isReadFailureFallback = () => false,
  updateMergedLocked,
  sessionBindingStore = null,
  stamp,
  warn = () => {},
  memoryRefKey,
  scopeGenerationOf,
  normalizeCwd,
  policyFor,
  libraryAccessible,
  detectDomain,
  messageChannelOf,
  restoreLibrary,
  adoptDefaultLibrary,
  ensureLibraryForCwd,
  normalizeMemoryContext,
  normalizeEmotion,
  derivedValence,
  baseArousal,
  localCalendarDay,
  randomUUID = () => crypto.randomUUID(),
  sessionHash = sessionId => crypto.createHash('sha256').update(String(sessionId)).digest('hex'),
} = {}) {
  const required = {
    loadState, saveState, updateState, updateMergedLocked, stamp, memoryRefKey, scopeGenerationOf,
    normalizeCwd, policyFor, libraryAccessible, detectDomain, messageChannelOf, restoreLibrary,
    adoptDefaultLibrary, ensureLibraryForCwd, normalizeMemoryContext, normalizeEmotion,
    derivedValence, localCalendarDay,
  }
  for (const [name, value] of Object.entries(required)) {
    if (typeof value !== 'function') throw new TypeError(`session state store requires ${name}`)
  }
  if (typeof flushState !== 'function' || typeof pendingCacheExternallyChanged !== 'function'
    || typeof isReadFailureFallback !== 'function' || typeof warn !== 'function'
    || typeof randomUUID !== 'function' || typeof sessionHash !== 'function') {
    throw new TypeError('session state store dependencies must be functions')
  }
  if (!Number.isFinite(baseArousal) || baseArousal < 0 || baseArousal > 1) {
    throw new TypeError('session state store requires baseArousal between 0 and 1')
  }

  const bindings = sessionBindingStore || createSessionBindingStore({ loadState, updateState, randomUUID })
  if (!bindings || ['getSessionBinding', 'setSessionBinding', 'deleteSessionBinding', 'listSessionBindings']
    .some(name => typeof bindings[name] !== 'function')) {
    throw new TypeError('session state store requires a complete sessionBindingStore')
  }

  function getSessionBinding(sessionId) {
    return bindings.getSessionBinding(sessionId)
  }

  function setSessionBinding(sessionId, patch) {
    return bindings.setSessionBinding(sessionId, patch)
  }

  function deleteSessionBinding(sessionId) {
    return bindings.deleteSessionBinding(sessionId)
  }

  function listSessionBindings() {
    return bindings.listSessionBindings()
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
    const key = sessionHash(sessionId)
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
    if (pendingCacheExternallyChanged()) {
      flushState()
      return loadState()
    }
    return state
  }

  function sessionMemoryRefAt(sessionId, number) {
    if (!sessionId || !Number.isSafeInteger(number) || number < 1) return null
    const table = refTable(currentRefState(), sessionId)?.table
    return table?.slots[number - table.offset - 1] ?? null
  }

  function registerSessionMemoryRefs(sessionId, refs) {
    if (!sessionId || !refs?.length) return []
    const snapshot = currentRefState()
    const binding = snapshot.sessions[sessionId]
    if (!binding || isReadFailureFallback()) return []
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
    return updateMergedLocked((state) => {
      const current = state.sessions[sessionId]
      if (!current || current.mediaIncarnation !== binding.mediaIncarnation || refScope(current) !== refScope(binding)) {
        throw new Error('session changed during memory reference assignment')
      }
      const { key, table } = refTable(state, sessionId)
      const assigned = assign(table, true)
      current.shortMemoryRefs = table
      state.shortMemoryHighWater ??= {}
      state.shortMemoryHighWater[key] = table.offset + table.slots.length
      return assigned
    }, { readFailureMessage: 'cannot read state to reserve memory references' })
  }

  function ensureSession(sessionId, { cwd, agentPreset, messageSource, libraryId = null, createLibrary = true } = {}) {
    if (!sessionId) throw new Error('ensureSession requires a sessionId')
    const initial = loadState()
    const previous = initial.sessions[sessionId]
    const domainBefore = effectiveDomainOf(previous)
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
    // Automatic channel detection updates the cached binding without setSessionBinding.
    if (previous?.mood && effectiveDomainOf(previous) !== domainBefore) previous.mood = null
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
    if (binding.mood && effectiveDomainOf(binding) !== domainBefore) binding.mood = null
    state.sessions[sessionId] = binding
    saveState(state)
    return binding
  }

  // Only typed, host-admitted records prove content identity. Legacy bare ids do not.
  function recentMemoryRefs(binding, memoryClock, dedupeTurns) {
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
  function markInjectedRefs(sessionId, refs, memoryClock, options = {}) {
    if (!sessionId || typeof options.messageId !== 'string' || !Number.isFinite(Number(memoryClock))) return null
    let committed = null
    updateState(state => {
      const binding = state.sessions[sessionId]
      if (!binding) return state
      const records = binding.acceptedMemoryMessages || []
      if (records.some(record => record.messageId === options.messageId)) return state
      const generation = Number(options.generation ?? binding.scopeGeneration ?? 0)
      const epoch = Number(options.epoch ?? binding.injectionEpoch ?? 0)
      const generationDriftAllowed = options.admittedToTranscript === true
      if ((!generationDriftAllowed && generation !== Number(binding.scopeGeneration || 0))
        || epoch !== Number(binding.injectionEpoch || 0)) return state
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
  function pendingInjectionFresh(item, now = Date.now()) {
    const at = Date.parse(item?.at || '')
    return Number.isFinite(at) && now - at < PENDING_INJECTION_TTL_MS
  }

  function rememberPendingInjection(sessionId, record = {}) {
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

  function findPendingInjection(sessionId, digest, messageId = null) {
    if (!sessionId || !digest) return null
    const rows = (getSessionBinding(sessionId)?.pendingInjections || [])
      .filter(item => item?.digest === digest && pendingInjectionFresh(item)
        && (!item.actions?.media?.occurrenceIds?.length || item.messageId === messageId))
    return rows[rows.length - 1] || null
  }

  function forgetPendingInjection(sessionId, messageId) {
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

  function markInjected(sessionId, ids, turn) {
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
      const owner = `legacy:${randomUUID()}`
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
   * indistinguishable from "nothing was relevant".
   */
  function setRecallError(sessionId, message) {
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

  function setInboundError(sessionId, message) {
    if (!sessionId) return
    const next = message ? String(message).slice(0, 500) : null
    return updateState((state) => {
      const binding = ownGet(state.sessions, sessionId)
      if (!binding) return state
      if (next === null) {
        if (binding.lastInboundError) {
          delete binding.lastInboundError
          delete binding.lastInboundErrorAt
        }
        return state
      }
      if (binding.lastInboundError !== next) {
        binding.lastInboundError = next
        binding.lastInboundErrorAt = stamp()
      }
      return state
    })
  }

  function releaseInjected(sessionId) {
    return updateState((state) => {
      const binding = state.sessions[sessionId]
      if (binding) {
        binding.injectedIds = []
        binding.injectedAt = {}
        binding.injectionEpoch = Number(binding.injectionEpoch || 0) + 1
      }
      return state
    })
  }

  function markReinjectPending(sessionId) {
    const binding = getSessionBinding(sessionId)
    return setSessionBinding(sessionId, { reinjectPending: true, injectionEpoch: Number(binding?.injectionEpoch || 0) + 1 })
  }

  function clearReinjectPending(sessionId) {
    return setSessionBinding(sessionId, { reinjectPending: false })
  }

  function getActiveCue(sessionId) {
    const binding = getSessionBinding(sessionId)
    const cue = binding?.activeCue
    if (!cue || typeof cue.id !== 'string') return null
    const at = Date.parse(cue.createdAt || '') || 0
    if (!at || Date.now() - at > 30 * 60 * 1000) return null
    return cue
  }

  function armCue(sessionId, cue) {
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

  function consumeCue(sessionId, cueId) {
    const binding = getSessionBinding(sessionId)
    if (!binding?.activeCue || binding.activeCue.id !== cueId) return false
    setSessionBinding(sessionId, { activeCue: null })
    return true
  }

  // The session's running mood is a retrieval lens on the binding, not a fact about
  // the user: it must never be recalled as a stored memory.
  function setSessionMood(sessionId, mood) {
    // 给了 emotion 就以四轴为准，valence 只是投影；只有 valence 的旧形状原样存，不反推四轴。
    const emotion = normalizeEmotion(mood?.emotion ?? null)
    const bounded = (raw, min, max, fallback = 0) => Number.isFinite(raw) ? Math.max(min, Math.min(max, raw)) : fallback
    return setSessionBinding(sessionId, { mood: {
      valence: emotion ? derivedValence(emotion) : bounded(mood?.valence, -1, 1),
      emotion, arousal: bounded(mood?.arousal, 0, 1, baseArousal), dominance: bounded(mood?.dominance, -1, 1), at: Date.now(),
    } })
  }

  function getSessionMood(sessionId) {
    return getSessionBinding(sessionId)?.mood || null
  }

  function setLastSleepAt(sessionId, at) {
    return setSessionBinding(sessionId, { lastSleepAt: at || stamp() })
  }

  function getLastSleepAt(sessionId) {
    return getSessionBinding(sessionId)?.lastSleepAt || null
  }

  // Consolidation forks created by older builds may have lost the explicit flag
  // while retaining the owner link. They are still internal workers, never user
  // conversations: background review passes must not wake them or a missing
  // child transcript will pin the retry queue forever.
  function isInternalSessionBinding(binding, sessionId = '') {
    const id = String(binding?.sessionId || sessionId || '')
    return binding?.consolidationFork === true || Boolean(binding?.memoryOwnerSessionId)
      || id.startsWith('memu-consolidate-') || id.startsWith('memu-maintenance-')
  }

  // The idle clock that sleep consolidation measures against: the last turn the
  // plugin actually saw for this session.
  function touchSession(sessionId) {
    return setSessionBinding(sessionId, { lastTurnAt: stamp() })
  }

  // An anniversary fires once per calendar day per memory, otherwise every turn of
  // the day would reopen the same feeling.
  function wasAnniversaryShown(sessionId, memoryId, dayKey) {
    const shown = getSessionBinding(sessionId)?.anniversariesShown
    return Boolean(shown && shown[memoryId] === dayKey)
  }

  function markAnniversaryShown(sessionId, memoryId, dayKey) {
    const binding = getSessionBinding(sessionId)
    const shown = { ...(binding?.anniversariesShown || {}) }
    // Keep only the current day's keys so the map cannot grow without bound.
    const fresh = Object.fromEntries(Object.entries(shown).filter(([, v]) => v === dayKey))
    fresh[memoryId] = dayKey
    return setSessionBinding(sessionId, { anniversariesShown: fresh,
      injectionOwners: { ...(binding?.injectionOwners || {}), [`anniversary:${memoryId}`]: `legacy:${randomUUID()}` } })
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
  function wasOpenLoopRemindedToday(sessionId, memoryId, now = new Date()) {
    if (!sessionId || !memoryId) return false
    const iso = getSessionBinding(sessionId)?.openLoopRemindedAt?.[memoryId]
    const at = Date.parse(String(iso || ''))
    if (!Number.isFinite(at)) return false
    return localDayKeyOf(at) === localDayKeyOf(now)
  }

  function markOpenLoopReminded(sessionId, memoryId, at = new Date()) {
    if (!sessionId || !memoryId) return null
    // No binding means no conversation to remind; creating a stub from here would
    // write half a session into state.json.
    if (!getSessionBinding(sessionId)) return null
    const when = at instanceof Date ? at : new Date(at)
    const reminded = prunedOpenLoopReminded(sessionId, when)
    reminded[memoryId] = when.toISOString()
    return setSessionBinding(sessionId, { openLoopRemindedAt: reminded,
      injectionOwners: { ...(getSessionBinding(sessionId)?.injectionOwners || {}), [`nudge:${memoryId}`]: `legacy:${randomUUID()}` } })
  }

  /**
   * 记下"这一回合投放了哪些一次性内容"，供宿主把整轮回滚时撤销记账（§3.24）。
   * 同一个 hostTurn 多次调用会把 ids 并起来：一步里可能同时投了锚点、纪念日与 nudge。
   */
  function recordInjectionRollback(sessionId, { hostTurn, ids = [], guideKey = null, nudgeIds = [], anniversaryIds = [] } = {}) {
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
  function rollbackInjectionForTurn(sessionId, hostTurn, { messageIds = [], epoch = null } = {}) {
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
  function revokeAcceptedInjections(sessionId, messageIds, { guideLost = false, anchorLost = false } = {}) {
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
          binding.injectionOwners = { ...(binding.injectionOwners || {}), anchorPushed: `legacy:${randomUUID()}` }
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
  function consumeInjectionRollback(sessionId, hostTurn) {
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
  function pruneSessionBindings({ olderThanDays = 30, dryRun = true, now = Date.now(), isBusy = null } = {}) {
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

  return {
    getSessionBinding,
    setSessionBinding,
    deleteSessionBinding,
    listSessionBindings,
    sessionMemoryRefAt,
    registerSessionMemoryRefs,
    ensureSession,
    recentMemoryRefs,
    markInjectedRefs,
    rememberPendingInjection,
    findPendingInjection,
    forgetPendingInjection,
    markInjected,
    setRecallError,
    setInboundError,
    releaseInjected,
    markReinjectPending,
    clearReinjectPending,
    getActiveCue,
    armCue,
    consumeCue,
    setSessionMood,
    getSessionMood,
    setLastSleepAt,
    getLastSleepAt,
    isInternalSessionBinding,
    touchSession,
    wasAnniversaryShown,
    markAnniversaryShown,
    wasOpenLoopRemindedToday,
    markOpenLoopReminded,
    recordInjectionRollback,
    rollbackInjectionForTurn,
    revokeAcceptedInjections,
    consumeInjectionRollback,
    pruneSessionBindings,
  }
}
