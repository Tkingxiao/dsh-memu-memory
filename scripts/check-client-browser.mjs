import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { chromium } from 'playwright'

// Real shared WebUI and RPC, with synthetic memories in an isolated temporary home.
// Run: node --import ./tests/loader-register.mjs scripts/check-client-browser.mjs
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-client-browser-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
process.env.MEMU_CONFIG = path.join(home, 'config.env')
const state = await import('../lib/state.js')
const graph = await import('../lib/graph.js')
const { recordDiagnostic } = await import('../lib/diagnostics.js')
const { registerRpc } = await import('../lib/rpc.js')
const output = path.resolve('logs')
fs.mkdirSync(output, { recursive: true })
state.updateSettings({ autoInstallEngine: false, sleepConsolidation: false, memoryMode: 'local' })
const books = ['Browser A', 'Browser B'].map(name => state.createLibrary({ name, cwd: path.join(home, name) }))
const managementBooks = []
const exportOnly = process.argv.includes('--export-only')
const managementOnly = process.argv.includes('--management-only')
const engineOnly = process.argv.includes('--engine-only')
const vectorOnly = process.argv.includes('--vector-only')
const wallOnly = process.argv.includes('--wall-only')
const reportFile = path.join(output, exportOnly ? 'diagnostics-export-browser.json' : managementOnly ? 'recovery-ui-browser-orphan-report.json' : engineOnly ? 'engine-settings-browser-report.json' : vectorOnly ? 'model-buttons-browser-report.json' : wallOnly ? 'wall-pagination-browser-report.json' : 'recovery-ui-browser-report.json')
const actionEntities = []
const id = i => 'mem-ui-' + String(i).padStart(4, '0')
for (const [bookIndex, book] of books.entries()) {
  const entries = {}
  for (let i = 0; i < (bookIndex ? 360 : 960); i++) {
    const at = new Date(Date.UTC(2026, 9, 1) - i * 1000).toISOString()
    entries[id(i)] = { title: `${book.name} memory ${String(i).padStart(4, '0')}`,
      content: 'Synthetic browser verification memory. '.repeat(12) + (i === 900 ? 'needle-new' : i === 880 ? 'needle-old' : 'body-tail'),
      status: i % 20 === 19 ? 'archived' : 'active', layer: i % 7 ? 'long_term' : 'must_remember',
      source: 'user_said', domain: i % 2 ? 'coding' : 'rp', visibility: 'shared', createdAt: at, updatedAt: at,
      tags: ['browser-fixture'], strength: .8, links: i % 64 ? [{ to: id(i - 1), kind: 'relation', source: 'manual',
        ...(i === 42 ? { note: 'Browser graph recorded edge evidence' } : {}) }] : [] }
  }
  state.savePrivateIndex(book.id, { version: 1, entries })
  state.ensureSession('browser-session-' + bookIndex, { cwd: path.join(home, book.name), libraryId: book.id })
  const source = graph.createEntity({ libraryId: book.id, name: 'Harbor Alic', kind: 'person', status: 'confirmed' })
  const target = graph.createEntity({ libraryId: book.id, name: 'Harbor Alice', kind: 'person', status: 'confirmed' })
  const pending = graph.createEntity({ libraryId: book.id, name: 'Review Traveler', kind: 'person' })
  actionEntities.push({ source, target, pending })
  state.updatePrivateIndex(book.id, index => {
    index.entries[id(0)].links.push({ to: target.id, kind: 'person', source: 'auto', confidence: .91,
      note: 'Synthetic person mention evidence', evidence: { rule: 'entity-mention', surface: 'Harbor Alice', field: 'content' } })
  })
}
state.saveGlobalIndex({ version: 1, entries: {} })
state.flushState()
let handler, browser, server
const services = { sessionQuery: {
  listSessions: async () => books.map((book, i) => ({ header: { id: 'browser-session-' + i, cwd: path.join(home, book.name), title: book.name + ' conversation' }, live: true })),
  readTitleSnapshots: async () => [],
} }
const privateMarker = 'BROWSER_PRIVATE_CONTENT_NOT_FOR_REPORT'
process.env.UI_BROWSER_API_KEY = 'sk-ui-browser-fixture-redaction-only'
recordDiagnostic({ level: 'error', scope: 'rpc', code: 'RPC_BROWSER_FIXTURE', message: 'failed to load worker fixture',
  error: Object.assign(new Error('failed to load worker fixture'), { code: 'RPC_BROWSER_FIXTURE', cause: Object.assign(new Error('ENOENT fixture dependency'), { code: 'ENOENT' }) }),
  context: { operation: 'browser-fixture', sessionId: 'browser-session-0', libraryId: books[0].id, content: privateMarker },
  detail: { apiKey: process.env.UI_BROWSER_API_KEY, content: privateMarker }, retry: { retryable: true, afterMs: 500 } })
registerRpc({ get: key => services[key], logger: console,
  inject: (_deps, callback) => callback({ effect: fn => fn(), logger: console,
    connection: { requestRejection: req => req.headers.origin && req.headers.origin !== `http://${req.headers.host}` ? 403 : undefined,
      authorizeLibrary: async (_req, target) => !target.libraryId || [...books, ...managementBooks].some(book => book.id === target.libraryId) },
    webServer: { register: route => { if (route.path === '/dsh-memu-memory') handler = route.handler; return () => {} } } }) })
assert.equal(typeof handler, 'function')
const report = { startedAt: new Date().toISOString(), scenarios: [], screenshots: [], pageErrors: [] }
let recentCalls = []
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const shot = async (page, name, fullPage = false) => {
  const file = path.join(output, `recovery-ui-browser-${managementOnly ? 'orphan-' : engineOnly ? 'engine-' : vectorOnly ? 'models-' : wallOnly ? 'pagination-' : ''}${name}.png`)
  await page.screenshot({ path: file, fullPage })
  report.screenshots.push(file)
}
const scrollPosition = page => page.evaluate(() => {
  const wall = document.querySelector('.dshm-wall')
  let node = wall
  while (node && node !== document.body) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight) return { top: node.scrollTop, height: node.scrollHeight }
    node = node.parentElement
  }
  return { top: document.scrollingElement.scrollTop, height: document.scrollingElement.scrollHeight }
})
const scrollTop = page => page.evaluate(() => {
  for (let node = document.querySelector('.dshm-wall'); node; node = node.parentElement) node.scrollTop = 0
  window.scrollTo(0, 0)
})
const bottom = page => page.locator('.dshm-wall .dshm-settings-note[role="status"]').last().scrollIntoViewIfNeeded()
const graphView = page => page.locator('canvas.dshm-graph-canvas')
const graphSnapshot = page => graphView(page).evaluate(canvas => canvas.__dshmGraphView.snapshot())
const graphViewport = page => graphView(page).evaluate(canvas => canvas.__dshmGraphView.viewport())

async function checkOrphanManagement({ page, base, viewport, calls, write }) {
  const book = state.createLibrary({ name: `Empty management ${viewport.width}`, cwd: path.join(home, 'empty-' + viewport.width) })
  managementBooks.push(book)
  state.savePrivateIndex(book.id, { version: 1, entries: {} })
  const url = `${base}?libraryId=${encodeURIComponent(book.id)}#/settings/graph`
  await page.goto(url); await page.locator('#boot').waitFor({ state: 'hidden' })
  await page.locator('.dshm-gs-topbar').getByRole('button', { name: '管理', exact: true }).waitFor()
  assert.equal(await page.locator('.dshm-gs-topbar select[aria-label="当前记忆库"]').inputValue(), book.id)
  await page.waitForFunction(() => !!document.querySelector('canvas.dshm-graph-canvas')?.__dshmGraphView)
  assert.equal((await graphSnapshot(page)).length, 0)
  if (viewport.width > 1100) {
    const rules = page.getByRole('button', { name: '规则筛选', exact: true })
    await rules.click()
    const popup = page.locator('.dshm-gs-pop.is-open')
    await popup.waitFor({ state: 'visible' })
    await page.waitForFunction(() => {
      const popup = document.querySelector('.dshm-gs-pop.is-open')?.getBoundingClientRect()
      const panel = document.querySelector('.dshm-gs')?.getBoundingClientRect()
      return popup && panel && popup.left >= panel.left && popup.right <= panel.right
    })
    const bounds = await page.evaluate(() => {
      const popup = document.querySelector('.dshm-gs-pop.is-open').getBoundingClientRect()
      const panel = document.querySelector('.dshm-gs').getBoundingClientRect()
      return { popup: { left: popup.left, right: popup.right }, panel: { left: panel.left, right: panel.right }, viewport: innerWidth }
    })
    assert.ok(bounds.popup.left >= bounds.panel.left && bounds.popup.right <= bounds.panel.right,
      'rule filter stays inside the graph panel instead of clipping over left navigation')
    assert.ok(bounds.popup.left >= 0 && bounds.popup.right <= bounds.viewport, 'rule filter stays inside the browser viewport')
    assert.ok((await popup.innerText()).includes('当前没有带规则'), 'the open filter content remains readable')
    await shot(page, 'graph-' + viewport.width + '-rules')
    await rules.click()
  }
  const start = calls.length
  await page.locator('.dshm-gs-topbar').getByRole('button', { name: '管理', exact: true }).click()
  const manager = page.locator('.dshm-gs-manager'), rows = manager.locator('.dshm-gs-mgr-row')
  const footer = page.locator('.dshm-gs-status')
  const include = manager.getByRole('checkbox', { name: '包含未关联实体', exact: true })
  await manager.getByRole('button', { name: '刷新', exact: true }).waitFor({ state: 'visible' })
  await page.waitForFunction(() => !document.querySelector('.dshm-gs-mgr-foot button[title="刷新"]')?.disabled)
  await page.waitForFunction(() => document.querySelector('.dshm-gs-status')?.textContent.includes('已加载 0 / 筛选共 0'))
  assert.ok((await footer.innerText()).includes(book.name), 'management footer names its target library')
  const removeNode = manager.locator('.dshm-gs-mgr-head button[aria-label="删除节点"]')
  assert.equal(await removeNode.isDisabled(), true)
  assert.equal(await removeNode.innerText(), '删除节点', 'an empty manager never shows destructive confirmation text')
  assert.ok(!(await removeNode.getAttribute('class')).includes('is-danger'))
  assert.equal(await manager.locator('.dshm-gs-mgr-sort > span').innerText(), '排序方式', 'the current sort value is visibly identified as sorting')
  assert.equal(await manager.locator('.dshm-gs-count').count(), 0, 'management count appears only in the footer')
  assert.equal(await manager.getByRole('button', { name: '导出 PNG', exact: true }).count(), 0,
    'management cannot export the hidden canvas')
  assert.equal(await rows.count(), 0); assert.equal(await include.isChecked(), false)
  await manager.getByRole('button', { name: '新增节点', exact: true }).click()
  await manager.getByRole('button', { name: '实体', exact: true }).click()
  const name = `Unique unlinked ${viewport.width}`
  await manager.getByLabel('实体名称', { exact: true }).fill(name)
  await shot(page, `graph-${viewport.width}-empty-create`)
  const created = await write('createEntity', () => manager.getByRole('button', { name: '写入', exact: true }).click(), args => args.libraryId === book.id && args.name === name)
  await rows.filter({ hasText: name }).waitFor()
  assert.equal(await include.isChecked(), true)
  assert.match(await manager.locator('.dshm-gs-mgr-focus[role="status"]').innerText(), new RegExp(book.id))
  assert.ok((await manager.locator('.dshm-gs-mgr-focus[role="status"]').innerText()).includes(created.id))
  assert.match(await manager.locator('[role="note"]').innerText(), /下次|启动/)
  assert.equal(graph.listEntities({ libraryId: book.id, entityId: created.id }).items[0].linked, false)
  assert.equal(Object.keys(state.loadPrivateIndex(book.id).entries).length, 0)
  assert.equal((await graphSnapshot(page)).length, 0, 'orphan management cannot pollute the default canvas')
  await write('getGraph', () => manager.getByRole('button', { name: '刷新', exact: true }).click(), args => args.focusId === created.id && args.includeOrphans === true)
  await rows.filter({ hasText: name }).waitFor()
  await shot(page, `graph-${viewport.width}-created-focus`)
  await manager.getByRole('button', { name: '编辑节点', exact: true }).click()
  const aliases = 'Preserved alias ' + viewport.width
  await manager.getByLabel('别名（逗号分隔）', { exact: true }).fill(aliases)
  await write('renameEntity', () => manager.getByRole('button', { name: '保存', exact: true }).click(), args => args.entityId === created.id)
  await page.waitForFunction(() => !document.querySelector('.dshm-gs-mgr-add'))
  for (let i = 0; i < 64; i++) graph.createEntity({ libraryId: book.id, name: `Unlinked decoy ${viewport.width} ${i}`, status: 'confirmed' })
  await page.reload(); await page.locator('#boot').waitFor({ state: 'hidden' })
  await page.locator('.dshm-gs-topbar').getByRole('button', { name: '管理', exact: true }).click()
  const firstPage = await write('getGraph', () => include.check(), args => args.includeOrphans === true && args.offset === 0 && args.limit === 60)
  await page.waitForFunction(() => document.querySelectorAll('.dshm-gs-mgr-row').length === 60)
  const ids = new Set(firstPage.nodes.map(node => node.id))
  assert.equal(ids.size, 60)
  assert.deepEqual((await rows.locator('.dshm-gs-mgr-title').allTextContents()).sort(), firstPage.nodes.map(node => node.title).sort())
  const displayedIds = await rows.locator('.dshm-gs-mgr-id').evaluateAll(items => items.slice(0, 5).map(item => ({
    full: item.title, displayed: item.textContent,
  })))
  assert.ok(displayedIds.every(item => item.full.length > 8 && item.displayed === `${item.full.slice(0, 4)}…${item.full.slice(-3)}`),
    'long IDs show both ends while retaining the full value on hover')
  const displayedTitles = await rows.locator('.dshm-gs-mgr-title').evaluateAll(items => items.slice(0, 5).map(item => ({
    full: item.title, text: item.textContent, clipped: item.scrollWidth > item.clientWidth,
  })))
  assert.ok(displayedTitles.every(item => item.full === item.text && item.full.length > 8),
    'node title cells retain their full name in the hover text')
  if (viewport.width <= 420) assert.ok(displayedTitles.some(item => item.clipped), 'the narrow fixture exercises a clipped title cell')
  const secondPage = await write('getGraph', () => manager.getByRole('button', { name: '下一页', exact: true }).click(),
    args => args.includeOrphans === true && args.offset === 60 && args.limit === 60)
  await page.waitForFunction(() => document.querySelectorAll('.dshm-gs-mgr-row').length === 5)
  assert.ok(secondPage.nodes.every(node => !ids.has(node.id)), 'replacement pages must not reuse any full entity ID from page one')
  assert.deepEqual((await rows.locator('.dshm-gs-mgr-title').allTextContents()).sort(), secondPage.nodes.map(node => node.title).sort())
  await shot(page, `graph-${viewport.width}-page2`)
  assert.ok((await footer.innerText()).includes('已加载 5 / 筛选共 65'))
  await manager.getByRole('button', { name: '上一页', exact: true }).click()
  await page.waitForFunction(() => document.querySelectorAll('.dshm-gs-mgr-row').length === 60)
  assert.ok((await footer.innerText()).includes('已加载 60 / 筛选共 65'))
  const search = page.locator('.dshm-gs-topbar input[aria-label="搜索节点 / 证据…"]')
  await search.fill(created.id)
  await page.waitForFunction(expected => {
    const rows = document.querySelectorAll('.dshm-gs-mgr-row')
    return rows.length === 1 && rows[0].querySelector('.dshm-gs-mgr-title')?.textContent === expected
  }, name)
  await rows.first().click()
  const beforeRead = calls.filter(call => call.method === 'listEntities').length
  await write('listEntities', () => manager.getByRole('button', { name: '编辑节点', exact: true }).click(), args => args.entityId === created.id && args.libraryId === book.id)
  assert.equal(calls.filter(call => call.method === 'listEntities').length, beforeRead + 1)
  assert.equal(await manager.getByLabel('别名（逗号分隔）', { exact: true }).inputValue(), aliases, 'a multi-entity library supports a real bounded alias read')
  const renamed = name + ' renamed'
  await manager.getByLabel('实体名称', { exact: true }).fill(renamed)
  await shot(page, `graph-${viewport.width}-multi-entity-edit`)
  await write('renameEntity', () => manager.getByRole('button', { name: '保存', exact: true }).click(), args => args.entityId === created.id && args.aliases[0] === aliases)
  await rows.filter({ hasText: renamed }).waitFor()
  assert.deepEqual(graph.listEntities({ libraryId: book.id, entityId: created.id }).items[0].aliases, [aliases])
  const deletes = calls.filter(call => call.method === 'deleteEntity').length
  await manager.getByRole('button', { name: '删除节点', exact: true }).click()
  assert.equal(calls.filter(call => call.method === 'deleteEntity').length, deletes)
  assert.equal(graph.listEntities({ libraryId: book.id, entityId: created.id }).total, 1)
  await shot(page, `graph-${viewport.width}-delete-confirm`)
  await write('deleteEntity', () => manager.getByRole('button', { name: '删除节点', exact: true }).click(), args => args.entityId === created.id && args.libraryId === book.id)
  await page.waitForFunction(() => document.querySelectorAll('.dshm-gs-mgr-row').length === 0)
  assert.equal(graph.listEntities({ libraryId: book.id, entityId: created.id }).total, 0)
  assert.equal((await graphSnapshot(page)).length, 0)
  const managerCalls = calls.slice(start).filter(call => call.method === 'getGraph' && Object.hasOwn(call.args, 'includeOrphans'))
  assert.ok(managerCalls.every(call => call.args.libraryId === book.id && [1, 60].includes(call.args.limit)))
  assert.ok(calls.slice(start).filter(call => call.method === 'listEntities').every(call => call.args.entityId === created.id))
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  const controlBoxes = await manager.locator('.dshm-gs-mgr-head > label,.dshm-gs-mgr-foot > button').evaluateAll(items => items.map(item => {
    const rect = item.getBoundingClientRect(); return { width: rect.width, height: rect.height, left: rect.left, right: rect.right }
  }))
  assert.ok(controlBoxes.every(box => box.width > 40 && box.height >= 25 && box.left >= 0 && box.right <= viewport.width), 'management controls wrap without vertical names or viewport overflow')
  await shot(page, `graph-${viewport.width}-deleted`)
  report.scenarios.push({ name: 'unlinked-entity-management', viewport, libraryId: book.id, entityId: created.id,
    emptyLibrary: true, linked: false, refreshReadback: true, pageReloadReadback: true, replacementPages: [60, 5],
    multiEntityAliasRead: true, aliasesPreserved: true, deleteTwoClicks: true, compactNodeIds: true,
    defaultCanvasUnchanged: true, controlBoxes })
  await page.goto('about:blank')
  state.archiveLibrary(book.id)
}

async function checkEngineSettings({ page, base, viewport, write }) {
  await page.goto(base + '#/settings/engine')
  await page.locator('#boot').waitFor({ state: 'hidden' })
  const latest = page.getByRole('switch', { name: '允许镜像提供最新版本', exact: true })
  await latest.waitFor()
  assert.equal(await latest.getAttribute('aria-checked'), 'true', 'rolling mirrors default on')
  assert.equal(await page.getByRole('switch', { name: '自动安装引擎', exact: true }).count(), 1)
  const mirrors = {
    pipIndexes: ['Python 包索引（按优先顺序）', `https://mirror-${viewport.width}.invalid/simple`],
    engineUvMirror: ['自定义 uv 镜像基地址', `https://mirror-${viewport.width}.invalid/uv`],
    enginePythonMirror: ['自定义 CPython 镜像基地址', `https://mirror-${viewport.width}.invalid/python`],
  }
  await latest.scrollIntoViewIfNeeded()
  await shot(page, `downloads-${viewport.width}-default`)
  for (const [key, [label, value]] of Object.entries(mirrors)) {
    await write('setSettings', () => page.getByLabel(label, { exact: true }).fill(value), args =>
      key === 'pipIndexes' ? args.patch[key]?.[0] === value : args.patch[key] === value)
  }
  await write('setSettings', () => page.getByLabel('引擎下载源', { exact: true }).selectOption('mirror'), args => args.patch.engineSource === 'mirror')
  await write('setSettings', () => latest.click(), args => args.patch.engineAllowUnpinned === false)
  await page.reload()
  await page.locator('#boot').waitFor({ state: 'hidden' })
  await latest.waitFor()
  assert.equal(await latest.getAttribute('aria-checked'), 'false', 'an explicit opt-out survives reload')
  assert.equal(await page.getByLabel('引擎下载源', { exact: true }).inputValue(), 'mirror')
  for (const [key, [label, value]] of Object.entries(mirrors)) {
    assert.equal(await page.getByLabel(label, { exact: true }).inputValue(), value)
    assert.deepEqual(state.getSettings()[key], key === 'pipIndexes' ? [value] : value)
  }
  await write('setSettings', () => latest.click(), args => args.patch.engineAllowUnpinned === true)
  await latest.scrollIntoViewIfNeeded()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  await shot(page, `downloads-${viewport.width}-saved`)

  await page.goto(base + '#/settings/settings')
  await page.locator('#boot').waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: '恢复默认', exact: true }).waitFor()
  assert.equal(await latest.count(), 0, 'engine controls do not remain on memory settings')
  for (const label of ['MemU 存储模式', '引擎下载源', ...Object.values(mirrors).map(([label]) => label)]) {
    assert.equal(await page.getByLabel(label, { exact: true }).count(), 0, label)
  }
  assert.equal(await page.getByRole('switch', { name: '自动安装引擎', exact: true }).count(), 0)
  await page.getByRole('button', { name: '恢复默认', exact: true }).click()
  await write('resetSettings', () => page.getByRole('button', { name: '确认恢复默认？', exact: true }).click())
  await page.goto(base + '#/settings/engine')
  await page.locator('#boot').waitFor({ state: 'hidden' })
  await latest.waitFor()
  assert.equal(await latest.getAttribute('aria-checked'), 'true', 'reset restores the enabled default')
  assert.equal(await page.getByLabel('引擎下载源', { exact: true }).inputValue(), 'auto')
  assert.equal(await page.getByLabel('自定义 uv 镜像基地址', { exact: true }).inputValue(), '')
  assert.equal(await page.getByLabel('自定义 CPython 镜像基地址', { exact: true }).inputValue(), '')
  report.scenarios.push({ name: 'engine-settings', viewport, defaultOn: true, enginePageOnly: true,
    savedRPC: true, reloadReadback: true, explicitOptOut: true, resetDefaultOn: true, noOverflow: true })
}

async function checkModelControls({ page, base, viewport, calls }) {
  const { getEmbeddingCatalog, resolveEmbeddingSources } = await import('../lib/embedding-catalog.js')
  const en = viewport.width === 1024
  const copy = en ? {
    download: 'Download and verify', selected: 'Selected for switching', select: 'Select pending',
    confirm: 'Confirm this action?', retry: 'Retry download', failed: 'Download failed',
    missing: 'Not downloaded', source: 'Download source',
  } : {
    download: '下载并校验', selected: '已选待切换', select: '选择待切换',
    confirm: '确认此操作？', retry: '重试下载', failed: '下载失败',
    missing: '未下载', source: '下载来源',
  }
  const catalog = getEmbeddingCatalog().map(entry => ({
    id: entry.id, displayName: entry.displayName, availability: entry.availability, dimension: entry.dimension,
    totalBytes: entry.totalBytes, languages: entry.languages,
    providers: resolveEmbeddingSources(entry).sources.map(source => ({ id: source.provider, label: source.label })),
  }))
  const modelView = { catalog, runtime: { status: 'installed', ready: true },
    installations: Object.fromEntries(catalog.map(entry => [entry.id, { status: 'absent', installed: false }])),
    vector: { active: { catalogId: 'multilingual-e5-small', generation: 1 } } }
  modelView.installations['multilingual-e5-small'] = { status: 'installed', installed: true, fingerprintMatches: true }
  let finishDownload
  await page.route('**/dsh-memu-memory/getSettingsState', async route => {
    const response = await route.fetch(), body = await response.json()
    if (body.result?.value && !route.request().postDataJSON().payload?.revisionOnly) {
      Object.assign(body.result.value.settings, { memoryBackend: 'api', vectorSource: 'local' })
      body.result.value.localVector = modelView
    }
    await route.fulfill({ response, json: body })
  })
  await page.route('**/dsh-memu-memory/downloadLocalVectorModel', async route => {
    const args = route.request().postDataJSON().payload
    assert.equal(args.confirmed, true)
    const provider = modelView.catalog.find(entry => entry.id === args.id).providers.find(item => item.id === args.provider)
    assert.ok(provider, 'download carries a valid explicitly selected source')
    if (args.id === 'bge-small-zh-v1.5-int8') {
      modelView.installations[args.id] = { status: 'failed', installed: false, error: { message: 'Synthetic download failed' } }
      await route.fulfill({ json: { result: { ok: false, error: { code: 'FIXTURE_DOWNLOAD_FAILED', message: 'Synthetic download failed' } } } })
      return
    }
    await new Promise(resolve => { finishDownload = resolve })
    modelView.installations[args.id] = { status: 'installed', installed: true, fingerprintMatches: true }
    await route.fulfill({ json: { result: { ok: true, value: {} } } })
  })
  await page.route('**/dsh-memu-memory/selectLocalVectorModel', async route => {
    const args = route.request().postDataJSON().payload
    assert.equal(modelView.installations[args.id].installed, true)
    modelView.vector.requested = { catalogId: args.id }
    await route.fulfill({ json: { result: { ok: true, value: {} } } })
  })
  await page.goto(base + '#/settings/connection')
  await page.locator('#boot').waitFor({ state: 'hidden' })
  const cards = page.locator('.dshm-model'), qwen = cards.filter({ hasText: 'Qwen3-Embedding-0.6B (int8 ONNX)' })
  await cards.first().waitFor()
  assert.equal(await cards.count(), 5)
  for (const card of await cards.all()) {
    assert.ok((await card.locator('.dshm-model-sources').innerText()).includes(copy.source))
    assert.equal(await card.getByText('absent', { exact: true }).count(), 0)
  }
  for (let i = 0; i < 3; i++) assert.ok((await cards.nth(i).locator('.dshm-model-sources').innerText()).includes('ModelScope'))
  assert.equal(await qwen.getByRole('tab').count(), 2)
  assert.equal(await qwen.getByRole('tab', { name: 'hf-mirror', exact: true }).getAttribute('aria-selected'), 'true')
  assert.ok((await qwen.innerText()).includes(copy.missing))
  await page.locator('.dshm-model-grid').scrollIntoViewIfNeeded()
  await shot(page, `${viewport.width}-ready`)
  const overflow = await cards.evaluateAll(elements => elements.flatMap(card => [card, ...card.querySelectorAll('button')])
    .filter(element => element.scrollWidth > element.clientWidth + 1).map(element => element.textContent))
  assert.deepEqual(overflow, [], 'model text and controls fit their own containers')
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  const downloadCount = () => calls.filter(call => call.method === 'downloadLocalVectorModel').length
  const before = downloadCount()
  await qwen.getByRole('button', { name: copy.download, exact: true }).click()
  await qwen.getByRole('button', { name: copy.confirm, exact: true }).waitFor()
  assert.equal(downloadCount(), before)
  await qwen.getByRole('tab', { name: 'Hugging Face', exact: true }).click()
  await qwen.getByRole('button', { name: copy.download, exact: true }).waitFor()
  await qwen.getByRole('button', { name: copy.download, exact: true }).click()
  await Promise.all([
    page.waitForRequest(request => request.url().endsWith('/downloadLocalVectorModel') && request.postDataJSON().payload.provider === 'huggingface'),
    qwen.getByRole('button', { name: copy.confirm, exact: true }).click(),
  ])
  assert.equal(await qwen.getByRole('tab', { name: 'hf-mirror', exact: true }).isDisabled(), true)
  assert.equal(await qwen.getByRole('button', { name: copy.download, exact: true }).isDisabled(), true)
  assert.equal(await cards.first().getByRole('button', { name: copy.download, exact: true }).isDisabled(), true)
  await shot(page, `${viewport.width}-downloading`)
  finishDownload()
  await qwen.getByRole('button', { name: copy.select, exact: true }).waitFor()
  await qwen.getByRole('button', { name: copy.select, exact: true }).click()
  const selected = qwen.getByRole('button', { name: copy.selected, exact: true })
  await selected.waitFor()
  assert.equal(await selected.isDisabled(), true)
  assert.equal(await qwen.getByRole('button', { name: copy.select, exact: true }).count(), 0)
  await cards.first().getByRole('button', { name: copy.download, exact: true }).click()
  await cards.first().getByRole('button', { name: copy.confirm, exact: true }).click()
  await cards.first().getByRole('button', { name: copy.retry, exact: true }).waitFor()
  assert.ok((await cards.first().innerText()).includes(copy.failed))
  assert.equal(await cards.first().getByRole('button', { name: copy.retry, exact: true }).isDisabled(), false)
  await shot(page, `${viewport.width}-retry-selected`)
  report.scenarios.push({ name: 'model-controls', viewport, locale: en ? 'en' : 'zh', fixedSourcesVisible: 3,
    sourceChangeRearms: true, downloadProvider: 'huggingface', downloadLocks: true, selectedDisabled: true,
    failureRetry: true, noOverflow: true, network: 'download and selection RPC responses simulated; no model artifacts installed' })
}

try {
  server = http.createServer((req, res) => { void handler(req, res).catch(error => { console.error(error); res.writeHead(500); res.end('browser fixture failure') }) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/dsh-memu-memory/ui`
  console.log('isolated-browser-handle', JSON.stringify({ pid: process.pid, port: server.address().port, managementOnly, wallOnly }))
  browser = await chromium.launch({ headless: true, channel: process.env.UI_BROWSER_CHANNEL || 'msedge' })
  const viewports = vectorOnly ? [{ width: 1440, height: 1000 }, { width: 1024, height: 900 }, { width: 390, height: 844 }]
    : [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]
  for (const viewport of viewports) {
    const context = await browser.newContext({ viewport, locale: vectorOnly && viewport.width === 1024 ? 'en-US' : 'zh-CN', reducedMotion: 'reduce' })
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(base).origin })
    const page = await context.newPage(), calls = [], replies = []
    recentCalls = calls
    const write = async (method, action, match = () => true) => {
      const [response] = await Promise.all([
        page.waitForResponse(response => response.url().endsWith('/' + method) && match(response.request().postDataJSON().payload)), action(),
      ])
      const result = (await response.json()).result
      assert.equal(result?.ok, true, `${method}: ${JSON.stringify(result?.error)}`)
      return result.value
    }
    page.setDefaultTimeout(15000)
    page.on('pageerror', error => report.pageErrors.push(String(error)))
    page.on('request', request => {
      if (request.method() === 'POST') { const body = request.postDataJSON(); if (body?.method) calls.push({ method: body.method, args: body.payload, at: Date.now() }) }
    })
    page.on('response', response => {
      if (response.request().method() !== 'POST') return
      void response.json().then(body => replies.push({ method: response.request().postDataJSON().method,
        args: response.request().postDataJSON().payload, ...body.result })).catch(() => {})
    })
    if (exportOnly) {
      if (viewport.width < 500) await page.addInitScript(() => {
        navigator.canShare = ({ files }) => files?.[0] instanceof File
        navigator.share = async ({ files }) => {
          if (window.rejectShare) throw new DOMException('Blocked', window.rejectShare)
          window.sharedFile = { name: files[0].name, gesture: navigator.userActivation.isActive, text: await files[0].text() }
        }
      })
      await page.goto(base + '#/settings/diagnostics')
      await page.locator('.dshm-diag-facts').waitFor()
      await page.evaluate(() => navigator.clipboard.writeText(''))
      await page.getByRole('button', { name: '复制全部', exact: true }).click()
      await page.waitForFunction(async () => (await navigator.clipboard.readText()).includes('"redacted"'))
      const copied = await page.evaluate(() => navigator.clipboard.readText())
      const source = replies.findLast(row => row.method === 'getDiagnosticReport' && row.value?.text)?.value.text
      assert.ok(source)
      assert.equal(copied.replace(/\r\n/g, '\n'), source)
      assert.equal(JSON.parse(copied).redacted, true)
      assert.ok(!copied.includes(privateMarker) && !copied.includes(process.env.UI_BROWSER_API_KEY))
      if (viewport.width < 500) {
        const share = page.getByRole('button', { name: '分享或保存文件' })
        await share.click()
        await page.waitForFunction(() => window.sharedFile)
        const file = await page.evaluate(() => window.sharedFile)
        assert.equal(file.gesture, true)
        assert.equal(file.text, source)
        assert.match(file.name, /diagnostics-.*\.json$/)
        await page.evaluate(() => { window.rejectShare = 'AbortError' })
        await share.click()
        assert.equal(await page.locator('[data-report-fallback]').count(), 0)
        await page.evaluate(() => { window.rejectShare = 'NotAllowedError' })
        await share.click()
      } else {
        const downloadEvent = page.waitForEvent('download')
        await page.getByRole('button', { name: '下载脱敏报告', exact: true }).click()
        const download = await downloadEvent
        assert.equal(fs.readFileSync(await download.path(), 'utf8'), source)
      }
      const fallback = page.locator('[data-report-fallback] textarea')
      await fallback.waitFor()
      assert.equal(await fallback.inputValue(), source)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
      await fallback.scrollIntoViewIfNeeded()
      await shot(page, `export-${viewport.width}`)
      report.scenarios.push({ name: 'diagnostic-export', viewport, redacted: true, bytesMatch: true,
        method: viewport.width < 500 ? 'simulated share, cancel and rejection' : 'download' })
      await context.close()
      continue
    }
    if (managementOnly) {
      await checkOrphanManagement({ page, base, viewport, calls, write })
      await context.close()
      continue
    }
    if (engineOnly) {
      await checkEngineSettings({ page, base, viewport, write })
      await context.close()
      continue
    }
    if (vectorOnly) {
      await checkModelControls({ page, base, viewport, calls })
      await context.close()
      continue
    }
    let beat = null, frozenBeat = null, forceWrites = 0, heldQuery = null, releaseQuery = null, continuationGate = null, lastWriteTitle = ''
    for (const method of ['getSettingsState', 'getSidebarState']) await page.route(`**/dsh-memu-memory/${method}`, async route => {
      const response = await route.fetch(), body = await response.json()
      if (body.result?.value) {
        if (method === 'getSettingsState') beat = { revision: body.result.value.revision, stamp: body.result.value.stamp }
        if (method === 'getSidebarState' && frozenBeat) Object.assign(body.result.value, frozenBeat)
      }
      await route.fulfill({ response, json: body })
    })
    await page.route('**/dsh-memu-memory/browseWall', async route => {
      const args = route.request().postDataJSON().payload
      if (args.offset && continuationGate) { const gate = continuationGate; continuationGate = null; await gate }
      if (args.query === 'needle-old' && heldQuery) { const gate = heldQuery; heldQuery = null; await gate }
      if (forceWrites && args.offset) {
        forceWrites--
        state.updatePrivateIndex(books[0].id, index => {
          lastWriteTitle = 'Written before continuation ' + Date.now()
          index.entries[id(0)].title = lastWriteTitle
          index.entries[id(0)].updatedAt = new Date().toISOString()
        })
      }
      await route.continue()
    })
    await page.goto(base + '#/settings/memories')
    await page.locator('#boot').waitFor({ state: 'hidden' })
    const cards = page.locator('.dshm-wall-item')
    await cards.first().waitFor()
    await page.locator('.dshm-wall select[aria-label="当前记忆库"]').selectOption(books[0].id)
    await page.waitForFunction(() => document.querySelectorAll('.dshm-wall-item').length >= 50)
    const wallCalls = () => calls.filter(call => call.method === 'browseWall')
    await sleep(400)
    const firstCalls = wallCalls().length
    assert.equal(wallCalls().at(-1).args.limit, 100)
    assert.equal(wallCalls().at(-1).args.offset, 0)
    await sleep(400)
    assert.equal(wallCalls().length, firstCalls, 'mount must not automatically drain subsequent pages')
    const firstPage = replies.findLast(reply => reply.method === 'browseWall' && reply.ok && reply.args.libraryId === books[0].id && !reply.args.offset)
    assert.equal(firstPage?.value.items.length, 100, 'the memory wall loads the full default first page')
    assert.equal(await cards.count(), firstPage.value.items.filter(item => item.status === 'active').length,
      'the active view renders eligible cards from the loaded page')
    await shot(page, `wall-${viewport.width}-first`)
    const firstIds = await cards.locator('strong').allTextContents()
    let releaseContinuation
    continuationGate = new Promise(resolve => { releaseContinuation = resolve })
    await bottom(page)
    await sleep(300)
    const beforeAppend = await scrollPosition(page)
    const cardPositions = await cards.evaluateAll(items => items.slice(-6).map(item => ({ title: item.querySelector('strong').textContent, top: item.getBoundingClientRect().top })))
    releaseContinuation()
    await page.waitForFunction(() => document.querySelectorAll('.dshm-wall-item').length > 300)
    const afterAppend = await scrollPosition(page)
    console.log('append', viewport.width, JSON.stringify({ beforeAppend, afterAppend, cardPositions,
      afterPositions: await cards.evaluateAll(items => items.slice(51, 57).map(item => ({ title: item.querySelector('strong').textContent, top: item.getBoundingClientRect().top }))) }))
    assert.ok(Math.abs(afterAppend.top - beforeAppend.top) < 3, `append moved the scroll position: ${JSON.stringify({ beforeAppend, afterAppend })}`)
    assert.deepEqual((await cards.locator('strong').allTextContents()).slice(0, firstIds.length), firstIds)
    assert.equal(wallCalls().at(-1).args.offset, 100)
    assert.equal(wallCalls().at(-1).args.limit, 300)
    assert.ok(wallCalls().at(-1).args.snapshotRevision)
    await scrollTop(page)
    await shot(page, `wall-${viewport.width}-paged`)

    const query = page.locator('.dshm-wall input[type="search"]')
    await page.locator('.dshm-wall select[aria-label="域"]').selectOption('rp')
    await query.fill('needle-new')
    await page.waitForFunction(() => document.querySelectorAll('.dshm-wall-item').length === 1 && document.querySelector('.dshm-wall-item strong')?.textContent.includes('0900'))
    assert.equal(wallCalls().at(-1).args.domain, 'rp')
    assert.equal(wallCalls().at(-1).args.query, 'needle-new')
    assert.equal(wallCalls().at(-1).args.offset, 0)
    await shot(page, `wall-${viewport.width}-filter`)
    heldQuery = new Promise(resolve => { releaseQuery = resolve })
    await query.fill('needle-old')
    await page.waitForRequest(request => request.url().endsWith('/browseWall') && request.postDataJSON().payload.query === 'needle-old')
    await query.fill('needle-new')
    await page.waitForFunction(() => document.querySelectorAll('.dshm-wall-item').length === 1 && document.querySelector('.dshm-wall-item strong')?.textContent.includes('0900'))
    releaseQuery()
    await sleep(400)
    assert.match(await cards.first().innerText(), /0900/, 'a late response from the previous search must not repaint the wall')

    await query.fill('')
    await page.locator('.dshm-wall select[aria-label="域"]').selectOption('')
    await page.waitForFunction(() => document.querySelectorAll('.dshm-wall-item').length >= 50)
    frozenBeat = beat
    forceWrites = 1
    const changesBefore = replies.filter(reply => reply.method === 'browseWall' && reply.error?.code === 'MEMORY_CHANGED').length
    const restarted = page.waitForResponse(response => response.url().endsWith('/browseWall') && response.request().postDataJSON().payload.offset === 0)
    continuationGate = new Promise(resolve => { releaseContinuation = resolve })
    await bottom(page)
    await sleep(300)
    releaseContinuation()
    await restarted
    await page.waitForFunction(title => document.querySelector('.dshm-wall-item strong')?.textContent === title, lastWriteTitle)
    await sleep(150)
    assert.equal(replies.filter(reply => reply.method === 'browseWall' && reply.error?.code === 'MEMORY_CHANGED').length, changesBefore + 1)
    assert.equal(wallCalls().at(-1).args.offset, 0, 'a write restarts the first page without the old cursor: ' + JSON.stringify(wallCalls().slice(-5)))
    assert.equal(wallCalls().at(-1).args.snapshotRevision, undefined)
    assert.ok(await cards.count() <= 100, 'a restarted snapshot must not contain rows appended from the old one')
    const restartScroll = await scrollPosition(page)
    await scrollTop(page)
    await shot(page, `wall-${viewport.width}-restart`)
    report.scenarios.push({ name: 'wall', viewport, firstPage: 100, continuation: 300, firstCalls, beforeAppend, afterAppend,
      queryOutsidePreview: true, staleQueryDropped: true, snapshotRestart: true, restartScroll })

    if (viewport.width === 1440) {
      forceWrites = 3
      // One automatic restart was already spent; the next two conflicts stop this query.
      for (let i = 0; i < 2; i++) {
        await bottom(page)
        await sleep(400)
      }
      await page.locator('.dshm-wall [role="alert"]').filter({ hasText: 'MEMORY_CHANGED' }).waitFor()
      const stopped = wallCalls().length
      await sleep(600)
      assert.equal(wallCalls().length, stopped, 'bounded restart must stop without an observer retry loop')
      forceWrites = 0
      await page.locator('.dshm-wall [role="alert"]').getByRole('button').click()
      await cards.first().waitFor()
      report.scenarios.push({ name: 'wall-bounded-restart', automaticRestarts: 2, stopped: true, explicitRetry: true })
    }
    frozenBeat = null
    if (wallOnly) {
      await context.close()
      continue
    }
    await page.goto(base + '?libraryId=' + books[1].id + '#/settings/browser')
    await page.locator('#boot').waitFor({ state: 'hidden' })
    const oldEntryReads = calls.filter(call => ['suggestEntityMerges', 'getAnchorCandidates'].includes(call.method)).length
    await page.getByRole('tab', { name: '关系', exact: true }).click()
    const graphEntry = page.getByRole('button', { name: '打开关系图谱', exact: true })
    await graphEntry.waitFor(); await sleep(100)
    assert.equal(calls.filter(call => ['suggestEntityMerges', 'getAnchorCandidates'].includes(call.method)).length, oldEntryReads,
      'the browser relations entry cannot mount the legacy full entity/candidate panel')
    await graphEntry.click()
    await page.waitForFunction(() => location.hash === '#/settings/graph')
    await page.waitForFunction(() => document.querySelector('canvas.dshm-graph-canvas')?.__dshmGraphView?.snapshot().length > 0)
    assert.equal(await page.locator('.dshm-gs-topbar select[aria-label="当前记忆库"]').inputValue(), books[1].id)
    assert.equal(calls.filter(call => ['suggestEntityMerges', 'getAnchorCandidates'].includes(call.method)).length, oldEntryReads)
    assert.equal(calls.filter(call => call.method === 'getGraph').at(-1).args.libraryId, books[1].id)
    await shot(page, `browser-${viewport.width}-graph-entry`)
    report.scenarios.push({ name: 'browser-relations-route', viewport, selectedLibraryInherited: true, legacyPanelAbsent: true, collapsedCandidateReads: 0 })
    await page.goto(base + '#/settings/graph')
    await page.locator('#boot').waitFor({ state: 'hidden' })
    const canvas = graphView(page)
    await page.waitForFunction(() => document.querySelector('canvas.dshm-graph-canvas')?.__dshmGraphView?.snapshot().length > 0)
    const graphCalls = () => calls.filter(call => call.method === 'getGraph')
    const scene = async () => {
      const box = await canvas.boundingBox()
      return { box, nodes: await graphSnapshot(page), viewport: await graphViewport(page) }
    }
    const initialGraphCalls = graphCalls().length
    await sleep(600)
    assert.ok(graphCalls().slice(initialGraphCalls).every(call => !call.args.bbox),
      'initial update/fit must not schedule a bbox fetch: ' + JSON.stringify(graphCalls()))
    let initial = await scene()
    const expandable = new Set(replies.filter(reply => reply.method === 'getGraph' && reply.ok).at(-1).value.nodes.filter(node => node.count > 1).map(node => node.id))
    const cluster = initial.nodes.find(node => expandable.has(node.id) && node.x > 20 && node.x < initial.box.width - 20 && node.y > 20 && node.y < initial.box.height - 20)
    assert.ok(cluster)
    const expanded = page.waitForResponse(response => response.url().endsWith('/getGraph') && Boolean(response.request().postDataJSON().payload.clusterId))
    await page.mouse.click(initial.box.x + cluster.x, initial.box.y + cluster.y)
    await expanded
    await sleep(400)
    assert.ok(graphCalls().at(-1).args.clusterId)
    const expandedCount = (await graphSnapshot(page)).length
    assert.ok(expandedCount > 1 && expandedCount <= 3000, 'expand must show a real connected component: ' + expandedCount)
    await shot(page, `graph-${viewport.width}-expanded`)
    const overview = page.waitForResponse(response => response.url().endsWith('/getGraph') && !response.request().postDataJSON().payload.clusterId && !response.request().postDataJSON().payload.bbox)
    await page.locator('.dshm-gs-status').getByRole('button', { name: '总览', exact: true }).click()
    await overview
    await sleep(400)
    await shot(page, `graph-${viewport.width}-overview`)
    initial = await scene()
    const center = initial.nodes.find(node => node.x > 25 && node.x < initial.box.width - 25 && node.y > 25 && node.y < initial.box.height - 25)
    assert.ok(center)
    await page.mouse.move(initial.box.x + center.x, initial.box.y + center.y)
    const near = page.waitForResponse(response => response.url().endsWith('/getGraph') && response.request().postDataJSON().payload.zoom >= 1)
    for (let i = 0; i < 12 && (await graphViewport(page)).zoom < 1; i++) await page.mouse.wheel(0, -500)
    await near
    await sleep(400)
    assert.ok(graphCalls().at(-1).args.limit <= 3000)
    assert.ok((await graphSnapshot(page)).length <= 3000)
    const nearCalls = graphCalls().length
    await sleep(500)
    assert.equal(graphCalls().length, nearCalls, 'viewport results cannot cause a camera request loop')
    const box = await canvas.boundingBox()
    const panned = page.waitForResponse(response => response.url().endsWith('/getGraph') && Boolean(response.request().postDataJSON().payload.bbox))
    await page.mouse.move(box.x + 8, box.y + 8); await page.mouse.down()
    await page.mouse.move(box.x + 80, box.y + 55, { steps: 10 }); await page.mouse.up()
    await panned
    await sleep(350)
    assert.equal(graphCalls().length, nearCalls + 1, 'a pan burst makes one trailing request')
    await shot(page, `graph-${viewport.width}-viewport`)
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    const far = page.waitForResponse(response => response.url().endsWith('/getGraph') && response.request().postDataJSON().payload.zoom < 1)
    await page.mouse.wheel(0, 2400)
    await far
    await sleep(350)
    assert.equal(graphCalls().at(-1).args.limit, 200)
    const lastReply = replies.filter(reply => reply.method === 'getGraph' && reply.ok).at(-1)
    assert.equal(lastReply.value.mode, 'clusters')
    const paintedPixels = await canvas.evaluate(element => {
      const data = element.getContext('2d').getImageData(0, 0, element.width, element.height).data
      let painted = 0
      for (let i = 3; i < data.length; i += 4) if (data[i]) painted++
      return painted
    })
    assert.ok(paintedPixels > 100)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    report.scenarios.push({ name: 'graph', viewport, expandedCount, realWheel: true, realPan: true, trailingPanRequests: 1,
      returnsToClusters: true, requestLoop: false, paintedPixels })

    const librarySelect = page.locator('.dshm-gs-topbar select[aria-label="当前记忆库"]')
    await librarySelect.selectOption('__global__')
    await page.waitForFunction(() => {
      const nodes = document.querySelector('canvas.dshm-graph-canvas')?.__dshmGraphView?.snapshot() || []
      return new Set(nodes.map(node => { try { return JSON.parse(node.id)[0] } catch { return '' } })).size === 2
    })
    let merged = await scene()
    const localB = replies.filter(reply => reply.method === 'getGraph' && reply.ok && reply.args.libraryId === books[1].id && !reply.args.bbox).at(-1).value.nodes
    const localMap = new Map(localB.map(node => [node.id, node]))
    const worldB = merged.nodes.find(node => { try { return JSON.parse(node.id)[0] === books[1].id && localMap.has(JSON.parse(node.id)[1]) } catch { return false } })
    assert.ok(worldB)
    const shiftB = worldB.worldX - localMap.get(JSON.parse(worldB.id)[1]).x
    assert.ok(shiftB > 0, 'the second library needs a distinct merged world origin')
    await page.mouse.move(merged.box.x + worldB.x, merged.box.y + worldB.y)
    const mergedNear = page.waitForResponse(response => response.url().endsWith('/getGraph') && response.request().postDataJSON().payload.libraryId === books[1].id && response.request().postDataJSON().payload.zoom >= 1)
    for (let i = 0; i < 14 && (await graphViewport(page)).zoom < 1; i++) await page.mouse.wheel(0, -500)
    await mergedNear; await sleep(400)
    const bRead = graphCalls().filter(call => call.args.bbox && call.args.libraryId === books[1].id).at(-1).args
    const worldCamera = await graphViewport(page)
    assert.ok(Math.abs(bRead.bbox.minX - (worldCamera.bbox.minX - shiftB)) < .01, 'merged bbox is converted into library-local coordinates')
    assert.equal(bRead.sessionId, undefined)
    assert.ok((await graphSnapshot(page)).length <= 3000)
    await shot(page, `graph-${viewport.width}-merged`)
    report.scenarios.push({ name: 'merged-viewport', viewport, shiftB, localBbox: bRead.bbox, aggregateCredentials: true, bounded: true })

    const bookIndex = viewport.width === 1440 ? 0 : 1, book = books[bookIndex], fixture = actionEntities[bookIndex]
    await librarySelect.selectOption(book.id)
    await sleep(500)
    let pinScene = await scene()
    const stableClusters = new Set(replies.filter(reply => reply.method === 'getGraph' && reply.ok && reply.args.libraryId === book.id).at(-1).value.nodes
      .filter(node => node.kind === 'cluster' && node.count === 64).map(node => node.id))
    const pinCluster = pinScene.nodes.find(node => stableClusters.has(node.id) && node.x > 30 && node.x < pinScene.box.width - 30 && node.y > 30 && node.y < pinScene.box.height - 30)
    assert.ok(pinCluster)
    await page.mouse.click(pinScene.box.x + pinCluster.x, pinScene.box.y + pinCluster.y, { button: 'right' })
    assert.equal((await graphSnapshot(page)).find(node => node.id === pinCluster.id)?.pinned, true)
    const pinDetail = await write('getGraph', () => page.mouse.click(pinScene.box.x + pinCluster.x, pinScene.box.y + pinCluster.y), args => args.clusterId === pinCluster.id)
    await page.waitForFunction(ids => document.querySelector('canvas.dshm-graph-canvas')?.__dshmGraphView?.snapshot().some(node => ids.includes(node.id)), pinDetail.nodes.map(node => node.id))
    pinScene = await scene()
    const pinNode = pinScene.nodes.find(node => node.id.startsWith('mem-ui-') && Number(node.id.slice(7)) >= 64
      && node.x > 30 && node.x < pinScene.box.width - 30 && node.y > 30 && node.y < pinScene.box.height - 30)
    assert.ok(pinNode)
    await page.mouse.click(pinScene.box.x + pinNode.x, pinScene.box.y + pinNode.y, { button: 'right' })
    assert.equal((await graphSnapshot(page)).find(node => node.id === pinNode.id)?.pinned, true)
    const pinScope = await canvas.evaluate(element => element.__dshmGraphView.diagnostics().localPhysics.positionScope)
    const cameraBeforeWrite = await graphViewport(page)
    const actionPanel = page.locator('.dshm-gs-actions')
    const entry = page.locator('.dshm-gs-topbar').getByRole('button', { name: '图谱处理', exact: true })
    assert.match(await entry.innerText(), /待检查/, 'the graph entry does not invent a count before an explicit candidate read')
    assert.equal(calls.filter(call => ['getAnchorCandidates', 'suggestEntityMerges'].includes(call.method)).length, 0, 'a collapsed graph entry cannot start full-body ngram work or a candidate scan')
    await entry.click()
    await actionPanel.waitFor()
    const pendingCard = actionPanel.locator('.dshm-gs-action-row').filter({ hasText: 'Review Traveler' }).first()
    await pendingCard.waitFor()
    const confirmationsBefore = calls.filter(call => call.method === 'confirmEntities').length
    await pendingCard.getByRole('button', { name: '确认', exact: true }).click()
    assert.equal(calls.filter(call => call.method === 'confirmEntities').length, confirmationsBefore)
    await write('confirmEntities', () => pendingCard.getByRole('button', { name: '确认执行？', exact: true }).click())
    assert.equal(graph.listEntities({ libraryId: book.id }).items.find(entity => entity.id === fixture.pending.id)?.status, 'confirmed')
    const mergeCard = actionPanel.locator('.dshm-gs-sec').filter({ hasText: 'Harbor Alic' }).first()
    await mergeCard.getByRole('button', { name: '合并', exact: true }).first().hover()
    const nameBox = await mergeCard.locator('.dshm-gs-merge-pair > span').first().boundingBox()
    const actionBox = await mergeCard.getByRole('button', { name: '合并', exact: true }).first().boundingBox()
    const pairBox = await mergeCard.locator('.dshm-gs-merge-pair').boundingBox()
    assert.ok(nameBox.width >= pairBox.width - 2, 'candidate names and direction occupy their own readable row')
    assert.ok(actionBox.y >= nameBox.y + nameBox.height - 1, 'candidate actions wrap below the names')
    await shot(page, `graph-${viewport.width}-candidates`)
    const rename = async name => {
      const response = await page.request.post(base.replace(/\/ui$/, '/renameEntity'), { data: {
        type: 'client-request', rpcId: 'browser-rename-' + Date.now(), method: 'renameEntity', payload: { libraryId: book.id, entityId: fixture.target.id, name },
      } })
      assert.equal((await response.json()).result.ok, true)
    }
    for (const [method, label, suffix] of [['setEntityMergeRejection', '不是同一实体', 'candidate-changed'], ['mergeEntities', '合并', 'merge-changed']]) {
      const oldPair = graph.suggestEntityMerges({ libraryId: book.id }).items[0]
      let queued, releaseQueued
      const queuedRequest = new Promise(resolve => { queued = resolve }), releaseDecision = new Promise(resolve => { releaseQueued = resolve })
      await page.route('**/dsh-memu-memory/' + method, async route => { queued(); await releaseDecision; await route.continue() }, { times: 1 })
      await mergeCard.getByRole('button', { name: label, exact: true }).click()
      const staleDecisionResponse = page.waitForResponse(response => response.url().endsWith('/' + method))
      await mergeCard.getByRole('button', { name: '确认执行？', exact: true }).click()
      await queuedRequest
      await rename('Harbor Alicia')
      releaseQueued()
      const staleDecision = (await (await staleDecisionResponse).json()).result
      assert.equal(staleDecision.ok, false)
      assert.equal(staleDecision.error.code, 'ENTITY_MERGE_CANDIDATE_CHANGED')
      const oldRequest = calls.filter(call => call.method === method).at(-1)
      assert.equal(oldRequest.args.reviewToken, oldPair.reviewToken)
      await page.waitForFunction(() => document.querySelector('.dshm-gs-action-result')?.textContent.includes('ENTITY_MERGE_CANDIDATE_CHANGED'))
      assert.equal(graph.suggestEntityMerges({ libraryId: book.id }).rejectedTotal, 0)
      assert.ok(graph.listEntities({ libraryId: book.id }).items.some(entity => entity.id === fixture.source.id))
      await actionPanel.locator('.dshm-gs-action-result').scrollIntoViewIfNeeded()
      await shot(page, `graph-${viewport.width}-${suffix}`)
      await rename('Harbor Alice')
      await write('suggestEntityMerges', () => actionPanel.getByRole('button', { name: '从头检查', exact: true }).click())
      await sleep(200)
    }
    const pendingBeforeReject = graph.suggestEntityMerges({ libraryId: book.id }).total
    const rejectionsBefore = calls.filter(call => call.method === 'setEntityMergeRejection').length
    await mergeCard.getByRole('button', { name: '不是同一实体', exact: true }).click()
    assert.equal(calls.filter(call => call.method === 'setEntityMergeRejection').length, rejectionsBefore)
    await write('setEntityMergeRejection', () => mergeCard.getByRole('button', { name: '确认执行？', exact: true }).click(), args => args.rejected === true && args.confirmed === true && args.libraryId === book.id)
    const excluded = actionPanel.locator('details').filter({ has: page.locator('summary', { hasText: /^已排除的相似候选/ }) })
    await page.waitForFunction(() => document.querySelector('.dshm-gs-topbar button[aria-label="图谱处理"] .dshm-gs-count')?.textContent === '0')
    assert.equal(graph.suggestEntityMerges({ libraryId: book.id }).total, pendingBeforeReject - 1)
    assert.equal(graph.suggestEntityMerges({ libraryId: book.id }).rejectedTotal, 1)
    await excluded.locator('summary').click()
    await excluded.getByRole('button', { name: '恢复候选', exact: true }).waitFor()
    await shot(page, `graph-${viewport.width}-excluded`)
    const proofPage = await context.newPage()
    proofPage.on('pageerror', error => report.pageErrors.push(String(error)))
    await proofPage.goto(base + '#/settings/graph')
    await proofPage.locator('#boot').waitFor({ state: 'hidden' })
    await proofPage.locator('.dshm-gs-topbar select[aria-label="当前记忆库"]').selectOption(book.id)
    await proofPage.locator('.dshm-gs-topbar').getByRole('button', { name: '图谱处理', exact: true }).click()
    await proofPage.locator('.dshm-gs-actions details').filter({ has: proofPage.locator('summary', { hasText: /^已排除的相似候选 1$/ }) }).waitFor()
    await proofPage.close()
    await excluded.getByRole('button', { name: '恢复候选', exact: true }).click()
    assert.equal(calls.filter(call => call.method === 'setEntityMergeRejection').length, rejectionsBefore + 1)
    await write('setEntityMergeRejection', () => excluded.getByRole('button', { name: '确认执行？', exact: true }).click(), args => args.rejected === false && args.confirmed === true && args.libraryId === book.id)
    await mergeCard.getByRole('button', { name: '不是同一实体', exact: true }).waitFor()
    assert.equal(graph.suggestEntityMerges({ libraryId: book.id }).total, pendingBeforeReject)
    assert.equal(graph.suggestEntityMerges({ libraryId: book.id }).rejectedTotal, 0)
    assert.ok(graph.listEntities({ libraryId: book.id }).items.some(entity => entity.id === fixture.source.id))
    await shot(page, `graph-${viewport.width}-candidate-restored`)
    report.scenarios.push({ name: 'graph-candidate-exclusion', viewport, twoClicks: true, persistedAcrossPageLoad: true,
      staleIdentityRejected: true, staleMergeIdentityRejected: true, restored: true, totalReloaded: true, entitiesRetained: true, sourceLibrary: book.id })
    const mergeButton = mergeCard.getByRole('button', { name: '合并', exact: true }).first()
    const beforeMerges = calls.filter(call => call.method === 'mergeEntities').length
    await mergeButton.click(); await sleep(80)
    assert.equal(calls.filter(call => call.method === 'mergeEntities').length, beforeMerges)
    const mergedWrite = page.waitForResponse(response => response.url().endsWith('/mergeEntities'))
    await mergeCard.getByRole('button', { name: '确认执行？', exact: true }).click()
    await mergedWrite
    await page.waitForFunction(() => document.querySelector('.dshm-gs-action-result')?.textContent.includes('Harbor'))
    assert.ok(!graph.listEntities({ libraryId: book.id }).items.some(entity => entity.id === fixture.source.id))
    assert.ok(state.loadPrivateIndex(book.id).entries[id(0)].content.includes('Synthetic browser verification memory.'))
    await shot(page, `graph-${viewport.width}-merge-receipt`)

    const linkDetails = actionPanel.locator('details').filter({ has: page.locator('summary', { hasText: /^建立关联$/ }) })
    await linkDetails.locator('summary').first().click()
    await actionPanel.getByLabel('来源记忆 ID', { exact: true }).fill(id(1))
    await actionPanel.getByLabel('目标记忆或实体 ID', { exact: true }).fill(id(2))
    await actionPanel.getByLabel('关系类型', { exact: true }).selectOption('event')
    await actionPanel.getByLabel('关联置信度', { exact: true }).fill('0.85')
    await actionPanel.getByLabel('关系依据（至少 8 字）', { exact: true }).fill('Browser verified relationship evidence')
    const beforeLinks = calls.filter(call => call.method === 'linkEntries').length
    await linkDetails.getByRole('button', { name: '建立关联', exact: true }).click()
    assert.equal(calls.filter(call => call.method === 'linkEntries').length, beforeLinks)
    let writeResponse = page.waitForResponse(response => response.url().endsWith('/linkEntries'))
    await linkDetails.getByRole('button', { name: '确认执行？', exact: true }).click()
    await writeResponse; await sleep(250)
    assert.ok(state.loadPrivateIndex(book.id).entries[id(1)].links.some(edge => edge.to === id(2) && edge.kind === 'event' && edge.confidence === .85))
    await shot(page, `graph-${viewport.width}-linked`)
    await actionPanel.getByLabel('来源记忆 ID', { exact: true }).fill(id(0))
    await actionPanel.getByLabel('目标记忆或实体 ID', { exact: true }).fill(fixture.target.id)
    await actionPanel.getByLabel('关系类型', { exact: true }).selectOption('person')
    await linkDetails.getByRole('button', { name: '移除关联', exact: true }).click()
    writeResponse = page.waitForResponse(response => response.url().endsWith('/unlinkEntry'))
    await linkDetails.getByRole('button', { name: '确认执行？', exact: true }).click()
    await writeResponse; await sleep(250)
    assert.ok(!state.loadPrivateIndex(book.id).entries[id(0)].links.some(edge => edge.to === fixture.target.id))
    await shot(page, `graph-${viewport.width}-unlinked`)
    const pinAfter = (await graphSnapshot(page)).find(node => node.id === pinNode.id)
    assert.equal(pinAfter?.pinned, true, 'writes retain an existing user pin')
    assert.equal(pinAfter.worldX, pinNode.worldX)
    assert.equal(pinAfter.worldY, pinNode.worldY)
    const cameraAfterWrite = await graphViewport(page)
    assert.deepEqual(cameraAfterWrite, cameraBeforeWrite, 'writes must not fit or move the camera')
    assert.equal(await canvas.evaluate(element => element.__dshmGraphView.diagnostics().localPhysics.positionScope), pinScope)
    assert.equal((await graphSnapshot(page)).some(node => node.id === pinCluster.id), false,
      'a cluster pin is absent from the detail snapshot, rather than reported as unpinned')
    await write('getGraph', () => page.locator('.dshm-gs-status').getByRole('button', { name: '总览', exact: true }).click(), args => !args.clusterId && !args.bbox)
    await page.waitForFunction(target => !document.querySelector('canvas.dshm-graph-canvas')?.__dshmGraphView?.snapshot().some(node => node.id === target), pinNode.id)
    await page.waitForFunction(target => document.querySelector('canvas.dshm-graph-canvas')?.__dshmGraphView?.snapshot().some(node => node.id === target), pinCluster.id)
    const clusterReturned = (await graphSnapshot(page)).find(node => node.id === pinCluster.id)
    assert.equal(clusterReturned.pinned, true, 'returning to overview restores the original cluster pin')
    assert.equal(clusterReturned.worldX, pinCluster.worldX)
    assert.equal(clusterReturned.worldY, pinCluster.worldY)
    if (!(await page.locator('.dshm-gs').getAttribute('class')).includes('is-collapsed')) await page.locator('.dshm-gs-topbar .dshm-gs-icon').click()
    const returnScene = await scene(), returnCluster = returnScene.nodes.find(node => node.id === pinCluster.id)
    assert.ok(returnCluster, 'the unchanged memory component remains reachable after management writes')
    await write('getGraph', () => page.mouse.click(returnScene.box.x + returnCluster.x, returnScene.box.y + returnCluster.y), args => args.clusterId === pinCluster.id)
    await page.waitForFunction(target => document.querySelector('canvas.dshm-graph-canvas')?.__dshmGraphView?.snapshot().some(node => node.id === target), pinNode.id)
    const pinReturned = (await graphSnapshot(page)).find(node => node.id === pinNode.id)
    assert.equal(pinReturned.pinned, true, 'returning to the actual node viewport restores the user pin')
    assert.equal(pinReturned.worldX, pinNode.worldX, 'returning restores the exact pinned world X')
    assert.equal(pinReturned.worldY, pinNode.worldY, 'returning restores the exact pinned world Y')
    assert.equal(await canvas.evaluate(element => element.__dshmGraphView.diagnostics().localPhysics.positionScope), pinScope)
    console.log('pin-roundtrip', JSON.stringify({ width: viewport.width, id: pinNode.id, positionScope: pinScope,
      before: pinNode, afterWrites: pinAfter, returned: pinReturned, cameraBeforeWrite, cameraAfterWrite,
      clusterBefore: pinCluster, clusterReturned }))
    await shot(page, `graph-${viewport.width}-pin-restored`)
    await write('getGraph', () => page.locator('.dshm-gs-status').getByRole('button', { name: '总览', exact: true }).click(), args => !args.clusterId && !args.bbox)
    await page.waitForFunction(target => !document.querySelector('canvas.dshm-graph-canvas')?.__dshmGraphView?.snapshot().some(node => node.id === target), pinNode.id)
    report.scenarios.push({ name: 'graph-management', viewport, candidateEntry: true, mergeTwoClicks: true, memoryRetained: true,
      confirmTwoClicks: true, linkPersisted: true, confidence: .85, autoEdgeRemoved: true, pinPreserved: true, cameraPreserved: true,
      pinViewportRoundtrip: { id: pinNode.id, positionScope: pinScope, before: pinNode, afterWrites: pinAfter, returned: pinReturned,
        clusterBefore: pinCluster, clusterReturned }, sourceLibrary: book.id })

    const collapseInspector = page.locator('.dshm-gs-topbar .dshm-gs-icon')
    if (!(await page.locator('.dshm-gs').getAttribute('class')).includes('is-collapsed')) await collapseInspector.click()
    let suppressionScene = await scene()
    const suppressionCluster = suppressionScene.nodes.find(node => node.x > 25 && node.x < suppressionScene.box.width - 25 && node.y > 25 && node.y < suppressionScene.box.height - 25)
    assert.ok(suppressionCluster)
    await write('getGraph', () => page.mouse.click(suppressionScene.box.x + suppressionCluster.x, suppressionScene.box.y + suppressionCluster.y), args => Boolean(args.clusterId))
    await sleep(300)
    suppressionScene = await scene()
    const suppressedNode = suppressionScene.nodes.find(node => node.id.startsWith('mem-ui-') && node.x > 25 && node.x < suppressionScene.box.width - 25 && node.y > 25 && node.y < suppressionScene.box.height - 25)
    assert.ok(suppressedNode)
    await page.mouse.click(suppressionScene.box.x + suppressedNode.x, suppressionScene.box.y + suppressedNode.y)
    await page.waitForFunction(expected => document.querySelector('.dshm-gs-inspector .dshm-gs-kv dd')?.textContent === expected, suppressedNode.id)
    await collapseInspector.click()
    const selectedId = page.locator('.dshm-gs-inspector .dshm-gs-kv dd').first()
    assert.equal(await selectedId.innerText(), suppressedNode.id, 'the actual selected node must match the intended suppression target')
    const suppressDetails = actionPanel.locator('details').filter({ has: page.locator('summary', { hasText: /排除自动召回/ }) })
    await suppressDetails.locator('summary').first().click()
    const suppressCalls = calls.filter(call => call.method === 'updateMemory').length
    await suppressDetails.getByRole('button', { name: '排除自动召回', exact: true }).click()
    assert.equal(calls.filter(call => call.method === 'updateMemory').length, suppressCalls)
    assert.equal(await selectedId.innerText(), suppressedNode.id, 'arming suppression must not select a different node')
    await write('updateMemory', () => suppressDetails.getByRole('button', { name: '确认执行？', exact: true }).click(),
      args => args.libraryId === book.id && args.id === suppressedNode.id && args.patch.status === 'suppressed')
    console.log('suppression-selection', JSON.stringify({ width: viewport.width, expectedId: suppressedNode.id,
      actualIdBeforeConfirm: suppressedNode.id, payload: calls.filter(call => call.method === 'updateMemory').at(-1).args }))
    assert.equal(state.loadPrivateIndex(book.id).entries[suppressedNode.id].status, 'suppressed')
    await shot(page, `graph-${viewport.width}-suppressed`)
    await page.goto(base + '#/settings/memories')
    await page.locator('.dshm-wall select[aria-label="当前记忆库"]').selectOption(book.id)
    await page.locator('.dshm-wall input[type="search"]').fill(suppressedNode.id)
    await page.locator('.dshm-wall button').filter({ hasText: /^已失效/ }).first().click()
    await page.locator('.dshm-wall-item').first().click()
    const drawer = page.locator('.dshm-drawer')
    await write('updateMemory', () => drawer.getByRole('button', { name: '恢复', exact: true }).click(), args => args.id === suppressedNode.id && args.patch.status === 'active')
    assert.equal(state.loadPrivateIndex(book.id).entries[suppressedNode.id].status, 'active')
    assert.ok(state.loadPrivateIndex(book.id).entries[suppressedNode.id].content.includes('Synthetic browser verification memory.'))
    await shot(page, `wall-${viewport.width}-restored`)
    report.scenarios.push({ name: 'graph-suppression', viewport, selectedIdVerifiedBeforeBothClicks: suppressedNode.id,
      exactWriteIdMatched: true, twoClicks: true, restoredFromWall: true, memoryRetained: true })

    await page.goto(base + '#/settings/graph')
    await page.locator('#boot').waitFor({ state: 'hidden' })
    await page.locator('.dshm-gs-topbar select[aria-label="当前记忆库"]').selectOption(book.id)
    await sleep(400)
    const searchInput = page.locator('.dshm-gs-search input'), graphSearchCalls = () => calls.filter(call => call.method === 'getGraph' && call.args.query)
    assert.equal(await searchInput.isVisible(), true, 'graph search remains available at desktop and 390px widths')
    const cameraBeforeSearch = await graphViewport(page)
    const hiddenId = id(bookIndex ? 340 : 900), hiddenTitle = state.loadPrivateIndex(book.id).entries[hiddenId].title
    assert.ok(!(await graphSnapshot(page)).some(node => node.id === hiddenId), 'the target starts inside an unexpanded cluster')
    const searchRead = await write('getGraph', () => searchInput.fill(hiddenTitle), args => args.query === hiddenTitle)
    assert.ok(searchRead.nodes.some(node => node.id === hiddenId))
    for (const key of ['bbox', 'zoom', 'clusterId']) assert.equal(graphSearchCalls().at(-1).args[key], undefined)
    await page.waitForFunction(target => document.querySelector('canvas.dshm-graph-canvas').__dshmGraphView.snapshot().some(node => node.id === target), hiddenId)
    await shot(page, `graph-${viewport.width}-search-hidden`)
    await write('getGraph', () => searchInput.fill(hiddenId), args => args.query === hiddenId)
    const edgeSearch = await write('getGraph', () => searchInput.fill('Browser graph recorded edge evidence'), args => args.query === 'Browser graph recorded edge evidence')
    assert.ok([id(41), id(42)].every(target => edgeSearch.nodes.some(node => node.id === target)))
    assert.ok(edgeSearch.edges.some(edge => edge.note === 'Browser graph recorded edge evidence'))
    await page.waitForFunction(() => document.querySelector('canvas.dshm-graph-canvas').__dshmGraphView.snapshot().length === 2)
    await shot(page, `graph-${viewport.width}-search-evidence`)
    let releaseOld, queuedOld
    const oldGate = new Promise(resolve => { releaseOld = resolve }), oldQueued = new Promise(resolve => { queuedOld = resolve })
    await page.route('**/dsh-memu-memory/getGraph', async route => {
      if (route.request().postDataJSON().payload.query !== 'Review Traveler') { await route.continue(); return }
      const response = await route.fetch(); queuedOld(); await oldGate; await route.fulfill({ response })
    }, { times: 1 })
    await searchInput.fill('Review Traveler'); await oldQueued
    const queryReadsBefore = graphSearchCalls().length
    await searchInput.fill(hiddenTitle)
    releaseOld(); await sleep(100)
    assert.equal(graphSearchCalls().length, queryReadsBefore, 'new raw input waits for debounce but cancels the old response immediately')
    assert.ok(!(await graphSnapshot(page)).some(node => node.id === fixture.pending.id), 'a stale search cannot paint during the next trailing window')
    await page.waitForFunction(target => document.querySelector('canvas.dshm-graph-canvas').__dshmGraphView.snapshot().some(node => node.id === target), hiddenId)
    await write('getGraph', () => searchInput.fill('needle-new'), args => args.query === 'needle-new')
    await page.waitForFunction(() => document.querySelector('canvas.dshm-graph-canvas').__dshmGraphView.snapshot().length === 0)
    await write('getGraph', () => searchInput.fill(''), args => !args.query)
    await page.waitForFunction(() => document.querySelector('.dshm-gs-status')?.textContent.includes('簇'))
    await sleep(100)
    const cameraAfterSearch = await graphViewport(page)
    assert.ok(Math.abs(cameraAfterSearch.zoom - cameraBeforeSearch.zoom) < .000001)
    for (const key of ['minX', 'minY', 'maxX', 'maxY']) assert.ok(Math.abs(cameraAfterSearch.bbox[key] - cameraBeforeSearch.bbox[key]) < .001, 'clear restores ' + key)
    await shot(page, `graph-${viewport.width}-search-cleared`)
    report.scenarios.push({ name: 'graph-server-search', viewport, hiddenTitle: true, rawId: true, edgeEvidenceEndpoints: true, bodyExcluded: true,
      staleDuringTrailingDropped: true, debounce: true, cameraRestored: true, unconstrainedByViewport: true })

    for (let i = 0; i < 102; i++) graph.createEntity({ libraryId: book.id,
      name: createHash('sha256').update('browser-cursor-' + viewport.width + '-' + i).digest('hex').slice(0, 28), kind: 'thing', status: 'confirmed' })
    const scanSource = graph.createEntity({ libraryId: book.id, name: 'Cursor Harbor Traveler', kind: 'org', status: 'confirmed' })
    graph.createEntity({ libraryId: book.id, name: 'Cursor Harbor Travelers', kind: 'org', status: 'confirmed' })
    assert.equal(graph.suggestEntityMerges({ libraryId: book.id }).items.length, 0, 'the synthetic first batch is a real zero-hit partial scan')
    await page.reload(); await page.locator('#boot').waitFor({ state: 'hidden' })
    await page.locator('.dshm-gs-topbar select[aria-label="当前记忆库"]').selectOption(book.id)
    await sleep(250)
    const scansBefore = calls.filter(call => call.method === 'suggestEntityMerges').length
    assert.match(await entry.innerText(), /待检查/)
    const firstScan = await write('suggestEntityMerges', () => entry.click())
    assert.equal(firstScan.total, null); assert.equal(firstScan.totalExact, false); assert.equal(firstScan.scanComplete, false)
    assert.equal(firstScan.items.length, 0); assert.ok(firstScan.batchComparisons <= 4096)
    await actionPanel.getByText('尚未检查完，可继续扫描下一批候选', { exact: true }).waitFor()
    assert.match(await entry.innerText(), /≥0/)
    await sleep(150)
    assert.equal(calls.filter(call => call.method === 'suggestEntityMerges').length, scansBefore + 1)
    await shot(page, `graph-${viewport.width}-scan-partial`)
    const anchorsBeforeNext = calls.filter(call => call.method === 'getAnchorCandidates').length
    const nextScan = await write('suggestEntityMerges', () => actionPanel.getByRole('button', { name: '继续扫描', exact: true }).click())
    assert.equal(calls.filter(call => call.method === 'suggestEntityMerges').at(-1).args.cursor, firstScan.nextCursor)
    assert.equal(nextScan.scanStart, firstScan.scannedPairs)
    assert.ok(nextScan.items.some(pair => pair.sourceId === scanSource.id || pair.targetId === scanSource.id))
    assert.equal(calls.filter(call => call.method === 'getAnchorCandidates').length, anchorsBeforeNext)
    const scanPair = actionPanel.locator('.dshm-gs-sec').filter({ hasText: 'Cursor Harbor Traveler' }).first()
    await scanPair.getByRole('button', { name: '不是同一实体', exact: true }).waitFor()
    await shot(page, `graph-${viewport.width}-scan-next`)
    await scanPair.getByRole('button', { name: '不是同一实体', exact: true }).click()
    await write('setEntityMergeRejection', () => scanPair.getByRole('button', { name: '确认执行？', exact: true }).click())
    await actionPanel.getByText('尚未检查完，可继续扫描下一批候选', { exact: true }).waitFor()
    assert.equal(calls.filter(call => call.method === 'suggestEntityMerges').at(-1).args.cursor, undefined)
    report.scenarios.push({ name: 'graph-bounded-scan', viewport, collapsedDefers: true, partialZeroUnknown: true,
      explicitContinuation: true, firstComparisons: firstScan.batchComparisons, secondScanStart: nextScan.scanStart,
      anchorReused: true, writeRestarts: true })

    await checkEngineSettings({ page, base, viewport, write })
    await page.goto(base + '#/settings/settings')
    await page.locator('#boot').waitFor({ state: 'hidden' })
    const budget = page.getByLabel('中途召回 token 上限', { exact: true })
    const savedBudget = viewport.width === 1440 ? 420 : 440
    writeResponse = page.waitForResponse(response => response.url().endsWith('/setSettings') && response.request().postDataJSON().payload.patch.midTurnTokens === savedBudget)
    await budget.fill(String(savedBudget))
    await writeResponse
    const turnLogMode = viewport.width === 1440 ? 'off' : 'on'
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/setSettings') && response.request().postDataJSON().payload.patch.consolidationTurnLog === turnLogMode),
      page.getByLabel('增量回合日志', { exact: true }).selectOption(turnLogMode),
    ])
    const numericSettings = { midTurnMinSteps: 5, midTurnMinUnits: 4, midTurnMinChars: 6400, midTurnMaxPerTurn: 3,
      midTurnCooldownMs: 62000, midTurnFullUnits: 7, midTurnFullChars: 16000 }
    const numericLabels = { midTurnMinSteps: '中途召回最少工具步数', midTurnMinUnits: '中途召回最少上下文单元', midTurnMinChars: '中途召回最少字符数',
      midTurnMaxPerTurn: '每回合最多中途召回次数', midTurnCooldownMs: '中途召回冷却（毫秒）', midTurnFullUnits: '完整补充召回单元阈值', midTurnFullChars: '完整补充召回字符阈值' }
    for (const [key, value] of Object.entries(numericSettings)) {
      const next = value + (viewport.width === 390 ? 1 : 0)
      await write('setSettings', () => page.getByLabel(numericLabels[key], { exact: true }).fill(String(next)), args => args.patch[key] === next)
      numericSettings[key] = next
    }
    await write('setSettings', () => page.getByRole('switch', { name: '长工具回合中途补充召回', exact: true }).click(), args => typeof args.patch.midTurnRecall === 'boolean')
    const toolLogMode = viewport.width === 1440 ? 'errors' : 'summary'
    await write('setSettings', () => page.getByLabel('回合日志工具明细', { exact: true }).selectOption(toolLogMode), args => args.patch.consolidationTurnLogTools === toolLogMode)
    const sessionDefault = viewport.width === 1440 ? 'auto' : 'global'
    await write('setSettings', () => page.getByLabel('不再询问时的新会话默认范围', { exact: true }).selectOption(sessionDefault), args => args.patch.newSessionDefault === sessionDefault)
    await page.reload(); await page.locator('#boot').waitFor({ state: 'hidden' })
    assert.equal(await budget.inputValue(), viewport.width === 1440 ? '420' : '440')
    assert.equal(await page.getByLabel('增量回合日志', { exact: true }).inputValue(), turnLogMode)
    assert.equal(state.getSettings().midTurnTokens, viewport.width === 1440 ? 420 : 440)
    for (const [key, value] of Object.entries(numericSettings)) {
      assert.equal(await page.getByLabel(numericLabels[key], { exact: true }).inputValue(), String(value))
      assert.equal(state.getSettings()[key], value)
    }
    assert.equal(await page.getByLabel('回合日志工具明细', { exact: true }).inputValue(), toolLogMode)
    assert.equal(await page.getByLabel('不再询问时的新会话默认范围', { exact: true }).inputValue(), sessionDefault)
    assert.equal(await page.locator('output').count(), 6)
    await budget.scrollIntoViewIfNeeded(); await shot(page, `settings-${viewport.width}-saved`)
    report.scenarios.push({ name: 'settings-parity', viewport, savedRPC: true, reloadReadback: true,
      keys: ['midTurnTokens', ...Object.keys(numericSettings), 'midTurnRecall', 'consolidationTurnLog', 'consolidationTurnLogTools', 'newSessionDefault'], readOnlyPolicies: 6 })
    await write('setSettings', () => page.getByLabel('检索相关度下限（相对最高分，0=不限）', { exact: true }).fill('0.42'), args => args.patch.relevanceThreshold === .42)
    await page.getByRole('button', { name: '恢复默认', exact: true }).click()
    await write('resetSettings', () => page.getByRole('button', { name: '确认恢复默认？', exact: true }).click())
    await page.reload(); await page.locator('#boot').waitFor({ state: 'hidden' })
    for (const key of ['midTurnRecall', 'midTurnTokens', ...Object.keys(numericSettings), 'relevanceThreshold']) assert.equal(state.getSettings()[key], state.DEFAULT_SETTINGS[key], key)
    assert.equal(await budget.inputValue(), String(state.DEFAULT_SETTINGS.midTurnTokens))
    for (const [key, label] of Object.entries(numericLabels)) assert.equal(await page.getByLabel(label, { exact: true }).inputValue(), String(state.DEFAULT_SETTINGS[key]))
    assert.equal(await page.getByLabel('检索相关度下限（相对最高分，0=不限）', { exact: true }).inputValue(), String(state.DEFAULT_SETTINGS.relevanceThreshold))
    report.scenarios.push({ name: 'settings-reset', viewport, confirmedRPC: true, midTurnNineKeysAndRelevanceReadback: true })

    await page.goto(base + '#/settings/libraries')
    await page.locator('#boot').waitFor({ state: 'hidden' })
    const sessionPanel = page.locator('.dshm-card').filter({ hasText: '指定会话的记忆设置' }).first()
    await sessionPanel.getByLabel('选择目标会话', { exact: true }).selectOption('browser-session-' + bookIndex)
    await sessionPanel.getByLabel('绑定到记忆库', { exact: true }).selectOption(books[1 - bookIndex].id)
    await write('setLibrary', () => sessionPanel.getByRole('button', { name: '确认绑定目标库', exact: true }).click())
    await sleep(150)
    assert.equal(state.getSessionBinding('browser-session-' + bookIndex).libraryId, books[1 - bookIndex].id)
    await sessionPanel.getByLabel('绑定到记忆库', { exact: true }).selectOption(book.id)
    await write('setLibrary', () => sessionPanel.getByRole('button', { name: '确认绑定目标库', exact: true }).click())
    for (const key of ['使用私有记忆', '使用全局记忆']) {
      assert.equal(await sessionPanel.getByText(key, { exact: true }).isVisible(), true)
      const toggle = sessionPanel.getByRole('switch', { name: key, exact: true })
      await write('setSessionScope', () => toggle.click())
      await page.waitForFunction(label => document.querySelector(`[role="switch"][aria-label="${label}"]`)?.getAttribute('aria-checked') === 'false', key)
      await write('setSessionScope', () => toggle.click())
    }
    await write('setDomain', () => sessionPanel.getByLabel('领域', { exact: true }).selectOption('coding'), args => args.sessionId === 'browser-session-' + bookIndex)
    await sleep(200)
    assert.equal(state.getSessionBinding('browser-session-' + bookIndex).domainOverride, 'coding')
    await sessionPanel.getByText('消息与角色作用域', { exact: true }).click()
    await sessionPanel.getByLabel('群组 / 频道 ID', { exact: true }).fill('browser-channel-' + viewport.width)
    await write('setMemoryContext', () => sessionPanel.getByRole('button', { name: '保存作用域', exact: true }).click())
    await sleep(200)
    assert.equal(state.getSessionBinding('browser-session-' + bookIndex).memoryContext.channelId, 'browser-channel-' + viewport.width)
    await sessionPanel.scrollIntoViewIfNeeded(); await shot(page, `session-${viewport.width}-saved`)
    report.scenarios.push({ name: 'session-parity', viewport, explicitTarget: true, rebindPersisted: true, scopeReadback: true, domainPersisted: true, contextPersisted: true })

    await page.goto(base + '#/settings/global')
    await page.locator('#boot').waitFor({ state: 'hidden' })
    const curation = page.locator('.dshm-card').filter({ hasText: '执行者仅提供 curator 的运行上下文' }).first()
    const executor = curation.getByLabel('执行者会话', { exact: true }), start = curation.getByRole('button', { name: /^开始提炼/ })
    await executor.locator('option[value="browser-session-1"]').waitFor({ state: 'attached' })
    assert.equal(await executor.inputValue(), '')
    const sources = curation.getByRole('checkbox')
    await sources.nth(0).check()
    assert.equal(await start.isDisabled(), true, 'selected source material does not implicitly choose an executor')
    await executor.selectOption('browser-session-1')
    assert.equal(await start.isEnabled(), true)
    assert.equal(await sources.nth(1).isChecked(), false, 'choosing an executor does not silently select it as source material')
    await curation.scrollIntoViewIfNeeded(); await shot(page, `curation-${viewport.width}-executor`)
    let releaseCuration, curationQueued
    const curationGate = new Promise(resolve => { releaseCuration = resolve }), queuedCuration = new Promise(resolve => { curationQueued = resolve })
    await page.route('**/dsh-memu-memory/generateGlobal', async route => {
      const response = await route.fetch(); curationQueued(); await curationGate; await route.fulfill({ response })
    }, { times: 1 })
    await start.click(); await queuedCuration
    await executor.selectOption('browser-session-0')
    await sources.nth(0).uncheck(); await sources.nth(1).check()
    const curationResponse = page.waitForResponse(response => response.url().endsWith('/generateGlobal'))
    releaseCuration(); await curationResponse; await sleep(100)
    assert.deepEqual(calls.filter(call => call.method === 'generateGlobal').at(-1).args, { sessionId: 'browser-session-1', sessionIds: ['browser-session-0'] })
    assert.equal(await executor.inputValue(), 'browser-session-0')
    assert.equal(await sources.nth(0).isChecked(), false); assert.equal(await sources.nth(1).isChecked(), true)
    await shot(page, `curation-${viewport.width}-late-result`)
    report.scenarios.push({ name: 'global-curation-executor', viewport, explicitLiveTarget: true, independentSourceSelection: true,
      capturedRPC: true, lateResultPreservesNewSelection: true, modelExecution: false })

    await page.goto(base + '#/settings/help')
    await page.locator('#boot').waitFor({ state: 'hidden' })
    const steps = page.locator('.dshm-help-steps button')
    assert.equal(await steps.count(), 7)
    for (let i = 0; i < 7; i++) {
      await steps.nth(i).click()
      await page.locator(`[data-help-action="helpStep${i + 1}"]`).waitFor()
      assert.match(await page.locator('.dshm-help-progress').innerText(), new RegExp(`${i + 1} / 7`))
      assert.equal(await page.locator('.dshm-help-lesson dd').count(), 2)
    }
    await page.locator('.dshm-help-lesson').scrollIntoViewIfNeeded(); await shot(page, `help-${viewport.width}-step7`)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    report.scenarios.push({ name: 'help', viewport, steps: 7, expectedAndTroubleshooting: true })

    await page.goto(base + '#/settings/diagnostics')
    await page.locator('#boot').waitFor({ state: 'hidden' })
    await page.locator('.dshm-diag-facts').waitFor()
    assert.match(await page.title(), /^诊断 · /)
    await page.waitForFunction(() => document.querySelectorAll('[data-diag-layer]').length === 7)
    assert.deepEqual((await page.locator('[data-diag-layer]').evaluateAll(items => items.map(item => item.dataset.diagLayer))).sort(), ['engine', 'host', 'plugin', 'rpc', 'state', 'vector', 'workers'])
    assert.match(await page.locator('.dshm-diag-facts dd').first().innerText(), /未知/)
    await page.getByRole('button', { name: '复制全部', exact: true }).click()
    await sleep(150)
    const copied = await page.evaluate(() => navigator.clipboard.readText())
    const copiedReport = JSON.parse(copied)
    assert.equal(copiedReport.redacted, true)
    assert.equal(copiedReport.runtime.host.version, null)
    assert.ok(!copied.includes(process.env.UI_BROWSER_API_KEY) && !copied.includes(privateMarker))
    const downloadEvent = page.waitForEvent('download')
    await page.getByRole('button', { name: '下载脱敏报告', exact: true }).click()
    const download = await downloadEvent, downloaded = path.join(output, `recovery-ui-browser-diagnostics-${viewport.width}.json`)
    await download.saveAs(downloaded)
    const downloadedText = fs.readFileSync(downloaded, 'utf8')
    assert.equal(JSON.parse(downloadedText).redacted, true)
    assert.ok(!downloadedText.includes(process.env.UI_BROWSER_API_KEY) && !downloadedText.includes(privateMarker))
    await page.locator('.dshm-diag-facts').scrollIntoViewIfNeeded(); await shot(page, `diagnostics-${viewport.width}-layers`)
    await page.locator('[data-diag-layer="workers"]').scrollIntoViewIfNeeded(); await shot(page, `diagnostics-${viewport.width}-layers-lower`)
    const fixtureRow = page.locator('.dshm-diag-code').filter({ hasText: /^RPC_BROWSER_FIXTURE$/ }).locator('../../..')
    await fixtureRow.waitFor()
    for (const details of await fixtureRow.locator('details').all()) if (await details.getAttribute('open') === null) await details.locator('summary').click()
    assert.match(await fixtureRow.innerText(), /ENOENT/)
    assert.match(await fixtureRow.innerText(), /operation/)
    assert.match(await fixtureRow.innerText(), /value withheld/)
    assert.match(await fixtureRow.innerText(), /重试策略/)
    assert.ok(!(await fixtureRow.innerText()).includes(privateMarker))
    await fixtureRow.scrollIntoViewIfNeeded(); await shot(page, `diagnostics-${viewport.width}-details`)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    report.scenarios.push({ name: 'diagnostics', viewport, titleCorrect: true, layers: 7, unknownHostVersion: true, copiedRedacted: true, downloadedRedacted: true, download: downloaded })
    await checkOrphanManagement({ page, base, viewport, calls, write })
    await context.close()
  }
  assert.deepEqual(report.pageErrors, [])
  report.completedAt = new Date().toISOString()
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report, null, 2))
} catch (error) {
  report.error = String(error?.stack || error)
  report.recentCalls = recentCalls.slice(-20)
  console.error(error)
  if (browser) for (const context of browser.contexts()) for (const page of context.pages()) {
    try { await shot(page, `failure-${Date.now()}`); console.error((await page.locator('body').innerText()).slice(0, 5000)) } catch {}
  }
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2))
  fs.writeFileSync(path.join(output, `recovery-ui-browser-failure-report-${Date.now()}.json`), JSON.stringify(report, null, 2))
  console.error('Browser evidence:', report.screenshots.join('\n'))
  process.exitCode = 1
} finally {
  await browser?.close()
  if (server) await new Promise(resolve => server.close(resolve))
  console.log('isolated-browser-closed', JSON.stringify({ pid: process.pid, browserClosed: true, serverClosed: true }))
  state.flushState()
  fs.rmSync(home, { recursive: true, force: true })
}
