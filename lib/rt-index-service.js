import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { createRtIndex, indexLocation } from './rt-index/reader.js'
import { createBoundedCache } from './bounded-cache.js'
import { dataDir, warn } from './paths.js'
import { indexDataRevision, indexReadRevision, onIndexCommit, readPrivateIndex, readGlobalIndex, listLibrariesAll } from './state.js'
import { record } from './activity-log.js'
import { recordDiagnostic } from './diagnostics.js'
import { childEnvironment } from './local-embedding-manager.js'

const controllers = new Map()
const sources = new WeakMap()
let viewsByIndex = new WeakMap()
const views = createBoundedCache({
  name: 'rtQueryViews', maxBytes: 32 * 1024 * 1024, maxEntries: 32, ttlMs: 60000,
  sizeOf: value => value.bytes,
  onEvict(key, value) {
    const index = value.index.deref()
    if (index) viewsByIndex.get(index)?.delete(key)
  },
})
const pending = new Map()
const counters = { builds: 0, failedBuilds: 0, staleBuilds: 0, deltas: 0, fallbacks: 0, shadowQueries: 0, shadowMismatches: 0, shadowBodies: 0, shadowBodyMismatches: 0 }
Object.assign(counters, { queuedRebuilds: 0, startedBuilds: 0, skippedBuilds: 0, lastRebuildAt: null, lastRebuildError: null })
let active = null
let activeJob = null
const cancelledWorkers = new WeakSet()
let timer = null
let timerAt = 0
let closed = false
let unsubscribe = null

export const rtMode = () => ['off', 'shadow', 'on'].includes(process.env.DSH_MEMU_RT_INDEX) ? process.env.DSH_MEMU_RT_INDEX : 'shadow'
export const rtDirectory = () => path.join(dataDir(), 'rt')
const minEntries = () => Math.max(0, Number(process.env.DSH_MEMU_RT_MIN_ENTRIES) || 256)
const load = libraryId => libraryId === null ? readGlobalIndex() : readPrivateIndex(libraryId)
export const rtSource = index => {
  const revision = indexDataRevision(index)
  if (!revision) return null
  let source = sources.get(index)
  if (!source || source.revision !== revision) {
    source = { index, revision, count: Object.keys(index.entries).length }
    sources.set(index, source)
  }
  return source
}

function safeSignal(controller, info) {
  const now = Date.now()
  if (info.code === 'RT_COMPACTION_REQUIRED') {
    if (controller.lastCode !== info.code) recordDiagnostic({ code: info.code, level: 'info', scope: 'workers', source: 'rt-index', operation: 'rebuild', message: info.code, detail: { mode: rtMode() }, alert: false })
    controller.lastCode = info.code
    controller.lastFailure = info.code
    return
  }
  if (controller.lastCode !== info.code || now - controller.lastAt >= 60000) {
    controller.lastCode = info.code
    controller.lastAt = now
    warn(`derived recall ${info.code}; using source index`)
    try { record({ kind: 'system', level: 'warn', message: `derived recall fallback: ${info.code}`, detail: { component: 'rt' } }) } catch {}
  }
  controller.lastFailure = info.code
}

function controllerFor(libraryId) {
  const key = JSON.stringify([rtDirectory(), libraryId])
  let state = controllers.get(key)
  if (state) { controllers.delete(key); controllers.set(key, state); return state }
  state = { libraryId, lastAt: 0, lastCode: null, lastFailure: null }
  state.controller = createRtIndex({
    directory: rtDirectory(), libraryId, mode: 'on',
    logger: { warn() {} }, onSignal: info => safeSignal(state, info),
  })
  controllers.set(key, state)
  while (controllers.size > 32) controllers.delete(controllers.keys().next().value)
  return state
}

function schedule() {
  if (closed || active || !pending.size) return
  const nextAt = Math.min(...[...pending.values()].map(job => job.notBefore || 0))
  const at = Math.max(Date.now() + 50, nextAt)
  if (timer && timerAt <= at) return
  if (timer) clearTimeout(timer)
  timerAt = at
  timer = setTimeout(() => { timer = null; timerAt = 0; launchNext() }, Math.max(1, at - Date.now()))
  timer.unref?.()
}

function launchNext() {
  if (closed || active || !pending.size) return
  const ready = [...pending.entries()].find(([, job]) => !job.notBefore || job.notBefore <= Date.now())
  if (!ready) { schedule(); return }
  const [key, job] = ready
  pending.delete(key)
  counters.startedBuilds++
  let worker
  try {
    worker = new Worker(new URL('./rt-index-worker.js', import.meta.url), {
      workerData: job, env: childEnvironment(),
      resourceLimits: { maxOldGenerationSizeMb: 768 },
    })
  } catch {
    counters.failedBuilds++
    counters.lastRebuildAt = new Date().toISOString()
    counters.lastRebuildError = 'RT_WORKER_START_FAILED'
    const state = controllerFor(job.libraryId)
    state.nextBuildAt = Date.now() + 30000
    safeSignal(state, { code: 'RT_WORKER_START_FAILED' })
    schedule(); return
  }
  active = worker
  activeJob = job
  let replied = false
  const finish = result => {
    if (replied) return
    replied = true
    if (closed || cancelledWorkers.has(worker)) return
    counters.lastRebuildAt = new Date().toISOString()
    if (result?.ok) {
      counters.lastRebuildError = null
      const state = controllerFor(job.libraryId)
      state.lastFailure = null
      state.lastCode = null
      state.nextBuildAt = 0
      if (result.skipped) { counters.skippedBuilds++; return }
      counters.builds++
      const current = rtSource(load(job.libraryId))
      if (current && current.revision !== result.revision) {
        counters.staleBuilds++
        enqueue(job.libraryId, current)
      }
    } else if (result?.code === 'RT_SOURCE_CHANGED') {
      counters.staleBuilds++
      const current = rtSource(load(job.libraryId))
      if (current) enqueue(job.libraryId, current)
    } else {
      counters.failedBuilds++
      counters.lastRebuildError = result?.code || 'RT_BUILD_FAILED'
      const state = controllerFor(job.libraryId)
      state.nextBuildAt = Date.now() + 30000
      safeSignal(state, { code: result?.code || 'RT_BUILD_FAILED' })
    }
  }
  const settle = result => {
    try { finish(result) } catch {
      counters.failedBuilds++
      counters.lastRebuildError = 'RT_BUILD_COMPLETION_FAILED'
      safeSignal(controllerFor(job.libraryId), { code: 'RT_BUILD_COMPLETION_FAILED' })
    }
  }
  worker.on('message', settle)
  worker.on('error', () => settle({ ok: false, code: 'RT_BUILD_FAILED' }))
  worker.on('exit', () => {
    try { if (!replied) settle({ ok: false }) } finally {
      if (active === worker) { active = null; activeJob = null }
      schedule()
    }
  })
  worker.unref()
}

function enqueue(libraryId, source) {
  if (closed || rtMode() === 'off' || !source) return
  const key = JSON.stringify([rtDirectory(), libraryId])
  if (!pending.has(key)) counters.queuedRebuilds++
  pending.set(key, { directory: rtDirectory(), home: dataDir(), libraryId, revision: source.revision,
    minimum: minEntries(), onlyIfNeeded: source.revision === null, notBefore: controllers.get(key)?.nextBuildAt || 0 })
  while (pending.size > 64) pending.delete(pending.keys().next().value)
  schedule()
}

function listen() {
  if (unsubscribe) return
  closed = false
  unsubscribe = onIndexCommit(({ libraryId, before, after }) => {
    if (rtMode() === 'off') return
    const source = rtSource(after)
    const previousRevision = indexDataRevision(before)
    if (!source || source.revision === previousRevision) return
    const state = controllerFor(libraryId)
    // Do not create a tiny index merely because an unrelated write occurred.
    if (source.count < minEntries()) return
    const changedIds = []
    const removedIds = []
    for (const [id, entry] of Object.entries(after.entries)) {
      if (JSON.stringify(entry) !== JSON.stringify(before.entries[id])) changedIds.push(id)
    }
    for (const id of Object.keys(before.entries)) if (!Object.hasOwn(after.entries, id)) removedIds.push(id)
    const result = state.controller.afterCommit({ source, previousRevision, changedIds, removedIds })
    if (result.ok) counters.deltas++
    else enqueue(libraryId, source)
  })
}

/** Eligibility belongs to the caller and is evaluated before corpus statistics. */
export function getRtQueryView({ index, libraryId, cacheKey, isVisible }) {
  if (rtMode() === 'off' || !cacheKey || typeof isVisible !== 'function') return null
  const source = rtSource(index)
  if (!source) return null
  listen()
  let scoped = viewsByIndex.get(index)
  if (!scoped) { scoped = new Map(); viewsByIndex.set(index, scoped) }
  const key = JSON.stringify([rtDirectory(), libraryId, indexReadRevision(index), cacheKey, rtMode()])
  const hit = views.get(key)
  const cached = hit?.ref.deref()
  if (cached) {
    const valid = cached.view.validate(source)
    if (valid.ok) { cached.source = source; return cached }
    views.delete(key)
    scoped.delete(key)
    counters.fallbacks++
    enqueue(libraryId, source)
    return { view: null, mode: rtMode(), fallback: valid.code }
  }
  if (source.count < minEntries()) return null
  const state = controllerFor(libraryId)
  state.lastFailure = null
  const validity = state.controller.validate(source)
  if (!validity.ok) {
    counters.fallbacks++
    enqueue(libraryId, source)
    return { view: null, mode: rtMode(), fallback: validity.code }
  }
  const eligible = Object.keys(index.entries).filter(id => isVisible(index.entries[id], id))
  const dates = new Map()
  for (const id of eligible) {
    const date = index.entries[id].absolute_date
    if (date) { if (!dates.has(date)) dates.set(date, []); dates.get(date).push(id) }
  }
  const value = { source, controller: state.controller, mode: rtMode(), dates,
    view: state.controller.createView(source, { visibleIds: eligible }), fallback: null }
  scoped.set(key, value)
  const record = { ref: new WeakRef(value), index: new WeakRef(index), bytes: eligible.length * 192 + dates.size * 96 + 1024 }
  views.set(key, record)
  // Oversized views remain valid for this call, but cannot pin a second corpus.
  if (![...views.keys()].includes(key)) scoped.delete(key)
  return value
}

export function noteRtComparison(expected, actual) {
  counters.shadowQueries++
  const rows = new Map(actual.map(file => [file.name, file.lexical]))
  const equal = expected.length === actual.length && expected.every((file, i) => file.name === actual[i]?.name && rows.get(file.name) === file.lexical)
  if (!equal) {
    counters.shadowMismatches++
    warn('derived recall RT_SHADOW_MISMATCH; source result retained')
  }
  return equal
}

export function readRtBody({ index, libraryId, id }) {
  const body = String(index.entries[id]?.content || '')
  const source = rtSource(index)
  if (!source || rtMode() === 'off' || source.count < minEntries()) return body
  listen()
  const state = controllerFor(libraryId)
  const result = state.controller.readBody(source, id, { visibleIds: [id] })
  if (result.fallback) enqueue(libraryId, source)
  if (rtMode() === 'shadow') {
    counters.shadowBodies++
    if (result.body !== body) {
      counters.shadowBodyMismatches++
      safeSignal(state, { code: 'RT_SHADOW_BODY_MISMATCH' })
      state.controller.invalidate('RT_SHADOW_BODY_MISMATCH')
      enqueue(libraryId, source)
    }
    return body
  }
  return result.body
}

export function rebuildRt(libraryId) {
  const source = rtSource(load(libraryId))
  if (!source) throw new Error('RT_SOURCE_INVALID')
  counters.startedBuilds++
  const result = controllerFor(libraryId).controller.rebuild(source)
  counters.lastRebuildAt = new Date().toISOString()
  counters.lastRebuildError = result.ok ? null : result.code
  if (result.ok) {
    counters.builds++
    pending.delete(JSON.stringify([rtDirectory(), libraryId]))
  } else counters.failedBuilds++
  return result
}

export function startRtIndexService() {
  listen()
  const startup = setTimeout(() => {
    if (closed || rtMode() === 'off') return
    try {
      for (const library of listLibrariesAll().slice(0, 64)) {
        enqueue(library.id, { revision: null })
      }
      enqueue(null, { revision: null })
    } catch { safeSignal(controllerFor(null), { code: 'RT_STARTUP_SCAN_FAILED' }) }
  }, 6000)
  startup.unref?.()
  return () => { clearTimeout(startup); return closeRtIndexService() }
}

export async function closeRtIndexService() {
  closed = true
  if (timer) clearTimeout(timer)
  timer = null
  pending.clear()
  unsubscribe?.()
  unsubscribe = null
  views.clear()
  viewsByIndex = new WeakMap()
  controllers.clear()
  const worker = active
  active = null
  if (worker) await worker.terminate()
}

export async function dropRtLibrary(libraryId) {
  const key = JSON.stringify([rtDirectory(), libraryId])
  pending.delete(key)
  controllers.delete(key)
  views.clear()
  viewsByIndex = new WeakMap()
  if (active && activeJob?.libraryId === libraryId && activeJob?.directory === rtDirectory()) {
    cancelledWorkers.add(active)
    await active.terminate()
  }
}

export function rtServiceDiagnostics() {
  return { mode: rtMode(), ...counters, pending: pending.size, active: Boolean(active), views: views.stats() }
}

export { indexLocation }
