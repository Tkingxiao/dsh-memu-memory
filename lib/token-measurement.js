import { estTokens, cjkRatio } from './budget.js'

export const TOKEN_RATIO_BUCKETS = Object.freeze(['latin', 'mixed', 'cjk'])
export function tokenRatioBucket(text) {
  const ratio = cjkRatio(text)
  return ratio < 0.2 ? 'latin' : ratio < 0.7 ? 'mixed' : 'cjk'
}
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null
const emptyUsage = () => ({ inputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null, totalTokens: null })

/** Public assistant/message usage describes a WHOLE request, never a memory block. */
export function requestTokenUsage(event) {
  if (event?.type !== 'assistant/message' || !event.data?.usage || typeof event.data.usage !== 'object') return null
  const usage = Object.fromEntries(Object.keys(emptyUsage()).map(key => [key, count(event.data.usage[key])]))
  if (!Object.values(usage).some(value => value !== null)) return null
  // Optional cache counters stay unknown. Only an exact total-output pair or all
  // three disjoint input counters can prove aggregate prompt usage.
  const fromTotal = usage.totalTokens !== null && usage.outputTokens !== null && usage.totalTokens >= usage.outputTokens
    ? usage.totalTokens - usage.outputTokens : null
  const fromParts = [usage.inputTokens, usage.cacheReadTokens, usage.cacheWriteTokens].every(value => value !== null)
    ? usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens : null
  return { ...usage, promptTokens: fromTotal ?? fromParts, source: 'session/event.assistant/message.data.usage', attribution: 'whole-request' }
}

/** Bounded in-process reservations: no memory bodies, no tokenizer guesses. */
export function createTurnTokenLedger({ maxSessions = 128, maxTurns = 8, maxMessages = 256 } = {}) {
  const sessions = new Map()
  function entry(sessionId, turn, create = true) {
    let turns = sessions.get(sessionId)
    if (!turns && create) { turns = new Map(); sessions.set(sessionId, turns) }
    let state = turns?.get(Number(turn))
    if (!state && create) {
      state = { messages: new Map(), requests: new Map(), anonymous: new WeakSet(), lastUsage: null }
      turns.set(Number(turn), state)
      while (turns.size > maxTurns) turns.delete(turns.keys().next().value)
    }
    while (sessions.size > maxSessions) sessions.delete(sessions.keys().next().value)
    return state
  }
  const used = state => [...(state?.messages.values() || [])].reduce((sum, row) => sum + row.estimated, 0)
  function room(sessionId, turn, limit) { return Math.max(0, (Number(limit) || 0) - used(entry(sessionId, turn, false))) }
  function reserve(sessionId, turn, id, text, limit) {
    const state = entry(sessionId, turn)
    if (state.messages.has(id)) return true
    if (state.messages.size >= maxMessages) return false
    const estimated = estTokens(text)
    if (estimated > room(sessionId, turn, limit)) return false
    state.messages.set(id, { estimated, bucket: tokenRatioBucket(text), admitted: false })
    return true
  }
  function admit(sessionId, turn, id) {
    const row = entry(sessionId, turn, false)?.messages.get(id)
    if (row) row.admitted = true
  }
  function release(sessionId, turn, id) {
    const state = entry(sessionId, turn, false)
    if (!state?.messages.get(id)?.admitted) state?.messages.delete(id)
  }
  function observeUsage(sessionId, turn, event) {
    const usage = requestTokenUsage(event)
    if (!usage) return false
    const state = entry(sessionId, turn)
    const data = event.data || {}
    const requestId = typeof data.requestId === 'string' || Number.isSafeInteger(data.requestId) ? data.requestId : null
    const id = requestId !== null ? 'request:' + requestId : Number.isSafeInteger(event.seq) ? 'seq:' + event.seq
      : typeof event.id === 'string' ? 'event:' + event.id : null
    if (id ? state.requests.has(id) : state.anonymous.has(event)) return false
    if (state.requests.size >= maxMessages) return false
    if (!id) state.anonymous.add(event)
    state.requests.set(id ?? Symbol(), usage)
    state.lastUsage = usage
    return true
  }
  function snapshot(sessionId, turn, limit) {
    const state = entry(sessionId, turn, false)
    const rows = [...(state?.messages.values() || [])]
    return {
      schemaVersion: 1, turn: Number(turn), limit: Number(limit) || 0,
      estimated: used(state), remaining: room(sessionId, turn, limit), messages: rows.length,
      admittedEstimated: rows.filter(row => row.admitted).reduce((sum, row) => sum + row.estimated, 0),
      reservedEstimated: rows.filter(row => !row.admitted).reduce((sum, row) => sum + row.estimated, 0),
      estimator: 'budget.estTokens', memoryActual: null, calibration: 'unverified', calibrationFactor: null,
      reason: 'public usage is whole-request; no memory-block attribution or public tokenizer verified',
      ratioBuckets: Object.fromEntries(TOKEN_RATIO_BUCKETS.map(bucket => [bucket, {
        messages: rows.filter(row => row.bucket === bucket).length,
        estimated: rows.filter(row => row.bucket === bucket).reduce((sum, row) => sum + row.estimated, 0),
        actual: null, status: 'unverified',
      }])),
      requestUsage: { requests: state?.requests.size || 0, last: state?.lastUsage || null, attribution: 'whole-request' },
    }
  }
  function finish(sessionId, turn) {
    const state = entry(sessionId, turn, false)
    if (!state) return
    for (const [id, row] of state.messages) if (!row.admitted) state.messages.delete(id)
    // Accepted reservations survive a failed retry with the same host turn.
    // Unadmitted proposals were released above and may be retried.
  }
  return { room, reserve, admit, release, observeUsage, snapshot, finish, clear: sessionId => sessions.delete(sessionId) }
}

export const WORKER_FACTOR_DEFAULT = 3
export const WORKER_FACTOR_WINDOW = 16
/** Ratios measure retained input+visible output characters, not hidden reasoning. */
export function createDomainOutputFactors({ maxDomains = 32, window = WORKER_FACTOR_WINDOW } = {}) {
  const domains = new Map()
  const keyOf = domain => String(domain || 'general')
  const clamp = value => Math.max(2, Math.min(4, value))
  function snapshot(domain) {
    const samples = domains.get(keyOf(domain)) || []
    return { domain: keyOf(domain), factor: samples.length ? clamp(samples.reduce((sum, sample) => sum + sample, 0) / samples.length) : WORKER_FACTOR_DEFAULT,
      samples: samples.length, window, source: samples.length ? 'observed-window-characters' : 'default', reasoning: 'unverified' }
  }
  function observe(domain, inputChars, outputChars) {
    if (!Number.isSafeInteger(inputChars) || inputChars <= 0 || !Number.isSafeInteger(outputChars) || outputChars < 0) return false
    const key = keyOf(domain)
    const samples = domains.get(key) || []
    // Bound each sample before averaging: one outlier must not poison 16 windows.
    samples.push(clamp(1 + outputChars / inputChars))
    if (samples.length > window) samples.splice(0, samples.length - window)
    domains.delete(key); domains.set(key, samples)
    while (domains.size > maxDomains) domains.delete(domains.keys().next().value)
    return true
  }
  return { observe, snapshot }
}
