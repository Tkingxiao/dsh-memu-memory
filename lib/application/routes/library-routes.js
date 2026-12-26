import { LIBRARY_ROUTE_DEPENDENCIES } from './dependencies/library.js'

const { listLibraries, listArchivedLibraries, getLibrary, createLibrary, renameLibrary, archiveLibrary, deleteLibrary, restoreLibrary, libraryScopeMissing, getSessionBinding, loadPrivateIndex, backupDatabases, visibleToSession, graphDomain, attachmentPreview, requireAuthorizedSessionScope, execFor, requireSessionId, privateListView, libraryView, archivedLibraryView } = LIBRARY_ROUTE_DEPENDENCIES

const routes = {
  async listLibraries(ctx, payload) {
    return libraryView()
  },
  async createLibrary(ctx, payload) {
    const name = String(payload?.name || '').trim()
          if (!name) throw new Error('name is required')
          return createLibrary({ name, cwd: payload?.cwd })
  },
  async renameLibrary(ctx, payload) {
    const id = String(payload?.libraryId || '')
          const targetLib = getLibrary(id)
          if (!targetLib) throw new Error('library not found')
          if (targetLib.memoryIntegration) throw new Error('MEMORY_INTEGRATION_FORBIDDEN: disconnect the memory consumer before modifying its managed library')
          return renameLibrary(id, payload?.name)
  },
  async archiveLibrary(ctx, payload) {
    const id = String(payload?.libraryId || '')
          const targetLib = getLibrary(id)
          if (!targetLib) throw new Error('library not found')
          if (targetLib.memoryIntegration) throw new Error('MEMORY_INTEGRATION_FORBIDDEN: disconnect the memory consumer before modifying its managed library')
          return { ok: archiveLibrary(id), archived: archivedLibraryView() }
  },
  async listArchivedLibraries(ctx, payload) {
    return { libraries: archivedLibraryView() }
  },
  async deleteLibrary(ctx, payload) {
    const id = String(payload?.libraryId || '')
          const targetLib = getLibrary(id)
          if (!targetLib) throw new Error('library not found')
          if (targetLib.memoryIntegration) throw new Error('MEMORY_INTEGRATION_FORBIDDEN: disconnect the memory consumer before modifying its managed library')
          if (targetLib.archived !== true) throw new Error('archive the library before deleting it')
          const safety = await backupDatabases()
          // 绑定会话还在的库默认拒绝删除（state.deleteLibrary 的新守卫）。force 只在用户
          // 显式确认过时透传：宿主没发 session/disposed 的死绑定不能变成"永远删不掉"。
          const result = deleteLibrary(id, { force: payload?.confirmed === true && payload?.force === true })
          if (!result.ok) throw new Error(result.error)
          return { ok: true, safety, archived: archivedLibraryView() }
  },
  async restoreLibrary(ctx, payload) {
    const id = String(payload?.libraryId || '')
          if (getLibrary(id)?.memoryIntegration) throw new Error('MEMORY_INTEGRATION_FORBIDDEN: disconnect the memory consumer before modifying its managed library')
          const result = restoreLibrary(id)
          if (!result.ok) throw new Error(result.error)
          // Restoring a library whose folder is really gone is allowed, but the UI has
          // to say so: it will not pick up new conversations until the path exists again.
          return { ok: true, scopeMissing: libraryScopeMissing(result.library), archived: archivedLibraryView() }
  },
  async listPrivate(ctx, payload) {
    const sessionId = requireSessionId(payload)
          const binding = getSessionBinding(sessionId)
          if (!binding) return { files: [] }
          return privateListView({ exec: execFor(sessionId) }, {
            limit: payload?.limit,
            offset: payload?.offset,
            snapshotRevision: payload?.snapshotRevision,
            previewChars: payload?.previewChars,
          })
  },
  async browseLibrary(ctx, payload) {
    const sessionId = payload?.sessionId !== undefined ? requireSessionId(payload) : undefined
          const id = String(payload?.libraryId || '') || (sessionId ? getSessionBinding(sessionId)?.libraryId || '' : '')
          if (!getLibrary(id)) throw new Error('library not found')
          const scope = sessionId !== undefined ? { exec: execFor(sessionId), libraryId: id } : { libraryId: id }
          return privateListView(scope, { limit: payload?.limit, offset: payload?.offset,
            snapshotRevision: payload?.snapshotRevision, status: payload?.status, domain: graphDomain(payload?.domain), query: payload?.query })
  },
  async getMemory(ctx, payload) {
    // One entry, for the memory wall's in-place drawer. Reading the whole library
          // just to show one card was the reason the wall used to bounce to the browser.
          const libraryId = String(payload?.libraryId || '')
          if (!libraryId) throw new Error('getMemory requires a libraryId')
          const lib = getLibrary(libraryId)
          if (!lib) throw new Error('library not found')
          const sessionScope = requireAuthorizedSessionScope(payload, libraryId)
          const id = String(payload?.id || '')
          const index = loadPrivateIndex(libraryId)
          const entry = index.entries?.[id]
          if (!entry || (sessionScope && !visibleToSession(entry, sessionScope.sessionId, sessionScope.binding))) throw new Error('unknown memory')
          return { id, libraryId, entry, attachments: attachmentPreview(libraryId, entry, sessionScope?.sessionId) }
  },
}

export const libraryRoutes = Object.freeze(routes)