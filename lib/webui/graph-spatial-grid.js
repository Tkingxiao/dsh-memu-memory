/** Numeric two-level keys have no stride assumptions or signed-coordinate collisions. */
export function createSpatialGrid(cellSize = 120) {
  const columns = new Map(), columnPool = [], bucketPool = []
  return {
    reset() {
      for (const column of columns.values()) {
        for (const bucket of column.values()) { bucket.length = 0; bucketPool.push(bucket) }
        column.clear(); columnPool.push(column)
      }
      columns.clear()
    },
    insert(node) {
      const x = Math.floor(node.x / cellSize), y = Math.floor(node.y / cellSize)
      let column = columns.get(x)
      if (!column) columns.set(x, column = columnPool.pop() || new Map())
      let bucket = column.get(y)
      if (!bucket) column.set(y, bucket = bucketPool.pop() || [])
      bucket.push(node)
    },
    get(x, y) { return columns.get(x)?.get(y) },
    dispose() { columns.clear(); columnPool.length = 0; bucketPool.length = 0 },
  }
}

/** A moving local solve updates occupied cells without rebuilding distant rows. */
export function createMutableSpatialGrid(cellSize = 64) {
  const columns = new Map(), locations = new Map()
  const remove = node => {
    const old = locations.get(node)
    if (!old) return
    const column = columns.get(old.x), bucket = column.get(old.y), last = bucket.pop()
    if (last !== node) { bucket[old.index] = last; locations.get(last).index = old.index }
    if (!bucket.length) column.delete(old.y)
    if (!column.size) columns.delete(old.x)
    locations.delete(node)
  }
  const update = node => {
    const x = Math.floor(node.x / cellSize), y = Math.floor(node.y / cellSize), old = locations.get(node)
    if (old?.x === x && old.y === y) return
    remove(node)
    let column = columns.get(x)
    if (!column) columns.set(x, column = new Map())
    let bucket = column.get(y)
    if (!bucket) column.set(y, bucket = [])
    locations.set(node, { x, y, index: bucket.length }); bucket.push(node)
  }
  return {
    update, remove,
    reset(nodes = []) { columns.clear(); locations.clear(); for (const node of nodes) update(node) },
    visit(x, y, radius, callback) {
      const left = Math.floor((x - radius) / cellSize), right = Math.floor((x + radius) / cellSize)
      const top = Math.floor((y - radius) / cellSize), bottom = Math.floor((y + radius) / cellSize)
      for (let gx = left; gx <= right; gx++) {
        const column = columns.get(gx)
        if (!column) continue
        for (let gy = top; gy <= bottom; gy++) {
          const bucket = column.get(gy)
          if (bucket) for (let i = 0; i < bucket.length; i++) callback(bucket[i])
        }
      }
    },
    dispose() { columns.clear(); locations.clear() },
  }
}
