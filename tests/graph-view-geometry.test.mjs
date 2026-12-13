import test from 'node:test'
import assert from 'node:assert/strict'
import { createForceLayout, fitCamera } from '../lib/webui/graph-view.js'
import { createLocalPhysics } from '../lib/webui/graph-local-physics.js'
import { createMutableSpatialGrid } from '../lib/webui/graph-spatial-grid.js'
import { denseGraph, graphGeometry } from '../scripts/graph-geometry-fixture.mjs'

test('mutable numeric cells move and remove nodes without duplicate or stale obstacles', () => {
  const grid = createMutableSpatialGrid(1), a = { x: 0, y: 8192 }, b = { x: -1, y: -8192 }, c = { x: 0, y: 8192 }
  grid.reset([a, b, c]); a.x = 8192; a.y = 0; grid.update(a); grid.update(a)
  const old = [], moved = []
  grid.visit(0, 8192, 0, node => old.push(node)); grid.visit(8192, 0, 0, node => moved.push(node))
  assert.deepEqual(old, [c]); assert.deepEqual(moved, [a])
  grid.remove(c); grid.remove(a); grid.remove(b); grid.dispose()
})

test('classic outer cluster rings start at the flower edge and scale with component size', () => {
  for (const sizes of [[1000, 600, 500, 400, 300, 250, 200, 150], [25, 24], [12, 3, 2], [750, 1]]) {
    const nodes = [], edges = []
    let offset = 0
    for (let group = 0; group < sizes.length; group++) {
      const size = sizes[group], root = offset
      for (let local = 0; local < size; local++) {
        const id = `ring-${String(offset + local).padStart(4, '0')}`
        nodes.push({ id, group, kind: 'memory', strength: .7 })
        if (local) edges.push({ from: id, to: `ring-${String(root + Math.floor((local - 1) / 5)).padStart(4, '0')}`, kind: 'relation' })
      }
      offset += size
    }
    const layout = createForceLayout()
    layout.update({ nodes, edges, mode: 'classic' })
    const core = layout.nodes.filter(node => node.group === 0)
    const rim = layout.nodes.filter(node => node.group !== 0)
    const coreEdge = Math.max(...core.map(node => Math.hypot(node.x, node.y) + node.radius))
    const rimEdge = Math.min(...rim.map(node => Math.hypot(node.x, node.y) - node.radius))
    const surfaceGap = rimEdge - coreEdge
    assert.ok(surfaceGap >= 18 - .01 && surfaceGap <= 56 + .01,
      `cluster sizes ${sizes.join(',')} should leave one compact layout gap, saw ${surfaceGap}`)
    assert.equal(graphGeometry(rim).overlaps, 0, `outer nodes must remain separated for ${sizes.join(',')}`)
    layout.dispose()
  }
})

for (const count of [3000, 20001]) test(`${count} multi-cluster local springs move neighbors and separate collisions with a fixed drop`, () => {
  const data = denseGraph(count), original = structuredClone(data), layout = createForceLayout()
  layout.update(data)
  assert.equal(graphGeometry(layout.nodes).overlaps, 0)
  const root = layout.nodes[0], before = new Map(layout.nodes.map(node => [node.id, [node.x, node.y]]))
  layout.beginLocalDrag(root.id)
  for (let i = 1; i <= 30; i++) { layout.moveLocalDrag(i * 5, i * 2); layout.stepLocal() }
  const drop = [root.x, root.y]
  assert.equal(drop[0], 150); assert.equal(drop[1], 60)
  layout.releaseLocalDrag()
  for (let i = 0; i < 240 && layout.localActive; i++) layout.stepLocal()
  assert.equal(layout.localActive, false)
  assert.equal(root.x, drop[0]); assert.equal(root.y, drop[1]); assert.equal(root.anchored, true)
  const moved = layout.nodes.filter(node => Math.hypot(node.x - before.get(node.id)[0], node.y - before.get(node.id)[1]) > .01)
  assert.ok(moved.length > 8, 'the dragged node must move actual spring/collision neighbors')
  assert.ok(moved.length <= 384, 'distant components must not receive whole-graph integration')
  const geometry = graphGeometry(layout.nodes)
  assert.equal(geometry.overlaps, 0, JSON.stringify({ geometry, physics: layout.localDiagnostics() }))
  assert.ok(layout.localDiagnostics().steps >= 30)
  assert.equal(layout.localDiagnostics().saturated, false)
  layout.update(data)
  assert.deepEqual([root.x, root.y], drop, 'a refreshed server snapshot must not erase the anchored drop')
  assert.deepEqual(data, original)
  layout.dispose()
})

test('local collisions wake a neighboring component but preserve remote rows and existing pins', () => {
  const data = denseGraph(3000), layout = createForceLayout()
  layout.update(data)
  const root = layout.nodes[0], obstacle = layout.nodes[250], pinned = layout.nodes[251]
  layout.pin(pinned.id, pinned.x, pinned.y); layout.cool()
  const pin = [pinned.x, pinned.y], far = layout.nodes.at(-1), remote = [far.x, far.y]
  layout.beginLocalDrag(root.id); layout.moveLocalDrag(obstacle.x, obstacle.y)
  for (let i = 0; i < 30; i++) layout.stepLocal()
  layout.releaseLocalDrag()
  for (let i = 0; i < 240 && layout.localActive; i++) layout.stepLocal()
  assert.equal(graphGeometry(layout.nodes).overlaps, 0, JSON.stringify(layout.localDiagnostics()))
  assert.deepEqual([pinned.x, pinned.y], pin); assert.deepEqual([far.x, far.y], remote)
  const held = [root.x, root.y]
  layout.beginLocalDrag(root.id); layout.moveLocalDrag(pin[0], pin[1]); layout.stepLocal()
  assert.ok(layout.localDiagnostics().blockedByPins > 0)
  assert.deepEqual([pinned.x, pinned.y], pin)
  layout.cancelLocalDrag(); assert.deepEqual([root.x, root.y], held)
  layout.dispose()
})

test('a paused held drag can settle without losing its session, then resumes on the next pointer move', () => {
  const layout = createForceLayout(), data = denseGraph(3000)
  layout.update(data); layout.settle(80)
  const root = layout.nodes[0], session = layout.beginLocalDrag(root.id)
  layout.moveLocalDrag(root.x + 35, root.y + 18)
  for (let i = 0; i < 180 && layout.localActive; i++) layout.stepLocal()
  assert.equal(layout.localSession, session, 'settling while the button is held must preserve the gesture journal')
  assert.equal(layout.localActive, false, 'a stable held drag must stop requesting frames')
  const resumed = [root.x + 24, root.y - 12]
  layout.moveLocalDrag(...resumed)
  assert.equal(layout.localSession, session, 'resuming must not create a second physics session')
  assert.equal(layout.localActive, true)
  assert.deepEqual([root.x, root.y], resumed)
  layout.releaseLocalDrag()
  for (let i = 0; i < 240 && layout.localActive; i++) layout.stepLocal()
  assert.equal(layout.localActive, false)
  assert.deepEqual([root.x, root.y], resumed, 'release relaxation cannot pull the drop away')
  layout.dispose()
})

test('drag expansion follows graph edges, not merely nearby disconnected clusters', () => {
  const physics = createLocalPhysics()
  const nodes = Array.from({ length: 8 }, (_, i) => ({ id: String(i), x: (i < 4 ? 0 : 70) + i % 4 * 20,
    y: Math.floor(i % 4 / 2) * 20, radius: 6, vx: 0, vy: 0, fx: null, fy: null }))
  const edge = (from, to) => ({ from: String(from), to: String(to), source: nodes[from], target: nodes[to], baseLen: 20 })
  const edges = [edge(0, 1), edge(1, 2), edge(2, 3), edge(4, 5), edge(5, 6), edge(6, 7)]
  physics.update(nodes, edges); physics.begin('0')
  assert.ok(physics.session.ids.has('3'), 'the complete component fits in the bounded drag neighborhood')
  assert.equal(physics.session.ids.has('4'), false, 'a nearby but disconnected cluster is not pulled by its springs')
  assert.equal(physics.session.edgeSet.has(edges[3]), false)
  physics.cancel(); physics.dispose()
})

test('elastic branches lag behind the pointer, bound link extension and damp around the fixed drop', () => {
  const nodes = Array.from({ length: 20 }, (_, i) => ({ id: `elastic-${i}`, x: -i * 30, y: 0,
    radius: 4, vx: 0, vy: 0, fx: null, fy: null, degree: 2 }))
  const edges = nodes.slice(1).map((target, i) => ({ from: nodes[i].id, to: target.id, source: nodes[i], target, baseLen: 30 }))
  const before = nodes.map(node => node.x), physics = createLocalPhysics()
  physics.update(nodes, edges); physics.begin(nodes[0].id); physics.move(120, 0)
  assert.deepEqual(nodes.slice(1).map(node => node.x), before.slice(1), 'pointer input only moves the grabbed node')
  physics.step()
  assert.ok(nodes[1].x - before[1] > nodes.at(-1).x - before.at(-1) + 20, 'the near branch leads the far branch')
  physics.release()
  const near = [], far = []
  for (let step = 0; physics.active && step < 240; step++) {
    physics.step(); near.push(nodes[1].x); far.push(nodes.at(-1).x)
    assert.deepEqual([nodes[0].x, nodes[0].y], [120, 0], 'spring energy cannot rebound the leader')
    assert.ok(edges.every(edge => Math.hypot(edge.source.x - edge.target.x, edge.source.y - edge.target.y) <= 42.1), 'no overlong tether during release')
  }
  assert.equal(physics.active, false)
  assert.ok(Math.max(...near) > before[1] + 120 + .1, 'a free branch has a small elastic overshoot')
  // 契约变更（2026-12-01，用户要求「像流苏一样展开，不是固定形状」）：拖拽不再把每个
  // 节点精确平移到「原位置 + 位移」。深支按深度保留有界松弛，松手后停在该松弛里，形状
  // 因此会变。这里断言的是「跟住大部分 + 松弛有界」，不再是「精确追到刚性目标」。
  const farLag = before.at(-1) + 120 - far.at(-1)
  assert.ok(farLag > 10, `a deep branch must keep some slack instead of a rigid cutout (lag ${farLag})`)
  assert.ok(farLag < 70, `that slack must stay bounded so the branch still follows (lag ${farLag})`)
  assert.ok(far.at(-1) - before.at(-1) > 60, 'the far branch still travels most of the pull')
  assert.ok(Math.abs(near.at(-1) - near.at(-2)) < .2, 'the oscillation damps before idling')
  assert.equal(physics.diagnostics().convergenceLimited, false)
  physics.dispose()
})

test('rapid regrabs keep the original tether limit at every distance setting', () => {
  for (const distance of [40, 100, 220]) {
    const root = { id: 'regrab-root', x: 0, y: 0, radius: 2, vx: 0, vy: 0 }
    const child = { id: 'regrab-child', x: 30, y: 0, radius: 2, vx: 0, vy: 0 }
    const edge = { from: root.id, to: child.id, source: root, target: child, baseLen: 30 }
    const physics = createLocalPhysics(), rest = edge.baseLen * distance / 100
    const limit = rest + Math.max(12, Math.min(64, rest * .4))
    physics.update([root, child], [edge])
    for (let drag = 0; drag < 10; drag++) {
      physics.begin(root.id)
      physics.move(root.x - 100, root.y - 20)
      const drop = [root.x, root.y]
      physics.step({ distance })
      assert.ok(Math.hypot(root.x - child.x, root.y - child.y) <= limit + .1,
        `drag ${drag + 1} cannot accumulate slack at distance ${distance}`)
      physics.release()
      assert.deepEqual([root.x, root.y], drop)
    }
    while (physics.active) physics.step({ distance })
    assert.ok(physics.diagnostics().maxExtension < 1)
    assert.equal(edge.baseLen, 30, 'a drag must not rewrite the original spring length')
    physics.dispose()
  }
})

test('all connected branches and more than 8192 edges participate without saturation', () => {
  const count = 700, nodes = [{ id: 'leader', x: 0, y: 0, radius: 4, vx: 0, vy: 0 }]
  for (let i = 0; i < count; i++) nodes.push({ id: `leaf-${i}`, x: Math.cos(i / count * Math.PI * 2) * 1600,
    y: Math.sin(i / count * Math.PI * 2) * 1600, radius: 3, vx: 0, vy: 0 })
  const edge = (source, target) => ({ from: source.id, to: target.id, source, target, baseLen: Math.hypot(target.x - source.x, target.y - source.y) })
  const edges = nodes.slice(1).map(node => edge(nodes[0], node))
  for (let i = 1; i < nodes.length; i++) for (let j = 1; j <= 12; j++) edges.push(edge(nodes[i], nodes[(i + j - 1) % count + 1]))
  const before = nodes.map(node => [node.x, node.y]), physics = createLocalPhysics()
  physics.update(nodes, edges); physics.begin('leader')
  assert.equal(physics.session.topology.size, count + 1)
  assert.equal(physics.session.edgeSet.size, edges.length)
  assert.ok(edges.length > 8192)
  physics.move(80, 25); physics.release()
  for (let step = 0; physics.active && step < 240; step++) physics.step()
  assert.equal(physics.active, false)
  assert.ok(nodes.every((node, i) => Math.hypot(node.x - before[i][0], node.y - before[i][1]) > 75), 'every connected member follows')
  assert.equal(physics.diagnostics().saturated, false)
  assert.equal(physics.diagnostics().convergenceLimited, false)
  physics.dispose()
})

test('a new leader can pull an earlier soft anchor while explicit pins and cancellation remain intact', () => {
  const nodes = Array.from({ length: 4 }, (_, i) => ({ id: `anchor-${i}`, x: -i * 40, y: 0, radius: 4,
    vx: 0, vy: 0, fx: i === 3 ? -120 : null, fy: i === 3 ? 0 : null, locked: i === 3, anchored: false }))
  const edges = nodes.slice(1).map((target, i) => ({ from: nodes[i].id, to: target.id, source: nodes[i], target, baseLen: 40 }))
  const physics = createLocalPhysics()
  physics.update(nodes, edges); physics.begin(nodes[0].id); physics.move(20, 10); physics.release()
  while (physics.active) physics.step()
  const drop = [nodes[0].x, nodes[0].y], before = structuredClone(nodes)
  physics.begin(nodes[1].id)
  assert.equal(nodes[0].fx, null, 'an earlier left-drag drop is compliant during the next gesture')
  physics.move(80, 60)
  for (let i = 0; i < 12; i++) physics.step()
  assert.ok(Math.hypot(nodes[0].x - drop[0], nodes[0].y - drop[1]) > 5)
  assert.deepEqual([nodes[3].x, nodes[3].y], [-120, 0], 'right-click locks remain fixed')
  physics.cancel()
  assert.deepEqual(nodes, before, 'cancel restores soft anchors as well as positions')
  physics.dispose()
})

test('topology expansion crosses fixed points and wakes an entire contacted branch', () => {
  const nodes = [
    { id: 'root', x: 0, y: 0, radius: 8, vx: 0, vy: 0 },
    { id: 'pin', x: 30, y: 0, fx: 30, fy: 0, locked: true, radius: 8, vx: 0, vy: 0 },
    { id: 'branch', x: 12, y: 0, radius: 8, vx: 0, vy: 0 },
    { id: 'tail', x: 90, y: 0, radius: 8, vx: 0, vy: 0 },
  ]
  const edge = (a, b) => ({ from: a.id, to: b.id, source: a, target: b, baseLen: 30 })
  const edges = [edge(nodes[0], nodes[1]), edge(nodes[1], nodes[2]), edge(nodes[2], nodes[3])]
  const physics = createLocalPhysics()
  physics.update(nodes, edges); physics.begin('root')
  assert.ok(physics.session.ids.has('branch'), 'initial expansion crosses a fixed bridge')
  assert.ok(physics.session.ids.has('tail'))
  physics.move(-5, 0); physics.step()
  assert.ok(physics.session.ids.has('tail'), 'contact wake-up retains the full connected branch')
  assert.deepEqual([nodes[1].x, nodes[1].y], [30, 0], 'the existing fixed point remains fixed')
  physics.cancel(); physics.dispose()
})

test('reduced-motion release continues the spring solve synchronously until the chain follows', () => {
  const nodes = Array.from({ length: 8 }, (_, i) => ({ id: `reduced-${i}`, x: -i * 20, y: 0,
    radius: 4, vx: 0, vy: 0, fx: null, fy: null, degree: i === 0 || i === 7 ? 1 : 2 }))
  const edges = Array.from({ length: nodes.length - 1 }, (_, i) => ({ from: nodes[i].id, to: nodes[i + 1].id,
    source: nodes[i], target: nodes[i + 1], baseLen: 20 }))
  const remoteStart = nodes.at(-1).x
  const physics = createLocalPhysics()
  physics.update(nodes, edges); physics.begin(nodes[0].id); physics.move(300, 0); physics.release(true)
  let steps = 0
  while (physics.active && steps < 240) { physics.step(); steps++ }
  assert.equal(physics.active, false)
  assert.ok(nodes.at(-1).x - remoteStart > 100, 'the far member follows even without requestAnimationFrame')
  assert.equal(physics.diagnostics().convergenceLimited, false)
  physics.dispose()
})

test('fast released drag keeps carrying the far spring members until the cluster settles', () => {
  const nodes = Array.from({ length: 8 }, (_, i) => ({ id: `n${i}`, x: -i * 20, y: 0,
    radius: 4, vx: 0, vy: 0, fx: null, fy: null, degree: i === 0 || i === 7 ? 1 : 2 }))
  const collision = { id: 'collision', x: 700, y: 0, radius: 8, vx: 0, vy: 0, fx: null, fy: null }
  const pinned = { id: 'pinned', x: 500, y: 500, radius: 8, vx: 0, vy: 0,
    fx: 500, fy: 500, locked: true }
  const allNodes = [...nodes, collision, pinned]
  const edges = Array.from({ length: nodes.length - 1 }, (_, i) => ({ from: nodes[i].id, to: nodes[i + 1].id,
    source: nodes[i], target: nodes[i + 1], baseLen: 20 }))
  const physics = createLocalPhysics()
  physics.update(allNodes, edges)
  physics.begin(nodes[0].id)
  const remote = nodes.at(-1), remoteStart = remote.x
  physics.move(300, 0)
  const drop = [nodes[0].x, nodes[0].y]
  physics.release()

  const samples = []
  for (let i = 0; i < 20 && physics.active; i++) {
    physics.step()
    samples.push(remote.x)
  }
  assert.ok(samples.length >= 16, 'the released local solve must remain active across several frames')
  assert.ok(samples.slice(12, 16).some((x, i, row) => i > 0 && Math.abs(x - row[i - 1]) > .01),
    'the far member keeps its damped motion after the initial release frames')

  let steps = samples.length
  while (physics.active && steps < 240) { physics.step(); steps++ }
  assert.equal(physics.active, false, 'the release solve must settle within a bounded number of steps')
  assert.ok(remote.x - remoteStart > 100, 'a fast root pull must propagate substantially to the far end')
  assert.deepEqual([nodes[0].x, nodes[0].y], drop, 'the released root stays fixed at its drop point')
  assert.equal(nodes[0].anchored, true)
  assert.deepEqual([pinned.x, pinned.y], [500, 500], 'pre-existing fixed nodes remain untouched')
  assert.equal(graphGeometry(allNodes).overlaps, 0, JSON.stringify(physics.diagnostics()))
  const maxEdgeLength = Math.max(...edges.map(edge => Math.hypot(edge.source.x - edge.target.x, edge.source.y - edge.target.y)))
  assert.ok(maxEdgeLength < 100, `spring chain should catch up before settling (max edge ${maxEdgeLength})`)
  assert.equal(physics.diagnostics().convergenceLimited, false)
  physics.dispose()
})

for (const width of [1440, 390]) test(`20k browser hub path at width ${width} finishes with collision-only convergence`, () => {
  const layout = createForceLayout(), data = denseGraph(20001)
  layout.update(data)
  const camera = fitCamera(layout.nodes, width, 900)
  const root = layout.nodes.filter(node => node.degree >= 20 && node.x * camera.k + camera.x > 50
    && node.y * camera.k + camera.y > 50 && node.x * camera.k + camera.x < width - 120
    && node.y * camera.k + camera.y < 800).sort((a, b) => b.degree - a.degree)[0]
  assert.ok(root)
  const start = [root.x, root.y]
  layout.beginLocalDrag(root.id)
  for (let i = 1; i <= 45; i++) {
    layout.moveLocalDrag(start[0] + 60 / camera.k * i / 45, start[1] + 35 / camera.k * i / 45)
    for (let frame = 0; frame < 4; frame++) layout.stepLocal()
  }
  const drop = [root.x, root.y]
  layout.releaseLocalDrag()
  for (let i = 0; i < 240 && layout.localActive; i++) layout.stepLocal()
  assert.equal(layout.localActive, false)
  assert.deepEqual([root.x, root.y], drop)
  assert.equal(graphGeometry(layout.nodes).overlaps, 0, JSON.stringify(layout.localDiagnostics()))
  assert.equal(layout.localDiagnostics().hardOverlaps, 0)
  assert.equal(layout.localDiagnostics().convergenceLimited, false)
  layout.dispose()
})

for (const frames of [1, 3]) test(`20k narrow regular-grid drop recycles settled contacts with ${frames} frames per pointer move`, () => {
  const layout = createForceLayout(), id = i => `mem-${String(i).padStart(6, '0')}`
  layout.update({ overview: true,
    nodes: Array.from({ length: 20001 }, (_, i) => ({ id: id(i), kind: 'memory', strength: .6, x: i % 150 * 20, y: Math.floor(i / 150) * 20 })),
    edges: Array.from({ length: 20001 }, (_, i) => i % 1000 ? { from: id(i - 1), to: id(i), source: 'auto' } : null).filter(Boolean) })
  const camera = fitCamera(layout.nodes, 390, 844)
  const root = layout.nodes.find(node => node.x * camera.k + camera.x > 30 && node.y * camera.k + camera.y > 30
    && node.x * camera.k + camera.x < 360 && node.y * camera.k + camera.y < 814)
  assert.equal(root.id, 'mem-000000', 'use the original scale-final-r4 visible hit target')
  const start = [root.x, root.y]
  layout.beginLocalDrag(root.id)
  for (let i = 1; i <= 45; i++) {
    layout.moveLocalDrag(start[0] + 60 / camera.k * i / 45, start[1] + 35 / camera.k * i / 45)
    for (let frame = 0; frame < frames; frame++) layout.stepLocal()
  }
  const session = layout.localSession, drop = [root.x, root.y]
  assert.equal(session.topology.size, 1000, 'all connected branches participate beyond the old 384-node cutoff')
  assert.ok(session.members.length < layout.nodes.length, 'unrelated remote components stay frozen')
  assert.ok(session.edgeSet.size < 8192, 'the fixture stays below the unrelated-contact spring budget')
  layout.releaseLocalDrag()
  let steps = 0
  while (layout.localActive) {
    layout.stepLocal()
    assert.ok(++steps <= 240, 'elastic release remains bounded while distant members catch up')
    assert.ok(session.members.length < layout.nodes.length)
  }
  assert.deepEqual([root.x, root.y], drop, 'cleanup must not move the fixed drop')
  assert.equal(graphGeometry(layout.nodes).overlaps, 0, JSON.stringify(layout.localDiagnostics()))
  const diagnostics = layout.localDiagnostics()
  assert.equal(diagnostics.unresolved, 0, JSON.stringify(diagnostics))
  assert.equal(diagnostics.convergenceLimited, false)
  assert.ok(diagnostics.activeNodes < layout.nodes.length)
  assert.ok(diagnostics.movedNodes > 20, 'the topological neighborhood and collision contacts really moved')
  layout.dispose()
})

test('worker coordinate patches and native holds refresh collision obstacles before a local solve', () => {
  const layout = createForceLayout(), data = denseGraph(3000)
  layout.update(data)
  const coordinates = Float64Array.from(layout.nodes.flatMap(node => [node.x + 10000, node.y - 10000]))
  assert.equal(layout.applyPositions(coordinates), true)
  const root = layout.nodes[0], obstacle = layout.nodes[250]
  layout.beginLocalDrag(root.id); layout.moveLocalDrag(obstacle.x, obstacle.y)
  layout.releaseLocalDrag()
  while (layout.localActive) layout.stepLocal()
  assert.equal(graphGeometry(layout.nodes).overlaps, 0, JSON.stringify(layout.localDiagnostics()))
  layout.dispose()
})

test('prepositioned edge rest lengths preserve the supplied geometry and an anchor survives force settings', () => {
  const layout = createForceLayout(), data = denseGraph(3000)
  layout.update(data)
  const long = layout.edges.find(edge => Math.hypot(edge.source.x - edge.target.x, edge.source.y - edge.target.y) > 300)
  assert.ok(long)
  assert.equal(long.baseLen, Math.hypot(long.source.x - long.target.x, long.source.y - long.target.y))
  const root = layout.nodes[0]
  layout.beginLocalDrag(root.id); layout.moveLocalDrag(150, 60); layout.releaseLocalDrag()
  while (layout.localActive) layout.stepLocal()
  const drop = [root.x, root.y]
  layout.configure({ distance: 110 }); layout.settle(1)
  assert.deepEqual([root.x, root.y], drop, 'native collision passes cannot move an anchored fixed point')
  layout.dispose()
})

test('impossible fixed obstacles exhaust a bounded solve with explicit collision diagnostics', () => {
  const physics = createLocalPhysics({ maxNodes: 2 })
  const root = { id: 'root', x: 0, y: 0, radius: 10, vx: 0, vy: 0 }
  const a = { id: 'a', x: 0, y: 0, fx: 0, fy: 0, radius: 10, vx: 0, vy: 0 }
  const b = { ...a, id: 'b' }
  physics.update([root, a, b], []); physics.begin(root.id); physics.release()
  let steps = 0
  while (physics.active) { physics.step(); assert.ok(++steps <= 120) }
  // The solver reports constraints it owns; unrelated pre-existing pin-pin
  // intersections remain in the full graph geometry audit, never silently fixed.
  assert.equal(graphGeometry([root, a, b]).overlaps, 3)
  assert.equal(physics.diagnostics().hardOverlaps, 2)
  assert.equal(physics.diagnostics().convergenceLimited, true)
  assert.deepEqual([a.x, a.y, b.x, b.y], [0, 0, 0, 0])
  physics.dispose()
})

test('dense contact saturation is explicit and cancelling a refreshed session cannot resurrect removed obstacles', () => {
  const physics = createLocalPhysics({ maxNodes: 2, maxEdges: 1 })
  const nodes = Array.from({ length: 6 }, (_, i) => ({ id: String(i), x: i * 20, y: 0, vx: 0, vy: 0, radius: 8 }))
  physics.update(nodes, []); physics.begin('0'); physics.move(10, 0); physics.step()
  assert.equal(physics.diagnostics().saturated, true)
  assert.equal(physics.diagnostics().activeNodes, 2)
  const saved = [nodes[1].x, nodes[1].y]
  physics.update([nodes[0]], []); physics.cancel()
  nodes[0].x = saved[0]; nodes[0].y = saved[1]
  physics.updatePosition(nodes[0]); physics.begin('0'); physics.release()
  while (physics.active) physics.step()
  assert.equal(physics.diagnostics().unresolved, 0, 'the removed node is not a ghost obstacle')
  physics.dispose()
})

test('contact retirement invalidates the drag layer and cancellation restores its entire movement journal', () => {
  const physics = createLocalPhysics({ maxNodes: 4 })
  const nodes = Array.from({ length: 30 }, (_, i) => ({ id: String(i), x: i ? 400 + (i % 5 - 2) * 3 : 0,
    y: i ? Math.floor(i / 5) * 3 : 0, vx: 0, vy: 0, radius: 8,
    fx: null, fy: null, locked: false, anchored: false }))
  nodes[23].fx = nodes[23].x; nodes[23].fy = nodes[23].y
  const before = structuredClone(nodes)
  physics.update(nodes, []); physics.begin('0'); physics.move(400, 0); physics.step(); physics.release()
  const session = physics.session, version = session.version
  for (let frame = 0; frame < 36; frame++) physics.step()
  assert.ok(session.retiredNodes > 0)
  assert.ok(session.version > version, 'the cached background must be rebuilt when membership retires')
  assert.ok(physics.session, 'exercise cancellation while contact propagation is still in progress')
  assert.ok(session.saved.size > 4, 'the cancellation journal includes retired and newly awakened nodes')
  assert.deepEqual([nodes[23].x, nodes[23].y], [before[23].x, before[23].y], 'pre-existing pins stay fixed')
  physics.update(nodes.filter(node => node.id !== '1'), [])
  physics.cancel()
  for (const node of nodes) assert.deepEqual(node, before[Number(node.id)])
  assert.equal(physics.active, false)
  physics.begin('0'); physics.release()
  while (physics.active) physics.step()
  assert.equal(physics.diagnostics().hardOverlaps, 0, 'removed retired nodes do not return as ghost obstacles')
  physics.dispose()
})

test('fixed coordinates survive eviction and returning viewport pages, with scope isolation', () => {
  const layout = createForceLayout(), data = denseGraph(3000)
  layout.update(data); const node = layout.nodes[0]
  layout.beginLocalDrag(node.id); layout.moveLocalDrag(-100, -100); layout.releaseLocalDrag()
  while (layout.localActive) layout.stepLocal()
  layout.update({ ...data, nodes: data.nodes.slice(1000), edges: [] })
  assert.ok(layout.localDiagnostics().fixedPositionCache > 0)
  layout.update(data)
  assert.equal(layout.nodeById(node.id).x, -100); assert.equal(layout.nodeById(node.id).y, -100)
  assert.equal(layout.nodeById(node.id).anchored, true)
  layout.update({ ...data, positionScope: 'different-permission-context' })
  assert.equal(layout.nodeById(node.id).anchored, false)
  assert.equal(layout.nodeById(node.id).x, data.nodes[0].x)
  layout.dispose()
})
