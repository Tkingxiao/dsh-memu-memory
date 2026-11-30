import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import fs from 'node:fs'
import { createForceLayout, createGraphView, DEFAULT_OPTIONS, fitCamera, zoomCamera, placeLabels } from '../lib/webui/graph-view.js'
import { denseGraph, graphGeometry } from '../scripts/graph-geometry-fixture.mjs'

const graph = (count, connected = true) => ({
  nodes: Array.from({ length: count }, (_, i) => ({ id: `n${String(i).padStart(3, '0')}`, title: `Memory ${i}`, kind: 'memory', strength: .5 })),
  edges: connected ? Array.from({ length: count - 1 }, (_, i) => ({ from: `n${String(i).padStart(3, '0')}`, to: `n${String(i + 1).padStart(3, '0')}` })) : [],
})

test('layout preserves object identity, positions and cooling on equivalent refreshed snapshots', () => {
  const data = graph(30), before = structuredClone(data), layout = createForceLayout()
  layout.update(data); layout.settle()
  const node = layout.nodes[0], position = { x: node.x, y: node.y }, alpha = layout.alpha
  assert.equal(layout.update(structuredClone(data)), false)
  assert.equal(layout.nodes[0], node)
  assert.equal(node.x, position.x); assert.equal(node.y, position.y)
  assert.equal(layout.alpha, alpha)
  assert.equal(layout.active, false, 'a settled layout must stop integrating')
  assert.deepEqual(data, before, 'the RPC snapshot must never be mutated')
  layout.update({ nodes: data.nodes.slice(0, 4), edges: data.edges.slice(0, 3) })
  layout.update(data)
  assert.equal(layout.nodes[0], node, 'positions live in the cache, not in the snapshot objects')
  layout.dispose()
})

test('a mostly-fresh classic refresh cannot reset an active local drag position or journal', () => {
  const layout = createForceLayout({ workerThreshold: 5 })
  layout.update({ ...graph(5), mode: 'classic' })
  const session = layout.beginLocalDrag('n000')
  layout.moveLocalDrag(500, 350)
  const root = layout.nodeById('n000')
  assert.deepEqual([root.x, root.y], [500, 350])
  layout.update({ ...graph(25), mode: 'classic' })
  assert.equal(layout.localSession, session)
  assert.deepEqual([root.x, root.y, root.fx, root.fy], [500, 350, 500, 350],
    'the incoming snapshot must not rerun layoutFlower over the held node')
  layout.cancelLocalDrag()
  assert.equal(root.x, session.saved.get(root).x)
  assert.equal(root.y, session.saved.get(root).y)
  layout.dispose()
})

test('disconnected 200-node layout stays finite, separated and framed without boundary clamping', () => {
  const layout = createForceLayout()
  layout.update(graph(200, false)); layout.settle(300)
  const camera = fitCamera(layout.nodes, 340, 380)
  for (const n of layout.nodes) {
    assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y))
    const x = n.x * camera.k + camera.x, y = n.y * camera.k + camera.y
    assert.ok(x > 30 && x < 310 && y > 30 && y < 350)
  }
  for (let i = 0; i < layout.nodes.length; i++) for (let j = i + 1; j < layout.nodes.length; j++) {
    const a = layout.nodes[i], b = layout.nodes[j]
    assert.ok(Math.hypot(a.x - b.x, a.y - b.y) > a.radius + b.radius, 'nodes must not overlap')
  }
  layout.dispose()
})

test('invalid/self edges are ignored, all unique nodes retained, node order deterministic', () => {
  const data = graph(250, false)
  data.edges.push({ from: 'missing', to: 'n000' }, { from: 'n000', to: 'n000' })
  const a = createForceLayout(), b = createForceLayout()
  a.update(data)
  b.update({ nodes: [...data.nodes, data.nodes[0]].reverse(), edges: [] })
  assert.equal(a.nodes.length, 250); assert.equal(b.nodes.length, 250); assert.equal(a.edges.length, 0)
  a.settle(); b.settle()
  assert.deepEqual(a.nodes.map(n => [n.id, n.x, n.y]), b.nodes.map(n => [n.id, n.x, n.y]),
    'the jitter must be deterministic, never Math.random')
  a.dispose(); b.dispose()
})

test('zoom keeps the cursor world point fixed and clamps extreme scales', () => {
  const camera = { x: 100, y: 80, k: .8 }, point = { x: 350, y: 210 }
  for (const factor of [.0001, .8, 1.25, 10000]) {
    const next = zoomCamera(camera, factor, point)
    assert.ok(Math.abs((point.x - camera.x) / camera.k - (point.x - next.x) / next.k) < 1e-8)
    assert.ok(Math.abs((point.y - camera.y) / camera.k - (point.y - next.y) / next.k) < 1e-8)
    assert.ok(next.k >= .06 && next.k <= 5)
  }
})

test('classic graphs above the worker threshold use the original circular layout and keep every node at minimum zoom', () => {
  const data = { ...graph(3405, false), mode: 'classic' }
  const h = harness()
  h.view.update(data); h.flush()
  const positions = h.view.snapshot()
  assert.equal(positions.length, data.nodes.length)
  assert.ok(new Set(positions.map(node => node.worldX)).size > 1000, 'positions must not form the new rectangular grid')
  assert.equal(h.view.diagnostics().workerPending, false, 'the grid prelayout worker must not overwrite the circular layout')
  assert.ok(positions.every(node => node.x > 10 && node.x < 590 && node.y > 10 && node.y < 390))
  h.view.zoom(1e-9); h.flush()
  assert.equal(h.view.snapshot().length, data.nodes.length)
  assert.equal(h.arcs.length, data.nodes.length, 'distant nodes remain visible circular points')
  h.view.update(structuredClone(data)); h.flush()
  assert.deepEqual(h.view.snapshot().map(node => [node.worldX, node.worldY]), positions.map(node => [node.worldX, node.worldY]))
  h.view.dispose()
})

test('classic fit and minimum zoom can frame a graph larger than the old fixed zoom floor', () => {
  const h = harness(), data = { mode: 'classic', nodes: [
    { id: 'left', kind: 'memory', x: -100000, y: 0 }, { id: 'right', kind: 'person', x: 100000, y: 0 },
  ], edges: [] }
  h.view.update(data); h.flush()
  const fitted = h.view.snapshot(), saved = h.view.viewport()
  assert.ok(saved.zoom < .06)
  assert.ok(fitted.every(node => node.x >= 40 && node.x <= 560))
  h.view.zoom(1e-9); h.flush()
  assert.ok(h.view.snapshot().every(node => node.x > 100 && node.x < 500))
  assert.equal(h.view.setViewport(saved), true)
  assert.deepEqual(h.view.snapshot(), fitted)
  h.emit('pointerdown', fitted[0].x + 5, fitted[0].y)
  h.emit('pointerup', fitted[0].x + 5, fitted[0].y)
  assert.deepEqual(h.focuses, ['left'], 'screen hit targets remain usable below the old zoom floor')
  h.view.dispose()
})

test('small classic graphs retain the original flower layout and settling behavior', () => {
  const data = graph(30), old = harness(), classic = harness()
  old.view.update(data); classic.view.update({ ...data, overview: true, mode: 'classic' })
  old.flush(); classic.flush()
  assert.deepEqual(classic.view.snapshot(), old.view.snapshot())
  old.view.dispose(); classic.view.dispose()
})

test('labels neither overlap each other nor node obstacles and remain inside canvas', () => {
  const candidates = Array.from({ length: 50 }, (_, i) => ({
    x: 40 + i % 8 * 40, y: 40 + Math.floor(i / 8) * 40, radius: 5, textWidth: 90,
  }))
  const obstacles = candidates.map(c => ({ x: c.x - 7, y: c.y - 7, width: 14, height: 14 }))
  const labels = placeLabels(candidates, obstacles, 360, 360)
  assert.ok(labels.length > 0 && labels.length < candidates.length)
  const intersect = (a, b) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
  for (let i = 0; i < labels.length; i++) {
    const a = labels[i].box
    assert.ok(a.x >= 5 && a.x + a.width <= 355 && a.y >= 5 && a.y + a.height <= 355)
    for (const b of obstacles) assert.equal(intersect(a, b), false)
    for (const b of labels.slice(i + 1)) assert.equal(intersect(a, b.box), false)
  }
})

test('pin/unpin/relayout/unpinAll keep the physics state coherent', () => {
  const layout = createForceLayout()
  const data = graph(12)
  layout.update(data); layout.settle(120)
  layout.pin('n000', 321, 123)
  assert.equal(layout.nodes[0].fx, 321); assert.equal(layout.nodes[0].x, 321)
  assert.equal(layout.nodes[0].fy, 123); assert.equal(layout.nodes[0].y, 123)
  layout.tick()
  assert.equal(layout.nodes[0].x, 321, 'a pinned node is never moved by forces')
  layout.update(structuredClone(data))
  assert.equal(layout.nodes[0].x, 321, 'a heartbeat refresh must not drop the pin')
  layout.unpin('n000')
  assert.equal(layout.nodes[0].fx, null); assert.equal(layout.nodes[0].fy, null)
  layout.pin('n001', 10, 10); layout.pin('n002', 20, 20)
  layout.unpinAll()
  assert.ok(layout.nodes.every(node => node.fx == null && node.fy == null))
  layout.relayout(); layout.settle(120)
  assert.ok(layout.nodes.every(node => Number.isFinite(node.x) && Number.isFinite(node.y) && node.fx == null))
  assert.equal(layout.edges.length, 11)
  layout.dispose()
})

test('relayout cools down and separates instead of shoving nodes forever', () => {
  // 「缩到最小 → 重新布局 → 打架」的回归：硬分离阈值以前写成 24 / viewScale，
  // k≈.06 时等于要求 400 世界像素间距，每帧互推、永不收敛。现在只看半径，
  // 物理也拿不到相机（setScale 已删），缩放再小也不会改变力的量级。
  assert.equal('setScale' in createForceLayout(), false, 'the physics must never be handed the camera scale')
  const layout = createForceLayout()
  layout.update(graph(60))
  layout.relayout()
  let previous = Infinity
  for (let window = 0; window < 6; window++) {
    const before = layout.nodes.map(node => [node.x, node.y])
    for (let i = 0; i < 20; i++) layout.tick()
    let maxMove = 0
    layout.nodes.forEach((node, i) => { maxMove = Math.max(maxMove, Math.hypot(node.x - before[i][0], node.y - before[i][1])) })
    assert.ok(maxMove < previous, `window ${window} must move less than the one before (${maxMove} >= ${previous})`)
    previous = maxMove
  }
  assert.ok(previous < 4, `a cooled relayout must stop shoving, saw ${previous}px per window`)
  for (let i = 0; i < layout.nodes.length; i++) for (let j = i + 1; j < layout.nodes.length; j++) {
    const a = layout.nodes[i], b = layout.nodes[j]
    assert.ok(Math.hypot(a.x - b.x, a.y - b.y) > a.radius + b.radius, 'relayout must not leave nodes overlapping')
  }
  layout.dispose()
})

test('configure maps all three force sliders and reheats without ever going non-finite', () => {
  assert.equal(DEFAULT_OPTIONS.center, 0, 'center force is off by default')
  assert.equal(DEFAULT_OPTIONS.clusterScope, true)
  const layout = createForceLayout()
  layout.update(graph(40)); layout.settle(80)
  const cooled = layout.alpha
  layout.configure({ repulsion: 300, distance: 180, center: 2 })
  assert.ok(layout.alpha > cooled)
  for (let i = 0; i < 200; i++) layout.tick()
  assert.ok(layout.nodes.every(node => Number.isFinite(node.x) && Number.isFinite(node.y)))
  layout.dispose()
})

test('drag scope freezes other clusters and repels the dragged one from them', () => {
  // 两簇各 12 节点，链状相连；A 在左，B 在右，互不连通。
  const nodes = [], edges = []
  for (let group = 0; group < 2; group++) for (let i = 0; i < 12; i++) {
    const id = `${group}-${String(i).padStart(2, '0')}`
    nodes.push({ id, title: id, kind: 'memory' })
    if (i) edges.push({ from: `${group}-${String(i - 1).padStart(2, '0')}`, to: id })
  }
  const layout = createForceLayout()
  layout.update({ nodes, edges })
  // 手动把两簇分开（布局原长由首次见到的距离决定，这里覆盖成稳定值）。
  layout.nodes.forEach((node, i) => { node.x = i < 12 ? -260 + i * 8 : 260 + (i - 12) * 8; node.y = i < 12 ? 0 : 40; node.fx = null; node.fy = null })
  layout.edges.forEach(edge => { edge.baseLen = 12 })
  layout.settle(80)
  const frozen = layout.nodes.slice(12).map(node => ({ id: node.id, x: node.x, y: node.y }))
  const dragged = layout.nodes[0]
  const scope = layout.startDragScope(dragged.id)
  assert.ok(scope?.ids.size === 12, 'the drag scope is exactly one connected component')
  assert.ok(!scope.ids.has(layout.nodes[12].id))
  const centerX = frozen.reduce((sum, n) => sum + n.x, 0) / frozen.length
  const centerY = frozen.reduce((sum, n) => sum + n.y, 0) / frozen.length
  // 把整簇硬塞到冻结簇中心：靠单向斥力把活动簇推开，冻结簇自身只当障碍。
  layout.reheat(.9)
  for (let i = 0; i < scope.members.length; i++) {
    const member = scope.members[i]
    if (member === dragged) continue
    member.x = centerX + (i % 4) * 4 - 6
    member.y = centerY + Math.floor(i / 4) * 4 - 6
    member.vx = 0; member.vy = 0
  }
  // 落点放在冻结簇包围盒之外：pin 节点优先跟手，不能被硬分离挪动。
  layout.pin(dragged.id, Math.max(...frozen.map(n => n.x)) + 60, centerY)
  for (let i = 0; i < 80; i++) layout.tick()
  layout.setDragging(false)
  for (let i = 0; i < 20; i++) layout.tick()
  // 100 ticks 内 alpha 仍高于 .05，作用域未解除，其他簇必须一像素都不动。
  for (const before of frozen) {
    const after = layout.nodeById(before.id)
    assert.equal(after.x, before.x, 'frozen clusters must not move at all')
    assert.equal(after.y, before.y)
  }
  let min = Infinity
  for (const a of scope.members) for (const b of frozen) min = Math.min(min, Math.hypot(a.x - b.x, a.y - b.y))
  assert.ok(min > 12, `clusters must not overlap (min distance ${min.toFixed(1)} world px)`)
  layout.dispose()
})

function harness(reducedMotion = true, controllerOptions = {}, createView = createGraphView) {
  const handlers = new Map(), windowHandlers = new Map(), frames = new Map(), arcs = [], focuses = [], texts = []
  let id = 0, paints = 0
  const ctx = new Proxy({
    arc(x, y, radius) { arcs.push({ x, y, radius }) },
    measureText(text) { return { width: text.length * 7 } },
    clearRect() { paints++; arcs.length = 0; texts.length = 0 },
    fillText(text) { texts.push(String(text)) },
  }, { get(target, key) { return key in target ? target[key] : () => {} } })
  const win = {
    requestAnimationFrame(fn) { frames.set(++id, fn); return id },
    cancelAnimationFrame(id) { frames.delete(id) },
    addEventListener(type, fn) { windowHandlers.set(type, fn) },
    removeEventListener(type) { windowHandlers.delete(type) },
    getComputedStyle: () => ({ color: '#202020', getPropertyValue: () => '#ffffff' }),
    devicePixelRatio: 2,
  }
  const captures = new Set()
  const canvas = {
    style: {}, ownerDocument: { defaultView: win, documentElement: {} },
    getContext: () => ctx, getBoundingClientRect: () => ({ left: 0, top: 0, width: 600, height: 400 }),
    focus() {},
    setPointerCapture(id) { captures.add(id) },
    hasPointerCapture: id => captures.has(id),
    releasePointerCapture(id) { captures.delete(id) },
    addEventListener(type, fn) { handlers.set(type, fn) },
    removeEventListener(type) { handlers.delete(type) },
  }
  const view = createView(canvas, { onFocus: id => focuses.push(id), reducedMotion, ...controllerOptions })
  let frameTime = 0
  const flush = (elapsed = 1000 / 60) => {
    const pending = [...frames.values()]; frames.clear()
    frameTime += elapsed
    for (const fn of pending) fn(frameTime)
  }
  const emit = (type, x, y, extra = {}) => handlers.get(type)?.({
    type, clientX: x, clientY: y, button: 0, pointerId: 1, pointerType: 'mouse', preventDefault() {}, ...extra,
  })
  return { view, flush, emit, arcs, texts, frames, focuses, handlers, windowHandlers, canvas, getPaints: () => paints }
}

test('view snapshots retain multiple clusters and entities beyond the first 200 nodes', () => {
  const data = graph(250, false)
  for (let i = 0; i < 249; i++) {
    if (i !== 119) data.edges.push({ from: data.nodes[i].id, to: data.nodes[i + 1].id })
  }
  for (const [id, from] of [['ent-first', 'n119'], ['ent-last', 'n249']]) {
    data.nodes.push({ id, title: id, kind: 'person', strength: .5 })
    data.edges.push({ from, to: id })
  }
  const h = harness()
  h.view.update(data); h.flush()
  const snapshot = h.view.snapshot()
  assert.equal(snapshot.length, 252)
  assert.deepEqual(new Set(snapshot.map(node => node.id)), new Set(data.nodes.map(node => node.id)))
  for (const id of ['ent-first', 'ent-last']) {
    const entity = snapshot.find(node => node.id === id)
    assert.equal(entity.degree, 1, 'late entity links must survive canvas ingestion')
    assert.ok(Number.isFinite(entity.x) && Number.isFinite(entity.y))
  }
  h.view.update({ nodes: [...data.nodes, data.nodes[0]].reverse(), edges: [...data.edges].reverse() }); h.flush()
  assert.deepEqual(h.view.snapshot(), snapshot, 'equivalent refreshed input preserves every node and its position')
  h.view.dispose()
})

test('the detailed layer actually paints labels and the label switch silences them', () => {
  const h = harness()
  h.view.update(graph(10)); h.flush()
  assert.ok(h.texts.length > 0, 'labels must reach fillText (radius/textWidth must be finite)')
  assert.ok(h.texts.length <= 10, 'labels must never be painted more often than there are nodes')
  h.view.configure({ labels: false }); h.flush()
  assert.equal(h.texts.length, 0)
  h.view.dispose()
})

test('left drag never locks the node; right click toggles the pin; refresh preserves position', () => {
  const h = harness()
  h.view.update(graph(1)); h.flush()
  const p = { ...h.arcs[0] }
  h.emit('pointerdown', p.x, p.y)
  h.emit('pointermove', p.x + 70, p.y + 25)
  h.view.update(graph(1))
  h.flush()
  assert.equal(h.arcs[0].x, p.x + 70); assert.equal(h.arcs[0].y, p.y + 25)
  h.emit('pointerup', p.x + 70, p.y + 25); h.flush()
  assert.deepEqual(h.focuses, [], 'a drag must never focus/refetch')
  assert.equal(h.view.isPinned('n000'), false, 'a left drag must not pin the node')
  // 松手后位置留在落点，心跳刷新不把它拽回。
  for (let i = 0; i < 3; i++) { h.view.update(graph(1)); h.flush() }
  assert.equal(h.arcs[0].x, p.x + 70); assert.equal(h.arcs[0].y, p.y + 25)
  h.emit('pointerdown', p.x + 70, p.y + 25)
  h.emit('pointerup', p.x + 70, p.y + 25)
  assert.deepEqual(h.focuses, ['n000'], 'a click without movement still focuses')
  // 右键 = 锁定 / 解除，左键从不产生固定点。
  h.emit('contextmenu', p.x + 70, p.y + 25); h.flush()
  assert.equal(h.view.isPinned('n000'), true, 'right click pins the node')
  assert.equal(h.view.pinnedCount(), 1)
  assert.equal(h.arcs[0].x, p.x + 70, 'pinning must not teleport the node')
  h.emit('contextmenu', p.x + 70, p.y + 25); h.flush()
  assert.equal(h.view.isPinned('n000'), false, 'right click again unpins')
  assert.equal(h.view.pinnedCount(), 0)
  h.view.dispose()
  assert.equal(h.handlers.size, 0); assert.equal(h.frames.size, 0); assert.equal(h.windowHandlers.size, 0)
})

test('ordinary node drag elastically moves its flower component and anchors only the grabbed node', () => {
  const h = harness(true)
  h.view.update(graph(30)); h.flush()
  const before = h.view.snapshot(), root = before.find(node => node.id === 'n000')
  h.emit('pointerdown', root.x, root.y)
  h.emit('pointermove', root.x + 46, root.y + 24)
  h.flush()
  h.emit('pointerup', root.x + 46, root.y + 24); h.flush()
  const after = new Map(h.view.snapshot().map(node => [node.id, node]))
  const moved = before.filter(node => node.id !== 'n000'
    && Math.hypot(after.get(node.id).worldX - node.worldX, after.get(node.id).worldY - node.worldY) > .01)
  assert.ok(moved.length > 0, 'connected neighbors should follow through their springs')
  assert.equal(after.get('n000').anchored, true)
  assert.equal(after.get('n000').pinned, false, 'left drag is an anchor, not an explicit right-click pin')
  assert.equal(after.get('n000').positionFixed, true)
  assert.ok(after.size > 1 && [...after.values()].filter(node => node.positionFixed).length === 1,
    'the component remains flexible and only the drop is fixed')
  h.view.dispose()
})

test('lost pointer capture does not cancel a held drag before pointerup', () => {
  const h = harness(true)
  h.view.update(graph(20)); h.flush()
  const root = h.view.snapshot().find(node => node.id === 'n000')
  h.emit('pointerdown', root.x, root.y)
  h.emit('pointermove', root.x + 20, root.y + 10)
  h.emit('lostpointercapture', root.x + 20, root.y + 10, { buttons: 1, pressure: .5 })
  h.emit('pointermove', root.x + 42, root.y + 18)
  h.emit('pointerup', root.x + 42, root.y + 18)
  const drop = h.view.snapshot().find(node => node.id === 'n000')
  assert.equal(drop.x, root.x + 42)
  assert.equal(drop.y, root.y + 18)
  assert.equal(drop.anchored, true)
  assert.deepEqual(h.focuses, [])
  h.view.dispose()
})

test('window pointer fallback completes a drag when recapturing the pointer fails', () => {
  const h = harness(true)
  h.view.update(graph(600)); h.flush()
  const root = h.view.snapshot().find(node => node.id === 'n000')
  h.emit('pointerdown', root.x, root.y)
  h.emit('pointermove', root.x + 20, root.y + 10)
  h.canvas.setPointerCapture = () => { throw new Error('capture unavailable') }
  h.canvas.releasePointerCapture(1)
  h.emit('lostpointercapture', root.x + 20, root.y + 10, { buttons: 1, pressure: .5 })
  const event = (type, x, y) => ({ type, clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 1,
    pointerType: 'mouse', pressure: .5, preventDefault() {} })
  h.windowHandlers.get('pointermove')(event('pointermove', root.x + 38, root.y + 16))
  h.windowHandlers.get('pointerup')(event('pointerup', root.x + 38, root.y + 16))
  const drop = h.view.snapshot().find(node => node.id === 'n000')
  assert.equal(drop.x, root.x + 38)
  assert.equal(drop.y, root.y + 16)
  assert.equal(drop.anchored, true)
  h.flush()
  assert.equal(h.frames.size, 0, 'reduced-motion local physics completes synchronously without a frame loop')
  h.view.dispose()
})

test('changing graph position scope cancels the old gesture before same-id nodes are replaced', () => {
  const h = harness(true), first = { ...graph(30), positionScope: 'scope-a' }
  h.view.update(first); h.flush()
  const root = h.view.snapshot().find(node => node.id === 'n000')
  h.emit('pointerdown', root.x, root.y); h.emit('pointermove', root.x + 60, root.y + 30)
  h.view.update({ ...graph(30), positionScope: 'scope-b' }); h.flush()
  const fresh = h.view.snapshot()
  h.emit('keydown', 0, 0, { key: 'Escape' }); h.flush()
  assert.deepEqual(h.view.snapshot(), fresh, 'Escape must not replay a prior scope journal into the new graph')
  h.view.dispose()
})

test('dragging an already pinned node keeps the lock at the new position', () => {
  const h = harness()
  h.view.update(graph(1)); h.flush()
  const p = { ...h.arcs[0] }
  h.emit('contextmenu', p.x, p.y); h.flush()
  assert.equal(h.view.isPinned('n000'), true)
  h.emit('pointerdown', p.x, p.y)
  h.emit('pointermove', p.x + 40, p.y + 10)
  h.emit('pointerup', p.x + 40, p.y + 10); h.flush()
  assert.equal(h.view.isPinned('n000'), true, 'an existing lock survives a left drag')
  assert.equal(h.arcs[0].x, p.x + 40)
  h.view.dispose()
})

test('pan/zoom and equivalent refresh never re-fit the camera; cancelled pointer never clicks', () => {
  const h = harness()
  h.view.update(graph(1)); h.flush()
  const before = { ...h.arcs[0] }
  h.emit('pointerdown', 30, 30); h.emit('pointermove', 70, 60); h.emit('pointerup', 70, 60); h.flush()
  assert.equal(h.arcs[0].x, before.x + 40); assert.equal(h.arcs[0].y, before.y + 30)
  h.view.zoom(.8); h.flush()
  const zoomed = { ...h.arcs[0] }
  h.view.update(graph(1)); h.flush()
  assert.deepEqual(h.arcs[0], zoomed)
  h.emit('pointerdown', zoomed.x, zoomed.y); h.emit('pointercancel', zoomed.x, zoomed.y)
  assert.deepEqual(h.focuses, [])
  h.view.dispose()
})

test('setViewport restores a real camera snapshot silently and preserves scoped pins and anchors', () => {
  const events = [], zooms = [], h = harness(true, { onViewport: value => events.push(value), onZoom: value => zooms.push(value) })
  const data = { ...graph(3, false), positionScope: 'camera-scope' }
  data.nodes.forEach((node, i) => { node.x = i * 100; node.y = 0 })
  h.view.update(data); h.flush()
  const [pin, anchor] = h.view.snapshot()
  h.emit('contextmenu', pin.x, pin.y); h.flush()
  h.emit('pointerdown', anchor.x, anchor.y); h.emit('pointermove', anchor.x + 30, anchor.y + 10)
  h.emit('pointerup', anchor.x + 30, anchor.y + 10)
  for (let i = 0; i < 60 && h.frames.size; i++) h.flush()
  const saved = h.view.viewport(), expected = h.view.snapshot()
  assert.equal(expected[0].pinned, true); assert.equal(expected[1].anchored, true)
  h.view.update({ ...data, nodes: data.nodes.slice(0, 1) }); h.view.fit(); h.flush()
  h.view.update(data); h.view.zoom(.5); h.flush()
  const before = h.view.snapshot(), diagnostics = h.view.diagnostics(), count = events.length, paints = h.getPaints()
  assert.equal(h.view.setViewport(saved), true)
  assert.deepEqual(h.view.diagnostics(), diagnostics, 'camera restore cannot reset or reheat physics')
  assert.equal(events.length, count, 'restore cannot echo onViewport and refetch the graph')
  assert.equal(zooms.at(-1), saved.zoom)
  const restored = h.view.snapshot()
  restored.forEach((node, i) => {
    assert.ok(Math.hypot(node.x - expected[i].x, node.y - expected[i].y) < 1e-8)
    for (const key of ['worldX', 'worldY', 'positionFixed', 'anchored', 'pinned']) assert.equal(node[key], before[i][key])
  })
  assert.equal(h.frames.size, 1); h.flush()
  assert.equal(h.getPaints(), paints + 1); assert.equal(h.frames.size, 0)
  assert.equal(h.view.setViewport(h.view.viewport()), true)
  assert.equal(h.frames.size, 0, 'an identical snapshot is a no-op')
  h.view.update(data); h.flush()
  assert.deepEqual(h.view.snapshot(), restored, 'same-scope refresh retains positions after restoring the camera')
  h.view.update({ ...data, positionScope: 'different-permission' }); h.flush()
  assert.equal(h.view.pinnedCount(), 0, 'camera restore cannot carry pins into another position scope')
  h.view.dispose()
  assert.equal(h.view.setViewport(saved), false); assert.equal(h.frames.size, 0)
})

test('setViewport validates finite coordinates and zoom atomically, including overflow and degenerate extents', () => {
  const events = [], zooms = [], h = harness(true, { onViewport: value => events.push(value), onZoom: value => zooms.push(value) })
  h.view.update(graph(1)); h.flush()
  const bbox = { minX: -10, minY: -20, maxX: 590, maxY: 380 }
  for (const bad of [null, undefined, [], {}, { zoom: 1 }, { x: 0, y: 0, zoom: '1' },
    ...[NaN, Infinity, -Infinity, 0, -.1, .059, 5.001].map(zoom => ({ x: 0, y: 0, zoom })),
    ...[NaN, Infinity, -Infinity, '0', null, undefined].flatMap(n => [{ x: n, y: 0, zoom: 1 }, { x: 0, y: n, zoom: 1 }]),
    { bbox: null, zoom: 1 }, { bbox: [], zoom: 1 }, { bbox: {}, zoom: 1 },
    { bbox: { ...bbox, minX: NaN }, zoom: 1 }, { bbox: { ...bbox, maxY: Infinity }, zoom: 1 },
    { bbox: { ...bbox, minY: '0' }, zoom: 1 }, { bbox: { ...bbox, maxX: -10 }, zoom: 1 },
    { bbox: { ...bbox, maxY: -30 }, zoom: 1 }, { bbox, x: 0, y: 0, zoom: 1 },
    { bbox: { minX: 1e308, minY: 0, maxX: 1.1e308, maxY: 1 }, zoom: 5 },
    { x: 1e308, y: 0, zoom: .06 }, { x: 1e300, y: 0, zoom: 1 }]) {
    const viewport = h.view.viewport(), nodes = h.view.snapshot(), diagnostics = h.view.diagnostics()
    const eventCount = events.length, zoomCount = zooms.length
    assert.equal(h.view.setViewport(bad), false, `must reject ${JSON.stringify(bad)}`)
    assert.deepEqual(h.view.viewport(), viewport); assert.deepEqual(h.view.snapshot(), nodes)
    assert.deepEqual(h.view.diagnostics(), diagnostics); assert.equal(h.frames.size, 0)
    assert.equal(events.length, eventCount); assert.equal(zooms.length, zoomCount)
  }
  for (const zoom of [.06, 5]) {
    assert.equal(h.view.setViewport({ x: 15, y: -25, zoom }), true)
    assert.equal(h.view.viewport().zoom, zoom)
    assert.equal(h.view.viewport().bbox.minX, -15 / zoom); assert.equal(h.view.viewport().bbox.minY, 25 / zoom)
    h.flush(); assert.equal(h.frames.size, 0)
  }
  const saved = h.view.viewport()
  h.canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 900, height: 700 })
  h.windowHandlers.get('resize')(); h.flush()
  assert.equal(h.view.setViewport(saved), true); h.flush()
  const resized = h.view.viewport()
  assert.equal(resized.zoom, saved.zoom); assert.equal(resized.bbox.minX, saved.bbox.minX); assert.equal(resized.bbox.minY, saved.bbox.minY)
  assert.equal(resized.bbox.maxX - resized.bbox.minX, 900 / saved.zoom)
  assert.equal(resized.bbox.maxY - resized.bbox.minY, 700 / saved.zoom)
  h.view.dispose()
})

test('setViewport rebases active local and rigid drags without changing their physics scope or drop', () => {
  for (const rigid of [false, true]) {
    const h = harness(false), data = denseGraph(500)
    h.view.update(data); h.flush()
    const p = h.view.snapshot().find(node => node.degree >= 20 && node.x > 50 && node.y > 50 && node.x < 500 && node.y < 300)
    assert.ok(p)
    h.emit('pointerdown', p.x, p.y, { shiftKey: rigid }); h.emit('pointermove', p.x + 20, p.y + 10); h.flush()
    const before = h.view.snapshot(), diagnostics = h.view.diagnostics(), root = before.find(node => node.id === p.id)
    assert.equal(h.view.setViewport({ x: 35, y: -15, zoom: .8 }), true)
    assert.deepEqual(h.view.diagnostics().localPhysics, diagnostics.localPhysics)
    const after = h.view.snapshot()
    after.forEach((node, i) => {
      for (const key of ['worldX', 'worldY', 'positionFixed', 'anchored', 'pinned']) assert.equal(node[key], before[i][key])
    })
    h.emit('pointermove', p.x + 20, p.y + 10)
    let moved = h.view.snapshot().find(node => node.id === p.id)
    assert.ok(Math.hypot(moved.worldX - root.worldX, moved.worldY - root.worldY) < 1e-8, 'the same pointer must not teleport the root')
    h.emit('pointermove', p.x + 28, p.y + 14)
    moved = h.view.snapshot().find(node => node.id === p.id)
    assert.ok(Math.abs(moved.worldX - root.worldX - 10) < 1e-8); assert.ok(Math.abs(moved.worldY - root.worldY - 5) < 1e-8)
    h.emit('pointerup', p.x + 28, p.y + 14)
    const released = h.view.diagnostics().localPhysics
    assert.equal(h.view.setViewport({ x: 10, y: 20, zoom: 1 }), true)
    assert.deepEqual(h.view.diagnostics().localPhysics, released, 'released collision relaxation must retain its session')
    for (let i = 0; i < 240 && h.frames.size; i++) h.flush()
    const drop = h.view.snapshot().find(node => node.id === p.id)
    assert.equal(drop.worldX, moved.worldX); assert.equal(drop.worldY, moved.worldY); assert.equal(drop.anchored, true)
    assert.equal(h.frames.size, 0); h.view.dispose()
  }
})

test('setViewport rebases active pan and pinch cameras without a jump or viewport echo', () => {
  const events = [], h = harness(true, { onViewport: value => events.push(value) })
  h.view.update(graph(1)); h.flush()
  h.emit('pointerdown', 10, 10); h.emit('pointermove', 30, 25)
  let count = events.length
  assert.equal(h.view.setViewport({ x: 60, y: 40, zoom: 1 }), true)
  assert.equal(events.length, count)
  const panned = h.view.viewport()
  h.emit('pointermove', 30, 25); assert.deepEqual(h.view.viewport(), panned)
  h.emit('pointermove', 42, 34)
  assert.equal(h.view.viewport().bbox.minX, -72); assert.equal(h.view.viewport().bbox.minY, -49)
  h.emit('pointerup', 42, 34)
  h.emit('pointerdown', 0, 0, { pointerType: 'touch' })
  h.emit('pointerdown', 100, 0, { pointerType: 'touch', pointerId: 2 })
  h.emit('pointermove', 120, 0, { pointerType: 'touch', pointerId: 2 })
  count = events.length
  assert.equal(h.view.setViewport({ x: 10, y: 20, zoom: .7 }), true)
  assert.equal(events.length, count)
  const pinched = h.view.viewport()
  h.emit('pointermove', 120, 0, { pointerType: 'touch', pointerId: 2 })
  assert.deepEqual(h.view.viewport(), pinched)
  h.emit('pointerup', 0, 0); h.emit('pointerup', 120, 0, { pointerId: 2 }); h.flush()
  assert.equal(h.frames.size, 0); assert.deepEqual(h.focuses, [])
  h.view.dispose()
})

test('setViewport cancels stale prelayout refits, while invalid restoration leaves the pending worker intact', () => {
  const h = harness(), win = h.canvas.ownerDocument.defaultView, timers = new Map()
  let worker, request, timerId = 0
  win.Worker = class {
    constructor() { worker = this }
    postMessage(value) { request = value }
    terminate() {}
  }
  win.Blob = class {}
  win.URL = { createObjectURL: () => 'blob:layout-test', revokeObjectURL() {} }
  win.setTimeout = fn => { timers.set(++timerId, fn); return timerId }
  win.clearTimeout = id => timers.delete(id)
  h.view.update(graph(501)); h.flush()
  assert.equal(h.view.diagnostics().workerPending, true); assert.equal(timers.size, 1)
  assert.equal(h.view.setViewport({ zoom: 0, x: 1, y: 1 }), false)
  assert.equal(h.view.diagnostics().workerPending, true); assert.equal(timers.size, 1)
  assert.equal(h.view.setViewport({ zoom: 1, x: 1, y: 1 }), true); h.flush()
  const viewport = h.view.viewport(), nodes = h.view.snapshot()
  assert.equal(h.view.diagnostics().workerPending, false); assert.equal(timers.size, 0)
  worker.onmessage({ data: { serial: request.serial, positions: new Float64Array(1002).fill(10000) } })
  assert.deepEqual(h.view.viewport(), viewport); assert.deepEqual(h.view.snapshot(), nodes); assert.equal(h.frames.size, 0)
  h.view.update(graph(502)); h.flush()
  assert.equal(h.view.diagnostics().workerPending, true)
  assert.equal(h.view.setViewport(h.view.viewport()), true)
  assert.equal(h.view.diagnostics().workerPending, false); assert.equal(timers.size, 0); assert.equal(h.frames.size, 0)
  h.view.dispose()
})

test('dense hit targets choose the closest node, not the last node in draw order', () => {
  const h = harness()
  h.view.update(graph(2)); h.view.zoom(.04); h.flush()
  const p = h.arcs[0], other = h.arcs[1]
  assert.ok(Math.hypot(other.x - p.x, other.y - p.y) < 10)
  h.emit('pointerdown', p.x, p.y); h.emit('pointerup', p.x, p.y)
  assert.deepEqual(h.focuses, ['n000'])
  h.view.dispose()
})

test('pinch does not trigger focus and reduced-motion/paused views do not run an idle animation loop', () => {
  const h = harness()
  h.view.update(graph(10)); h.flush()
  assert.equal(h.frames.size, 0, 'reduced motion must not keep a rAF loop alive')
  const p = h.arcs[0]
  h.emit('pointerdown', p.x, p.y, { pointerType: 'touch' })
  h.emit('pointerdown', p.x + 40, p.y, { pointerType: 'touch', pointerId: 2 })
  h.emit('pointermove', p.x + 80, p.y, { pointerType: 'touch', pointerId: 2 })
  h.emit('pointerup', p.x, p.y)
  h.emit('pointerup', p.x + 80, p.y, { pointerId: 2 })
  assert.deepEqual(h.focuses, [])
  h.view.dispose()
  const paused = harness(false)
  paused.view.configure({ motion: false }); paused.view.update(graph(10)); paused.flush()
  assert.equal(paused.frames.size, 0, 'paused motion must not keep a rAF loop alive')
  paused.view.dispose()
})

// GPU 守卫：动效开着也不能在冷却后空转重绘（曾经的实现是 30fps 永久整幅重绘）。
test('a cooled layout stops requesting frames even while motion is enabled', () => {
  const h = harness(false)
  h.view.update(graph(60))
  for (let i = 0; i < 900 && h.frames.size; i++) h.flush()
  assert.equal(h.frames.size, 0, 'a settled layout must not keep a rAF loop alive')
  const painted = h.getPaints()
  for (let i = 0; i < 200; i++) h.flush()
  assert.equal(h.getPaints(), painted, 'idle time must not repaint the canvas')
  h.view.zoom(1.2)
  assert.equal(h.frames.size, 1, 'an interaction schedules exactly one repaint')
  h.flush()
  assert.equal(h.frames.size, 0, 'that repaint must not restart the loop')
  h.view.dispose()
})

test('elastic drag uses the same simulation clock at 60Hz and 120Hz', () => {
  const results = []
  for (const hz of [60, 120]) {
    const h = harness(false)
    h.view.update({ nodes: Array.from({ length: 25 }, (_, i) => ({ id: `clock-${i}`, x: -i * 30, y: 0, kind: 'memory' })),
      edges: Array.from({ length: 24 }, (_, i) => ({ from: `clock-${i}`, to: `clock-${i + 1}` })) })
    h.flush()
    const root = h.view.snapshot().find(node => node.id === 'clock-0')
    h.emit('pointerdown', root.x, root.y); h.emit('pointermove', root.x + 50, root.y + 10)
    for (let frame = 0; frame < hz * .4; frame++) h.flush(1000 / hz)
    results.push(h.view.diagnostics().localPhysics.steps)
    h.view.dispose()
  }
  assert.ok(results[0] >= 23)
  assert.ok(Math.abs(results[0] - results[1]) <= 1, `refresh rate must not speed up the springs: ${results}`)
})

// 极小缩放下两颗节点可能只差 2-3px：纯最近邻会随鼠标 1px 抖动来回换人，
// 高亮反复切换就是用户看到的「节点互相打架闪现」。
test('hover keeps its target through 1px jitter at minimum zoom', () => {
  const h = harness()
  h.view.update(graph(2)); h.flush()
  h.view.zoom(.05); h.flush()
  const p = { ...h.arcs[0] }
  const before = h.getPaints()
  h.emit('pointermove', p.x, p.y); h.flush()
  const first = h.getPaints()
  assert.ok(first > before, 'hovering a node must repaint once')
  h.emit('pointermove', p.x + 1, p.y + 1); h.flush()
  assert.equal(h.getPaints(), first, 'a 1px nudge must not flip the hover target')
  h.view.dispose()
})

test('Escape cancels a drag and clears the focus; toolbar actions do not throw', () => {
  const h = harness()
  h.view.update(graph(3)); h.flush()
  const p = { ...h.arcs[0] }
  h.emit('pointerdown', p.x, p.y)
  h.emit('pointermove', p.x + 50, p.y + 30)
  h.emit('keydown', p.x, p.y, { key: 'Escape' })
  h.flush()
  assert.deepEqual(h.focuses, [''])
  h.view.unpinAll(); h.view.relayout(); h.view.configure({ center: 1, repulsion: 200, distance: 140 })
  h.flush()
  assert.ok(h.arcs.every(arc => Number.isFinite(arc.x) && Number.isFinite(arc.y)))
  h.view.dispose()
})

test('overview keeps authoritative coordinates, readable counts and world viewport notifications', () => {
  const viewports = [], tooltip = { hidden: true, style: {} }
  const h = harness(true, { onViewport: value => viewports.push(value), tooltip })
  const data = { overview: true, nodes: [
    { id: 'c1', clusterId: 'c1', kind: 'cluster', count: 1000, title: 'First cluster', x: -1000, y: 50 },
    { id: 'c2', clusterId: 'c2', kind: 'cluster', count: 1000, title: 'Second cluster', x: 1000, y: 50 },
  ], edges: [] }
  h.view.update(data); h.flush()
  assert.equal(h.frames.size, 0)
  assert.ok(h.texts.includes('1000'), 'cluster counts must remain visible at overview zoom')
  const [a, b] = h.view.snapshot(), before = h.view.viewport()
  assert.ok(a.x < b.x)
  h.emit('pointermove', a.x, a.y); h.flush()
  assert.equal(tooltip.hidden, false); assert.match(tooltip.textContent, /1000/)
  h.emit('keydown', 0, 0, { key: 'ArrowRight' }); h.flush()
  assert.notEqual(h.view.viewport().bbox.minX, before.bbox.minX)
  assert.ok(viewports.length >= 2)
  assert.deepEqual(h.view.viewport(), viewports.at(-1))
  assert.equal(h.frames.size, 0); h.view.dispose()
})

test('3k near view culls drawing without dropping hit data and exposes Worker fallback', () => {
  const signals = [], h = harness(true, { onDiagnostic: value => signals.push(value) })
  h.view.update(graph(3000, false)); h.flush()
  assert.equal(h.view.diagnostics().workerFallback, 'worker-unavailable')
  assert.equal(signals.filter(signal => signal.code === 'GRAPH_LAYOUT_FALLBACK').length, 1)
  h.view.zoom(10); h.flush()
  assert.ok(h.arcs.length > 0 && h.arcs.length < 3000)
  assert.equal(h.view.snapshot().length, 3000)
  assert.equal(h.frames.size, 0)
  h.view.dispose()
})

test('20k drag runs bounded local physics, anchors its drop and stops after relaxation', () => {
  const viewports = [], h = harness(false, { onViewport: value => viewports.push(value) }), data = denseGraph(20001)
  h.view.update(data); h.flush()
  assert.equal(h.view.diagnostics().fixedNodeDrag, false, 'a fixed-node shortcut cannot stand in for physics')
  const viewportEvents = viewports.length
  const before = h.view.snapshot(), p = before.find(node => node.x > 60 && node.y > 60 && node.x < 530 && node.y < 330)
  h.emit('pointerdown', p.x, p.y); h.emit('pointermove', p.x + 24, p.y + 14); h.flush()
  for (let i = 0; i < 8; i++) h.flush()
  const moved = h.view.snapshot(), target = moved.find(node => node.id === p.id)
  assert.ok(Math.abs(target.x - p.x - 24) < 1e-8); assert.ok(Math.abs(target.y - p.y - 14) < 1e-8)
  const changed = moved.filter((node, i) => node.id !== p.id && Math.hypot(node.worldX - before[i].worldX, node.worldY - before[i].worldY) > .01)
  assert.ok(changed.length > 1 && changed.length < 384, 'nearby nodes move while distant rows stay frozen')
  assert.equal(viewports.length, viewportEvents, 'node dragging must not trigger viewport RPC refreshes')
  h.emit('pointerup', p.x + 24, p.y + 14); h.flush()
  for (let i = 0; i < 240 && h.frames.size; i++) h.flush()
  assert.equal(h.view.isPinned(p.id), false)
  const settled = h.view.snapshot(), drop = settled.find(node => node.id === p.id)
  assert.equal(drop.x, target.x); assert.equal(drop.y, target.y); assert.equal(drop.anchored, true)
  assert.equal(graphGeometry(settled).overlaps, 0, JSON.stringify(h.view.diagnostics().localPhysics))
  assert.equal(h.frames.size, 0)
  h.emit('pointerdown', target.x, target.y); h.emit('pointermove', target.x + 15, target.y + 10)
  h.emit('keydown', 0, 0, { key: 'Escape' }); h.flush()
  assert.deepEqual(h.view.snapshot(), settled, 'cancel restores every affected local node')
  assert.equal(h.frames.size, 0); h.view.dispose()
})

test('local physics redraws moving members over a bounded background and invalidates it on view changes', () => {
  const h = harness(false), data = graph(3000)
  let captures = 0
  h.canvas.ownerDocument.createElement = () => ({ width: 0, height: 0, getContext: () => ({ drawImage() { captures++ } }) })
  h.canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 2400, height: 1600 })
  h.windowHandlers.get('resize')()
  data.nodes.forEach((node, i) => { node.x = i % 60 * 28; node.y = Math.floor(i / 60) * 28 })
  h.view.update(data); h.flush()
  const p = h.view.snapshot().find(node => node.x > 100 && node.y > 100 && node.x < 2000 && node.y < 1300)
  h.emit('pointerdown', p.x, p.y); h.emit('pointermove', p.x + 30, p.y + 20); h.flush()
  assert.ok(captures >= 1)
  const first = h.view.diagnostics()
  assert.ok(first.dragCacheBytes > 0 && first.dragCacheBytes <= 16 * 1024 * 1024)
  h.emit('pointermove', p.x + 40, p.y + 25); h.flush()
  for (let i = 0; i < 10; i++) h.flush()
  assert.ok(h.view.diagnostics().dragCachedFrames > 0)
  let prior = captures
  h.view.configure({ labels: false }); h.flush(); assert.ok(captures > prior); prior = captures
  h.view.zoom(1.01); h.flush(); assert.ok(captures > prior); prior = captures
  h.view.update(data); h.flush(); assert.ok(captures > prior)
  h.emit('pointerup', p.x + 40, p.y + 25); h.flush()
  for (let i = 0; i < 240 && h.frames.size; i++) h.flush()
  assert.equal(h.view.diagnostics().dragCacheBytes, 0)
  assert.equal(h.frames.size, 0); h.view.dispose()
})

test('shipped browser bundle exposes the controller with no runtime npm imports', () => {
  const source = fs.readFileSync(new URL('../lib/webui/graph-view.bundle.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /d3-force|forceSimulation|forceManyBody|require\(/)
  const scope = { setTimeout, clearTimeout, setInterval, clearInterval, performance, Date, Math, Map, Set, JSON, console }
  vm.runInNewContext(source, scope)
  const api = scope.DshMemuGraph
  assert.equal(typeof api.createGraphView, 'function')
  assert.equal(typeof api.createForceLayout, 'function')
  assert.equal(typeof api.fitCamera, 'function')
  assert.equal(typeof api.zoomCamera, 'function')
  assert.equal(typeof api.placeLabels, 'function')
  assert.equal(api.DEFAULT_OPTIONS.center, 0)
  assert.equal(api.DEFAULT_OPTIONS.clusterScope, true)
  const layout = api.createForceLayout()
  layout.update(graph(251, false))
  assert.equal(layout.nodes.length, 251, 'the shipped browser bundle must retain nodes beyond 200')
  layout.dispose()
  const h = harness(true, {}, api.createGraphView)
  h.view.update(graph(1)); h.flush()
  assert.equal(typeof h.view.setViewport, 'function')
  const saved = h.view.viewport(), point = h.view.snapshot()[0]
  h.view.zoom(.5); h.flush()
  assert.equal(h.view.setViewport(saved), true); h.flush()
  const restored = h.view.snapshot()[0]
  assert.ok(Math.hypot(point.x - restored.x, point.y - restored.y) < 1e-8)
  assert.equal(h.frames.size, 0); h.view.dispose()
})

test('holding a node still after a drag must not pull the stragglers over and snap them back', () => {
  // 现象：拖完之后按住同一节点不动，边弹簧把落后的枝拉过来；一松手（没有移动 = 单击）
  // 走 restoreGesture → cancelLocalDrag，把整段 saved 位置还原，于是"弹回原位"。
  // 修法：手势还没真正移动时不要积分局部物理，拉不动也就没有可回滚的东西。
  const h = harness(false)
  h.view.update(graph(30)); h.flush()
  const start = h.view.snapshot()
  const root = start.find(node => node.id === 'n000')

  // 先真拖一次，把链尾留在后面。
  h.emit('pointerdown', root.x, root.y)
  h.emit('pointermove', root.x + 120, root.y + 80)
  for (let i = 0; i < 6; i++) h.flush()
  h.emit('pointerup', root.x + 120, root.y + 80); h.flush()

  const dropped = h.view.snapshot()
  const grabbed = dropped.find(node => node.id === 'n000')

  // 再按住同一节点，全程不动指针。
  h.emit('pointerdown', grabbed.x, grabbed.y)
  for (let i = 0; i < 30; i++) h.flush()
  const held = new Map(h.view.snapshot().map(node => [node.id, node]))
  const pulled = dropped.filter(node => node.id !== 'n000'
    && Math.hypot(held.get(node.id).worldX - node.worldX, held.get(node.id).worldY - node.worldY) > .5)
  assert.equal(pulled.length, 0, 'a press that has not moved yet must not run the local solve')

  const beforeRelease = h.view.snapshot()
  h.emit('pointerup', grabbed.x, grabbed.y); h.flush()
  const released = new Map(h.view.snapshot().map(node => [node.id, node]))
  for (const node of beforeRelease) {
    assert.ok(Math.hypot(released.get(node.id).worldX - node.worldX, released.get(node.id).worldY - node.worldY) < .5,
      `${node.id} must keep its position: releasing a still press restores nothing`)
  }
  h.view.dispose()
})
