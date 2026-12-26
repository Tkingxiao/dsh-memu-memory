import { effectiveScope, getSessionBinding, loadGlobalIndex, readGlobalIndex } from '../../../state.js'
import {
  appliesToDomain,
  decayStrength,
  globalList,
  isMemoryEligible,
  resolveLibrary,
  visibleToSession,
} from '../../../memory.js'
import {
  confirmEntities,
  createEntity,
  deleteEntity,
  getGraph,
  getGraphOverview,
  getRelationship,
  linkEntries,
  listEntities,
  mergeEntities,
  purgeAutoLinks,
  renameEntity,
  restoreGraphData,
  setEntityMergeRejection,
  suggestEntityMerges,
  suggestEntityMergeReviews,
  unlinkEntry,
  updateRelationship,
} from '../../../graph.js'
import {
  generateAnchorCandidates,
  getAnchorCandidateEvidence,
  resetAnchorCandidatesCache,
  resolveAnchorReview,
} from '../../../auto-link/candidates.js'
import { refreshPrivateAutoLinks } from '../../../private-links.js'
import { refreshEntityMentions } from '../../../auto-link/apply.js'
import { clearSuppression, suppressionSet } from '../../../auto-link/suppression.js'
import { warn } from '../../../paths.js'
import { entityReviewRead, execFor, graphArgs, requireSessionId } from './shared.js'
import { globalGraphApi } from './global-graph.js'

export const GRAPH_ROUTE_DEPENDENCIES = Object.freeze({
  getSessionBinding,
  loadGlobalIndex,
  readGlobalIndex,
  effectiveScope,
  globalList,
  decayStrength,
  appliesToDomain,
  visibleToSession,
  isMemoryEligible,
  resolveLibrary,
  getGraph,
  getGraphOverview,
  listEntities,
  createEntity,
  confirmEntities,
  renameEntity,
  deleteEntity,
  mergeEntities,
  suggestEntityMerges,
  suggestEntityMergeReviews,
  setEntityMergeRejection,
  linkEntries,
  unlinkEntry,
  purgeAutoLinks,
  getRelationship,
  updateRelationship,
  generateAnchorCandidates,
  resetAnchorCandidatesCache,
  getAnchorCandidateEvidence,
  resolveAnchorReview,
  refreshPrivateAutoLinks,
  refreshEntityMentions,
  clearSuppression,
  suppressionSet,
  warn,
  execFor,
  requireSessionId,
  graphArgs,
  entityReviewRead,
  globalGraphApi,
})
