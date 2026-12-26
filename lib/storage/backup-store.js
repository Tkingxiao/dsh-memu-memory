export function createBackupStore({
  createBackup,
  restoreFromBackup,
  listBackupEntries,
  deleteBackupEntry,
  flushState,
  flushIndexObservations,
  clearCaches,
  observationBuffer,
  stamp,
  loadCheckpointMaintenance = async () => {
    const { checkpointMaintenanceLedger } = await import('../maintenance-ledger.js')
    return checkpointMaintenanceLedger
  },
} = {}) {
  const required = {
    createBackup,
    restoreFromBackup,
    listBackupEntries,
    deleteBackupEntry,
    flushState,
    flushIndexObservations,
    clearCaches,
    stamp,
    loadCheckpointMaintenance,
  }
  for (const [name, value] of Object.entries(required)) {
    if (typeof value !== 'function') throw new TypeError(`backup store requires ${name}`)
  }
  if (!observationBuffer || typeof observationBuffer.pause !== 'function'
    || typeof observationBuffer.resume !== 'function') {
    throw new TypeError('backup store requires an observationBuffer')
  }

  // Observable outcome of the last backup action; see listBackupEntries().
  let lastBackupReport = null

  async function backupDatabases(options = {}) {
    // Pending bookkeeping changes live in memory for up to 50ms; a backup taken
    // before a flush would silently capture the previous state.
    let report
    try {
      const checkpointMaintenance = await loadCheckpointMaintenance()
      report = await createBackup({ ...options, flushState, checkpointMaintenance })
    } catch (error) {
      // A refusal is the safety property working, not something to swallow: a
      // database the engine could not snapshot aborts the backup, and the reason
      // has to stay visible on the same channel the panel already reads.
      lastBackupReport = {
        at: stamp(),
        action: 'create',
        status: 'failed',
        code: error?.code || null,
        error: String(error?.message || error),
        name: null,
        dir: null,
        files: 0,
        bytes: 0,
        snapshots: [],
        pruned: [],
        pruneFailed: [],
        pendingCleanup: 0,
        notice: null,
      }
      throw error
    }
    lastBackupReport = { at: stamp(), action: 'create', ...report }
    return report.dir
  }

  /** What the last backup/restore/prune did, so the outcome stays observable. */
  function lastBackupReportView() {
    return lastBackupReport ? { ...lastBackupReport } : null
  }

  /** Newest first, including entries that failed to complete (reported, never deleted). */
  function listBackups() {
    return listBackupEntries()
  }

  /** Removes one backup directory. The name is validated, never used as a path. */
  function deleteBackup(name) {
    const result = deleteBackupEntry(name)
    lastBackupReport = { at: stamp(), action: 'delete', ...result }
    return { deleted: result.deleted, status: result.status }
  }

  /**
   * Puts a backup back. The target is leased and its whole inventory is verified
   * before anything is written; the live root is saved as a safety backup next;
   * only then are files replaced. Failure leaves a recovery path: the safety
   * backup holds the state that was replaced and retention may not delete it.
   * A backup that predates the vector journal also retires the stale live
   * vector-active pointer, so recall falls back to text instead of querying
   * databases that no longer match the restored index.
   */
  async function restoreBackup(name, { beforeRestore = null, keep = undefined } = {}) {
    try { flushIndexObservations() } catch {}
    observationBuffer.pause()
    try {
      const result = await restoreFromBackup(name, { beforeRestore, flushState, clearCaches, keep })
      lastBackupReport = { at: stamp(), action: 'restore', ...result }
      return result
    } finally {
      observationBuffer.resume()
    }
  }

  return Object.freeze({
    backupDatabases,
    lastBackupReportView,
    listBackups,
    deleteBackup,
    restoreBackup,
  })
}
