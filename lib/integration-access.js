// Runtime grants disappear on unload. Persisted bindings alone never grant access.
const grants = new Map()
const keyOf = value => JSON.stringify([value?.consumerId, value?.ownerId])

export function grantIntegration(connection, ownsSession) {
  grants.set(keyOf(connection), { id: connection.connectionId, ownsSession })
}

export function revokeIntegration(connection) {
  if (grants.get(keyOf(connection))?.id === connection.connectionId) grants.delete(keyOf(connection))
}

export function integrationAuthorized(binding) {
  const owner = binding?.memoryIntegration
  if (!owner) return true
  const grant = grants.get(keyOf(owner))
  return Boolean(owner.connectionId && grant?.id === owner.connectionId && grant.ownsSession?.(owner.sessionId) === true)
}

export function libraryAccessible(library, binding) {
  const managed = library?.memoryIntegration
  const owner = binding?.memoryIntegration
  if (!managed) return !owner
  return Boolean(owner && integrationAuthorized(binding)
    && managed.consumerId === owner.consumerId && managed.ownerId === owner.ownerId)
}

export function assertLibraryAccess(library, binding) {
  if (!libraryAccessible(library, binding)) throw new Error('MEMORY_INTEGRATION_FORBIDDEN: library is outside the active integration grant')
}

// A disconnected integration transcript remains private; it is never a global source.
export function globalCurationAllowed(binding) {
  return !binding?.memoryIntegration && binding?.globalCurationAllowed !== false
}

export const PROJECTION = Symbol('trusted memory projection')
const humanFilters = new Map()
export function registerHumanFilter(connection, fn) { humanFilters.set(keyOf(connection), fn) }
export function removeHumanFilter(connection) { humanFilters.delete(keyOf(connection)) }
export function integrationHumanAllowed(binding, message) {
  if (!binding?.memoryIntegration) return true
  const filter = humanFilters.get(keyOf(binding.memoryIntegration))
  return integrationAuthorized(binding) && (!filter || filter(message, binding.memoryIntegration.sessionId) === true)
}
