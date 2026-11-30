import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { chromium } from 'playwright'
import { buildGraphOverview, selectGraphOverview } from '../lib/graph-overview.js'
import { cacheDiagnostics } from '../lib/bounded-cache.js'
import { graphArtifactProvenance, verifyGraphArtifacts } from './graph-artifact-provenance.mjs'
import { graphGeometry } from './graph-geometry-fixture.mjs'

// Run with the same loader as npm test. Fixtures live in an isolated temp home.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-graph-scale-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const { getGraphOverview } = await import('../lib/graph.js')
const strict = process.argv.includes('--strict')
const sample = (values, quantile) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * quantile))]
const measure = fn => { const start = performance.now(); const value = fn(); return { value, ms: performance.now() - start } }
const id = i => `mem-${String(i).padStart(6, '0')}`
const graph = count => ({ nodes: Array.from({ length: count }, (_, i) => ({ id: id(i), title: `Synthetic graph memory ${i}`, kind: 'memory', strength: .6, domain: 'coding' })),
  edges: Array.from({ length: count }, (_, i) => i % 1000 ? { from: id(i - 1), to: id(i), kind: 'relation', source: 'auto' } : null).filter(Boolean), domains: ['coding'] })
const bundle = fs.readFileSync(new URL('../lib/webui/graph-view.bundle.js', import.meta.url))
const raw = graph(100000)
const results = { timestamp: new Date().toISOString(), node: process.version, platform: `${process.platform}/${process.arch}`,
  targets: { firstPaintMs: 2000, frameP95Ms: 20 }, overviewRpc: 'cold derived domain view on first browser fetch; canonical index already admitted',
  provenance: graphArtifactProvenance(), scenarios: [] }
let browser, server
try {
  const built = measure(() => buildGraphOverview(raw, { revision: 'synthetic-100k' }))
  const overview = measure(() => selectGraphOverview(built.value))
  assert.equal(overview.value.totals.nodes, 100000)
  assert.equal(overview.value.nodes.length, 100)
  const binding = state.ensureSession('graph-scale', { cwd: path.join(home, 'workspace'), agentPreset: 'coding' })
  const entries = Object.fromEntries(raw.nodes.map((node, i) => [node.id, { title: node.title, domain: node.domain, strength: .6,
    status: 'active', visibility: 'shared', links: i % 1000 ? [{ to: id(i - 1), kind: 'relation', source: 'auto' }] : [] }]))
  state.savePrivateIndex(binding.libraryId, { entries })
  const serviceCold = measure(() => getGraphOverview({ libraryId: binding.libraryId }))
  const hot = Array.from({ length: 10 }, () => measure(() => getGraphOverview({ libraryId: binding.libraryId })).ms)
  results.server = { syntheticNodes: 100000, syntheticEdges: raw.edges.length, pureBuildMs: built.ms, pureSelectMs: overview.ms,
    serviceColdDerivedMs: serviceCold.ms, serviceHotP95Ms: sample(hot, .95), canonicalIndex: 'already admitted by fixture write',
    clusters: serviceCold.value.totals.clusters, firstLayerNodes: serviceCold.value.nodes.length,
    cache: cacheDiagnostics()['graph-overview'] }
  assert.ok(results.server.cache.hits >= 10, 'the 100k derived model must really be reused on hot queries')
  console.log(JSON.stringify({ server: results.server }))
  const near = graph(3000)
  near.nodes.forEach((node, i) => { node.x = (i % 60) * 24; node.y = Math.floor(i / 60) * 24 })
  near.overview = true; near.mode = 'detail'
  const legacy = graph(3000)
  const large = graph(20001)
  large.overview = true
  large.nodes.forEach((node, i) => { node.x = (i % 150) * 20; node.y = Math.floor(i / 150) * 20 })
  const fixtures = { overview: serviceCold.value, near, worker: legacy, large, 'large-motion': large }
  const timings = new Map()
  server = http.createServer((req, res) => {
    const key = req.url.slice(1)
    if (key === 'bundle.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(bundle); return }
    if (key.startsWith('data/')) {
      const name = key.slice(5), start = performance.now()
      const data = name === 'overview' ? getGraphOverview({ libraryId: binding.libraryId, domain: 'coding' }) : fixtures[name]
      const body = JSON.stringify(data)
      timings.set(name, performance.now() - start)
      res.setHeader('Content-Type', 'application/json'); res.end(body); return
    }
    res.setHeader('Content-Type', 'text/html')
    res.end('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden}canvas{display:block;width:100%;height:100%;color:#202020}#tip{position:absolute;background:white;color:black}</style></head><body><canvas tabindex="0"></canvas><div id="tip" hidden></div><script src="/bundle.js"></script></body></html>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  browser = await chromium.launch({ headless: true, channel: process.env.GRAPH_BROWSER_CHANNEL || undefined })
  for (const [name, viewport, disableWorker, disableWebGL, reducedMotion = true] of [
    ['overview', { width: 1440, height: 900 }, false, false],
    ['near', { width: 1440, height: 900 }, false, false],
    ['near', { width: 390, height: 844 }, true, true],
    ['worker', { width: 1440, height: 900 }, false, false],
    ['worker', { width: 390, height: 844 }, true, true],
    ['large', { width: 1440, height: 900 }, true, false],
    ['large', { width: 390, height: 844 }, true, true],
    ['large-motion', { width: 1440, height: 900 }, true, false, false],
  ]) {
    const context = await browser.newContext({ viewport, reducedMotion: reducedMotion ? 'reduce' : 'no-preference' })
    const page = await context.newPage(), errors = []
    page.on('pageerror', error => errors.push(String(error)))
    if (disableWorker || disableWebGL) await page.addInitScript(({ disableWorker, disableWebGL }) => {
      if (disableWorker) Object.defineProperty(window, 'Worker', { value: undefined })
      if (disableWebGL) {
        const get = HTMLCanvasElement.prototype.getContext
        HTMLCanvasElement.prototype.getContext = function (type, ...args) { return type === 'webgl2' ? null : get.call(this, type, ...args) }
      }
    }, { disableWorker, disableWebGL })
    await page.goto(base)
    const first = await page.evaluate(async ({ name, base, reducedMotion }) => {
      window.paints = 0; window.signals = []; window.focuses = []; window.paintWaiter = null
      window.measuringDrag = false; window.dragTimes = []; window.dragLatencies = []; window.inputStarted = 0
      const start = performance.now(), canvas = document.querySelector('canvas')
      const graph = await (await fetch(`${base}/data/${name}`)).json()
      window.view = DshMemuGraph.createGraphView(canvas, { reducedMotion, tooltip: document.querySelector('#tip'),
        onPaint() {
          const now = performance.now()
          window.paints++; window.paintWaiter?.(now); window.paintWaiter = null
          if (window.measuringDrag) { window.dragTimes.push(now); window.dragLatencies.push(now - window.inputStarted) }
        },
        onFocus: id => window.focuses.push(id), onDiagnostic: signal => window.signals.push(signal) })
      canvas.addEventListener('pointermove', () => { window.inputStarted = performance.now() }, { capture: true })
      const painted = new Promise(resolve => { window.paintWaiter = resolve })
      window.view.update(graph)
      const at = await painted
      return { fetchParseUpdatePaintMs: at - start, nodes: graph.nodes.length, totalNodes: graph.totals?.nodes ?? graph.nodes.length }
    }, { name, base, reducedMotion })
    await page.waitForFunction(() => !window.view.diagnostics().workerPending)
    const metrics = await page.evaluate(async () => {
      const intervals = [], latencies = []
      let previous = null
      for (let i = 0; i < 70; i++) {
        const start = performance.now()
        const done = new Promise(resolve => { window.paintWaiter = resolve })
        window.view.zoom(i % 2 ? 1 / 1.02 : 1.02)
        const at = await done
        if (i >= 10) { latencies.push(at - start); if (previous !== null) intervals.push(at - previous) }
        previous = at
      }
      const canvas = document.querySelector('canvas'), data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
      let painted = 0
      for (let i = 3; i < data.length; i += 4) if (data[i]) painted++
      return { intervals, latencies, paintedPixels: painted, diagnostics: window.view.diagnostics(), signals: window.signals,
        snapshot: window.view.snapshot(), viewport: window.view.viewport() }
    })
    assert.ok(metrics.paintedPixels > 1000, `${name}: the canvas must contain real painted pixels`)
    assert.equal(metrics.snapshot.length, first.nodes)
    assert.ok(metrics.snapshot.every(node => Number.isFinite(node.x) && Number.isFinite(node.y)))
    const idleBefore = await page.evaluate(() => window.paints)
    await page.waitForTimeout(250)
    assert.equal(await page.evaluate(() => window.paints), idleBefore, `${name}: idle must be zero frames`)
    const target = metrics.snapshot.find(node => node.x > 30 && node.y > 30 && node.x < viewport.width - 30 && node.y < viewport.height - 30)
    assert.ok(target, 'a real visible hit target must exist')
    await page.mouse.move(target.x, target.y)
    await page.waitForFunction(() => !document.querySelector('#tip').hidden)
    const tooltip = await page.locator('#tip').textContent()
    assert.ok(tooltip.length > 0)
    const previousFocus = await page.evaluate(() => window.focuses.length)
    await page.mouse.click(target.x, target.y)
    assert.equal(await page.evaluate(() => window.focuses.length), previousFocus + 1)
    await page.mouse.move(target.x, target.y)
    await page.mouse.down()
    await page.evaluate(() => { window.dragStart = window.view.snapshot(); window.measuringDrag = true; window.inputStarted = performance.now() })
    await page.mouse.move(target.x + 60, target.y + 35, { steps: 45 })
    await page.evaluate(() => { window.measuringDrag = false })
    await page.locator('canvas').screenshot({ path: path.resolve(`logs/recovery-p4-${name}-${viewport.width}-drag.png`) })
    const dragPaintedPixels = await page.evaluate(() => {
      const canvas = document.querySelector('canvas'), pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
      let count = 0
      for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) count++
      return count
    })
    assert.ok(dragPaintedPixels > 1000, `${name}: the cached drag must preserve the visible graph`)
    await page.mouse.up()
    const drag = await page.evaluate(id => {
      const before = new Map(window.dragStart.map(node => [node.id, node])), after = window.view.snapshot()
      const old = before.get(id), node = after.find(node => node.id === id)
      return { samples: window.dragTimes.length, latencies: window.dragLatencies,
        intervals: window.dragTimes.slice(1).map((at, i) => at - window.dragTimes[i]),
        diagnostics: window.view.diagnostics(), fixedNodeDrag: window.view.diagnostics().fixedNodeDrag,
        unchangedOtherNodes: after.filter(node => node.id !== id && node.x === before.get(node.id).x && node.y === before.get(node.id).y).length,
        targetDx: node.x - old.x, targetDy: node.y - old.y }
    }, target.id)
    assert.ok(drag.samples >= 3, `${name}: drag must produce enough real paints to measure`)
    assert.equal(drag.fixedNodeDrag, false, `${name}: static fixed-node drag cannot stand in for local physics`)
    assert.ok(drag.diagnostics.dragCachePeakBytes <= 16 * 1024 * 1024)
    await page.waitForFunction(() => !window.view.diagnostics().localPhysics.running)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)))
    const idleAfterDrag = await page.evaluate(() => window.paints)
    await page.waitForTimeout(250)
    assert.equal(await page.evaluate(() => window.paints), idleAfterDrag, `${name}: release must return to zero idle frames`)
    const settled = await page.evaluate(() => ({ snapshot: window.view.snapshot(), diagnostics: window.view.diagnostics() }))
    const geometry = graphGeometry(settled.snapshot)
    await page.locator('canvas').press('ArrowRight')
    await page.locator('canvas').press('Escape')
    assert.equal(await page.evaluate(() => window.focuses.at(-1)), '')
    assert.deepEqual(errors, [])
    const paintFps = intervals => intervals.length * 1000 / intervals.reduce((sum, ms) => sum + ms, 0)
    const scenario = { name, viewport, disableWorker, disableWebGL, reducedMotion, ...first, rpcSerializeMs: timings.get(name),
      frameP95Ms: sample(metrics.intervals, .95), interactionPaintP95Ms: sample(metrics.latencies, .95),
      dragFrameP95Ms: sample(drag.intervals, .95), dragPaintP95Ms: sample(drag.latencies, .95), dragSamples: drag.samples,
      zoomPaintFps: paintFps(metrics.intervals), dragPaintFps: paintFps(drag.intervals),
      unchangedOtherNodes: drag.unchangedOtherNodes, fixedNodeDrag: drag.fixedNodeDrag,
      dragCachedFrames: drag.diagnostics.dragCachedFrames, dragCachePeakBytes: drag.diagnostics.dragCachePeakBytes, dragPaintedPixels,
      paintedPixels: metrics.paintedPixels, idleFrames: 0, tooltipAndKeyboard: true,
      geometry, diagnostics: settled.diagnostics, duringReleaseDiagnostics: drag.diagnostics, signals: metrics.signals }
    scenario.firstPaintTargetMet = scenario.fetchParseUpdatePaintMs < 2000
    scenario.frameTargetMet = scenario.frameP95Ms < 20 && scenario.dragFrameP95Ms < 20
    scenario.geometryTargetMet = geometry.overlaps === 0 && settled.diagnostics.localPhysics.unresolved === 0
      && !settled.diagnostics.localPhysics.capacityLimited
      && !settled.diagnostics.localPhysics.convergenceLimited
    results.scenarios.push(scenario)
    await page.locator('canvas').screenshot({ path: path.resolve(`logs/recovery-p4-${name}-${viewport.width}.png`) })
    console.log(JSON.stringify(scenario))
    await page.evaluate(() => window.view.dispose())
    await context.close()
  }
  verifyGraphArtifacts(results.provenance, bundle)
  results.provenance.unchangedAndServedBundleVerified = true
  results.targetsMet = results.server.serviceColdDerivedMs < 2000
    && results.scenarios.every(row => row.firstPaintTargetMet && row.frameTargetMet && row.geometryTargetMet)
  console.log(JSON.stringify(results, null, 2))
  if (strict && !results.targetsMet) process.exitCode = 1
} finally {
  await browser?.close()
  if (server) await new Promise(resolve => server.close(resolve))
  state.flushState()
  fs.rmSync(home, { recursive: true, force: true })
}
