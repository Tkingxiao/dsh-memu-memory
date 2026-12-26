import path from 'node:path'
import { indexDir, readJson, warn, writeJson } from '../paths.js'
import { record } from '../activity-log.js'
import {
  assertVectorWriteAllowed,
  enrollActiveLibrary,
  hasActiveVectorGeneration,
  readVectorState,
  withVectorWrite,
} from '../vector-profile.js'

/**
 * Application boundary for private/global memory writes.
 *
 * Owns the per-library write queue, the managed vector lease, backend payload
 * commit/compensation, remember_batch commit accounting and the import ledger.
 * The backend `commit`/`forget` adapters are injected by the composition caller
 * (`lib/memory.js`) so application code does not import the engine adapter and
 * every caller shares one queue/ledger instance.
 */
export function createMemoryService({
  commit,
  forget,
  effectiveVectorRoute,
  readPrivateIndex,
  memoryEntrySemanticHash,
  withPrivateIndexBatch,
} = {}) {
  if (typeof commit !== 'function' || typeof forget !== 'function') {
    throw new TypeError('createMemoryService requires commit and forget backend adapters')
  }

  function clampText(text, max) {
    const s = String(text || '')
    return s.length > max ? s.slice(0, max) : s
  }

  function managedVectorIntent() {
    if (effectiveVectorRoute() !== 'managed-local') return { managed: false, route: effectiveVectorRoute(), state: null, error: null }
    try {
      const state = readVectorState({ tolerateMissing: true }).state
      return { managed: true, route: 'managed-local', state, error: null }
    } catch (error) {
      return { managed: true, route: 'managed-local', state: null, error }
    }
  }

  // 引擎调用用的路由。受管路由被选中但还没有任何代际时，MemU 的 envFor 会直接拒绝
  // managed-local（"managed local vector profile is not active"），写入/删除/列举都会连带
  // 失败。这时引擎这一步按词法处理：索引照常写，等下一次迁移把历史补进向量库。
  // 召回仍按原路由走，好让侧边栏继续显示降级原因，而不是悄悄退回词法。
  function engineRoute() {
    const route = effectiveVectorRoute()
    return route === 'managed-local' && !hasActiveVectorGeneration() ? 'lexical' : route
  }

  // Serialize backend-bearing private writes across every route in this module.
  // Acquire this queue BEFORE the vector lease; neither waits while holding a
  // synchronous file lock. This is not a cross-process/backend transaction.
  const privateWriteTails = new Map()
  async function drainPrivateWrites(libraryId) { await privateWriteTails.get(libraryId) }
  async function withManagedPrivateWrite(libraryId, action) {
    const previous = privateWriteTails.get(libraryId) || Promise.resolve()
    const running = previous.then(() => withManagedPrivateWriteImpl(libraryId, action))
    const settled = running.then(() => {}, () => {})
    privateWriteTails.set(libraryId, settled)
    try { return await running } finally {
      if (privateWriteTails.get(libraryId) === settled) privateWriteTails.delete(libraryId)
    }
  }

  function assertCompensationResult(result, operation) {
    if (!result || typeof result !== 'object' || Array.isArray(result) || result.ok === false || result.error || result.parseWarning
      || (operation === 'backend compensation delete' && (!Number.isSafeInteger(result.deleted) || result.deleted < 0))) {
      throw new Error(operation + ' was not acknowledged')
    }
  }

  // The index remains authoritative. Refuse destructive repair if another index
  // writer replaced the expected pre-await entry; otherwise rebuild that old row.
  // No transaction spans these external calls: crashes/other processes can still
  // interrupt compensation. Never describe an uncertain repair as success.
  async function compensatePrivateCommit(error, { libraryId, id, route, db, expectedEntry }) {
    try {
      const current = readPrivateIndex(libraryId).entries[id]
      if (memoryEntrySemanticHash(current ?? null) !== memoryEntrySemanticHash(expectedEntry ?? null)) {
        throw new Error('memory changed before backend compensation')
      }
      const snapshot = memoryEntrySemanticHash(current ?? null)
      assertCompensationResult(await forget({ route, db, name: id }), 'backend compensation delete')
      if (current && !['pending_review', 'superseded'].includes(current.status)) {
        assertCompensationResult(await commit({ route, db, payload: {
          recall_files: [{ name: id, track: 'memory', description: clampText(current.title, 180), content: current.content }],
          resource: [], user: {},
        } }), 'backend compensation restore')
      }
      if (memoryEntrySemanticHash(readPrivateIndex(libraryId).entries[id] ?? null) !== snapshot) {
        throw new Error('memory changed during backend compensation')
      }
    } catch (compensationError) {
      const failure = new Error('private memory index write failed; backend compensation uncertain: ' + String(compensationError?.message || compensationError), { cause: error })
      failure.code = 'PRIVATE_BACKEND_COMPENSATION_FAILED'
      failure.compensationError = compensationError
      warn(failure.message)
      throw failure
    }
    throw error
  }

  // remember_batch commits each backend row before the single index save. If that
  // save never lands, every backend row added by the batch must be removed again
  // (or restored to its pre-batch content) so a retry cannot duplicate it.
  const pendingBatchCommits = new Map()
  function trackBatchCommit(batchToken, row) {
    if (!batchToken) return
    let records = pendingBatchCommits.get(batchToken)
    if (!records) { records = []; pendingBatchCommits.set(batchToken, records) }
    if (!records.some(item => item.libraryId === row.libraryId && item.id === row.id)) records.push(row)
  }

  /** Run one remember_batch serialized against all other private writes on the library. */
  function runPrivateRememberBatch(libraryId, action) {
    return withManagedPrivateWrite(libraryId, () => withPrivateIndexBatch(libraryId, action))
  }

  function finishPrivateBatchCommits(batchToken) {
    if (batchToken) pendingBatchCommits.delete(batchToken)
  }

  // Align the backend row to the authoritative on-disk index entry (never to a stale
  // batch snapshot, which would diverge from a concurrent committed batch).
  async function alignBackendToDiskIndex({ libraryId, id, route, db }) {
    const current = readPrivateIndex(libraryId).entries[id]
    assertCompensationResult(await forget({ route, db, name: id }), 'backend compensation delete')
    if (current && !['pending_review', 'superseded', 'archived', 'suppressed', 'expired'].includes(current.status)) {
      assertCompensationResult(await commit({
        route, db,
        payload: {
          recall_files: [{ name: id, track: 'memory', description: clampText(current.title, 180), content: current.content }],
          resource: [], user: {},
        },
      }), 'backend compensation restore')
    }
  }

  function noteOrphanBackendRows(libraryId, rows) {
    try {
      const ledger = readImportLedger(libraryId)
      ledger.orphanVectors = { ...(ledger.orphanVectors || {}) }
      for (const row of rows) ledger.orphanVectors[`${row.db}:${row.id}`] = row
      writeImportLedger(libraryId, ledger)
    } catch {}
  }

  async function rollbackPrivateBatchCommits(batchToken) {
    const records = batchToken ? pendingBatchCommits.get(batchToken) : null
    if (!records) return
    const remaining = []
    const failedRows = []
    for (const row of records.slice().reverse()) {
      try {
        await withManagedPrivateWrite(row.libraryId, () => alignBackendToDiskIndex(row))
      } catch (error) {
        warn(`batch backend compensation failed for ${row.id}: ${error?.message || error}`)
        remaining.push(row)
        failedRows.push(row)
      }
    }
    if (remaining.length) {
      pendingBatchCommits.set(batchToken, remaining)
      for (const row of failedRows) noteOrphanBackendRows(row.libraryId, [row])
      const failure = new Error(`batch backend compensation failed for ${remaining.length} row(s); do not retry write blindly until backend is reconciled`)
      failure.code = 'PRIVATE_BACKEND_COMPENSATION_FAILED'
      throw failure
    }
    pendingBatchCommits.delete(batchToken)
  }

  /**
   * A managed-local vector commit accelerates the index but is not its source of
   * truth. If MemU is unavailable, the JSON index still records the memory with
   * `vectorPending: true`; migration or a later backend switch can backfill it.
   * Remote API routes remain fail-closed because that backend is the store.
   */
  async function commitPrivatePayload({ payload, route, db, libraryId, id }) {
    try {
      const result = await commit({ payload, route, db })
      return { result, committedDb: db, warning: null }
    } catch (error) {
      if (route !== 'managed-local') throw error
      const warning = String(error?.message || error)
      warn(`managed vector commit deferred for ${id}: ${warning}`)
      try {
        record({
          kind: 'vector', level: 'warn', scope: 'private', libraryId,
          message: '向量提交失败，已仅写索引（待迁移补向量）',
          detail: { id, error: warning }, refs: [id],
        })
      } catch {}
      return { result: { ok: false, deferred: true, error: warning }, committedDb: null, warning }
    }
  }

  async function withManagedPrivateWriteImpl(libraryId, action) {  const intent = managedVectorIntent()
    if (!intent.managed) return action()
    // 选了本地向量、但下载完模型后从没跑过迁移（vector-active 只有 requested）：这里
    // 没有可对齐的代际，写入必须降级成索引 + 引擎，而不是把整次整理写死。召回侧一直是
    // 这个口径（local-fallback），写入侧漏了同样的降级 —— 结果就是整理跑完一条没写进来。
    if (!hasActiveVectorGeneration()) {
      warn('managed vector write degraded to index+engine: no active vector generation; run the profile switch to enable vectors')
      record({ kind: 'vector', level: 'warn', libraryId, message: '向量未激活，写入已降级为索引+引擎', detail: { reason: 'no active vector generation' } })
      return action()
    }
    return withVectorWrite(async () => {
      assertVectorWriteAllowed()
      enrollActiveLibrary(libraryId)
      return action()
    })
  }

  async function withManagedGlobalWrite(action) {
    const intent = managedVectorIntent()
    if (!intent.managed) return action()
    if (!hasActiveVectorGeneration()) {
      warn('managed vector write degraded to index+engine: no active vector generation; run the profile switch to enable vectors')
      record({ kind: 'vector', level: 'warn', scope: 'global', message: '向量未激活，全局写入已降级为索引+引擎', detail: { reason: 'no active vector generation' } })
      return action()
    }
    return withVectorWrite(() => { assertVectorWriteAllowed(); return action() })
  }

  // One import can create memories, graph entities and lexicon terms. "Undo the package"
  // has to undo all three, and the index tag alone cannot do it: entities and terms live
  // in other stores and carry no memory id. This ledger is the batch's manifest of what
  // it created — written once per import, and the only reason a revert can promise
  // "exactly this package" instead of "whatever happens to be tagged".
  //
  // `pendingForget` is the other half. The engine (MemU) is a separate store with no
  // transactions of its own, so a forget that fails there leaves a row the index no
  // longer knows about. It is recorded here rather than only warned about: a warn in a
  // log nobody reads is not a cleanup strategy, and the next revert (or the startup
  // sweep) retries it.
  const importLedgerFile = (libraryId) => path.join(indexDir(), `${libraryId}.imports.json`)

  function readImportLedger(libraryId) {
    const raw = readJson(importLedgerFile(libraryId), null)
    const batches = raw && typeof raw === 'object' && raw.batches && typeof raw.batches === 'object' && !Array.isArray(raw.batches)
      ? raw.batches
      : {}
    return { version: 1, batches, ...(raw?.orphanVectors && typeof raw.orphanVectors === 'object' ? { orphanVectors: raw.orphanVectors } : {}) }
  }

  function writeImportLedger(libraryId, ledger) {
    try {
      writeJson(importLedgerFile(libraryId), {
        version: 1, batches: ledger.batches || {},
        ...(ledger.orphanVectors && Object.keys(ledger.orphanVectors).length ? { orphanVectors: ledger.orphanVectors } : {}),
      })
      return true
    } catch (error) {
      // Fail-open on purpose: the memories still revert from the index tag, and losing
      // the ledger costs the graph/lexicon half, not the whole undo.
      warn(`import ledger for ${libraryId} could not be written: ${error?.message || error}`)
      return false
    }
  }

  return Object.freeze({
    commitPrivatePayload,
    compensatePrivateCommit,
    drainPrivateWrites,
    engineRoute,
    finishPrivateBatchCommits,
    managedVectorIntent,
    readImportLedger,
    rollbackPrivateBatchCommits,
    runPrivateRememberBatch,
    trackBatchCommit,
    withManagedGlobalWrite,
    withManagedPrivateWrite,
    withManagedPrivateWriteImpl,
    writeImportLedger,
  })
}
