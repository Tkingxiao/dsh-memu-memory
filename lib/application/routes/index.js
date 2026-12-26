import { hasInvalidLibraryId, RPC_ROUTE_POLICY } from '../../rpc-auth.js'
import { sessionRoutes } from './session-routes.js'
import { libraryRoutes } from './library-routes.js'
import { memoryRoutes } from './memory-routes.js'
import { graphRoutes } from './graph-routes.js'
import { reviewRoutes } from './review-routes.js'
import { lexiconRoutes } from './lexicon-routes.js'
import { maintenanceRoutes } from './maintenance-routes.js'
import { settingsRoutes } from './settings-routes.js'

export function createRouteRegistry(routeGroups, routePolicy) {
  const routeEntries = routeGroups.flatMap((group) => Object.entries(group))
  const routeNames = routeEntries.map(([name]) => name)
  const duplicateNames = routeNames.filter((name, index) => routeNames.indexOf(name) !== index)
  if (duplicateNames.length > 0) throw new Error('duplicate RPC routes: ' + [...new Set(duplicateNames)].join(', '))

  const routeNameSet = new Set(routeNames)
  const policyNameSet = new Set(Object.keys(routePolicy))
  const missingHandlers = [...policyNameSet].filter((name) => !routeNameSet.has(name))
  const missingPolicies = routeNames.filter((name) => !policyNameSet.has(name))
  if (missingHandlers.length > 0 || missingPolicies.length > 0) {
    throw new Error('RPC route/policy mismatch: missing handlers [' + missingHandlers.join(', ')
      + '], missing policies [' + missingPolicies.join(', ') + ']')
  }
  return Object.freeze(Object.fromEntries(routeEntries))
}

export const RPC_ROUTES = createRouteRegistry(
  [sessionRoutes, libraryRoutes, memoryRoutes, graphRoutes, reviewRoutes, lexiconRoutes, maintenanceRoutes, settingsRoutes],
  RPC_ROUTE_POLICY,
)

export const RPC_ROUTE_NAMES = Object.freeze(Object.keys(RPC_ROUTES))

export async function dispatch(ctx, endpoint, payload = {}) {
  if (hasInvalidLibraryId(payload)) throw new Error('libraryId must be a string')
  if (typeof payload?.libraryId === 'string' && payload.libraryId !== payload.libraryId.trim()) {
    payload = { ...payload, libraryId: payload.libraryId.trim() }
  }
  const route = RPC_ROUTES[endpoint]
  if (!route) throw new Error(`unknown endpoint: ${endpoint}`)
  return await route(ctx, payload)
}
