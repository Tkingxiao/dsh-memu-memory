import { backupDatabases, getLibrary, readPrivateIndex } from '../../../state.js'
import {
  globalDelete,
  globalSetStatus,
  privateArchive,
  privateDelete,
  previewDelete,
  restoreDeleted,
  visibleToSession,
} from '../../../memory.js'
import { requestPrivateConsolidation } from '../../../private.js'
import {
  cancelCurationJob,
  getCurationJob,
  listCurationJobs,
  startGlobalCuration,
} from '../../../curator.js'
import { requireAuthorizedSessionScope } from '../../../rpc-auth.js'
import { execFor, requireSessionId } from './shared.js'

export const MAINTENANCE_ROUTE_DEPENDENCIES = Object.freeze({
  getLibrary,
  readPrivateIndex,
  backupDatabases,
  privateArchive,
  privateDelete,
  previewDelete,
  restoreDeleted,
  globalSetStatus,
  globalDelete,
  visibleToSession,
  requestPrivateConsolidation,
  startGlobalCuration,
  getCurationJob,
  cancelCurationJob,
  listCurationJobs,
  requireAuthorizedSessionScope,
  execFor,
  requireSessionId,
})
