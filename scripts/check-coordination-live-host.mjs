// Boot the real DeepSeek Harness profile loader with a sibling probe plugin.
// The run uses an isolated DSH_HOME and synthetic bindings only.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

const repo = path.resolve(import.meta.dirname, '..')
const args = process.argv.slice(2)
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback
const hostBin = path.resolve(option('--host-bin', path.resolve(repo, '../../deepseek-harness/apps/cli/lib/bin.js')))
assert.ok(fs.existsSync(hostBin), `host launcher not found: ${hostBin}`)

const run = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-coordination-live-'))
const home = path.join(run, 'home')
const data = path.join(home, 'memu')
const profile = path.join(home, 'profiles', 'coordination-smoke')
const reportFile = path.join(run, 'report.json')
const sessionId = 'coordination-live-session'
const workspace = path.join(run, 'workspace')
fs.mkdirSync(workspace, { recursive: true })
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = data
process.env.DSH_MEMU_MEMORY_HOME = data

const state = await import('../lib/state.js')
const ledger = await import('../lib/consolidation-ledger.js')
state.updateSettings({ autoInstallEngine: false, sleepConsolidation: false, memoryBackend: 'agent', newSessionDefault: 'off' })
state.ensureSession(sessionId + '-off', { cwd: workspace, createLibrary: false })
state.ensureSession(sessionId, { cwd: workspace })
state.setSessionBinding(sessionId, { useLibrary: true })
const binding = state.getSessionBinding(sessionId)
const ref = (id, revision = 'r1') => ({ scope: 'private', libraryId: binding.libraryId, id, revision })
state.markInjectedRefs(sessionId, [], 1, {
  messageId: 'guide-message',
  hostTurn: 1,
  actions: { patch: { guideRulesKey: 'live-rules', guideMessageAt: '2026-12-15T00:00:00.000Z' } },
})
state.markInjectedRefs(sessionId, [ref('memory-a'), ref('memory-b')], 2, {
  messageId: 'recall-old',
  hostTurn: 2,
  actions: { anchor: true },
})
state.markInjectedRefs(sessionId, [ref('memory-b', 'r2'), ref('memory-c')], 3, {
  messageId: 'recall-kept',
  hostTurn: 3,
})
ledger.skipRange({
  sessionId,
  snapshot: { fromSeq: 0, throughSeq: 10, hash: 'live-checked-10', eventCount: 11 },
  reasonCode: 'no-value',
})
ledger.noteEvidence({ sessionId, fromSeq: 11, throughSeq: 12 })
state.flushState()

const packageVersion = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version
const save = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2))
}
for (const name of ['lib', 'assets', 'media', 'package.json', 'cordis.patch.yml']) {
  const source = path.join(repo, name)
  if (fs.existsSync(source)) fs.cpSync(source, path.join(profile, 'node_modules', 'dsh-memu-memory', name), { recursive: true })
}

const probeRoot = path.join(profile, 'node_modules', 'dsh-coordination-smoke')
save(path.join(probeRoot, 'package.json'), {
  name: 'dsh-coordination-smoke',
  version: '0.0.0',
  private: true,
  type: 'module',
  main: './index.mjs',
  dsh: { bundle: { patch: './cordis.patch.yml' } },
})
save(path.join(probeRoot, 'cordis.patch.yml'), `- insert:
    - id: dsh-coordination-smoke
      name: dsh-coordination-smoke
      config:
        report: ${JSON.stringify(reportFile)}
        sessionId: ${JSON.stringify(sessionId)}
`)
save(path.join(probeRoot, 'index.mjs'), `import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const memuRoot = path.resolve(here, '../dsh-memu-memory')
const ledger = await import(pathToFileURL(path.join(memuRoot, 'lib/consolidation-ledger.js')).href)
const state = await import(pathToFileURL(path.join(memuRoot, 'lib/state.js')).href)

export function apply(ctx, config) {
  let started = false
  const report = value => fs.writeFileSync(config.report, JSON.stringify(value, null, 2))
  const fail = error => report({ ok: false, error: String(error?.stack || error) })
  const timeout = setTimeout(() => fail(new Error('memuCoordination did not become visible to a sibling plugin')), 20000)
  ctx.inject(['memuCoordination'], scope => {
    clearTimeout(timeout)
    scope.effect(() => {
      if (started) return
      started = true
      queueMicrotask(async () => {
        try {
          const service = scope.get('memuCoordination')
          const sid = config.sessionId
          const checks = []
          assert.equal(service.protocol, 'dsh.memu-coordination')
          assert.equal(service.version, 1)
          const timerKey = ['std:timer', 'timer'].find(name => scope.get(name))
          assert.ok(timerKey, 'host must expose one Cordis timer service')
          checks.push('host-timer-' + timerKey)
          const sync = service.getSessionSyncState(sid)
          assert.equal(sync.bound, true)
          assert.equal(sync.internal, false)
          assert.equal(sync.memoryActive, true)
          assert.equal(sync.consolidationEligible, true)
          assert.equal(sync.checkedThroughSeq, 10)
          assert.equal(sync.pendingThroughSeq, 12)
          assert.equal(sync.consolidating.active, false)
          const internalId = sid + '-internal'
          state.setSessionBinding(internalId, { ...state.getSessionBinding(sid), consolidationFork: true })
          assert.equal(service.getSessionSyncState(internalId).internal, true)
          state.deleteSessionBinding(internalId)
          checks.push('sibling-service-and-read-only-cursor')

          const offId = sid + '-off'
          const off = service.getSessionSyncState(offId)
          assert.equal(off.bound, true)
          assert.equal(off.memoryActive, false)
          assert.equal(off.consolidationEligible, false)
          assert.equal(off.checkedThroughSeq, null)
          assert.equal(off.pendingThroughSeq, null)
          const fold = service.beginExternalCompaction(offId, { throughSeq: 8 })
          assert.equal(fold.ok, true)
          assert.equal(service.commitExternalCompaction(fold.token, {
            foldedMessageIds: [], preservedGuide: true, preservedAnchor: true,
          }).ok, true)
          assert.equal(service.getSessionSyncState(offId).externalFold.active, false)
          checks.push('default-off-session-can-fold-without-cursor')

          const notified = service.notifyExternalCompaction(sid, {
            foldedMessageIds: ['recall-old'],
            preservedGuide: true,
            preservedAnchor: false,
            foldedRange: { startSeq: 2, endSeq: 7 },
          })
          assert.deepEqual(notified.releasedMessageIds, ['recall-old'])
          assert.deepEqual(notified.releasedMemoryIds, ['memory-a'])
          checks.push('partial-recall-release')

          const binding = state.getSessionBinding(sid)
          const versionBefore = ledger.sessionState(sid).externalFoldVersion
          const first = service.beginExternalCompaction(sid, { throughSeq: 10, leaseMs: 30000 })
          assert.equal(first.ok, true)
          assert.equal(first.checkedThroughSeq, 10)
          assert.equal(service.getSessionSyncState(sid).externalFold.active, true)
          const conflict = service.beginExternalCompaction(sid)
          assert.equal(conflict.reasonCode, 'external-fold-held')
          assert.equal(Object.hasOwn(conflict, 'token'), false)
          assert.equal(ledger.beginJob({
            sessionId: sid, jobId: 'blocked-by-fold', binding,
            snapshot: { fromSeq: 0, throughSeq: 10, hash: 'live-checked-10', eventCount: 11 },
          }).reasonCode, 'external-fold-held')
          assert.equal(service.abortExternalCompaction(first.token).ok, true)
          checks.push('external-reservation-blocks-consolidation')

          const afterAbort = ledger.beginJob({
            sessionId: sid, jobId: 'after-abort', binding,
            snapshot: { fromSeq: 0, throughSeq: 10, hash: 'live-checked-10', eventCount: 11 },
          })
          assert.equal(afterAbort.ok, true)
          ledger.failJob({ sessionId: sid, jobId: 'after-abort' })

          const second = service.beginExternalCompaction(sid, { leaseMs: 30000 })
          assert.equal(second.ok, true)
          const committed = service.commitExternalCompaction(second.token, {
            foldedMessageIds: [],
            preservedGuide: true,
            preservedAnchor: true,
          })
          assert.equal(committed.ok, true)
          assert.equal(committed.leaseReleased, true)
          const stale = ledger.beginJob({
            sessionId: sid, jobId: 'stale-snapshot', binding,
            snapshot: { fromSeq: 0, throughSeq: 10, hash: 'live-checked-10', eventCount: 11 },
            expectedExternalFoldVersion: versionBefore,
          })
          assert.equal(stale.reasonCode, 'external-fold-changed')
          const currentVersion = ledger.sessionState(sid).externalFoldVersion
          const fresh = ledger.beginJob({
            sessionId: sid, jobId: 'fresh-snapshot', binding,
            snapshot: { fromSeq: 0, throughSeq: 10, hash: 'live-checked-10', eventCount: 11 },
            expectedExternalFoldVersion: currentVersion,
          })
          assert.equal(fresh.ok, true)
          ledger.failJob({ sessionId: sid, jobId: 'fresh-snapshot' })
          checks.push('commit-and-cross-process-snapshot-fence')

          const running = ledger.beginJob({
            sessionId: sid, jobId: 'running-before-fold', binding,
            snapshot: { fromSeq: 0, throughSeq: 10, hash: 'live-checked-10', eventCount: 11 },
          })
          assert.equal(running.ok, true)
          assert.equal(service.beginExternalCompaction(sid).reasonCode, 'lease-held')
          ledger.failJob({ sessionId: sid, jobId: 'running-before-fold' })
          checks.push('active-consolidation-blocks-external-fold')
          state.flushState()
          report({ ok: true, checks })
        } catch (error) {
          fail(error)
        }
      })
    })
  })
}
`)

save(path.join(profile, 'package.json'), {
  name: 'dsh-profile-coordination-smoke',
  private: true,
  dependencies: { 'dsh-memu-memory': packageVersion, 'dsh-coordination-smoke': '0.0.0' },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-memu-memory', 'dsh-coordination-smoke'] } },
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
const stdout = fs.openSync(path.join(run, 'host.stdout.log'), 'wx')
const stderr = fs.openSync(path.join(run, 'host.stderr.log'), 'wx')
const environment = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !/(API[_-]?KEY|TOKEN|SECRET|CREDENTIAL|PASSWORD|^DSH_|^MEMU_|PROXY|^NODE_OPTIONS$|^NODE_PATH$)/i.test(key)))
const child = spawn(process.execPath, [
  hostBin, '--profile', 'coordination-smoke', '--no-open', '--host', '127.0.0.1', '--port', String(port),
], {
  cwd: path.dirname(path.dirname(path.dirname(hostBin))),
  windowsHide: true,
  stdio: ['ignore', stdout, stderr],
  env: { ...environment, DSH_HOME: home, DSH_MEMU_HOME: data, DSH_MEMU_MEMORY_HOME: data,
    DSH_TELEMETRY_DISABLED: '1', NO_PROXY: '127.0.0.1,localhost' },
})
fs.closeSync(stdout)
fs.closeSync(stderr)

const waitFor = async (predicate, timeout = 60000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = predicate()
    if (value) return value
    if (child.exitCode !== null) throw new Error(`host exited before smoke report (code ${child.exitCode})`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('host smoke timed out')
}

let report
let failure
try {
  report = await waitFor(() => fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : null)
  if (!report.ok) throw new Error(report.error)
  const saved = JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8'))
  const session = saved.sessions[sessionId]
  assert.equal(Number(session.injectionEpoch || 0), 0)
  assert.equal(session.guideRulesKey, 'live-rules')
  assert.equal(session.anchorPushed, false)
  assert.equal(session.reinjectPending, true)
  assert.ok(session.revokedInjectionMessages.includes('recall-old'))
  assert.ok(session.acceptedMemoryMessages.some(record => record.messageId === 'recall-kept'))
  assert.equal(ledger.sessionState(sessionId).externalFold, null)
  assert.equal(ledger.sessionState(sessionId).inflight, null)
  console.log(JSON.stringify({ ok: true, run, checks: report.checks, host: hostBin }, null, 2))
} catch (error) {
  failure = error
  const stderrText = fs.existsSync(path.join(run, 'host.stderr.log')) ? fs.readFileSync(path.join(run, 'host.stderr.log'), 'utf8') : ''
  const stdoutText = fs.existsSync(path.join(run, 'host.stdout.log')) ? fs.readFileSync(path.join(run, 'host.stdout.log'), 'utf8') : ''
  console.error(JSON.stringify({ ok: false, run, error: String(error?.stack || error), report,
    stderr: stderrText.slice(-4000), stdout: stdoutText.slice(-2000) }, null, 2))
} finally {
  if (child.exitCode === null) child.kill('SIGTERM')
  await Promise.race([
    new Promise(resolve => child.once('exit', resolve)),
    new Promise(resolve => setTimeout(resolve, 5000)),
  ])
}
if (failure) process.exitCode = 1
