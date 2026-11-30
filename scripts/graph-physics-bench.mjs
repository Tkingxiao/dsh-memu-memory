import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { chromium } from 'playwright'
import { denseGraph, graphGeometry } from './graph-geometry-fixture.mjs'
import { graphArtifactProvenance, verifyGraphArtifacts } from './graph-artifact-provenance.mjs'

const fixtures = new Map([[3000, denseGraph(3000)], [20001, denseGraph(20001)]])
const bundle = fs.readFileSync(new URL('../lib/webui/graph-view.bundle.js', import.meta.url))
const strict = process.argv.includes('--strict')
const percentile = values => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * .95))]
const intervals = values => values.slice(1).map((value, i) => value - values[i])
const fps = values => (values.length - 1) * 1000 / (values.at(-1) - values[0])
const pixelAudit = () => {
  const canvas = document.querySelector('canvas'), rgba = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
  const tiles = new Set()
  let painted = 0, solid = 0
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i]) painted++
    if (rgba[i] < 96) continue
    solid++
    const pixel = (i - 3) / 4
    tiles.add(Math.floor(pixel % canvas.width / canvas.width * 12) + Math.floor(Math.floor(pixel / canvas.width) / canvas.height * 8) * 12)
  }
  return { painted, solid, occupiedTiles: tiles.size }
}
const report = { timestamp: new Date().toISOString(), node: process.version, browserChannel: process.env.GRAPH_BROWSER_CHANNEL || 'chromium',
  measurement: 'headless onPaint callbacks; not monitor refresh rate; world-radius collision counts',
  provenance: graphArtifactProvenance(), scenarios: [] }
const server = http.createServer((req, res) => {
  if (req.url === '/bundle.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(bundle); return }
  if (req.url.startsWith('/data/')) {
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(fixtures.get(Number(req.url.slice(6))))); return
  }
  res.setHeader('Content-Type', 'text/html')
  res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden}canvas{display:block;width:100%;height:100%;color:#202020}#tip{position:absolute;background:white;color:black}</style></head><body><canvas tabindex="0"></canvas><div id="tip" hidden></div><script src="/bundle.js"></script></body></html>')
})
let browser
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  browser = await chromium.launch({ headless: true, channel: process.env.GRAPH_BROWSER_CHANNEL || undefined })
  for (const [count, width, height, disableWebGL, reducedMotion, near] of [
    [3000, 1440, 900, false, false, false], [3000, 390, 844, true, false, false],
    [3000, 1440, 900, true, true, false], [3000, 1440, 900, false, false, true],
    [3000, 390, 844, true, false, true], [20001, 1440, 900, false, false, false], [20001, 390, 844, true, false, false],
  ]) {
    const name = `${count}-${width}-${reducedMotion ? 'reduce' : 'motion'}${near ? '-near' : ''}`
    const context = await browser.newContext({ viewport: { width, height }, reducedMotion: reducedMotion ? 'reduce' : 'no-preference' })
    const page = await context.newPage(), errors = []
    page.on('pageerror', error => errors.push(String(error)))
    if (disableWebGL) await page.addInitScript(() => {
      const get = HTMLCanvasElement.prototype.getContext
      HTMLCanvasElement.prototype.getContext = function (type, ...args) { return type === 'webgl2' ? null : get.call(this, type, ...args) }
    })
    await page.goto(base)
    const firstPaintMs = await page.evaluate(async ({ count }) => {
      window.paints = 0; window.phase = ''; window.samples = []; window.pointerAt = 0; window.signals = []; window.viewports = []; window.focuses = []
      const canvas = document.querySelector('canvas'), start = performance.now()
      window.graph = await (await fetch(`/data/${count}`)).json()
      for (const type of ['pointerdown', 'pointermove', 'pointerup']) canvas.addEventListener(type, () => { window.pointerAt = performance.now() }, { capture: true })
      window.view = DshMemuGraph.createGraphView(canvas, {
        reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches, tooltip: document.querySelector('#tip'),
        onPaint() { window.paints++; window.samples.push({ at: performance.now(), phase: window.phase, inputLatency: performance.now() - window.pointerAt }) },
        onViewport: value => window.viewports.push(value), onDiagnostic: value => window.signals.push(value), onFocus: id => window.focuses.push(id) })
      const done = new Promise(resolve => { const tick = () => window.paints ? resolve(performance.now() - start) : requestAnimationFrame(tick); tick() })
      window.view.update(window.graph)
      return await done
    }, { count })
    if (near) {
      await page.evaluate(({ width, height }) => {
        const root = window.view.snapshot().find(node => node.degree >= 20 && node.x > 50 && node.y > 50
          && node.x < width - 120 && node.y < height - 100)
        if (!root) throw new Error('near camera requires an initial visible hub')
        window.view.zoom(1 / window.view.viewport().zoom, { x: root.x, y: root.y })
      }, { width, height })
      await page.waitForFunction(() => window.paints >= 2)
    }
    const before = await page.evaluate(() => window.view.snapshot())
    const pixelsBefore = await page.evaluate(pixelAudit)
    assert.equal(graphGeometry(before).overlaps, 0)
    const target = before.filter(node => node.degree >= 20 && node.x > 50 && node.y > 50 && node.x < width - 120 && node.y < height - 100)
      .sort((a, b) => b.degree - a.degree)[0]
    assert.ok(target, `${name}: a visible high-degree hub is required`)
    await page.mouse.move(target.x, target.y)
    await page.waitForFunction(() => !document.querySelector('#tip').hidden)
    assert.ok((await page.locator('#tip').textContent()).length > 0)
    await page.evaluate(() => { window.phase = 'down' })
    await page.mouse.down()
    await page.waitForFunction(() => window.samples.some(sample => sample.phase === 'down'))
    await page.evaluate(() => { window.phase = 'drag' })
    await page.mouse.move(target.x + 60, target.y + 35, { steps: 45 })
    await page.evaluate(() => { window.phase = '' })
    const during = await page.evaluate(() => ({ snapshot: window.view.snapshot(), diagnostics: window.view.diagnostics() }))
    const pixelsDuring = await page.evaluate(pixelAudit)
    assert.ok(pixelsDuring.solid > 1000, `${name}: a dragging layer must contain visible geometry`)
    if (!near) {
      assert.ok(pixelsDuring.solid >= pixelsBefore.solid * .5, `${name}: distant graph must remain legible during a drag`)
      assert.ok(pixelsDuring.occupiedTiles >= pixelsBefore.occupiedTiles - 4, `${name}: cached background cannot lose distant clusters`)
    }
    const dragScreenshot = path.resolve(`logs/recovery-p4-physics-${name}-drag.png`)
    await page.locator('canvas').screenshot({ path: dragScreenshot })
    await page.evaluate(() => { window.phase = 'up'; window.releaseAt = performance.now() })
    await page.mouse.up()
    await page.waitForFunction(() => !window.view.diagnostics().localPhysics.running)
    const settled = await page.evaluate(() => ({ snapshot: window.view.snapshot(), diagnostics: window.view.diagnostics(),
      samples: window.samples, settleMs: performance.now() - window.releaseAt, paints: window.paints, viewports: window.viewports.length }))
    await page.waitForTimeout(250)
    assert.equal(await page.evaluate(() => window.paints), settled.paints, `${name}: no idle frames after local convergence`)
    const old = new Map(before.map(node => [node.id, node])), drop = settled.snapshot.find(node => node.id === target.id)
    const pointer = during.snapshot.find(node => node.id === target.id)
    const movedNeighbors = settled.snapshot.filter(node => node.id !== target.id && Math.hypot(node.worldX - old.get(node.id).worldX, node.worldY - old.get(node.id).worldY) > .01).length
    const positionError = Math.hypot(drop.worldX - pointer.worldX, drop.worldY - pointer.worldY)
    const pointerError = Math.hypot(pointer.x - target.x - 60, pointer.y - target.y - 35)
    assert.ok(movedNeighbors > 8 && movedNeighbors < 384, `${name}: real local neighbors must move (${movedNeighbors})`)
    assert.ok(positionError < 1e-8 && pointerError < .01, `${name}: pointer/drop must stay exact`)
    const geometry = graphGeometry(settled.snapshot)
    assert.equal(geometry.overlaps, 0, `${name}: ${JSON.stringify({ geometry, physics: settled.diagnostics.localPhysics })}`)
    assert.equal(settled.diagnostics.localPhysics.convergenceLimited, false, `${name}: padding must converge inside the bounded release budget`)
    assert.equal(settled.diagnostics.localPhysics.saturated, false, `${name}: the fixture must fit the stated local bounds`)
    // Remove the anchor from a viewport page large enough to evict inactive rows,
    // then return the original server coordinates. The held position must win.
    await page.evaluate(id => {
      const nodes = window.graph.nodes.filter(node => node.id !== id), ids = new Set(nodes.map(node => node.id))
      window.view.update({ ...window.graph, nodes, edges: window.graph.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to)) })
      window.view.update(window.graph)
    }, target.id)
    const returned = await page.evaluate(id => window.view.snapshot().find(node => node.id === id), target.id)
    assert.ok(Math.hypot(returned.worldX - drop.worldX, returned.worldY - drop.worldY) < 1e-8 && returned.positionFixed)
    const zoomTimes = await page.evaluate(async () => {
      const times = []
      for (let i = 0; i < 50; i++) {
        const previous = window.paints
        window.view.zoom(i % 2 ? 1 / 1.02 : 1.02)
        await new Promise(resolve => { const wait = () => window.paints > previous ? resolve() : requestAnimationFrame(wait); wait() })
        if (i >= 10) times.push(performance.now())
      }
      return times
    })
    const panStart = await page.evaluate(({ width, height }) => {
      const points = window.view.snapshot()
      return [{ x: 10, y: 10 }, { x: width - 10, y: 10 }, { x: 10, y: height - 10 }, { x: width - 10, y: height - 10 }]
        .find(point => points.every(node => Math.hypot(point.x - node.x, point.y - node.y) > node.r + 16))
    }, { width, height })
    assert.ok(panStart, `${name}: an empty pan start is required`)
    const beforePan = await page.evaluate(() => ({ viewport: window.view.viewport(), events: window.viewports.length }))
    await page.mouse.move(panStart.x, panStart.y); await page.mouse.down()
    await page.evaluate(() => { window.phase = 'pan' })
    await page.mouse.move(panStart.x + (panStart.x > width / 2 ? -70 : 70), panStart.y + (panStart.y > height / 2 ? -30 : 30), { steps: 35 })
    await page.mouse.up()
    const pan = await page.evaluate(id => ({ samples: window.samples.filter(sample => sample.phase === 'pan').map(sample => sample.at),
      viewport: window.view.viewport(), events: window.viewports.length, node: window.view.snapshot().find(node => node.id === id) }), target.id)
    await page.evaluate(() => { window.phase = '' })
    assert.notEqual(pan.viewport.bbox.minX, beforePan.viewport.bbox.minX)
    assert.ok(pan.events > beforePan.events && pan.samples.length >= 5, `${name}: pan must notify the controller and paint real frames`)
    assert.ok(Math.hypot(pan.node.worldX - drop.worldX, pan.node.worldY - drop.worldY) < 1e-8, `${name}: camera motion must preserve the drop`)
    const viewport = await page.evaluate(() => window.view.viewport())
    await page.locator('canvas').press('ArrowRight'); await page.locator('canvas').press('Escape')
    assert.notEqual((await page.evaluate(() => window.view.viewport())).bbox.minX, viewport.bbox.minX)
    assert.equal(await page.evaluate(() => window.focuses.at(-1)), '')
    const cameraRestore = await page.evaluate(async () => {
      const saved = window.view.viewport(), before = window.view.snapshot(), physics = JSON.stringify(window.view.diagnostics().localPhysics)
      const paint = async previous => await new Promise(resolve => {
        const wait = () => window.paints > previous ? resolve() : requestAnimationFrame(wait); wait()
      })
      let previous = window.paints
      window.view.zoom(1.13); await paint(previous)
      const events = window.viewports.length
      previous = window.paints
      const accepted = window.view.setViewport(saved)
      await paint(previous)
      const restored = window.view.viewport(), after = window.view.snapshot(), paints = window.paints - previous
      const idempotent = window.view.setViewport(window.view.viewport())
      const invalidRejected = window.view.setViewport({ x: NaN, y: 0, zoom: 1 }) === false
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return { accepted, idempotent, invalidRejected, paints,
        error: Math.max(Math.abs(restored.zoom - saved.zoom), ...Object.keys(saved.bbox).map(key => Math.abs(restored.bbox[key] - saved.bbox[key]))),
        screenError: after.reduce((max, node, i) => Math.max(max, Math.hypot(node.x - before[i].x, node.y - before[i].y)), 0),
        positionsAndPinsUnchanged: after.every((node, i) => ['worldX', 'worldY', 'positionFixed', 'anchored', 'pinned'].every(key => node[key] === before[i][key])),
        physicsUnchanged: JSON.stringify(window.view.diagnostics().localPhysics) === physics,
        viewportEchoes: window.viewports.length - events, idleFrames: window.paints - previous - paints }
    })
    assert.equal(cameraRestore.accepted, true); assert.equal(cameraRestore.idempotent, true); assert.equal(cameraRestore.invalidRejected, true)
    assert.ok(cameraRestore.error < 1e-8 && cameraRestore.screenError < 1e-8, `${name}: ${JSON.stringify(cameraRestore)}`)
    assert.equal(cameraRestore.positionsAndPinsUnchanged, true); assert.equal(cameraRestore.physicsUnchanged, true)
    assert.equal(cameraRestore.viewportEchoes, 0); assert.equal(cameraRestore.paints, 1); assert.equal(cameraRestore.idleFrames, 0)
    const screenshot = path.resolve(`logs/recovery-p4-physics-${name}.png`)
    await page.locator('canvas').screenshot({ path: screenshot })
    const pixels = await page.evaluate(pixelAudit)
    assert.ok(pixels.solid > 1000); assert.deepEqual(errors, [])
    await page.waitForTimeout(100)
    const finalIdle = await page.evaluate(() => window.paints)
    await page.waitForTimeout(250)
    assert.equal(await page.evaluate(() => window.paints), finalIdle, `${name}: pan/zoom/keyboard must also return to zero idle frames`)
    const dragTimes = settled.samples.filter(sample => sample.phase === 'drag').map(sample => sample.at)
    const row = { count, edges: fixtures.get(count).edges.length, viewport: { width, height }, disableWebGL, reducedMotion, near,
      firstPaintMs, zoomFrameP95Ms: percentile(intervals(zoomTimes)), dragFrameP95Ms: percentile(intervals(dragTimes)),
      panFrameP95Ms: percentile(intervals(pan.samples)), panPaintFps: fps(pan.samples),
      zoomPaintFps: fps(zoomTimes), dragPaintFps: fps(dragTimes), dragSamples: dragTimes.length,
      pointerDownPaintMs: settled.samples.find(sample => sample.phase === 'down')?.inputLatency,
      pointerUpPaintMs: settled.samples.find(sample => sample.phase === 'up')?.inputLatency,
      settleMs: settled.settleMs, movedNeighbors, positionError, pointerError, geometry, diagnostics: settled.diagnostics,
      viewportRestore: true, cameraRestore, idleFrames: 0, tooltipAndKeyboard: true, pixels: { before: pixelsBefore, during: pixelsDuring, after: pixels },
      signals: await page.evaluate(() => window.signals), screenshot, dragScreenshot }
    row.frameTargetMet = row.dragFrameP95Ms < 20 && row.zoomFrameP95Ms < 20 && row.panFrameP95Ms < 20
    row.firstPaintTargetMet = row.firstPaintMs < 2000
    report.scenarios.push(row); console.log(JSON.stringify(row)); await context.close()
  }
  verifyGraphArtifacts(report.provenance, bundle)
  report.provenance.unchangedAndServedBundleVerified = true
  report.targetsMet = report.scenarios.every(row => row.frameTargetMet && row.firstPaintTargetMet)
  console.log(JSON.stringify(report, null, 2))
  if (strict && !report.targetsMet) process.exitCode = 1
} finally {
  await browser?.close()
  await new Promise(resolve => server.close(resolve))
}
