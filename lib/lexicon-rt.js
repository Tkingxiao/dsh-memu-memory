import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { createRtIndex } from './rt-index/reader.js'
import { createBoundedCache, estimateBytes } from './bounded-cache.js'
import { warn } from './paths.js'
import { childEnvironment } from './local-embedding-manager.js'
import { LEXICON_DOCUMENT_VERSION, lexiconDocumentText } from './lexicon-rt-source.js'

const counters = { viewBuilds: 0, queries: 0, sourceQueries: 0, rtQueries: 0, postingsVisited: 0,
  fallbacks: 0, signals: 0, builds: 0, skippedBuilds: 0, failedBuilds: 0, staleBuilds: 0,
  shadowQueries: 0, shadowMismatches: 0, largestViewBytes: 0, lastError: null }
const controllers = createBoundedCache({ name: 'lexiconRtControllers', maxBytes: 256 * 1024,
  maxEntries: 32, ttlMs: 300000, sizeOf: () => 4096 })
let viewsByOwner = new WeakMap()
const views = createBoundedCache({ name: 'lexiconRecall', maxBytes: 8 * 1024 * 1024,
  maxEntries: 64, ttlMs: 60000,
  sizeOf(value, key) {
    counters.largestViewBytes = Math.max(counters.largestViewBytes, value.bytes + estimateBytes(key))
    return value.bytes
  },
  onEvict(key, value) { const owner = value.owner.deref(); if (owner) viewsByOwner.get(owner)?.delete(key) },
})
const pending = createBoundedCache({ name: 'lexiconRtQueue', maxBytes: 128 * 1024, maxEntries: 32, ttlMs: 120000 })
let active = null
let timer = null
let suspended = false

export const lexiconRtMode = () => ['off', 'shadow', 'on'].includes(process.env.DSH_MEMU_RT_INDEX) ? process.env.DSH_MEMU_RT_INDEX : 'shadow'
const identity = (directory, libraryId, mode) => JSON.stringify([directory, libraryId, mode])
const codeOf = code => /^RT_[A-Z_]+$/.test(code || '') ? code : 'RT_BUILD_FAILED'

function signal(state, code) {
  code = codeOf(code)
  counters.signals++
  counters.lastError = code
  if (state.lastCode !== code || Date.now() - state.lastAt >= 60000) {
    state.lastCode = code
    state.lastAt = Date.now()
    warn(`lexicon derived recall ${code}; using canonical source; rebuild requested`)
  }
}

function controllerFor(directory, libraryId, mode) {
  const key = identity(directory, libraryId, mode)
  let state = controllers.get(key)
  if (state) return state
  state = { lastCode: null, lastAt: 0, nextBuildAt: 0 }
  state.controller = createRtIndex({ directory, libraryId, namespace: 'lexicon', mode,
    documentVersion: LEXICON_DOCUMENT_VERSION, documentText: lexiconDocumentText,
    logger: { warn() {} }, onSignal: event => signal(state, event.code) })
  if (!suspended) controllers.set(key, state)
  return state
}

function schedule() {
  if (suspended || timer || active || !pending.size) return
  timer = setTimeout(() => { timer = null; launchNext() }, 50)
  timer.unref?.()
}

function enqueue(job, state) {
  if (suspended || lexiconRtMode() === 'off' || Date.now() < (state?.nextBuildAt || 0)) return
  const key = identity(job.directory, job.libraryId, 'build')
  if (active?.key === key && active.job.revision === job.revision && (!job.force || active.job.force)) return
  const queued = pending.get(key)
  pending.set(key, { ...job, force: job.force === true || queued?.force === true })
  schedule()
}

function launchNext() {
  if (suspended || active || !pending.size) return
  if (lexiconRtMode() === 'off') { pending.clear(); return }
  const key = pending.keys().next().value
  const job = pending.get(key)
  pending.delete(key)
  if (!job) { schedule(); return }
  const state = controllerFor(job.directory, job.libraryId, lexiconRtMode())
  let worker
  try {
    worker = new Worker(new URL('./lexicon-rt-worker.js', import.meta.url), {
      workerData: job, env: childEnvironment(), execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    })
  } catch {
    counters.failedBuilds++
    state.nextBuildAt = Date.now() + 30000
    signal(state, 'RT_WORKER_START_FAILED')
    schedule()
    return
  }
  const run = { key, job, worker, timeout: null }
  active = run
  let replied = false
  function finish(result) {
    if (replied || active !== run) return
    replied = true
    clearTimeout(run.timeout)
    if (result?.ok) {
      if (result.skipped) counters.skippedBuilds++
      else counters.builds++
    } else if (result?.code === 'RT_SOURCE_CHANGED' && typeof result.revision === 'string') {
      counters.staleBuilds++
      enqueue({ ...job, revision: result.revision }, state)
    } else {
      counters.failedBuilds++
      state.nextBuildAt = Date.now() + 30000
      signal(state, result?.code)
    }
  }
  worker.on('message', finish)
  worker.on('error', () => finish({ ok: false, code: 'RT_WORKER_FAILED' }))
  worker.on('exit', () => {
    if (!replied) finish({ ok: false, code: 'RT_WORKER_EXIT' })
    clearTimeout(run.timeout)
    if (active === run) { active = null; schedule() }
  })
  run.timeout = setTimeout(() => {
    finish({ ok: false, code: 'RT_WORKER_TIMEOUT' })
    void worker.terminate()
  }, 60000)
  run.timeout.unref?.()
  worker.unref()
}

function forgetView(key, record) {
  const owner = record?.owner.deref()
  if (owner) viewsByOwner.get(owner)?.delete(key)
  views.delete(key)
}

export function invalidateLexiconRtViews(file) {
  for (const [key, record] of views) if (key.startsWith(`${file}\0`)) forgetView(key, record)
}

/** Only compact permission selections are retained; truth is weakly owned. */
export function lexiconRtPostings({ file, libraryId, owner, source, cacheKey, isVisible, tokens }) {
  const mode = suspended ? 'off' : lexiconRtMode()
  const home = path.dirname(path.dirname(file))
  const directory = path.join(home, 'rt')
  const key = `${file}\0${JSON.stringify([owner.signature, cacheKey, mode])}`
  const record = cacheKey ? views.get(key) : undefined
  let value = record?.ref.deref()
  if (!value) {
    if (record) forgetView(key, record)
    const state = controllerFor(directory, libraryId, mode)
    const view = state.controller.createView(source, { isVisible })
    value = { view, controller: state.controller, state }
    counters.viewBuilds++
    if (!suspended && cacheKey && owner.signature) {
      let owned = viewsByOwner.get(owner)
      if (!owned) { owned = new Map(); viewsByOwner.set(owner, owned) }
      owned.set(key, value)
      // Includes the source view's ID/order maps and transient derived view's
      // selection maps. Binary snapshots stay in the shared RT cache budget.
      views.set(key, { owner: new WeakRef(owner), ref: new WeakRef(value), bytes: view.size * 768 + 8192 })
      if (![...views.keys()].includes(key)) owned.delete(key)
    }
  }
  counters.queries++
  const data = value.view.size ? value.view.queryPostings(tokens)
    : { docs: new Map(), corpus: { size: 0, avgdl: 0, df: new Map() }, visited: 0, backend: 'source', fallback: null, shadow: null }
  counters[data.backend === 'rt' ? 'rtQueries' : 'sourceQueries']++
  counters.postingsVisited += data.visited || 0
  if (data.fallback) {
    counters.fallbacks++
    // A logical quarantine can outlive the first queued request/backoff. A fresh
    // worker must not validate and skip that same rejected generation forever.
    enqueue({ home, directory, libraryId, revision: source.revision, force: data.fallback === 'RT_QUARANTINED' }, value.state)
  }
  return { ...data,
    compareFinal(expected, actual) {
      const comparison = value.controller.compareFinal(expected, actual)
      counters.shadowQueries++
      if (comparison.agreement !== 1 || comparison.scoreDifferences || !comparison.orderEqual) {
        counters.shadowMismatches++
        value.controller.invalidate('RT_SHADOW_MISMATCH')
        enqueue({ home, directory, libraryId, revision: source.revision, force: true }, value.state)
      }
      return comparison
    },
  }
}

/** The process-global plugin owner resumes lazy work and owns its unload fence. */
export function startLexiconRt() {
  suspended = false
  return () => closeLexiconRt({ suspend: true })
}

/** Reset isolated callers, or fence late recalls until the next owner activation. */
export async function closeLexiconRt({ suspend = false } = {}) {
  if (suspend) suspended = true
  if (timer) clearTimeout(timer)
  timer = null
  pending.clear()
  const run = active
  active = null
  if (run) clearTimeout(run.timeout)
  views.clear()
  viewsByOwner = new WeakMap()
  controllers.clear()
  if (run) await run.worker.terminate()
}

export async function waitForLexiconRt({ timeoutMs = 20000 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (active || pending.size || timer) {
    if (Date.now() >= deadline) throw Object.assign(new Error('lexicon background rebuild timed out'), { code: 'RT_DRAIN_TIMEOUT' })
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return lexiconRtDiagnostics()
}

/** Estimates and counts only; no paths, queries, terms, contexts or definitions. */
export function lexiconRtDiagnostics() {
  const controller = controllers.stats()
  const concept = views.stats()
  const queue = pending.stats()
  const activeBytes = active ? estimateBytes(active.job) + 4096 : 0
  return { ...counters, mode: lexiconRtMode(), suspended, controller, concept, queue,
    active: Boolean(active), activeBytes,
    derivedEstimatedBytes: controller.bytes + concept.bytes + queue.bytes + activeBytes,
    derivedCacheCapBytes: controller.maxBytes + concept.maxBytes + queue.maxBytes }
}
