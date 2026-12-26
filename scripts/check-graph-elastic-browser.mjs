import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { chromium } from 'playwright'
import { resolveBrowserLaunchOptions } from './browser-launch.mjs'
import { graphGeometry } from './graph-geometry-fixture.mjs'
import { graphArtifactProvenance, verifyGraphArtifacts } from './graph-artifact-provenance.mjs'

const nodes = [{ id: 'leader', kind: 'person', title: 'Leader', x: 0, y: 0 }], edges = []
for (let branch = 0; branch < 4; branch++) {
  let previous = nodes[0]
  for (let depth = 1; depth <= 140; depth++) {
    const angle = branch * Math.PI / 2, node = { id: `branch-${branch}-${depth}`, kind: 'memory',
      title: `Branch ${branch + 1} / ${depth}`, x: Math.cos(angle) * depth * 24, y: Math.sin(angle) * depth * 24 }
    nodes.push(node); edges.push({ from: previous.id, to: node.id, source: 'auto' }); previous = node
  }
}
nodes.push({ id: 'remote', kind: 'memory', title: 'Remote component', x: 3200, y: 3200 })
const graph = { mode: 'detail', overview: true, nodes, edges }, bundle = fs.readFileSync(new URL('../lib/webui/graph-view.bundle.js', import.meta.url))
const provenance = graphArtifactProvenance(), report = []
const server = http.createServer((req, res) => {
  if (req.url === '/bundle.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(bundle); return }
  res.setHeader('Content-Type', 'text/html')
  res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#fff}canvas{display:block;width:100%;height:100%;color:#202020}</style><canvas tabindex="0"></canvas><script src="/bundle.js"></script>')
})
let browser
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  browser = await chromium.launch(resolveBrowserLaunchOptions({ channelEnv: 'GRAPH_BROWSER_CHANNEL', defaultWindowsChannel: 'msedge' }))
  for (const [width, height, reduced] of [[1440, 900, false], [390, 844, false], [390, 844, true]]) {
    const context = await browser.newContext({ viewport: { width, height }, reducedMotion: reduced ? 'reduce' : 'no-preference' })
    const page = await context.newPage(), errors = []
    page.on('pageerror', error => errors.push(String(error)))
    await page.goto(`http://127.0.0.1:${server.address().port}`)
    await page.evaluate(graph => {
      window.paints = 0; window.samples = []; window.phase = 'initial'
      window.view = DshMemuGraph.createGraphView(document.querySelector('canvas'), {
        reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
        onPaint() {
          window.paints++
          const snapshot = window.view.snapshot()
          window.samples.push({ at: performance.now(), phase: window.phase,
            near: snapshot.find(node => node.id === 'branch-2-1')?.worldX,
            far: snapshot.find(node => node.id === 'branch-2-140')?.worldX })
        },
      })
      window.view.configure({ labels: false }); window.view.update(graph)
    }, graph)
    await page.waitForFunction(() => window.paints > 0)
    const before = await page.evaluate(() => window.view.snapshot()), root = before.find(node => node.id === 'leader')
    const original = new Map(before.map(node => [node.id, node]))
    await page.mouse.move(root.x, root.y); await page.mouse.down()
    await page.evaluate(() => { window.phase = 'drag' })
    for (let step = 1; step <= 30; step++) {
      await page.mouse.move(root.x + 58 * step / 30, root.y + 32 * step / 30)
      await page.waitForTimeout(17)
    }
    const during = await page.evaluate(() => ({ nodes: window.view.snapshot(), physics: window.view.diagnostics().localPhysics }))
    assert.equal(during.physics.topologyNodes, 561)
    const held = during.nodes.find(node => node.id === 'leader')
    assert.ok(Math.hypot(held.x - root.x - 58, held.y - root.y - 32) < .01)
    const lag = ['branch-2-1', 'branch-2-140'].map(id => {
      const node = during.nodes.find(node => node.id === id), start = original.get(id)
      return Math.hypot(node.worldX - start.worldX - held.worldX, node.worldY - start.worldY - held.worldY)
    })
    assert.ok(lag[1] > lag[0] + 1, `downstream lag must be visible: ${lag}`)
    const name = `${width}-${reduced ? 'reduce' : 'motion'}`
    await page.screenshot({ path: path.resolve(`logs/graph-elastic-${name}-drag.png`) })
    await page.evaluate(() => { window.phase = 'release' })
    await page.mouse.up()
    await page.waitForFunction(() => !window.view.diagnostics().localPhysics.running, null, { timeout: 15000 })
    const settled = await page.evaluate(() => ({ nodes: window.view.snapshot(), diagnostics: window.view.diagnostics(), paints: window.paints, samples: window.samples }))
    const drop = settled.nodes.find(node => node.id === 'leader')
    assert.deepEqual([drop.worldX, drop.worldY], [held.worldX, held.worldY])
    const moved = settled.nodes.filter(node => Math.hypot(node.worldX - original.get(node.id).worldX, node.worldY - original.get(node.id).worldY) > .1)
    assert.equal(moved.length, 561, 'every connected branch follows; the unrelated component stays still')
    const byId = new Map(settled.nodes.map(node => [node.id, node]))
    const maxEdge = Math.max(...edges.map(edge => Math.hypot(byId.get(edge.from).worldX - byId.get(edge.to).worldX, byId.get(edge.from).worldY - byId.get(edge.to).worldY)))
    assert.ok(maxEdge <= 37, `tethers must stay bounded: ${maxEdge}`)
    const geometry = graphGeometry(settled.nodes)
    assert.equal(geometry.overlaps, 0, JSON.stringify(geometry))
    assert.equal(settled.diagnostics.localPhysics.convergenceLimited, false)
    await page.waitForTimeout(300)
    assert.equal(await page.evaluate(() => window.paints), settled.paints, 'zero idle frames')
    const pixels = await page.locator('canvas').evaluate(canvas => {
      const rgba = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
      let painted = 0
      for (let i = 3; i < rgba.length; i += 4) if (rgba[i] > 80) painted++
      return painted
    })
    assert.ok(pixels > 1000); assert.deepEqual(errors, [])
    await page.screenshot({ path: path.resolve(`logs/graph-elastic-${name}-settled.png`) })
    const row = { width, height, reduced, moved: moved.length, lag, maxEdge, geometry, pixels,
      physics: settled.diagnostics.localPhysics, idleFrames: 0, samples: settled.samples }
    report.push(row); console.log(JSON.stringify({ ...row, samples: row.samples.length }))
    await context.close()
  }
  const context = await browser.newContext({ viewport: { width: 800, height: 600 } })
  const page = await context.newPage()
  await page.goto(`http://127.0.0.1:${server.address().port}`)
  await page.evaluate(() => {
    window.view = DshMemuGraph.createGraphView(document.querySelector('canvas'))
    window.view.configure({ labels: false })
    window.view.update({ mode: 'detail', overview: true, nodes: [
      { id: 'leader', kind: 'person', x: 0, y: 0 },
      { id: 'follower', kind: 'memory', x: 30, y: 0 },
    ], edges: [{ from: 'leader', to: 'follower', source: 'auto' }] })
  })
  const lengths = []
  for (let drag = 0; drag < 10; drag++) {
    const root = await page.evaluate(() => {
      const root = window.view.snapshot().find(node => node.id === 'leader')
      window.view.setViewport({ x: 400 - root.worldX, y: 300 - root.worldY, zoom: 1 })
      return window.view.snapshot().find(node => node.id === 'leader')
    })
    await page.mouse.move(root.x, root.y); await page.mouse.down()
    await page.mouse.move(root.x - 100, root.y)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const length = await page.evaluate(() => {
      const [a, b] = window.view.snapshot()
      return Math.hypot(a.worldX - b.worldX, a.worldY - b.worldY)
    })
    lengths.push(length)
    assert.ok(length <= 42.1, `rapid regrab ${drag + 1} cannot accumulate tether slack: ${length}`)
    await page.mouse.up()
  }
  await page.waitForFunction(() => !window.view.diagnostics().localPhysics.running, null, { timeout: 15000 })
  const geometry = graphGeometry(await page.evaluate(() => window.view.snapshot()))
  assert.equal(geometry.overlaps, 0)
  await page.screenshot({ path: path.resolve('logs/graph-elastic-rapid-regrabs.png') })
  const repeated = { scenario: 'rapid-regrabs', restLength: 30, maximum: 42, lengths, geometry }
  report.push(repeated); console.log(JSON.stringify(repeated))
  await context.close()
  verifyGraphArtifacts(provenance, bundle)
  fs.writeFileSync(path.resolve('logs/graph-elastic-browser-report.json'), JSON.stringify({ provenance, report }, null, 2))
} finally {
  await browser?.close()
  await new Promise(resolve => server.close(resolve))
}
