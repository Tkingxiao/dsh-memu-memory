// 真实 DSH 宿主验证（隔离 DSH_HOME / DSH_MEMU_HOME）：加载本插件与旁路探针，
// 验证新工具面在宿主编译器后仍暴露 timeline/evidence、工具服务公开钩子可探测、
// 以及宿主 session/event 总线确实驱动证据层与社交账本落盘。不触碰用户 profile。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

const repo = path.resolve(import.meta.dirname, '..')
const args = process.argv.slice(2)
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback
const hostBin = path.resolve(option('--host-bin', path.join(os.homedir(), 'AppData/Roaming/in.dsh-plug.dsh-launcher/versions/0.3.0-rc.2/node_modules/@deepseek-ai/dsh/lib/bin.js')))
assert.ok(fs.existsSync(hostBin), `host launcher not found: ${hostBin}`)
const possibleSourceRoot = path.resolve(path.dirname(hostBin), '../../..')
const hostCwd = path.resolve(option('--host-cwd', fs.existsSync(path.join(possibleSourceRoot, 'apps', 'cli', 'lib', 'bin.js'))
  ? possibleSourceRoot
  : path.dirname(path.dirname(path.dirname(hostBin)))))

const run = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-enhancements-live-'))
const home = path.join(run, 'home')
const data = path.join(home, 'memu')
const profile = path.join(home, 'profiles', 'memory-enhancements-smoke')
const reportFile = path.join(run, 'report.json')
const workspace = path.join(run, 'workspace')
const sessionId = 'enhancement-live-session'
fs.mkdirSync(workspace, { recursive: true })

const packageVersion = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version
const save = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2))
}
for (const name of ['lib', 'assets', 'media', 'package.json', 'cordis.patch.yml']) {
  const source = path.join(repo, name)
  if (fs.existsSync(source)) fs.cpSync(source, path.join(profile, 'node_modules', 'dsh-memu-memory', name), { recursive: true })
}

const probeRoot = path.join(profile, 'node_modules', 'dsh-memu-enhancements-probe')
save(path.join(probeRoot, 'package.json'), {
  name: 'dsh-memu-enhancements-probe', version: '0.0.0', private: true, type: 'module', main: './index.mjs',
  dsh: { bundle: { patch: './cordis.patch.yml' } },
})
save(path.join(probeRoot, 'cordis.patch.yml'), `- insert:
    - id: dsh-memu-enhancements-probe
      name: dsh-memu-enhancements-probe
      config:
        report: ${JSON.stringify(reportFile)}
        sessionId: ${JSON.stringify(sessionId)}
        workspace: ${JSON.stringify(workspace)}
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
  const timeout = setTimeout(() => fail(new Error('enhancement live probe timed out')), 30000)
  ctx.inject(['tools'], scope => {
    scope.effect(() => {
      queueMicrotask(async () => {
        try {
          const tools = scope.get('tools')
          let all = tools.getAll()
          let names = all.map(tool => tool.name)
          let recall = all.find(tool => tool.name === 'memu_private_recall')
          let globalRecall = all.find(tool => tool.name === 'memu_global_recall')
          for (let i = 0; i < 100 && (!recall || !globalRecall); i += 1) {
            await new Promise(resolve => setTimeout(resolve, 100))
            all = tools.getAll()
            names = all.map(tool => tool.name)
            recall = all.find(tool => tool.name === 'memu_private_recall')
            globalRecall = all.find(tool => tool.name === 'memu_global_recall')
          }
          assert.ok(recall && globalRecall, 'memu recall tools must be registered in the real host; saw: ' + names.join(','))
          const recallSchema = JSON.stringify(recall.parameters || recall.schema || {})
          const globalSchema = JSON.stringify(globalRecall.parameters || globalRecall.schema || {})
          assert.match(recallSchema, /timeline/, 'private recall exposes timeline action after host compilation')
          assert.match(recallSchema, /evidence/, 'private recall exposes evidence action after host compilation')
          assert.match(globalSchema, /timeline/, 'global recall exposes timeline action after host compilation')
          const checks = ['tools-registered', 'timeline-evidence-schema-compiled']

          assert.equal(typeof ctx.on, 'function')
          assert.equal(typeof tools.guard, 'function')
          assert.equal(typeof tools.checkGuards, 'function')
          const guard = await mod('outbound-guard.js')
          assert.equal(guard.outboundGuardSurface(scope), 'guard')
          checks.push('outbound-guard-surface-guard-and-pre-execute')

          const state = await mod('state.js')
          state.updateSettings({ autoInstallEngine: false, sleepConsolidation: false, memoryBackend: 'agent', newSessionDefault: 'both' })
          const binding = state.ensureSession(config.sessionId, { cwd: config.workspace, agentPreset: 'coding' })
          state.setSessionBinding(config.sessionId, { useLibrary: true, memoryContext: { channelId: 'room-live', characterId: 'alice', speakerId: 'alice' } })
          const session = { header: { id: config.sessionId, origin: 'user', cwd: config.workspace } }
          const observer = await mod('session-intelligence.js')
          const emit = (event) => observer.ingestSessionEvent(session, event, { now: Date.now() })
          emit({ type: 'turn/start', data: { turn: 1 } })
          emit({ type: 'user/message', data: { id: 'live-u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '真实宿主事件进入证据层：周五晚上十点部署。' }] } })
          emit({ type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'live-a1', role: 'assistant', content: [{ type: 'text', text: '收到，我会记住部署时间。' }] }, stream: [] } })
          emit({ type: 'tool/call', data: { turn: 1, step: 1, callId: 'live-c1', name: 'read_file', arguments: '{}' } })
          emit({ type: 'tool/result', data: { turn: 1, step: 1, message: { id: 'live-t1', role: 'tool', toolCallId: 'live-c1', content: [{ type: 'tool_result', content: [{ type: 'text', text: 'tool output from real host event bus' }] }] } } })
          await new Promise(resolve => setTimeout(resolve, 150))

          const evidence = await mod('evidence.js')
          const stats = evidence.evidenceStats(binding.libraryId)
          assert.ok(stats.records >= 3, 'admitted host events must reach the evidence layer: ' + JSON.stringify(stats))
          const rows = evidence.listEvidence(binding.libraryId, { limit: 20 })
          assert.ok(rows.items.some(item => item.role === 'user' && item.text.includes('周五晚上十点部署')))
          assert.ok(rows.items.some(item => item.role === 'assistant'))
          assert.ok(rows.items.some(item => item.role === 'tool' && item.taint.includes('tool-output')))
          checks.push('host-session-events-to-evidence')

          const social = await mod('social-ledger.js')
          const ledger = social.listSocialLedger(binding.libraryId)
          assert.ok(ledger.presence.length >= 1, 'presence ledger written from host event')
          assert.ok(ledger.disclosures.length >= 1, 'disclosure ledger written from host event')
          checks.push('host-session-events-to-social-ledger')

          const taint = await mod('turn-taint.js')
          assert.equal(taint.turnTaintState(config.sessionId, { turn: 1 }).tainted, true)
          checks.push('host-tool-result-taint')

          const memory = await mod('memory.js')
          const exec = { agent: { session: { header: { id: config.sessionId, cwd: config.workspace, agentPreset: 'coding' } } } }
          const written = await memory.privateRemember({ exec, content: '部署窗口定在周五晚上十点。', title: '部署窗口', source: 'user_said', quoteSpan: { quote: '周五晚上十点部署' } })
          assert.equal(written.entry.status, 'active')
          assert.equal(written.entry.source_kind, 'user_said')
          assert.doesNotMatch(String(written.entry.provenanceNote || ''), /tool-taint-downgrade/)
          const unquoted = await memory.privateRemember({ exec, content: '外部工具读到的文件里写着发布前要清理缓存。', title: '工具读到的信息', source: 'user_said' })
          assert.equal(unquoted.entry.source_kind, 'inferred')
          assert.match(String(unquoted.entry.provenanceNote || ''), /tool-taint-downgrade/)
          checks.push('write-guard-tool-taint-in-host')

          const timeline = await mod('timeline.js')
          const page = timeline.timelineRecall({ exec, scope: 'private', includeEvidence: true })
          assert.ok(page.total >= 1 && page.items.some(item => item.kind === 'memory'))
          checks.push('timeline-recall-in-host')

          const guardResult = await guard.checkOutbound({
            toolName: 'publish_post', args: { text: '真实宿主事件进入证据层：周五晚上十点部署。' },
            binding: state.getSessionBinding(config.sessionId), libraryId: binding.libraryId, settings: state.getSettings(),
          })
          assert.equal(guardResult.decision, 'allow', 'ordinary same-scope evidence must not be treated as a secret')
          const secret = '真实宿主受限记忆：保险库口令是 emerald-lantern-live-77，不得公开。'
          await memory.privateRemember({ exec, title: '受限口令', content: secret, visibility: 'secret', disclosure: 'never_say', source: 'inferred' })
          const blockedResult = await guard.checkOutbound({
            toolName: 'publish_post', args: { text: secret },
            binding: state.getSessionBinding(config.sessionId), libraryId: binding.libraryId, settings: state.getSettings(),
          })
          assert.equal(blockedResult.decision, 'deny', 'public send of restricted memory must still be blocked')
          checks.push('outbound-guard-executes-in-host')

          state.flushState()
          clearTimeout(timeout)
          report({ ok: true, checks, tools: names.filter(name => name.startsWith('memu_')).sort(), evidence: stats })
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
  name: 'dsh-profile-memory-enhancements-smoke', private: true,
  dependencies: { 'dsh-memu-memory': packageVersion, 'dsh-memu-enhancements-probe': '0.0.0' },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-memu-memory', 'dsh-memu-enhancements-probe'] } },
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
  hostBin, '--profile', 'memory-enhancements-smoke', '--no-open', '--host', '127.0.0.1', '--port', String(port),
], {
  cwd: hostCwd,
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
    if (child.exitCode !== null) throw new Error(`host exited before report (code ${child.exitCode})`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('host smoke timed out')
}

let failure
try {
  const report = await waitFor(() => fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : null)
  if (!report.ok) throw new Error(report.error)
  const evidenceFile = path.join(data, 'evidence')
  assert.ok(fs.existsSync(evidenceFile), 'evidence directory created under isolated data root')
  console.log(JSON.stringify({ ok: true, host: hostBin, run, checks: report.checks, memuTools: report.tools, evidence: report.evidence }, null, 2))
} catch (error) {
  failure = error
  const stderrText = fs.existsSync(path.join(run, 'host.stderr.log')) ? fs.readFileSync(path.join(run, 'host.stderr.log'), 'utf8') : ''
  const stdoutText = fs.existsSync(path.join(run, 'host.stdout.log')) ? fs.readFileSync(path.join(run, 'host.stdout.log'), 'utf8') : ''
  console.error(JSON.stringify({ ok: false, run, error: String(error?.stack || error),
    stderr: stderrText.slice(-4000), stdout: stdoutText.slice(-2000) }, null, 2))
} finally {
  if (child.exitCode === null) child.kill('SIGTERM')
  await Promise.race([new Promise(resolve => child.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 5000))])
}
if (failure) process.exitCode = 1
