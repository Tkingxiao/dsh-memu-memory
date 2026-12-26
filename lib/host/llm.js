// Host `llm` service and piAiProviders capability probes.
//
// Rules:
// - Probe public methods and object shapes only; never compare host version strings.
// - Missing services or methods degrade to null / empty arrays; never fail closed.
// - Never log API keys or request headers.

function hostService(ctx, name) {
  try { return ctx?.get?.(name) || null } catch { return null }
}

/** Host llm service, or null when absent or inaccessible. */
export function getLlmService(ctx) {
  const service = hostService(ctx, 'llm')
  if (service && typeof service === 'object') return service
  try {
    const direct = ctx?.llm
    return direct && typeof direct === 'object' ? direct : null
  } catch {
    return null
  }
}

/** Host piAiProviders registry, or null when the host exposes no such service. */
export function getProviderRegistry(ctx) {
  const registry = hostService(ctx, 'piAiProviders')
  return registry && typeof registry === 'object' ? registry : null
}

/** Model metadata for a resolved provider/model route, or null on probe failure. */
export async function lookupLlmModelInfo(ctx, provider, model) {
  if (!provider || !model) return null
  const llm = getLlmService(ctx)
  if (!llm || typeof llm.resolveModelInfo !== 'function') return null
  try {
    return await llm.resolveModelInfo(provider, model) || null
  } catch {
    return null
  }
}

/** Alias of `lookupLlmModelInfo` for callers that describe the lookup as a route. */
export async function lookupLlmRoute(ctx, provider, model) {
  return lookupLlmModelInfo(ctx, provider, model)
}

export function hasLlmProviderListing(llm) {
  return Boolean(llm && typeof llm.listProviders === 'function')
}

export function hasLlmModelListing(llm) {
  return Boolean(llm && typeof llm.listModels === 'function')
}

export function hasLlmModelDiscovery(llm) {
  return Boolean(llm && typeof llm.discoverModels === 'function')
}

export function hasLlmAdapterRegistration(llm) {
  return Boolean(llm && typeof llm.registerAdapter === 'function')
}

export function hasProviderRegistration(registry) {
  return Boolean(registry && typeof registry.register === 'function')
}

/** Provider routes from the host llm catalog; missing service or failure yields []. */
export async function listHostProviders(llm) {
  if (!hasLlmProviderListing(llm)) return []
  try {
    const routes = await llm.listProviders()
    return Array.isArray(routes) ? routes : []
  } catch {
    return []
  }
}

/** Models for one host provider; missing service or failure yields []. */
export async function listHostProviderModels(llm, providerId) {
  if (!hasLlmModelListing(llm) || !providerId) return []
  try {
    const models = await llm.listModels(providerId)
    return Array.isArray(models) ? models : []
  } catch {
    return []
  }
}

/**
 * Strict variant used when the caller needs the original failure for diagnostics.
 * Returns null when listModels is absent; host errors propagate.
 */
export async function probeHostProviderModels(llm, providerId) {
  if (!hasLlmModelListing(llm) || !providerId) return null
  const models = await llm.listModels(providerId)
  return Array.isArray(models) ? models : []
}

/** Forward a model-discovery request; null when the host exposes no discovery method. */
export async function discoverLlmModels(llm, namespace, request) {
  if (!hasLlmModelDiscovery(llm)) return null
  return await llm.discoverModels(namespace, request)
}

/** Register adapter routes on the host llm service; throws the host error unchanged. */
export function registerLlmAdapter(llm, routes, adapter) {
  return llm.registerAdapter(routes, adapter)
}

/** Register a provider profile on the public piAiProviders registry; throws unchanged. */
export function registerLlmProvider(registry, route, profile) {
  return registry.register(route, profile)
}
