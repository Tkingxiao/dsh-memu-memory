import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright'

const fish = path.resolve(process.argv[2] || '../dsh-fish')
const fishVersion = JSON.parse(fs.readFileSync(path.join(fish, 'package.json'), 'utf8')).version
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-memu-browser-'))
process.env.DSH_MEMU_MEMORY_HOME = path.join(home, 'memu')
process.env.DSH_HOME = home
const root = path.join(home, 'fish')
const fromFish = file => import(pathToFileURL(path.join(fish, 'lib', file)).href)
const { appendEvent, paths } = await fromFish('store.js')
const { rememberHerSession } = await fromFish('restrict.js')
const { loadConfig } = await fromFish('settings.js')
const { buildDataRoutes } = await fromFish('observe-data.js')
const { registerMemoryProvider, memoryProviderStatus } = await fromFish('memory-provider.js')
const { buildStateRoutes } = await fromFish('observe-state.js')
const { createIntegrationService } = await import('../lib/integration-service.js')
const { registerRpc } = await import('../lib/rpc.js')
const state = await import('../lib/state.js')
state.updateSettings({ autoInstallEngine: false, sleepConsolidation: false })
await appendEvent({ type: 'seed', text: 'A beginning.' }, { source: 'system' }, root)
fs.writeFileSync(path.join(root, 'home.json'), JSON.stringify({ sessionId: 'browser-fish' }))
rememberHerSession('browser-fish', paths(root).herDir)
const service = createIntegrationService()
const disposeFish = await registerMemoryProvider({ get: name => name === 'memoryIntegration' ? service : null }, { root })
const memoryRoute = buildStateRoutes({ root, deps: { memoryOwner: disposeFish.owner } }).find(([route]) => route === '/memory-provider')[1]
let handler, browser
const errors = []
registerRpc({ get: () => undefined, logger: console, inject: (_deps, callback) => callback({ effect: fn => fn(), logger: console,
  connection: { requestRejection: () => undefined, authorizeLibrary: async () => true },
  webServer: { register: route => { if (route.path === '/dsh-memu-memory') handler = route.handler; return () => {} } } }) })
const fishSource = fs.readFileSync(path.join(fish, 'lib/client.js'), 'utf8')
  .replace('return module.exports', 'exports.ProviderFixture = () => { useStyleOnce(); return h(MemoryProviderControl) }; exports.ChannelFixture = () => { useStyleOnce(); return h(UpdateChannelControl) }; return module.exports')
const updateRoute = buildDataRoutes({ root, deps: { version: fishVersion }, selfUpdater: { reset() {}, status: () => ({ phase: 'idle' }) } }).find(([route]) => route === '/update')[1]
const html = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{--dsw-alias-bg-base:#f4f5f9;--dsw-alias-bg-layer-1:white;--dsw-alias-bg-layer-2:#eceef5;--dsw-alias-label-primary:#1a1e2b;--dsw-alias-label-secondary:#5f6577;--dsw-alias-label-tertiary:#747986;--dsw-alias-border-l1:#d8dce2;--dsw-alias-border-l2:#c5cbd5;--dsw-alias-brand-primary:#3b5bdb;--dsw-alias-brand-text:white}body{margin:0;font:14px system-ui;background:#f4f5f9;color:#1a1e2b}#root{margin:24px auto;max-width:1100px}#root.dfish{padding:20px;max-width:760px}</style>
<script src="/dsh-memu-memory/ui-assets/react.js"></script><script src="/dsh-memu-memory/ui-assets/react-dom.js"></script>
<script>window.plugins={};window.__ModuleLoader__={load:({id,factory})=>plugins[id]=factory(name=>name==='react'?React:ReactDOM)}</script>
<script src="/dsh-memu-memory/ui-assets/client.js"></script><script src="/fish-client.js"></script></head><body><main id="root"></main>
<script>if(location.pathname.startsWith('/fish-')){document.getElementById('root').className='dfish';ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(plugins['@ssamurias/dsh-fish'][location.pathname==='/fish-fixture'?'ProviderFixture':'ChannelFixture']))}else plugins['dsh-memu-memory'].mountStandalone(document.getElementById('root'));</script></body></html>`
const server = http.createServer(async (req, res) => {
  try {
    if (req.url.startsWith('/fish-fixture') || req.url.startsWith('/fish-updates-fixture') || req.url.startsWith('/memu-fixture')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); return }
    if (req.url.startsWith('/dsh-fish/update')) { req.admittedPeer = { principal: { kind: 'owner' } }; await updateRoute(req, res); return }
    if (req.url === '/fish-client.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(fishSource); return }
    if (req.url === '/dsh-fish/memory-provider') {
      req.admittedPeer = { principal: { kind: 'owner' } }
      await memoryRoute(req, res); return
    }
    if (req.url === '/favicon.ico') { res.writeHead(204); res.end(); return }
    await handler(req, res)
  } catch (error) { errors.push(String(error)); if (!res.headersSent) res.writeHead(500); res.end('fixture error') }
})
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  browser = await chromium.launch({ headless: true, channel: process.env.UI_BROWSER_CHANNEL || 'msedge' })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 1000 } })
  const fishPage = await context.newPage(), memuPage = await context.newPage()
  for (const page of [fishPage, memuPage]) page.on('pageerror', error => errors.push(String(error)))
  async function checkBackend(backend) {
    const connected = backend === 'memu'
    const hasText = connected ? /已连接 MemU|日常记忆已经连到 MemU/ : /已识别 MemU|自带记忆在本地；也可以连一个兼容的插件后端/
    await fishPage.getByRole('status').filter({ hasText }).waitFor()
    assert.equal(await fishPage.getByRole('combobox').inputValue(), backend)
    const status = memoryProviderStatus(root)
    assert.equal(status.backend, backend)
    assert.equal(status.connected, connected)
    assert.equal(status.transfer?.phase, 'complete')
    assert.equal(service.list()[0].connected, connected)
  }
  await fishPage.goto(`${origin}/fish-fixture`)
  await fishPage.getByRole('combobox').selectOption('memu')
  await fishPage.getByRole('dialog', { name: '连接 MemU' }).waitFor()
  fs.mkdirSync('logs', { recursive: true })
  const modalBackground = await fishPage.getByRole('dialog').evaluate(element => getComputedStyle(element).backgroundColor)
  assert.notEqual(modalBackground, 'rgba(0, 0, 0, 0)', 'confirmation must have an opaque surface')
  assert.equal(memoryProviderStatus(root).connected, false)
  await fishPage.getByRole('button', { name: '确认连接', exact: true }).click()
  await checkBackend('memu')
  await memuPage.goto(`${origin}/memu-fixture#/settings/settings`)
  try { await memuPage.getByRole('button', { name: '迁回原插件并断开', exact: true }).waitFor({ timeout: 10000 }) }
  catch (error) { console.error(JSON.stringify({ errors, body: await memuPage.locator('body').innerText() })); throw error }
  await memuPage.getByRole('button', { name: '迁回原插件并断开', exact: true }).click()
  await memuPage.getByRole('dialog').getByRole('button', { name: '迁回原插件并断开', exact: true }).click()
  await memuPage.getByText('等待原插件确认', { exact: true }).waitFor()
  assert.equal(memoryProviderStatus(root).backend, 'memu')
  await fishPage.getByRole('button', { name: '刷新连接状态', exact: true }).click()
  fishPage.once('dialog', dialog => dialog.accept())
  await fishPage.getByRole('button', { name: '确认断开', exact: true }).click()
  await checkBackend('native')
  await memuPage.reload()
  await memuPage.getByRole('button', { name: '使用 MemU 记忆', exact: true }).waitFor()
  assert.equal(memoryProviderStatus(root).backend, 'native')
  await memuPage.getByRole('button', { name: '使用 MemU 记忆', exact: true }).click()
  const modal = memuPage.getByRole('dialog')
  await modal.waitFor()
  await modal.getByRole('button', { name: '使用 MemU 记忆', exact: true }).click()
  await memuPage.getByText('等待原插件确认', { exact: true }).waitFor()
  assert.equal(memoryProviderStatus(root).backend, 'native')
  await fishPage.getByRole('button', { name: '刷新连接状态', exact: true }).click()
  fishPage.once('dialog', dialog => dialog.accept())
  await fishPage.getByRole('button', { name: '确认连接', exact: true }).click()
  await checkBackend('memu')
  await memuPage.reload()
  await memuPage.getByRole('button', { name: '迁回原插件并断开', exact: true }).waitFor()
  await fishPage.getByRole('combobox').selectOption('native')
  await fishPage.getByRole('button', { name: '确认迁回并断开', exact: true }).click()
  await checkBackend('native')
  await fishPage.goto(`${origin}/fish-updates-fixture`)
  assert.equal(await fishPage.getByRole('combobox').inputValue(), 'release')
  await fishPage.getByRole('combobox').selectOption('beta')
  await fishPage.waitForFunction(() => !document.querySelector('select').disabled)
  assert.equal((await loadConfig(root)).config.updates.channel, 'beta')
  await fishPage.reload()
  await fishPage.waitForFunction(() => document.querySelector('select')?.value === 'beta')
  await fishPage.getByRole('combobox').selectOption('release')
  await fishPage.waitForFunction(() => !document.querySelector('select').disabled)
  assert.equal((await loadConfig(root)).config.updates.channel, 'release')
  assert.deepEqual(errors, [])
  const report = { ok: true, fishVersion, scenarios: ['fish-confirm-cancel-free', 'fish-connect', 'memu-recognizes-connected-fish', 'memu-disconnect', 'memu-connect', 'fish-disconnect', 'release-beta-switch-and-reload'],
    errors, limits: ['isolated HTTP fixture', 'no live DSH or user memories', 'no model calls'] }
  fs.writeFileSync('logs/fish-memu-browser.json', JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report))
} finally {
  await browser?.close()
  await new Promise(resolve => server.close(resolve))
  await disposeFish()
  service.dispose()
  state.flushState()
  fs.rmSync(home, { recursive: true, force: true })
}
