#!/usr/bin/env node
// Real DSH host vector-mode smoke (isolated or supplied DSH home). The probe runs
// inside the host process and exercises e5 local-vector switch + managed recall.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback
const hostBin = path.resolve(option('--host-bin', ''))
if (!option('--host-bin', '')) throw new Error('--host-bin is required')
assert.ok(fs.existsSync(hostBin), 'host bin missing: ' + hostBin)
const sourceRoot = path.resolve(path.dirname(hostBin), '../../..')
const pkgRoot = path.resolve(path.dirname(hostBin), '..')
const hostCwd = path.resolve(option('--host-cwd',
  fs.existsSync(path.join(sourceRoot, 'apps/cli/package.json')) ? sourceRoot
    : fs.existsSync(path.join(pkgRoot, 'package.json')) ? pkgRoot : process.cwd()))
const homeArg = option('--home', '')
const run = homeArg ? path.resolve(homeArg) : fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-vector-live-'))
const home = run
const data = path.join(home, 'dsh-memu-memory')
const workspace = path.join(home, 'workspace-vector-smoke')
const modelId = option('--model-id', 'multilingual-e5-small')
const runtimeDir = option('--runtime-dir', process.env.DSH_MEMU_EMBED_RUNTIME_DIR || '')
fs.mkdirSync(data, { recursive: true })
fs.mkdirSync(workspace, { recursive: true })

const packageVersion = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version
const save = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2))
}

const profileName = 'vector-live-smoke'
const profile = path.join(home, 'profiles', profileName)
for (const name of ['lib', 'assets', 'media', 'package.json', 'cordis.patch.yml']) {
  const source = path.join(repo, name)
  if (fs.existsSync(source)) fs.cpSync(source, path.join(profile, 'node_modules', 'dsh-memu-memory', name), { recursive: true })
}
try { fs.symlinkSync(path.join(repo, 'node_modules'), path.join(profile, 'node_modules', 'dsh-memu-memory', 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir') } catch {}

const reportFile = path.join(run, 'vector-report.json')
try { fs.rmSync(reportFile, { force: true }) } catch {}
const sessionId = option('--session-id', 'vector-live-session')
const probeRoot = path.join(profile, 'node_modules', 'dsh-memu-vector-probe')
save(path.join(probeRoot, 'package.json'), {
  name: 'dsh-memu-vector-probe', version: '0.0.0', private: true, type: 'module', main: './index.mjs',
  dsh: { bundle: { patch: './cordis.patch.yml' } },
})
save(path.join(probeRoot, 'cordis.patch.yml'), `- insert:
    - id: dsh-memu-vector-probe
      name: dsh-memu-vector-probe
      config:
        report: ${JSON.stringify(reportFile)}
        sessionId: ${JSON.stringify(sessionId)}
        workspace: ${JSON.stringify(workspace)}
        modelId: ${JSON.stringify(modelId)}
`)
save(path.join(probeRoot, 'index.mjs'), `import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const memuRoot = path.resolve(here, '../dsh-memu-memory')
const mod = name => import(pathToFileURL(path.join(memuRoot, 'lib', name)).href)

export function apply(ctx, config) {
  const report = value => fs.writeFileSync(config.report, JSON.stringify(value, null, 2))
  const fail = error => report({ ok: false, error: String(error?.stack || error) })
  const timeout = setTimeout(() => fail(new Error('vector live probe timed out')), 180000)
  ctx.inject(['tools'], scope => {
    scope.effect(() => {
      queueMicrotask(async () => {
        try {
          const state = await mod('state.js')
          const memory = await mod('memory.js')
          const svc = await mod('local-vector-service.js')
          const vp = await mod('vector-profile.js')
          state.updateSettings({
            memoryBackend: 'api', vectorSource: 'local', autoInstallEngine: false, sleepConsolidation: false, newSessionDefault: 'both',
            rerankMode: 'bounded', adaptiveVectorPolicy: true, explicitConfidenceGate: true, privateTopK: 5, vectorCandidateK: 24,
          })
          const binding = state.ensureSession(config.sessionId, { cwd: config.workspace, agentPreset: 'rp' })
          const libraryId = binding.libraryId
          state.setSessionBinding(config.sessionId, { useLibrary: true, libraryId })
          const exec = { agent: { session: { header: { id: config.sessionId, cwd: config.workspace, agentPreset: 'rp' } } } }
          const existingTitles = new Set(Object.values(state.readPrivateIndex(libraryId).entries || {}).map(entry => entry.title))
          const seeds = [
            { title: '码头旧书店蓝灯', content: '林眠在码头东侧经营一家旧书店，门口挂着一盏蓝色的小灯。' },
            { title: '承诺周五傍晚整理旧书', content: '林眠答应周五傍晚在书店等对方一起整理旧书。' },
            { title: '生日礼物深蓝色围巾', content: '生日礼物是一条手工编织的深蓝色围巾，林眠一直戴着。' },
            { title: '版本 v2.6.1 回滚步骤', content: 'v2.6.1 的回滚步骤：先停流量，再切回上一代配置。' },
          ]
          for (const seed of seeds) {
            if (!existingTitles.has(seed.title)) await memory.privateRemember({ exec, title: seed.title, content: seed.content })
          }
          state.flushState()
          const install = svc.getLocalVectorState().installations[config.modelId]
          assert.ok(install, 'model catalog entry missing: ' + config.modelId)
          if (!install.installed) {
            const downloaded = await svc.downloadLocalVectorModel(config.modelId, { confirmed: true, provider: 'modelscope' })
            assert.equal(downloaded.state.installations[config.modelId].installed, true, 'model download failed')
          }
          svc.selectLocalVectorModel(config.modelId)
          const active = vp.activeProfile()
          const databases = active ? vp.activeDatabases() : null
          const alreadyActive = active?.catalogId === config.modelId && Boolean(databases?.libraries?.[libraryId])
          if (!alreadyActive) {
            const switched = await svc.switchLocalVectorProfile({ force: true })
            assert.ok(switched.result?.ok, 'vector profile switch failed: ' + JSON.stringify(switched.result))
          }
          const activeNow = vp.activeProfile()
          assert.equal(activeNow?.catalogId, config.modelId, 'active profile must be the requested model')
          const checks = ['vector-profile-active:' + activeNow.catalogId + ':' + activeNow.dimension]

          const timings = []
          let semantic
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const started = performance.now()
            semantic = await memory.privateRecall({ exec, query: '码头旧书店门口挂着什么', relevanceThreshold: 0, topK: 5 })
            timings.push({ attempt, ms: +(performance.now() - started).toFixed(1), route: semantic.recallRoute, vectorMs: +(semantic.trace?.latency?.vectorMs || 0).toFixed(1), errors: semantic.errors || [] })
          }
          assert.equal(semantic.recallRoute, 'managed-vector-rrf', 'semantic recall must use managed vectors: ' + JSON.stringify(semantic.errors || []))
          assert.ok(semantic.files.some(file => /蓝灯|蓝色的小灯|旧书店/.test(String(file.entry?.title || '') + ' ' + String(file.entry?.content || ''))), 'vector recall must find the harbor memory: ' + JSON.stringify({ route: semantic.recallRoute, files: semantic.files.map(file => [file.name, file.entry?.title]), errors: semantic.errors || [], policy: semantic.trace?.request?.policy }))
          assert.ok(semantic.confidence, 'confidence is returned')
          checks.push('managed-vector-recall')

          const repeated = await memory.privateRecall({ exec, query: '码头旧书店门口挂着什么', relevanceThreshold: 0, topK: 5 })
          assert.equal(repeated.recallRoute, 'managed-vector-rrf')
          checks.push('repeated-query-cache')

          const auto = await memory.privateRecall({ exec, query: '林眠在桥头老茶馆常坐哪里', relevanceThreshold: 0, topK: 3, purpose: 'automatic' })
          assert.equal(auto.recallRoute, 'managed-vector-rrf', 'automatic recall must stay on managed vectors: ' + JSON.stringify(auto.errors || []))
          assert.equal(auto.abstained, false)
          checks.push('automatic-vector-recall')

          const exact = await memory.privateRecall({ exec, query: 'v2.6.1 怎么回滚', relevanceThreshold: 0, topK: 5 })
          assert.equal(exact.trace.request.policy.useVector, false, 'exact symbols skip vectors')
          assert.ok(exact.files.some(file => file.name === 'mem-vec-version' || String(file.entry?.title || '').includes('v2.6.1')))
          checks.push('exact-symbol-lexical')

          const marker = '紫苏叶热汤面' + Date.now().toString(36)
          const written = await memory.privateRemember({ exec, title: '新写的' + marker + '记录', content: '傍晚海风很大，他们在码头吃了' + marker + '，碗里加了紫苏叶。' })
          assert.ok(written.id)
          const afterWrite = await memory.privateRecall({ exec, query: marker, relevanceThreshold: 0, topK: 5 })
          assert.equal(afterWrite.recallRoute, 'managed-vector-rrf')
          assert.ok(afterWrite.files.some(file => file.name === written.id || String(file.entry?.title || '').includes(marker)), 'new write is recalled through vectors: ' + JSON.stringify(afterWrite.files.map(file => [file.name, file.entry?.title])))
          checks.push('write-then-vector-recall')

          state.flushState()
          clearTimeout(timeout)
          report({ ok: true, checks, modelId: activeNow.catalogId, dimension: activeNow.dimension, timings, files: semantic.files.map(f => f.name), trace: semantic.trace })
        } catch (error) {
          clearTimeout(timeout)
          fail(error)
        }
      })
    })
  })
}
`)

save(path.join(profile, 'package.json'), {
  name: 'dsh-profile-vector-live-smoke', private: true,
  dependencies: { 'dsh-memu-memory': packageVersion, 'dsh-memu-vector-probe': '0.0.0' },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-memu-memory', 'dsh-memu-vector-probe'] } },
})
save(path.join(profile, 'cordis.yml'), '[]\n')
save(path.join(profile, 'cordis.patch.yml'), '[]\n')

const port = await new Promise((resolve, reject) => {
  const server = net.createServer()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => {
    const value = server.address().port
    server.close(error => error ? reject(error) : resolve(value))
  })
})
const stdout = fs.openSync(path.join(run, 'host.stdout.log'), 'w')
const stderr = fs.openSync(path.join(run, 'host.stderr.log'), 'w')
const environment = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !/(API[_-]?KEY|TOKEN|SECRET|CREDENTIAL|PASSWORD|^DSH_|^MEMU_|PROXY|^NODE_OPTIONS$|^NODE_PATH$)/i.test(key)))
const childEnv = { ...environment, DSH_HOME: home, DSH_MEMU_HOME: data, DSH_MEMU_MEMORY_HOME: data,
  DSH_TELEMETRY_DISABLED: '1', NO_PROXY: '127.0.0.1,localhost' }
if (runtimeDir) childEnv.DSH_MEMU_EMBED_RUNTIME_DIR = runtimeDir
const child = spawn(process.execPath, [hostBin, '--profile', profileName, '--no-open', '--host', '127.0.0.1', '--port', String(port)], {
  cwd: hostCwd, windowsHide: true, stdio: ['ignore', stdout, stderr], env: childEnv,
})
fs.closeSync(stdout)
fs.closeSync(stderr)

const waitFor = async (predicate, timeout = 180000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = predicate()
    if (value) return value
    if (child.exitCode !== null) throw new Error(`host exited before report (code ${child.exitCode})`)
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  throw new Error('host vector smoke timed out')
}

let failure
try {
  const report = await waitFor(() => fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : null)
  if (!report.ok) throw new Error(report.error)
  console.log(JSON.stringify({ ok: true, host: hostBin, home, checks: report.checks, model: report.modelId, dimension: report.dimension, timings: report.timings, files: report.files }, null, 2))
} catch (error) {
  failure = error
  const stderrText = fs.existsSync(path.join(run, 'host.stderr.log')) ? fs.readFileSync(path.join(run, 'host.stderr.log'), 'utf8') : ''
  const stdoutText = fs.existsSync(path.join(run, 'host.stdout.log')) ? fs.readFileSync(path.join(run, 'host.stdout.log'), 'utf8') : ''
  console.error(JSON.stringify({ ok: false, home, error: String(error?.stack || error), stderr: stderrText.slice(-4000), stdout: stdoutText.slice(-2000) }, null, 2))
} finally {
  if (child.exitCode === null) child.kill('SIGTERM')
  await Promise.race([new Promise(resolve => child.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 5000))])
  if (process.platform === 'win32' && child.pid) {
    try { spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }) } catch {}
  }
}
if (failure) process.exitCode = 1
