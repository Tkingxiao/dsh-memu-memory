import { agentPresetForHeader, presetSetupFor, resolveConsolidationPreset } from '../preset-mount.js'
import { prepareConsolidationForkPreset, disposeConsolidationForkPreset, derivedPresetSelection } from '../fork-preset.js'

export function agentOptionsFromConfig(config) {
  if (!config || typeof config !== 'object') return null
  const provider = typeof config.provider === 'string' ? config.provider.trim() : ''
  const model = typeof config.model === 'string' ? config.model.trim() : ''
  if (!provider || !model) return null
  const options = { provider, model }
  if (typeof config.reasoningEffort === 'string' && config.reasoningEffort) options.reasoningEffort = config.reasoningEffort
  if (Number.isSafeInteger(config.maxTokens) && config.maxTokens > 0) options.maxTokens = config.maxTokens
  return options
}

export function liveAgentOptions(agent) {
  const options = agent?.options
  let request = null
  try { request = agentOptionsFromConfig(agent?.session?.requestHeader?.()?.config) } catch {}
  if (!request) return agentOptionsFromConfig(options)
  const sameRoute = (!options?.provider || options.provider.trim() === request.provider)
    && (!options?.model || options.model.trim() === request.model)
  if (sameRoute && Number.isSafeInteger(options?.maxTokens) && options.maxTokens > 0) {
    return { ...request, maxTokens: options.maxTokens }
  }
  return request
}

// A fork starts a new agent loop and does not inherit the parent's Agent options.
// Probe the live route first, then a public resume result, then the persisted
// request header. Returning null keeps the caller's existing refusal path.
export async function inheritedAgentOptions(ctx, sessionId, events) {
  let agents = null
  try { agents = ctx.get?.('agents') || null } catch {}
  const probe = (agent) => {
    try {
      const fromRequest = liveAgentOptions(agent)
      if (fromRequest) return fromRequest
    } catch {}
    return agentOptionsFromConfig(agent?.options)
  }
  let live = null
  try { live = agents?.get?.(sessionId) || null } catch {}
  const direct = probe(live)
  if (direct) return direct
  if (agents && typeof agents.resume === 'function') {
    try {
      const resumed = await agents.resume({ resumeSessionId: sessionId })
      const fromResumed = probe(resumed?.agent || resumed)
      if (fromResumed) return fromResumed
    } catch {}
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type !== 'request/header') continue
    const fromEvent = agentOptionsFromConfig(events[index]?.data?.header?.config)
    if (fromEvent) return fromEvent
  }
  return null
}

/**
 * Create the seeded fork for one consolidation window. Preset derivation is
 * best-effort: a failed derivation keeps the parent preset, while a successful
 * derived preset is released as soon as the child holds its binding. The
 * caller retains the returned lease for the lifetime of a non-derived fork.
 */
export async function createConsolidationFork(ctx, {
  agents,
  childId,
  cwd,
  parentSessionId,
  parentPresetId = null,
  seedEvents,
  buildForkSeed,
  createAgent,
  agentOptions,
  signal,
} = {}) {
  if (typeof createAgent !== 'function') throw new TypeError('createConsolidationFork requires a host createAgent adapter')
  const parentSelection = resolveConsolidationPreset(ctx, { sessionId: parentSessionId, presetId: parentPresetId })
  let forkPresetLease = await prepareConsolidationForkPreset(ctx, {
    sessionId: parentSessionId,
    parentPresetId: parentSelection.presetId,
  })
  const presetSelection = derivedPresetSelection(forkPresetLease) || parentSelection
  const derivedFork = forkPresetLease?.ok === true
  const personaRowCount = forkPresetLease?.personaRowCount || 0
  let handle = null
  try {
    handle = await createAgent(ctx, {
      agents,
      sessionId: childId,
      meta: {
        cwd,
        parentSession: parentSessionId,
        origin: 'subagent',
        agentPreset: agentPresetForHeader(presetSelection.presetId),
      },
      seedEvents,
      buildForkSeed,
      agentOptions,
      setup: presetSetupFor(ctx, {
        selection: presetSelection,
        log: message => { try { ctx.logger?.warn?.('dsh-memu-memory: ' + message) } catch {} },
      }),
      signal,
    })
  } catch (error) {
    await disposeConsolidationForkPreset(forkPresetLease)
    return { ok: false, error, presetSelection, derivedFork, personaRowCount, forkPresetLease: null }
  }
  if (derivedFork) {
    await disposeConsolidationForkPreset(forkPresetLease)
    forkPresetLease = null
  }
  return { ok: true, handle, presetSelection, derivedFork, personaRowCount, forkPresetLease }
}
