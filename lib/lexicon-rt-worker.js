import { parentPort, workerData } from 'node:worker_threads'
import { createRtIndex } from './rt-index/reader.js'
import { LEXICON_DOCUMENT_VERSION, lexiconDocumentText } from './lexicon-rt-source.js'

process.env.DSH_MEMU_HOME = workerData.home
process.env.DSH_MEMU_MEMORY_HOME = workerData.home
try {
  const { loadLexiconRtSource } = await import('./lexicon.js')
  const source = loadLexiconRtSource(workerData.libraryId)
  if (!source.count) {
    parentPort.postMessage({ ok: true, skipped: true })
  } else if (source.revision !== workerData.revision) {
    parentPort.postMessage({ ok: false, code: 'RT_SOURCE_CHANGED', revision: source.revision })
  } else {
    const controller = createRtIndex({ directory: workerData.directory, libraryId: workerData.libraryId,
      namespace: 'lexicon', mode: 'on', documentVersion: LEXICON_DOCUMENT_VERSION, documentText: lexiconDocumentText,
      maxBuildBytes: 32 * 1024 * 1024, segmentDocs: 1024, logger: { warn() {} } })
    const result = !workerData.force && controller.validate(source).ok ? { ok: true, skipped: true } : controller.rebuild(source)
    const current = loadLexiconRtSource(workerData.libraryId)
    if (current.revision !== source.revision) parentPort.postMessage({ ok: false, code: 'RT_SOURCE_CHANGED', revision: current.revision })
    else parentPort.postMessage({ ok: result.ok, code: result.code, skipped: result.skipped === true })
  }
} catch (error) {
  // The canonical reader's failure is surfaced, never converted to an empty source.
  parentPort.postMessage({ ok: false, code: /^LEXICON_/.test(error?.code || '') ? 'RT_CANONICAL_READ_FAILED' : 'RT_BUILD_FAILED' })
}
