import crypto from 'node:crypto'

function ownGet(object, key) {
  return object && key != null && Object.hasOwn(object, key) ? object[key] : undefined
}

function ownSet(object, key, value) {
  Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true })
}

// Same fixed boundaries as contextVisible. Speakers, knownBy and dates can change
// within one conversation without changing whose mood it is.
const MOOD_BOUNDARY_KEYS = ['channelId', 'characterId', 'worldId', 'branchId']
export const effectiveDomainOf = binding => binding?.domainOverride || binding?.domain || 'general'

function moodBoundaryChanged(previous, next) {
  if (effectiveDomainOf(previous) !== effectiveDomainOf(next)) return true
  const before = previous.memoryContext
  const after = next.memoryContext
  return before !== after && MOOD_BOUNDARY_KEYS.some(key => String(before?.[key] ?? '').trim() !== String(after?.[key] ?? '').trim())
}

export function createSessionBindingStore({
  loadState,
  updateState,
  randomUUID = () => crypto.randomUUID(),
} = {}) {
  if (typeof loadState !== 'function' || typeof updateState !== 'function' || typeof randomUUID !== 'function') {
    throw new TypeError('session binding store requires loadState, updateState and randomUUID')
  }

  function getSessionBinding(sessionId) {
    if (!sessionId) return null
    const state = loadState()
    return ownGet(state.sessions, sessionId) || null
  }

  function setSessionBinding(sessionId, patch) {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('invalid session id')
    return updateState((state) => {
      const previous = ownGet(state.sessions, sessionId) || {}
      const next = { ...previous, ...(patch || {}) }
      for (const key of ['lastInjectedUserMessageId', 'guideRulesKey', 'guideMessageAt', 'anchorPushed']) {
        if (!Object.hasOwn(patch || {}, key)) continue
        next.injectionOwners = { ...(next.injectionOwners || {}), [key]: `legacy:${randomUUID()}` }
      }
      const scopeFields = ['libraryId', 'scopeKey', 'memoryContext', 'useLibrary', 'useGlobal', 'domainOverride', 'memoryIntegration', 'globalCurationAllowed']
      if (scopeFields.some(key => Object.hasOwn(patch || {}, key) && JSON.stringify(previous[key]) !== JSON.stringify(next[key]))) {
        next.scopeGeneration = Number(previous.scopeGeneration || 0) + 1
      }
      // Reset in the same write: RPC clients can add a memory before the next turn.
      if (previous.mood && !Object.hasOwn(patch || {}, 'mood') && moodBoundaryChanged(previous, next)) next.mood = null
      ownSet(state.sessions, sessionId, next)
      return state
    }).sessions[sessionId]
  }

  function deleteSessionBinding(sessionId) {
    return updateState((state) => {
      delete state.sessions[sessionId]
      return state
    })
  }

  function listSessionBindings() {
    const state = loadState()
    return Object.entries(state.sessions || {}).map(([sessionId, binding]) => ({ sessionId, ...binding }))
  }

  return { getSessionBinding, setSessionBinding, deleteSessionBinding, listSessionBindings }
}
