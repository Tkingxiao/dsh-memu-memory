// Self-contained so the same deterministic prelayout can run in a Blob worker
// (no extra asset route) or synchronously when CSP/Worker is unavailable.
export function prelayoutGraph(graph) {
  const nodes = graph.nodes || [], positions = new Float64Array(nodes.length * 2)
  const byId = new Map(nodes.map((node, i) => [node.id, i]))
  const adjacency = Array.from(nodes, () => [])
  for (const edge of graph.edges || []) {
    const a = byId.get(edge.from), b = byId.get(edge.to)
    if (a === undefined || b === undefined || a === b) continue
    adjacency[a].push(b); adjacency[b].push(a)
  }
  const seen = new Uint8Array(nodes.length), groups = []
  for (let i = 0; i < nodes.length; i++) {
    if (seen[i]) continue
    seen[i] = 1
    const group = [i]
    for (let j = 0; j < group.length; j++) for (const next of adjacency[group[j]]) {
      if (!seen[next]) { seen[next] = 1; group.push(next) }
    }
    groups.push(group)
  }
  const columns = Math.max(1, Math.ceil(Math.sqrt(groups.length)))
  const largest = groups.reduce((max, group) => Math.max(max, group.length), 1)
  const stride = Math.ceil(Math.sqrt(largest)) * 28 + 80
  groups.forEach((group, g) => {
    const cols = Math.ceil(Math.sqrt(group.length)), rows = Math.ceil(group.length / cols)
    group.forEach((index, j) => {
      const node = nodes[index]
      positions[index * 2] = Number.isFinite(node.x) ? node.x : (g % columns) * stride + (j % cols - (cols - 1) / 2) * 28
      positions[index * 2 + 1] = Number.isFinite(node.y) ? node.y : Math.floor(g / columns) * stride + (Math.floor(j / cols) - (rows - 1) / 2) * 28
    })
  })
  return positions
}

export function createLayoutWorker(win, { onResult, onFallback = () => {}, timeoutMs = 5000 } = {}) {
  let worker = null, url = null, serial = 0, timer = null, failed = false, expectedLength = 0
  const clearTimer = () => { if (timer !== null) { (win.clearTimeout || clearTimeout)(timer); timer = null } }
  const stop = () => { clearTimer(); worker?.terminate(); worker = null; if (url) win.URL.revokeObjectURL(url); url = null }
  const fail = reason => { if (failed) return; failed = true; stop(); onFallback(reason) }
  const request = graph => {
    if (failed) return false
    if (!win.Worker || !win.Blob || !win.URL?.createObjectURL) { fail('worker-unavailable'); return false }
    try {
      if (!worker) {
        const source = `const layout=${prelayoutGraph.toString()};self.onmessage=e=>{const {serial,graph}=e.data;try{const positions=layout(graph);self.postMessage({serial,positions},[positions.buffer])}catch(error){self.postMessage({serial,error:String(error.message||error)})}}`
        url = win.URL.createObjectURL(new win.Blob([source], { type: 'text/javascript' }))
        worker = new win.Worker(url)
        worker.onmessage = event => {
          if (event.data?.serial !== serial) return
          clearTimer()
          if (event.data.error) { fail('worker-layout-error'); return }
          if (!(event.data.positions instanceof Float64Array) || event.data.positions.length !== expectedLength
            || !event.data.positions.every(Number.isFinite)) { fail('worker-invalid-output'); return }
          onResult(event.data.positions)
        }
        worker.onerror = () => fail('worker-start-error')
      }
      clearTimer()
      const requestSerial = ++serial
      expectedLength = graph.nodes.length * 2
      timer = (win.setTimeout || setTimeout)(() => { if (serial === requestSerial) fail('worker-timeout') }, timeoutMs)
      worker.postMessage({ serial: requestSerial, graph: { nodes: graph.nodes.map(({ id, x, y }) => ({ id, x, y })), edges: graph.edges } })
      return true
    } catch { fail('worker-blocked'); return false }
  }
  return { request, cancel() { serial++; clearTimer() }, dispose() { serial++; stop(); failed = true } }
}
