import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-write-service-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const calls = []
const backendRows = new Map()
const backendKey = (db, name) => `${db}\u0000${name}`
let commitHook = null
let forgetHook = null

const backend = {
  async commit(args) {
    calls.push({ op: 'commit', ...args })
    if (commitHook) await commitHook(args)
    for (const file of args.payload?.recall_files || []) backendRows.set(backendKey(args.db, file.name), file)
    return { ok: true }
  },
  async retrieve() {
    return { files: [], segments: [], resources: [], raw: null }
  },
  async forget(args) {
    calls.push({ op: 'forget', ...args })
    if (forgetHook) {
      const result = await forgetHook(args)
      if (result !== undefined) return result
    }
    backendRows.delete(backendKey(args.db, args.name))
    return { deleted: 1 }
  },
  async listFiles() { return [] },
}

globalThis.__memoryWriteServiceBackend = backend
const engineSource = 'const bridge = globalThis.__memoryWriteServiceBackend; export const commit = bridge.commit, retrieve = bridge.retrieve, forget = bridge.forget, listFiles = bridge.listFiles, closeMemuResident = () => 0, prewarmMemuResident = async () => false, memoryCommitPayload = (files) => ({ recall_files: (files || []).map(f => ({ name: f.name, track: "memory", description: String(f.description ?? "").slice(0, 180), content: String(f.content ?? "") })), resource: [], user: {} });'
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './memu.js') {
      return { url: 'data:text/javascript,' + encodeURIComponent(engineSource), shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

const state = await import('../lib/state.js')
const vp = await import('../lib/vector-profile.js')
const paths = await import('../lib/paths.js')
const memory = await import('../lib/memory.js')
const { createMemoryService } = await import('../lib/application/memory-service.js')
const profile = vp.profileFromCatalog('bge-small-zh-v1.5-int8')
const activeFile = vp.vectorActiveFile()
let serial = 0

function entry(content, extra = {}) {
  return {
    status: 'active',
    title: content,
    content,
    layer: 'long_term',
    strength: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...extra,
  }
}

function fixture(entries = {}) {
  serial += 1
  const sessionId = 'write-service-' + serial
  const cwd = path.join(home, 'project-' + serial)
  const binding = state.ensureSession(sessionId, { cwd, agentPreset: 'coding' })
  state.setSessionBinding(sessionId, { useLibrary: true, useGlobal: true, domainOverride: 'coding' })
  state.savePrivateIndex(binding.libraryId, { entries })
  return {
    sessionId,
    libraryId: binding.libraryId,
    exec: { agent: { session: { header: { id: sessionId, cwd, agentPreset: 'coding' } } } },
  }
}

function activate(libraryIds = []) {
  const databases = vp.buildDatabaseSet({ profile, generation: 1, libraryIds })
  fs.mkdirSync(path.join(home, 'libraries'), { recursive: true })
  for (const row of [databases.global, ...Object.values(databases.libraries)]) {
    fs.writeFileSync(vp.resolveVectorPath(row.path), '')
  }
  vp.updateVectorStateSync(current => ({
    ...current,
    generation: 1,
    requested: null,
    pending: null,
    active: { status: 'active', generation: 1, fingerprint: profile.fingerprint, profile, databases },
  }))
}

test.beforeEach(() => {
  fs.rmSync(activeFile, { force: true })
  state.updateSettings({ memoryBackend: 'api', vectorSource: 'local', relevanceThreshold: 0 })
  state.saveGlobalIndex({ entries: {} })
  calls.length = 0
  backendRows.clear()
  commitHook = null
  forgetHook = null
  paths.setWarnSink(() => {})
})

test.after(() => {
  hooks.deregister()
  delete globalThis.__memoryWriteServiceBackend
  paths.setWarnSink(null)
  fs.rmSync(home, { recursive: true, force: true })
})

test('memory.js re-exports the shared write queue used by drainPrivateWrites', async () => {
  const f = fixture()
  activate([f.libraryId])
  let release
  let entered
  const gate = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { entered = resolve })
  let batchToken = null
  const batch = memory.runPrivateRememberBatch(f.libraryId, async (token) => {
    batchToken = token
    entered()
    await gate
  })
  await started
  let drained = false
  const waiting = memory.drainPrivateWrites(f.libraryId).then(() => { drained = true })
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(drained, false, 'drain waits while the same-library batch holds the queue')
  release()
  await batch
  await waiting
  assert.equal(drained, true)
  memory.finishPrivateBatchCommits(batchToken)
})

test('failed batch index save rolls back backend rows through the shared service state', async () => {
  const f = fixture({ 'mem-target': entry('target fact') })
  activate([f.libraryId])
  let injected = false
  commitHook = async () => {
    if (injected) return
    injected = true
    state.updatePrivateIndex(f.libraryId, index => {
      index.entries['mem-target'].content = 'concurrent change'
    })
  }
  let batchToken = null
  await assert.rejects(
    memory.runPrivateRememberBatch(f.libraryId, async (token) => {
      batchToken = token
      await memory.privateRemember({
        exec: f.exec, title: 'batch fact', content: 'batch fact content',
        conflictsWith: 'mem-target', batchToken: token,
      })
    }),
    error => error?.code === 'DSH_MEMU_CONCURRENT_MODIFICATION' || /changed concurrently/i.test(error?.message || ''),
  )
  assert.ok(calls.some(call => call.op === 'commit'), 'the backend row was committed before the batch save')
  assert.equal(backendRows.size, 1)
  assert.ok(!Object.values(state.loadPrivateIndex(f.libraryId).entries).some(row => row.title === 'batch fact'))
  await memory.rollbackPrivateBatchCommits(batchToken)
  assert.ok(calls.some(call => call.op === 'forget'), 'rollback deletes the committed backend row')
  assert.equal(backendRows.size, 0)
  assert.equal(state.loadPrivateIndex(f.libraryId).entries['mem-target'].content, 'concurrent change')
})

test('finishPrivateBatchCommits drops the token so a later rollback leaves committed rows alone', async () => {
  const f = fixture()
  activate([f.libraryId])
  let batchToken = null
  let written = null
  await memory.runPrivateRememberBatch(f.libraryId, async (token) => {
    batchToken = token
    written = await memory.privateRemember({ exec: f.exec, title: 'committed batch fact', content: 'committed batch fact', batchToken: token })
  })
  memory.finishPrivateBatchCommits(batchToken)
  const forgets = calls.filter(call => call.op === 'forget').length
  await memory.rollbackPrivateBatchCommits(batchToken)
  assert.equal(calls.filter(call => call.op === 'forget').length, forgets)
  assert.equal(backendRows.size, 1)
  assert.ok(state.loadPrivateIndex(f.libraryId).entries[written.id])
})

test('createMemoryService requires explicit backend adapters and only defers managed-local failures', async () => {
  assert.throws(() => createMemoryService(), /requires commit and forget/)
  const service = createMemoryService({
    commit: async () => { throw new Error('engine unavailable') },
    forget: async () => ({ deleted: 0 }),
  })
  const deferred = await service.commitPrivatePayload({
    payload: { recall_files: [] }, route: 'managed-local', db: 'test.db', libraryId: 'lib-write-service', id: 'mem-write-service',
  })
  assert.equal(deferred.committedDb, null)
  assert.equal(deferred.result.deferred, true)
  assert.match(deferred.warning, /engine unavailable/)
  await assert.rejects(
    () => service.commitPrivatePayload({
      payload: { recall_files: [] }, route: 'remote-api', db: 'test.db', libraryId: 'lib-write-service', id: 'mem-write-service',
    }),
    /engine unavailable/,
  )
})
