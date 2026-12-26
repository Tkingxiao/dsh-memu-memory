import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectRpcMethods } from '../scripts/check-doc-drift.mjs'
import { RPC_ROUTE_POLICY, authorizeRpcRequest } from '../lib/rpc-auth.js'
import { createRouteRegistry, RPC_ROUTE_NAMES } from '../lib/application/routes/index.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const VALID_CATEGORIES = new Set(['library', 'dual', 'lexicon', 'session', 'global', 'host'])

test('every dispatch() case is registered in RPC_ROUTE_POLICY with 100% bidirectional parity', () => {
  const dispatchMethods = collectRpcMethods(ROOT)
  const policyKeys = Object.keys(RPC_ROUTE_POLICY)
  const dispatchSet = new Set(dispatchMethods)
  const policySet = new Set(policyKeys)

  const missingFromPolicy = dispatchMethods.filter((name) => !policySet.has(name))
  const extraInPolicy = policyKeys.filter((name) => !dispatchSet.has(name))
  assert.deepEqual(missingFromPolicy, [], `endpoints missing from RPC_ROUTE_POLICY: ${missingFromPolicy.join(', ')}`)
  assert.deepEqual(extraInPolicy, [], `stale entries in RPC_ROUTE_POLICY: ${extraInPolicy.join(', ')}`)
  assert.equal(dispatchMethods.length, 117)
  assert.equal(policyKeys.length, 117)
  assert.deepEqual([...RPC_ROUTE_NAMES].sort(), [...dispatchMethods].sort())

  for (const [endpoint, policy] of Object.entries(RPC_ROUTE_POLICY)) {
    assert.ok(VALID_CATEGORIES.has(policy.category), `${endpoint} has invalid category ${policy.category}`)
    assert.equal(typeof policy.operation, 'string', `${endpoint} must declare an operation`)
    assert.ok(policy.operation.length > 0, `${endpoint} operation must be non-empty`)
  }
})

test('route registry rejects duplicate handlers and routes without authorization policy', () => {
  assert.throws(() => createRouteRegistry([{ alpha() {} }, { alpha() {} }], { alpha: {} }), /duplicate RPC routes: alpha/)
  assert.throws(() => createRouteRegistry([{ beta() {} }], { alpha: {} }), /missing handlers \[alpha\], missing policies \[beta\]/)
})

test('authorizeRpcRequest fails closed on unknown endpoints without consulting host callbacks', async () => {
  let called = 0
  const connection = {
    authorizeLibrary: async () => {
      called += 1
      return true
    },
  }
  const result = await authorizeRpcRequest(connection, {}, 'nonExistentEndpoint', { libraryId: 'lib-x' })
  assert.equal(result.allowed, false)
  assert.equal(result.unknownEndpoint, true)
  assert.equal(called, 0)
})

test('authorizeRpcRequest rejects non-string libraryId fail-closed', async () => {
  let called = 0
  const connection = {
    authorizeLibrary: async () => {
      called += 1
      return true
    },
  }
  for (const badId of [42, ['lib-a'], { id: 'lib-a' }, true]) {
    const result = await authorizeRpcRequest(connection, {}, 'getMemory', { libraryId: badId })
    assert.equal(result.allowed, false)
    assert.equal(result.reason, 'invalid-library-id')
  }
  assert.equal(called, 0)
})
