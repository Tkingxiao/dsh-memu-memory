// Declarative authorization policy and middleware for all RPC dispatch endpoints.
//
// Every RPC handler exported by the route modules must be registered in
// RPC_ROUTE_POLICY. Unknown endpoints fail closed before touching dispatch or
// invoking host authorization callbacks.
import { getLibrary, getSessionBinding, effectiveScope } from '../state.js'
import { GLOBAL_LEXICON_ID, ALL_LEXICON_ID } from '../lexicon.js'
import { assertLibraryAccess } from '../integration-access.js'
import { warn } from '../paths.js'
import { createCapabilityCatalog } from '../contracts/capabilities.js'

const lib = (operation) => Object.freeze({ category: 'library', operation })
const dual = (operation, globalScope, globalOperation = null) => Object.freeze({
  category: 'dual',
  operation,
  globalScope,
  ...(globalOperation ? { globalOperation } : {}),
})
const lexicon = (operation, extra = {}) => Object.freeze({ category: 'lexicon', operation, ...extra })
const session = (operation, mode, extra = {}) => Object.freeze({ category: 'session', operation, mode, ...extra })
const globalRoute = (operation) => Object.freeze({ category: 'global', operation })
const host = (operation) => Object.freeze({ category: 'host', operation })

export const RPC_ROUTE_POLICY = Object.freeze({
  // Library-addressed routes (29)
  renameLibrary: lib('rename'),
  archiveLibrary: lib('archive'),
  deleteLibrary: lib('delete'),
  restoreLibrary: lib('restore'),
  browseLibrary: lib('read'),
  getMemory: lib('read'),
  getStats: lib('read'),
  addMemory: lib('write'),
  importMemories: lib('import'),
  exportLibrary: lib('export'),
  getAttachment: lib('attachment.read'),
  browseWall: lib('read'),
  listEntities: lib('read'),
  createEntity: lib('write'),
  renameEntity: lib('write'),
  deleteEntity: lib('write'),
  mergeEntities: lib('write'),
  suggestEntityMerges: lib('read'),
  listEntityMergeReviews: lib('read'),
  setEntityMergeRejection: lib('write'),
  getAnchorCandidates: lib('read'),
  resolveAnchorReview: lib('write'),
  confirmEntities: lib('write'),
  purgeAutoLinks: lib('write'),
  clearLinkSuppression: lib('write'),
  linkEntries: lib('write'),
  unlinkEntry: lib('write'),
  getRelationship: lib('read'),
  updateRelationship: lib('write'),

  // Dual private/global routes (6)
  updateMemory: dual('write', 'explicit', 'review.manage'),
  archiveMemory: dual('archive', 'explicit', 'review.manage'),
  deleteMemory: dual('delete', 'explicit', 'review.manage'),
  listReviews: dual('read', 'when-no-library', 'review.manage'),
  resolveReview: dual('write', 'when-no-library', 'review.manage'),
  getGraph: dual('read', 'graph'),

  // Lexicon routes (7)
  lexiconList: lexicon('read', { allowAll: true }),
  lexiconSearch: lexicon('read'),
  lexiconAdd: lexicon('write'),
  lexiconUpdate: lexicon('write'),
  lexiconDelete: lexicon('write'),
  lexiconArchive: lexicon('write'),
  lexiconRestore: lexicon('write'),

  // Session-addressed routes (12)
  listPrivate: session('read', 'bound-library'),
  testRetrieval: session('read', 'bound-or-global'),
  setMemoryContext: session('write', 'optional-bound'),
  setDomain: session('write', 'optional-bound'),
  setSessionScope: session('write', 'optional-bound'),
  unbindSession: session('write', 'optional-bound'),
  initSession: session('write', 'bind-target', { allowEmptyLibrary: true }),
  setLibrary: session('write', 'bind-target', { allowEmptyLibrary: false }),
  diagnoseSession: session('read', 'host-admitted'),
  getSidebarState: session('read', 'host-admitted'),
  getSessionPromptState: session('read', 'host-admitted'),
  generatePrivate: session('write', 'host-admitted'),

  // Global read/job routes (5)
  listGlobal: globalRoute('read'),
  generateGlobal: globalRoute('write'),
  jobStatus: globalRoute('read'),
  cancelJob: globalRoute('write'),
  listJobs: globalRoute('read'),

  // Host/management routes (58)
  setMemoryIntegration: host('admin'),
  getState: host('read'),
  listFolderSessions: host('read'),
  getSettingsState: host('read'),
  listVersions: host('read'),
  listFolders: host('read'),
  setFolderPolicy: host('admin'),
  resetSettings: host('admin'),
  setSettings: host('admin'),
  applyRpProfile: host('admin'),
  listForkModelOptions: host('read'),
  discoverForkModels: host('read'),
  logClientEvent: host('write'),
  listLibraries: host('read'),
  createLibrary: host('write'),
  listArchivedLibraries: host('read'),
  listSessions: host('read'),
  setup: host('admin'),
  switchEngine: host('admin'),
  pruneEngineVersions: host('admin'),
  removeEngineVersion: host('admin'),
  getLegacyRuntimeCleanup: host('read'),
  removeLegacyRuntime: host('admin'),
  listBackups: host('read'),
  deleteBackup: host('delete'),
  restoreBackup: host('admin'),
  getPrompts: host('read'),
  addPromptDomain: host('write'),
  removePromptDomain: host('delete'),
  getMemuConfig: host('read'),
  setEmbeddingSource: host('admin'),
  saveMemuConfig: host('admin'),
  testMemuConfig: host('read'),
  getLocalVectorState: host('read'),
  downloadLocalVectorModel: host('admin'),
  selectLocalVectorModel: host('admin'),
  installLocalVectorRuntime: host('admin'),
  switchLocalVectorProfile: host('admin'),
  rollbackLocalVectorProfile: host('admin'),
  abortLocalVectorMigration: host('admin'),
  testLocalVector: host('read'),
  savePrompt: host('write'),
  resetPrompt: host('write'),
  resetAllPrompts: host('write'),
  getEngineSizes: host('read'),
  getEngine: host('read'),
  getActivityLog: host('read'),
  getConsolidationFeed: host('read'),
  clearConsolidationFailures: host('write'),
  clearActivityLog: host('delete'),
  getDiagnostics: host('read'),
  getDiagnosticReport: host('read'),
  getDiagnosticAlerts: host('read'),
  acknowledgeDiagnostics: host('write'),
  clearDiagnostics: host('delete'),
  runEnvironmentCheck: host('read'),
  repairEnvironment: host('admin'),
  getRepairOptions: host('read'),
})

export const RPC_CAPABILITIES = createCapabilityCatalog(RPC_ROUTE_POLICY)

export function hasInvalidLibraryId(payload) {
  const raw = payload?.libraryId
  return raw !== undefined && raw !== null && typeof raw !== 'string'
}

export function payloadLibraryId(payload) {
  const raw = payload?.libraryId
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'string') throw new Error('libraryId must be a string')
  return raw.trim()
}

export function routeLibraryId(_endpoint, payload) {
  if (hasInvalidLibraryId(payload)) return null
  const explicit = typeof payload?.libraryId === 'string' ? payload.libraryId.trim() : ''
  if (explicit) return explicit
  if (payload?.sessionId !== undefined) {
    if (typeof payload.sessionId !== 'string' || !payload.sessionId.trim()) return null
    return getSessionBinding(payload.sessionId.trim())?.libraryId || null
  }
  return null
}

let capabilityAbsentWarned = false

const ALLOW = Object.freeze({ allowed: true })
const deny = (reason, extra = {}) => ({ allowed: false, reason, ...extra })

async function authorizeWithCapability(connection, req, { libraryId, operation, label }) {
  if (typeof connection?.authorizeLibrary !== 'function') {
    if (!capabilityAbsentWarned) {
      capabilityAbsentWarned = true
      try {
        warn(`dsh-memu-memory: host does not implement connection.authorizeLibrary; ${label} relies on the HTTP admission guard alone (requestRejection or admit)`)
      } catch {}
    }
    return true
  }
  try {
    return (await connection.authorizeLibrary(req, { libraryId, operation })) === true
  } catch {
    return false
  }
}

async function authorizeGlobalReview(connection, req, payload, operation = 'review.manage') {
  if (payload?.sessionId !== undefined) {
    if (typeof payload.sessionId !== 'string' || !payload.sessionId.trim()) return deny('invalid-session-id')
    const binding = getSessionBinding(payload.sessionId.trim())
    const allowed = Boolean(binding && effectiveScope(binding).useGlobal !== false && !binding.memoryIntegration)
    return allowed ? ALLOW : deny('global-review-denied')
  }
  const ok = await authorizeWithCapability(connection, req, { libraryId: null, operation, label: 'global review queue' })
  return ok ? ALLOW : deny('capability-denied')
}

function authorizeGlobalLexicon(payload) {
  if (payload?.sessionId === undefined) return ALLOW
  if (typeof payload.sessionId !== 'string' || !payload.sessionId.trim()) return deny('invalid-session-id')
  const binding = getSessionBinding(payload.sessionId.trim())
  if (!binding || binding.memoryIntegration) return deny('global-lexicon-denied')
  return effectiveScope(binding).useGlobal !== false ? ALLOW : deny('global-lexicon-disabled')
}

export async function authorizeTargetLibrary(connection, req, payload, libraryId, operation) {
  if (payload?.sessionId !== undefined) {
    if (typeof payload.sessionId !== 'string' || !payload.sessionId.trim()) return deny('invalid-session-id')
    if (!libraryId) return deny('missing-library-id')
    const binding = getSessionBinding(payload.sessionId.trim())
    if (!(binding?.libraryId && binding.libraryId === libraryId)) return deny('session-library-mismatch')
    try { assertLibraryAccess(getLibrary(libraryId), binding) } catch { return deny('library-access-denied') }
    return ALLOW
  }
  const targetLib = libraryId ? getLibrary(libraryId) : null
  if (targetLib?.memoryIntegration && !['read', 'attachment.read', 'export'].includes(operation)) {
    return deny('integration-managed-library')
  }
  const ok = await authorizeWithCapability(connection, req, {
    libraryId,
    operation,
    label: 'library-level authorization',
  })
  return ok ? ALLOW : deny('capability-denied')
}

function authorizeSessionPolicy(connection, req, policy, payload) {
  const sessionId = typeof payload?.sessionId === 'string' && payload.sessionId.trim() ? payload.sessionId.trim() : null
  if (policy.mode === 'host-admitted') return ALLOW
  if (policy.mode === 'bound-library' || policy.mode === 'bound-or-global') {
    if (!sessionId) return deny('missing-session-id')
    const binding = getSessionBinding(sessionId)
    if (!binding) return deny('session-not-bound')
    if (policy.mode === 'bound-or-global' && payload?.scope === 'global') {
      return effectiveScope(binding).useGlobal !== false && !binding.memoryIntegration ? ALLOW : deny('global-disabled')
    }
    const explicit = typeof payload?.libraryId === 'string' ? payload.libraryId.trim() : ''
    return binding.libraryId && (!explicit || explicit === binding.libraryId) ? ALLOW : deny('session-library-mismatch')
  }
  if (policy.mode === 'optional-bound') {
    if (!sessionId) return ALLOW
    return getSessionBinding(sessionId) ? ALLOW : deny('session-not-bound')
  }
  if (policy.mode === 'bind-target') {
    if (!sessionId) return deny('missing-session-id')
    const binding = getSessionBinding(sessionId)
    if (binding?.memoryIntegration) return deny('integration-managed-session')
    const explicit = typeof payload?.libraryId === 'string' ? payload.libraryId.trim() : ''
    if (!explicit) return policy.allowEmptyLibrary ? ALLOW : deny('missing-library-id')
    if (!getLibrary(explicit)) return ALLOW
    try { assertLibraryAccess(getLibrary(explicit), binding) } catch { return deny('library-access-denied') }
    return authorizeWithCapability(connection, req, {
      libraryId: explicit,
      operation: 'write',
      label: 'session library binding change',
    }).then((ok) => (ok ? ALLOW : deny('capability-denied')))
  }
  return deny('unknown-session-policy')
}

export async function authorizeRpcRequest(connection, req, endpoint, payload, libraryId = routeLibraryId(endpoint, payload)) {
  if (!Object.hasOwn(RPC_ROUTE_POLICY, endpoint)) {
    return deny('unknown-endpoint', { unknownEndpoint: true })
  }
  if (hasInvalidLibraryId(payload)) return deny('invalid-library-id')

  const policy = RPC_ROUTE_POLICY[endpoint]
  if (policy.category === 'dual') {
    if (policy.globalScope === 'explicit' && payload?.scope === 'global') {
      if (String(payload?.libraryId || '').trim()) return deny('global-scope-conflict')
      return authorizeGlobalReview(connection, req, payload, policy.globalOperation || 'review.manage')
    }
    if (policy.globalScope === 'when-no-library' && !String(payload?.libraryId || '').trim()) {
      return authorizeGlobalReview(connection, req, payload, policy.globalOperation || 'review.manage')
    }
    if (policy.globalScope === 'graph' && payload?.scope === 'global') {
      if (payload?.sessionId !== undefined) {
        if (typeof payload.sessionId !== 'string' || !payload.sessionId.trim()) return deny('invalid-session-id')
        const binding = getSessionBinding(payload.sessionId.trim())
        if (!binding) return deny('session-not-bound')
        const explicitLib = typeof payload.libraryId === 'string' ? payload.libraryId.trim() : ''
        if (explicitLib && binding.libraryId !== explicitLib) return deny('session-library-mismatch')
      }
      return ALLOW
    }
    return authorizeTargetLibrary(connection, req, payload, libraryId, policy.operation)
  }

  if (policy.category === 'lexicon') {
    if (libraryId === GLOBAL_LEXICON_ID) return authorizeGlobalLexicon(payload)
    if (libraryId === ALL_LEXICON_ID) {
      if (payload?.sessionId !== undefined) return deny('session-cannot-read-all-lexicon')
      const ok = await authorizeWithCapability(connection, req, {
        libraryId: null,
        operation: policy.operation,
        label: 'all-lexicon aggregate read',
      })
      return ok ? ALLOW : deny('capability-denied')
    }
    return authorizeTargetLibrary(connection, req, payload, libraryId, policy.operation)
  }

  if (policy.category === 'library') {
    return authorizeTargetLibrary(connection, req, payload, libraryId, policy.operation)
  }

  if (policy.category === 'session') {
    return authorizeSessionPolicy(connection, req, policy, payload)
  }

  if (policy.category === 'global' || policy.category === 'host') {
    return ALLOW
  }

  return deny('unhandled-policy')
}

export function requireAuthorizedSessionScope(payload, libraryId, { scope = 'private', notBoundMessage = 'session is not bound to a memory library' } = {}) {
  if (payload?.sessionId === undefined) return null
  const raw = payload?.sessionId
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('sessionId is required')
  const sessionId = raw.trim()
  const binding = getSessionBinding(sessionId)
  if (!binding) throw new Error(notBoundMessage)
  if (scope === 'global' || libraryId === GLOBAL_LEXICON_ID) {
    if (binding.memoryIntegration || effectiveScope(binding).useGlobal === false) {
      throw new Error('global memory is disabled for this conversation')
    }
    return { sessionId, binding }
  }
  const lib = getLibrary(libraryId)
  if (!lib) throw new Error('library not found')
  if (binding.libraryId !== libraryId || !effectiveScope(binding).useLibrary) {
    throw new Error('private memory is not enabled for this conversation')
  }
  assertLibraryAccess(lib, binding)
  return { sessionId, binding }
}
