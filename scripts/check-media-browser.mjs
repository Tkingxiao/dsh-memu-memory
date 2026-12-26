import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import sharp from 'sharp'
import { chromium } from 'playwright'
import { resolveBrowserLaunchOptions } from './browser-launch.mjs'

// Exercise shipped UI/RPC and real image bytes in a disposable library.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-media-browser-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
process.env.MEMU_CONFIG = path.join(home, 'config.env')
const state = await import('../lib/state.js')
const media = await import('../lib/media.js')
const { registerRpc } = await import('../lib/rpc.js')
state.updateSettings({ autoInstallEngine: false, sleepConsolidation: false, memoryMode: 'local' })
const binding = state.ensureSession('media-browser', { cwd: path.join(home, 'gallery') })
const libraryId = binding.libraryId
const session = { header: { id: 'media-browser', cwd: path.join(home, 'gallery'), title: 'Image gallery' } }
const wrapped = '[私聊:10001]15:38 Example(10001)[成员] #-572625343：[图片][图片含义：[图标]]\n（图见附件）\n【本会话是QQ私聊：QQ10001→回复 isGroup=false target=10001；发言用 qq_send 发到本会话，无话不'
const imageBytes = await sharp(fs.readFileSync(new URL('../assets/icon.png', import.meta.url))).resize(320, 320).png().toBuffer()
const sha256 = crypto.createHash('sha256').update(imageBytes).digest('hex')
const ref = { attachmentId: sha256, mediaType: 'image/png', bytes: imageBytes.length, width: 320, height: 320, name: 'memory-icon.png' }
await media.captureMediaEvent({ get: () => ({ readImage: async () => ({ data: imageBytes }) }) }, session,
  { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: wrapped }, { type: 'image', attachment: ref }] } })
assert.equal(media.attachmentRefs(libraryId, [{ sha256 }])[0].caption, '[图标]')
const attachment = { ...media.attachmentRefs(libraryId, [{ sha256 }])[0], caption: wrapped.slice(0, 160) }
state.savePrivateIndex(libraryId, { entries: {
  'mem-gallery': { title: '图片记忆 / Image memory', content: 'MemU 图标，保留真实图片说明。\nA saved image with its original description.',
    status: 'active', layer: 'long_term', source: 'user_said', visibility: 'shared', disclosure: 'can_tell', domain: 'general',
    confidence: .8, strength: .8, attachments: [attachment], createdAt: new Date().toISOString() },
} })
state.flushState()
let handler, server, browser
const channel = process.env.UI_BROWSER_CHANNEL || 'msedge'
const report = { scenarios: [], errors: [] }
registerRpc({ get: key => key === 'sessionQuery' ? { listSessions: async () => [{ header: session.header }], readTitleSnapshots: async () => [] } : null,
  logger: console, inject: (_deps, callback) => callback({ effect: fn => fn(), logger: console,
    connection: { requestRejection: () => undefined, authorizeLibrary: async (_req, target) => target.libraryId === libraryId },
    webServer: { register: route => { if (route.path === '/dsh-memu-memory') handler = route.handler; return () => {} } },
  }) })

async function toggleSamples(page) {
  return page.locator('.dshm-media').evaluate(async gallery => {
    const button = gallery.querySelector('button'), region = gallery.querySelector('.dshm-media-region')
    const image = gallery.querySelector('img')
    const heights = [region.getBoundingClientRect().height]
    const expected = button.getAttribute('aria-expanded') === 'true' ? 'false' : 'true'
    button.click()
    const start = performance.now()
    let settled = 0
    while (performance.now() - start < 4000) {
      await new Promise(requestAnimationFrame)
      const height = region.getBoundingClientRect().height
      heights.push(height)
      const running = gallery.getAnimations({ subtree: true }).some(animation => animation.playState === 'running')
      const finished = button.getAttribute('aria-expanded') === expected && !running && (expected === 'false' ? height < .5 : height > 100)
      settled = finished ? settled + 1 : 0
      if (settled >= 2) break
    }
    return { heights, expanded: button.getAttribute('aria-expanded'), sameImage: image === gallery.querySelector('img'),
      hidden: region.getAttribute('aria-hidden'), inert: region.hasAttribute('inert') }
  })
}

try {
  server = http.createServer((req, res) => { void handler(req, res).catch(error => {
    report.errors.push(String(error)); if (!res.headersSent) res.writeHead(500); res.end('fixture failure')
  }) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/dsh-memu-memory/ui?libraryId=${libraryId}`
  browser = await chromium.launch(resolveBrowserLaunchOptions({ channelEnv: 'UI_BROWSER_CHANNEL', defaultWindowsChannel: channel }))
  for (const [locale, width, theme, reducedMotion] of [
    ['zh-CN', 1440, 'light', 'no-preference'], ['zh-CN', 390, 'light', 'no-preference'],
    ['en-US', 1440, 'dark', 'no-preference'], ['en-US', 390, 'dark', 'reduce'],
  ]) {
    const context = await browser.newContext({ viewport: { width, height: 1000 }, locale, reducedMotion, colorScheme: theme })
    const page = await context.newPage()
    page.on('pageerror', error => report.errors.push(String(error)))
    page.on('response', response => { if (response.status() >= 400) report.errors.push(response.status() + ' ' + response.url()) })
    await page.goto(base + `&theme=${theme}#/settings/memories`)
    await page.locator('#boot').waitFor({ state: 'hidden' })
    await page.locator('.dshm-wall-item').click()
    const drawer = page.locator('.dshm-drawer')
    await drawer.locator('.dshm-media img').waitFor()
    await page.waitForFunction(() => [...document.querySelectorAll('.dshm-media img')].every(image => image.complete && image.naturalWidth > 0))
    assert.equal(await drawer.locator('figcaption').innerText(), '[图标]', 'legacy captions are cleaned by the actual RPC')
    assert.equal(/10001|qq_send|isGroup|target=|图见附件|▧/.test(await drawer.innerText()), false)
    await drawer.locator('.dshm-media-toggle').scrollIntoViewIfNeeded()
    const collapsed = await toggleSamples(page)
    assert.equal(collapsed.expanded, 'false')
    assert.equal(collapsed.hidden, 'true')
    assert.equal(collapsed.inert, true)
    assert.equal(collapsed.sameImage, true)
    assert.equal(collapsed.heights.at(-1), 0)
    const expanded = await toggleSamples(page)
    assert.equal(expanded.expanded, 'true')
    assert.equal(expanded.inert, false)
    assert.equal(expanded.sameImage, true)
    assert.ok(expanded.heights.at(-1) > 100)
    if (reducedMotion !== 'reduce') {
      for (const sample of [collapsed, expanded]) {
        const max = Math.max(...sample.heights)
        assert.ok(sample.heights.some(height => height > .5 && height < max - .5), 'the region must pass through intermediate heights')
      }
    }
    await drawer.locator('.dshm-media-toggle').evaluate(async button => {
      button.click(); await new Promise(resolve => setTimeout(resolve, 45))
      button.click(); await new Promise(resolve => setTimeout(resolve, 45))
      button.click(); await new Promise(resolve => setTimeout(resolve, 45))
      button.click()
    })
    await page.waitForFunction(() => !document.getAnimations().some(animation => animation.playState === 'running'))
    assert.equal(await drawer.locator('.dshm-media-toggle').getAttribute('aria-expanded'), 'true')
    const layout = await drawer.evaluate(element => {
      const figure = element.querySelector('figure').getBoundingClientRect()
      const caption = element.querySelector('figcaption').getBoundingClientRect()
      const rect = element.getBoundingClientRect()
      return { scrollOverflow: element.scrollWidth > element.clientWidth + 1,
        figureWithin: figure.left >= rect.left && figure.right <= rect.right,
        captionWithin: caption.left >= figure.left && caption.right <= figure.right,
        documentOverflow: document.documentElement.scrollWidth > innerWidth + 1 }
    })
    assert.deepEqual(layout, { scrollOverflow: false, figureWithin: true, captionWithin: true, documentOverflow: false })
    const screenshot = path.resolve(`logs/media-${locale}-${width}-${theme}.png`)
    await page.screenshot({ path: screenshot })
    const closing = await drawer.locator('.dshm-drawer-head .dshm-x').evaluate(async button => {
      button.click()
      await new Promise(requestAnimationFrame)
      const panel = document.querySelector('.dshm-drawer')
      return { retained: Boolean(panel), inert: panel?.hasAttribute('inert'),
        animations: document.getAnimations().filter(animation => animation.playState === 'running').map(animation => animation.animationName) }
    })
    if (reducedMotion !== 'reduce') {
      assert.equal(closing.retained, true)
      assert.equal(closing.inert, true)
      assert.ok(closing.animations.includes('dshm-drawer-out'))
    }
    await drawer.waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => document.body.style.overflow), '')
    await page.locator('.dshm-wall-item').click()
    await drawer.waitFor()
    await page.keyboard.press('Escape')
    await drawer.waitFor({ state: 'detached' })
    await page.goto(base + `&theme=${theme}#/settings/browser`)
    await page.locator('#boot').waitFor({ state: 'hidden' })
    await page.locator('.dshm-media-toggle').waitFor()
    assert.equal(await page.locator('.dshm-media-toggle').getAttribute('aria-expanded'), 'false')
    assert.equal(await page.locator('.dshm-media img').count(), 0, 'closed browser galleries do not request thumbnails')
    const firstExpansion = await toggleSamples(page)
    assert.equal(firstExpansion.expanded, 'true')
    assert.ok(firstExpansion.heights.at(-1) > 100)
    if (reducedMotion !== 'reduce') {
      const max = Math.max(...firstExpansion.heights)
      assert.ok(firstExpansion.heights.some(height => height > .5 && height < max - .5), 'first opening also animates')
    }
    await page.waitForFunction(() => [...document.querySelectorAll('.dshm-media img')].every(image => image.complete && image.naturalWidth > 0))
    assert.equal(await page.locator('.dshm-media figcaption').innerText(), '[图标]')
    report.scenarios.push({ locale, width, theme, reducedMotion, layout, collapsed, expanded, firstExpansion, closing, screenshot })
    await context.close()
  }
  assert.deepEqual(report.errors, [])
  await browser.close(); browser = null
  const idleLog = fs.openSync(path.resolve('logs/media-idle-compositing.log'), 'w')
  try {
    const idle = spawn(process.execPath, ['scripts/check-idle-compositing.mjs', base, '3'], {
      env: { ...process.env, UI_BROWSER_CHANNEL: channel }, windowsHide: true, stdio: ['ignore', idleLog, idleLog],
    })
    const exitCode = await new Promise((resolve, reject) => { idle.once('error', reject); idle.once('exit', resolve) })
    assert.equal(exitCode, 0, 'idle compositor probe failed; see logs/media-idle-compositing.log')
    report.idleCompositing = 'passed'
  } finally { fs.closeSync(idleLog) }
} catch (error) {
  report.error = String(error.stack || error)
  if (browser) for (const context of browser.contexts()) for (const page of context.pages()) {
    try { await page.screenshot({ path: path.resolve('logs/media-browser-failure.png') }) } catch {}
  }
  process.exitCode = 1
} finally {
  fs.writeFileSync(path.resolve('logs/media-browser-report.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report, null, 2))
  await browser?.close()
  if (server) await new Promise(resolve => server.close(resolve))
  state.flushState()
  fs.rmSync(home, { recursive: true, force: true })
}
