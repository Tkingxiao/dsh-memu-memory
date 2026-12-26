import {
  archiveLibrary,
  backupDatabases,
  createLibrary,
  deleteLibrary,
  getLibrary,
  getSessionBinding,
  libraryScopeMissing,
  listArchivedLibraries,
  listLibraries,
  loadPrivateIndex,
  renameLibrary,
  restoreLibrary,
} from '../../../state.js'
import { visibleToSession } from '../../../memory.js'
import { graphDomain } from '../../../graph.js'
import { attachmentPreview } from '../../../media.js'
import { requireAuthorizedSessionScope } from '../../../rpc-auth.js'
import { execFor, requireSessionId } from './shared.js'
import { privateListView } from './memory-view.js'
import { archivedLibraryView, libraryView } from './library-view.js'

export const LIBRARY_ROUTE_DEPENDENCIES = Object.freeze({
  listLibraries,
  listArchivedLibraries,
  getLibrary,
  createLibrary,
  renameLibrary,
  archiveLibrary,
  deleteLibrary,
  restoreLibrary,
  libraryScopeMissing,
  getSessionBinding,
  loadPrivateIndex,
  backupDatabases,
  visibleToSession,
  graphDomain,
  attachmentPreview,
  requireAuthorizedSessionScope,
  execFor,
  requireSessionId,
  privateListView,
  libraryView,
  archivedLibraryView,
})
