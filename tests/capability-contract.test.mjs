import test from 'node:test'
import assert from 'node:assert/strict'
import { RPC_CAPABILITIES, RPC_ROUTE_POLICY } from '../lib/rpc-auth.js'
import { createCapabilityCatalog } from '../lib/contracts/capabilities.js'

test('capability catalog derives exactly the existing RPC route surface', () => {
  assert.deepEqual(Object.keys(RPC_CAPABILITIES), Object.keys(RPC_ROUTE_POLICY))
  for (const [name, capability] of Object.entries(RPC_CAPABILITIES)) {
    const policy = RPC_ROUTE_POLICY[name]
    assert.equal(capability.name, name)
    assert.equal(capability.category, policy.category)
    assert.equal(capability.operation, policy.operation)
    assert.ok(capability.authModes.length > 0, `${name} must declare authModes`)
    assert.equal(capability.externalExposed, false, `${name} must default to internal-only`)
    assert.ok(['none', 'plugin-data', 'host-configuration'].includes(capability.sideEffects))
  }
})

test('capability catalog keeps all exposed records immutable', () => {
  assert.ok(Object.isFrozen(RPC_CAPABILITIES))
  for (const capability of Object.values(RPC_CAPABILITIES)) {
    assert.ok(Object.isFrozen(capability))
    assert.ok(Object.isFrozen(capability.authModes))
  }
  assert.throws(() => { RPC_CAPABILITIES.getMemory.externalExposed = true }, TypeError)
})

test('capability derivation preserves route-specific authorization modes', () => {
  assert.deepEqual(RPC_CAPABILITIES.getMemory.authModes, ['session-bound', 'standalone'])
  assert.deepEqual(RPC_CAPABILITIES.getSidebarState.authModes, ['host-admitted'])
  assert.deepEqual(RPC_CAPABILITIES.setMemoryContext.authModes, ['session-bound', 'standalone'])
  assert.deepEqual(RPC_CAPABILITIES.listPrivate.authModes, ['session-bound'])
  assert.deepEqual(RPC_CAPABILITIES.getState.authModes, ['host-admitted'])
  assert.ok(RPC_CAPABILITIES.updateMemory.authModes.includes('global-review'))
  assert.ok(RPC_CAPABILITIES.getGraph.authModes.includes('global-scope'))
  assert.ok(RPC_CAPABILITIES.lexiconList.authModes.includes('global-lexicon'))
  assert.ok(RPC_CAPABILITIES.lexiconList.authModes.includes('aggregate-read'))
})

test('capability factory rejects malformed or unknown authorization shapes', () => {
  assert.throws(() => createCapabilityCatalog(null), /route policy must be an object/)
  assert.throws(() => createCapabilityCatalog({ readMemory: { category: 'unknown', operation: 'read' } }),
    /unsupported route category/)
  assert.throws(() => createCapabilityCatalog({ readMemory: { category: 'library', operation: '' } }),
    /non-empty operation/)
  assert.throws(() => createCapabilityCatalog({ readMemory: { category: 'session', operation: 'read', mode: 'invented' } }),
    /unsupported route policy/)
})
