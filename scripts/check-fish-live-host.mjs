// Isolated installed-host smoke: no production configuration, memories or credentials.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import net from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright'
import { startMockLlm } from './mock-llm.mjs'
import { buildPromptEnvelope, locateSessionLog, readSessionEvents } from './drive-session.mjs'

const repo = path.resolve(import.meta.dirname, '..')
const { values, positionals } = parseArgs({ options: { fish: { type: 'string' }, installation: { type: 'string' },
  'require-fish-cue': { type: 'boolean', default: false },
  'require-native-recall': { type: 'boolean', default: false } }, allowPositionals: true })
assert.ok(positionals.length <= 1, 'provide at most one host home')
const hostHome = path.resolve(positionals[0] || path.join(process.env.APPDATA || '', 'in.dsh-plug.dsh-launcher/homes/0.2.2-rc.5-2'))
const installation = path.resolve(values.installation || path.resolve(hostHome, '../../versions/0.2.2-rc.5'))
const hostBin = path.join(installation, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
fs.mkdirSync(path.join(repo, 'logs'), { recursive: true })
const run = fs.mkdtempSync(path.join(repo, 'logs/fish-live-host-'))
const home = path.join(run, 'home'), root = path.join(home, 'fish'), data = path.join(home, 'memu')
const profile = path.join(home, 'profiles/fish-smoke')
const fish = path.resolve(values.fish || path.resolve(repo, '../dsh-fish'))
const fishVersion = JSON.parse(fs.readFileSync(path.join(fish, 'package.json'))).version
const requireNativeRecall = values['require-native-recall']
const requireFishCue = values['require-fish-cue']
const checks = [], pageErrors = [], modelObservations = []
const question = 'Where is the silver astrolabe?'
const judgment = 'I prefer a brass compass to a polished sextant.'
const action = 'I drew a silver astrolabe in the observatory logbook.'
const callId = 'call_growth_smoke'
let toolSent = false, turnEvidence = null
let child, browser, mock, origin, cookie, memoryId, nativeOwnerAutomaticRecall = null, stage = 'prepare'
const save = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2))
}
const check = name => { checks.push(name); console.log(JSON.stringify({ ok: true, check: name })) }
const wait = async (predicate, timeout = 120000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = await predicate()
    if (result) return result
    if (child && child.exitCode !== null) throw new Error('isolated host exited before readiness')
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  throw new Error('isolated host smoke timed out')
}
const rpc = async (method, payload = {}) => {
  const response = await fetch(`${origin}/dsh-memu-memory/${method}`, { method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method, payload }), signal: AbortSignal.timeout(15000) })
  const text = await response.text()
  assert.ok(text, `${method} returned empty HTTP ${response.status}`)
  const body = JSON.parse(text)
  assert.equal(response.status, 200)
  assert.equal(body.result?.ok, true, JSON.stringify(body.result?.error))
  return body.result.value
}
const fishRequest = async payload => {
  const response = await fetch(`${origin}/dsh-fish/memory-provider`, {
    method: payload ? 'POST' : 'GET', headers: { cookie, 'content-type': 'application/json', 'x-fish-webui': '1', origin },
    ...(payload ? { body: JSON.stringify(payload) } : {}), signal: AbortSignal.timeout(20000) })
  const text = await response.text()
  assert.ok(text, `fish memory route returned empty HTTP ${response.status}`)
  const body = JSON.parse(text)
  assert.equal(response.status, 200, body.error)
  assert.equal(body.ok, true, body.error)
  return body
}
const fingerprint = file => fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null
const watched = ['profiles/web/package.json', 'profiles/web/cordis.yml', 'profiles/web/cordis.patch.yml']
const productionBefore = watched.map(file => fingerprint(path.join(hostHome, file)))
let failure
try {
  assert.ok(fs.existsSync(hostBin), 'installed host must exist')
  for (const [source, destination] of [[repo, 'dsh-memu-memory'], [fish, '@ssamurias/dsh-fish']]) {
    for (const name of ['lib', 'assets', 'media', 'package.json', 'cordis.patch.yml']) {
      if (fs.existsSync(path.join(source, name))) fs.cpSync(path.join(source, name), path.join(profile, 'node_modules', destination, name), { recursive: true })
    }
  }
  save(path.join(data, 'state.json'), { version: 1, settings: { autoInstallEngine: false, sleepConsolidation: false,
    memoryBackend: 'agent', newSessionPromptDismissed: true }, libraries: {}, sessions: {} })
  process.env.DSH_HOME = home
  process.env.DSH_FISH_HOME = root
  const fromFish = file => import(pathToFileURL(path.join(fish, 'lib', file)).href)
  const { appendEvent, readEvents } = await fromFish('store.js')
  const { normalizeConfig } = await fromFish('settings.js')
  await appendEvent({ type: 'seed', text: 'An isolated smoke identity.' }, { source: 'system' }, root)
  const event = await appendEvent({ type: 'utterance', text: 'The silver astrolabe is kept beside the north window.' }, { source: 'system' }, root)
  // The same topic matches in both modes. Newer judgments keep the match outside
  // the default three identity lines so Fish can surface it when opted in.
  await appendEvent({ type: 'utterance', topic: 'astrolabe', text: judgment }, { source: 'system' }, root)
  for (const text of ['I like a quiet morning for careful work.', 'I think good notes make plans easier.',
    'I prefer a clear desk when I read.']) {
    await appendEvent({ type: 'utterance', text }, { source: 'system' }, root)
  }
  save(path.join(root, 'config.json'), normalizeConfig({ wakesPerDay: 0, browse: { enabled: false }, comment: { enabled: false },
    drive: { enabled: false }, interest: { enabled: false }, dream: { enabled: false }, diary: { enabled: false },
    ...(requireFishCue ? { cue: { withExternalMemory: true } } : {}), memory: { sleepEveryDays: 0 }, rules: { offers: false } }))
  mock = await startMockLlm({ port: 0, log: path.join(run, 'mock.jsonl'), reply: 'The smoke request completed.',
    toolCallFor({ messages = [], tools = [] }) {
      const names = tools.map(tool => tool.function?.name || tool.name).filter(Boolean)
      const ownerPrompt = messages.some(message => message.role === 'user' && JSON.stringify(message.content)?.includes(question))
      const result = messages.find(message => message.role === 'tool' && message.tool_call_id === callId)
      modelObservations.push({ ownerPrompt, actualMemoryId: Boolean(memoryId && JSON.stringify(messages).includes(memoryId)),
        tools: names, growthReceipt: Boolean(result && JSON.stringify(result.content).includes('ev_')) })
      if (toolSent || !ownerPrompt || !names.includes('growth_commit')) return null
      toolSent = true
      return { id: callId, type: 'function', function: { name: 'growth_commit', arguments: JSON.stringify({ type: 'utterance', text: action }) } }
    },
  })
  const portServer = net.createServer()
  await new Promise(resolve => portServer.listen(0, '127.0.0.1', resolve))
  const port = portServer.address().port
  await new Promise(resolve => portServer.close(resolve))
  origin = `http://127.0.0.1:${port}`
  save(path.join(profile, 'package.json'), { name: 'dsh-profile-fish-smoke', private: true,
    dependencies: { 'dsh-memu-memory': JSON.parse(fs.readFileSync(path.join(repo, 'package.json'))).version, '@ssamurias/dsh-fish': fishVersion },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-memu-memory', '@ssamurias/dsh-fish'] } } })
  save(path.join(profile, 'cordis.yml'), '[]\n')
  save(path.join(profile, 'cordis.patch.yml'), `- id: llm-pi-ai\n  name: '@deepseek-ai/dsh-llm-pi-ai'\n  config:\n    providers:\n      memu-mock:\n        api: openai-completions\n        baseURL: http://127.0.0.1:${mock.port}/v1\n        headers:\n          Authorization: Bearer local-mock\n        models:\n          - id: dsh-mock-llm\n            name: Isolated mock\n            contextWindow: 128000\n            maxTokens: 4096\n            reasoningEfforts: false\n- id: agent-default-model\n  config:\n    provider: memu-mock\n    model: dsh-mock-llm\n`)
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/(API[_-]?KEY|TOKEN|SECRET|CREDENTIAL|PASSWORD|^DSH_|^MEMU_|PROXY|^NODE_OPTIONS$|^NODE_PATH$)/i.test(key)))
  const stdout = fs.openSync(path.join(run, 'host.stdout.log'), 'wx'), stderr = fs.openSync(path.join(run, 'host.stderr.log'), 'wx')
  stage = 'host-startup'
  child = spawn(process.execPath, [hostBin, '--profile', 'fish-smoke', '--no-open', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: run, windowsHide: true, stdio: ['ignore', stdout, stderr], env: { ...environment, DSH_HOME: home, DSH_FISH_HOME: root,
      DSH_MEMU_HOME: data, DSH_MEMU_MEMORY_HOME: data, DSH_TELEMETRY_DISABLED: '1', DSH_FISH_SMOKE_INSTALLATION: installation,
      NODE_OPTIONS: `--import=${pathToFileURL(path.join(repo, 'scripts/fish-smoke-loader.mjs')).href}`, NO_PROXY: '127.0.0.1,localhost' } })
  fs.closeSync(stdout); fs.closeSync(stderr)
  child.once('error', error => { failure = { name: error.name, message: error.message } })
  const tokenUrl = await wait(() => fs.readFileSync(path.join(run, 'host.stdout.log'), 'utf8').match(/http:\/\/[^\s]+\?token=[^\s]+/)?.[0])
  assert.equal(new URL(tokenUrl).origin, origin)
  const auth = await fetch(tokenUrl, { redirect: 'manual' })
  stage = 'http-readiness'
  cookie = auth.headers.getSetCookie().map(item => item.split(';')[0]).join('; ')
  assert.equal(auth.status, 303); assert.ok(cookie)
  await wait(async () => {
    const response = await fetch(`${origin}/dsh-memu-memory/ui`, { headers: { cookie }, signal: AbortSignal.timeout(5000) })
    await response.arrayBuffer()
    return response.ok
  })
  const consumer = await wait(async () => (await rpc('getSettingsState')).integrations?.[0])
  assert.equal(consumer.compatible, true)
  await wait(async () => {
    const response = await fetch(`${origin}/dsh-fish/memory-provider`, { headers: { cookie }, signal: AbortSignal.timeout(5000) })
    await response.arrayBuffer()
    return response.ok
  })
  assert.equal((await fishRequest()).connected, false)
  stage = 'migration'
  check('installed-host-plugins-and-owner-auth')
  const pending = await rpc('setMemoryIntegration', { id: consumer.id, enabled: true, confirmed: true })
  assert.equal(pending.awaitingConfirmation, true)
  assert.equal((await fishRequest()).backend, 'native')
  check('http-request-awaits-owner-confirmation')
  await fishRequest({ action: 'confirm', requestId: pending.requestId })
  assert.equal((await fishRequest()).connected, true)
  const current = (await rpc('getSettingsState')).integrations[0]
  assert.equal(current.pending, null)
  const index = JSON.parse(fs.readFileSync(path.join(data, 'index', `${current.libraryId}.json`)))
  memoryId = Object.keys(index.entries).find(id => index.entries[id].integrationOrigin?.eventId === event.id)
  assert.ok(memoryId)
  check('http-confirmation-migrates-historical-memory')
  browser = await chromium.launch({ headless: true, channel: process.env.UI_BROWSER_CHANNEL || 'msedge' })
  stage = 'browser'
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 1000 } })
  await context.addCookies(cookie.split('; ').map(part => ({ name: part.slice(0, part.indexOf('=')), value: part.slice(part.indexOf('=') + 1), url: origin })))
  const page = await context.newPage()
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.goto(`${origin}/dsh-memu-memory/ui#/settings/settings`)
  const connectionButton = page.locator('.dshm-library-actions').filter({ hasText: 'dsh-fish' })
    .getByRole('button', { name: '迁回原插件并断开', exact: true })
  await connectionButton.scrollIntoViewIfNeeded()
  await connectionButton.locator('..').screenshot({ path: path.join(run, 'connected-row.png'), animations: 'disabled' })
  await page.screenshot({ path: path.join(run, 'connected-desktop.png'), animations: 'disabled' })
  check('live-host-memu-page-connected')
  const homeState = await wait(() => fs.existsSync(path.join(root, 'home.json')) && JSON.parse(fs.readFileSync(path.join(root, 'home.json'))))
  stage = 'model-turn'
  const sessionId = homeState.sessionId
  assert.ok(sessionId)
  const beforeNative = modelObservations.length
  const request = { requestId: crypto.randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: question }], clientTimeZone: 'Asia/Shanghai' }
  const response = await fetch(`${origin}/api/session/prompt`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(buildPromptEnvelope(request)) })
  const accepted = await response.json()
  assert.equal(accepted.result?.ok, true, JSON.stringify(accepted.result?.error))
  await wait(() => {
    const file = locateSessionLog({ dshHome: home, sessionId })
    if (!file) return false
    const events = readSessionEvents(file)
    const begin = events.findIndex(row => row.type === 'user/message' && row.data?.source?.rpcId === request.requestId)
    const ending = begin >= 0 && events.slice(begin + 1).find(row => row.type === 'turn/end')
    if (ending && ending.data?.reason?.kind !== 'completed') throw new Error(`isolated turn failed: ${ending.data?.reason?.error?.message || ending.data?.reason?.kind}`)
    return Boolean(ending)
  })
  let events = readSessionEvents(locateSessionLog({ dshHome: home, sessionId }))
  const headers = events.filter(row => row.type === 'request/header').map(row => row.data?.header)
  assert.ok(headers.some(header => header.tools?.some(tool => tool.name === 'memu_private_recall')))
  const requests = modelObservations.slice(beforeNative).filter(row => row.ownerPrompt && row.tools.includes('growth_commit'))
  const begin = events.findIndex(row => row.type === 'user/message' && row.data?.source?.rpcId === request.requestId)
  const nativeHuman = events[begin]
  assert.ok(nativeHuman?.data?.id)
  const turn = events.slice(begin, events.findIndex((row, i) => i > begin && row.type === 'turn/end'))
  const result = turn.findIndex(row => row.type === 'tool/result' && row.data?.message?.toolCallId === callId)
  assert.ok(result > 0, 'expected a growth_commit result in the native owner turn')
  assert.equal(requests.length, 2, 'expected one tool round and one final answer')
  assert.equal(requests[1].growthReceipt, true, 'growth_commit must return a real event ID to the model')
  const written = (await readEvents(root)).events.find(row => row.type === 'utterance' && row.text === action)
  assert.ok(written?.id)
  const projectedId = await wait(() => {
    const entries = JSON.parse(fs.readFileSync(path.join(data, 'index', `${current.libraryId}.json`))).entries
    return Object.keys(entries).find(id => entries[id].integrationOrigin?.eventId === written.id)
  }, 10000)
  assert.notEqual(projectedId, memoryId)
  check('growth-commit-writes-event-and-returns-to-model')

  // The next request includes history. Count only newly committed messages after the tool.
  const memu = row => row.type === 'user/message' && row.data?.source?.kind === 'plugin:dsh-memu-memory'
  const cue = row => row.type === 'user/message' && row.data?.source?.kind === 'runtime-context'
    && row.data.source.sections?.some(section => section.name === 'fish:cue' && section.text?.trim())
  const first = turn.slice(0, result), after = turn.slice(result + 1)
  turnEvidence = { firstStepFishCues: first.filter(cue).length, firstStepMemuMessages: first.filter(memu).length,
    fishCuesAfterTool: after.filter(cue).length, memuMessagesAfterTool: after.filter(memu).length }
  const judgmentShown = first.some(row => cue(row) && row.data.source.sections.some(section =>
    section.name === 'fish:cue' && section.text?.includes(judgment)))
  if (requireFishCue) {
    assert.ok(judgmentShown, 'the opted-in Fish judgment must appear as a first-step cue')
    check('first-step-fish-judgment-when-opted-in')
  } else if ((await fromFish('settings.js')).cuePreferences) {
    assert.equal(judgmentShown, false, 'Fish judgment with external memory defaults to off')
    check('default-fish-judgment-preference')
  }
  assert.equal(turnEvidence.memuMessagesAfterTool, 0, 'tool continuation must not repeat MemU recall')
  assert.equal(turnEvidence.fishCuesAfterTool, 0, 'Fish cue must not arrive late on the tool continuation')
  check('no-new-fish-cue-or-memu-message-after-tool')
  nativeOwnerAutomaticRecall = requests[0].actualMemoryId && first.some(row => memu(row) && JSON.stringify(row.data.content).includes(memoryId))
  if (requireNativeRecall) assert.equal(nativeOwnerAutomaticRecall, true, 'first native owner request must contain the migrated memory ID')
  if (nativeOwnerAutomaticRecall) {
    const savedEvidence = await wait(() => {
      const stored = JSON.parse(fs.readFileSync(path.join(data, 'state.json')))
      return stored.sessions?.[sessionId]?.integrationEvidence?.[nativeHuman.data.id]
    })
    assert.equal(savedEvidence.context.channelId, 'owner:desk')
    assert.ok(!Object.hasOwn(savedEvidence.context, 'projection'), 'the Fish prompt must not enter the evidence journal')
    assert.equal(savedEvidence.fingerprint, crypto.createHash('sha256').update(request.content[0].text).digest('hex'))
    check('native-owner-turn-model-request-contains-actual-memory-id')
    check('native-owner-input-persists-consolidation-evidence')
  } else check('native-owner-turn-completed-without-automatic-recall')
  stage = 'trusted-owner-say'
  const beforeSay = modelObservations.length
  const sayResponse = await fetch(`${origin}/dsh-fish/say`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: question, scene: 'desk', owner: true }), signal: AbortSignal.timeout(45000) })
  const said = await sayResponse.json()
  assert.equal(sayResponse.status, 200)
  assert.equal(said.ok, true, said.note)
  assert.equal(said.sessionId, sessionId)
  await wait(() => modelObservations.slice(beforeSay).some(row => row.actualMemoryId))
  events = readSessionEvents(locateSessionLog({ dshHome: home, sessionId }))
  const injection = events.filter(row => row.type === 'user/message' && row.data?.source?.kind === 'plugin:dsh-memu-memory')
  assert.ok(injection.some(row => JSON.stringify(row.data).includes(memoryId)))
  assert.ok(modelObservations.some(row => row.actualMemoryId && row.tools.includes('memu_private_recall')))
  const approved = (await fishRequest()).approvedTools.memu
  assert.ok(modelObservations.filter(row => row.actualMemoryId).every(row => row.tools.filter(name => name.startsWith('memu_')).every(name => approved.includes(name))))
  check('trusted-owner-turn-model-request-contains-actual-memory-id')
  const disconnect = await rpc('setMemoryIntegration', { id: consumer.id, enabled: false })
  stage = 'disconnect'
  await fishRequest({ action: 'confirm', requestId: disconnect.requestId })
  assert.equal((await fishRequest()).backend, 'native')
  assert.equal(fs.existsSync(path.join(data, 'index', `${current.libraryId}.json`)), false)
  const native = JSON.parse(fs.readFileSync(path.join(root, 'daily-memory.json')))
  assert.ok(native.snapshot.entries.some(row => row.id === memoryId))
  assert.ok(native.snapshot.entries.some(row => row.id === projectedId && row.entry.integrationOrigin?.eventId === written.id))
  check('http-disconnect-cleans-managed-source-and-preserves-id')
  assert.deepEqual(pageErrors, [])
} catch (error) {
  failure = { stage, name: error.name, message: error.message, stack: error.stack }
  console.error(error)
} finally {
  await browser?.close()
  if (child && child.exitCode === null) {
    const closed = new Promise(resolve => child.once('close', resolve))
    if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10000 })
    else child.kill('SIGTERM')
    await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 5000))])
  }
  await mock?.close()
  const productionUnchanged = JSON.stringify(productionBefore) === JSON.stringify(watched.map(file => fingerprint(path.join(hostHome, file))))
  const report = { ok: !failure && productionUnchanged, hostHome, installation, fish, fishVersion, requireFishCue, turnEvidence,
    memoryProviderSha256: fingerprint(path.join(fish, 'lib/memory-provider.js')), requireNativeRecall,
    run, checks, pageErrors, modelObservations, nativeOwnerAutomaticRecall, productionUnchanged,
    processesStopped: !child || child.exitCode !== null || child.signalCode !== null, ...(failure ? { failure } : {}),
    limits: ['isolated synthetic data', 'local mock model; no semantic quality assessment', 'desktop browser; no Electron shell',
      ...(nativeOwnerAutomaticRecall === false ? ['fish acceptHuman declines plain native owner prompts; automatic recall verified through its trusted owner say route'] : [])] }
  save(path.join(run, 'report.json'), report)
  console.log(JSON.stringify({ ok: report.ok, report: path.join(run, 'report.json'), checks: checks.length }))
  if (!report.ok) process.exitCode = 1
}
