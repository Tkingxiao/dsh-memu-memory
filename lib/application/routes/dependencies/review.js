import {
  getLibrary,
  loadGlobalIndex,
  loadPrivateIndex,
  readPrivateIndex,
} from '../../../state.js'
import { resolveMemoryReview, visibleToSession } from '../../../memory.js'
import { undoGlobalAbsorb } from '../../../curator.js'
import { requireAuthorizedSessionScope } from '../../../rpc-auth.js'
import { requireSessionId } from './shared.js'
import { globalGraphApi, globalGraphModulePromise } from './global-graph.js'

export const REVIEW_ROUTE_DEPENDENCIES = Object.freeze({
  getLibrary,
  loadPrivateIndex,
  loadGlobalIndex,
  readPrivateIndex,
  resolveMemoryReview,
  visibleToSession,
  undoGlobalAbsorb,
  requireAuthorizedSessionScope,
  requireSessionId,
  globalGraphModulePromise,
  globalGraphApi,
})
