#!/usr/bin/env node
// Isolated DSH host smoke for a built source checkout. No production home/data.
// Usage: node scripts/check-dsh-rc3-host-smoke.mjs --host-bin <host>/apps/cli/lib/bin.js [--host-cwd <host-root>]
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import net from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { resolveBrowserLaunchOptions } from './browser-launch.mjs'
import { startMockLlm } from './mock-llm.mjs'
import { locateSessionLog, readSessionEvents } from './drive-session.mjs'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback
const hostBin = path.resolve(option('--host-bin', ''))
if (!option('--host-bin', '')) throw new Error('--host-bin is required')
assert.ok(fs.existsSync(hostBin), 'host bin missing: ' + hostBin)
const sourceRoot = path.resolve(path.dirname(hostBin), '../../..')
const pkgRoot = path.resolve(path.dirname(hostBin), '..')
const isMonorepo = fs.existsSync(path.join(sourceRoot, 'apps/cli/lib/bin.js'))
const hostPackagePath = isMonorepo ? path.join(sourceRoot, 'package.json') : path.join(pkgRoot, 'package.json')
const hostCwd = path.resolve(option('--host-cwd', isMonorepo ? sourceRoot : fs.existsSync(hostPackagePath) ? pkgRoot : process.cwd()))
const run = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-rc3-smoke-'))
const home = path.join(run, 'home')
const data = path.join(home, 'memu')
const workspace = path.join(run, 'workspace')
fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(workspace, { recursive: true })
const save = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2))
}
const checks = []
const check = (name, detail = null) => { checks.push({ name, ok: true, detail }); console.log(JSON.stringify({ ok: true, check: name })) }
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/(API[_-]?KEY|TOKEN|SECRET|CREDENTIAL|PASSWORD|^DSH_|^MOCK_|PROXY|^NODE_OPTIONS$|^NODE_PATH$)/i.test(key))),
  DSH_HOME: home, DSH_AGENTS_HOME: path.join(home, 'agents-home'), DSH_MEMU_HOME: data, DSH_MEMU_MEMORY_HOME: data,
  DSH_TELEMETRY_DISABLED: '1', NO_PROXY: '127.0.0.1,localhost' }
fs.mkdirSync(env.DSH_AGENTS_HOME, { recursive: true })
process.env.DSH_MEMU_HOME = data
process.env.DSH_MEMU_MEMORY_HOME = data
const state = await import('../lib/state.js')
const memory = await import('../lib/memory.js')
const graph = await import('../lib/graph.js')
const packageVersion = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version
let mock, child, browser, failure = null, stage = 'prepare'

function copyPlugin(profile) {
  for (const name of ['lib', 'assets', 'media', 'package.json', 'cordis.patch.yml']) {
    const source = path.join(repo, name)
    if (fs.existsSync(source)) fs.cpSync(source, path.join(profile, 'node_modules', 'dsh-memu-memory', name), { recursive: true })
  }
  // The isolated copy mirrors an npm install: runtime dependencies (react,
  // react-dom, sharp, tar, fflate...) resolve from the package without touching
  // the user's profile. A junction keeps the smoke copy small.
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(profile, 'node_modules', 'dsh-memu-memory', 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
}
function createProfile(name, kind, port) {
  const profile = path.join(home, 'profiles', name)
  copyPlugin(profile)
  save(path.join(profile, 'package.json'), {
    name: 'dsh-profile-' + name, private: true,
    dependencies: { 'dsh-memu-memory': packageVersion },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', kind === 'web' ? '@deepseek-ai/dsh-web-app' : '@deepseek-ai/dsh-headless', 'dsh-memu-memory'] } },
  })
  save(path.join(profile, 'cordis.yml'), '[]\n')
  save(path.join(profile, 'cordis.patch.yml'), `- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      memu-mock:
        api: openai-completions
        baseURL: http://127.0.0.1:${port}/v1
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
  return profile
}
function launch(name, commandArgs) {
  const stdout = path.join(run, name + '.stdout.log'), stderr = path.join(run, name + '.stderr.log')
  const result = spawnSync(process.execPath, [hostBin, ...commandArgs], {
    cwd: hostCwd, windowsHide: true, encoding: 'utf8', env, timeout: 180000,
  })
  fs.writeFileSync(stdout, result.stdout || ''); fs.writeFileSync(stderr, result.stderr || '')
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '', error: result.error ? String(result.error) : null }
}
// Headless turns call the parent-process mock LLM server, so they must run
// asynchronously; spawnSync would block that server's event loop.
function runHost(name, commandArgs, timeoutMs = 180000, cwd = hostCwd) {
  return new Promise(resolve => {
    const stdoutFile = path.join(run, name + '.stdout.log'), stderrFile = path.join(run, name + '.stderr.log')
    const child = spawn(process.execPath, [hostBin, ...commandArgs], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env })
    let stdout = '', stderr = '', settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fs.writeFileSync(stdoutFile, stdout); fs.writeFileSync(stderrFile, stderr)
      resolve({ status: value.status, stdout, stderr, error: value.error || null })
    }
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const timer = setTimeout(() => {
      if (process.platform === 'win32' && child.pid) spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10000 })
      else child.kill()
      finish({ status: null, error: 'timeout' })
    }, timeoutMs)
    child.once('error', error => finish({ status: null, error: String(error) }))
    child.once('close', (code, signal) => finish({ status: code, error: signal ? 'signal ' + signal : null }))
  })
}
const wait = async (predicate, timeout = 90000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    if (child && child.exitCode !== null) throw new Error('isolated host exited before readiness')
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  throw new Error('isolated host smoke timed out')
}
const freePort = async () => {
  const server = net.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

try {
  const hostVersion = launch('host-version', ['--version'])
  assert.equal(hostVersion.status, 0, hostVersion.stderr)
  const hostPackage = JSON.parse(fs.readFileSync(hostPackagePath, 'utf8'))
  assert.equal(hostVersion.stdout.trim(), hostPackage.version)
  check('host-cli-version', { version: hostVersion.stdout.trim(), node: process.version })

  mock = await startMockLlm({ port: 0, log: path.join(run, 'mock.jsonl'), reply: 'Isolated rc.3 host reply.' })

  // ---- dump-config + headless real turns
  const headlessName = 'rc3-headless'
  createProfile(headlessName, 'headless', mock.port)
  const dump = launch('dumpconfig-headless', ['--profile', headlessName, '--dump-config'])
  assert.equal(dump.status, 0, dump.stderr)
  assert.match(dump.stdout, /name:\s*dsh-memu-memory/, 'plugin row must appear in dumped composition')
  assert.equal(/skipping profile bundle|disabling profile plugin/.test(dump.stdout + dump.stderr), false)
  check('dumpconfig-plugin-row')

  const prompts = [
    'First isolated turn: remember that the sample project uses UTC timestamps. Reply briefly.',
    'Second isolated turn: what is the rc3 smoke memory marker? Reply briefly.',
  ]
  let sessionId = null
  let memoryId = null
  for (let i = 0; i < prompts.length; i += 1) {
    const started = Date.now()
    const result = await runHost('headless-' + (i + 1), ['--profile', headlessName, '--json', ...(sessionId ? ['--session-id', sessionId] : []), prompts[i]], 180000, workspace)
    assert.equal(result.status, 0, `headless turn ${i + 1} failed: ${result.stderr}`)
    if (!sessionId) {
      for (const line of result.stdout.split(/\r?\n/)) {
        try { const item = JSON.parse(line); if (item.type === 'session' && item.sessionId) sessionId = item.sessionId } catch {}
      }
      assert.ok(sessionId, 'headless session id missing')
      // 首轮后按真实新会话绑定流程为这个会话选择私有库，然后第二轮验证真实注入。
      const lib = state.createLibrary({ name: 'rc3-smoke', cwd: workspace })
      state.ensureSession(sessionId, { cwd: workspace, agentPreset: 'coding', libraryId: lib.id, createLibrary: false })
      state.setSessionBinding(sessionId, { libraryId: lib.id, memoryContext: { channelId: 'room-rc3', characterId: 'rc3smoke', speakerId: 'rc3smoke' } })
      const exec = { agent: { session: { header: { id: sessionId, cwd: workspace, agentPreset: 'coding' } } } }
      const written = await memory.privateRemember({
        exec, title: 'rc3 smoke memory', content: 'The rc3 smoke marker is cedar-harbor-58.', source: 'user_said', speakerId: 'user',
        layer: 'must_remember', pinReason: 'rc3 isolated host smoke validation', pinSource: 'user_explicit',
      })
      memoryId = written.id
      await memory.privateRemember({ exec, title: '紫色石英项链', content: '紫色石英项链放在书桌抽屉里。' })
      graph.createEntity({ exec, libraryId: lib.id, name: '林眠', kind: 'person', aliases: ['阿眠'], status: 'confirmed' })
      const gated = await memory.privateRecall({ exec, query: 'v9.9.9 项链', relevanceThreshold: 0 })
      assert.equal(gated.abstained, true, 'explicit low-confidence recall must abstain in the real host')
      assert.equal(gated.files.length, 0)
      assert.ok(gated.confidence && gated.trace.confidence)
      const automatic = await memory.privateRecall({ exec, query: 'v9.9.9 项链', purpose: 'automatic', relevanceThreshold: 0 })
      assert.equal(automatic.abstained, false, 'automatic recall never abstains')
      const alias = await memory.privateRecall({ exec, query: '阿眠去了哪里', relevanceThreshold: 0 })
      assert.equal(alias.trace.request.intent, 'entity')
      assert.ok(alias.trace.rerank.anchors >= 1, 'confirmed entity alias feeds rerank anchors')
      assert.ok(alias.confidence)
      check('rp-recall-enhancements-live', { abstained: gated.abstainReason, anchors: alias.trace.rerank.anchors })
      state.flushState()
    }
    assert.ok(sessionId, 'headless session id missing')
    // A real host process must shut down cleanly, not linger.
    assert.ok(Date.now() - started < 180000)
  }
  const logFile = locateSessionLog({ dshHome: home, sessionId })
  assert.ok(logFile, 'headless session log missing')
  const events = readSessionEvents(logFile)
  const headers = events.filter(row => row.type === 'request/header').map(row => row.data?.header)
  assert.ok(headers.length >= 2, 'two model requests expected')
  const toolNames = headers.map(header => (header?.tools || []).map(tool => tool.name).filter(name => name?.startsWith('memu_')))
  const allTools = toolNames.flat()
  for (const requiredTool of ['memu_private_recall', 'memu_private_remember', 'memu_private_update', 'memu_global_recall']) {
    assert.ok(allTools.includes(requiredTool), 'missing host model tool ' + requiredTool)
  }
  assert.ok(allTools.every(name => !/memu_(global_remember|global_update|global_link)/.test(name)), 'main agent must not get global write tools')
  const pluginMessages = events.filter(row => row.type === 'user/message' && row.data?.source?.kind === 'plugin:dsh-memu-memory')
  const guideMessages = pluginMessages.filter(row => JSON.stringify(row.data).includes('<memory-guide'))
  const guideIds = [...new Set(guideMessages.map(row => row.data?.id || row.seq))]
  assert.equal(guideIds.length, 1, 'guide must be delivered once across two turns')
  assert.ok(memoryId, 'seeded memory id missing')
  const anchorMessage = pluginMessages.find(row => JSON.stringify(row.data).includes('===== memory anchor ====='))
  assert.ok(anchorMessage, 'second real host turn must inject the memory anchor')
  assert.match(JSON.stringify(anchorMessage.data), /rc3 smoke memory/, 'anchor must include the bound memory title')
  const endings = events.filter(row => row.type === 'turn/end').map(row => row.data?.reason?.kind)
  assert.equal(endings.length, 2)
  assert.deepEqual(endings, ['completed', 'completed'])
  check('headless-real-turns', { sessionId, events: events.length, headers: headers.length, guideCount: guideIds.length, endings, toolCounts: toolNames.map(names => names.length) })

  const mockRecords = fs.readFileSync(path.join(run, 'mock.jsonl'), 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
  assert.ok(mockRecords.length >= 2)
  assert.ok(mockRecords.every(item => !(item.parts || []).some(part => part.role === 'system' && part.markers?.guide > 0)))
  check('headless-mock-model', { requests: mockRecords.length })

  // evidence observer is wired to the real host session/event bus in a real turn
  const evidenceRoot = path.join(data, 'evidence')
  const evidenceFiles = fs.existsSync(evidenceRoot) ? fs.readdirSync(evidenceRoot, { withFileTypes: true }).filter(item => item.isDirectory()) : []
  let evidenceRecords = 0
  for (const dir of evidenceFiles) {
    const libDir = path.join(evidenceRoot, dir.name)
    for (const name of fs.readdirSync(libDir).filter(name => name.endsWith('.jsonl'))) {
      evidenceRecords += fs.readFileSync(path.join(libDir, name), 'utf8').split(/\r?\n/).filter(Boolean).length
    }
  }
  assert.ok(evidenceRecords >= 2, 'real host turn events after binding should feed the evidence layer: ' + evidenceRecords)
  check('headless-evidence-layer-fed', { records: evidenceRecords })

  // ---- Web host auth, client load, standalone UI and in-page RPC
  const webName = 'rc3-web'
  const webPort = await freePort()
  const origin = `http://127.0.0.1:${webPort}`
  createProfile(webName, 'web', mock.port)
  const dumpWeb = launch('dumpconfig-web', ['--profile', webName, '--dump-config'])
  assert.equal(dumpWeb.status, 0, dumpWeb.stderr)
  assert.match(dumpWeb.stdout, /name:\s*dsh-memu-memory/)
  assert.equal(/skipping profile bundle|disabling profile plugin/.test(dumpWeb.stdout + dumpWeb.stderr), false)
  check('dumpconfig-web-plugin-row')

  const stdout = fs.openSync(path.join(run, 'web.stdout.log'), 'wx')
  const stderr = fs.openSync(path.join(run, 'web.stderr.log'), 'wx')
  stage = 'web-startup'
  child = spawn(process.execPath, [hostBin, '--profile', webName, '--no-open', '--host', '127.0.0.1', '--port', String(webPort)], {
    cwd: hostCwd, windowsHide: true, stdio: ['ignore', stdout, stderr], env,
  })
  fs.closeSync(stdout); fs.closeSync(stderr)
  child.once('error', error => { failure = error })
  const tokenUrl = await wait(() => fs.readFileSync(path.join(run, 'web.stdout.log'), 'utf8').match(/http:\/\/[^\s]+\?token=[^\s]+/)?.[0])
  assert.equal(new URL(tokenUrl).origin, origin)
  const auth = await fetch(tokenUrl, { redirect: 'manual', signal: AbortSignal.timeout(45000) })
  const cookie = auth.headers.getSetCookie().map(item => item.split(';')[0]).join('; ')
  assert.equal(auth.status, 303); assert.ok(cookie)
  await wait(async () => {
    const response = await fetch(`${origin}/dsh-memu-memory/ui`, { headers: { cookie }, signal: AbortSignal.timeout(5000) })
    await response.arrayBuffer()
    return response.ok
  })
  const rpcResponse = await fetch(`${origin}/dsh-memu-memory/getSettingsState`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method: 'getSettingsState', payload: {} }),
    signal: AbortSignal.timeout(15000),
  })
  const rpcText = await rpcResponse.text()
  assert.equal(rpcResponse.status, 200, rpcText.slice(0, 300))
  const rpcBody = JSON.parse(rpcText)
  assert.equal(rpcBody.result?.ok, true, JSON.stringify(rpcBody.result?.error))
  check('web-auth-and-settings-rpc', { status: rpcResponse.status })

  const profileResponse = await fetch(`${origin}/dsh-memu-memory/applyRpProfile`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method: 'applyRpProfile', payload: {} }),
    signal: AbortSignal.timeout(15000),
  })
  const profileBody = await profileResponse.json()
  assert.equal(profileResponse.status, 200)
  assert.equal(profileBody.result?.ok, true, JSON.stringify(profileBody.result?.error))
  assert.equal(profileBody.result?.value?.privateTopK, 4)
  assert.equal(profileBody.result?.value?.turnTokens, 360)
  assert.equal(profileBody.result?.value?.domainIsolation, true)
  assert.equal(profileBody.result?.value?.rerankMode, 'bounded')
  check('web-rp-profile-rpc')

  const hostStateResponse = await fetch(`${origin}/dsh-memu-memory/getState`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method: 'getState', payload: {} }),
    signal: AbortSignal.timeout(15000),
  })
  const hostStateBody = await hostStateResponse.json()
  assert.equal(hostStateResponse.status, 200)
  assert.equal(hostStateBody.result?.ok, true, JSON.stringify(hostStateBody.result?.error))
  const hostSurface = hostStateBody.result?.value?.hostSurface
  assert.ok(hostSurface, 'getState exposes the public host capability fingerprint')
  assert.equal(hostSurface.rpcGuard, 'admit')
  // 该 web profile 加载了 @deepseek-ai/dsh-schedule，getState 应实时探测出完整的 global 服务。
  assert.equal(hostSurface.schedule, 'global', 'the web profile loads the optional schedule capability and getState probes it live')
  check('host-runtime-surface', hostSurface)

  stage = 'browser'
  browser = await chromium.launch(resolveBrowserLaunchOptions({ channelEnv: 'UI_BROWSER_CHANNEL', defaultWindowsChannel: 'msedge' }))
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 1000 } })
  await context.addCookies(cookie.split('; ').map(part => ({ name: part.slice(0, part.indexOf('=')), value: part.slice(part.indexOf('=') + 1), url: origin })))
  const page = await context.newPage()
  const pageErrors = []
  const consoleErrors = []
  page.on('pageerror', error => pageErrors.push(error?.stack || error?.message || String(error)))
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 500)) })
  await page.goto(`${origin}/dsh-memu-memory/ui#/settings/settings`, { waitUntil: 'domcontentloaded' })
  try {
    await page.locator('.dshm-shell').waitFor({ state: 'visible', timeout: 30000 })
  } catch (error) {
    save(path.join(run, 'standalone-debug.json'), { url: page.url(), title: await page.title().catch(() => null),
      text: await page.locator('body').innerText().catch(() => ''), pageErrors, consoleErrors })
    throw error
  }
  const inPage = await page.evaluate(async () => {
    const response = await fetch('/dsh-memu-memory/getSettingsState', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method: 'getSettingsState', payload: {} }),
    })
    return { status: response.status, body: await response.json() }
  })
  assert.equal(inPage.status, 200)
  assert.equal(inPage.body.result?.ok, true)
  const settingsText = await page.locator('body').innerText().catch(() => '')
  assert.match(settingsText, /召回增强（RP）/, 'standalone settings must render the recall enhancement group')
  assert.match(settingsText, /应用 RP 推荐配置/, 'standalone settings must render the RP profile button')
  const fieldButtons = await page.locator('label.dshm-field button').count()
  assert.equal(fieldButtons, 0, 'buttons inside settings fields must not extend their click target across the whole row')
  const rpButton = page.getByRole('button', { name: /应用 RP 推荐配置/ }).first()
  const rpBox = await rpButton.boundingBox()
  const rpField = page.locator('.dshm-field:has-text("RP 推荐配置")').first()
  const rpFieldBox = await rpField.boundingBox()
  assert.ok(rpBox && rpFieldBox && rpBox.width < rpFieldBox.width * 0.85, 'RP profile button hit area must stay on the button, not the whole row')
  check('plugin-ui-mounted-and-rpc', { pageErrors: pageErrors.length })

  // Shared host shell: the client plugin must boot into the host page, not only the standalone UI.
  const shell = await context.newPage()
  const shellErrors = []
  const shellConsoleErrors = []
  const shellFailedResponses = []
  shell.on('pageerror', error => shellErrors.push(error?.stack || error?.message || String(error)))
  shell.on('console', message => { if (message.type() === 'error') shellConsoleErrors.push(message.text().slice(0, 500)) })
  shell.on('response', response => { if (response.status() >= 400 && response.url().includes('/dsh-memu-memory/')) shellFailedResponses.push(`${response.status()} ${response.url()}`) })
  await shell.goto(`${origin}/`, { waitUntil: 'domcontentloaded' })
  await shell.locator('style[data-dsh-memu-memory="ui"]').waitFor({ state: 'attached', timeout: 45000 })
  const shellInfo = await shell.evaluate(() => ({
    title: document.title,
    hasBoot: Boolean(window.__DSH_BOOT__),
    text: document.body?.innerText || '',
    style: Boolean(document.querySelector('style[data-dsh-memu-memory="ui"]')),
  }))
  assert.equal(shellInfo.style, true)
  // The shared shell must reach the host UI without client module loader errors.
  assert.equal(shellErrors.length, 0, shellErrors.slice(0, 3).join(' | '))
  check('shared-shell-client-loaded', { title: shellInfo.title, hasBoot: shellInfo.hasBoot })

  // Main-shell legacy runtime prompt: fires without visiting WebUI, Keep is
  // remembered for the same candidate set, and deletion needs two confirmations.
  // Seed the upgrade leftovers, then reload the main shell as it would after a
  // plugin update and host restart.
  const legacyEngineDir = path.join(data, 'engine', '0.9.0')
  const legacyUvDir = path.join(data, 'engine', 'runtime', 'uv')
  const liveVectorDir = path.join(data, 'downloads', 'runtime', 'g1', 'node_modules', 'onnxruntime-node')
  const memorySentinel = path.join(data, 'index', 'legacy-cleanup-sentinel.json')
  fs.mkdirSync(path.join(legacyEngineDir, 'venv'), { recursive: true })
  fs.writeFileSync(path.join(legacyEngineDir, 'venv', 'python.exe'), 'legacy')
  fs.mkdirSync(legacyUvDir, { recursive: true })
  fs.writeFileSync(path.join(legacyUvDir, 'uv.exe'), 'legacy')
  fs.mkdirSync(liveVectorDir, { recursive: true })
  fs.writeFileSync(path.join(liveVectorDir, 'package.json'), '{}')
  fs.mkdirSync(path.dirname(memorySentinel), { recursive: true })
  fs.writeFileSync(memorySentinel, '{}')
  await shell.reload({ waitUntil: 'domcontentloaded' })
  await shell.locator('style[data-dsh-memu-memory="ui"]').waitFor({ state: 'attached', timeout: 45000 })

  const dismissSessionPromptOnly = async () => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const sessionModal = shell.locator('[data-dsh-memu-memory-gate] .dshm-new-session')
      if (!await sessionModal.count() || !await sessionModal.isVisible().catch(() => false)) return
      const later = sessionModal.getByRole('button', { name: /^(稍后|Later)$/ }).first()
      if (await later.count()) await later.click().catch(() => {})
      await sessionModal.waitFor({ state: 'detached', timeout: 3000 }).catch(() => {})
      await shell.waitForTimeout(200)
    }
  }
  const legacyMainModal = () => shell.locator('[data-dsh-memu-memory-gate] .dshm-legacy-runtime-modal')
  await dismissSessionPromptOnly()
  await legacyMainModal().waitFor({ state: 'visible', timeout: 10000 })
  await shell.screenshot({ path: path.join(repo, 'logs', 'host-main-legacy-runtime-prompt.png'), animations: 'disabled' })
  await legacyMainModal().getByRole('button', { name: '保留', exact: true }).click()
  await legacyMainModal().waitFor({ state: 'detached', timeout: 5000 })
  assert.equal(fs.existsSync(legacyEngineDir), true, 'main-shell Keep leaves legacy engine intact')
  assert.equal(fs.existsSync(legacyUvDir), true, 'main-shell Keep leaves uv intact')

  await shell.reload({ waitUntil: 'domcontentloaded' })
  await shell.locator('style[data-dsh-memu-memory="ui"]').waitFor({ state: 'attached', timeout: 45000 })
  await dismissSessionPromptOnly()
  await shell.waitForTimeout(1500)
  assert.equal(await legacyMainModal().count(), 0, 'Keep suppresses repeat auto-prompt for unchanged candidates')

  await shell.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('dsh-memu-memory:legacy-runtime-kept:')) localStorage.removeItem(key)
    }
  })
  await shell.reload({ waitUntil: 'domcontentloaded' })
  await shell.locator('style[data-dsh-memu-memory="ui"]').waitFor({ state: 'attached', timeout: 45000 })
  await dismissSessionPromptOnly()
  await legacyMainModal().waitFor({ state: 'visible', timeout: 10000 })
  await legacyMainModal().getByRole('button', { name: '删除', exact: true }).click()
  await legacyMainModal().getByRole('button', { name: '再次确认删除这些旧文件', exact: true }).waitFor({ state: 'visible', timeout: 5000 })
  assert.equal(fs.existsSync(legacyEngineDir), true, 'first main-shell Delete only previews')
  assert.equal(fs.existsSync(legacyUvDir), true, 'first main-shell Delete does not remove uv')
  await shell.screenshot({ path: path.join(repo, 'logs', 'host-main-legacy-runtime-confirm.png'), animations: 'disabled' })
  await legacyMainModal().getByRole('button', { name: '再次确认删除这些旧文件', exact: true }).click()
  await legacyMainModal().waitFor({ state: 'detached', timeout: 8000 })
  assert.equal(fs.existsSync(legacyEngineDir), false, 'second confirmation deletes legacy engine')
  assert.equal(fs.existsSync(legacyUvDir), false, 'second confirmation deletes legacy uv')
  assert.equal(fs.existsSync(path.join(liveVectorDir, 'package.json')), true, 'active vector runtime preserved')
  assert.equal(fs.existsSync(memorySentinel), true, 'memory index files preserved')
  check('main-shell-legacy-runtime-cleanup', { autoPromptWithoutWebUi: true, keepPersisted: true, twoConfirmDelete: true })

  // Wait for the async new-session gate modal and dismiss both host and plugin overlays.
  await shell.locator('[data-dsh-memu-memory-gate] [role="dialog"]').waitFor({ state: 'visible', timeout: 4000 }).catch(() => {})
  const dismissShellModals = async () => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const gate = shell.locator('[data-dsh-memu-memory-gate] [role="dialog"]')
      if (await gate.count() && await gate.first().isVisible().catch(() => false)) {
        const laterBtn = gate.getByRole('button', { name: /^(稍后|Later)$/ }).first()
        if (await laterBtn.count()) await laterBtn.click().catch(() => {})
        else await shell.keyboard.press('Escape').catch(() => {})
        await gate.waitFor({ state: 'detached', timeout: 3000 }).catch(() => {})
        await shell.waitForTimeout(150)
        continue
      }
      const hostOverlayBtn = shell.locator('[role="presentation"] button, [role="dialog"] button').filter({ hasText: /知道了|跳过|开始使用|稍后再说|关闭|完成|暂不|稍后|取消|继续|Continue|Later|Close|Skip|Cancel/i }).first()
      if (await hostOverlayBtn.count() && await hostOverlayBtn.isVisible().catch(() => false)) {
        await hostOverlayBtn.click().catch(() => {})
        await shell.waitForTimeout(200)
        continue
      }
      const ariaOverlayBtn = shell.locator('[role="presentation"] button[aria-label], [role="dialog"] button[aria-label], [role="presentation"] button[title], [role="dialog"] button[title]').first()
      if (await ariaOverlayBtn.count() && await ariaOverlayBtn.isVisible().catch(() => false)) {
        await ariaOverlayBtn.click().catch(() => {})
        await shell.waitForTimeout(200)
        continue
      }
      const hasMask = await shell.locator('[role="presentation"] [aria-hidden="true"], .dshm-modal-overlay, [role="presentation"]').first().isVisible().catch(() => false)
      if (hasMask) {
        await shell.mouse.click(8, 8).catch(() => {})
        await shell.keyboard.press('Escape').catch(() => {})
        await shell.waitForTimeout(200)
        continue
      }
      break
    }
  }
  await dismissShellModals()
  await shell.getByText('更多', { exact: true }).last().click()
  await shell.getByText('设置', { exact: true }).last().click()
  const memuSettingsTab = shell.getByText('MemU 记忆', { exact: true }).last()
  await memuSettingsTab.waitFor({ state: 'visible', timeout: 15000 })
  await memuSettingsTab.click()
  let shellSettingsText = ''
  const settingsDeadline = Date.now() + 15000
  while (Date.now() < settingsDeadline) {
    shellSettingsText = await shell.locator('body').innerText().catch(() => '')
    if (/召回与注入|记忆设置/.test(shellSettingsText)) break
    await shell.waitForTimeout(300)
  }
  save(path.join(run, 'shared-settings-debug.json'), { text: shellSettingsText.slice(0, 8000), pageErrors: shellErrors, consoleErrors: shellConsoleErrors, failedResponses: shellFailedResponses })
  await shell.screenshot({ path: path.join(run, 'shared-settings-debug.png'), animations: 'disabled' })
  assert.match(shellSettingsText, /召回与注入|记忆设置/, 'shared settings must render the plugin settings section: ' + JSON.stringify({ consoleErrors: shellConsoleErrors, failedResponses: shellFailedResponses }))
  assert.equal(shellErrors.length, 0, shellErrors.slice(0, 3).join(' | '))
  check('shared-settings-memu-entry')
  await shell.screenshot({ path: path.join(run, 'shared-settings.png'), animations: 'disabled' })
  fs.writeFileSync(path.join(run, 'shell-text.txt'), shellInfo.text)
  await page.screenshot({ path: path.join(run, 'plugin-ui.png'), animations: 'disabled' })
  await shell.screenshot({ path: path.join(run, 'shared-shell.png'), animations: 'disabled' })
  assert.equal(pageErrors.length, 0, pageErrors.slice(0, 3).join(' | '))
} catch (error) {
  failure = { stage, name: error?.name || 'Error', message: String(error?.message || error), stack: String(error?.stack || '') }
  console.error(error)
} finally {
  await browser?.close().catch(() => {})
  if (child && child.exitCode === null) {
    const closed = new Promise(resolve => child.once('close', resolve))
    if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10000 })
    else child.kill('SIGTERM')
    await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 5000))])
  }
  await mock?.close().catch(() => {})
  const report = { ok: !failure, hostBin, hostCwd, node: process.version, run, checks, failure }
  save(path.join(run, 'report.json'), report)
  console.log(JSON.stringify({ ok: report.ok, run, checks: checks.length, report: path.join(run, 'report.json') }))
  if (failure) process.exitCode = 1
  else if (!process.env.KEEP_RUN) { try { fs.rmSync(run, { recursive: true, force: true }) } catch {} }
}
