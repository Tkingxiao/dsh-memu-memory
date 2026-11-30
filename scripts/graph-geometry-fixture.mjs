// Deterministic multi-component, high-degree graph shared by geometry and browser guards.
export function denseGraph(count = 3000, groupSize = 250) {
  const nodes = [], edges = [], groups = Math.ceil(count / groupSize), columns = Math.ceil(Math.sqrt(groups))
  const stride = Math.sqrt(groupSize) * 68, angle = Math.PI * (3 - Math.sqrt(5))
  for (let i = 0; i < count; i++) {
    const group = Math.floor(i / groupSize), j = i % groupSize, radius = Math.sqrt(j) * 30
    const id = `dense-${String(i).padStart(6, '0')}`
    nodes.push({ id, title: `Cluster ${group + 1} / Memory ${j + 1}`, kind: j === 0 ? 'person' : 'memory',
      strength: .6, x: group % columns * stride + Math.cos(j * angle) * radius,
      y: Math.floor(group / columns) * stride + Math.sin(j * angle) * radius })
    const length = Math.min(groupSize, count - group * groupSize)
    for (let hop = 1; hop <= 6; hop++) if (j + hop < length) edges.push({
      from: id, to: `dense-${String(i + hop).padStart(6, '0')}`, kind: 'relation', source: hop % 3 ? 'auto' : 'user' })
    if (j && j % 3 === 0) edges.push({ from: `dense-${String(group * groupSize).padStart(6, '0')}`, to: id, kind: 'person', source: 'auto' })
  }
  return { overview: true, mode: 'detail', positionScope: `dense-${count}`, nodes, edges }
}

export function graphGeometry(nodes, gap = 0) {
  const columns = new Map(), cell = 48
  let overlaps = 0, maxPenetration = 0, testedPairs = 0
  for (const a of nodes) {
    const x = a.worldX ?? a.x, y = a.worldY ?? a.y, r = a.worldRadius ?? a.radius ?? 9
    const gx = Math.floor(x / cell), gy = Math.floor(y / cell)
    for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) {
      const bucket = columns.get(gx + dx)?.get(gy + dy)
      for (const b of bucket || []) {
        testedPairs++
        const penetration = r + b.r + gap - Math.hypot(x - b.x, y - b.y)
        if (penetration > .05) { overlaps++; maxPenetration = Math.max(maxPenetration, penetration) }
      }
    }
    let column = columns.get(gx)
    if (!column) columns.set(gx, column = new Map())
    let bucket = column.get(gy)
    if (!bucket) column.set(gy, bucket = [])
    bucket.push({ x, y, r })
  }
  return { overlaps, maxPenetration, testedPairs }
}
