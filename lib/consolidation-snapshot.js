import crypto from 'node:crypto'
import { stamp } from './paths.js'
import { recordDiagnostic } from './diagnostics.js'
import { noteHostSurface } from './host-surface.js'
import { integrationEvents } from './integration-evidence.js'

// Capture session history through public APIs as a fixed, identifiable snapshot.
// observeSession(id, { projectionMode: 'none' }) returns a lease whose event
// sequence fixes the cutoff; later events are excluded. readSession(id) returns a
// replay-validated log, including interrupted-turn closures, but provides no lease.
// Do not use deprecated Session.snapshotEvents(); without a lease, rely only on the
// guarantees of the validated log.
export const CONSOLIDATION_SNAPSHOT_VERSION = 1

/** Read the observation's fixed cut while its lease is still held. */
export async function readObservationEvents(observation) {
  let events
  if (typeof observation?.data?.readEvents === 'function') {
    const cursor = observation.cursor
    if (!Number.isSafeInteger(cursor) || cursor < -1) throw new Error('session observation has no valid cursor')
    events = await observation.data.readEvents(0, cursor + 1)
  } else {
    // Retained for supported hosts whose observations expose only events.
    events = observation?.events
  }
  if (!Array.isArray(events)) throw new Error('session observation returned no events array')
  return [...events]
}

const TURN_END = 'turn/end'
const STEP_START = 'step/start'
const STEP_END = 'step/end'
const TOOL_CALL = 'tool/call'
const TOOL_RESULT = 'tool/result'
const ASSISTANT_MESSAGE = 'assistant/message'

export function eventSeq(event) {
  const seq = Number(event?.seq)
  return Number.isSafeInteger(seq) && seq >= 0 ? seq : null
}

// Tool calls and results are persisted separately: a tool-call block is followed
// by tool/call and tool/result events linked by message.toolCallId/source.callId.
// Older records may use message.callId. Require turn/end as well: an interrupted
// turn may contain a call with no result, which must not be treated as evidence.
export function toolPairing(events) {
  const calls = new Map()
  const results = new Set()
  for (const event of events || []) {
    const seq = eventSeq(event)
    if (seq === null) continue
    if (event?.type === TOOL_CALL) {
      const id = event?.data?.callId
      if (typeof id === 'string' && id && !calls.has(id)) calls.set(id, seq)
    }
    if (event?.type === TOOL_RESULT) {
      const message = event?.data?.message
      const id = [message?.callId, message?.toolCallId, message?.source?.callId]
        .find((value) => typeof value === 'string' && value)
      if (id) results.add(id)
      continue
    }
    if (event?.type === ASSISTANT_MESSAGE) {
      const blocks = event?.data?.message?.content
      if (!Array.isArray(blocks)) continue
      for (const block of blocks) {
        if (block?.type !== 'tool-call') continue
        const id = block?.id
        if (typeof id === 'string' && id && !calls.has(id)) calls.set(id, seq)
      }
    }
  }
  const unpaired = [...calls.entries()]
    .filter(([id]) => !results.has(id))
    .map(([id, seq]) => ({ id, seq }))
    .sort((a, b) => a.seq - b.seq)
  return {
    calls: calls.size,
    results: results.size,
    unpaired,
    firstUnpairedSeq: unpaired.length > 0 ? unpaired[0].seq : null,
  }
}

export function lastClosedTurnSeq(events) {
  let closed = null
  for (const event of events || []) {
    if (event?.type !== TURN_END) continue
    const seq = eventSeq(event)
    if (seq !== null) closed = seq
  }
  return closed
}

// 尾部半步：最后一条 step/start 后面没有 step/end。turn/end 之后不会出现，
// 但已验证日志以外的来源（例如宿主将来换实现）不能想当然，所以显式检查。
function openStepSeq(window) {
  let open = null
  for (const event of window || []) {
    const seq = eventSeq(event)
    if (seq === null) continue
    if (event?.type === STEP_START) open = seq
    else if (event?.type === STEP_END && open !== null && seq > open) open = null
  }
  return open
}

/**
 * 从一段事件里切出可以安全喂给 worker 的前缀。
 *
 * requireClosedTurn=true（live 租约）：只到最后一个 turn/end 为止，否则 deferred。
 * requireClosedTurn=false（宿主回放校验过的日志）：整段可用，但仍然剥掉尾部未配对的
 * 工具调用和未闭合的步骤——这两件事在已校验日志里本不该出现，出现了就说明来源不可信。
 */
export function safePrefix(events, { requireClosedTurn = false } = {}) {
  const all = (Array.isArray(events) ? events : []).filter((event) => eventSeq(event) !== null)
  if (all.length === 0) return { ok: false, reasonCode: 'no-events', dropped: 0 }
  let window = all
  if (requireClosedTurn) {
    const closed = lastClosedTurnSeq(all)
    if (closed === null) return { ok: false, reasonCode: 'no-closed-turn', dropped: all.length }
    window = all.filter((event) => eventSeq(event) <= closed)
  }
  const pairing = toolPairing(window)
  if (pairing.firstUnpairedSeq !== null) {
    window = window.filter((event) => eventSeq(event) < pairing.firstUnpairedSeq)
    if (window.length === 0) return { ok: false, reasonCode: 'unpaired-tool-call', dropped: all.length }
    if (requireClosedTurn) {
      const closed = lastClosedTurnSeq(window)
      if (closed === null) return { ok: false, reasonCode: 'no-closed-turn', dropped: all.length }
      window = window.filter((event) => eventSeq(event) <= closed)
    }
  }
  const openStep = openStepSeq(window)
  if (openStep !== null) {
    const trimmed = window.filter((event) => eventSeq(event) < openStep)
    if (trimmed.length === 0) return { ok: false, reasonCode: 'half-step', dropped: all.length }
    if (requireClosedTurn) {
      const closed = lastClosedTurnSeq(trimmed)
      if (closed === null) return { ok: false, reasonCode: 'half-step', dropped: all.length }
      window = trimmed.filter((event) => eventSeq(event) <= closed)
    } else window = trimmed
  }
  // 砍掉半步之后再剥掉尾部的 turn/start：一个开了头但一条 step 都没有的回合同样是半份。
  while (window.length > 0 && window[window.length - 1]?.type === 'turn/start') window = window.slice(0, -1)
  if (window.length === 0) return { ok: false, reasonCode: 'no-closed-turn', dropped: all.length }
  const fromSeq = eventSeq(window[0])
  const throughSeq = eventSeq(window[window.length - 1])
  return {
    ok: true,
    events: window,
    fromSeq,
    throughSeq,
    eventCount: window.length,
    dropped: all.length - window.length,
    pairing: { calls: pairing.calls, results: pairing.results, unpaired: pairing.unpaired.length },
  }
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map((item) => canonicalJson(item)).join(',') + ']'
  return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}'
}

/** Content-addressed fixed snapshot; only the digest is persisted, never its body. */
export function snapshotHash(events, fromSeq, throughSeq) {
  const hash = crypto.createHash('sha256').update(canonicalJson({ fromSeq, throughSeq }))
  // Stream events rather than stringify a second complete transcript in memory.
  for (const event of events || []) {
    const seq = eventSeq(event)
    if (seq === null || seq < Number(fromSeq) || seq > Number(throughSeq)) continue
    hash.update('\n').update(canonicalJson(event))
  }
  return hash.digest('hex')
}

// Recover external appends when the live session view trails the persistent log.
// observeSession and readSession prefer a live object, which grows only through the
// host event stream. If another process or import path appends to the log, that view
// can remain on an older prefix. Use the cold-read result only when it is ahead; keep
// the live view otherwise, including events not yet persisted.
const COLD_PROBE_TTL_MS = 60_000
const COLD_PROBE_CACHE_LIMIT = 64
const probesByPersistence = new WeakMap()

function coldProbesFor(persistence) {
  // Cordis may return a fresh proxy on every ctx.get(). The public service identity
  // is a unique symbol shared by those proxies and changes on service replacement.
  const identity = persistence.identity
  const key = typeof identity === 'symbol' && Symbol.keyFor(identity) === undefined ? identity : persistence
  let probes = probesByPersistence.get(key)
  if (!probes) {
    probes = new Map()
    probesByPersistence.set(key, probes)
  }
  return probes
}

function sameSessionHeader(a, b) {
  return a.id === b.id && a.createdAt === b.createdAt && a.cwd === b.cwd
    && a.parentSession === b.parentSession && a.isSeeded === b.isSeeded
    && (a.delegationDepth ?? 0) === (b.delegationDepth ?? 0)
}

// A cold reader may balance an interrupted turn with in-memory events. These
// have real-looking seq values but cannot establish progress in the stored log.
function storedPrefix(events, count) {
  if (count === undefined || count === events.length) return events
  if (!Number.isSafeInteger(count) || count < 0 || count > events.length) return null
  return events.slice(0, count)
}

function lastSeqOf(events) {
  const list = Array.isArray(events) ? events : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const seq = Number(list[i]?.seq)
    if (Number.isSafeInteger(seq)) return seq
  }
  return -1
}

function rememberColdProbe(probes, header, liveLast) {
  const { id, createdAt, cwd, parentSession, isSeeded, delegationDepth } = header
  probes.set(id, { header: { id, createdAt, cwd, parentSession, isSeeded, delegationDepth }, liveLast, at: Date.now() })
  if (probes.size > COLD_PROBE_CACHE_LIMIT) probes.delete(probes.keys().next().value)
}

// Discover cold-log support by capability, not by host version. When the optional
// readColdSessionLog export is unavailable, keep the existing snapshot path and
// report the degraded condition so a lagging live view cannot silently omit events.
const COLD_LOG_MODULES = ['@deepseek-ai/dsh-session-query', '@deepseek-ai/dsh-session']
let coldLogGapNoted = false

function noteColdLogGap(detail) {
  if (coldLogGapNoted) return
  coldLogGapNoted = true
  try {
    recordDiagnostic({
      level: 'warn', scope: 'storage', code: 'COLD_LOG_READER_UNAVAILABLE', alert: false,
      message: '会话冷读不可用：没有可用的 readColdSessionLog，整理快照只取活视图',
      hint: '宿主升级后可能移除了 @deepseek-ai/dsh-session-query。此时外部追加的历史不会被整理看到（可能漏掉尾部），但不会写坏数据。',
      detail,
    })
  } catch {}
}

async function defaultLoadColdLogModule() {
  const tried = []
  for (const spec of COLD_LOG_MODULES) {
    try {
      const mod = await import(spec)
      if (typeof mod?.readColdSessionLog === 'function') {
        // Record which optional module supplied the cold-log capability.
        noteHostSurface('coldLog', COLD_LOG_MODULES.indexOf(spec) === 0 ? 'session-query' : 'session')
        return mod
      }
      tried.push(spec + ': no readColdSessionLog')
    } catch (error) { tried.push(spec + ': ' + (error?.code || error?.message || 'import failed')) }
  }
  noteHostSurface('coldLog', 'none')
  noteColdLogGap({ modules: tried })
  return {}
}

/**
 * 同一会话的持久日志领先时，返回实际存储的前缀，排除内存中补齐的事件。
 *
 * 只在活视图路径调用。冷读模块（readColdSessionLog）来自宿主公开导出；拿不到持久
 * 化服务或模块时静默降级，绝不影响现有快照路径。短 TTL 缓存避免正常长会话每窗
 * 都做一次整份冷读。只在同一存储、同一会话头和活视图进度下复用 60 秒内的未领先结果。
 */
export async function reconcilePersistedAhead({
  persistence = null, sessionId = null, liveEvents = [], liveHeader = null,
  signal, loadModule = defaultLoadColdLogModule,
} = {}) {
  if (!persistence || typeof persistence.open !== 'function' || !sessionId || liveHeader?.id !== sessionId) return null
  const liveLast = lastSeqOf(liveEvents)
  const probes = coldProbesFor(persistence)
  const cached = probes.get(sessionId)
  if (cached && cached.liveLast === liveLast && sameSessionHeader(cached.header, liveHeader)
    && Date.now() - cached.at < COLD_PROBE_TTL_MS) return null
  probes.delete(sessionId)
  let mod = null
  try { mod = await loadModule() } catch { return null }
  if (typeof mod?.readColdSessionLog !== 'function') return null
  let log = null
  try { log = await mod.readColdSessionLog(persistence, sessionId, signal) } catch { return null }
  if (!Array.isArray(log?.events) || log.header?.id !== sessionId) return null
  try {
    if (typeof mod.assertSessionHeadersCompatible === 'function') {
      mod.assertSessionHeadersCompatible(liveHeader, log.header)
    } else if (!sameSessionHeader(liveHeader, log.header)) return null
  } catch { return null }
  const events = storedPrefix(log.events, log.persistedEventCount)
  if (!events) return null
  const coldLast = lastSeqOf(events)
  if (coldLast <= liveLast) {
    rememberColdProbe(probes, liveHeader, liveLast)
    return null
  }
  return {
    source: 'persisted-ahead',
    events,
    requireClosedTurn: events.length < log.events.length,
    header: log.header,
    inheritedEventCount: log.inheritedEventCount,
    cursor: coldLast,
  }
}

function unavailable(reasonCode, message) {
  return { ok: false, code: 'unavailable', reasonCode, retryable: false, error: message }
}

function deferred(reasonCode, message, detail) {
  return { ok: false, code: 'deferred', reasonCode, retryable: true, error: message, ...(detail || {}) }
}

function failed(reasonCode, error) {
  return { ok: false, code: 'failed', reasonCode, retryable: true, error: String(error?.message || error) }
}

/**
 * Returns the preset active in the session, not only the value recorded at creation.
 * `header.agentPreset` is immutable creation metadata; later changes are recorded by
 * `agent-preset/selected` events. Apply the same projection as the host session
 * registry: initialize from the header and let the last selection event override it.
 * Consolidation must use this projection so it reflects the active session preset.
 */
export function effectiveAgentPreset(header, events = []) {
  let preset = typeof header?.agentPreset === 'string' ? header.agentPreset : null
  for (const event of events || []) {
    if (event?.type !== 'agent-preset/selected') continue
    const value = event?.data?.agentPreset
    preset = typeof value === 'string' && value.trim() ? value : null
  }
  return preset
}

function buildSnapshot({ sessionId, source, events, header, inheritedEventCount, cursor, safe }) {
  const inherited = typeof inheritedEventCount === 'number' && Number.isSafeInteger(inheritedEventCount) && inheritedEventCount >= 0
    ? inheritedEventCount : null
  const snapshotCursor = typeof cursor === 'number' && Number.isSafeInteger(cursor) ? cursor : null
  const snapshot = {
    version: CONSOLIDATION_SNAPSHOT_VERSION,
    sessionId,
    source,
    fromSeq: safe.fromSeq,
    throughSeq: safe.throughSeq,
    eventCount: safe.eventCount,
    droppedEvents: safe.dropped,
    inheritedEventCount: inherited,
    cursor: snapshotCursor,
    cwd: typeof header?.cwd === 'string' ? header.cwd : null,
    // `agentPreset` = 实际在跑的（投影口径）；`createdWithPreset` = header 里那个创建事实。
    // Configuration uses the full read log; evidence and its hash stay at the safe cut.
    agentPreset: effectiveAgentPreset(header, events),
    createdWithPreset: typeof header?.agentPreset === 'string' ? header.agentPreset : null,
    hash: snapshotHash(safe.events, safe.fromSeq, safe.throughSeq),
    capturedAt: stamp(),
  }
  return snapshot
}

/**
 * 抓一份固定快照。返回 { ok:true, snapshot, events, header } 或一个显式失败：
 *   code: 'unavailable' —— 宿主没有这个能力（不要声称成功）
 *   code: 'deferred'    —— 现在拿不到安全前缀（回合未闭合/半步），下次再试
 *   code: 'failed'      —— 读失败，可重试
 */
export async function captureSessionSnapshot(ctx, sessionId, { signal, loadColdLogModule } = {}) {
  if (!sessionId) return unavailable('no-session-id', 'a snapshot needs a session id')
  let sessionQuery = null
  try { sessionQuery = ctx?.get?.('sessionQuery') || null } catch { sessionQuery = null }
  if (!sessionQuery) return unavailable('no-session-query', 'the host exposes no sessionQuery service; a safe snapshot cannot be taken')
  const persistence = (() => { try { return ctx?.get?.('sessionPersistence') || null } catch { return null } })()
  const persistedAhead = (events, header) => reconcilePersistedAhead({
    persistence, sessionId, liveEvents: events, liveHeader: header, signal,
    ...(loadColdLogModule ? { loadModule: loadColdLogModule } : {}),
  })

  if (typeof sessionQuery.observeSession === 'function') {
    let lease = null
    let events = null
    let source = 'lease-live'
    let requireClosedTurn = true
    let header = {}
    let cursor = null
    let inheritedEventCount = null
    try {
      lease = await sessionQuery.observeSession(sessionId, { projectionMode: 'none', ...(signal ? { signal } : {}) })
      events = await readObservationEvents(lease)
      source = lease?.source === 'prepared' ? 'lease-prepared' : 'lease-live'
      header = lease?.header || {}
      cursor = lease?.cursor
      inheritedEventCount = lease?.inheritedEventCount
      if (source === 'lease-prepared') {
        const stored = storedPrefix(events, lease.persistedEventCount)
        if (!stored) return failed('observe-failed', 'invalid persisted event count')
        requireClosedTurn = stored.length < events.length
        events = stored
        if (requireClosedTurn) cursor = lastSeqOf(events)
      }
    } catch (error) {
      return failed('observe-failed', error)
    } finally {
      // 租约必须还回去，否则 prepared 条目会一直被 refs 钉在缓存里。
      try { lease?.[Symbol.dispose]?.(lease) } catch {}
    }
    // The live view may be cached while the persistent log has received external appends.
    // 只在持久日志确实更靠后时切换，正常活会话不受影响。
    if (source === 'lease-live') {
      const ahead = await persistedAhead(events, header)
      if (ahead) {
        events = ahead.events
        header = ahead.header
        cursor = ahead.cursor
        inheritedEventCount = ahead.inheritedEventCount
        source = ahead.source
        requireClosedTurn = ahead.requireClosedTurn
      }
    }
    const safe = safePrefix(events, { requireClosedTurn })
    if (!safe.ok) {
      return deferred(safe.reasonCode, safe.reasonCode === 'no-closed-turn'
        ? 'the live session has an open turn; a consolidation snapshot needs a closed turn boundary'
        : 'the transcript is not complete enough to snapshot (' + safe.reasonCode + ')',
        { observedEvents: events.length })
    }
    return {
      ok: true,
      events: integrationEvents(sessionId, safe.events),
      header,
      agentPreset: effectiveAgentPreset(header, events),
      snapshot: buildSnapshot({ sessionId, source, events, header, inheritedEventCount, cursor, safe }),
    }
  }

  if (typeof sessionQuery.readSession === 'function') {
    let snapshot = null
    try {
      snapshot = await sessionQuery.readSession(sessionId)
    } catch (error) {
      return failed('read-failed', error)
    }
    let events = Array.isArray(snapshot?.events) ? [...snapshot.events] : []
    let header = snapshot?.session || {}
    let inheritedEventCount = snapshot?.inheritedEventCount
    // readSession 也是 live-preferred；同一条外部追加恢复路径。
    const ahead = await persistedAhead(events, header)
    if (ahead) {
      events = ahead.events
      header = ahead.header
      inheritedEventCount = ahead.inheritedEventCount
    }
    const safe = safePrefix(events, { requireClosedTurn: ahead?.requireClosedTurn })
    if (!safe.ok) return deferred(safe.reasonCode, 'the stored transcript is not complete enough to snapshot (' + safe.reasonCode + ')', { observedEvents: events.length })
    return {
      ok: true,
      events: integrationEvents(sessionId, safe.events),
      header,
      agentPreset: effectiveAgentPreset(header, events),
      snapshot: buildSnapshot({
        sessionId,
        source: ahead?.source ?? 'validated-log',
        events,
        header,
        inheritedEventCount,
        cursor: ahead?.cursor ?? safe.throughSeq,
        safe,
      }),
    }
  }

  return unavailable('no-snapshot-api', 'sessionQuery exposes neither observeSession nor readSession; consolidation cannot read a safe snapshot')
}

export default { CONSOLIDATION_SNAPSHOT_VERSION, captureSessionSnapshot, reconcilePersistedAhead, safePrefix, snapshotHash, toolPairing, lastClosedTurnSeq, eventSeq }
