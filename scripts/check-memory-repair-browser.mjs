import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright'
import { resolveBrowserLaunchOptions } from './browser-launch.mjs'

// Exercise shipped RPC and canvas against disposable data, including warm-cache archive.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memory-repair-ui-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const { registerRpc } = await import('../lib/rpc.js')
state.updateSettings({ autoInstallEngine: false, sleepConsolidation: false, memoryMode: 'local' })
const book = state.createLibrary({ name: 'Isolated memory', cwd: home })
const entry = title => ({ title, content: title, status: 'active', layer: 'long_term', visibility: 'shared', domain: 'general' })
let handler, server, browser
registerRpc({ get: () => undefined, logger: console,
  inject: (_deps, callback) => callback({ effect: fn => fn(), logger: console,
    connection: { requestRejection: () => undefined, authorizeLibrary: async (_req, target) => target.libraryId === book.id },
    webServer: { register: route => { if (route.path === '/dsh-memu-memory') handler = route.handler; return () => {} } } }) })
const report = { scenarios: [], errors: [] }
const snapshot = page => page.locator('canvas.dshm-graph-canvas').evaluate(canvas => canvas.__dshmGraphView.snapshot())
try {
  server = http.createServer((req, res) => { void handler(req, res).catch(error => {
    report.errors.push(String(error)); if (!res.headersSent) res.writeHead(500); res.end('fixture failure')
  }) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/dsh-memu-memory/ui?libraryId=${book.id}#/settings/graph`
  browser = await chromium.launch(resolveBrowserLaunchOptions({ channelEnv: 'UI_BROWSER_CHANNEL', defaultWindowsChannel: 'msedge' }))
  for (const locale of ['zh-CN', 'en-US']) for (const width of [1440, 390]) {
    state.savePrivateIndex(book.id, { entries: {
      'mem-visible': { ...entry('Visible memory'), links: [{ to: 'mem-retired', kind: 'relation' }] },
      'mem-retired': entry('Archived memory must disappear'),
    } })
    const context = await browser.newContext({ viewport: { width, height: 900 }, locale, reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.on('pageerror', error => report.errors.push(String(error)))
    await page.goto(base)
    await page.locator('#boot').waitFor({ state: 'hidden' })
    await page.waitForFunction(() => document.querySelector('canvas.dshm-graph-canvas')?.__dshmGraphView?.snapshot().length === 2)
    state.updatePrivateIndex(book.id, index => { index.entries['mem-retired'].status = 'archived' })
    await page.reload()
    await page.locator('#boot').waitFor({ state: 'hidden' })
    await page.waitForFunction(() => document.querySelector('canvas.dshm-graph-canvas')?.__dshmGraphView?.snapshot().length === 1)
    assert.deepEqual((await snapshot(page)).map(row => row.id), ['mem-visible'])
    assert.equal(await page.locator('.dshm-gs-empty:visible').count(), 0)
    await page.waitForFunction(() => {
      const canvas = document.querySelector('canvas.dshm-graph-canvas')
      if (!canvas?.width || !canvas.height) return false
      const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
      let colored = 0
      for (let i = 0; i < pixels.length; i += 4) if (pixels[i + 3] && Math.max(pixels[i], pixels[i + 1], pixels[i + 2]) - Math.min(pixels[i], pixels[i + 1], pixels[i + 2]) > 30) colored++
      return colored > 20
    }, null, { timeout: 10000 })
    const paint = await page.locator('canvas.dshm-graph-canvas').evaluate(canvas => {
      const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
      let colored = 0
      for (let i = 0; i < pixels.length; i += 4) if (pixels[i + 3] && Math.max(pixels[i], pixels[i + 1], pixels[i + 2]) - Math.min(pixels[i], pixels[i + 1], pixels[i + 2]) > 30) colored++
      const rect = canvas.getBoundingClientRect(), node = canvas.__dshmGraphView.snapshot()[0]
      return { colored, framed: node.x >= 0 && node.x <= rect.width && node.y >= 0 && node.y <= rect.height }
    })
    assert.ok(paint.colored > 20)
    assert.equal(paint.framed, true)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    const screenshot = path.resolve(`logs/memory-repair-${locale}-${width}.png`)
    await page.screenshot({ path: screenshot })
    report.scenarios.push({ locale, width, visibleNodes: 1, archivedHidden: true, emptyOverlay: false, paint, screenshot })
    await context.close()
  }
  assert.deepEqual(report.errors, [])
} catch (error) {
  report.error = String(error.stack || error)
  if (browser) for (const context of browser.contexts()) for (const page of context.pages()) {
    try { await page.screenshot({ path: path.resolve('logs/memory-repair-browser-failure.png') }) } catch {}
  }
  process.exitCode = 1
} finally {
  fs.writeFileSync(path.resolve('logs/memory-repair-browser-report.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report, null, 2))
  await browser?.close()
  if (server) await new Promise(resolve => server.close(resolve))
  state.flushState()
  fs.rmSync(home, { recursive: true, force: true })
}
