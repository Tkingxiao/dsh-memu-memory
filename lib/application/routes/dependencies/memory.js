import {
  effectiveScope,
  getLibrary,
  getSessionBinding,
  listLibraries,
  loadPrivateIndex,
  readGlobalIndex,
  readPrivateIndex,
} from '../../../state.js'
import {
  decayStrength,
  globalSetStatus,
  importMemories,
  isMemoryEligible,
  privateRemember,
  privateUpdate,
  recordImportBatch,
  revertImportBatch,
  visibleToSession,
} from '../../../memory.js'
import { statsView } from '../../../stats.js'
import { graphDomain, graphExport, restoreGraphData } from '../../../graph.js'
import {
  attachmentPreview,
  exportMediaBundle,
  getAttachment,
  importMediaBundle,
  rollbackImportedMediaBlobs,
} from '../../../media.js'
import { warn } from '../../../paths.js'
import { pageIndexSources } from '../../../index-pages.js'
import { assertLibraryAccess } from '../../../integration-access.js'
import { payloadLibraryId, requireAuthorizedSessionScope } from '../../../rpc-auth.js'
import { execFor, requireSessionId, rpcErrorMessage } from './shared.js'
import { lexiconApi, lexiconTermVisibleToSession, mergeLexiconImport } from './lexicon-support.js'

export const MEMORY_ROUTE_DEPENDENCIES = Object.freeze({
  listLibraries,
  getLibrary,
  getSessionBinding,
  loadPrivateIndex,
  readPrivateIndex,
  readGlobalIndex,
  effectiveScope,
  privateUpdate,
  privateRemember,
  globalSetStatus,
  decayStrength,
  importMemories,
  recordImportBatch,
  revertImportBatch,
  visibleToSession,
  isMemoryEligible,
  statsView,
  graphDomain,
  graphExport,
  restoreGraphData,
  getAttachment,
  attachmentPreview,
  exportMediaBundle,
  importMediaBundle,
  rollbackImportedMediaBlobs,
  warn,
  pageIndexSources,
  assertLibraryAccess,
  payloadLibraryId,
  requireAuthorizedSessionScope,
  execFor,
  requireSessionId,
  rpcErrorMessage,
  lexiconApi,
  lexiconTermVisibleToSession,
  mergeLexiconImport,
})
