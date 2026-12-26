import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { chromium } from 'playwright'
import { resolveBrowserLaunchOptions } from './browser-launch.mjs'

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
    index.entries[id(0)].links.push({ to: source.id, kind: 'person', source: 'manual' })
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

async function checkEngineSettings({ page, base, viewport, calls, write }) {
  const legacyEngine = path.join(home, 'engine', '0.9.0')
  const legacyUv = path.join(home, 'engine', 'runtime', 'uv')
  const liveVectorRuntime = path.join(home, 'downloads', 'runtime', 'g1', 'node_modules', 'onnxruntime-node')
  const memorySentinel = path.join(home, 'index', 'legacy-cleanup-sentinel.json')
  fs.mkdirSync(path.join(legacyEngine, 'venv'), { recursive: true })
  fs.writeFileSync(path.join(legacyEngine, 'venv', 'python.exe'), 'legacy')
  fs.mkdirSync(legacyUv, { recursive: true })
  fs.writeFileSync(path.join(legacyUv, 'uv.exe'), 'legacy')
  fs.mkdirSync(liveVectorRuntime, { recursive: true })
  fs.writeFileSync(path.join(liveVectorRuntime, 'package.json'), '{}')
  fs.mkdirSync(path.dirname(memorySentinel), { recursive: true })
  fs.writeFileSync(memorySentinel, '{}')

  await page.goto(base + '#/settings/engine')
  await page.locator('#boot').waitFor({ state: 'hidden' })
  const legacyModal = () => page.locator('[role="dialog"].dshm-legacy-runtime-modal')
  const legacyEntry = () => page.locator('.dshm-settings-note[role="status"]')
    .filter({ hasText: '检测到旧版 uv / MemU 运行时文件' })
  await legacyEntry().waitFor()
  assert.equal(await legacyModal().count(), 0, 'WebUI does not auto-popup; main shell owns the automatic prompt')
  await legacyEntry().getByRole('button', { name: '查看/清理旧版运行时', exact: true }).click()
  await legacyModal().waitFor()
  const cleanupCalls = () => calls.filter(call => call.method === 'removeLegacyRuntime')
  const beforeKeep = cleanupCalls().length
  await shot(page, `downloads-${viewport.width}-legacy-detected`)
  await legacyModal().getByRole('button', { name: '保留', exact: true }).click()
  await legacyModal().waitFor({ state: 'detached' })
  await legacyEntry().waitFor()
  assert.equal(fs.existsSync(legacyEngine), true, 'Keep leaves the old engine directory intact')
  assert.equal(fs.existsSync(legacyUv), true, 'Keep leaves the old uv runtime intact')
  assert.equal(cleanupCalls().length, beforeKeep, 'Keep never calls a removal endpoint')

  await legacyEntry().getByRole('button', { name: '查看/清理旧版运行时', exact: true }).click()
  await legacyModal().waitFor()
  await legacyModal().getByRole('button', { name: '删除', exact: true }).click()
  await legacyModal().getByRole('button', { name: '再次确认删除这些旧文件', exact: true }).waitFor()
  assert.equal(fs.existsSync(legacyEngine), true, 'the first Delete click only previews candidates')
  assert.equal(fs.existsSync(legacyUv), true, 'the first Delete click does not remove uv')
  const previewCall = cleanupCalls().at(-1)
  assert.equal(previewCall.args.confirmed, undefined)
  assert.deepEqual(Object.keys(previewCall.args), [])
  await shot(page, `downloads-${viewport.width}-legacy-confirm`)
  let confirmationToken = ''
  const removed = await write('removeLegacyRuntime', () => legacyModal().getByRole('button', { name: '再次确认删除这些旧文件', exact: true }).click(),
    args => {
      confirmationToken = args.token
      return args.confirmed === true && typeof args.token === 'string' && args.token.length > 0
    })
  assert.ok(confirmationToken, 'the second click carries the single-use preview token')
  assert.equal(removed.ok, true)
  await legacyModal().waitFor({ state: 'detached' })
  assert.equal(fs.existsSync(legacyEngine), false)
  assert.equal(fs.existsSync(legacyUv), false)
  assert.equal(fs.existsSync(path.join(liveVectorRuntime, 'package.json')), true, 'cleanup never touches the active vector runtime')
  assert.equal(fs.existsSync(memorySentinel), true, 'cleanup never touches memory files')
  report.scenarios.push({ name: 'legacy-runtime-cleanup', viewport, modalShown: true, keepLeavesFiles: true,
    reopenAfterKeep: true, firstConfirmOnlyPreviews: true, secondConfirmDeletes: true,
    activeVectorRuntimePreserved: true, memoryPreserved: true })

  assert.equal(await page.getByLabel('MemU 存储模式', { exact: true }).count(), 0,
    'the legacy storage mode remains migration-only and is not presented as a live control')
  assert.match(await page.locator('body').innerText(), /内置 node:sqlite \+ FTS5 引擎/,
    'the engine page identifies the active built-in runtime')
  assert.equal(await page.getByRole('switch', { name: '允许镜像提供最新版本', exact: true }).count(), 0)
  assert.equal(await page.getByRole('switch', { name: '自动安装引擎', exact: true }).count(), 0)
  await shot(page, `downloads-${viewport.width}-default`)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  await shot(page, `downloads-${viewport.width}-ready`)

  await page.goto(base + '#/settings/settings')
  await page.locator('#boot').waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: '恢复默认', exact: true }).waitFor()
  assert.equal(await page.getByLabel('MemU 存储模式', { exact: true }).count(), 0, 'engine controls do not remain on memory settings')
  assert.equal(await page.getByRole('switch', { name: '自动安装引擎', exact: true }).count(), 0)
  report.scenarios.push({ name: 'engine-settings', viewport, enginePageOnly: true,
    builtInEngineVisible: true, retiredStorageModeHidden: true, noOverflow: true })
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
  browser = await chromium.launch(resolveBrowserLaunchOptions({ channelEnv: 'UI_BROWSER_CHANNEL', defaultWindowsChannel: 'msedge' }))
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
      const countReports = () => calls.filter(row => row.method === 'getDiagnosticReport').length
      assert.equal(countReports(), 1, 'the page generates the initial report once')
      await write('getDiagnosticReport', () => page.getByRole('button', { name: '重新检查', exact: true }).first().click())
      assert.equal(countReports(), 2, 'one manual recheck generates one new report')
      await page.getByPlaceholder('搜索 code / message').fill('RPC_BROWSER_FIXTURE')
      await page.getByRole('button', { name: '重新检查', exact: true }).last().click()
      await sleep(400)
      assert.equal(countReports(), 2, 'filtering the event list does not regenerate the report')
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw new Error('denied') } } })
        document.execCommand = () => { throw new Error('denied') }
      })
      await page.getByRole('button', { name: '复制全部', exact: true }).click()
      await fallback.waitFor()
      assert.equal(await page.locator('body > textarea').count(), 0)
      await page.goto(base + '#/settings/help')
      await page.getByRole('button', { name: '复制诊断信息', exact: true }).click()
      await fallback.waitFor()
      assert.equal(JSON.parse(await fallback.inputValue()).redacted, true)
      assert.equal(await page.locator('body > textarea').count(), 0)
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
      await checkEngineSettings({ page, base, viewport, calls, write })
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
    const wall = page.locator('.dshm-wall')
    const wallButton = name => wall.getByRole('button', { name, exact: true })
    const fixtureBook = books[0].id
    const wallEntry = n => state.loadPrivateIndex(fixtureBook).entries[id(n)]
    const wallCard = n => wall.locator('.dshm-wall-item').filter({ hasText: wallEntry(n).title })
    const bulkStatus = async (n, label, status) => {
      await wallCard(n).click()
      await write('updateMemory', () => wallButton(label + ' (1)').click(),
        args => args.libraryId === fixtureBook && args.id === id(n) && args.patch.status === status)
      assert.equal(wallEntry(n).status, status)
    }
    await wallButton('多选').click()
    await bulkStatus(8, '归档', 'archived')
    await wall.getByRole('tab', { name: /^已归档/ }).click()
    await bulkStatus(8, '恢复', 'active')
    const archived = viewport.width === 1440 ? 19 : 59
    await wallCard(archived).click()
    const deletes = () => calls.filter(call => call.method === 'deleteMemory').length
    const priorDeletes = deletes()
    await wallButton('删除 (1)').click()
    await wallButton('确认删除 (1)').waitFor()
    await wallCard(archived + 20).click()
    await wallCard(archived).click()
    await wallButton('删除 (1)').click()
    assert.equal(deletes(), priorDeletes, 'switching targets cancels the previous confirmation')
    await write('deleteMemory', () => wallButton('确认删除 (1)').click(),
      args => args.id === id(archived + 20) && args.libraryId === fixtureBook && args.confirmed)
    assert.equal(wallEntry(archived).status, 'archived')
    assert.equal(wallEntry(archived + 20), undefined)
    report.scenarios.push({ name: 'wall-bulk', viewport, archived: true, restored: true, switchedTargetReconfirmed: true })
    if (wallOnly) {
      await page.unrouteAll({ behavior: 'wait' })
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
    // The current canvas loads classic pages once. Zoom, pan and selection
    // are local. The dedicated graph and review suites exercise the two views.
    const initial = await scene()
    const firstGraph = replies.findLast(row => row.method === 'getGraph' && row.ok)
    assert.equal(firstGraph.value.mode, 'classic')
    assert.equal(initial.nodes.length, firstGraph.value.nodes.length)
    const center = initial.nodes.find(node => node.x > 25 && node.x < initial.box.width - 25 && node.y > 25 && node.y < initial.box.height - 25)
    assert.ok(center)
    await page.mouse.move(initial.box.x + center.x, initial.box.y + center.y)
    await page.mouse.wheel(0, -500)
    await page.waitForFunction(z => document.querySelector('canvas.dshm-graph-canvas').__dshmGraphView.viewport().zoom > z, initial.viewport.zoom)
    await page.mouse.move(initial.box.x + 8, initial.box.y + 8)
    await page.mouse.down()
    await page.mouse.move(initial.box.x + 80, initial.box.y + 55, { steps: 10 })
    await page.mouse.up()
    await sleep(400)
    assert.equal(graphCalls().length, initialGraphCalls, 'the classic canvas never re-reads on pan or zoom')
    assert.equal((await graphSnapshot(page)).length, initial.nodes.length)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    await shot(page, `graph-${viewport.width}-viewport`)
    const librarySelect = page.locator('.dshm-gs-topbar select[aria-label="当前记忆库"]')
    await librarySelect.selectOption('__global__')
    await page.waitForFunction(() => {
      const nodes = document.querySelector('canvas.dshm-graph-canvas')?.__dshmGraphView?.snapshot() || []
      return new Set(nodes.map(node => { try { return JSON.parse(node.id)[0] } catch { return '' } })).size === 2
    })
    const combined = await graphSnapshot(page)
    assert.equal(new Set(combined.map(row => row.id)).size, combined.length, 'equal raw IDs are distinct across libraries')
    assert.ok(graphCalls().slice(initialGraphCalls).every(call => !call.args.sessionId && !call.args.bbox))
    await shot(page, `graph-${viewport.width}-merged`)
    report.scenarios.push({ name: 'classic-graph', viewport, localPanZoom: true, combinedNodes: combined.length })
    const bookIndex = viewport.width === 1440 ? 0 : 1, book = books[bookIndex], fixture = actionEntities[bookIndex]
    await librarySelect.selectOption(book.id)
    await page.waitForFunction(() => document.querySelector('canvas.dshm-graph-canvas')?.__dshmGraphView?.snapshot().some(n => n.id.startsWith('mem-ui-')))
    await sleep(400)
    const searchInput = page.locator('.dshm-gs-search input'), graphSearchCalls = () => calls.filter(call => call.method === 'getGraph' && call.args.query)
    assert.equal(await searchInput.isVisible(), true, 'graph search remains available at desktop and 390px widths')
    const cameraBeforeSearch = await graphViewport(page)
    const hiddenId = id(bookIndex ? 340 : 900), hiddenTitle = state.loadPrivateIndex(book.id).entries[hiddenId].title
    const beforeSearchCount = (await graphSnapshot(page)).length
    assert.ok(beforeSearchCount > 2)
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
    await page.waitForFunction(count => document.querySelector('canvas.dshm-graph-canvas').__dshmGraphView.snapshot().length === count, beforeSearchCount)
    await sleep(100)
    const cameraAfterSearch = await graphViewport(page)
    assert.ok(Math.abs(cameraAfterSearch.zoom - cameraBeforeSearch.zoom) < .000001)
    for (const key of ['minX', 'minY', 'maxX', 'maxY']) assert.ok(Math.abs(cameraAfterSearch.bbox[key] - cameraBeforeSearch.bbox[key]) < .001, 'clear restores ' + key)
    await shot(page, `graph-${viewport.width}-search-cleared`)
    report.scenarios.push({ name: 'graph-server-search', viewport, titleSearch: true, rawId: true, edgeEvidenceEndpoints: true, bodyExcluded: true,
      staleDuringTrailingDropped: true, debounce: true, cameraRestored: true, unconstrainedByViewport: true })

    // The inspector no longer owns review controls. Exercise the current
    // workspace and use the RPC directly for revisions and paged scans.
    const graphRpc = async (method, args, failure = null) => {
      const result = (await (await page.request.post(base.replace(/\/ui$/, '/' + method), { data: {
        type: 'client-request', rpcId: 'browser-' + Date.now(), method, payload: { libraryId: book.id, ...args },
      } })).json()).result
      if (failure) assert.equal(result.error?.code, failure)
      else assert.equal(result.ok, true, JSON.stringify(result.error))
      return result.value
    }
    const originalPair = (await graphRpc('suggestEntityMerges', {})).items[0]
    assert.ok(originalPair?.reviewToken)
    const { sourceId, targetId, reviewToken } = originalPair
    await graphRpc('renameEntity', { entityId: fixture.target.id, name: 'Harbor Alicia' })
    for (const method of ['setEntityMergeRejection', 'mergeEntities']) {
      await graphRpc(method, { targetId, reviewToken, confirmed: true, ...(method === 'setEntityMergeRejection' ? { sourceId, rejected: true } : { sourceIds: [sourceId] }) }, 'ENTITY_MERGE_CANDIDATE_CHANGED')
    }
    assert.equal(graph.suggestEntityMerges({ libraryId: book.id }).rejectedTotal, 0)
    assert.ok(graph.listEntities({ libraryId: book.id }).items.some(entity => entity.id === sourceId))
    await graphRpc('renameEntity', { entityId: fixture.target.id, name: 'Harbor Alice' })
    const entry = page.locator('.dshm-gs-topbar').getByRole('button', { name: '待审管理', exact: true })
    await entry.click()
    const review = page.locator('.dshm-review-workspace')
    await review.getByLabel('处理记忆库', { exact: true }).selectOption(book.id)
    await review.getByRole('tab', { name: /合并核对/ }).click()
    await review.locator('.dshm-review-row input[type=checkbox]').first().check()
    const beforeMerge = calls.filter(row => row.method === 'mergeEntities').length
    await review.getByRole('button', { name: '合并选中', exact: true }).click()
    assert.equal(calls.filter(row => row.method === 'mergeEntities').length, beforeMerge)
    await write('mergeEntities', () => review.getByRole('button', { name: '确认执行？', exact: true }).click(), args => args.libraryId === book.id && !!args.reviewToken)
    assert.equal(graph.suggestEntityMerges({ libraryId: book.id }).items.length, 0)
    await graphRpc('linkEntries', { fromId: id(1), toId: id(2), kind: 'event', confidence: .85, note: 'Browser verified relationship evidence', confirmed: true })
    assert.ok(state.loadPrivateIndex(book.id).entries[id(1)].links.some(edge => edge.to === id(2) && edge.kind === 'event' && edge.confidence === .85))
    await graphRpc('unlinkEntry', { fromId: id(1), toId: id(2), kind: 'event', confirmed: true })
    assert.ok(!state.loadPrivateIndex(book.id).entries[id(1)].links.some(edge => edge.to === id(2) && edge.kind === 'event'))
    await graphRpc('updateMemory', { id: id(3), patch: { status: 'suppressed' } })
    assert.equal(state.loadPrivateIndex(book.id).entries[id(3)].status, 'suppressed')
    await page.goto(base + '#/settings/memories')
    await page.locator('.dshm-wall select[aria-label="当前记忆库"]').selectOption(book.id)
    await page.locator('.dshm-wall input[type="search"]').fill(id(3))
    await page.locator('.dshm-wall button').filter({ hasText: /^已失效/ }).first().click()
    await page.locator('.dshm-wall-item').first().click()
    await write('updateMemory', () => page.locator('.dshm-drawer').getByRole('button', { name: '恢复', exact: true }).click(), args => args.id === id(3) && args.patch.status === 'active')
    assert.equal(state.loadPrivateIndex(book.id).entries[id(3)].status, 'active')
    report.scenarios.push({ name: 'graph-management', viewport, staleCandidateRejected: true, mergeTwoClicks: true, linkRpc: true, restoredFromWall: true })
    const scanEntities = Array.from({ length: 102 }, (_, i) => graph.createEntity({ libraryId: book.id,
      name: createHash('sha256').update('browser-cursor-' + viewport.width + '-' + i).digest('hex').slice(0, 28), kind: 'thing', status: 'confirmed' }))
    const scanSource = graph.createEntity({ libraryId: book.id, name: 'Cursor Harbor Traveler', kind: 'org', status: 'confirmed' })
    const scanTarget = graph.createEntity({ libraryId: book.id, name: 'Cursor Harbor Travelers', kind: 'org', status: 'confirmed' })
    state.updatePrivateIndex(book.id, index => {
      for (const node of [...scanEntities, scanSource, scanTarget]) index.entries[id(4)].links.push({ to: node.id, kind: 'relation' })
    })
    const firstScan = await graphRpc('suggestEntityMerges', {})
    assert.equal(firstScan.total, null)
    assert.equal(firstScan.scanComplete, false)
    assert.equal(firstScan.items.length, 0)
    assert.ok(firstScan.batchComparisons <= 4096 && firstScan.nextCursor)
    const nextScan = await graphRpc('suggestEntityMerges', { cursor: firstScan.nextCursor })
    assert.ok(nextScan.items.some(pair => pair.sourceId === scanSource.id || pair.targetId === scanSource.id))
    report.scenarios.push({ name: 'graph-bounded-scan-rpc', viewport, partialZeroUnknown: true, explicitContinuation: true })

    await checkEngineSettings({ page, base, viewport, calls, write })
    await page.goto(base + '#/settings/settings')
    await page.locator('#boot').waitFor({ state: 'hidden' })
    assert.equal(await page.locator('details.dshm-settings-advanced').count(), 0)
    const budget = page.getByLabel('中途召回 token 上限', { exact: true })
    const savedBudget = viewport.width === 1440 ? 420 : 440
    const writeResponse = page.waitForResponse(response => response.url().endsWith('/setSettings') && response.request().postDataJSON().payload.patch.midTurnTokens === savedBudget)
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
    await openAdvanced()
    assert.equal(await budget.inputValue(), viewport.width === 1440 ? '420' : '440')
    assert.equal(await page.getByLabel('增量回合日志', { exact: true }).inputValue(), turnLogMode)
    assert.equal(state.getSettings().midTurnTokens, viewport.width === 1440 ? 420 : 440)
    for (const [key, value] of Object.entries(numericSettings)) {
      assert.equal(await page.getByLabel(numericLabels[key], { exact: true }).inputValue(), String(value))
      assert.equal(state.getSettings()[key], value)
    }
    assert.equal(await page.getByLabel('回合日志工具明细', { exact: true }).inputValue(), toolLogMode)
    assert.equal(await page.getByLabel('不再询问时的新会话默认范围', { exact: true }).inputValue(), sessionDefault)
    assert.equal(await page.locator('output').count(), 2)
    const frequency = page.locator('section.dshm-card').filter({ has: page.getByRole('heading', { name: '自动整理频率', exact: true }) })
    assert.equal(await frequency.getByRole('spinbutton').count(), 4)
    await budget.scrollIntoViewIfNeeded(); await shot(page, `settings-${viewport.width}-saved`)
    report.scenarios.push({ name: 'settings-parity', viewport, savedRPC: true, reloadReadback: true,
      keys: ['midTurnTokens', ...Object.keys(numericSettings), 'midTurnRecall', 'consolidationTurnLog', 'consolidationTurnLogTools', 'newSessionDefault'], readOnlyPolicies: 2, editableTimings: 4 })
    await write('setSettings', () => page.getByLabel('检索相关度下限（相对最高分，0=不限）', { exact: true }).fill('0.42'), args => args.patch.relevanceThreshold === .42)
    await page.getByRole('button', { name: '恢复默认', exact: true }).click()
    await write('resetSettings', () => page.getByRole('button', { name: '确认恢复默认？', exact: true }).click())
    await page.reload(); await page.locator('#boot').waitFor({ state: 'hidden' })
    await openAdvanced()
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
    await page.unrouteAll({ behavior: 'wait' })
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
