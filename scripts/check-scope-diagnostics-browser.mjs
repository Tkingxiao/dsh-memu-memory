import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright'
import { resolveBrowserLaunchOptions } from './browser-launch.mjs'

// Real client and RPC, disposable memory home; never attaches to a running DSH.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-scope-diagnostics-ui-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const { registerRpc } = await import('../lib/rpc.js')
const diagnostics = await import('../lib/diagnostics.js')
state.updateSettings({ autoInstallEngine: false, sleepConsolidation: false, memoryBackend: 'agent' })
const book = state.createLibrary({ name: 'Scope browser fixture', cwd: home })
const otherBook = state.createLibrary({ name: 'Other library fixture', cwd: path.join(home, 'other') })
const clientSource = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  .replace('return module.exports', 'exports.__browserChecks = { LexiconPanel }; return module.exports')
const report = { scenarios: [], errors: [] }
let handler, server, browser
registerRpc({ get: () => undefined, logger: console,
  inject: (_deps, callback) => callback({ effect: fn => fn(), logger: console,
    connection: { requestRejection: () => undefined, authorizeLibrary: async () => true },
    webServer: { register: route => { if (route.path === '/dsh-memu-memory') handler = route.handler; return () => {} } } }) })

const fixtureHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--dsw-alias-bg-base:#f4f5f9;--dsw-alias-bg-layer-1:#ffffff;--dsw-alias-bg-layer-2:#eceef5;--dsw-alias-label-primary:#1a1e2b;--dsw-alias-label-secondary:#5f6577;--dsw-alias-label-primary-inverted:#ffffff;--dsw-alias-border-l1:rgba(26,30,43,.10);--dsw-alias-border-l2:rgba(26,30,43,.18);--dsw-alias-brand-primary:#3b5bdb;--dsw-alias-brand-text:#ffffff;--dsw-alias-state-error-primary:#b43e45;--dsw-alias-state-warn-label:#9a6b1f}
body{margin:0;font:14px system-ui;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}#sidebar{width:360px;max-width:100%;height:100vh;margin:auto;overflow:auto}
</style>
<script src="/dsh-memu-memory/ui-assets/react.js"></script><script src="/dsh-memu-memory/ui-assets/react-dom.js"></script>
<script>window.__ModuleLoader__={load:({factory})=>window.plugin=factory(name=>name==='react'?React:ReactDOM)}</script>
<script src="/dsh-memu-memory/ui-assets/client.js"></script></head><body><div id="sidebar"></div><script>
const sessionId=new URLSearchParams(location.search).get('sessionId');
window.calls=[];const cleanups=[];let dictionary;let activeSessionId=sessionId;
const listeners=new Set();const subscribe=fn=>{listeners.add(fn);return()=>listeners.delete(fn)};
let summary={byId:{[sessionId]:{cwd:${JSON.stringify(home)},blank:new URLSearchParams(location.search).get('historical')!=='1',origin:'user'}},ids:[sessionId]};
window.showFixtureSession=(id,details)=>{if(details)summary={byId:{...summary.byId,[id]:details},ids:[...new Set([...summary.ids,id])]};activeSessionId=id;for(const listener of listeners)listener()};
const ctx={effect:fn=>{const stop=fn();if(typeof stop==='function')cleanups.push(stop)},
 locale:{register:(_ns,value)=>{dictionary=value;return()=>{}},bind:()=>key=>dictionary[navigator.language.startsWith('zh')?'zh':'en'][key]||key},
 connection:{rpc:{call:async(_path,method,payload)=>{const entry={method,payload};calls.push(entry);const response=await fetch('/dsh-memu-memory/'+method,{method:'POST',headers:{'content-type':'application/json'},
 body:JSON.stringify({type:'client-request',rpcId:'fixture-'+calls.length,method,payload:payload||{}})});entry.status=response.status;return(await response.json()).result}}},
 sessions:{list:{subscribe,getSnapshot:()=>summary}},
 get:name=>name==='uiSession'?{adapter:{current:{subscribe,getSnapshot:()=>({key:activeSessionId})}}}:undefined,
 slots:{inject:(_name,fn)=>fn(ctx),register:()=>()=>{}},
 inject:(deps,fn)=>{if(deps.includes('sessions'))fn(ctx)}};
if(new URLSearchParams(location.search).get('view')==='lexicon'){
 document.getElementById('sidebar').style.width='min(1080px,100%)';
 const call=async(method,payload)=>{const result=await ctx.connection.rpc.call('',method,payload);if(!result?.ok)throw Error(result?.error?.message||'RPC failed');return result.value};
 ReactDOM.createRoot(document.getElementById('sidebar')).render(React.createElement(plugin.__browserChecks.LexiconPanel,{call,t:key=>key,sessionId,libraries:${JSON.stringify([book, otherBook])}}));
}else plugin.apply(ctx);
window.mountSidebar=()=>plugin.mountStandalone(document.getElementById('sidebar'),{sessionId});
window.fixtureReady=true;
</script></body></html>`

try {
  server = http.createServer((req, res) => {
    if (req.url.startsWith('/scope-fixture')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(fixtureHtml)
    } else if (req.url === '/dsh-memu-memory/ui-assets/client.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }); res.end(clientSource)
    } else void handler(req, res).catch(error => {
      report.errors.push(String(error)); if (!res.headersSent) res.writeHead(500); res.end('fixture failure')
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  browser = await chromium.launch(resolveBrowserLaunchOptions({ channelEnv: 'UI_BROWSER_CHANNEL', defaultWindowsChannel: 'msedge' }))
  for (const mode of ['enabled', 'conversation', 'folder']) {
    const sessionId = `private-review-${mode}`
    const cwd = path.join(home, sessionId)
    state.ensureSession(sessionId, { cwd })
    state.setSessionBinding(sessionId, { domainSource: 'chosen', useLibrary: mode !== 'conversation', useGlobal: true })
    if (mode === 'folder') state.setWorkspacePolicy(cwd, { useLibrary: false })
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 } })
    const page = await context.newPage()
    const responses = []
    page.on('pageerror', error => report.errors.push(String(error)))
    page.on('response', response => responses.push({ path: new URL(response.url()).pathname, status: response.status() }))
    await page.goto(`${origin}/scope-fixture?sessionId=${sessionId}&historical=1`)
    await page.waitForFunction(() => window.fixtureReady)
    const reviewResponse = mode === 'enabled'
      ? page.waitForResponse(response => response.url().endsWith('/listEntityMergeReviews') && response.status() === 200) : null
    await page.evaluate(() => window.mountSidebar())
    await page.locator('.dshm-sidebar-switches').waitFor()
    if (mode === 'enabled') {
      await reviewResponse
    } else {
      await page.waitForTimeout(100)
      assert.equal(responses.some(row => row.path.endsWith('/listEntityMergeReviews')), false, mode)
    }
    assert.ok(responses.some(row => row.path.endsWith('/getSidebarState') && row.status === 200))
    assert.equal(responses.some(row => row.status >= 400), false, mode)
    const screenshot = path.resolve(`logs/private-review-${mode}.png`)
    await page.screenshot({ path: screenshot })
    report.scenarios.push({ privateReview: mode, privateReviewPolling: mode === 'enabled', screenshot })
    await context.close()
  }
  for (const mode of ['enabled', 'disabled', 'unbound']) {
    const sessionId = `historical-${mode}`
    if (mode !== 'unbound') {
      state.ensureSession(sessionId, { cwd: home })
      state.setSessionBinding(sessionId, { libraryId: mode === 'enabled' ? book.id : null,
        domainSource: 'auto', scopeSource: 'auto', useLibrary: mode === 'enabled', useGlobal: mode === 'enabled' })
    }
    const before = structuredClone(state.getSessionBinding(sessionId))
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 } })
    const page = await context.newPage()
    page.on('pageerror', error => report.errors.push(String(error)))
    await page.goto(`${origin}/scope-fixture?sessionId=${sessionId}&historical=1`)
    await page.waitForFunction(() => window.fixtureReady)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await page.getByRole('dialog').count(), 0, `${mode} history must stay quiet`)
    assert.equal(await page.evaluate(() => calls.length), 0, 'history must not check or rewrite memory setup')
    assert.deepEqual(state.getSessionBinding(sessionId), before)
    const created = `${sessionId}-new`
    state.ensureSession(created, { cwd: home })
    state.setSessionBinding(created, { domainSource: 'auto', scopeSource: 'auto', messageChannel: 'qq', domainOverride: 'general' })
    await page.evaluate(({ id, cwd }) => showFixtureSession(id, { cwd, blank: false, origin: 'user' }), { id: created, cwd: home })
    await page.getByRole('dialog').waitFor()
    assert.equal(await page.getByRole('dialog').locator('select').first().inputValue(), 'general')
    assert.deepEqual(state.getSessionBinding(sessionId), before)
    report.scenarios.push({ historicalMemory: mode, historicalQuiet: true, scopePreserved: true, newPluginSessionPrompt: true })
    await context.close()
  }
  for (const locale of ['zh-CN', 'en-US']) for (const width of [1440]) {
    const sessionId = `scope-ui-${locale}-${width}`
    const context = await browser.newContext({ locale, viewport: { width, height: 960 }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.on('pageerror', error => report.errors.push(String(error)))
    await page.goto(`${origin}/scope-fixture?sessionId=${sessionId}`)
    const dialog = page.getByRole('dialog')
    const roleName = locale === 'zh-CN' ? '当前角色 ID' : 'Current character ID'
    await dialog.waitFor()
    await dialog.getByLabel(roleName, { exact: true }).fill('role-A')
    const domainSelect = dialog.locator('select').first()
    await domainSelect.evaluate(element => { window.domainClicks = 0; element.addEventListener('click', () => window.domainClicks++) })
    const rowBox = await domainSelect.locator('..').boundingBox(), selectBox = await domainSelect.boundingBox()
    assert.ok(rowBox.x + rowBox.width - 5 > selectBox.x + selectBox.width)
    await page.mouse.click(rowBox.x + rowBox.width - 5, rowBox.y + rowBox.height / 2)
    assert.equal(await domainSelect.evaluate(element => window.domainClicks === 0 && document.activeElement !== element), true,
      'blank space and hint text must not forward a label click to the domain selector')
    await domainSelect.selectOption('rp')
    await dialog.getByLabel(locale === 'zh-CN' ? '世界线 ID' : 'World ID', { exact: true }).fill('world-1')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    const promptShot = path.resolve(`logs/scope-prompt-${locale}-${width}.png`)
    await page.screenshot({ path: promptShot })
    await dialog.getByRole('button', { name: locale === 'zh-CN' ? '确定' : 'Confirm', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    const binding = state.getSessionBinding(sessionId)
    assert.equal(binding.memoryContext.characterId, 'role-A')
    assert.equal(binding.memoryContext.worldId, 'world-1')
    assert.equal(binding.domainOverride, 'rp')
    assert.equal(binding.libraryId, book.id)

    await page.evaluate(() => window.mountSidebar())
    const switches = page.locator('.dshm-sidebar-switches')
    await switches.waitFor()
    for (const label of locale === 'zh-CN' ? ['使用私有记忆', '使用全局记忆'] : ['Use private memory', 'Use global memory']) {
      const toggle = switches.getByRole('switch', { name: label, exact: true })
      await toggle.waitFor()
      const row = toggle.locator('..')
      const initial = await toggle.getAttribute('aria-checked')
      const writes = []
      const listener = request => { if (/\/setSessionScope$/.test(request.url())) writes.push(request) }
      page.on('request', listener)
      await row.locator('span').first().click()
      const box = await row.boundingBox()
      await page.mouse.click(box.x + box.width - 2, box.y + box.height / 2)
      await page.waitForTimeout(80)
      assert.equal(await toggle.getAttribute('aria-checked'), initial, 'label/blank row cannot activate a switch')
      assert.equal(writes.length, 0)
      await toggle.click()
      await page.waitForFunction(({ label, initial }) => document.querySelector(`.dshm-sidebar-switches [aria-label="${label}"]`)?.getAttribute('aria-checked') !== initial, { label, initial })
      assert.equal(writes.length, 1)
      await toggle.focus()
      await toggle.press('Space')
      await page.waitForFunction(({ label, initial }) => document.querySelector(`.dshm-sidebar-switches [aria-label="${label}"]`)?.getAttribute('aria-checked') === initial, { label, initial })
      assert.equal(writes.length, 2)
      page.off('request', listener)
    }
    const sidebarShot = path.resolve(`logs/scope-sidebar-${locale}-${width}.png`)
    await page.screenshot({ path: sidebarShot })

    diagnostics.clearDiagnostics()
    diagnostics.recordDiagnostic({ level: 'info', scope: 'token-budget', code: 'MEMU_TOKEN_BUDGET', message: 'Memory token budget observation', source: 'injection-turn',
      detail: { schemaVersion: 1, sessionId, turn: 307, limit: 2000, estimated: 925, remaining: 1075, messages: 1, estimator: 'budget.estTokens', calibration: 'unverified' } })
    diagnostics.recordErrorDiagnostic(Object.assign(new Error('failed to load runtime'), { code: 'ENGINE_BROKEN', cause: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }),
      { operation: 'load', source: 'engine-bootstrap', context: { sessionId }, alert: false })
    await page.goto(`${origin}/dsh-memu-memory/ui#/settings/diagnostics`)
    await page.locator('#boot').waitFor({ state: 'hidden' })
    const observation = page.locator('.dshm-card .dshm-diag-code').filter({ hasText: /^MEMU_TOKEN_BUDGET$/ }).locator('../../..')
    await observation.waitFor()
    const text = await observation.innerText()
    assert.ok(!/plugin failure|先核对原因再重试|Inspect the cause before retrying/.test(text))
    assert.match(text, /No repair or retry is required/)
    const summaries = observation.locator('details > summary')
    for (const summary of await summaries.all()) await summary.click()
    const technical = await observation.innerText()
    for (const expected of ['accounting', 'injection-turn', 'versions', '925', '1075', '307', 'unverified']) assert.ok(technical.includes(expected), expected)
    assert.ok(!technical.includes('lastAtMs'))
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    const diagnosticShot = path.resolve(`logs/scope-diagnostics-${locale}-${width}.png`)
    await page.screenshot({ path: diagnosticShot })
    report.scenarios.push({ locale, width, scopeSaved: true, rowClicksIgnored: true, mouseAndKeyboardSwitches: true,
      diagnosticContext: true, screenshots: [promptShot, sidebarShot, diagnosticShot] })
    for (const theme of ['light', 'dark']) {
      await page.goto(`${origin}/dsh-memu-memory/ui?theme=${theme}#/settings/settings`)
      await page.locator('#boot').waitFor({ state: 'hidden' })
      await page.evaluate(value => { document.documentElement.dataset.theme = value }, theme)
      assert.equal(await page.locator('details.dshm-settings-advanced').count(), 0)
      const directCards = page.locator('.dshm-page > section.dshm-card')
      assert.ok(await directCards.count() >= 6, 'memory settings should render its sections directly')
      const cardGaps = await directCards.evaluateAll(cards => cards.slice(1)
        .map((card, index) => card.offsetTop - (cards[index].offsetTop + cards[index].offsetHeight)))
      assert.ok(cardGaps.every(gap => gap >= 8), `settings cards must not touch: ${cardGaps.join(', ')}`)
      assert.ok(Math.max(...cardGaps) - Math.min(...cardGaps) <= 2,
        `settings card spacing must match: ${cardGaps.join(', ')}`)
      const titles = locale === 'zh-CN'
        ? ['会话与界面', '集成', '内部策略（只读）']
        : ['Session & interface', 'Integration', 'Internal policy (read-only)']
      const cards = titles.map(title => page.locator('section.dshm-card').filter({ has: page.getByRole('heading', { name: title, exact: true }) }))
      for (const card of cards) {
        assert.equal(await card.count(), 1)
        assert.equal(await card.locator('.dshm-card').count(), 0, 'settings sections cannot contain cards')
      }
      const boxes = await Promise.all(cards.map(card => card.boundingBox()))
      assert.ok(boxes.every(box => Math.abs(box.x - boxes[0].x) < 1 && Math.abs(box.width - boxes[0].width) < 1))
      assert.ok(boxes[1].y >= boxes[0].y + boxes[0].height && boxes[2].y >= boxes[1].y + boxes[1].height)
      assert.equal(await cards[0].locator('.dshm-settings-grid > .dshm-field').count(), 3)
      assert.equal(await cards[1].getByRole('textbox').count(), 1)
      assert.equal(await cards[2].locator('output').count(), 2)
      const policy = page.locator('section.dshm-card').filter({ has: page.getByRole('heading', { name: locale === 'zh-CN' ? '自动整理频率' : 'Automatic consolidation timing', exact: true }) })
      assert.equal(await policy.getByRole('spinbutton').count(), 4)
      assert.equal(await cards[2].locator('input,select,button').count(), 0)
      const overflow = await page.locator('.dshm-settings-grid > .dshm-field').evaluateAll(rows => rows.filter(row => row.scrollWidth > row.clientWidth + 1).map(row => row.innerText))
      assert.deepEqual(overflow, [], 'setting labels and controls must fit their rows')
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
      await cards[0].evaluate(card => { card.scrollIntoView({ block: 'start', behavior: 'instant' }); window.scrollBy(0, -104) })
      const shot = path.resolve(`logs/settings-layout-${locale}-${width}-${theme}.png`)
      await page.screenshot({ path: shot })
      report.scenarios.push({ locale, width, theme, settingsSiblingSections: true, settingsRowFit: true, screenshot: shot,
        sectionSizes: boxes.map(box => ({ width: Math.round(box.width), height: Math.round(box.height) })) })
    }
    const original = state.getSettings()
    const defaultSelect = page.getByRole('combobox', { name: locale === 'zh-CN' ? '不再询问时的新会话默认范围' : 'Default scope when new-session prompts are dismissed', exact: true })
    const save = async action => {
      const response = page.waitForResponse(value => value.url().endsWith('/setSettings') && value.request().method() === 'POST')
      await action()
      assert.equal((await response).status(), 200)
    }
    const nextDefault = original.newSessionDefault === 'global' ? 'auto' : 'global'
    await save(() => defaultSelect.selectOption(nextDefault))
    assert.equal(state.getSettings().newSessionDefault, nextDefault)
    await save(() => defaultSelect.selectOption(original.newSessionDefault))
    const promptToggle = page.getByRole('switch', { name: locale === 'zh-CN' ? '新会话弹窗' : 'New-session prompt', exact: true })
    await save(() => promptToggle.click())
    assert.equal(state.getSettings().newSessionPromptDismissed, !original.newSessionPromptDismissed)
    await save(() => promptToggle.click())
    assert.equal(state.getSettings().newSessionPromptDismissed, original.newSessionPromptDismissed)
    const allowlist = page.getByRole('textbox', { name: locale === 'zh-CN' ? '外部消息工具白名单' : 'External message tool allowlist', exact: true })
    await save(() => allowlist.fill('fixture.send, fixture.reply'))
    assert.deepEqual(state.getSettings().inboundToolNames, ['fixture.send', 'fixture.reply'])
    await save(() => allowlist.fill(original.inboundToolNames.join(', ')))
    assert.deepEqual(state.getSettings().inboundToolNames, original.inboundToolNames)
    report.scenarios.push({ locale, width, settingsSaveAndRestore: true })
    await context.close()
  }
  {
    const sessionId = 'lexicon-bound-to-other'
    state.ensureSession(sessionId, { cwd: otherBook.scopeKey })
    state.setSessionBinding(sessionId, { libraryId: otherBook.id })
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 } })
    const page = await context.newPage()
    page.on('pageerror', error => report.errors.push(String(error)))
    await page.goto(`${origin}/scope-fixture?sessionId=${sessionId}&view=lexicon`)
    await page.waitForFunction(() => calls.some(row => row.method === 'lexiconList' && row.status === 200))
    for (const libraryId of [otherBook.id, book.id]) {
      await page.locator('select').first().selectOption(libraryId)
      await page.waitForFunction(({ id, first }) => calls.filter(row => row.method === 'lexiconList' && row.payload.libraryId === id && row.status === 200).length
        >= (id === first ? 2 : 1), { id: libraryId, first: book.id })
    }
    await page.getByRole('button', { name: 'lexiconNew', exact: true }).click()
    await page.getByLabel('lexiconTerm', { exact: true }).fill('Browser scoped term')
    await page.getByLabel('lexiconMeaning', { exact: true }).fill('A term written into the selected library.')
    await page.getByRole('button', { name: 'lexiconCreate', exact: true }).click()
    await page.waitForFunction(() => calls.some(row => row.method === 'lexiconAdd' && row.status === 200))
    const button = name => page.getByRole('button', { name, exact: true })
    await button('lexiconNew').click()
    await page.getByLabel('lexiconTerm', { exact: true }).fill('Second term')
    await page.getByLabel('lexiconMeaning', { exact: true }).fill('Second independent definition.')
    await button('lexiconCreate').click()
    await page.waitForFunction(() => calls.filter(row => row.method === 'lexiconAdd' && row.status === 200).length === 2)
    await button('multiSelect').click()
    const firstTerm = page.getByRole('checkbox', { name: 'Browser scoped term', exact: true })
    const secondTerm = page.getByRole('checkbox', { name: 'Second term', exact: true })
    await firstTerm.check()
    await button('lexiconDelete (1)').click()
    await button('confirmDelete (1)').waitFor()
    await secondTerm.check()
    await firstTerm.uncheck()
    await button('lexiconDelete (1)').click()
    assert.equal(await page.evaluate(() => calls.filter(row => row.method === 'lexiconDelete').length), 0)
    await button('confirmDelete (1)').click()
    await secondTerm.waitFor({ state: 'detached' })
    await firstTerm.check()
    await button('lexiconArchive (1)').click()
    await button('confirmAction (1)').click()
    await firstTerm.waitFor({ state: 'detached' })
    await page.getByRole('tab', { name: 'lexiconTabArchived' }).click()
    await firstTerm.check()
    await button('lexiconRestore (1)').click()
    await button('confirmAction (1)').click()
    await firstTerm.waitFor({ state: 'detached' })
    await page.getByRole('tab', { name: 'lexiconTabActive' }).click()
    await firstTerm.waitFor()
    assert.equal(await secondTerm.count(), 0)
    const requests = await page.evaluate(() => calls.filter(row => row.method.startsWith('lexicon')))
    assert.deepEqual(requests.filter(row => ['lexiconDelete', 'lexiconArchive', 'lexiconRestore'].includes(row.method)).map(row => row.method),
      ['lexiconDelete', 'lexiconArchive', 'lexiconRestore'])
    assert.ok(requests.length >= 4)
    assert.ok(requests.every(row => row.status === 200 && row.payload.sessionId === undefined))
    const denied = await page.evaluate(async ({ sessionId, libraryId }) => (await fetch('/dsh-memu-memory/lexiconList', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'denied', method: 'lexiconList', payload: { sessionId, libraryId } }),
    })).status, { sessionId, libraryId: book.id })
    assert.equal(denied, 403, 'fixing the selector must not weaken session-library authorization')
    await page.screenshot({ path: path.resolve('logs/scope-lexicon-library-switch.png') })
    report.scenarios.push({ lexiconLibrarySwitch: true, managementWrites: true, crossLibrarySessionDenied: true })
    await context.close()
  }
  assert.deepEqual(report.errors, [])
} catch (error) {
  report.error = String(error.stack || error)
  if (browser) for (const context of browser.contexts()) for (const page of context.pages()) {
    try { await page.screenshot({ path: path.resolve('logs/scope-diagnostics-browser-failure.png') }) } catch {}
  }
  process.exitCode = 1
} finally {
  fs.writeFileSync(path.resolve('logs/scope-diagnostics-browser-report.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report, null, 2))
  await browser?.close()
  if (server) await new Promise(resolve => server.close(resolve))
  state.flushState()
  fs.rmSync(home, { recursive: true, force: true })
}
