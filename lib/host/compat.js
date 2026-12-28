// Centralized host capability probes for cross-generation DSH compatibility.
//
// Rules:
// - Probe public methods and object shapes only; never compare host version strings.
// - Never embed host prerelease version literals in this file (even in trailing comments).

function pushUniqueDir(out, seen, value) {
  if (typeof value !== 'string') return
  const trimmed = value.trim()
  if (!trimmed || seen.has(trimmed)) return
  seen.add(trimmed)
  out.push(trimmed)
}

/**
 * Extract directory paths associated with a Workspace entry across both legacy
 * direct-path records (`workspace.path`) and environment-backed records
 * (`workspace.defaultEnvironmentId` resolved through `registry.environments`).
 */
export function workspaceDirectories(registry, workspace) {
  const out = []
  const seen = new Set()
  if (!workspace || typeof workspace !== 'object') return out
  pushUniqueDir(out, seen, workspace.path)
  const envId = workspace.defaultEnvironmentId
  if (typeof envId === 'string' && envId) {
    const envs = registry?.environments
    try {
      if (typeof envs?.mainDirectory === 'function') {
        pushUniqueDir(out, seen, envs.mainDirectory(envId))
      }
    } catch {}
    try {
      const env = typeof envs?.get === 'function'
        ? envs.get(envId)
        : (typeof envs?.require === 'function' ? envs.require(envId) : null)
      if (Array.isArray(env?.resources)) {
        for (const res of env.resources) {
          if (res && (res.kind === 'dir' || res.kind === undefined)) {
            pushUniqueDir(out, seen, res.path)
          }
        }
      }
    } catch {}
  }
  return out
}

/** Primary directory of a Workspace entry, or empty string when unavailable. */
export function workspaceMainDirectory(registry, workspace) {
  return workspaceDirectories(registry, workspace)[0] || ''
}

/** Whether a tool registry exposes direct registration introspection (bypassing PTC root entry projection). */
export function hasToolRegistrationLookup(registry) {
  return Boolean(
    registry && (
      typeof registry.getRegistration === 'function'
      || typeof registry.registered === 'function'
    ),
  )
}

/** Whether a tool registry exposes any single-tool definition lookup method. */
export function hasToolDefinitionLookup(registry) {
  return Boolean(
    hasToolRegistrationLookup(registry)
    || (registry && typeof registry.get === 'function'),
  )
}

/**
 * Look up a single tool definition across renamed registry methods.
 * Prefer registration-level introspection (`getRegistration` / `registered`) over
 * root-entry lookup (`get`), because PTC roots only project `run_code` through `get()`.
 */
export function resolveToolDefinition(registry, name, scope) {
  if (!registry || !name) return undefined
  try {
    if (typeof registry.getRegistration === 'function') return registry.getRegistration(name, scope)
    if (typeof registry.registered === 'function') return registry.registered(name, scope)
    if (typeof registry.get === 'function') return registry.get(name, scope)
  } catch {
    return undefined
  }
  return undefined
}

/**
 * Cancel the active work of a live Agent through its public lifecycle API.
 * Creation-time signals stop at publication on modern hosts; legacy hosts
 * instead wire that signal to the Agent lifetime and use the false return to
 * select their existing AbortController fallback.
 */
export function cancelAgent(agent, reason = 'background worker stopped') {
  const target = agent?.agent || agent
  if (typeof target?.cancel !== 'function') return false
  const text = String(reason || 'background worker stopped')
  target.cancel({ kind: 'hook', reason: text })
  return true
}

/**
 * Create an agent for consolidation or review across hosts where
 * `agents.create()` only starts empty sessions (seeded history goes through
 * `sessionData.create()` + `agents.createFromData()`) and older hosts that
 * accept `seed` / `inheritedEventCount` directly on `agents.create()`.
 */
export async function createConsolidationAgent(
  ctx,
  { agents, sessionId, meta = {}, seedEvents = null, buildForkSeed = null, agentOptions, setup, signal } = {},
) {
  const hasSeed = Array.isArray(seedEvents) && seedEvents.length > 0
  if (!hasSeed) {
    if (typeof agents?.create !== 'function') {
      throw new Error('host exposes no agents.create for unseeded child session')
    }
    const cleanMeta = { ...meta }
    delete cleanMeta.isSeeded
    return await agents.create({
      sessionId,
      meta: cleanMeta,
      ...(agentOptions !== undefined ? { agentOptions } : {}),
      ...(setup !== undefined ? { setup } : {}),
      ...(signal !== undefined ? { signal } : {}),
    })
  }
  if (typeof buildForkSeed !== 'function') {
    throw new Error('dsh-session buildForkSeed is unavailable')
  }
  const seed = buildForkSeed(seedEvents, seedEvents.length - 1)
  const inheritedEventCount = seedEvents.length
  const seededMeta = { ...meta, isSeeded: true }
  let sessionData = null
  try { sessionData = ctx?.get?.('sessionData') || ctx?.sessionData || null } catch { sessionData = null }
  const createFromData = agents?.createFromData
  if (typeof createFromData === 'function' && typeof sessionData?.create === 'function') {
    // Public signature tells the generation: new `createFromData(data, options = {})`
    // is arity 1 and ignores the retired mode; legacy hosts are arity 2 and require
    // it, so undecidable arity keeps the create shape. The host owns `data` on entry
    // and closes it on failure, so never close again or retry; errors propagate as-is.
    const createOptions = {
      ...(createFromData.length !== 1 ? { mode: 'create' } : {}),
      ...(agentOptions !== undefined ? { agentOptions } : {}),
      ...(setup !== undefined ? { setup } : {}),
      ...(signal !== undefined ? { signal } : {}),
    }
    const data = await sessionData.create(sessionId, seededMeta, {
      inheritedEventCount,
      seed,
      ...(signal !== undefined ? { signal } : {}),
    })
    return await createFromData.call(agents, data, createOptions)
  }
  if (typeof agents?.create === 'function') {
    return await agents.create({
      sessionId,
      meta: seededMeta,
      inheritedEventCount,
      seed,
      ...(agentOptions !== undefined ? { agentOptions } : {}),
      ...(setup !== undefined ? { setup } : {}),
      ...(signal !== undefined ? { signal } : {}),
    })
  }
  throw new Error('host exposes neither sessionData.create+agents.createFromData nor agents.create')
}

export {
  discoverLlmModels,
  getLlmService,
  getProviderRegistry,
  hasLlmAdapterRegistration,
  hasLlmModelDiscovery,
  hasLlmModelListing,
  hasLlmProviderListing,
  hasProviderRegistration,
  listHostProviderModels,
  listHostProviders,
  lookupLlmModelInfo,
  lookupLlmRoute,
  probeHostProviderModels,
  registerLlmAdapter,
  registerLlmProvider,
} from './llm.js'
export { hasPreExecuteGuard, hasToolGuard, registerPreExecuteGuard, registerToolGuard } from './tool-guards.js'
