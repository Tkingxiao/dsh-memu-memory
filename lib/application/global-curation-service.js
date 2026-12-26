// 转录同时受字符预算与 token 预算约束。字符预算保留原有行为；token 预算
// 按 estTokens 累计，超过 30k 就停——中文转录的字符数≈token 数，只靠 90k 字符
// 在上限时仍会送出约 90k token。
export const GLOBAL_CURATION_LIMITS = Object.freeze({
  maxSessions: 10,
  maxTotalChars: 90_000,
  maxSessionChars: 14_000,
  maxTranscriptTokens: 30_000,
})

export function normalizeGlobalCurationSessionIds(sessionIds) {
  return [...new Set((Array.isArray(sessionIds) ? sessionIds : []).filter((id) => typeof id === 'string' && id.trim()))]
}

export function validateGlobalCurationSessionIds(ids, { maxSessions = GLOBAL_CURATION_LIMITS.maxSessions } = {}) {
  const selected = Array.isArray(ids) ? ids : []
  if (selected.length === 0) throw new Error('select at least one conversation')
  if (selected.length > maxSessions) throw new Error(`at most ${maxSessions} conversations per curation`)
  return selected
}

export function selectGlobalCurationSessionIds(sessionIds, options) {
  return validateGlobalCurationSessionIds(normalizeGlobalCurationSessionIds(sessionIds), options)
}

export function buildGlobalCurationActivationSpecs({
  parent,
  cwd,
  prompt,
  agentOptions,
  signal,
  flat = false,
} = {}) {
  const task = {
    parent,
    cwd,
    prompt,
    ...(agentOptions ? { agentOptions } : {}),
  }
  const base = {
    provider: 'spawn',
    label: 'dsh-memu-memory global curator',
    delivery: 'caller',
    signal,
  }
  const primary = flat ? { ...base, ...task } : { ...base, request: task }
  const fallback = flat ? { ...base, request: task } : { ...base, ...task }
  return { flat, primary, fallback }
}

export function createGlobalCurationService({
  readSession,
  readSessionMetadata,
  getSessionBinding,
  setSessionBinding,
  globalCurationAllowed,
  effectiveScope,
  getWorkspacePolicy,
  isGoneSessionError,
  condenseEvents,
  effectiveAgentPreset,
  estimateTokens,
  now = () => Date.now(),
} = {}) {
  const required = {
    readSession,
    readSessionMetadata,
    getSessionBinding,
    setSessionBinding,
    globalCurationAllowed,
    effectiveScope,
    getWorkspacePolicy,
    isGoneSessionError,
    condenseEvents,
    effectiveAgentPreset,
    estimateTokens,
  }
  for (const [name, value] of Object.entries(required)) {
    if (typeof value !== 'function') throw new TypeError(`createGlobalCurationService requires ${name}`)
  }

  async function prepareSources({ ids, sessionQuery, signal, log = () => {} } = {}) {
    const meta = await readSessionMetadata(sessionQuery, ids)
    const sessions = []
    let total = 0
    let transcriptTokens = 0
    let unreadable = null
    for (const id of ids) {
      if (signal?.aborted) throw new Error('cancelled by user')
      const binding = getSessionBinding(id)
      if (binding?.sessionGone) {
        log(`skipping deleted session ${id}`)
        continue
      }
      if (!globalCurationAllowed(binding)) throw new Error('integration conversations cannot be global curation sources')
      if (binding && effectiveScope(binding).useGlobal !== true) throw new Error('global memory is disabled for this conversation')
      const hintedCwd = meta.get(id)?.header?.cwd || null
      if (!binding && hintedCwd && getWorkspacePolicy(hintedCwd).useGlobal === false) {
        throw new Error('global memory is disabled for this workspace folder')
      }
      let snapshot
      try {
        snapshot = await readSession(sessionQuery, id)
      } catch (error) {
        if (isGoneSessionError(error?.message)) {
          setSessionBinding(id, {
            sessionGone: true,
            sessionGoneAt: new Date(now()).toISOString(),
            sleepRetryAt: null,
            sleepAttempts: 0,
            sleepFrozenUntil: null,
            sleepFrozenAt: null,
            lastSleepError: String(error?.message || error).slice(0, 240),
          })
          log(`skipping deleted session ${id}`)
          continue
        }
        unreadable = unreadable || error
        log(`skipping unreadable session ${id}: ${error?.message || error}`)
        continue
      }
      const record = meta.get(id)
      const header = snapshot.header || record?.header || {}
      if (!binding && header.cwd && getWorkspacePolicy(header.cwd).useGlobal === false) {
        throw new Error('global memory is disabled for this workspace folder')
      }
      const remaining = Math.max(
        2000,
        Math.min(GLOBAL_CURATION_LIMITS.maxSessionChars, GLOBAL_CURATION_LIMITS.maxTotalChars - total),
      )
      const tokenRemaining = Math.max(500, GLOBAL_CURATION_LIMITS.maxTranscriptTokens - transcriptTokens)
      const transcript = condenseEvents(snapshot.events, remaining, { maxTokens: tokenRemaining })
      total += transcript.length
      transcriptTokens += estimateTokens(transcript)
      sessions.push({
        id,
        title: record?.title || record?.displayTitle || header.title || '',
        createdAt: header.createdAt || null,
        cwd: header.cwd || '',
        // 实际在跑的预设（投影口径），不是 header 的创建事实。
        agentPreset: effectiveAgentPreset(header, snapshot.events) || '',
        live: record?.live === true,
        transcript,
      })
      if (total >= GLOBAL_CURATION_LIMITS.maxTotalChars
        || transcriptTokens >= GLOBAL_CURATION_LIMITS.maxTranscriptTokens) break
    }
    if (sessions.length === 0) {
      throw new Error(unreadable
        ? `no readable sessions to curate: ${unreadable.message || unreadable}`
        : 'selected conversations are no longer available')
    }
    return { meta, sessions }
  }

  return Object.freeze({ prepareSources })
}
