import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright'

// Real RPC and shipped browser bundle, using only a disposable synthetic library.
// Run: node --import ./tests/loader-register.mjs scripts/check-classic-graph-browser.mjs
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-classic-graph-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
process.env.MEMU_CONFIG = path.join(home, 'config.env')
const state = await import('../lib/state.js')
const graph = await import('../lib/graph.js')
const { registerRpc } = await import('../lib/rpc.js')
state.updateSettings({ autoInstallEngine: false, sleepConsolidation: false, memoryMode: 'local' })
const book = state.createLibrary({ name: 'Classic ring fixture', cwd: home })
const id = i => 'mem-classic-' + String(i).padStart(6, '0')
const entries = {}, roots = []
let start = 0, edgeCount = 0
for (const count of [1000, 600, 500, 400, 300, 250, 200, 150]) {
  roots.push(start)
  for (let local = 0; local < count; local++) {
    const index = start + local
    const links = local ? [{ to: id(start + Math.floor((local - 1) / 5)), kind: 'relation', source: 'manual' }] : []
    edgeCount += links.length
    entries[id(index)] = { title: 'Fixture memory ' + String(index).padStart(6, '0'), content: 'Synthetic graph verification.',
      status: 'active', visibility: 'shared', domain: 'rp', layer: 'long_term', source: 'user_said', strength: .7, links }
  }
  start += count
}
for (let i = 0; i < 5; i++) {
  const entity = graph.createEntity({ libraryId: book.id, name: 'Fixture person ' + i, status: 'confirmed' })
  entries[id(roots[i])].links.push({ to: entity.id, kind: 'person', source: 'auto', confidence: .9 })
  edgeCount++
}
state.savePrivateIndex(book.id, { version: 1, entries })
const otherBooks = Array.from({ length: 9 }, (_, n) => {
  const library = state.createLibrary({ name: 'Other library ' + n, cwd: path.join(home, 'other-' + n) })
  const rows = {}
  for (let i = 0; i < 205; i++) rows[id(i)] = { title: 'Other memory ' + i, content: 'Isolated multi-library fixture.',
    status: 'active', domain: 'rp', layer: 'long_term', visibility: 'shared', strength: .7,
    links: i ? [{ to: id(i - 1), kind: 'relation', source: 'manual' }] : [] }
  state.savePrivateIndex(library.id, { entries: rows })
  return library
})
state.flushState()
let handler, server, browser
registerRpc({ get: () => undefined, logger: console,
  inject: (_dependencies, callback) => callback({ effect: fn => fn(), logger: console,
    connection: { requestRejection: req => req.headers.origin && req.headers.origin !== `http://${req.headers.host}` ? 403 : undefined,
      authorizeLibrary: async (_req, target) => !target.libraryId || [book, ...otherBooks].some(library => library.id === target.libraryId) },
    webServer: { register: route => { if (route.path === '/dsh-memu-memory') handler = route.handler; return () => {} } } }) })
assert.equal(typeof handler, 'function')
const output = path.resolve('logs'), report = { scenarios: [], screenshots: [], errors: [] }
fs.mkdirSync(output, { recursive: true })
const snapshot = page => page.locator('canvas.dshm-graph-canvas').evaluate(canvas => canvas.__dshmGraphView.snapshot())
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
async function capture(page, name) {
  const file = path.join(output, `classic-graph-${name}.png`)
  await page.screenshot({ path: file })
  report.screenshots.push(file)
}
async function framed(page) {
  return page.locator('canvas.dshm-graph-canvas').evaluate(canvas => {
    const rect = canvas.getBoundingClientRect(), nodes = canvas.__dshmGraphView.snapshot()
    return nodes.every(node => node.x - node.r >= 0 && node.x + node.r <= rect.width
      && node.y - node.r >= 0 && node.y + node.r <= rect.height)
  })
}
try {
  server = http.createServer((req, res) => { void handler(req, res).catch(error => {
    report.errors.push(String(error)); if (!res.headersSent) res.writeHead(500); res.end('fixture failure')
  }) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/dsh-memu-memory/ui?libraryId=${encodeURIComponent(book.id)}`
  browser = await chromium.launch({ headless: true, channel: process.env.UI_BROWSER_CHANNEL || 'msedge' })
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    const context = await browser.newContext({ viewport, locale: 'zh-CN', reducedMotion: 'reduce' })
    await context.addInitScript(() => {
      for (const name of ['clearRect', 'arc', 'roundRect']) {
        const original = CanvasRenderingContext2D.prototype[name]
        if (!original) continue
        CanvasRenderingContext2D.prototype[name] = function (...args) {
          if (this.canvas.classList.contains('dshm-graph-canvas')) {
            if (name === 'clearRect') this.canvas.__classicShapes = { circles: 0, squares: 0 }
            else if (this.canvas.__classicShapes) this.canvas.__classicShapes[name === 'arc' ? 'circles' : 'squares']++
          }
          return original.apply(this, args)
        }
      }
    })
    const page = await context.newPage(), calls = [], replies = []
    page.setDefaultTimeout(20000)
    page.on('pageerror', error => report.errors.push(String(error)))
    await page.route('**/dsh-memu-memory/getGraph', async route => {
      const args = route.request().postDataJSON().payload
      calls.push(args)
      const response = await route.fetch(), body = await response.json()
      replies.push({ args, result: body.result })
      await route.fulfill({ response, json: body })
    })
    await page.goto(base + '#/settings/graph')
    await page.locator('#boot').waitFor({ state: 'hidden' })
    await page.waitForFunction(() => document.querySelector('canvas.dshm-graph-canvas')?.__dshmGraphView?.snapshot().length === 3405)
    await pause(350)
    assert.deepEqual(calls.map(args => args.offset), [0, 3000])
    assert.ok(calls.every(args => args.layout === 'classic' && args.libraryId === book.id))
    assert.ok(replies.every(reply => reply.result.ok && reply.result.value.mode === 'classic'))
    assert.equal(replies.reduce((sum, reply) => sum + reply.result.value.edges.length, 0), edgeCount)
    const original = await snapshot(page)
    const fittedZoom = await page.locator('canvas.dshm-graph-canvas').evaluate(canvas => canvas.__dshmGraphView.viewport().zoom)
    assert.equal(new Set(original.map(node => node.id)).size, 3405)
    assert.ok(new Set(original.map(node => node.worldX)).size > 1000, 'flower positions cannot form a rectangular grid')
    assert.equal(await framed(page), true, 'fit must include the complete graph')
    await capture(page, `${viewport.width}-fit`)
    const beforeZoom = calls.length
    await page.locator('canvas.dshm-graph-canvas').evaluate(canvas => canvas.__dshmGraphView.zoom(1e-9))
    await pause(450)
    assert.equal(calls.length, beforeZoom, 'minimum zoom cannot replace the complete graph with a viewport page')
    assert.equal(await framed(page), true)
    const painted = await page.locator('canvas.dshm-graph-canvas').evaluate(canvas => {
      const bytes = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
      let colored = 0
      for (let i = 0; i < bytes.length; i += 4) if (bytes[i + 3] && Math.max(bytes[i], bytes[i + 1], bytes[i + 2]) - Math.min(bytes[i], bytes[i + 1], bytes[i + 2]) > 30) colored++
      return { ...canvas.__classicShapes, colored, zoom: canvas.__dshmGraphView.viewport().zoom,
        diagnostics: canvas.__dshmGraphView.diagnostics() }
    })
    assert.equal(painted.circles, 3405); assert.equal(painted.squares, 0); assert.ok(painted.colored > 100)
    assert.equal(painted.diagnostics.workerPending, false)
    assert.equal(painted.diagnostics.workerUsed, false)
    assert.deepEqual((await snapshot(page)).map(node => [node.worldX, node.worldY]), original.map(node => [node.worldX, node.worldY]))
    await capture(page, `${viewport.width}-minimum`)
    const camera = await page.locator('canvas.dshm-graph-canvas').evaluate(canvas => canvas.__dshmGraphView.viewport())
    const search = page.locator('.dshm-gs-topbar input[aria-label="搜索节点 / 证据…"]')
    await search.fill('Fixture memory 003399')
    await page.waitForFunction(() => document.querySelector('canvas.dshm-graph-canvas')?.__dshmGraphView.snapshot().length === 1)
    assert.equal((await snapshot(page))[0].id, id(3399))
    await search.fill('')
    await page.waitForFunction(() => document.querySelector('canvas.dshm-graph-canvas')?.__dshmGraphView.snapshot().length === 3405)
    assert.deepEqual(await page.locator('canvas.dshm-graph-canvas').evaluate(canvas => canvas.__dshmGraphView.viewport()), camera,
      'clearing search must restore the actual minimum-zoom camera')
    const beforeRefresh = calls.length
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/getGraph')
        && !response.request().postDataJSON().payload.query && response.request().postDataJSON().payload.offset === 3000),
      page.getByRole('button', { name: '总览', exact: true }).click(),
    ])
    await page.waitForFunction(expected => {
      const view = document.querySelector('canvas.dshm-graph-canvas')?.__dshmGraphView
      return view?.snapshot().length === 3405 && Math.abs(view.viewport().zoom - expected) < 1e-8
    }, fittedZoom)
    assert.equal(calls.length, beforeRefresh + 2)
    assert.equal(await framed(page), true)
    assert.deepEqual((await snapshot(page)).map(node => [node.worldX, node.worldY]), original.map(node => [node.worldX, node.worldY]))
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    const beforeAll = calls.length, allStarted = Date.now()
    await page.locator('select[aria-label="当前记忆库"]').selectOption('__global__')
    await page.waitForFunction(() => document.querySelector('canvas.dshm-graph-canvas')?.__dshmGraphView?.snapshot().length === 5250)
    const aggregateMs = Date.now() - allStarted
    const aggregate = await snapshot(page), allCalls = calls.slice(beforeAll)
    assert.equal(allCalls.length, 11, 'ten complete libraries require two pages for the large library and one each for the rest')
    assert.ok(allCalls.every(args => args.sessionId === undefined && args.layout === 'classic'))
    assert.equal(new Set(aggregate.map(node => node.id)).size, 5250, 'same raw IDs in different libraries stay distinct')
    assert.equal(await framed(page), true)
    await capture(page, `${viewport.width}-all-libraries`)
    report.scenarios.push({ viewport, nodes: 3405, edges: edgeCount, pages: [3000, 405],
      allFramed: true, searchRestoresCamera: true, refreshPreservesPositions: true, minimum: painted,
      allLibraries: { libraries: 10, nodes: 5250, calls: allCalls.length, ms: aggregateMs, allFramed: true } })
    await context.close()
  }
  assert.deepEqual(report.errors, [])
  console.log(JSON.stringify(report, null, 2))
} catch (error) {
  report.error = String(error.stack || error)
  if (browser) for (const context of browser.contexts()) for (const page of context.pages()) {
    try { await capture(page, `failure-${Date.now()}`) } catch {}
  }
  console.error(error)
  process.exitCode = 1
} finally {
  await browser?.close()
  if (server) await new Promise(resolve => server.close(resolve))
  state.flushState()
  // Delete only this process's verified temporary fixture directory.
  if (path.dirname(home) === path.resolve(os.tmpdir()) && path.basename(home).startsWith('dsh-classic-graph-')) fs.rmSync(home, { recursive: true, force: true })
  fs.writeFileSync(path.join(output, 'classic-graph-browser-report.json'), JSON.stringify(report, null, 2))
}
