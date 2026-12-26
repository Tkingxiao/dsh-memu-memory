import { ENGINE_VERSION, engineStatus, fetchAvailableVersions } from '../../../builtin-engine.js'
import {
  createLibrary,
  DEFAULT_SETTINGS,
  deleteSessionBinding,
  effectiveScope,
  ensureLibraryForCwd,
  ensureSession,
  getLibrary,
  getPromptDomains,
  getSessionBinding,
  getSettings,
  getWorkspacePolicy,
  listLibraries,
  loadGlobalIndex,
  loadPrivateIndex,
  loadState,
  markReinjectPending,
  memoryRevision,
  memoryStamp,
  normalizeCwd,
  noteMemoryBeat,
  readGlobalIndex,
  readPrivateIndex,
  releaseInjected,
  setSessionBinding,
  setWorkspacePolicy,
  storageHealth,
  updateSettings,
} from '../../../state.js'
import {
  appliesToDomain,
  decayStrength,
  describeDomainScope,
  domainIsolationEnabled,
  domainOf,
  entryInDomainScope,
  isMemoryEligible,
  privateList,
  visibleToSession,
} from '../../../memory.js'
import { normalizeMemoryContext } from '../../../context.js'
import {
  discoverForkModels,
  listHostModelOptions,
  redactConsolidationSettings,
} from '../../../fork-model.js'
import { listRecentCurationJobs } from '../../../curator.js'
import { hostSurface } from '../../../host-surface.js'
import { workspaceDirectories } from '../../../host/index.js'
import { maybeMigrateLibraries } from '../../../migrate.js'
import { getPromptStates } from '../../../prompts.js'
import { recallCacheStats } from '../../../recall-cache.js'
import { graphAdjacencyDiagnostics } from '../../../graph-adjacency-index.js'
import { diagnosticGraphAdjacency } from '../../../diagnostic-context.js'
import { getMemuConfig, getSummaryConfig } from '../../../memu-config.js'
import { getLocalVectorState } from '../../../local-vector-service.js'
import { refreshPrivateAutoLinks } from '../../../private-links.js'
import { record } from '../../../activity-log.js'
import { warn } from '../../../paths.js'
import { pageIndexSources } from '../../../index-pages.js'
import { integrationViews, setIntegrationConnection } from '../../../integration-service.js'
import { assertLibraryAccess } from '../../../integration-access.js'
import { RP_TUNING_PROFILE } from '../../../rp-profile.js'
import { SETTINGS_ALLOWED_KEYS, SETTINGS_RESETTABLE_KEYS } from '../../../settings-schema.js'
import { legacyRuntimeStatus } from '../../../legacy-runtime.js'
import { bindingView, execFor, requireSessionId } from './shared.js'
import { archivedLibraryView, folderView, libraryView } from './library-view.js'
import { engineView, promptMeta } from './presenters.js'
import { readSessionTitles, recentSessions, sessionCatalog } from './session-view.js'

export const SESSION_ROUTE_DEPENDENCIES = Object.freeze({
  ENGINE_VERSION,
  engineStatus,
  fetchAvailableVersions,
  DEFAULT_SETTINGS,
  getSettings,
  updateSettings,
  loadState,
  listLibraries,
  getLibrary,
  createLibrary,
  getSessionBinding,
  setSessionBinding,
  ensureSession,
  ensureLibraryForCwd,
  deleteSessionBinding,
  releaseInjected,
  markReinjectPending,
  loadPrivateIndex,
  loadGlobalIndex,
  readPrivateIndex,
  readGlobalIndex,
  normalizeCwd,
  getWorkspacePolicy,
  setWorkspacePolicy,
  storageHealth,
  effectiveScope,
  getPromptDomains,
  memoryRevision,
  memoryStamp,
  noteMemoryBeat,
  privateList,
  domainOf,
  decayStrength,
  appliesToDomain,
  domainIsolationEnabled,
  entryInDomainScope,
  describeDomainScope,
  visibleToSession,
  isMemoryEligible,
  normalizeMemoryContext,
  listHostModelOptions,
  discoverForkModels,
  redactConsolidationSettings,
  listRecentCurationJobs,
  hostSurface,
  workspaceDirectories,
  maybeMigrateLibraries,
  getPromptStates,
  recallCacheStats,
  graphAdjacencyDiagnostics,
  diagnosticGraphAdjacency,
  getMemuConfig,
  getSummaryConfig,
  getLocalVectorState,
  refreshPrivateAutoLinks,
  record,
  warn,
  pageIndexSources,
  integrationViews,
  setIntegrationConnection,
  assertLibraryAccess,
  RP_TUNING_PROFILE,
  SETTINGS_ALLOWED_KEYS,
  SETTINGS_RESETTABLE_KEYS,
  legacyRuntimeStatus,
  bindingView,
  execFor,
  requireSessionId,
  promptMeta,
  engineView,
  libraryView,
  archivedLibraryView,
  folderView,
  readSessionTitles,
  sessionCatalog,
  recentSessions,
})
