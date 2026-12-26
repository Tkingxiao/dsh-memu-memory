import { MAINTENANCE_ROUTE_DEPENDENCIES } from './dependencies/maintenance.js'

const { getLibrary, readPrivateIndex, backupDatabases, privateArchive, privateDelete, previewDelete, restoreDeleted, globalSetStatus, globalDelete, visibleToSession, requestPrivateConsolidation, startGlobalCuration, getCurationJob, cancelCurationJob, listCurationJobs, requireAuthorizedSessionScope, execFor, requireSessionId } = MAINTENANCE_ROUTE_DEPENDENCIES

const routes = {
  async generatePrivate(ctx, payload) {
    const sessionId = requireSessionId(payload)
          // Explicit button press: the user already decided this conversation is worth
          // summarizing, so the automatic "is there anything in it" gate does not apply.
          // 评测/联调可显式指定 trigger：trigger='backlog' + force=false 时走积压口径
          // （事件 ≥200 或人类回合 ≥10 才放行），用来验证水位触发本身。
          return requestPrivateConsolidation(ctx, sessionId, {
            force: payload?.force !== false,
            ...(payload?.trigger ? { trigger: String(payload.trigger) } : {}),
          })
  },
  async generateGlobal(ctx, payload) {
    const sessionId = requireSessionId(payload)
          const sessionIds = Array.isArray(payload?.sessionIds) ? payload.sessionIds : []
          return startGlobalCuration(ctx, {
            sessionIds,
            parentSessionId: sessionId,
            model: payload?.model,
          })
  },
  async jobStatus(ctx, payload) {
    const jobId = String(payload?.jobId || '')
          return getCurationJob(jobId)
  },
  async cancelJob(ctx, payload) {
    const jobId = String(payload?.jobId || '')
          return { ok: cancelCurationJob(jobId) }
  },
  async listJobs(ctx, payload) {
    return { jobs: listCurationJobs() }
  },
  async archiveMemory(ctx, payload) {
    const id = String(payload?.id || '')
          if (!id) throw new Error('memory id is required')
          if (payload?.scope === 'global') {
            if (String(payload?.libraryId || '').trim()) throw new Error('global scope takes no libraryId')
            return globalSetStatus({ id, status: 'archived' })
          }
          if (payload?.libraryId) {
            const archiveArgs = { libraryId: String(payload.libraryId), id }
            if (payload?.sessionId !== undefined) archiveArgs.exec = execFor(requireSessionId(payload))
            return privateArchive(archiveArgs)
          }
          return privateArchive({ exec: execFor(requireSessionId(payload)), id })
  },
  async deleteMemory(ctx, payload) {
    // Deliberately library-scoped and never session-scoped: the browser is the only
          // caller, and a model-driven delete with no library argument would be one
          // hallucinated id away from erasing a memory it never read.
          const id = String(payload?.id || '')
          if (!id) throw new Error('memory id is required')
          // 全局删除走显式 scope:'global'（管理面鉴权）：没有私有库目标，也没有
          // preview/restore 撤销缓冲——安全网是两段确认 + 删除前整库备份。
          if (payload?.scope === 'global') {
            if (String(payload?.libraryId || '').trim()) throw new Error('global scope takes no libraryId')
            if (payload?.preview === true || payload?.restore === true) throw new Error('global delete has no preview/restore buffer; it is guarded by two-step confirmation and a fresh backup')
            if (payload?.confirmed !== true) throw new Error('permanently deleting a memory requires explicit confirmation')
            const safety = await backupDatabases()
            return { ...await globalDelete({ id }), safety }
          }
          const libraryId = String(payload?.libraryId || '')
          if (!libraryId) throw new Error('libraryId is required')
          if (!getLibrary(libraryId)) throw new Error('library not found')
          const deleteScope = requireAuthorizedSessionScope(payload, libraryId)
          const deleteExec = deleteScope ? execFor(deleteScope.sessionId) : undefined
          // Preview and permanent delete act on the LIVE index entry, so the route
          // can reject an invisible id before touching storage. Restore acts on the
          // deleted-stash entry instead; the service re-checks visibility against
          // that stash entry (assertEntryAccess) before restoring it. Skipping the
          // live-index read for restore is what lets a session-scoped restore reach
          // that guard at all — the live row is already gone.
          if (deleteScope && payload?.restore !== true) {
            const entry = readPrivateIndex(libraryId).entries[id]
            if (!entry || !visibleToSession(entry, deleteScope.sessionId, deleteScope.binding)) throw new Error('unknown memory')
          }
          const scopedArgs = { libraryId, id, ...(deleteExec ? { exec: deleteExec } : {}) }
          if (payload?.preview === true) return previewDelete(scopedArgs)
          if (payload?.restore === true) return restoreDeleted(scopedArgs)
          const entry = readPrivateIndex(libraryId).entries[id]
          if (!entry || !['archived', 'suppressed', 'expired'].includes(entry.status)) throw new Error('only archived memories can be deleted permanently; archive it first')
          // Same gate every other irreversible operation in this file uses. The status check
          // above is a lifecycle rule, not consent: a caller that reached this line by
          // accident should not be able to erase a memory just because it happened to be
          // archived. Order matters — keeping this after the status check preserves the
          // "archive it first" refusal old callers depend on.
          if (payload?.confirmed !== true) throw new Error('permanently deleting a memory requires explicit confirmation')
          const safety = await backupDatabases()
          return { ...await privateDelete(scopedArgs), safety }
  },
}

export const maintenanceRoutes = Object.freeze(routes)