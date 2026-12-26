import {
  privateRemember, privateRecall, privateList, privateUpdate, privateArchive, privateArchiveMany, privateFeedback,
  privateUnpin, globalRecall, globalList, peekBinding, sessionIdOf, domainOf, formatMemoryTime,
  isDatedSalientDate, readMemoryByRef, touchAccessMany, memorySourcesFor, privateDomainFilter, visibleToSession,
  finishPrivateBatchCommits, rollbackPrivateBatchCommits, runPrivateRememberBatch,
} from '../../memory.js'
import { engineStatus, ENGINE_VERSION } from '../../builtin-engine.js'
import { getMissingVectorLibraries } from '../../local-vector-service.js'
import { redactSecrets } from '../../paths.js'
import { resolveShortMemoryRef } from '../../short-refs.js'
import { timelineRecall, readEvidenceForTool } from '../../timeline.js'
import { scopeGenerationOf } from '../../consolidation-ledger.js'
import {
  linkEntries, linkNamedEntity, updateRelationship, suggestEntityMergeReviews, holdEntityMergeReview,
  mergeEntities, setEntityMergeRejection,
} from '../../graph.js'
import { autoLinkPrivateMemories } from '../../private-links.js'
import {
  readGlobalIndex, readPrivateIndex, getSettings, listLibraries, getLibrary, loadPrivateIndex, loadGlobalIndex,
  storageHealth, syncActivity, effectiveScope,
} from '../../state.js'
import { assertLibraryAccess } from '../../integration-access.js'
import { lexiconSearch, lexiconSources } from '../../lexicon-scope.js'
import { maintenanceStatus } from '../../maintenance-ledger.js'
import { record } from '../../activity-log.js'
import { resolveMemoryAttachments } from '../../media.js'
import { bumpStats } from '../../stats.js'
import { createToolOperations } from './operations.js'

// 词典核心按需加载，避免模块加载失败影响其它工具注册；失败后允许重试。
let lexiconModulePromise = null
function lexiconApi() {
  if (!lexiconModulePromise) {
    lexiconModulePromise = import('../../lexicon.js').catch((error) => {
      lexiconModulePromise = null
      throw error
    })
  }
  return lexiconModulePromise
}

export const toolOperations = createToolOperations({
  privateRemember, privateRecall, privateList, privateUpdate, privateArchive, privateArchiveMany, privateFeedback,
  privateUnpin, globalRecall, globalList, peekBinding, sessionIdOf, domainOf, formatMemoryTime,
  isDatedSalientDate, readMemoryByRef, touchAccessMany, memorySourcesFor, privateDomainFilter, visibleToSession,
  finishPrivateBatchCommits, rollbackPrivateBatchCommits, runPrivateRememberBatch,
  engineStatus, engineVersion: ENGINE_VERSION, getMissingVectorLibraries, redactSecrets, resolveShortMemoryRef,
  timelineRecall, readEvidenceForTool, scopeGenerationOf,
  linkEntries, linkNamedEntity, updateRelationship, suggestEntityMergeReviews, holdEntityMergeReview,
  mergeEntities, setEntityMergeRejection, autoLinkPrivateMemories,
  readGlobalIndex, readPrivateIndex, getSettings, listLibraries, getLibrary, loadPrivateIndex, loadGlobalIndex,
  storageHealth, syncActivity, effectiveScope, assertLibraryAccess, lexiconSearch, lexiconSources,
  lexiconApi, maintenanceStatus, record, resolveMemoryAttachments, bumpStats,
})
