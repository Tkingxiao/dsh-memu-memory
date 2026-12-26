const READ_ONLY_OPERATIONS = new Set(['read', 'export', 'attachment.read'])
const VALID_CATEGORIES = new Set(['library', 'dual', 'lexicon', 'session', 'global', 'host'])

function authModesFor(policy) {
  if (policy.category === 'library') {
    return ['session-bound', 'standalone']
  }
  if (policy.category === 'dual') {
    const globalMode = policy.globalScope === 'graph' ? 'global-scope' : 'global-review'
    return ['session-bound', 'standalone', globalMode]
  }
  if (policy.category === 'lexicon') {
    return ['session-bound', 'standalone', 'global-lexicon', ...(policy.allowAll ? ['aggregate-read'] : [])]
  }
  if (policy.category === 'global' || policy.category === 'host') return ['host-admitted']
  if (policy.category === 'session') {
    if (policy.mode === 'host-admitted') return ['host-admitted']
    if (policy.mode === 'optional-bound') return ['session-bound', 'standalone']
    if (policy.mode === 'bound-library' || policy.mode === 'bound-or-global' || policy.mode === 'bind-target') {
      return ['session-bound']
    }
  }
  throw new TypeError(`unsupported route policy: ${policy.category}/${policy.mode || 'none'}`)
}

function sideEffectsFor(operation) {
  if (READ_ONLY_OPERATIONS.has(operation)) return 'none'
  if (operation === 'admin') return 'host-configuration'
  return 'plugin-data'
}

export function createCapabilityCatalog(routePolicy) {
  if (!routePolicy || typeof routePolicy !== 'object' || Array.isArray(routePolicy)) {
    throw new TypeError('route policy must be an object')
  }
  const entries = []
  for (const [name, policy] of Object.entries(routePolicy)) {
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
      throw new TypeError(`${name} route policy must be an object`)
    }
    if (!VALID_CATEGORIES.has(policy.category)) {
      throw new TypeError(`${name} has unsupported route category ${policy.category}`)
    }
    if (typeof policy.operation !== 'string' || !policy.operation.trim()) {
      throw new TypeError(`${name} must declare a non-empty operation`)
    }
    entries.push([name, Object.freeze({
      name,
      category: policy.category,
      operation: policy.operation,
      authModes: Object.freeze(authModesFor(policy)),
      sideEffects: sideEffectsFor(policy.operation),
      externalExposed: false,
    })])
  }
  return Object.freeze(Object.fromEntries(entries))
}
