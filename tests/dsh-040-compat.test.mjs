import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import semver from 'semver'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-dsh04-compat-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const state = await import('../lib/state.js')
const graph = await import('../lib/graph.js')
const { dispatch } = await import('../lib/rpc.js')
const { runLibraryHousekeeping } = await import('../lib/cycle.js')
const { requestPrivateConsolidation } = await import('../lib/private.js')
const { restrictWorkerTools, ensureEntityReviewTools } = await import('../lib/worker-pool.js')
const { CORE_WRITE_TOOLS, WORKER_TOOL_ALLOW } = await import('../lib/consolidation-worker.js')
const { createConsolidationAgent, workspaceDirectories, workspaceMainDirectory } = await import('../lib/host/index.js')
const legacyHostCompat = await import('../lib/host-compat.js')

state.updateSettings({ consolidationReasoningEffort: 'inherit' })

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

function strictV4Receipt(range, identity) {
  const fence = '```'
  return [
    fence + 'memu-consolidation-receipt',
    JSON.stringify({
      version: 1,
      ...identity,
      status: 'completed',
      outcome: 'no_value',
      checkedRange: range,
      createdIds: [],
      updatedIds: [],
      heldIds: [],
      reasonCode: null,
      retryable: false,
    }),
    fence,
  ].join('\n')
}

function strictV4Host({ id, cwd, createFromDataError = null } = {}) {
  const rec = {
    sessionDataCreated: [],
    createFromDataCalls: [],
    agentsCreateCalls: [],
    closedData: 0,
    startProbes: 0,
    disposed: [],
    handlers: [],
  }
  const T = 1793800000000
  const events = [
    {
      type: 'user/message', seq: 0, time: T,
      data: { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'remember blue mug' }] },
      surfaceOp: 'append',
    },
    {
      type: 'assistant/message', seq: 1, time: T + 1,
      data: {
        message: {
          id: 'a-1', role: 'assistant',
          source: { kind: 'model', provider: 'mock', model: 'mock-m' },
          content: [{ type: 'text', text: 'noted' }],
        },
        turn: 0, step: 0, usage: {}, stream: [],
      },
      surfaceOp: 'append',
    },
    {
      type: 'request/header', seq: 2, time: T + 2,
      data: { header: { config: { provider: 'mock', model: 'mock-m' }, tools: WORKER_TOOL_ALLOW.map(name => ({ name })) } },
    },
    { type: 'turn/end', seq: 3, time: T + 3, data: { turn: 0, reason: { kind: 'completed' } } },
  ]
  const childAgents = new Map()
  const makeHandle = (sessionId, meta) => {
    const session = { id: sessionId, header: { id: sessionId, ...meta } }
    const agent = {
      id: sessionId,
      session,
      whenIdle: async () => {},
      followup() {
        const child = state.getSessionBinding(sessionId)
        const fromSeq = Number.isSafeInteger(child?.snapshotFromSeq) ? child.snapshotFromSeq : 0
        const throughSeq = Number.isSafeInteger(child?.snapshotThroughSeq) ? child.snapshotThroughSeq : 3
        const reply = strictV4Receipt({ fromSeq, throughSeq }, {
          jobId: child?.jobId,
          sessionId: child?.parentSessionId || id,
          libraryId: child?.libraryId,
          windowId: child?.windowId,
          snapshotHash: child?.snapshotHash,
        })
        queueMicrotask(() => {
          for (const handler of [...rec.handlers]) {
            handler(session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: reply }] }, stream: [] } })
            handler(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
          }
        })
      },
    }
    childAgents.set(sessionId, agent)
    return {
      agent,
      async dispose() {
        rec.disposed.push(sessionId)
        childAgents.delete(sessionId)
      },
    }
  }
  const sessionData = {
    async create(sessionId, meta, options) {
      rec.sessionDataCreated.push({ sessionId, meta, options })
      return {
        header: { id: sessionId, ...meta },
        inheritedEventCount: options?.inheritedEventCount ?? 0,
        seed: options?.seed,
        async close() { rec.closedData += 1 },
      }
    },
  }
  const agents = {
    // Private registry hook: a public-signature based adapter must never probe it.
    get start() {
      rec.startProbes += 1
      return () => { throw new Error('registry start is not called directly by this compatibility fixture') }
    },
    get: key => childAgents.get(key) || null,
    async create(spec) {
      rec.agentsCreateCalls.push(spec)
      if (spec?.meta?.isSeeded || spec?.parentSource !== undefined || spec?.inheritedEventCount || spec?.seed?.length) {
        const err = new Error('ctx.agents.create() starts an empty Session. Use ctx.agents.createFromData() to import or fork history.')
        err.code = 'AGENT_INVALID_OPTIONS'
        throw err
      }
      return makeHandle(spec.sessionId, spec.meta || {})
    },
    // New protocol arity: `options` is defaulted, so Function.length is 1.
    async createFromData(data, options = {}) {
      rec.createFromDataCalls.push({ data, options })
      if (createFromDataError) {
        // The host owns the data on entry and closes the writer when startup fails.
        await data.close()
        throw createFromDataError
      }
      return makeHandle(data.header.id, data.header)
    },
  }
  const sessionQuery = {
    async readSession(sessionId) {
      assert.equal(sessionId, id)
      return { session: { id, cwd, agentPreset: 'coding' }, events }
    },
  }
  return {
    rec,
    on(name, fn) {
      if (name === 'session/event') rec.handlers.push(fn)
      return () => {
        const idx = rec.handlers.indexOf(fn)
        if (idx >= 0) rec.handlers.splice(idx, 1)
      }
    },
    get(name) {
      if (name === 'agents') return agents
      if (name === 'sessionData') return sessionData
      if (name === 'sessionQuery') return sessionQuery
      return null
    },
  }
}

test('strict 0.4 agents contract: seeded consolidation routes through sessionData.create + createFromData', async () => {
  const id = 'dsh04-seeded-fork'
  const cwd = path.join(home, id)
  state.ensureSession(id, { cwd, agentPreset: 'coding' })
  const ctx = strictV4Host({ id, cwd })
  const result = await requestPrivateConsolidation(ctx, id)
  assert.equal(result.ok, true, result.error)
  assert.equal(ctx.rec.agentsCreateCalls.length, 0, 'seeded fork must not hit agents.create')
  assert.equal(ctx.rec.sessionDataCreated.length, 1)
  assert.equal(ctx.rec.createFromDataCalls.length, 1)
  assert.equal(ctx.rec.sessionDataCreated[0].meta.isSeeded, true)
  assert.equal(ctx.rec.sessionDataCreated[0].options.inheritedEventCount > 0, true)
  assert.equal('mode' in ctx.rec.createFromDataCalls[0].options, false)
  assert.equal(ctx.rec.startProbes, 0, 'public-signature detection never probes the private start hook')
})

test('strict 0.4 agents contract: unseeded entityReviewOnly calls agents.create without isSeeded', async () => {
  const id = 'dsh04-unseeded-review'
  const cwd = path.join(home, id)
  const binding = state.ensureSession(id, { cwd, agentPreset: 'coding' })
  graph.createEntity({ libraryId: binding.libraryId, name: 'River Chen' })
  graph.createEntity({ libraryId: binding.libraryId, name: 'River Chen Lin' })
  const pairs = graph.suggestEntityMerges({ libraryId: binding.libraryId }).items
  const ctx = strictV4Host({ id, cwd })
  await requestPrivateConsolidation(ctx, id, { entityReviewOnly: true, entityReviewPairs: pairs })
  assert.equal(ctx.rec.agentsCreateCalls.length, 1)
  assert.equal(Object.hasOwn(ctx.rec.agentsCreateCalls[0].meta, 'isSeeded'), false)
  assert.equal(ctx.rec.sessionDataCreated.length, 0)
  assert.equal(ctx.rec.createFromDataCalls.length, 0)
})

test('createConsolidationAgent does not double-close when the host rejects createFromData', async () => {
  const hostError = new Error('reject-boom')
  const ctx = strictV4Host({ id: 'close-check', cwd: home, createFromDataError: hostError })
  await assert.rejects(
    () => createConsolidationAgent(ctx, {
      agents: ctx.get('agents'),
      sessionId: 'child-close',
      meta: { cwd: home },
      seedEvents: [{ type: 'user/message', seq: 0 }],
      buildForkSeed: (evts, lastSeq) => ({ seeded: true, events: evts, lastSeq }),
    }),
    error => error === hostError,
  )
  assert.equal(ctx.rec.closedData, 1, 'host closes the writer once and the adapter does not double-close')
  assert.equal(ctx.rec.startProbes, 0, 'public-signature detection never probes the private start hook')
})

test('the legacy host compatibility barrel retains the same public adapter functions', () => {
  assert.equal(legacyHostCompat.createConsolidationAgent, createConsolidationAgent)
  assert.equal(legacyHostCompat.workspaceDirectories, workspaceDirectories)
  assert.equal(legacyHostCompat.workspaceMainDirectory, workspaceMainDirectory)
})

test('core modules stay dependency-free from host, storage, and application layers', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../lib')
  const core = path.join(root, 'core')
  const sourceFiles = directory => fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name)
    return entry.isDirectory() ? sourceFiles(file) : entry.name.endsWith('.js') ? [file] : []
  })
  const files = sourceFiles(core)
  assert.ok(files.length >= 12, 'core contains migrated modules and stable group exits')

  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    const imports = [...source.matchAll(/(?:from\s*|import\s*\(\s*)['"]([^'"]+)['"]/g)].map(match => match[1])
    assert.doesNotMatch(source, /\bprocess\.env\b/, path.relative(root, file) + ' reads process.env')
    assert.equal(
      imports.some(specifier => /^(?:node:)?(?:fs|child_process|sqlite|sqlite3)(?:\/|$)/.test(specifier)),
      false,
      path.relative(root, file) + ' imports an IO or runtime adapter',
    )

    for (const specifier of imports.filter(value => value.startsWith('.'))) {
      const target = path.resolve(path.dirname(file), specifier)
      const relative = path.relative(core, target)
      assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative),
        `${path.relative(root, file)} crosses out of core through ${specifier}`)
    }
  }
})

test('legacy pure-module paths re-export the migrated public functions', async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../lib')
  const paths = [
    ['text-core.js', 'core/retrieval/text-core.js'],
    ['text-similarity.js', 'core/retrieval/text-similarity.js'],
    ['text-retrieval.js', 'core/retrieval/text-retrieval.js'],
    ['tokenizer-v2.js', 'core/retrieval/tokenizer-v2.js'],
    ['curator-policy.js', 'core/retrieval/curator-policy.js'],
    ['non-model-rerank.js', 'core/recall/non-model-rerank.js'],
    ['recall-policy.js', 'core/recall/recall-policy.js'],
    ['recall-confidence.js', 'core/recall/recall-confidence.js'],
    ['temporal.js', 'core/semantics/temporal.js'],
    ['mood.js', 'core/semantics/mood.js'],
    ['host-compat.js', 'host/compat.js'],
  ]

  for (const [legacy, migrated] of paths) {
    const legacyExports = await import(pathToFileURL(path.join(root, legacy)))
    const migratedExports = await import(pathToFileURL(path.join(root, migrated)))
    assert.deepEqual(Object.keys(legacyExports).sort(), Object.keys(migratedExports).sort(), legacy)
    for (const key of Object.keys(legacyExports)) assert.equal(legacyExports[key], migratedExports[key], `${legacy}:${key}`)
  }
})

test('legacy 0.3 hosts without createFromData fall back to agents.create with seed + isSeeded', async () => {
  const calls = []
  const ctx = { get: () => null }
  const agents = {
    async create(spec) {
      calls.push(spec)
      return { agent: { id: spec.sessionId }, dispose: async () => {} }
    },
  }
  const seedEvents = [{ type: 'user/message', seq: 0 }, { type: 'assistant/message', seq: 1 }]
  await createConsolidationAgent(ctx, {
    agents,
    sessionId: 'legacy-child',
    meta: { cwd: home, origin: 'subagent' },
    seedEvents,
    buildForkSeed: (evts, lastSeq) => ({ seeded: true, events: evts, lastSeq }),
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].meta.isSeeded, true)
  assert.equal(calls[0].inheritedEventCount, 2)
  assert.deepEqual(calls[0].seed, { seeded: true, events: seedEvents, lastSeq: 1 })
})

test('environment-backed workspaceRegistry resolves directories across listFolders, listFolderSessions, and housekeeping', async () => {
  const dirMain = path.join(home, 'ws-env-main')
  const dirExtra = path.join(home, 'ws-env-extra')
  const dirRemoved = path.join(home, 'ws-env-removed')
  fs.mkdirSync(dirMain, { recursive: true })
  fs.mkdirSync(dirExtra, { recursive: true })
  fs.mkdirSync(dirRemoved, { recursive: true })

  const libMain = state.createLibrary({ name: 'env-main', cwd: dirMain })
  const libExtra = state.createLibrary({ name: 'env-extra', cwd: dirExtra })
  const libRemoved = state.createLibrary({ name: 'env-removed', cwd: dirRemoved })
  state.ensureSession('env-sess-shared-1', { cwd: dirMain })
  state.ensureSession('env-sess-shared-2', { cwd: dirMain })
  state.ensureSession('env-sess-extra-1', { cwd: dirExtra })
  state.ensureSession('env-sess-ghost', { cwd: dirMain })

  const envMap = new Map([
    ['env-1', { id: 'env-1', resources: [{ kind: 'dir', path: dirMain }, { kind: 'dir', path: dirExtra }] }],
    ['env-2', { id: 'env-2', resources: [{ kind: 'dir', path: dirMain }] }],
  ])
  const registry = {
    archivedSessionIds: [],
    environments: {
      get: (envId) => envMap.get(envId),
      mainDirectory: (envId) => envMap.get(envId)?.resources?.[0]?.path,
    },
    list: () => [
      { id: 'ws-1', title: 'Workspace One', defaultEnvironmentId: 'env-1', sessionIds: ['env-sess-shared-1', 'env-sess-extra-1'] },
      { id: 'ws-2', title: 'Workspace Two', defaultEnvironmentId: 'env-2', sessionIds: ['env-sess-shared-2'] },
    ],
  }
  assert.deepEqual(workspaceDirectories(registry, registry.list()[0]), [dirMain, dirExtra])
  assert.equal(workspaceMainDirectory(registry, registry.list()[0]), dirMain)

  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') return registry
      if (name === 'sessionQuery') {
        return {
          listSessions: async () => [
            { header: { id: 'env-sess-shared-1', cwd: dirMain }, live: true, persisted: true },
            { header: { id: 'env-sess-shared-2', cwd: dirMain }, live: true, persisted: true },
            { header: { id: 'env-sess-extra-1', cwd: dirExtra }, live: true, persisted: true },
            { header: { id: 'env-sess-ghost', cwd: dirMain }, live: false, persisted: true },
          ],
          readTitleSnapshots: async (ids) => ids.map(sessionId => ({ sessionId, status: 'fulfilled', value: {} })),
        }
      }
      return null
    },
  }

  const foldersOut = await dispatch(ctx, 'listFolders', {})
  assert.equal(foldersOut.hasRegistry, true)
  const mainFolder = foldersOut.folders.find(row => row.id === 'ws-1')
  assert.ok(mainFolder)
  assert.equal(mainFolder.path, dirMain)
  assert.equal(mainFolder.scopeKey, state.normalizeCwd(dirMain))
  assert.equal(mainFolder.libraryId, libMain.id)

  const sharedOut = await dispatch(ctx, 'listFolderSessions', { scopeKey: dirMain })
  assert.deepEqual(sharedOut.sessions.map(s => s.sessionId).sort(), ['env-sess-shared-1', 'env-sess-shared-2'])

  const extraOut = await dispatch(ctx, 'listFolderSessions', { scopeKey: dirExtra })
  assert.deepEqual(extraOut.sessions.map(s => s.sessionId), ['env-sess-extra-1'])

  const sweep = runLibraryHousekeeping(ctx, { now: Date.now() })
  assert.equal(sweep.archived.includes(libRemoved.id), true, 'removed unused folder must archive')
  assert.equal(sweep.archived.includes(libMain.id), false, 'active main environment dir must stay')
  assert.equal(sweep.archived.includes(libExtra.id), false, 'active extra environment dir must stay')
})

test('getRegistration-only tool registry resolves worker visibility for restrict and entity review', async () => {
  const registered = []
  const child = {
    id: 'get-reg-child',
    ctx: {
      tools: {
        getRegistration(name, agent) {
          assert.equal(agent, child)
          return registered.includes(name) || CORE_WRITE_TOOLS.includes(name) ? { name } : undefined
        },
        register(def) {
          registered.push(def.name)
          return () => {}
        },
        restrict({ allow }) {
          if (allow.some(name => !CORE_WRITE_TOOLS.includes(name) && !registered.includes(name))) {
            throw new Error('unknown tool')
          }
          return () => {}
        },
      },
    },
  }
  const agents = { get: id => id === child.id ? child : null }
  const restricted = await restrictWorkerTools(agents, child.id, 'parent')
  assert.deepEqual(restricted.allowed, CORE_WRITE_TOOLS)
  const review = await ensureEntityReviewTools(agents, child.id, 'parent', { attached: CORE_WRITE_TOOLS, requested: CORE_WRITE_TOOLS, partial: true })
  assert.deepEqual(review.missing, [])
  assert.deepEqual(review.attached.sort(), ['memu_private_entity_merge_decide', 'memu_private_entity_merge_suggest'])
})

test('package.json engines.dsh and peerDependencies admit 0.4.x alpha/rc/stable and reject 0.5.x', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(pkg.dsh.compatibility.dshReleases.includes('0.3.0-rc.4'))
  assert.ok(pkg.dsh.compatibility.dshReleases.includes('0.4.0-alpha.1'))
  assert.ok(pkg.dsh.compatibility.dshReleases.includes('0.4.0-rc.1'))
  assert.ok(pkg.dsh.compatibility.dshReleases.includes('0.4.1-alpha.2'))
  for (const [name, range] of [
    ['engines.dsh', pkg.engines.dsh],
    ...Object.entries(pkg.peerDependencies).filter(([k]) => k.startsWith('@deepseek-ai/dsh-')),
  ]) {
    for (const allowed of ['0.3.0-rc.4', '0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0', '0.4.1-alpha.1', '0.4.1-alpha.2']) {
      assert.equal(semver.satisfies(allowed, range), true, `${name} npm must admit ${allowed}`)
      assert.equal(semver.satisfies(allowed, range, { includePrerelease: true }), true, `${name} host must admit ${allowed}`)
    }
    for (const blocked of ['0.5.0-alpha.1', '0.5.0', '1.0.0']) {
      assert.equal(semver.satisfies(blocked, range), false, `${name} npm must reject ${blocked}`)
      assert.equal(semver.satisfies(blocked, range, { includePrerelease: true }), false, `${name} host must reject ${blocked}`)
    }
  }
  assert.equal(semver.satisfies('4.2.2-alpha.3', pkg.peerDependencies['@deepseek-ai/cordis']), true)
  assert.equal(semver.satisfies('3.20.2-alpha.3', pkg.peerDependencies['@deepseek-ai/schemastery']), true)
})
