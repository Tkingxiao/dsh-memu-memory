import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as applicationAuthorization from '../lib/application/authorization.js'
import { createRuntime, defaultRuntime } from '../lib/composition/runtime.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const LIB_DIR = path.join(ROOT, 'lib')
const CONTRACTS_DIR = path.join(LIB_DIR, 'contracts')
const CORE_DIR = path.join(LIB_DIR, 'core')
const ROUTES_DIR = path.join(LIB_DIR, 'application', 'routes')
const AUTHORIZATION_FILE = path.join(LIB_DIR, 'application', 'authorization.js')
const RUNTIME_FILE = path.join(LIB_DIR, 'composition', 'runtime.js')

const AUTHORIZATION_FUNCTIONS = [
  'authorizeRpcRequest',
  'authorizeTargetLibrary',
  'routeLibraryId',
  'requireAuthorizedSessionScope',
]
const AUTHORIZATION_CONSTANTS = ['RPC_ROUTE_POLICY', 'RPC_CAPABILITIES']
const PURE_APPLICATION_SERVICES = [
  'library-service.js',
  'memory-delete-service.js',
  'worker-epoch-service.js',
  'recall-service.js',
  'memory-read-service.js',
  'memory-service.js',
  'consolidation-execution-service.js',
]
const SERVICE_PROHIBITED_DEPENDENCIES = new Set([
  'lib/state.js',
  'lib/memory.js',
  'lib/worker-pool.js',
])

function filesUnder(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) return filesUnder(fullPath)
    return entry.isFile() && entry.name.endsWith('.js') ? [fullPath] : []
  })
}

function importSpecifiers(source) {
  const patterns = [
    /(?:^|\n)\s*import\s+(?:[^;'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /(?:^|\n)\s*export\s+(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\})\s+from\s*['"]([^'"]+)['"]/g,
    /\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  const specifiers = new Set()
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) specifiers.add(match[1])
  }
  return [...specifiers]
}

function repoRelative(file) {
  return path.relative(ROOT, file).replace(/\\/g, '/')
}

function relativeTarget(file, specifier) {
  return specifier.startsWith('.') ? path.resolve(path.dirname(file), specifier) : null
}

function isFilesystemImport(specifier) {
  return specifier === 'fs' || specifier === 'node:fs'
    || specifier.startsWith('fs/') || specifier.startsWith('node:fs/')
}

function assertRuntimeShape(runtime, { canonical = true } = {}) {
  assert.equal(Object.isFrozen(runtime), true, 'runtime must be frozen')
  assert.equal(Object.isFrozen(runtime.authorization), true, 'runtime.authorization must be frozen')
  for (const name of AUTHORIZATION_FUNCTIONS) {
    assert.equal(typeof runtime.authorization[name], 'function', `runtime.authorization.${name} must be a function`)
    assert.equal(runtime[name], runtime.authorization[name], `runtime.${name} must expose the same function`)
  }
  for (const name of AUTHORIZATION_CONSTANTS) {
    assert.ok(runtime.authorization[name], `runtime.authorization.${name} must be present`)
    if (canonical) {
      assert.equal(runtime.authorization[name], applicationAuthorization[name], `runtime.authorization.${name} must use the canonical export`)
    }
    assert.equal(runtime[name], runtime.authorization[name], `runtime.${name} must expose the canonical value`)
  }
  assert.equal(typeof runtime.dispatch, 'function', 'runtime.dispatch must be a function')
}

test('contracts stay free of outbound relative dependencies and filesystem/sqlite imports', () => {
  const files = filesUnder(CONTRACTS_DIR)
  assert.ok(files.length > 0, 'contracts scan must cover at least one module')
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    for (const specifier of importSpecifiers(source)) {
      assert.equal(isFilesystemImport(specifier), false, `${repoRelative(file)} imports ${specifier}`)
      assert.notEqual(specifier, 'node:sqlite', `${repoRelative(file)} imports node:sqlite`)
      const target = relativeTarget(file, specifier)
      if (!target) continue
      const relative = path.relative(CONTRACTS_DIR, target)
      assert.equal(relative.startsWith('..') || path.isAbsolute(relative), false,
        `${repoRelative(file)} imports outside lib/contracts: ${specifier}`)
    }
  }
})

test('core stays independent of filesystem, state, memory and process environment', () => {
  const files = filesUnder(CORE_DIR)
  assert.ok(files.length > 0, 'core scan must cover at least one module')
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    assert.doesNotMatch(source, /\bprocess\s*(?:\.\s*env|\[\s*['"]env['"]\s*\])/,
      `${repoRelative(file)} reads process.env`)
    for (const specifier of importSpecifiers(source)) {
      assert.equal(isFilesystemImport(specifier), false, `${repoRelative(file)} imports ${specifier}`)
      assert.notEqual(specifier, 'node:sqlite', `${repoRelative(file)} imports node:sqlite`)
      const target = relativeTarget(file, specifier)
      if (!target) continue
      const relative = repoRelative(target)
      assert.notEqual(relative, 'lib/state.js', `${repoRelative(file)} imports lib/state.js`)
      assert.notEqual(relative, 'lib/memory.js', `${repoRelative(file)} imports lib/memory.js`)
    }
  }
})

test('authorization has no dependency back on RPC or the route registry', () => {
  const source = fs.readFileSync(AUTHORIZATION_FILE, 'utf8')
  for (const specifier of importSpecifiers(source)) {
    const target = relativeTarget(AUTHORIZATION_FILE, specifier)
    if (!target) continue
    const relative = repoRelative(target)
    assert.notEqual(relative, 'lib/rpc.js', 'authorization must not import lib/rpc.js')
    assert.notEqual(relative, 'lib/application/routes/index.js', 'authorization must not import routes/index.js')
  }
})

test('top-level route modules do not import filesystem APIs directly', () => {
  const routeFiles = fs.readdirSync(ROUTES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js') && entry.name.includes('routes'))
    .map((entry) => path.join(ROUTES_DIR, entry.name))
  assert.ok(routeFiles.length > 0, 'route scan must cover at least one top-level route module')
  for (const file of routeFiles) {
    const source = fs.readFileSync(file, 'utf8')
    for (const specifier of importSpecifiers(source)) {
      assert.equal(isFilesystemImport(specifier), false, `${repoRelative(file)} imports ${specifier}`)
    }
  }
})

test('pure application services receive state, memory and worker dependencies', () => {
  for (const name of PURE_APPLICATION_SERVICES) {
    const file = path.join(LIB_DIR, 'application', name)
    const source = fs.readFileSync(file, 'utf8')
    for (const specifier of importSpecifiers(source)) {
      const target = relativeTarget(file, specifier)
      if (!target) continue
      const relative = repoRelative(target)
      assert.equal(SERVICE_PROHIBITED_DEPENDENCIES.has(relative), false,
        `${repoRelative(file)} directly imports ${relative}`)
    }
  }
})

test('composition runtime is frozen, complete and overridable', async () => {
  assertRuntimeShape(defaultRuntime)
  assertRuntimeShape(createRuntime())

  const authorizationResult = { allowed: false, reason: 'injected' }
  const authorizationCalls = []
  const dispatchCalls = []
  const injectedAuthorization = Object.freeze({
    authorizeRpcRequest: async (...args) => {
      authorizationCalls.push(args)
      return authorizationResult
    },
    authorizeTargetLibrary: () => 'injected-target-authorizer',
    routeLibraryId: () => 'injected-library',
    requireAuthorizedSessionScope: () => ({ sessionId: 'injected-session' }),
    RPC_ROUTE_POLICY: Object.freeze({ injected: Object.freeze({ category: 'host', operation: 'read' }) }),
    RPC_CAPABILITIES: Object.freeze({}),
  })
  const injectedDispatch = async (ctx, endpoint, payload) => {
    dispatchCalls.push({ ctx, endpoint, payload })
    return { routedBy: 'override', endpoint }
  }
  const runtime = createRuntime({
    authorization: injectedAuthorization,
    dispatch: injectedDispatch,
  })

  assertRuntimeShape(runtime, { canonical: false })
  for (const name of [...AUTHORIZATION_FUNCTIONS, ...AUTHORIZATION_CONSTANTS]) {
    assert.equal(runtime.authorization[name], injectedAuthorization[name], `override ${name} must take effect`)
    assert.equal(runtime[name], injectedAuthorization[name], `runtime.${name} must expose the override`)
  }

  const context = { marker: 'ctx' }
  const payload = { marker: 'payload' }
  assert.deepEqual(await runtime.dispatch(context, 'injectedEndpoint', payload),
    { routedBy: 'override', endpoint: 'injectedEndpoint' })
  assert.deepEqual(dispatchCalls, [{ ctx: context, endpoint: 'injectedEndpoint', payload }])
  assert.equal(await runtime.authorizeRpcRequest('connection', 'request', 'injectedEndpoint', payload),
    authorizationResult)
  assert.equal(authorizationCalls.length, 1)
  assert.equal(defaultRuntime.authorization.authorizeRpcRequest,
    applicationAuthorization.authorizeRpcRequest, 'overrides must not mutate the default runtime')
})

test('composition runtime keeps the default route registry behind a dynamic import', () => {
  const source = fs.readFileSync(RUNTIME_FILE, 'utf8')
  assert.match(source, /\bimport\s*\(\s*['"]\.\.\/application\/routes\/index\.js['"]\s*\)/,
    'runtime must lazy-load the route registry')
  assert.doesNotMatch(source,
    /(?:^|\n)\s*import\s+(?:[^;'"]*?\s+from\s+)?['"]\.\.\/application\/routes\/index\.js['"]/,
    'runtime must not statically import the route registry')
})

test('tools.js stays a thin adapter over the application tool operations service', () => {
  const file = path.join(LIB_DIR, 'tools.js')
  const source = fs.readFileSync(file, 'utf8')
  for (const specifier of importSpecifiers(source)) {
    const target = relativeTarget(file, specifier)
    if (!target) continue
    const relative = repoRelative(target)
    assert.equal(SERVICE_PROHIBITED_DEPENDENCIES.has(relative), false,
      `lib/tools.js directly imports ${relative}`)
    assert.notEqual(relative, 'lib/graph.js', 'lib/tools.js must reach graph operations through application services')
    assert.notEqual(relative, 'lib/lexicon-scope.js', 'lib/tools.js must reach lexicon operations through application services')
  }
})

test('child agent creation stays behind lib/host capability adapters', () => {
  const offenders = []
  for (const file of filesUnder(LIB_DIR)) {
    const relative = repoRelative(file)
    if (relative.startsWith('lib/host/') || relative === 'lib/client.js' || relative.startsWith('lib/client-src/')) continue
    const source = fs.readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1')
    if (/\bagents\.(?:create|createFromData)\s*\(|\bsessionData\.create\s*\(/.test(source)) {
      offenders.push(relative)
    }
  }
  assert.deepEqual(offenders, [], 'child agent creation must use host/compat.js createConsolidationAgent')
})
