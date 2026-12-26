#!/usr/bin/env node
// Real, offline managed-local QA. Production files are read only as bytes.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import http from 'node:http'
import assert from 'node:assert/strict'
import os from 'node:os'
import childProcess, { spawn, execFileSync } from 'node:child_process'
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const options = Object.fromEntries(process.argv.slice(2).map(arg => {
  const at = arg.indexOf('=')
  return [arg.slice(2, at < 0 ? undefined : at), at < 0 ? true : arg.slice(at + 1)]
}))
const hash = value => crypto.createHash('sha256').update(value).digest('hex')
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const inside = (root, file) => path.resolve(file).startsWith(path.resolve(root) + path.sep)
const json = value => JSON.stringify(value, null, 2) + '\r\n'
const list = (root, prefix = '') => fs.readdirSync(root, { withFileTypes: true }).flatMap(item => {
  assert.ok(!item.isSymbolicLink(), 'symlink not admitted')
  const relative = path.join(prefix, item.name)
  return item.isDirectory() ? list(path.join(root, item.name), relative) : [relative]
}).sort()
const inventory = root => list(root).map(file => {
  const bytes = fs.readFileSync(path.join(root, file))
  return { file: file.replaceAll('\\', '/'), bytes: bytes.length, sha256: hash(bytes) }
})
const copyVerifiedTree = (source, destination, run) => {
  source = fs.realpathSync(source)
  destination = path.resolve(destination)
  assert.ok(inside(run, destination), 'artifact copy must stay inside isolated run')
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  fs.cpSync(source, destination, { recursive: true, errorOnExist: true, force: false, dereference: false })
  const sourceFiles = inventory(source)
  assert.deepEqual(inventory(destination), sourceFiles, `isolated artifact copy differs: ${path.basename(source)}`)
  return { source, destination: fs.realpathSync(destination), files: sourceFiles.length,
    bytes: sourceFiles.reduce((sum, item) => sum + item.bytes, 0), inventorySha256: hash(JSON.stringify(sourceFiles)) }
}
const relocateVenvConfig = (venv, basePython) => {
  const file = path.join(venv, 'pyvenv.cfg')
  const source = fs.readFileSync(file, 'utf8')
  const replacements = new Map([['home', path.dirname(basePython)], ['executable', basePython]])
  const found = new Set()
  const relocated = source.replace(/^([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(.*)$/gm, (line, key) => {
    if (!replacements.has(key)) return line
    found.add(key)
    return `${key} = ${replacements.get(key)}`
  })
  assert.deepEqual([...found].sort(), [...replacements.keys()].sort(), 'venv config must contain its base Python paths')
  fs.writeFileSync(file, relocated, 'utf8')
}
const sourceManifest = root => [
  ...['lib', 'assets'].flatMap(directory => list(path.join(root, directory)).map(relative => {
    const file = path.join(directory, relative)
    const bytes = fs.readFileSync(path.join(root, file))
    return { file: file.replaceAll('\\', '/'), sha256: hash(bytes), bytes: bytes.length }
  })),
  ...['package.json', 'cordis.patch.yml'].map(file => {
    const bytes = fs.readFileSync(path.join(root, file))
    return { file, sha256: hash(bytes), bytes: bytes.length }
  }),
].sort((a, b) => a.file.localeCompare(b.file))
const compareSourceManifests = (expected, actual) => {
  const before = new Map(expected.map(item => [item.file, item.sha256]))
  const after = new Map(actual.map(item => [item.file, item.sha256]))
  const added = [...after.keys()].filter(file => !before.has(file)).sort()
  const removed = [...before.keys()].filter(file => !after.has(file)).sort()
  const changed = [...before.keys()].filter(file => after.has(file) && before.get(file) !== after.get(file)).sort()
  return { matches: added.length === 0 && removed.length === 0 && changed.length === 0, added, removed, changed }
}
const assertGenerationDatabasesIsolated = (data, generation, expected) => {
  const expectedLibraries = expected.libraries || Object.fromEntries(
    Object.entries(expected).filter(([key]) => key !== 'global')
  )
  assert.ok(inside(data, generation.global), 'global vector database must be inside isolated data')
  assert.equal(path.resolve(generation.global), path.resolve(data, expected.global), 'global vector database must match its copied fixture')
  assert.deepEqual(Object.keys(generation.libraries || {}).sort(), Object.keys(expectedLibraries).sort(),
    'active private vector database set must match copied fixtures')
  for (const [libraryId, file] of Object.entries(generation.libraries || {})) {
    assert.ok(inside(data, file), `private vector database ${libraryId} must be inside isolated data`)
    assert.equal(path.resolve(file), path.resolve(data, expectedLibraries[libraryId]),
      `private vector database ${libraryId} must match its copied fixture`)
  }
}
const managerIsStopped = status => status?.closed === true && status.running === 0 && status.booting === 0
const waitForChildClose = (child, timeoutMs) => new Promise(resolve => {
  if (child.exitCode !== null || child.signalCode !== null) return resolve({ closed: true })
  let settled = false
  const finish = value => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    child.removeListener('close', onClose)
    resolve(value)
  }
  const onClose = (code, signal) => finish({ closed: true, code, signal })
  const timer = setTimeout(() => finish({ closed: false, timedOut: true }), timeoutMs)
  child.once('close', onClose)
})
async function terminateOwnedTree(child, protectedPid) {
  if (!child?.pid || child.pid === protectedPid) throw new Error('refusing to terminate an unidentified or protected process')
  if (child.exitCode !== null || child.signalCode !== null) return { closed: true, alreadyExited: true }
  let treeTermination = null
  if (process.platform === 'win32') {
    const result = childProcess.spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true, stdio: 'ignore', timeout: 10_000,
    })
    treeTermination = { status: result.status, signal: result.signal, errorCode: result.error?.code }
  } else child.kill('SIGTERM')
  let closed = await waitForChildClose(child, 5_000)
  if (!closed.closed) {
    try { child.kill('SIGKILL') } catch {}
    closed = await waitForChildClose(child, 5_000)
  }
  return { ...closed, treeTermination }
}
const identity = pid => {
  if (process.platform === 'win32') {
    return JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command',
      `$p=Get-Process -Id ${Number(pid)} -ErrorAction Stop; @{pid=$p.Id; name=$p.ProcessName; started=$p.StartTime.ToUniversalTime().ToString('o')} | ConvertTo-Json -Compress`],
    { windowsHide: true, encoding: 'utf8' }))
  }
  const out = execFileSync('ps', ['-p', String(Number(pid)), '-o', 'pid=,comm=,lstart='], { encoding: 'utf8' }).trim()
  assert.ok(out, `process ${pid} not found`)
  const match = /^(\d+)\s+(\S+)\s+(.+)$/.exec(out)
  assert.ok(match, `unexpected ps output for ${pid}: ${out}`)
  return { pid: Number(match[1]), name: match[2], started: match[3].trim() }
}

function peerResolution(hostAnchor) {
  const anchors = [hostAnchor, path.join(repo, 'package.json')].map(file => createRequire(file))
  const resolving = new Set()
  registerHooks({ resolve(specifier, context, next) {
    try { return next(specifier, context) } catch (error) {
      if (error.code !== 'ERR_MODULE_NOT_FOUND' || specifier.startsWith('.') || specifier.startsWith('/') || specifier.includes(':') || resolving.has(specifier)) throw error
      resolving.add(specifier)
      try {
        for (const anchor of anchors) {
          try { return next(pathToFileURL(anchor.resolve(specifier)).href, context) } catch {}
        }
        throw error
      } finally { resolving.delete(specifier) }
    }
  } })
}

async function child(run) {
  run = fs.realpathSync(run)
  assert.ok(inside(path.join(repo, 'logs'), run) && path.basename(run).startsWith('recovery-vector-'))
  const config = read(path.join(run, 'fixture-config.json'))
  const data = path.join(run, 'home/dsh-memu-memory')
  assert.equal(path.resolve(process.env.DSH_MEMU_MEMORY_HOME || ''), data)
  process.chdir(run)
  peerResolution(config.hostAnchor)
  const owned = new Set(), processRecords = []
  const nativeSpawn = childProcess.spawn
  childProcess.spawn = (...args) => {
    const handle = nativeSpawn(...args)
    owned.add(handle)
    const record = { pid: handle.pid, executable: path.basename(args[0]), startedAt: new Date().toISOString(), closed: false }
    processRecords.push(record)
    const save = () => fs.writeFileSync(path.join(run, 'owned-processes.json'), json(processRecords), { mode: 0o600 })
    save()
    handle.once('close', code => { owned.delete(handle); record.closed = true; record.exitCode = code; save() })
    return handle
  }
  syncBuiltinESMExports()
  const source = file => import(pathToFileURL(path.join(run, 'plugin/lib', file)).href)
  const { privateRecall, readMemoryByRef } = await source('memory.js')
  const state = await source('state.js')
  const { activeProfile, captureGeneration } = await source('vector-profile.js')
  const memu = await source('memu.js')
  const workers = await source('local-embedding-manager.js')
  const { modelIdForRole } = await source('local-embedding-protocol.js')
  const { recallCache } = await source('recall-cache.js')
  const paths = await source('paths.js')
  const results = { schema: 1, ok: false, checks: [], embeddings: [], retrieves: [], recalls: [],
    instrumentation: 'pass-through HTTP observer and retrieve decorator; no stub results or model',
    worker: {}, warnings: [] }
  const write = () => fs.writeFileSync(path.join(run, 'vector-results.json'), json(results), { mode: 0o600 })
  const check = (name, ok, detail = {}) => {
    results.checks.push({ name, ok: Boolean(ok), ...detail }); write()
    assert.ok(ok, name)
  }
  paths.setWarnSink(message => results.warnings.push({ code: String(message).match(/\b(?:VECTOR|LOCAL_VECTOR|MEMU)_[A-Z_]+\b/)?.[0] || 'WARNING', messageSha256: hash(String(message)) }))
  const manager = workers.embeddingWorkerManager()
  let server
  let currentCase = 'startup'
  const summarize = file => ({ id: file.name, libraryId: file.libraryId || file.ref?.libraryId || null,
    score: file.score ?? null, retrievalScore: file.retrievalScore ?? null,
    semanticScore: file.fusion?.semanticScore ?? null, semanticRank: file.fusion?.semanticRank ?? null,
    lexicalRank: file.fusion?.localRank ?? null, rrf: file.fusion?.rrf ?? null,
    routes: file.fusion?.routes || [] })
  try {
    const profile = activeProfile()
    check('active-profile-space-preserved', profile.fingerprint === config.fingerprint && profile.catalogId === config.catalogId)
    check('managed-local-selected', state.effectiveVectorRoute() === 'managed-local')
    const generation = captureGeneration()
    assertGenerationDatabasesIsolated(data, generation, config.databases)
    check('active-generation-databases-isolated', true, {
      libraries: Object.keys(generation.libraries).length,
      global: path.relative(data, generation.global),
    })
    const endpoint = await manager.acquire(profile)
    results.worker = { ...manager.status(), model: endpoint.model, dimension: profile.dimension,
      rolesRequired: endpoint.rolesRequired === true, loopback: new URL(endpoint.baseUrl).hostname === '127.0.0.1' }
    check('real-native-worker-ready', results.worker.running === 1 && results.worker.loopback && profile.dimension === config.dimension)

    // Forward bytes unchanged to the real worker; retain only hashes and dimensions.
    server = http.createServer((request, response) => {
      const chunks = []
      request.on('data', chunk => chunks.push(chunk))
      request.on('end', () => {
        const payload = Buffer.concat(chunks)
        let body
        try { body = JSON.parse(payload) } catch { response.writeHead(400); response.end(); return }
        const inputs = Array.isArray(body.input) ? body.input : [body.input]
        const trace = { case: currentCase, route: 'managed-local', path: request.url, model: body.model,
          inputSha256: hash(JSON.stringify(inputs)), inputCount: inputs.length,
          inputChars: inputs.reduce((sum, item) => sum + String(item).length, 0), status: null }
        results.embeddings.push(trace)
        const url = new URL(request.url, endpoint.baseUrl)
        assert.equal(url.hostname, '127.0.0.1')
        const upstream = http.request(url, { method: request.method, headers: {
          'content-type': 'application/json', authorization: request.headers.authorization,
          'content-length': payload.length } }, res => {
          const returned = []
          res.on('data', chunk => returned.push(chunk))
          res.on('end', () => {
            const bytes = Buffer.concat(returned)
            trace.status = res.statusCode
            try {
              const parsed = JSON.parse(bytes)
              trace.dimensions = (parsed.data || []).map(item => typeof item.embedding === 'string'
                ? Buffer.from(item.embedding, 'base64').length / 4 : item.embedding?.length)
              trace.responseSha256 = hash(bytes)
            } catch { trace.invalidJson = true }
            response.writeHead(res.statusCode, { 'content-type': 'application/json' }); response.end(bytes)
          })
        })
        upstream.on('error', error => { trace.errorCode = error.code; response.writeHead(502); response.end() })
        upstream.end(payload)
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const observed = { ...endpoint, baseUrl: `http://127.0.0.1:${server.address().port}/v1` }
    manager.acquire = async supplied => {
      assert.equal(supplied.fingerprint, profile.fingerprint)
      assert.equal(supplied.modelDir, profile.modelDir)
      assert.equal(supplied.runtimeDir, profile.runtimeDir)
      return observed
    }
    const embed = async (input, role) => {
      const response = await fetch(new URL('/v1/embeddings', observed.baseUrl), {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${endpoint.token}` },
        body: JSON.stringify({ model: modelIdForRole(endpoint.model, role), input, encoding_format: 'float' }),
        signal: AbortSignal.timeout(60000) })
      assert.equal(response.status, 200)
      const vector = (await response.json()).data[0].embedding
      assert.equal(vector.length, profile.dimension)
      assert.ok(vector.every(Number.isFinite))
      return vector
    }
    currentCase = 'real-embedding-nonlexical-sanity'
    const first = await embed('The launch has been moved to Friday.', 'query')
    const near = await embed('The release date was postponed until Friday.', 'document')
    const far = await embed('A dolphin swims in the deep ocean.', 'document')
    const cosine = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0) /
      (Math.hypot(...a) * Math.hypot(...b))
    const nearScore = cosine(first, near), farScore = cosine(first, far)
    check('real-embedding-semantic-order', nearScore > farScore + 0.03, { dimension: first.length, nearScore, farScore,
      queryVectorSha256: hash(Buffer.from(new Float32Array(first).buffer)), model: endpoint.model })
    const retrieve = async args => {
      assert.equal(args.route, 'managed-local')
      assert.ok(inside(data, args.db), 'MemU database must be isolated')
      const start = results.embeddings.length
      const entry = { case: currentCase, route: args.route, db: path.relative(data, args.db),
        hasAllowedNames: args.allowedNames instanceof Set,
        allowedNamesCount: args.allowedNames instanceof Set ? args.allowedNames.size : null,
        querySha256: hash(String(args.query)), startedAt: new Date().toISOString() }
      results.retrieves.push(entry)
      try {
        const value = await memu.retrieve(args)
        entry.files = (value.files || []).map(summarize)
        entry.embeddingRequests = results.embeddings.length - start
        entry.parseWarning = Boolean(value.parseWarning)
        assert.ok(entry.embeddingRequests > 0, 'real retrieve must call native embedding')
        assert.ok(entry.files.some(file => Number.isFinite(file.score)), 'retrieve must return real similarity scores')
        return value
      } catch (error) { entry.errorCode = error.code || error.name; throw error }
      finally { entry.finishedAt = new Date().toISOString(); write() }
    }
    const execFor = fixture => ({ agent: { id: fixture.sessionId, session: { header: { id: fixture.sessionId } } } })
    const recall = async (name, fixture, query, { cross = false, purpose = 'automatic', unbound = false } = {}) => {
      currentCase = name
      recallCache.bumpGeneration()
      const start = results.retrieves.length
      const value = await privateRecall({ ...(unbound ? { libraryId: fixture.libraryId } : { exec: execFor(fixture) }), query, purpose, topK: 20,
        relevanceThreshold: 0, retrieveImpl: retrieve })
      const row = { case: name, querySha256: hash(query), recallRoute: value.recallRoute,
        libraries: value.libraries || [fixture.libraryId], files: value.files.map(summarize),
        retrievalCalls: results.retrieves.length - start, errorCount: value.errors?.length || 0,
        fusion: value.fusion || null }
      results.recalls.push(row); write()
      check(name + ':native-route', row.retrievalCalls > 0 && row.errorCount === 0 && row.recallRoute === (cross ? 'cross-library' : 'managed-vector-rrf'),
        { recallRoute: row.recallRoute, retrievalCalls: row.retrievalCalls, errorCount: row.errorCount })
      check(name + ':semantic-files', row.files.some(file => Number.isFinite(file.semanticScore) && file.semanticRank > 0))
      return row
    }
    const fixtures = config.fixtures
    state.updateSettings({ crossLibraryRecall: false })
    for (const fixture of fixtures) {
      const index = state.readPrivateIndex(fixture.libraryId)
      let matched
      // Every attempted candidate is retained, including misses; never choose a mock hit.
      for (const id of fixture.candidateIds.slice(0, 5)) {
        currentCase = 'real-id-probe:' + fixture.libraryId + ':' + id
        const query = index.entries[id].title
        const semantic = await retrieve({ query, db: captureGeneration().libraries[fixture.libraryId], route: 'managed-local', timeoutMs: 60000 })
        const found = semantic.files?.find(file => file.name.replace(/\.md$/i, '') === id && Number.isFinite(file.score))
        if (found) { matched = { id, query, score: found.score }; break }
      }
      check('real-source-id-in-vector:' + fixture.libraryId, Boolean(matched), { attemptedCandidates: fixture.candidateIds.slice(0, 5) })
      fixture.id = matched.id
      const row = await recall('single:' + fixture.domain + ':' + fixture.libraryId, fixture, matched.query)
      check('actual-original-id:' + fixture.libraryId, row.files.some(file => file.id === fixture.id && Number.isFinite(file.semanticScore)),
        { expectedId: fixture.id, vectorScore: matched.score, actualIds: row.files.map(file => file.id) })
    }
    const primary = fixtures[0], foreign = fixtures[1], otherDomain = fixtures[2]
    state.updateSettings({ crossLibraryRecall: true })
    const queryOf = fixture => state.readPrivateIndex(fixture.libraryId).entries[fixture.id].title
    const cross = await recall('same-domain-cross-library', primary, queryOf(foreign), { cross: true })
    check('same-domain-foreign-actual-id', cross.files.some(file => file.id === foreign.id && file.libraryId === foreign.libraryId && Number.isFinite(file.semanticScore)),
      { expectedId: foreign.id, expectedLibraryId: foreign.libraryId })
    check('same-domain-comparable-semantic-scores', cross.fusion?.crossLibrarySemantic === 'score')
    const isolated = await recall('cross-domain-private', primary, queryOf(otherDomain), { cross: true })
    check('cross-domain-library-never-queried', !isolated.libraries.includes(otherDomain.libraryId) && !isolated.files.some(file => file.id === otherDomain.id),
      { forbiddenId: otherDomain.id, libraries: isolated.libraries })
    assert.throws(() => readMemoryByRef({ exec: execFor(primary), id: otherDomain.id, libraryId: otherDomain.libraryId }),
      error => error.code === 'MEMORY_LIBRARY_FORBIDDEN')
    check('cross-domain-body-denied', true)

    // Keep real vector rows/IDs; mutate only eligibility metadata in the isolated truth index.
    const savedEntry = structuredClone(state.readPrivateIndex(foreign.libraryId).entries[foreign.id])
    const patch = values => {
      state.updatePrivateIndex(foreign.libraryId, index => { Object.assign(index.entries[foreign.id], values) })
      recallCache.bumpGeneration()
    }
    const assertFiltered = async (name, fixture, expectedAbsent) => {
      const row = await recall(name, fixture, queryOf(foreign), { cross: true })
      const calls = results.retrieves.filter(item => item.case === name && item.db.replaceAll('\\', '/') === config.databases[foreign.libraryId])
      const vectorPresentOrPreFiltered = calls.some(item =>
        item.files?.some(file => file.id.replace(/\.md$/i, '') === foreign.id)
        || (expectedAbsent && item.hasAllowedNames))
      check(name + ':vector-candidate-was-present', vectorPresentOrPreFiltered)
      check(name + ':privacy-gate', row.files.some(file => file.id === foreign.id && file.libraryId === foreign.libraryId) !== expectedAbsent,
        { actualOriginalId: foreign.id })
      return row
    }
    try {
      patch({ visibility: 'secret' })
      await assertFiltered('secret-automatic-cross-library', primary, true)
      const secretExplicit = await recall('secret-explicit-bound', foreign, queryOf(foreign), { purpose: 'explicit', cross: true })
      check('secret-explicit-bound-original-id', secretExplicit.files.some(file => file.id === foreign.id && Number.isFinite(file.semanticScore)))
      const unbound = await recall('secret-explicit-unbound', foreign, queryOf(foreign), { purpose: 'explicit', unbound: true })
      check('secret-unbound-original-id-denied', !unbound.files.some(file => file.id === foreign.id))
      state.setSessionBinding(primary.sessionId, { memoryContext: { characterId: 'recovery-vector-current', worldId: 'recovery-vector-world' } })
      patch({ visibility: 'shared', context: { characterId: 'recovery-vector-other', worldId: 'recovery-vector-world' } })
      await assertFiltered('context-mismatch-cross-library', primary, true)
      assert.throws(() => readMemoryByRef({ exec: execFor(primary), id: foreign.id, libraryId: foreign.libraryId }),
        error => error.code === 'MEMORY_NOT_READABLE')
      check('context-mismatch-body-denied', true)
      state.setSessionBinding(primary.sessionId, { memoryContext: { characterId: 'recovery-vector-other', worldId: 'recovery-vector-world' } })
      await assertFiltered('context-match-cross-library', primary, false)
      patch({ domain: otherDomain.domain, context: {} })
      await assertFiltered('foreign-entry-domain-in-same-library', primary, true)
    } finally {
      state.updatePrivateIndex(foreign.libraryId, index => { index.entries[foreign.id] = savedEntry })
      state.setSessionBinding(primary.sessionId, { memoryContext: {} })
    }
    check('all-embedding-requests-real-and-successful', results.embeddings.length > 3 && results.embeddings.every(item =>
      item.path === '/v1/embeddings' && item.status === 200 && item.dimensions?.every(value => value === profile.dimension)),
    { requests: results.embeddings.length })
    check('no-lexical-fallback-or-mock', results.recalls.length >= 8 && results.recalls.every(item => item.errorCount === 0 &&
      ['managed-vector-rrf', 'cross-library'].includes(item.recallRoute)) && results.retrieves.every(item => !item.errorCode && item.embeddingRequests > 0))
    results.fixtures = fixtures.map(({ candidateIds, ...fixture }) => fixture)
    results.ok = true
  } catch (error) {
    results.failure = { code: error.code || error.name, messageSha256: hash(String(error.message)),
      assertion: results.checks.findLast(item => !item.ok)?.name || null, case: currentCase,
      frames: String(error.stack || '').split('\n').filter(line => /^\s+at /.test(line)).slice(0, 6) }
    process.exitCode = 1
  } finally {
    const cleanupErrors = []
    const cleanup = async (stage, action) => {
      try { await action() } catch (error) {
        cleanupErrors.push({ stage, code: error.code || error.name || 'ERROR', messageSha256: hash(String(error.message || error)) })
      }
    }
    await cleanup('memu-resident-close', () => memu.closeMemuResident())
    await cleanup('embedding-worker-close', () => workers.closeEmbeddingWorkers())
    await cleanup('state-flush', () => state.flushState())
    if (server) await cleanup('observer-close', () => new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
      server.closeAllConnections?.()
    }))
    for (const handle of owned) await cleanup('owned-child-kill', () => { handle.kill() })
    for (let i = 0; owned.size && i < 50; i++) await sleep(100)
    results.ownedProcessesClosed = owned.size === 0
    results.workerAfterClose = manager.status()
    const terminal = managerIsStopped(results.workerAfterClose)
    results.checks.push({ name: 'owned-processes-closed', ok: results.ownedProcessesClosed })
    results.checks.push({ name: 'embedding-manager-terminal', ok: terminal, status: results.workerAfterClose })
    results.cleanupErrors = cleanupErrors
    if (!results.ownedProcessesClosed || !terminal || cleanupErrors.length) {
      results.ok = false
      process.exitCode = 1
    }
    try { write() } catch (error) {
      process.stderr.write(`Unable to persist vector QA report (${error.code || error.name || 'ERROR'}).\n`)
      process.exitCode = 1
    }
  }
  console.log(JSON.stringify({ ok: results.ok, checks: results.checks.length, embeddingRequests: results.embeddings.length,
    retrieves: results.retrieves.length, failure: results.failure || null }))
}

async function parent() {
  const launcher = process.env.APPDATA
    ? path.join(process.env.APPDATA, 'in.dsh-plug.dsh-launcher')
    : path.join(os.homedir(), '.dsh')
  const production = fs.realpathSync(options['production-home'] || path.join(launcher, 'homes/0.2.2-rc.5'))
  const productionData = path.join(production, 'dsh-memu-memory')
  const installation = fs.realpathSync(options.installation || path.join(launcher, 'versions/0.2.2-rc.5'))
  const basePythonCandidate = options['base-python'] || path.join(os.homedir(), '.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python')
  const basePythonRoot = fs.existsSync(basePythonCandidate) ? fs.realpathSync(basePythonCandidate) : null
  const run = path.resolve(options.out || path.join(repo, 'logs', 'recovery-vector-' + new Date().toISOString().replace(/[:.]/g, '-')))
  assert.ok(inside(path.join(repo, 'logs'), run) && path.basename(run).startsWith('recovery-vector-'))
  assert.ok(!fs.existsSync(run), 'choose a new run directory')
  const protectedPid = Number(options['protected-pid'])
  assert.ok(Number.isSafeInteger(protectedPid) && protectedPid > 0, '--protected-pid required')
  const productionIdentity = identity(protectedPid)
  fs.mkdirSync(run, { recursive: true, mode: 0o700 })
  const home = path.join(run, 'home'), data = path.join(home, 'dsh-memu-memory'), snapshot = path.join(run, 'plugin')
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/(?:API[_-]?KEY|TOKEN|SECRET|CREDENTIAL|PASSWORD|^DSH_|^MEMU_|PROXY|^NODE_OPTIONS$|^NODE_PATH$|^PYTHON)/i.test(key)))
  const write = (relative, value) => {
    const file = path.resolve(run, relative)
    assert.ok(inside(run, file), 'write escaped isolated directory')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, Buffer.isBuffer(value) || typeof value === 'string' ? value : json(value), { mode: 0o600 })
  }
  const watched = new Map()
  const protectedArtifactFiles = new Set()
  const productionRead = file => {
    file = fs.realpathSync(file)
    const root = [production, basePythonRoot].filter(Boolean).find(candidate => inside(candidate, file))
    assert.ok(root, 'protected read outside named production home or base Python runtime')
    const bytes = fs.readFileSync(file)
    if (!watched.has(file)) watched.set(file, { file: `${root === production ? 'production' : 'base-python'}/${path.relative(root, file).replaceAll('\\', '/')}`, bytes: bytes.length, sha256: hash(bytes) })
    return bytes
  }
  const productionJson = relative => JSON.parse(productionRead(path.join(productionData, relative)))
  const report = { schema: 1, ok: false, phase: options.phase || 'pre-freeze', run,
    startedAt: new Date().toISOString(), protectedIdentity: productionIdentity, checks: [], productionWritesByHarness: 0,
    constraints: { copiedStateOrHostProfile: false, installs: false, modelDownloads: false,
      paidProvider: false, productionSqliteOpenedByHarness: false, originalTextInReports: false } }
  const check = (name, ok, detail = {}) => { report.checks.push({ name, ok: Boolean(ok), ...detail }); assert.ok(ok, name) }
  let childHandle
  try {
    const manifest = sourceManifest(repo)
    for (const item of manifest) {
      const file = item.file, bytes = fs.readFileSync(path.join(repo, file))
      assert.equal(hash(bytes), item.sha256, `source changed while snapshotting: ${file}`)
      write(path.join('plugin', file), bytes)
    }
    let gitHead = null
    try { gitHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch {}
    report.source = { snapshotSha256: hash(JSON.stringify(manifest)), files: manifest.length,
      gitHead,
      pluginVersion: read(path.join(snapshot, 'package.json')).version,
      harnessSha256: hash(fs.readFileSync(fileURLToPath(import.meta.url))) }
    write('source-manifest.json', manifest)
    const state = productionJson('state.json'), vectors = productionJson('index/vector-active.json')
    const runtime = productionJson('downloads/embeddings/runtime/active.json')
    const engineCurrentFile = path.join(productionData, 'engine/current.json')
    const engine = fs.existsSync(engineCurrentFile) ? productionJson('engine/current.json') : null
    const useLegacyPythonVenv = Boolean(
      engine?.venv
      && engine?.python
      && basePythonRoot
      && fs.existsSync(engine.venv)
      && fs.existsSync(path.join(engine.venv, 'pyvenv.cfg')),
    )
    const active = vectors.active
    check('production-active-vector-metadata', active?.generation > 0 && active?.profile?.catalogId && !vectors.pending)
    const runtimeDir = fs.realpathSync(runtime.dir), modelDir = fs.realpathSync(path.join(productionData, 'downloads/embeddings', active.profile.catalogId))
    const isolated = path.join(run, 'artifacts')
    const isolatedRuntime = path.join(isolated, 'runtime')
    const isolatedModel = path.join(isolated, 'model')
    const copiedArtifacts = [
      copyVerifiedTree(runtimeDir, isolatedRuntime, run),
      copyVerifiedTree(modelDir, isolatedModel, run),
    ]
    const artifactRoots = [['runtime', runtimeDir], ['model', modelDir]]
    let isolatedPython = null, isolatedVenv = null
    if (useLegacyPythonVenv) {
      const venv = fs.realpathSync(engine.venv)
      const basePythonConfig = fs.readFileSync(path.join(venv, 'pyvenv.cfg'), 'utf8')
      const basePythonSource = basePythonConfig.match(/^executable\s*=\s*(.+)$/m)?.[1]?.trim()
      assert.ok(basePythonSource && inside(basePythonRoot, fs.realpathSync(basePythonSource)), 'MemU venv base Python must be inside the declared runtime')
      check('runtime-model-and-python-sources-resolved', inside(production, runtimeDir) && inside(production, modelDir)
        && inside(production, fs.realpathSync(engine.python)) && inside(basePythonRoot, fs.realpathSync(basePythonSource)))
      const isolatedBasePythonRoot = path.join(isolated, 'base-python')
      isolatedVenv = path.join(isolated, 'memu-venv')
      copiedArtifacts.push(
        copyVerifiedTree(basePythonRoot, isolatedBasePythonRoot, run),
        copyVerifiedTree(venv, isolatedVenv, run),
      )
      artifactRoots.push(['base-python', basePythonRoot], ['memu-venv', venv])
      const isolatedBasePython = path.join(isolatedBasePythonRoot, path.relative(basePythonRoot, basePythonSource))
      relocateVenvConfig(isolatedVenv, isolatedBasePython)
      isolatedPython = path.join(isolatedVenv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
      const importResult = JSON.parse(execFileSync(isolatedPython, ['-c',
        'import json, memu.cli; print(json.dumps({"ready": True, "module": memu.cli.__file__}))'], {
        cwd: run, windowsHide: true, encoding: 'utf8',
        env: { ...clean, USERPROFILE: path.join(run, 'user'), HOME: path.join(run, 'user'),
          PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' },
      }))
      check('isolated-memu-python-import', importResult.ready === true && inside(isolatedVenv, importResult.module))
    } else {
      const { ENGINE_VERSION, probeBuiltinSqlite } = await import(pathToFileURL(path.join(snapshot, 'lib/builtin-engine.js')).href)
      const builtinProbe = probeBuiltinSqlite()
      check('runtime-and-model-sources-resolved', inside(production, runtimeDir) && inside(production, modelDir))
      check('isolated-builtin-sqlite-engine-ready', builtinProbe.ok === true, {
        engineVersion: ENGINE_VERSION,
        sqliteVersion: builtinProbe.sqliteVersion || null,
      })
      report.engine = { mode: 'builtin-sqlite-fts5', version: ENGINE_VERSION, sqliteVersion: builtinProbe.sqliteVersion || null }
    }
    report.isolatedArtifacts = copiedArtifacts.map(({ source, destination, ...item }) => ({
      sourceRoot: source, isolatedRoot: path.relative(run, destination), ...item,
    }))
    const profileKeys = ['schema', 'catalogId', 'manifest', 'modelDir', 'runtimeDir', 'fingerprint', 'short', 'displayName', 'manifestDigest',
      'provider', 'repo', 'revision', 'dimension', 'maxTokens', 'pooling', 'normalization', 'prefixes', 'quantization', 'runtime', 'files',
      'graphSha256', 'tokenizerSha256', 'verification']
    const profile = Object.fromEntries(profileKeys.filter(key => active.profile[key] !== undefined).map(key => [key, active.profile[key]]))
    profile.modelDir = isolatedModel; profile.runtimeDir = isolatedRuntime
    const artifactInventory = []
    for (const [kind, root] of artifactRoots) {
      for (const item of inventory(root)) {
        const file = fs.realpathSync(path.join(root, item.file))
        protectedArtifactFiles.add(file)
        assert.equal(hash(productionRead(file)), item.sha256, `protected artifact changed during inventory: ${item.file}`)
        artifactInventory.push({ kind, ...item })
      }
    }
    report.runtime = { engine: runtime.engine, version: runtime.version, abi: runtime.abi,
      inventorySha256: hash(JSON.stringify(artifactInventory.filter(item => item.kind === 'runtime'))) }
    report.model = { catalogId: profile.catalogId, dimension: profile.dimension, fingerprint: profile.fingerprint,
      manifestDigest: profile.manifestDigest, recordedPathsRebasedInIsolation: active.profile.modelDir !== modelDir || active.profile.runtimeDir !== runtimeDir,
      inventorySha256: hash(JSON.stringify(artifactInventory.filter(item => item.kind === 'model'))) }
    if (useLegacyPythonVenv) {
      report.engine = { mode: 'legacy-python-venv', version: engine.version, pythonSha256: hash(productionRead(engine.python)),
        basePythonInventorySha256: hash(JSON.stringify(artifactInventory.filter(item => item.kind === 'base-python'))),
        venvInventorySha256: hash(JSON.stringify(artifactInventory.filter(item => item.kind === 'memu-venv'))) }
    }
    write('artifact-manifest.json', artifactInventory)
    const eligible = entry => entry?.title && entry.content && (!entry.status || entry.status === 'active') && !entry.marginalized &&
      entry.visibility === 'shared' && entry.disclosure === 'can_tell' && !Object.keys(entry.context || {}).length &&
      (!entry.expiresAt || Date.parse(entry.expiresAt) > Date.now())
    const candidates = []
    for (const [libraryId, db] of Object.entries(active.databases.libraries || {})) {
      if (!/^lib_[a-z0-9]+$/i.test(libraryId) || !state.libraries?.[libraryId] || state.libraries[libraryId].archived) continue
      const file = path.join(productionData, 'index', libraryId + '.json')
      const raw = productionRead(file), index = JSON.parse(raw)
      for (const domain of ['rp', 'coding']) {
        const ids = Object.entries(index.entries || {}).filter(([, entry]) => eligible(entry) && entry.domain === domain).map(([id]) => id)
        if (ids.length) candidates.push({ libraryId, db, raw, domain, candidateIds: ids })
      }
    }
    const bySize = (a, b) => a.raw.length - b.raw.length
    const primaryDomain = ['rp', 'coding'].find(domain => candidates.filter(item => item.domain === domain).length >= 2)
    const sameDomain = candidates.filter(item => item.domain === primaryDomain).sort(bySize).slice(0, 2)
    const foreign = candidates.filter(item => item.domain !== primaryDomain && !sameDomain.some(other => other.libraryId === item.libraryId)).sort(bySize)[0]
    check('three-eligible-real-library-fixtures', sameDomain.length === 2 && Boolean(foreign))
    const selected = [...sameDomain, foreign]
    const safeState = { version: 1, settings: { memoryBackend: 'api', vectorSource: 'local', memoryMode: 'local', autoInstallEngine: false,
      sleepConsolidation: false, autoCurateEveryHours: 0, autoRepairEntityFragments: false, salientWake: 'off', retentionDryRun: true,
      crossLibraryRecall: false, relevanceThreshold: 0, randomCueChance: 0, habitsInjection: false, consolidationTurnLog: 'off',
      autoLinkMode: 'off' }, libraries: {}, sessions: {}, workspacePolicies: {}, cycle: { entityRepairVersion: 1 } }
    const databases = { global: { ...active.databases.global }, libraries: {} }, config = {
      hostAnchor: path.join(installation, 'node_modules/@deepseek-ai/dsh/package.json'), fingerprint: profile.fingerprint,
      catalogId: profile.catalogId, dimension: profile.dimension, fixtures: [], databases: { global: active.databases.global.path } }
    const copies = []
    const copyDb = entry => {
      assert.ok(/^libraries\/[a-zA-Z0-9_.-]+\.sqlite3$/.test(entry.path), 'unsafe active database path')
      const source = path.join(productionData, entry.path)
      assert.ok(!['-wal', '-shm', '-journal'].some(suffix => fs.existsSync(source + suffix)), 'active SQLite sidecar: cannot safely byte-copy')
      const bytes = productionRead(source)
      write(path.join('home/dsh-memu-memory', entry.path), bytes)
      assert.equal(hash(productionRead(source)), hash(bytes), 'production DB changed during copy; rerun in a new output directory')
      assert.ok(!['-wal', '-shm', '-journal'].some(suffix => fs.existsSync(source + suffix)), 'SQLite sidecar appeared during copy')
      const db = new DatabaseSync(path.join(data, entry.path), { readOnly: true })
      let rows
      try {
        assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok')
        rows = db.prepare('SELECT name FROM memu_recall_files WHERE embedding IS NOT NULL').all().map(row => row.name.replace(/\.md$/i, ''))
        copies.push({ path: entry.path, bytes: bytes.length, sha256: hash(bytes), embeddedFiles: rows.length,
          segments: db.prepare('SELECT count(*) AS n FROM memu_recall_file_segments WHERE embedding IS NOT NULL').get().n })
      } finally { db.close() }
      return new Set(rows)
    }
    copyDb(databases.global)
    for (const [i, fixture] of selected.entries()) {
      const vectorIds = copyDb(fixture.db)
      const ids = fixture.candidateIds.filter(id => vectorIds.has(id))
      check('real-id-intersection:' + fixture.libraryId, ids.length > 0, { matchingIds: ids.length })
      write('home/dsh-memu-memory/index/' + fixture.libraryId + '.json', fixture.raw)
      const scopeKey = path.join(run, 'workspace', String(i)).replaceAll('\\', '/').toLowerCase()
      const sessionId = 'recovery-vector-' + i
      safeState.libraries[fixture.libraryId] = { name: 'Isolated vector fixture ' + i, scopeKey, archived: false,
        createdAt: new Date().toISOString(), lastUsedAt: new Date().toISOString() }
      safeState.sessions[sessionId] = { useLibrary: true, useGlobal: false, libraryId: fixture.libraryId, scopeKey,
        domain: fixture.domain, domainOverride: fixture.domain, memoryContext: {}, injectedIds: [], injectedAt: {}, lastInjectedTurn: 0 }
      safeState.workspacePolicies[scopeKey] = { useLibrary: true, useGlobal: false }
      databases.libraries[fixture.libraryId] = { ...fixture.db }
      config.databases[fixture.libraryId] = fixture.db.path
      config.fixtures.push({ libraryId: fixture.libraryId, domain: fixture.domain, sessionId, candidateIds: ids })
    }
    write('copied-databases.json', copies)
    // Only the vector-space manifest is projected; no production host profile/state is copied.
    write('home/dsh-memu-memory/index/vector-active.json', { version: 1, generation: vectors.generation, requested: null, pending: null,
      active: { status: 'active', generation: active.generation, fingerprint: active.fingerprint, profile, databases } })
    write('home/dsh-memu-memory/index/global.json', productionRead(path.join(productionData, 'index/global.json')))
    write('home/dsh-memu-memory/state.json', safeState)
    if (useLegacyPythonVenv) {
      write('home/dsh-memu-memory/engine/current.json', { version: engine.version, python: isolatedPython, venv: isolatedVenv })
    }
    write('fixture-config.json', config)
    for (const relative of ['.credentials.yaml', 'profiles/web/package.json', 'profiles/web/cordis.patch.yml']) {
      const file = path.join(production, relative)
      if (fs.existsSync(file)) productionRead(file)
    }
    write('production-before.json', [...watched.values()])
    const user = path.join(run, 'user')
    for (const dir of [user, path.join(user, 'roaming'), path.join(user, 'local'), path.join(run, 'tmp')]) fs.mkdirSync(dir, { recursive: true })
    const env = { ...clean, DSH_HOME: home, DSH_MEMU_HOME: data, DSH_MEMU_MEMORY_HOME: data,
      USERPROFILE: user, HOME: user, APPDATA: path.join(user, 'roaming'), LOCALAPPDATA: path.join(user, 'local'),
      TMP: path.join(run, 'tmp'), TEMP: path.join(run, 'tmp'), HF_HOME: path.join(user, 'huggingface'),
      XDG_CACHE_HOME: path.join(user, 'cache'), XDG_CONFIG_HOME: path.join(user, 'config'),
      HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1',
      MEMU_TELEMETRY: '0', DO_NOT_TRACK: '1', MEMU_EVENTS_BASE_URL: '', NO_PROXY: '127.0.0.1,localhost',
      DSH_MEMU_RT_INDEX: 'off' }
    const stdout = fs.openSync(path.join(run, 'qa.stdout.log'), 'wx', 0o600), stderr = fs.openSync(path.join(run, 'qa.stderr.log'), 'wx', 0o600)
    let timer, childCleanup = null
    try {
      childHandle = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url), '--child=' + run],
        { env, cwd: run, windowsHide: true, stdio: ['ignore', stdout, stderr] })
      report.childPid = childHandle.pid
      timer = setTimeout(() => {
        report.childTimeout = true
        childCleanup = terminateOwnedTree(childHandle, protectedPid)
      }, 12 * 60000)
      report.childExit = await new Promise((resolve, reject) => { childHandle.once('error', reject); childHandle.once('close', resolve) })
    } finally {
      clearTimeout(timer)
      if (childHandle && childHandle.exitCode === null && childHandle.signalCode === null && !childCleanup) {
        childCleanup = terminateOwnedTree(childHandle, protectedPid)
      }
      try {
        if (childCleanup) report.childCleanup = await childCleanup
      } finally { fs.closeSync(stdout); fs.closeSync(stderr) }
    }
    const qa = read(path.join(run, 'vector-results.json'))
    report.qa = { ok: qa.ok, checks: qa.checks.length, failed: qa.checks.filter(item => !item.ok),
      embeddings: qa.embeddings.length, retrieves: qa.retrieves.length, recalls: qa.recalls.length,
      failure: qa.failure || null }
    check('real-vector-qa-completed', report.childExit === 0 && qa.ok)
  } catch (error) {
    report.failure = { code: error.code || error.name, messageSha256: hash(String(error.message)),
      assertion: report.checks.findLast(item => !item.ok)?.name || null }
    process.exitCode = 1
  } finally {
    const auditErrors = []
    const audit = async (stage, action) => {
      try { await action() } catch (error) {
        auditErrors.push({ stage, code: error.code || error.name || 'ERROR', messageSha256: hash(String(error.message || error)) })
        process.exitCode = 1
      }
    }
    const auditCheck = (name, ok, detail = {}) => report.checks.push({ name, ok: Boolean(ok), ...detail })
    await audit('owned-child-cleanup', async () => {
      if (!childHandle || childHandle.exitCode !== null || childHandle.signalCode !== null) return
      report.childCleanup = await terminateOwnedTree(childHandle, protectedPid)
      if (!report.childCleanup.closed) throw new Error('isolated child process tree did not close')
    })
    auditCheck('isolated-child-process-tree-closed', !childHandle || childHandle.exitCode !== null || childHandle.signalCode !== null,
      { pid: childHandle?.pid ?? null, cleanup: report.childCleanup || null })
    audit('production-file-audit', () => {
      const changes = []
      for (const [file, before] of watched) {
        try {
          const bytes = fs.readFileSync(file)
          const after = { ...before, bytes: bytes.length, sha256: hash(bytes) }
          if (after.sha256 !== before.sha256) changes.push({ before, after })
        } catch (error) { changes.push({ before, after: { file: before.file, errorCode: error.code || error.name || 'ERROR' } }) }
      }
      report.production = { monitoredFiles: watched.size, changedFiles: changes, harnessWrites: 0,
        liveChangesAttribution: 'Production remains live. Any changed hash is reported, never attributed to this harness without evidence.' }
      audit('production-process-identity', () => {
        report.protectedIdentityAfter = identity(protectedPid)
        report.production.identityPreserved = JSON.stringify(report.protectedIdentityAfter) === JSON.stringify(productionIdentity)
      })
      if (report.production.identityPreserved === undefined) report.production.identityPreserved = false
      auditCheck('production-process-identity-preserved', report.production.identityPreserved)
      const changedProtectedArtifacts = changes.filter(item => protectedArtifactFiles.has(item.before.file === undefined
        ? '' : [...watched.entries()].find(([file, before]) => before === item.before)?.[0]))
      report.production.changedProtectedArtifacts = changedProtectedArtifacts.map(item => item.before.file)
      auditCheck('runtime-model-python-venv-files-unchanged', changedProtectedArtifacts.length === 0,
        { count: changedProtectedArtifacts.length })
    })
    audit('source-manifest-audit', () => {
      const manifest = read(path.join(run, 'source-manifest.json'))
      const comparison = compareSourceManifests(manifest, sourceManifest(repo))
      report.source.currentTreeMatches = comparison.matches
      report.source.changedFilesDuringRun = comparison.changed
      report.source.addedFilesDuringRun = comparison.added
      report.source.removedFilesDuringRun = comparison.removed
      if (report.phase === 'frozen-final') auditCheck('frozen-source-stable', comparison.matches, comparison)
    })
    report.auditErrors = auditErrors
    report.finishedAt = new Date().toISOString()
    report.ok = !report.failure && auditErrors.length === 0 && report.checks.every(item => item.ok)
    if (!report.ok) process.exitCode = 1
    try { write('report.json', report) } catch (error) {
      auditErrors.push({ stage: 'final-report-write', code: error.code || error.name || 'ERROR', messageSha256: hash(String(error.message || error)) })
      report.ok = false
      process.exitCode = 1
      try { write('report.partial.json', report) } catch (fallbackError) {
        process.stderr.write(`Unable to persist vector QA report (${fallbackError.code || fallbackError.name || 'ERROR'}).\n`)
      }
    }
  }
  console.log(JSON.stringify({ ok: report.ok, sourceSha256: report.source?.snapshotSha256 ?? null,
    qa: report.qa, protectedIdentityPreserved: report.production?.identityPreserved ?? false,
    productionChangedFiles: report.production?.changedFiles?.length ?? null, run }))
}

async function selfTest() {
  const temp = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMP || '.', 'verify-vector-self-test-'))
  try {
    const sourceRoot = path.join(temp, 'repo')
    fs.mkdirSync(path.join(sourceRoot, 'lib'), { recursive: true })
    fs.mkdirSync(path.join(sourceRoot, 'assets'), { recursive: true })
    fs.writeFileSync(path.join(sourceRoot, 'lib/a.js'), 'a')
    fs.writeFileSync(path.join(sourceRoot, 'assets/a.png'), 'b')
    fs.writeFileSync(path.join(sourceRoot, 'package.json'), '{}')
    fs.writeFileSync(path.join(sourceRoot, 'cordis.patch.yml'), 'patch')
    const before = sourceManifest(sourceRoot)
    fs.writeFileSync(path.join(sourceRoot, 'lib/new.js'), 'c')
    assert.deepEqual(compareSourceManifests(before, sourceManifest(sourceRoot)),
      { matches: false, added: ['lib/new.js'], removed: [], changed: [] })
    fs.writeFileSync(path.join(sourceRoot, 'assets/a.png'), 'changed')
    fs.rmSync(path.join(sourceRoot, 'lib/a.js'))
    assert.deepEqual(compareSourceManifests(before, sourceManifest(sourceRoot)),
      { matches: false, added: ['lib/new.js'], removed: ['lib/a.js'], changed: ['assets/a.png'] })
    const data = path.join(temp, 'home/dsh-memu-memory')
    const generation = { global: path.join(data, 'libraries/global.sqlite3'), libraries: { lib_a: path.join(data, 'libraries/lib_a.sqlite3') } }
    assertGenerationDatabasesIsolated(data, generation, { global: 'libraries/global.sqlite3', libraries: { lib_a: 'libraries/lib_a.sqlite3' } })
    assert.throws(() => assertGenerationDatabasesIsolated(data, { ...generation, global: path.join(temp, 'production.sqlite3') },
      { global: 'libraries/global.sqlite3', libraries: { lib_a: 'libraries/lib_a.sqlite3' } }))
    assert.equal(managerIsStopped({ closed: true, running: 0, booting: 0 }), true)
    assert.equal(managerIsStopped({ closed: true, running: 1, booting: 0 }), false)
    assert.equal(managerIsStopped({ closed: false, running: 0, booting: 0 }), false)
    const { ENGINE_VERSION, probeBuiltinSqlite } = await import('../lib/builtin-engine.js')
    const probe = probeBuiltinSqlite()
    assert.equal(probe.ok, true, 'builtin node:sqlite + FTS5 probe must succeed')
    assert.equal(ENGINE_VERSION, 'builtin-sqlite-fts5')
    const selfIdentity = identity(process.pid)
    assert.equal(selfIdentity.pid, process.pid)
    process.stdout.write('verify-vector-recovery self-test: 10 assertions passed\n')
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

if (options['self-test']) await selfTest()
else if (options.child) await child(options.child)
else await parent()
