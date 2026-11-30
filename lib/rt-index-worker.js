import { parentPort, workerData } from 'node:worker_threads'
import { createRtIndex } from './rt-index/reader.js'

process.env.DSH_MEMU_HOME = workerData.home
process.env.DSH_MEMU_MEMORY_HOME = workerData.home
const { readPrivateIndex, readGlobalIndex, indexDataRevision } = await import('./state.js')
try {
  const index = workerData.libraryId === null ? readGlobalIndex() : readPrivateIndex(workerData.libraryId)
  const revision = indexDataRevision(index)
  if (workerData.revision !== null && revision !== workerData.revision) parentPort.postMessage({ ok: false, code: 'RT_SOURCE_CHANGED' })
  else {
    const controller = createRtIndex({ directory: workerData.directory, libraryId: workerData.libraryId, mode: 'on', logger: { warn() {} } })
    const source = { index, revision, count: Object.keys(index.entries).length }
    if (source.count < workerData.minimum || (workerData.onlyIfNeeded && controller.validate(source).ok)) {
      parentPort.postMessage({ ok: true, skipped: true, revision })
    } else {
      const result = controller.rebuild(source)
      parentPort.postMessage({ ok: result.ok, code: result.code, revision })
    }
  }
} catch { parentPort.postMessage({ ok: false, code: 'RT_BUILD_FAILED' }) }
