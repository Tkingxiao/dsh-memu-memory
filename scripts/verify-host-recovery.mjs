#!/usr/bin/env node
// Local rc.5 acceptance. Production paths are read-only; every output is new.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'
import net from 'node:net'
import os from 'node:os'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { startMockLlm } from './mock-llm.mjs'
import { readSessionEvents, locateSessionLog } from './drive-session.mjs'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const options = Object.fromEntries(process.argv.slice(2).map(arg => {
  const split = arg.indexOf('=')
  if (!arg.startsWith('--') || split < 0) throw new Error('use --name=value arguments')
  return [arg.slice(2, split), arg.slice(split + 1)]
}))
const PROCESS_CLOSE_TIMEOUT_MS = 5000
const TASKKILL_TIMEOUT_MS = 10000

function taskkillArguments(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('owned pid must be a positive integer')
  return ['/PID', String(pid), '/T', '/F']
}
function isOwnedChild(child, ownedChildren, protectedPid) {
  return Boolean(child && ownedChildren.has(child) && Number.isSafeInteger(child.pid)
    && child.pid > 0 && child.pid !== protectedPid)
}
function waitBounded(promise, timeoutMs) {
  let timer
  return Promise.race([promise, new Promise(resolve => {
    timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs)
  })]).finally(() => clearTimeout(timer))
}
async function runCleanupSelfTest() {
  assert.deepEqual(taskkillArguments(4321), ['/PID', '4321', '/T', '/F'])
  assert.throws(() => taskkillArguments(0), /positive integer/)
  const child = { pid: 4321 }
  const ownedChildren = new Set([child])
  assert.equal(isOwnedChild(child, ownedChildren, 9999), true)
  assert.equal(isOwnedChild(child, ownedChildren, 4321), false)
  assert.equal(isOwnedChild({ pid: 4321 }, ownedChildren, 9999), false)
  assert.deepEqual(await waitBounded(Promise.resolve({ code: 0 }), 100), { code: 0 })
  assert.deepEqual(await waitBounded(new Promise(() => {}), 5), { timedOut: true })
  console.log(JSON.stringify({ selfTest: 'owned-process-cleanup', ok: true }))
}
if (options['self-test'] === 'cleanup') {
  await runCleanupSelfTest()
  process.exit(0)
}
if (options['self-test']) throw new Error('unknown self-test')
if (options.only && options.only !== 'web') throw new Error('--only supports web only')
const launcher = options.launcher || path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData/Roaming'), 'in.dsh-plug.dsh-launcher')
const production = path.resolve(options['production-home'] || path.join(launcher, 'homes/0.2.2-rc.5'))
const installation = path.resolve(options.installation || path.join(launcher, 'versions/0.2.2-rc.5'))
const hostAnchor = path.join(installation, 'node_modules/@deepseek-ai/dsh/package.json')
const hostBin = path.join(path.dirname(hostAnchor), 'lib/bin.js')
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const run = path.resolve(options.out || path.join(repo, 'logs', `recovery-host-${stamp}`))
const logsRoot = path.join(repo, 'logs') + path.sep
if (!run.startsWith(logsRoot) || !path.basename(run).startsWith('recovery-host-')) throw new Error('output must be logs/recovery-host-*')
if (fs.existsSync(run)) throw new Error('output already exists; choose a new run directory')
fs.mkdirSync(run, { recursive: true, mode: 0o700 })

const home = path.join(run, 'home')
const data = path.join(home, 'dsh-memu-memory')
const workspace = path.join(run, 'workspace')
const profileName = 'recovery-host'
const profile = path.join(home, 'profiles', profileName)
const snapshot = path.join(profile, 'node_modules/dsh-memu-memory')
const children = new Set()
const jobsByChild = new Map()
const protectedPid = Number(options['protected-pid'] || 22144)
if (!Number.isSafeInteger(protectedPid) || protectedPid < 1) throw new Error('protected pid must be a positive integer')
const report = { schema: 1, startedAt: new Date().toISOString(), phase: options.phase || 'pre-freeze', run,
  scope: options.only === 'web' ? 'web-only' : 'all',
  productionHome: production, installation, protectedPid, checks: [], productionWritesByHarness: 0 }
let mock
let before = []
let protectedIdentity
const watched = new Set()

function hash(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex') }
function output(relative, value) {
  const file = path.resolve(run, relative)
  if (!file.startsWith(run + path.sep)) throw new Error('write outside isolated run')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\r\n', { mode: 0o600 })
}
function check(name, ok, detail = {}) {
  report.checks.push({ name, ok: Boolean(ok), ...detail })
  console.log(JSON.stringify({ check: name, ok: Boolean(ok) }))
}
function productionRead(file) {
  const full = fs.realpathSync(file)
  if (!full.startsWith(fs.realpathSync(production) + path.sep)) throw new Error('production read escaped named home')
  watched.add(full)
  return fs.readFileSync(full)
}
function fingerprint(file) {
  const stat = fs.statSync(file)
  return { file: path.relative(production, file), sha256: hash(fs.readFileSync(file)), bytes: stat.size,
    mtimeMs: stat.mtimeMs }
}
function processIdentity(pid) {
  if (process.platform !== 'win32') { process.kill(pid, 0); return { pid } }
  const script = `$p=Get-Process -Id ${Number(pid)} -ErrorAction Stop; @{pid=$p.Id; name=$p.ProcessName; started=$p.StartTime.ToUniversalTime().ToString('o')} | ConvertTo-Json -Compress`
  return JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { windowsHide: true, encoding: 'utf8' }))
}
function sourceFiles(root, prefix = '') {
  return fs.readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const relative = path.join(prefix, entry.name)
    return entry.isDirectory() ? sourceFiles(path.join(root, entry.name), relative) : [relative]
  }).sort()
}
function copySnapshot() {
  let sourceRoot = repo
  let previous
  if (options['snapshot-from']) {
    const origin = fs.realpathSync(path.resolve(repo, options['snapshot-from']))
    if (!origin.startsWith(logsRoot) || !path.basename(origin).startsWith('recovery-host-')) throw new Error('snapshot origin must be an existing recovery-host run')
    previous = JSON.parse(fs.readFileSync(path.join(origin, 'report.json'), 'utf8'))
    sourceRoot = path.join(origin, 'home/profiles/recovery-host/node_modules/dsh-memu-memory')
  }
  const manifest = []
  for (const root of ['lib', 'assets']) {
    for (const relative of sourceFiles(path.join(sourceRoot, root))) {
      const name = path.join(root, relative)
      const source = fs.readFileSync(path.join(sourceRoot, name))
      const target = path.join(snapshot, name)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, source)
      manifest.push({ file: name.replaceAll('\\', '/'), sha256: hash(source), bytes: source.length })
    }
  }
  for (const name of ['package.json', 'cordis.patch.yml']) {
    const source = fs.readFileSync(path.join(sourceRoot, name))
    fs.writeFileSync(path.join(snapshot, name), source)
    manifest.push({ file: name, sha256: hash(source), bytes: source.length })
  }
  report.source = { gitHead: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(),
    snapshotSha256: hash(JSON.stringify(manifest)), files: manifest.length,
    pluginVersion: JSON.parse(fs.readFileSync(path.join(snapshot, 'package.json'), 'utf8')).version }
  if (previous) {
    if (report.source.snapshotSha256 !== previous.source?.snapshotSha256) throw new Error('prior snapshot manifest mismatch')
    report.source.snapshotOriginRun = path.resolve(repo, options['snapshot-from'])
    report.source.gitHead = previous.source.gitHead
  }
  output('source-manifest.json', manifest)
}
function cloneFixtures() {
  const productionData = path.join(production, 'dsh-memu-memory')
  const stateFile = path.join(productionData, 'state.json')
  const state = JSON.parse(productionRead(stateFile))
  const candidates = []
  for (const [libraryId, library] of Object.entries(state.libraries || {})) {
    if (!/^lib_[a-z0-9]+$/i.test(libraryId) || library.archived) continue
    const file = path.join(productionData, 'index', libraryId + '.json')
    if (!fs.existsSync(file)) continue
    const raw = productionRead(file)
    const index = JSON.parse(raw)
    const eligible = Object.entries(index.entries || {}).filter(([, e]) => e.content && e.title
      && (!e.status || e.status === 'active') && e.disclosure === 'can_tell' && e.visibility === 'shared'
      && !e.marginalized && (!e.expiresAt || Date.parse(e.expiresAt) > Date.now())
      && !Object.keys(e.context || {}).length)
    if (eligible.length) candidates.push({ libraryId, library, file, raw, eligible })
  }
  const smallest = domain => candidates.filter(c => c.eligible.some(([, e]) => e.domain === domain))
    .sort((a, b) => a.raw.length - b.raw.length)[0]
  const coding = smallest('coding')
  const rp = smallest('rp')
  if (!coding || !rp || coding.libraryId === rp.libraryId) throw new Error('need separate eligible coding/rp libraries')
  const selected = [coding, rp]
  const safeState = { version: 1, settings: { memoryBackend: 'agent', memoryMode: 'local', autoInstallEngine: false,
    sleepConsolidation: false, autoCurateEveryHours: 0, autoRepairEntityFragments: false, salientWake: 'off',
    retentionDryRun: true, crossLibraryRecall: true, newSessionDefault: 'auto', newSessionPromptDismissed: true,
    randomCueChance: 0, habitsInjection: false, relevanceThreshold: 0.01, consolidationTurnLog: 'off',
    visionCaptionEnabled: false, autoLinkMode: 'off' }, libraries: {}, sessions: {}, workspacePolicies: {},
    cycle: { entityRepairVersion: 1 } }
  const fixtures = []
  for (const [i, c] of selected.entries()) {
    const domain = i === 0 ? 'coding' : 'rp'
    const [id, entry] = c.eligible.find(([, e]) => e.domain === domain)
    const scopePath = i === 0 ? workspace : path.join(workspace, 'rp-fixture')
    const scopeKey = scopePath.replaceAll('\\', '/').replace(/\/$/, '').toLowerCase()
    fs.mkdirSync(scopePath, { recursive: true })
    safeState.libraries[c.libraryId] = { name: `Isolated fixture ${domain}`, scopeKey,
      createdAt: c.library.createdAt, lastUsedAt: new Date().toISOString(), archived: false }
    output(path.relative(run, path.join(data, 'index', c.libraryId + '.json')), c.raw.toString('utf8'))
    const sessionId = `recovery-host-${domain}`
    safeState.sessions[sessionId] = { useLibrary: true, useGlobal: false, libraryId: c.libraryId, scopeKey,
      domain, domainOverride: domain, injectedIds: [], injectedAt: {}, lastInjectedTurn: 0, reinjectPending: false }
    safeState.workspacePolicies[scopeKey] = { useLibrary: true, useGlobal: false }
    fixtures.push({ libraryId: c.libraryId, id, domain, sessionId, query: entry.title,
      originalIndexSha256: hash(c.raw), originalEntries: Object.keys(JSON.parse(c.raw).entries).length })
  }
  // A small existing durable log is copied as bytes; it is never resumed or sent to a provider.
  const sessionsRoot = path.join(production, 'sessions')
  const eligibleSessions = Object.keys(state.sessions || {}).map(sessionId => {
    const file = locateSessionLog({ dshHome: production, sessionId })
    return file ? { sessionId, file, bytes: fs.statSync(file).size } : null
  }).filter(item => item && item.bytes > 0).sort((a, b) => a.bytes - b.bytes)
  const preferred = eligibleSessions.filter(item => selected.some(c => state.sessions[item.sessionId]?.libraryId === c.libraryId))
  const session = [...preferred, ...eligibleSessions.filter(item => !preferred.includes(item))].find(item => {
    if (item.bytes < 1000 || item.bytes > 2 * 1024 * 1024) return false
    try { return readSessionEvents(item.file).some(event => event.type === 'user/message' && event.data?.source?.kind !== 'plugin:dsh-memu-memory') } catch { return false }
  })
  if (!session) throw new Error('no bound production session log')
  const sessionRaw = productionRead(session.file)
  const isolatedLog = path.join(run, 'fixtures', 'existing-session.v4.jsonl.zstd')
  fs.mkdirSync(path.dirname(isolatedLog), { recursive: true })
  fs.writeFileSync(isolatedLog, sessionRaw, { mode: 0o600 })
  const events = readSessionEvents(isolatedLog)
  const eventTypes = {}
  for (const event of events) eventTypes[event.type || 'unknown'] = (eventTypes[event.type || 'unknown'] || 0) + 1
  report.existingSession = { sourcePathSha256: hash(path.relative(sessionsRoot, session.file)), bytes: sessionRaw.length,
    sha256: hash(sessionRaw), events: events.length, eventTypes, replayed: false }
  check('existing-session-copy-decodes', events.length > 0, { events: events.length, bytes: sessionRaw.length })
  output('home/dsh-memu-memory/state.json', safeState)
  output('home/dsh-memu-memory/index/global.json', { version: 1, entries: {} })
  output('fixtures/private.json', fixtures)
  report.fixtures = fixtures.map(({ query, ...value }) => value)
  // Watch config and credential bytes without parsing, copying, or printing their values.
  for (const relative of ['profiles/web/package.json', 'profiles/web/cordis.patch.yml', 'cordis.patch.yml', '.credentials.yaml']) {
    const file = path.join(production, relative)
    if (fs.existsSync(file)) watched.add(file)
  }
  before = [...watched].map(fingerprint)
  output('production-before.json', before)
}
function loaderSource() {
  return `import { registerHooks, createRequire } from 'node:module'\nimport { pathToFileURL } from 'node:url'\nconst anchors = ${JSON.stringify([hostAnchor, path.join(repo, 'package.json')])}.map(value => createRequire(value))\nconst resolving = new Set()\nregisterHooks({ resolve(specifier, context, next) {\n  try { return next(specifier, context) } catch (error) {\n    if (error.code !== 'ERR_MODULE_NOT_FOUND' || specifier.startsWith('.') || specifier.startsWith('/') || specifier.includes(':') || resolving.has(specifier)) throw error\n    resolving.add(specifier)\n    try {\n      for (const anchor of anchors) { try { return next(pathToFileURL(anchor.resolve(specifier)).href, context) } catch {} }\n      throw error\n    } finally { resolving.delete(specifier) }\n  }\n} })\n`
}
function cleanEnvironment() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/(?:API[_-]?KEY|TOKEN|SECRET|CREDENTIAL|PASSWORD|^DSH_|^MEMU_|PROXY|^NODE_OPTIONS$|^NODE_PATH$)/i.test(key)))
  return { ...env, DSH_HOME: home, DSH_MEMU_HOME: data, DSH_MEMU_MEMORY_HOME: data,
    DSH_TELEMETRY_DISABLED: '1', DSH_MEMU_RT_INDEX: 'shadow', NO_PROXY: '127.0.0.1,localhost',
    NODE_OPTIONS: `--import=${pathToFileURL(path.join(run, 'runtime-loader.mjs')).href}` }
}
function modelPatch(port) {
  return `- id: llm-pi-ai\n  name: '@deepseek-ai/dsh-llm-pi-ai'\n  config:\n    providers:\n      memu-mock:\n        displayName: Isolated mock\n        api: openai-completions\n        baseURL: http://127.0.0.1:${port}/v1\n        headers:\n          Authorization: Bearer local-mock\n        models:\n          - id: dsh-mock-llm\n            name: Isolated mock\n            contextWindow: 128000\n            maxTokens: 4096\n            reasoningEfforts: false\n- id: agent-default-model\n  config:\n    provider: memu-mock\n    model: dsh-mock-llm\n`
}
function createProfile(kind, port) {
  output(`home/profiles/${profileName}/package.json`, { name: 'dsh-profile-recovery-host', private: true,
    dependencies: { 'dsh-memu-memory': '1.4.4' }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base',
      kind === 'web' ? '@deepseek-ai/dsh-web-app' : '@deepseek-ai/dsh-headless', 'dsh-memu-memory'] } } })
  output(`home/profiles/${profileName}/cordis.patch.yml`, modelPatch(port))
}
function launch(label, args, env) {
  const stdout = fs.openSync(path.join(run, label + '.stdout.log'), 'wx', 0o600)
  const stderr = fs.openSync(path.join(run, label + '.stderr.log'), 'wx', 0o600)
  const child = spawn(process.execPath, args, { cwd: workspace, env, windowsHide: true, stdio: ['ignore', stdout, stderr] })
  fs.closeSync(stdout)
  fs.closeSync(stderr)
  children.add(child)
  report.launchedProcesses ??= []
  const processRecord = { label, pid: child.pid, closed: false }
  report.launchedProcesses.push(processRecord)
  let resolveCompletion
  const completion = new Promise(resolve => { resolveCompletion = resolve })
  const job = { child, completion, processRecord }
  jobsByChild.set(child, job)
  child.once('error', error => {
    processRecord.errorCode = error.code || error.name
    resolveCompletion({ code: null, errorCode: processRecord.errorCode })
  })
  child.once('close', (code, signal) => {
    children.delete(child)
    processRecord.closed = true
    processRecord.exitCode = code
    processRecord.signal = signal
    resolveCompletion({ code, signal, errorCode: processRecord.errorCode })
  })
  return job
}
async function terminateOwnedProcess(job) {
  const child = job?.child
  if (!children.has(child)) return { pid: child?.pid ?? null, closed: true, alreadyClosed: true }
  if (!isOwnedChild(child, children, protectedPid)) {
    return { pid: child?.pid ?? null, closed: false, reason: 'not-an-owned-unprotected-child' }
  }

  let treeTermination = null
  if (process.platform === 'win32') {
    try {
      const result = spawnSync('taskkill.exe', taskkillArguments(child.pid), {
        windowsHide: true, stdio: 'ignore', timeout: TASKKILL_TIMEOUT_MS,
      })
      treeTermination = { status: result.status, signal: result.signal, errorCode: result.error?.code }
    } catch (error) {
      treeTermination = { status: null, signal: null, errorCode: error.code || error.name }
    }
  } else {
    child.kill('SIGTERM')
  }

  let closeOutcome = await waitBounded(job.completion, PROCESS_CLOSE_TIMEOUT_MS)
  if (closeOutcome.timedOut && process.platform !== 'win32') {
    child.kill('SIGKILL')
    closeOutcome = await waitBounded(job.completion, PROCESS_CLOSE_TIMEOUT_MS)
  }
  return { pid: child.pid, closed: !closeOutcome.timedOut && !children.has(child),
    treeTermination, closeTimedOut: Boolean(closeOutcome.timedOut) }
}
async function bounded(job, timeoutMs = 90000) {
  const outcome = await waitBounded(job.completion, timeoutMs)
  if (outcome.timedOut) {
    return { code: null, ...outcome, termination: await terminateOwnedProcess(job) }
  }
  return outcome
}
async function waitFor(predicate, ms = 90000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const result = await predicate()
    if (result) return result
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  throw Object.assign(new Error('isolated host readiness timeout'), { code: 'HOST_READINESS_TIMEOUT' })
}
async function freePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}
async function rpc(base, cookie, method, payload = {}) {
  const rpcId = crypto.randomUUID()
  const response = await fetch(base + '/dsh-memu-memory/' + method, { method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload }), signal: AbortSignal.timeout(15000) })
  const body = await response.json().catch(() => null)
  return { status: response.status, ok: response.ok && body?.result?.ok === true,
    value: body?.result?.value, code: body?.result?.error?.code,
    notFound: payload.query && body?.result?.error?.message === 'unknown memory: ' + payload.query }
}
function verifyDiagnosticReport(response) {
  const value = response.value || {}
  const { text, ...fields } = value
  let copied
  try { copied = JSON.parse(text) } catch {}
  check('web-rpc-diagnostic-report-contract', response.status === 200 && response.ok
    && value.schemaVersion === 1 && value.schema === 'dsh-memu-memory/diagnostic-report@1'
    && value.redacted === true && Number.isFinite(Date.parse(value.generatedAt))
    && typeof text === 'string' && JSON.stringify(copied) === JSON.stringify(fields), { status: response.status })

  const metadataBytes = fs.readFileSync(hostAnchor)
  const metadata = JSON.parse(metadataBytes)
  const runningEntryMatches = fs.realpathSync(hostBin).startsWith(fs.realpathSync(path.dirname(hostAnchor)) + path.sep)
  const host = value.runtime?.host
  const plugin = value.runtime?.plugin
  const hostMatches = runningEntryMatches && metadata.name === '@deepseek-ai/dsh' && metadata.version === '0.2.2-rc.5'
    && report.host.version === metadata.version && host?.version === metadata.version && host.package === metadata.name
    && host.source === 'running-entry/package.json' && host.status === 'observed'
  const pluginMatches = report.source.pluginVersion === '1.4.4' && plugin?.name === 'dsh-memu-memory'
    && plugin.version === report.source.pluginVersion && plugin.source === 'plugin/package.json'
  check('web-rpc-diagnostic-runtime-identity', hostMatches && pluginMatches, { hostMatches, pluginMatches, runningEntryMatches,
    entryMetadataSha256: hash(metadataBytes) })

  const names = ['host', 'plugin', 'engine', 'vector', 'state', 'rpc', 'workers']
  const components = value.components || {}
  const statuses = ['observed', 'skipped', 'not-built', 'unknown', 'absent', 'installing', 'error', 'degraded']
  const items = Array.isArray(value.environment?.items) ? value.environment.items : []
  check('web-rpc-diagnostic-seven-layers', Object.keys(components).length === names.length
    && names.every(name => statuses.includes(components[name]?.status) && components[name]?.source === name
      && components[name]?.evidence && typeof components[name].evidence === 'object')
    && items.length === names.length && names.every(name => items.filter(item => item.id === name).length === 1))
  const optionalSkipped = ['engine', 'vector'].every(name => components[name]?.status === 'skipped'
    && components[name]?.evidence?.route === 'lexical' && components[name]?.code === null
    && components[name]?.error === null && items.find(item => item.id === name)?.level === 'skipped')
  check('web-rpc-diagnostic-optional-engine-vector-skipped', optionalSkipped
    && components.engine?.evidence?.required === false && components.engine?.evidence?.affectsCurrentRoute === false
    && components.vector?.evidence?.active === false)

  const unverified = names.filter(name => ['unknown', 'absent', 'installing'].includes(components[name]?.status))
  const counts = { ok: 0, warn: 0, error: 0, skipped: 0 }
  for (const name of names) {
    const status = components[name]?.status
    counts[status === 'observed' ? 'ok' : status === 'error' ? 'error' : status === 'degraded' ? 'warn' : 'skipped']++
  }
  const health = value.health
  const coverage = health?.coverage
  const expectedStatus = counts.error ? 'error' : counts.warn ? 'degraded' : unverified.length ? 'unknown' : 'observed'
  check('web-rpc-diagnostic-health-coverage', coverage?.total === names.length && coverage?.observed === counts.ok
    && Array.isArray(coverage?.unverified) && JSON.stringify([...coverage.unverified].sort()) === JSON.stringify([...unverified].sort())
    && Object.entries(counts).every(([key, count]) => health?.counts?.[key] === count)
    && health?.status === expectedStatus && health?.ok === (counts.error === 0)
    && typeof health?.attention === 'boolean' && Array.isArray(health?.limitations) && health.limitations.length > 0
    && components.workers?.evidence?.residentPython?.status === 'unknown'
    && components.workers?.evidence?.consolidation?.processHealth === 'unknown'
    && unverified.every(name => items.find(item => item.id === name)?.ok === false))
  // Persist only fixed labels/counts and a digest, never the report or its text.
  report.web.diagnostics = { method: 'getDiagnosticReport', transport: 'same-origin-http',
    hostVersion: hostMatches ? '0.2.2-rc.5' : null, pluginVersion: pluginMatches ? '1.4.4' : null,
    componentStatuses: Object.fromEntries(names.map(name => [name, statuses.includes(components[name]?.status) ? components[name].status : null])),
    coverage: { observed: coverage?.observed === counts.ok ? counts.ok : null, total: names.length, unverified },
    textSha256: typeof text === 'string' ? hash(text) : null }
}
async function main() {
  protectedIdentity = processIdentity(protectedPid)
  report.productionProcessBefore = protectedIdentity
  for (const dir of [home, data, workspace, snapshot]) fs.mkdirSync(dir, { recursive: true })
  copySnapshot()
  cloneFixtures()
  output('runtime-loader.mjs', loaderSource())
  const env = cleanEnvironment()
  report.host = { bin: hostBin, binSha256: hash(fs.readFileSync(hostBin)), node: process.version, peerStubs: false }
  const version = await bounded(launch('host-version', [hostBin, '--version'], env))
  const hostVersion = fs.readFileSync(path.join(run, 'host-version.stdout.log'), 'utf8').trim()
  report.host.version = /^\d+\.\d+\.\d+[-.a-z0-9]*$/i.test(hostVersion) ? hostVersion : null
  check('installed-host-version', version.code === 0 && hostVersion === '0.2.2-rc.5', { version: report.host.version })
  mock = await startMockLlm({ port: 0, log: path.join(run, 'mock-llm.jsonl'), reply: 'Isolated host acceptance completed.' })
  createProfile('headless', mock.port)
  const dump = await bounded(launch('dumpconfig', [hostBin, '--profile', profileName, '--dump-config'], env))
  const dumped = fs.readFileSync(path.join(run, 'dumpconfig.stdout.log'), 'utf8')
  check('dumpconfig-plugin-loaded', dump.code === 0 && /name: dsh-memu-memory/.test(dumped), { exitCode: dump.code })
  if (options.only !== 'web') {
    const fixtureRun = await bounded(launch('fixtures', ['--import', pathToFileURL(path.join(run, 'runtime-loader.mjs')).href,
      path.join(repo, 'scripts/verify-host-fixtures.mjs'), '--run=' + run], env))
    check('copied-real-data-and-privacy', fixtureRun.code === 0, { exitCode: fixtureRun.code })
    if (fixtureRun.code !== 0) throw Object.assign(new Error('fixture validation failed'), { code: 'FIXTURE_VALIDATION_FAILED' })
    const task = 'Verify the existing project memory relevant to this isolated acceptance task. Reply briefly.'
    let headlessSessionId
    for (let turn = 1; turn <= 2; turn += 1) {
      const headless = await bounded(launch('headless-' + turn, [hostBin, '--profile', profileName, '--json',
        ...(headlessSessionId ? ['--session-id', headlessSessionId] : []), task], env))
      check('headless-process-' + turn, headless.code === 0, { exitCode: headless.code, timedOut: headless.timedOut || false })
      if (headless.code !== 0) throw Object.assign(new Error('headless host turn failed'), { code: 'HEADLESS_FAILED' })
      if (!headlessSessionId) {
        const lines = fs.readFileSync(path.join(run, 'headless-1.stdout.log'), 'utf8').split(/\r?\n/)
        for (const line of lines) {
          try { const item = JSON.parse(line); if (item.type === 'session') headlessSessionId = item.sessionId } catch {}
        }
        if (!headlessSessionId) throw Object.assign(new Error('headless session event missing'), { code: 'HEADLESS_SESSION_MISSING' })
      }
    }
    const file = locateSessionLog({ dshHome: home, sessionId: headlessSessionId })
    const events = file ? readSessionEvents(file) : []
    const headers = events.filter(event => event.type === 'request/header').map(event => event.data?.header)
    const toolNames = headers.map(header => (header?.tools || []).map(tool => tool.name).filter(name => name?.startsWith('memu_')).sort())
    const pluginMessages = events.filter(event => event.type === 'user/message' && event.data?.source?.kind === 'plugin:dsh-memu-memory')
    const guides = pluginMessages.filter(event => JSON.stringify(event.data).includes('<memory-guide'))
    const guideIds = [...new Set(guides.map(event => event.data?.id || event.seq))]
    const endings = events.filter(event => event.type === 'turn/end').map(event => event.data?.reason?.kind)
    report.headless = { events: events.length, toolNames, guideUniqueIds: guideIds, pluginMessages: pluginMessages.length, endings }
    const expectedNativeTools = new Set([
      'memu_global_list', 'memu_global_recall', 'memu_lexicon_propose', 'memu_lexicon_search',
      'memu_private_archive', 'memu_private_entity_merge_decide', 'memu_private_entity_merge_suggest',
      'memu_private_feedback', 'memu_private_link', 'memu_private_link_suggest', 'memu_private_list',
      'memu_private_recall', 'memu_private_remember', 'memu_private_remember_batch', 'memu_private_unpin',
      'memu_private_update', 'memu_status',
    ])
    const nativeToolDiff = names => ({
      missing: [...expectedNativeTools].filter(name => !names.includes(name)),
      extra: names.filter(name => !expectedNativeTools.has(name)),
    })
    check('headless-native-tool-schema', toolNames.length >= 2 && toolNames.every(names => {
      const diff = nativeToolDiff(names)
      return names.length === expectedNativeTools.size && diff.missing.length === 0 && diff.extra.length === 0
    }), {
      counts: toolNames.map(names => names.length),
      toolDiffs: toolNames.map(nativeToolDiff),
    })
    check('headless-main-agent-global-read-only', toolNames.length >= 2 && toolNames.every(names =>
      names.filter(name => name.startsWith('memu_global_')).every(name => ['memu_global_list', 'memu_global_recall'].includes(name))
      && names.includes('memu_private_feedback')))
    check('headless-guide-once-across-two-turns', guideIds.length === 1, { guides: guideIds.length })
    check('headless-turns-completed', endings.length === 2 && endings.every(kind => kind === 'completed'), { endings })
    const mockRecords = fs.readFileSync(path.join(run, 'mock-llm.jsonl'), 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
    report.mock = { requests: mockRecords.length, records: mockRecords.map(item => ({
      type: item.type, model: item.model, markers: item.markers,
      guideInSystem: (item.parts || []).some(part => part.role === 'system' && part.markers?.guide > 0),
    })) }
    check('mock-guide-never-system-prompt', mockRecords.length >= 2 && report.mock.records.every(item => !item.guideInSystem))
  }
  const webPort = await freePort()
  createProfile('web', mock.port)
  const web = launch('web', [hostBin, '--profile', profileName, '--no-open', '--host', '127.0.0.1', '--port', String(webPort)], env)
  const base = 'http://127.0.0.1:' + webPort
  // Launcher stdout is private evidence because it contains a one-use local token.
  const tokenUrl = await waitFor(() => {
    const log = fs.readFileSync(path.join(run, 'web.stdout.log'), 'utf8')
    return log.match(/http:\/\/[^\s]+\?token=[^\s]+/)?.[0]
  })
  if (new URL(tokenUrl).origin !== base) throw Object.assign(new Error('isolated authentication origin mismatch'), { code: 'AUTH_ORIGIN_MISMATCH' })
  report.stage = 'web-authentication'
  const auth = await fetch(tokenUrl, { redirect: 'manual', signal: AbortSignal.timeout(45000) })
  const cookie = auth.headers.getSetCookie().map(item => item.split(';')[0]).join('; ')
  check('web-authentication-cookie', auth.status === 303 && Boolean(cookie), { status: auth.status, cookieObtained: Boolean(cookie) })
  report.web = { base, cookieObtained: Boolean(cookie), credentialsPrinted: false }
  report.stage = 'web-rpc'
  const settings = await rpc(base, cookie, 'getSettingsState')
  check('webui-rpc-settings', settings.ok, { status: settings.status, code: settings.code })
  report.stage = 'web-diagnostic-report'
  verifyDiagnosticReport(await rpc(base, cookie, 'getDiagnosticReport', { limit: 100 }))
  report.stage = 'web-rpc'
  for (const route of ['/dsh-memu-memory/ui', '/dsh-memu-memory/settings', '/dsh-memu-memory/ui-assets/graph-view.js']) {
    const response = await fetch(base + route, { headers: { cookie }, signal: AbortSignal.timeout(5000) })
    const bytes = (await response.arrayBuffer()).byteLength
    check('webui-static-' + route.split('/').at(-1), response.ok && bytes > 0, { status: response.status, bytes })
  }
  const fixtures = JSON.parse(fs.readFileSync(path.join(run, 'fixtures/private.json'), 'utf8'))
  for (const fixture of fixtures) {
    const recall = await rpc(base, cookie, 'testRetrieval', { sessionId: fixture.sessionId, query: fixture.id, scope: 'private' })
    const actualIds = (recall.value?.files || []).map(item => item.id)
    check('web-rpc-real-id-' + fixture.domain, recall.ok && actualIds.includes(fixture.id), { expectedId: fixture.id, actualIds, status: recall.status })
  }
  const cross = await rpc(base, cookie, 'testRetrieval', { sessionId: fixtures[0].sessionId, query: fixtures[1].id, scope: 'private' })
  const crossIds = (cross.value?.files || []).map(item => item.id)
  check('web-rpc-cross-domain-denied', (cross.ok || cross.notFound) && !crossIds.includes(fixtures[1].id),
    { forbiddenId: fixtures[1].id, actualIds: crossIds, deniedAsUnknown: Boolean(cross.notFound) })
  report.webProcessCleanup = await terminateOwnedProcess(web)
  check('web-process-stopped', report.webProcessCleanup.closed, { pid: report.webProcessCleanup.pid })
  report.browserVerification = 'not performed; main agent owns browser verification'
}

try { await main() } catch (error) {
  report.failure = { code: error.code || error.name || 'ERROR', name: error.name, stage: report.stage }
  console.error(JSON.stringify({ failed: true, code: report.failure.code }))
} finally {
  const cleanupResults = await Promise.all([...children].map(child => terminateOwnedProcess(jobsByChild.get(child))))
  if (mock) await mock.close()
  report.cleanup = { ownChildrenRemaining: children.size, ownChildren: cleanupResults,
    mockClosed: !mock || !mock.server.listening }
  check('owned-processes-cleaned-with-bounded-waits', children.size === 0 && cleanupResults.every(item => item.closed),
    { remaining: children.size, processCount: cleanupResults.length })
  if (before.length) {
    const after = before.map(item => fingerprint(path.join(production, item.file)))
    output('production-after.json', after)
    report.productionAudit = before.map((item, i) => ({ file: item.file, unchanged: item.sha256 === after[i].sha256,
      beforeSha256: item.sha256, afterSha256: after[i].sha256, beforeBytes: item.bytes, afterBytes: after[i].bytes,
      productionRemainedLive: true, harnessWrote: false }))
    check('production-static-config-unchanged', report.productionAudit.filter(item => /(?:package\.json|patch\.yml|credentials\.yaml)$/.test(item.file)).every(item => item.unchanged))
    report.productionDynamicChanges = report.productionAudit.filter(item => !item.unchanged).map(item => item.file)
  }
  if (report.source) {
    const manifest = JSON.parse(fs.readFileSync(path.join(run, 'source-manifest.json'), 'utf8'))
    const changes = manifest.filter(item => {
      const file = path.join(repo, item.file)
      return !fs.existsSync(file) || hash(fs.readFileSync(file)) !== item.sha256
    }).map(item => item.file)
    const known = new Set(manifest.map(item => item.file))
    for (const root of ['lib', 'assets']) {
      for (const relative of sourceFiles(path.join(repo, root))) {
        const file = path.join(root, relative).replaceAll('\\', '/')
        if (!known.has(file)) changes.push(file)
      }
    }
    report.source.currentTreeMatches = changes.length === 0
    report.source.changedFilesDuringRun = changes
    if (report.phase.startsWith('frozen')) check('frozen-source-did-not-drift', changes.length === 0, { changedFiles: changes })
  }
  try {
    report.productionProcessAfter = processIdentity(protectedPid)
    check('production-process-preserved', JSON.stringify(protectedIdentity) === JSON.stringify(report.productionProcessAfter))
  } catch { check('production-process-preserved', false) }
  report.finishedAt = new Date().toISOString()
  report.ok = !report.failure && report.checks.every(item => item.ok)
  output('report.json', report)
  console.log(JSON.stringify({ ok: report.ok, report: path.join(run, 'report.json'), source: report.source?.snapshotSha256 }))
  process.exitCode = report.ok ? 0 : 1
}
