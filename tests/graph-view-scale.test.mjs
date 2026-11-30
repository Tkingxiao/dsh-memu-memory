import test from 'node:test'
import assert from 'node:assert/strict'
import { createSpatialGrid } from '../lib/webui/graph-spatial-grid.js'
import { prelayoutGraph, createLayoutWorker } from '../lib/webui/graph-layout-worker.js'
import { createForceLayout } from '../lib/webui/graph-view.js'
import { createWebGLRenderer } from '../lib/webui/graph-webgl-renderer.js'

test('numeric spatial cells never alias with negative or large coordinates and reset safely', () => {
  const grid = createSpatialGrid(1)
  const a = { id: 'a', x: 1, y: 0 }, b = { id: 'b', x: 0, y: 8192 }, c = { id: 'c', x: -1, y: -8192 }
  for (const node of [a, b, c]) grid.insert(node)
  assert.deepEqual(grid.get(1, 0), [a]); assert.deepEqual(grid.get(0, 8192), [b]); assert.deepEqual(grid.get(-1, -8192), [c])
  grid.reset(); assert.equal(grid.get(1, 0), undefined)
  grid.insert(c); assert.deepEqual(grid.get(-1, -8192), [c]); grid.dispose()
})

test('large prelayout is deterministic, finite, input-preserving and accepts authoritative world coordinates', () => {
  const graph = { nodes: Array.from({ length: 3000 }, (_, i) => ({ id: `n${i}` })), edges: [] }
  const original = structuredClone(graph), positions = prelayoutGraph(graph)
  assert.deepEqual(positions, prelayoutGraph(graph)); assert.ok(positions.every(Number.isFinite))
  assert.equal(new Set(Array.from({ length: 3000 }, (_, i) => JSON.stringify([positions[i * 2], positions[i * 2 + 1]]))).size, 3000)
  assert.deepEqual(graph, original)
  assert.deepEqual([...prelayoutGraph({ nodes: [{ id: 'fixed', x: -12999, y: 20 }], edges: [] })], [-12999, 20])
})

test('Worker absence and CSP constructor rejection report a bounded fallback once', () => {
  for (const win of [{}, { Blob: class {}, URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} }, Worker: class { constructor() { throw new Error('CSP') } } }]) {
    const signals = [], worker = createLayoutWorker(win, { onResult() {}, onFallback: signal => signals.push(signal) })
    assert.equal(worker.request({ nodes: [], edges: [] }), false)
    assert.equal(worker.request({ nodes: [], edges: [] }), false)
    assert.equal(signals.length, 1); worker.dispose()
  }
})

test('Worker transfers positions, ignores stale messages, cancels and releases object URLs', () => {
  let instance, revoked = 0, terminated = 0
  const timers = new Map(), received = []
  const win = { Blob: class {}, URL: { createObjectURL: () => 'blob:test', revokeObjectURL: () => revoked++ },
    setTimeout(fn) { timers.set(1, fn); return 1 }, clearTimeout(id) { timers.delete(id) },
    Worker: class { constructor() { instance = this } postMessage(message) { this.message = message } terminate() { terminated++ } } }
  const worker = createLayoutWorker(win, { onResult: value => received.push(value) })
  const graph = { nodes: [{ id: 'a' }], edges: [] }
  worker.request(graph); const old = instance.message.serial
  worker.request(graph); const current = instance.message.serial
  instance.onmessage({ data: { serial: old, positions: new Float64Array(2) } }); assert.equal(received.length, 0)
  instance.onmessage({ data: { serial: current, positions: new Float64Array([1, 2]) } }); assert.equal(received.length, 1)
  worker.request(graph); worker.cancel()
  instance.onmessage({ data: { serial: instance.message.serial, positions: new Float64Array(2) } }); assert.equal(received.length, 1)
  worker.dispose(); assert.equal(revoked, 1); assert.equal(terminated, 1); assert.equal(timers.size, 0)
})

test('Worker timeouts are observable and clean up the pending instance', () => {
  let timeout, terminated = 0
  const reasons = []
  const worker = createLayoutWorker({ Blob: class {}, URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    setTimeout(fn) { timeout = fn; return 1 }, clearTimeout() {}, Worker: class { postMessage() {} terminate() { terminated++ } } },
  { onResult() {}, onFallback: reason => reasons.push(reason) })
  worker.request({ nodes: [], edges: [] }); timeout()
  assert.deepEqual(reasons, ['worker-timeout']); assert.equal(terminated, 1); worker.dispose()
})

test('malformed Worker coordinates fail over instead of poisoning the canvas', () => {
  let instance
  const reasons = [], worker = createLayoutWorker({ Blob: class {}, URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    setTimeout: () => 1, clearTimeout() {}, Worker: class { constructor() { instance = this } postMessage(message) { this.message = message } terminate() {} } },
  { onResult() { assert.fail('invalid coordinates must never be applied') }, onFallback: reason => reasons.push(reason) })
  worker.request({ nodes: [{ id: 'a' }], edges: [] })
  instance.onmessage({ data: { serial: instance.message.serial, positions: new Float64Array([NaN, 2]) } })
  assert.deepEqual(reasons, ['worker-invalid-output']); worker.dispose()
})

test('coordinate patches preserve pins, cool the large layout and reject corrupt worker output', () => {
  const layout = createForceLayout(), graph = { nodes: Array.from({ length: 3000 }, (_, i) => ({ id: `n${i}` })), edges: [] }
  layout.update(graph)
  assert.equal(layout.active, false)
  layout.pin(layout.nodes[0].id, 4, 8)
  const positions = prelayoutGraph({ nodes: layout.nodes.map(node => ({ id: node.id })), edges: [] })
  assert.equal(layout.applyPositions(positions), true)
  assert.equal(layout.nodes[0].x, 4); assert.equal(layout.nodes[0].y, 8); assert.equal(layout.active, false)
  positions[3] = NaN; assert.equal(layout.applyPositions(positions), false)
  assert.equal(layout.applyPositions(new Float64Array(2)), false); layout.dispose()
})

test('WebGL is a capability-detected optional layer', () => {
  assert.equal(createWebGLRenderer({}), null)
  assert.equal(createWebGLRenderer({ createElement: () => ({ getContext: () => null }) }), null)
  assert.equal(createWebGLRenderer({ createElement() { throw new Error('unsupported') } }), null)
})
