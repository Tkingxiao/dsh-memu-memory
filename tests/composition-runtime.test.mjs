import test from 'node:test'
import assert from 'node:assert/strict'
import * as applicationAuthorization from '../lib/application/authorization.js'
import * as legacyAuthorization from '../lib/rpc-auth.js'
import { createRuntime, defaultRuntime } from '../lib/composition/runtime.js'
import { dispatch as routeDispatch, RPC_ROUTE_NAMES } from '../lib/application/routes/index.js'
import {
  authorizeRpcRequest as rpcAuthorizeRpcRequest,
  dispatch as rpcDispatch,
} from '../lib/rpc.js'

const EXPORT_NAMES = [
  'RPC_ROUTE_POLICY',
  'RPC_CAPABILITIES',
  'hasInvalidLibraryId',
  'payloadLibraryId',
  'routeLibraryId',
  'authorizeTargetLibrary',
  'authorizeRpcRequest',
  'requireAuthorizedSessionScope',
]

test('rpc-auth compatibility barrel re-exports the canonical authorization references', () => {
  assert.deepEqual(Object.keys(legacyAuthorization).sort(), EXPORT_NAMES.slice().sort())
  assert.deepEqual(Object.keys(applicationAuthorization).sort(), EXPORT_NAMES.slice().sort())
  for (const name of EXPORT_NAMES) {
    assert.equal(legacyAuthorization[name], applicationAuthorization[name], `${name} identity must be preserved`)
  }
})

test('default runtime dispatch collaborates with the route registry and RPC uses the shared runtime', async () => {
  assert.equal(rpcAuthorizeRpcRequest, defaultRuntime.authorizeRpcRequest)
  assert.equal(rpcDispatch, defaultRuntime.dispatch)
  assert.ok(RPC_ROUTE_NAMES.includes('getRepairOptions'))

  const fromRuntime = await defaultRuntime.dispatch({}, 'getRepairOptions', {})
  const fromRegistry = await routeDispatch({}, 'getRepairOptions', {})
  assert.deepEqual(fromRuntime, fromRegistry)
})

test('createRuntime honors dispatch and authorization overrides without altering defaults', async () => {
  const calls = []
  const authorization = Object.freeze({
    authorizeRpcRequest: async () => ({ allowed: true, reason: 'injected-auth' }),
    authorizeTargetLibrary: () => ({ allowed: true, reason: 'injected-target' }),
    routeLibraryId: () => 'runtime-injected-library',
    requireAuthorizedSessionScope: () => ({ sessionId: 'runtime-injected-session' }),
    RPC_ROUTE_POLICY: Object.freeze({ injected: Object.freeze({ category: 'host', operation: 'read' }) }),
    RPC_CAPABILITIES: Object.freeze({}),
  })
  const runtime = createRuntime({
    authorization,
    dispatch: async (ctx, endpoint, payload) => {
      calls.push({ ctx, endpoint, payload })
      return { accepted: true, endpoint, payload }
    },
  })

  assert.equal(Object.isFrozen(runtime), true)
  assert.equal(Object.isFrozen(runtime.authorization), true)
  assert.equal(runtime.dispatch === defaultRuntime.dispatch, false)
  for (const name of Object.keys(authorization)) {
    assert.equal(runtime.authorization[name], authorization[name], `authorization.${name} override must be exposed`)
    assert.equal(runtime[name], authorization[name], `runtime.${name} override must be exposed`)
  }

  const ctx = { id: 'context' }
  const payload = { id: 'payload' }
  assert.deepEqual(await runtime.dispatch(ctx, 'unregistered-endpoint', payload),
    { accepted: true, endpoint: 'unregistered-endpoint', payload })
  assert.deepEqual(calls, [{ ctx, endpoint: 'unregistered-endpoint', payload }])
  assert.deepEqual(await runtime.authorizeRpcRequest(), { allowed: true, reason: 'injected-auth' })
  assert.equal(defaultRuntime.authorization.authorizeRpcRequest,
    applicationAuthorization.authorizeRpcRequest)
})

test('createRuntime merges partial authorization overrides with canonical defaults', () => {
  const override = async () => ({ allowed: false, reason: 'partial-override' })
  const runtime = createRuntime({ authorization: { authorizeRpcRequest: override } })

  assert.equal(runtime.authorizeRpcRequest, override)
  assert.equal(runtime.authorization.authorizeRpcRequest, override)
  assert.equal(runtime.authorizeTargetLibrary, applicationAuthorization.authorizeTargetLibrary)
  assert.equal(runtime.routeLibraryId, applicationAuthorization.routeLibraryId)
  assert.equal(runtime.requireAuthorizedSessionScope, applicationAuthorization.requireAuthorizedSessionScope)
  assert.equal(runtime.RPC_ROUTE_POLICY, applicationAuthorization.RPC_ROUTE_POLICY)
  assert.equal(runtime.RPC_CAPABILITIES, applicationAuthorization.RPC_CAPABILITIES)
})
