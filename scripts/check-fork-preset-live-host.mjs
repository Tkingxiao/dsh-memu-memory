#!/usr/bin/env node
// 真实宿主验证：整理 fork 是否只挂「父人格 + 记忆工具」。
//
// 全程走生产路径：真宿主进程、真 Web /api（session/create + session/prompt）、真预设
// registry、真 session/event 总线。父会话由宿主自己用标准预设建出来并跑一个真回合；
// 旁路探针（scripts/fork-preset-live-probe.mjs）随后触发一次真实整理，从子会话实际
// 发出的 request/header 里核对工具表，再从持久日志和父库核对写入回执。
//
// 用法：
//   node scripts/check-fork-preset-live-host.mjs --host-bin <host>/apps/cli/lib/bin.js --host-cwd <host-root>
//   不给 --host-bin 时用本机 launcher 的 0.3.0-rc.2 桌面构建。
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { startMockLlm } from './mock-llm.mjs'
import { locateSessionLog, readSessionEvents } from './drive-session.mjs'

const repo = path.resolve(import.meta.dirname, '..')
const args = process.argv.slice(2)
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback
const hostBin = path.resolve(option('--host-bin',
  path.join(os.homedir(), 'AppData/Roaming/in.dsh-plug.dsh-launcher/versions/0.3.0-rc.2/node_modules/@deepseek-ai/dsh/lib/bin.js')))
assert.ok(fs.existsSync(hostBin), 'host bin not found: ' + hostBin)
const sourceRoot = path.resolve(path.dirname(hostBin), '../../..')
const hostCwd = path.resolve(option('--host-cwd',
  fs.existsSync(path.join(sourceRoot, 'apps/cli/lib/bin.js')) ? sourceRoot : path.dirname(path.dirname(path.dirname(hostBin)))))

const run = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-fork-preset-'))
const home = path.join(run, 'home')
const data = path.join(home, 'memu')
const workspace = path.join(run, 'workspace')
const profile = path.join(home, 'profiles', 'fork-preset-live')
const reportFile = path.join(run, 'report.json')
const targetFile = path.join(run, 'target.json')
fs.mkdirSync(workspace, { recursive: true })
fs.mkdirSync(profile, { recursive: true })

const packageVersion = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version
const save = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2))
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const scrub = text => String(text || '')
  .replace(/([?&]token=)[^&\s"']+/gi, '$1[REDACTED]')
  .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')

// 用本次独有的代号把父回合、子会话工具调用和父库写入关联起来。
const writeToken = 'WIN-' + crypto.randomBytes(4).toString('hex').toUpperCase()
const syntheticFact = `我们把发布窗口定在周五晚上十点，行动代号 ${writeToken}`
const forkWriteCallId = 'call_memu_fork_write'
let forkWriteSent = false

for (const name of ['lib', 'assets', 'media', 'package.json', 'cordis.patch.yml']) {
  const source = path.join(repo, name)
  if (fs.existsSync(source)) fs.cpSync(source, path.join(profile, 'node_modules', 'dsh-memu-memory', name), { recursive: true })
}
fs.symlinkSync(path.join(repo, 'node_modules'), path.join(profile, 'node_modules', 'dsh-memu-memory', 'node_modules'),
  process.platform === 'win32' ? 'junction' : 'dir')

const probeRoot = path.join(profile, 'node_modules', 'dsh-memu-fork-probe')
fs.cpSync(path.join(repo, 'scripts', 'fork-preset-live-probe.mjs'), path.join(probeRoot, 'index.mjs'))
save(path.join(probeRoot, 'package.json'), {
  name: 'dsh-memu-fork-probe', version: '0.0.0', private: true, type: 'module', main: './index.mjs',
  dsh: { bundle: { patch: './cordis.patch.yml' } },
})
save(path.join(probeRoot, 'cordis.patch.yml'), `- insert:
    - id: dsh-memu-fork-probe
      name: dsh-memu-fork-probe
      config:
        report: ${JSON.stringify(reportFile)}
        target: ${JSON.stringify(targetFile)}
        preset: "standard"
`)

save(path.join(profile, 'package.json'), {
  name: 'dsh-profile-fork-preset-live', private: true,
  dependencies: { 'dsh-memu-memory': packageVersion, 'dsh-memu-fork-probe': '0.0.0' },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-memu-memory', 'dsh-memu-fork-probe'] } },
})
save(path.join(profile, 'cordis.yml'), '[]\n')

const port = await new Promise((resolve, reject) => {
  const server = net.createServer()
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => {
    const value = server.address().port
    server.close(error => (error ? reject(error) : resolve(value)))
  })
})
const mock = await startMockLlm({
  port: 0, log: path.join(run, 'mock.jsonl'), reply: '好的，记住了。',
  // 只在整理子会话（工具面仅剩记忆写工具）里发一次真实写入；父回合与收尾都走普通文本。
  toolCallFor({ messages = [], tools = [] }) {
    const names = new Set(tools.map(tool => tool.function?.name || tool.name))
    if (forkWriteSent || !names.has('memu_private_remember') || !names.has('memu_private_remember_batch')) return null
    if (names.has('apply_patch') || names.has('read') || !JSON.stringify(messages).includes(writeToken)) return null
    forkWriteSent = true
    return {
      id: forkWriteCallId, type: 'function',
      function: { name: 'memu_private_remember', arguments: JSON.stringify({
        content: syntheticFact, title: `发布窗口 ${writeToken}`,
        speaker_id: 'user', source_kind: 'user_said', observed_at: new Date().toISOString(),
      }) },
    }
  },
})
save(path.join(profile, 'cordis.patch.yml'), `- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      memu-mock:
        api: openai-completions
        baseURL: http://127.0.0.1:${mock.port}/v1
        headers:
          Authorization: Bearer local-mock
        models:
          - id: dsh-mock-llm
            name: Isolated mock
            contextWindow: 128000
            maxTokens: 4096
            reasoningEfforts: false
- id: agent-default-model
  config:
    provider: memu-mock
    model: dsh-mock-llm
`)

const stdoutFile = path.join(run, 'host.stdout.log')
const stderrFile = path.join(run, 'host.stderr.log')
const environment = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !/(API[_-]?KEY|TOKEN|SECRET|CREDENTIAL|PASSWORD|^DSH_|^MEMU_|PROXY|^NODE_OPTIONS$|^NODE_PATH$)/i.test(key)))
const child = spawn(process.execPath, [
  hostBin, '--profile', 'fork-preset-live', '--no-open', '--host', '127.0.0.1', '--port', String(port),
], {
  cwd: hostCwd,
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...environment, DSH_HOME: home, DSH_MEMU_HOME: data, DSH_MEMU_MEMORY_HOME: data,
    DSH_TELEMETRY_DISABLED: '1', NO_PROXY: '127.0.0.1,localhost',
  },
})
let stdout = ''
let stderr = ''
child.stdout.on('data', chunk => { stdout += chunk })
child.stderr.on('data', chunk => { stderr += chunk })

const waitFor = async (predicate, timeout = 240000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    if (child.exitCode !== null) throw new Error(`host exited before readiness (code ${child.exitCode})`)
    await sleep(200)
  }
  throw new Error('fork preset live host timed out')
}

const origin = `http://127.0.0.1:${port}`
const rpc = async (method, request, cookie) => {
  const envelope = { type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args: { request } } }
  const response = await fetch(`${origin}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(envelope),
    signal: AbortSignal.timeout(60000),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`HTTP ${response.status} from /api/${method}: ${text.slice(0, 300)}`)
  const body = JSON.parse(text)
  if (!body?.result?.ok) throw new Error(`${method} rejected: ${JSON.stringify(body?.result?.error || body).slice(0, 300)}`)
  return body.result.value
}

let failure = null
try {
  const tokenUrl = await waitFor(() => stdout.match(/http:\/\/[^\s]+\?token=[^\s]+/)?.[0])
  const auth = await fetch(new URL(tokenUrl).origin === origin ? tokenUrl : `${origin}/?token=${new URL(tokenUrl).searchParams.get('token')}`,
    { redirect: 'manual', signal: AbortSignal.timeout(45000) })
  const cookie = auth.headers.getSetCookie().map(item => item.split(';')[0]).join('; ')
  assert.ok(cookie, 'host auth cookie missing (status ' + auth.status + ')')

  const created = await rpc('session/create', { cwd: workspace, agentPreset: 'standard' }, cookie)
  const sessionId = created.sessionId
  assert.ok(sessionId, 'session/create returned no sessionId')
  assert.equal(created.agentPreset, 'standard', 'the parent session must run the standard preset')

  await rpc('session/prompt', {
    requestId: crypto.randomUUID(),
    sessionId,
    mode: 'queue',
    content: [{ type: 'text', text: `记住：${syntheticFact}。简短回复即可。` }],
    clientTimeZone: 'UTC',
  }, cookie)

  // 父回合必须真的落成一条闭合回合，整理快照才拿得到它；顺便把那一回合真实的
  // 工具表读出来交给探针做对照（探针自己不抢父会话的请求事件）。
  const parentTools = await waitFor(async () => {
    const logFile = locateSessionLog({ dshHome: home, sessionId })
    if (!logFile) return null
    const events = readSessionEvents(logFile)
    if (!events.some(event => event.type === 'turn/end')) return null
    const header = events.filter(event => event.type === 'request/header').at(-1)
    const tools = (header?.data?.header?.tools || []).map(tool => tool.name).filter(Boolean)
    if (!tools.length) return null
    return tools
  }, 120000)

  save(targetFile, { sessionId, cwd: workspace, parentTools })
  const report = await waitFor(() => fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : null)
  if (!report.ok) throw new Error(report.error)

  // 独立持久核对：子会话日志里要有真实 tool/call → tool/result 写成功，且继承前缀以
  // session/end-seed{inherited:true} 收尾（该事件不派发到 session/event，只能读日志）。
  const childId = report.detail?.childId
  assert.ok(childId, 'probe report is missing the fork childId')
  const childEvidence = await waitFor(() => {
    const childLog = locateSessionLog({ dshHome: home, sessionId: childId })
    if (!childLog) return null
    const events = readSessionEvents(childLog)
    const inheritedEndSeed = events.some(event => event?.type === 'session/end-seed' && event?.data?.inherited === true)
    const call = events.find(event => event?.type === 'tool/call' && event?.data?.name === 'memu_private_remember' && event.data.callId === forkWriteCallId)
    if (!call) return null
    const result = events.find(event => event?.type === 'tool/result' && event?.data?.message?.toolCallId === call?.data?.callId)
    if (!result) return null
    const text = (result.data.message.content || []).filter(block => block?.type === 'text').map(block => block.text).join('\n')
    return { inheritedEndSeed, callId: call.data.callId, callName: call.data.name,
      resultOk: result.data.message.isError !== true && /已写入私有记忆/.test(text) }
  }, 30000)
  assert.equal(childEvidence.inheritedEndSeed, true, 'fork child log is missing session/end-seed inherited:true')
  assert.equal(childEvidence.resultOk, true, 'fork write tool/result did not confirm a stored memory')

  // 独立读回父库：合成事实必须唯一命中，并与探针报告的 createdIds 对齐。
  assert.ok(report.detail?.libraryId, 'probe report is missing the parent libraryId')
  const libraryFile = path.join(data, 'index', `${report.detail.libraryId}.json`)
  const libraryIndex = await waitFor(() => {
    if (!fs.existsSync(libraryFile)) return null
    try { return JSON.parse(fs.readFileSync(libraryFile, 'utf8')) } catch { return null }
  }, 15000)
  const tokenHits = Object.entries(libraryIndex.entries || {})
    .filter(([, entry]) => `${entry?.title || ''}\n${entry?.content || ''}`.includes(writeToken))
  assert.equal(tokenHits.length, 1, 'expected exactly one parent-library entry with the synthetic token, found ' + tokenHits.length)
  const [readbackId, entry] = tokenHits[0]
  assert.ok(entry.content === syntheticFact, 'stored body differs from the parent fact')
  assert.deepEqual(report.detail.result.createdIds, [readbackId], 'receipt must identify the single stored memory')

  const extraChecks = [
    { name: 'child-log-write-call-result', detail: { callId: childEvidence.callId, name: childEvidence.callName } },
    { name: 'child-log-inherited-end-seed', detail: { inherited: childEvidence.inheritedEndSeed } },
    { name: 'parent-library-readback-unique-id', detail: { libraryId: report.detail.libraryId, id: readbackId, hits: tokenHits.length } },
  ]
  console.log(JSON.stringify({ ok: true, host: hostBin, run, checks: [...(report.checks || []), ...extraChecks], detail: report.detail }, null, 2))
} catch (error) {
  failure = error
  console.error(JSON.stringify({
    ok: false, run, host: hostBin, error: scrub(error?.stack || error),
    stdout: scrub(stdout.slice(-3000)), stderr: scrub(stderr.slice(-6000)),
  }, null, 2))
} finally {
  if (child.exitCode === null) child.kill('SIGTERM')
  await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(5000)])
  await mock.close().catch(() => {})
  save(stdoutFile, scrub(stdout))
  save(stderrFile, scrub(stderr))
}
if (failure) process.exitCode = 1
else if (!process.env.KEEP_RUN) { try { fs.rmSync(run, { recursive: true, force: true }) } catch {} }
