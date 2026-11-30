import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright'

// Real shared UI/RPC, synthetic identities and no model/network side effects.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-review-browser-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
process.env.MEMU_CONFIG = path.join(home, 'config.env')
const state = await import('../lib/state.js')
const graph = await import('../lib/graph.js')
const { registerRpc } = await import('../lib/rpc.js')
state.updateSettings({ autoInstallEngine: false, sleepConsolidation: true })
const books = ['Story Workshop', 'Project Notes'].map(name => state.createLibrary({ name, cwd: path.join(home, name) }))
for (const [i, book] of books.entries()) {
  state.ensureSession('review-browser-' + i, { libraryId: book.id, cwd: path.join(home, book.name) })
  state.setSessionBinding('review-browser-' + i, { title: book.name + ' conversation' })
  const source = graph.createEntity({ libraryId: book.id, name: 'Harbor Lin', kind: 'person' })
  const target = graph.createEntity({ libraryId: book.id, name: 'Harbor Lin Mian', kind: 'person' })
  state.savePrivateIndex(book.id, { entries: {
    'mem-shared': { title: 'Identity at the harbor', content: 'Harbor Lin and Harbor Lin Mian appear in the same scene. Their identities need evidence.',
      domain: 'general', status: 'active', layer: 'long_term', visibility: 'shared', strength: .8,
      links: [{ to: source.id, kind: 'person' }, { to: target.id, kind: 'person' }] },
  } })
  if (!i) graph.holdEntityMergeReview({ libraryId: book.id, ...graph.suggestEntityMerges({ libraryId: book.id }).items[0],
    reason: 'The visible scene does not establish whether these names identify the same person.', confidence: .5 })
}
state.flushState()
let handler, server, browser
registerRpc({ get: key => key === 'sessionQuery' ? {
  listSessions: async () => books.map((book, i) => ({ header: { id: 'review-browser-' + i, cwd: path.join(home, book.name), title: book.name + ' conversation' } })),
  readTitleSnapshots: async () => [],
} : null, logger: console, inject: (_deps, callback) => callback({ effect: fn => fn(), logger: console,
  connection: { requestRejection: () => undefined, authorizeLibrary: async (_req, target) => books.some(book => book.id === target.libraryId) },
  webServer: { register: route => { if (route.path === '/dsh-memu-memory') handler = route.handler; return () => {} } },
}) })
const report = { scenarios: [], pageErrors: [], screenshots: [] }
const output = path.resolve('logs')
const shot = async (page, label) => {
  const file = path.join(output, 'memory-review-' + label + '.png')
  await page.screenshot({ path: file, fullPage: true })
  report.screenshots.push(file)
}
try {
  server = http.createServer((req, res) => { void handler(req, res).catch(error => { console.error(error); res.writeHead(500); res.end('fixture failure') }) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/dsh-memu-memory/ui`
  browser = await chromium.launch({ headless: true, channel: 'msedge' })
  for (const [locale, width] of [['zh-CN', 1440], ['zh-CN', 390], ['en-US', 1024], ['en-US', 320]]) {
    const context = await browser.newContext({ viewport: { width, height: 1000 }, locale, reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.on('pageerror', error => report.pageErrors.push(String(error)))
    await page.goto(base + '#/settings/libraries')
    await page.locator('#boot').waitFor({ state: 'hidden' })
    const form = page.locator('.dshm-session-form')
    await form.locator('select').first().selectOption('review-browser-0')
    await form.locator('.dshm-session-options').waitFor()
    const layout = await form.evaluate(node => {
      const elements = [...node.querySelectorAll('select,button')].filter(item => item.getBoundingClientRect().width)
      const boxes = elements.map(item => { const r = item.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width, height: r.height } })
      const overlaps = boxes.flatMap((a, i) => boxes.slice(i + 1).filter(b => Math.min(a.right, b.right) - Math.max(a.x, b.x) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y) > 1))
      const switchGaps = [...node.querySelectorAll('.dshm-session-switch')].map(row => {
        const label = row.querySelector('span').getBoundingClientRect()
        const toggle = row.querySelector('button').getBoundingClientRect()
        return toggle.left - label.right
      })
      return { overlaps: overlaps.length, within: boxes.every(box => box.x >= 0 && box.right <= innerWidth + 1), width: node.clientWidth, switchGaps }
    })
    assert.equal(layout.overlaps, 0, `${locale}/${width} settings controls overlap`)
    assert.equal(layout.within, true, `${locale}/${width} settings controls escape the screen`)
    assert.ok(layout.switchGaps.length === 2 && layout.switchGaps.every(gap => gap >= 0 && gap <= 12), `${locale}/${width} scope switches must follow their labels`)
    assert.equal(await page.locator('.dshm-library-head').evaluateAll(rows => rows.every(row => {
      const identity = row.querySelector('.dshm-library-identity').getBoundingClientRect()
      return [...row.querySelectorAll('button')].every(button => {
        const r = button.getBoundingClientRect()
        return r.left >= 0 && r.right <= innerWidth + 1 && !(Math.min(r.right, identity.right) - Math.max(r.left, identity.left) > 1
          && Math.min(r.bottom, identity.bottom) - Math.max(r.top, identity.top) > 1)
      })
    })), true, `${locale}/${width} library actions must remain beside or below the library identity`)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    await shot(page, `${locale}-${width}-session`)
    await page.goto(base + '#/settings/memories')
    await page.locator('#boot').waitFor({ state: 'hidden' })
    const select = page.locator('.dshm-entity-review-toolbar select')
    await select.waitFor()
    assert.equal(await select.inputValue(), 'all')
    const candidates = page.locator('.dshm-entity-review-card')
    await page.waitForFunction(() => document.querySelectorAll('.dshm-entity-review-card').length === 2)
    assert.equal(await candidates.filter({ visible: true }).count(), 1)
    assert.equal(await page.locator('.dshm-entity-review-auto').getAttribute('open'), null)
    assert.ok((await candidates.first().innerText()).includes('Story Workshop'))
    assert.ok((await candidates.last().textContent()).includes('Project Notes'))
    await shot(page, `${locale}-${width}-reviews`)
    await page.goto(base + '#/settings/graph')
    await page.locator('#boot').waitFor({ state: 'hidden' })
    await page.locator('.dshm-gs-topbar button').filter({ hasText: locale === 'zh-CN' ? /^管理$/ : /^Manage$/ }).click()
    const manager = page.locator('.dshm-gs-manager')
    await manager.locator('.dshm-gs-mgr-head > select').first().selectOption('all')
    await page.waitForFunction(() => document.querySelectorAll('.dshm-gs-mgr-row').length === 6)
    assert.equal(await manager.locator('.dshm-gs-mgr-library').count(), 6)
    assert.equal(await manager.locator('.dshm-gs-mgr-library').filter({ hasText: 'Story Workshop' }).count(), 3)
    assert.equal(await manager.locator('.dshm-gs-mgr-library').filter({ hasText: 'Project Notes' }).count(), 3)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    await shot(page, `${locale}-${width}-manager`)
    report.scenarios.push({ locale, width, layout, reviewOwnership: true, autoPendingCollapsed: true, aggregateManagement: true })
    await context.close()
  }
  assert.deepEqual(report.pageErrors, [])
  report.ok = true
} catch (error) {
  report.ok = false
  report.error = String(error?.stack || error)
  process.exitCode = 1
} finally {
  fs.writeFileSync(path.join(output, 'memory-review-browser-report.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report))
  await browser?.close()
  if (server) await new Promise(resolve => server.close(resolve))
  state.flushState()
  fs.rmSync(home, { recursive: true, force: true })
}
