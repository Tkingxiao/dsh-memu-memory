import {
  RPC_CAPABILITIES,
  RPC_ROUTE_POLICY,
  authorizeRpcRequest,
  authorizeTargetLibrary,
  requireAuthorizedSessionScope,
  routeLibraryId,
} from '../application/authorization.js'

const DEFAULT_AUTHORIZATION = Object.freeze({
  authorizeRpcRequest,
  authorizeTargetLibrary,
  routeLibraryId,
  requireAuthorizedSessionScope,
  RPC_ROUTE_POLICY,
  RPC_CAPABILITIES,
})

function createAuthorization(overrides) {
  const configured = overrides && typeof overrides === 'object' ? overrides : {}
  return Object.freeze({
    authorizeRpcRequest: configured.authorizeRpcRequest ?? DEFAULT_AUTHORIZATION.authorizeRpcRequest,
    authorizeTargetLibrary: configured.authorizeTargetLibrary ?? DEFAULT_AUTHORIZATION.authorizeTargetLibrary,
    routeLibraryId: configured.routeLibraryId ?? DEFAULT_AUTHORIZATION.routeLibraryId,
    requireAuthorizedSessionScope: configured.requireAuthorizedSessionScope ?? DEFAULT_AUTHORIZATION.requireAuthorizedSessionScope,
    RPC_ROUTE_POLICY: configured.RPC_ROUTE_POLICY ?? DEFAULT_AUTHORIZATION.RPC_ROUTE_POLICY,
    RPC_CAPABILITIES: configured.RPC_CAPABILITIES ?? DEFAULT_AUTHORIZATION.RPC_CAPABILITIES,
  })
}

export function createRuntime(overrides = {}) {
  const configured = overrides && typeof overrides === 'object' ? overrides : {}
  const authorization = createAuthorization(configured.authorization)
  const dispatchOverride = typeof configured.dispatch === 'function' ? configured.dispatch : null
  let routeDispatchPromise = null

  async function dispatch(ctx, endpoint, payload = {}) {
    if (dispatchOverride) return await dispatchOverride(ctx, endpoint, payload)
    if (!routeDispatchPromise) routeDispatchPromise = import('../application/routes/index.js')
    const routeModule = await routeDispatchPromise
    return await routeModule.dispatch(ctx, endpoint, payload)
  }

  return Object.freeze({
    authorization,
    authorizeRpcRequest: authorization.authorizeRpcRequest,
    authorizeTargetLibrary: authorization.authorizeTargetLibrary,
    routeLibraryId: authorization.routeLibraryId,
    requireAuthorizedSessionScope: authorization.requireAuthorizedSessionScope,
    RPC_ROUTE_POLICY: authorization.RPC_ROUTE_POLICY,
    RPC_CAPABILITIES: authorization.RPC_CAPABILITIES,
    dispatch,
  })
}

export const defaultRuntime = createRuntime()
