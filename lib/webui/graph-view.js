// 自研力导向关系图引擎：零第三方运行时依赖。
// 数据契约沿用 getGraph：{ nodes:[{id,title,kind,layer,strength,missing,status}], edges:[{from,to,...}] }。
// 物理：空间网格近程斥力 + 连线弹簧 + 可选向心力；fx/fy 非空 = 固定点（pin）。
// 拖动时只模拟「被拖节点的连通簇」，其他簇冻结但作为斥力障碍，避免重合。

import { createSpatialGrid } from './graph-spatial-grid.js'
import { prelayoutGraph, createLayoutWorker } from './graph-layout-worker.js'
import { createWebGLRenderer } from './graph-webgl-renderer.js'
import { createLocalPhysics } from './graph-local-physics.js'

const TAU = Math.PI * 2
const GOLDEN_ANGLE = 2.399963229728653
const CACHE_LIMIT = 800
const PHYSICS_KEYS = new Set(['x', 'y', 'vx', 'vy', 'fx', 'fy', 'locked', 'anchored'])
const clamp = (value, min, max) => Math.max(min, Math.min(max, value))

export const DEFAULT_OPTIONS = Object.freeze({
  repulsion: 120, // 斥力滑杆 30..350 -> SIM.repel * repulsion/120
  distance: 100,  // 连线距离滑杆 40..220 -> baseLen * distance/100
  center: 0,      // 向心力滑杆 0..3，默认关闭（避免小簇被吸到质心）
  labels: true,
  motion: true,
  grid: true,         // 画布背景网格点（Graph Studio 侧栏开关）
  clusterScope: true, // 拖动只模拟连通簇，UI 不暴露
  workerThreshold: 500,
})

const SIM = Object.freeze({
  cell: 120, range: 150, repel: 900, link: .9, centerForce: .012,
  vDecay: .6, alphaDecay: .025, alphaTarget: .02,
})

// 明暗主题下均可读的固定色板；激活色另取宿主 token。
const NODE_COLORS = Object.freeze({
  memory: '#618fcd', must: '#d97768', short: '#8a93a6', entity: '#36a582',
  provisional: '#b9963f', global: '#8b7bd8', missing: '#92959c',
})
// evidence.rule 的固定色板（明暗都可读），与 graph-studio 的 paper 主题一致。
const EDGE_RULES = Object.freeze({
  'entity-mention': '#4f6bdb', conflict: '#d9705f', supersede: '#c08a49',
  'fact-key': '#7a8fbc', 'worker-quote': '#8a7cc0',
})
const edgeColor = (edge, foreground, accent) =>
  edge.rule && EDGE_RULES[edge.rule] ? EDGE_RULES[edge.rule] : edge.manual ? accent : foreground

const nodeColor = node => node.missing ? NODE_COLORS.missing
  : node.kind === 'global' ? NODE_COLORS.global
    : node.kind !== 'memory' ? (node.status === 'provisional' ? NODE_COLORS.provisional : NODE_COLORS.entity)
      : node.layer === 'must_remember' ? NODE_COLORS.must
        : node.layer === 'short_term' ? NODE_COLORS.short : NODE_COLORS.memory

const hashId = value => {
  let hash = 2166136261
  const text = String(value)
  for (let i = 0; i < text.length; i++) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 16777619) }
  return hash >>> 0
}

// ---- 纯布局：不碰 DOM，供单测直接驱动 ------------------------------------
export function createForceLayout(initialOptions = {}) {
  const cache = new Map()
  const edgeLengths = new Map()
  const grid = createSpatialGrid(SIM.cell)
  const local = createLocalPhysics()
  const fixedPositions = new Map()
  let positionScope = null, fixedPositionEvictions = 0
  let nodes = [], edges = [], adjacency = new Map(), components = null
  let signature = '', alpha = 1, options = { ...DEFAULT_OPTIONS, ...initialOptions }
  let dragComp = null, dragging = false, settling = false
  let layoutInitialized = false

  const factors = () => ({
    repel: clamp(options.repulsion, 1, 1000) / 120,
    linkDist: clamp(options.distance, 1, 1000) / 100,
    center: clamp(options.center, 0, 20),
  })
  const baseLenOf = (source, target) => clamp(Math.hypot(source.x - target.x, source.y - target.y) || 56, 48, 160)

  const buildAdjacency = () => {
    const map = new Map()
    for (const edge of edges) {
      if (!map.has(edge.from)) map.set(edge.from, new Set())
      if (!map.has(edge.to)) map.set(edge.to, new Set())
      map.get(edge.from).add(edge.to)
      map.get(edge.to).add(edge.from)
    }
    return map
  }
  // 连通分量按 id 建表，成员引用 cache 里的物理对象；对象身份跨 update 不变。
  const buildComponents = () => {
    const map = new Map()
    for (const node of nodes) {
      if (map.has(node.id)) continue
      const ids = new Set([node.id]), queue = [node.id], members = []
      for (let i = 0; i < queue.length; i++) {
        const id = queue[i], state = cache.get(id)
        if (state) members.push(state)
        for (const next of adjacency.get(id) || []) if (!ids.has(next)) { ids.add(next); queue.push(next) }
      }
      const comp = { ids, members }
      for (const id of ids) map.set(id, comp)
    }
    return map
  }

  const reheat = value => { alpha = Math.max(alpha, value) }
  const componentOf = id => options.clusterScope && components ? components.get(id) : null

  // ---- 花瓣向心布局：从 graph-studio 的 layoutFlower / packDisc / wrapRim 移植 ----
  // 最大簇居中、其余同心环贴着外沿铺开；簇少时把外围簇的节点摊到外圆周上，
  // 所以整体轮廓收成一个圆，而不是散开的螺旋。力模拟只在这个形状上做微调。
  const RING_GAP = 18
  const densityScale = count => clamp(Math.sqrt(900 / Math.max(900, count)), .56, 1)

  const buildGroups = () => {
    const groups = [], seen = new Set()
    for (const node of nodes) {
      if (seen.has(node.id)) continue
      const comp = components?.get(node.id)
      const ids = comp ? [...comp.ids] : [node.id]
      for (const id of ids) seen.add(id)
      const adj = new Map(ids.map(id => [id, []]))
      for (const id of ids) for (const next of adjacency.get(id) || []) if (adj.has(next)) adj.get(id).push(next)
      // 根：度数最大；同度时实体优先，再按 id 稳定排序。
      let root = ids[0], bestScore = -1
      for (const id of ids) {
        const nd = cache.get(id)
        const score = (adj.get(id)?.length || 0) * 10 + (nd?.kind === 'memory' ? 0 : 3)
        if (score > bestScore || (score === bestScore && id < root)) { root = id; bestScore = score }
      }
      const parent = new Map([[root, null]])
      const kids = new Map([[root, []]])
      const level = new Map([[root, 0]])
      const order = [root]
      for (let i = 0; i < order.length; i++) {
        const id = order[i]
        for (const next of adj.get(id) || []) {
          if (parent.has(next)) continue
          parent.set(next, id); kids.set(next, []); level.set(next, level.get(id) + 1)
          kids.get(id).push(next); order.push(next)
        }
      }
      // 子树体量：重枝分到更宽的扇区，兄弟之间才不会挤在一起。
      const weight = new Map()
      for (let i = order.length - 1; i >= 0; i--) {
        const id = order[i]
        let w = 0
        for (const k of kids.get(id) || []) w += weight.get(k)
        weight.set(id, w || 1)
      }
      groups.push({ ids, root, kids, weight })
    }
    groups.sort((a, b) => b.ids.length - a.ids.length)
    return groups
  }

  const placeFlower = (group, ring, minChord, maxRing) => {
    const rootNode = cache.get(group.root)
    if (!rootNode) return
    rootNode.x = 0; rootNode.y = 0
    const stack = [{ id: group.root, x: 0, y: 0, dir: -Math.PI / 2, span: Math.PI * 2 }]
    while (stack.length) {
      const cur = stack.pop()
      const list = group.kids.get(cur.id)
      if (!list || !list.length) continue
      const arr = list.length > 1 ? list.slice().sort((a, b) => group.weight.get(b) - group.weight.get(a)) : list
      let total = 0
      for (const k of arr) total += group.weight.get(k)
      let minShare = Infinity
      for (const k of arr) minShare = Math.min(minShare, cur.span * group.weight.get(k) / total)
      let radius = ring
      if (arr.length > 1 && minShare > 1e-6) {
        radius = Math.max(ring, minChord / (2 * Math.sin(Math.min(Math.PI, minShare) / 2)))
      }
      if (radius > maxRing) radius = maxRing
      // 只有一个孩子时方向轻微偏转：一串记忆会卷成弧形，而不是一条直线。
      const curl = arr.length === 1 ? .62 : 0
      let cursor = cur.dir - cur.span / 2
      for (const k of arr) {
        const share = cur.span * group.weight.get(k) / total
        const a = cursor + share / 2 + curl
        const kn = cache.get(k)
        if (kn) { kn.x = cur.x + Math.cos(a) * radius; kn.y = cur.y + Math.sin(a) * radius }
        stack.push({ id: k, x: kn ? kn.x : cur.x, y: kn ? kn.y : cur.y, dir: a, span: share })
        cursor += share
      }
    }
  }

  // 用「分角度的最大半径」的方差当圆度评分，找方差最小的整体旋转角。
  const chooseRoundestRotation = list => {
    const BINS = 36
    const base = new Float64Array(BINS)
    const head = list[0]
    const binOf = a => Math.min(BINS - 1, Math.floor((a + Math.PI) / (Math.PI * 2) * BINS))
    for (const id of head.ids) {
      const node = cache.get(id)
      if (!node) continue
      const r = Math.hypot(node.x - (head.cx || 0), node.y - (head.cy || 0))
      const b = binOf(Math.atan2(node.y - (head.cy || 0), node.x - (head.cx || 0)))
      if (r > base[b]) base[b] = r
    }
    let bestDelta = 0, bestScore = Infinity
    for (let t = 0; t < 36; t++) {
      const delta = t / 36 * Math.PI * 2
      const prof = Float64Array.from(base)
      for (let i = 1; i < list.length; i++) {
        const g = list[i]
        const d = Math.hypot(g.ax, g.ay)
        const ang = Math.atan2(g.ay, g.ax) + delta
        const r = g.radius
        for (let b = 0; b < BINS; b++) {
          const a = -Math.PI + (b + .5) / BINS * Math.PI * 2
          let diff = a - ang
          while (diff > Math.PI) diff -= Math.PI * 2
          while (diff < -Math.PI) diff += Math.PI * 2
          const perp = d * Math.sin(diff)
          if (Math.abs(perp) >= r || Math.abs(diff) >= Math.PI / 2) continue
          const reach = d * Math.cos(diff) + Math.sqrt(r * r - perp * perp)
          if (reach > prof[b]) prof[b] = reach
        }
      }
      let mean = 0
      for (let b = 0; b < BINS; b++) mean += prof[b]
      mean /= BINS
      let score = 0
      for (let b = 0; b < BINS; b++) score += (prof[b] - mean) * (prof[b] - mean)
      if (score < bestScore) { bestScore = score; bestDelta = delta }
    }
    if (!bestDelta) return
    const cos = Math.cos(bestDelta), sin = Math.sin(bestDelta)
    for (let i = 1; i < list.length; i++) {
      const g = list[i]
      const x = g.ax, y = g.ay
      g.ax = x * cos - y * sin; g.ay = x * sin + y * cos
    }
  }

  // 圆盘排布：最大的一团居中，其余一圈圈贴着它往外铺，整环外沿落在同一个圆上。
  const packDisc = groups => {
    const list = groups.slice().sort((a, b) => b.radius - a.radius)
    if (!list.length) return
    list[0].ax = 0; list[0].ay = 0
    let cursor = list[0].radius + RING_GAP
    let i = 1, ringIdx = 1
    while (i < list.length) {
      const ring = []
      let used = 0, j = i
      while (j < list.length) {
        const c = list[j], d = cursor + c.radius
        const need = (2 * c.radius + RING_GAP) / Math.max(1, d)
        if (ring.length && used + need > Math.PI * 2) break
        ring.push({ c, d, need }); used += need; j++
      }
      let total = 0, outer = cursor
      for (const item of ring) { total += item.need; outer = Math.max(outer, item.d + item.c.radius) }
      const start = -Math.PI / 2 + ringIdx * 0.9
      let acc = 0
      for (const item of ring) {
        const need = (2 * item.c.radius + RING_GAP) / Math.max(1, item.d)
        const mid = start + ((acc + need / 2) / Math.max(1e-6, total)) * Math.PI * 2
        item.c.ax = Math.cos(mid) * item.d; item.c.ay = Math.sin(mid) * item.d
        acc += need
      }
      cursor = outer + RING_GAP; i = j; ringIdx++
    }
    if (list.length <= 12) chooseRoundestRotation(list)
  }

  // 外围摊成圆弧后不再占用整块簇盘。只保留 packDisc 的中心和环绕顺序，
  // 从中心花瓣的真实外缘开始排，满一圈再向外加一圈。全部使用世界坐标。
  const wrapRim = (groups, ring) => {
    if (groups.length < 2) return
    const core = groups.find(g => g.ax === 0 && g.ay === 0)
    const sats = groups.filter(g => g !== core)
    let extent = 0, maxRadius = 0
    for (const id of core.ids) {
      const node = cache.get(id)
      extent = Math.max(extent, Math.hypot(node.x, node.y) + node.radius)
    }
    for (const g of sats) for (const id of g.ids) maxRadius = Math.max(maxRadius, cache.get(id).radius)
    const pitch = Math.max(2 * maxRadius + 6, ring * .5)
    const gap = clamp(extent * .08, RING_GAP, ring)
    const inner = Math.max(extent + gap + maxRadius, pitch * (sats.length + 1) / TAU + pitch / 2)
    const stepAt = radius => 2 * Math.asin(pitch / (2 * radius))
    // 每簇先保留一个位置，余下弧长按节点数量分。窄扇区至少能容纳一个圆。
    const reserved = stepAt(inner), available = TAU - reserved * sats.length
    const count = nodes.length - core.ids.length
    sats.sort((a, b) => Math.atan2(a.ay, a.ax) - Math.atan2(b.ay, b.ax))
    let start = -Math.PI / 2
    for (const g of sats) {
      const size = g.ids.length, sector = reserved + available * size / count
      const middle = start + sector / 2
      start += sector
      const span = Math.max(reserved, sector - reserved * .65)
      const rows = []
      let capacity = 0
      for (let r = inner; capacity < size; r += pitch) {
        const slots = Math.max(1, Math.floor(span / stepAt(r)))
        capacity += slots
        rows.push({ r, capacity })
      }
      // 各圈按容量均分，避免最后一圈只剩几个离群点。小簇不拉满空扇区。
      const positions = []
      for (const row of rows) {
        const n = Math.round(size * row.capacity / capacity) - positions.length
        const step = span / n
        for (let i = 0; i < n; i++) positions.push({ angle: middle + (i - (n - 1) / 2) * step, r: row.r })
      }
      // 沿圆周按子树顺序放置，让同一分支的连线留在相邻的几列里。
      positions.sort((a, b) => a.angle - b.angle || a.r - b.r)
      const stack = [g.root]
      for (const { angle, r } of positions) {
        const id = stack.pop(), node = cache.get(id), children = g.kids.get(id)
        node.x = Math.cos(angle) * r; node.y = Math.sin(angle) * r
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i])
      }
    }
  }

  const layoutFlower = () => {
    if (!nodes.length) return
    const scale = densityScale(nodes.length)
    const ring = 56 * scale
    const minChord = Math.max(22, 44 * scale)
    const maxRing = ring * 2.8
    const groups = buildGroups()
    for (const group of groups) {
      placeFlower(group, ring, minChord, maxRing)
      let l = Infinity, r = -Infinity, t = Infinity, b = -Infinity
      for (const id of group.ids) {
        const node = cache.get(id)
        if (!node) continue
        if (node.x < l) l = node.x
        if (node.x > r) r = node.x
        if (node.y < t) t = node.y
        if (node.y > b) b = node.y
      }
      // 用包围盒中心当簇心：根往往在主枝上，按根对齐会让同心环歪掉。
      group.cx = (l + r) / 2; group.cy = (t + b) / 2
      const dists = []
      for (const id of group.ids) {
        const node = cache.get(id)
        if (node) dists.push(Math.hypot(node.x - group.cx, node.y - group.cy))
      }
      dists.sort((a, b) => a - b)
      const q = dists.length ? dists[Math.min(dists.length - 1, Math.floor(dists.length * .88))] : 0
      group.radius = q + 26
      if (group.cx || group.cy) {
        for (const id of group.ids) {
          const node = cache.get(id)
          if (node) { node.x -= group.cx; node.y -= group.cy }
        }
        group.cx = 0; group.cy = 0
      }
    }
    packDisc(groups)
    for (const group of groups) {
      for (const id of group.ids) {
        const node = cache.get(id)
        if (node) { node.x += group.ax; node.y += group.ay }
      }
    }
    if (groups.length <= 12) wrapRim(groups, ring)
    for (const node of cache.values()) {
      node.vx = 0; node.vy = 0; node.fx = null; node.fy = null; node.locked = false; node.anchored = false
    }
    // 记下每条边的自然长度当弹簧原长，力模拟只做微调。
    for (const edge of edges) {
      const a = edge.source, b = edge.target
      edge.baseLen = a && b ? Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) : 56
      edgeLengths.set(JSON.stringify([edge.from, edge.to, edge.kind || '']), edge.baseLen)
    }
  }

  const update = graph => {
    const nextScope = graph.positionScope ?? graph.scope ?? 'default'
    if (positionScope !== null && positionScope !== nextScope) {
      local.cancel(); cache.clear(); edgeLengths.clear(); fixedPositions.clear()
      nodes = []; signature = ''; layoutInitialized = false
    }
    positionScope = nextScope
    const input = [...new Map((graph?.nodes || []).map(node => [node.id, node])).values()]
      .sort((a, b) => String(a.id).localeCompare(String(b.id)))
    const prepositioned = input.every(node => Number.isFinite(node.x) && Number.isFinite(node.y))
    const ids = new Set(input.map(node => node.id))
    const links = (graph?.edges || []).filter(edge => ids.has(edge.from) && ids.has(edge.to) && edge.from !== edge.to)
    const nextSignature = JSON.stringify([input.map(node => node.id), links.map(edge => [edge.from, edge.to]).sort()])
    const changed = signature !== nextSignature
    // 重排判定要用「上一帧的节点数」：nodes 马上就被新数据覆盖了
    const previousCount = nodes.length
    const degree = new Map()
    for (const edge of links) {
      degree.set(edge.from, (degree.get(edge.from) || 0) + 1)
      degree.set(edge.to, (degree.get(edge.to) || 0) + 1)
    }
    // 新节点按黄金角螺旋落在邻居质心附近（沿用旧播种逻辑）。
    const fresh = input.filter(node => !cache.has(node.id))
    const neighborStates = new Map()
    for (const edge of links) {
      for (const [id, other] of [[edge.from, edge.to], [edge.to, edge.from]]) {
        if (!neighborStates.has(id)) neighborStates.set(id, [])
        neighborStates.get(id).push(other)
      }
    }
    for (let i = 0; i < fresh.length; i++) {
      const node = fresh[i]
      const neighbors = input.length >= options.workerThreshold ? [] : (neighborStates.get(node.id) || []).map(id => cache.get(id)).filter(Boolean)
      const angle = i * GOLDEN_ANGLE
      const radius = neighbors.length ? 32 : 24 * Math.sqrt(i + .5)
      const x = neighbors.length ? neighbors.reduce((sum, n) => sum + n.x, 0) / neighbors.length : 0
      const y = neighbors.length ? neighbors.reduce((sum, n) => sum + n.y, 0) / neighbors.length : 0
      const cols = Math.ceil(Math.sqrt(input.length))
      const large = input.length >= options.workerThreshold
      const saved = fixedPositions.get(node.id)
      cache.set(node.id, { id: node.id,
        x: Number.isFinite(node.x) ? node.x : large ? i % cols * 28 : x + Math.cos(angle) * radius,
        y: Number.isFinite(node.y) ? node.y : large ? Math.floor(i / cols) * 28 : y + Math.sin(angle) * radius,
        vx: 0, vy: 0, fx: null, fy: null, locked: false, anchored: false, ...saved })
    }
    // 只合并数据字段，物理字段（含 pin）永远以缓存为准：心跳刷新不会冲掉摆位。
    nodes = input.map(data => {
      const state = cache.get(data.id)
      for (const [key, value] of Object.entries(data)) if (!PHYSICS_KEYS.has(key)) state[key] = value
      state.degree = degree.get(data.id) || 0
      state.radius = data.kind === 'cluster' ? 10 + Math.min(14, Math.log2(1 + Number(data.count || 1)) * 1.4)
        : 4 + Math.min(3, Math.log2(1 + state.degree)) + clamp(Number(data.strength) || 0, 0, 1) * 2
      return state
    })
    edges = links.map(edge => {
      const source = cache.get(edge.from), target = cache.get(edge.to)
      const key = JSON.stringify([edge.from, edge.to, edge.kind || ''])
      let baseLen = edgeLengths.get(key)
      // 首次见到该边时按当时两端距离记录；自定义摆位后不重算。
      if (baseLen === undefined) {
        baseLen = prepositioned ? Math.max(24, Math.hypot(source.x - target.x, source.y - target.y)) : baseLenOf(source, target)
        edgeLengths.set(key, baseLen)
      }
      // source/target 必须留给物理引擎当节点引用，原始来源记在 manual 上，
      // 否则 edge.source === 'auto' 永远为假（所有边都会被画成手动虚线）。
      return { ...edge, source, target, manual: edge.source !== 'auto', baseLen }
    })
    adjacency = buildAdjacency()
    if (changed) components = buildComponents()
    // 首次加载或从近空图切换到有数据时执行花瓣向心布局，最大簇居中。
    // 心跳更新可能更换截断集合中的节点；已有完整布局时保留位置，避免视图跳动。
    const mostlyFresh = nodes.length > 0 && fresh.length >= Math.ceil(nodes.length * .6)
      && previousCount <= Math.max(8, nodes.length * .2)
    if (changed && nodes.length && (!layoutInitialized || mostlyFresh)) {
      // A heartbeat can arrive while a pointer drag is still live. Re-running
      // the flower layout here clears fx/fy and would make the held node jump
      // back to its seed position. Let the active local/rigid session finish;
      // the next ordinary refresh can reflow if it still needs to.
      const dragInProgress = !!local.session || !!dragComp || dragging
      if (!dragInProgress && (graph.mode === 'classic' || nodes.length < options.workerThreshold) && !prepositioned) layoutFlower()
      layoutInitialized = true
    }
    if (changed) {
      if (nodes.length >= options.workerThreshold || input.every(node => Number.isFinite(node.x) && Number.isFinite(node.y))) alpha = SIM.alphaTarget
      else reheat(signature ? .25 : 1)
    }
    signature = nextSignature
    for (const [id, node] of cache) if (cache.size > CACHE_LIMIT && !ids.has(id)) {
      if (node.fx != null || node.fy != null) {
        fixedPositions.delete(id)
        fixedPositions.set(id, { x: node.x, y: node.y, fx: node.fx, fy: node.fy, locked: node.locked, anchored: node.anchored })
      }
      cache.delete(id)
    }
    while (fixedPositions.size > 4096) { fixedPositions.delete(fixedPositions.keys().next().value); fixedPositionEvictions++ }
    if (edgeLengths.size > 4000) edgeLengths.clear()
    local.update(nodes, edges)
    return changed
  }

  const tick = () => {
    if (!nodes.length) return
    local.invalidate()
    alpha += (SIM.alphaTarget - alpha) * SIM.alphaDecay
    if (alpha < SIM.alphaTarget) alpha = SIM.alphaTarget
    const F = factors()
    // settle() 是同步收敛：期间保持作用域，否则松手那一刻会把全图轻推一遍。
    if (dragComp && !dragging && !settling && alpha < .05) dragComp = null
    const active = dragComp ? dragComp.members : nodes
    const activeIds = dragComp ? dragComp.ids : null
    // 网格装全节点：冻结簇只当障碍施力、自身不被积分，活动簇因此不会与其重合。
    grid.reset()
    for (const node of nodes) grid.insert(node)
    const range2 = SIM.range * SIM.range
    const rep = SIM.repel * F.repel * alpha
    for (const node of active) {
      const gx = Math.floor(node.x / SIM.cell), gy = Math.floor(node.y / SIM.cell)
      for (let ox = -1; ox <= 1; ox++) for (let oy = -1; oy <= 1; oy++) {
        const list = grid.get(gx + ox, gy + oy)
        if (!list) continue
        for (const other of list) {
          if (other === node) continue
          let dx = node.x - other.x, dy = node.y - other.y, d2 = dx * dx + dy * dy
          if (d2 > range2) continue
          if (d2 < 1) {
            // 确定性抖动：重合时分开，但不引入随机数导致位置不可复现。
            const jitter = hashId(node.id) ^ hashId(other.id)
            dx = ((jitter & 1023) / 1023 - .5) || .25
            dy = ((jitter >>> 10 & 1023) / 1023 - .5) || .25
            d2 = dx * dx + dy * dy + 1
          }
          const d = Math.sqrt(d2), f = rep / (d2 + 60)
          node.vx += dx / d * f; node.vy += dy / d * f
        }
      }
    }
    const lk = SIM.link * alpha
    for (const edge of edges) {
      if (activeIds && (!activeIds.has(edge.from) || !activeIds.has(edge.to))) continue
      const p = edge.source, q = edge.target
      if (!p || !q) continue
      const dx = q.x - p.x, dy = q.y - p.y, dist = Math.hypot(dx, dy) || .01
      const f = (dist - edge.baseLen * F.linkDist) / dist * lk
      const fx = dx * f, fy = dy * f
      p.vx += fx; p.vy += fy; q.vx -= fx; q.vy -= fy
    }
    if (F.center > 0 && active.length) {
      let cx = 0, cy = 0
      for (const node of active) { cx += node.x; cy += node.y }
      cx /= active.length; cy /= active.length
      const cf = SIM.centerForce * F.center * alpha
      for (const node of active) { node.vx += (cx - node.x) * cf; node.vy += (cy - node.y) * cf }
    }
    for (const node of active) {
      node.vx = clamp(node.vx, -24, 24); node.vy = clamp(node.vy, -24, 24)
      if (node.fx != null) { node.x = node.fx; node.vx = 0 } else { node.vx *= SIM.vDecay; node.x += node.vx }
      if (node.fy != null) { node.y = node.fy; node.vy = 0 } else { node.vy *= SIM.vDecay; node.y += node.vy }
      if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) { node.x = 0; node.y = 0; node.vx = 0; node.vy = 0 }
      // 硬分离：弹簧链会把节点拉回彼此身上，而斥力在 alpha 落到地板后就没了，
      // 两颗粒一旦停在重叠位置就会永远贴着（用户看到的「打架 / 重合」）。
      // 阈值只看世界坐标与节点半径，绝不跟缩放挂钩：之前写成 24 / viewScale，
      // 缩到最小（k≈.06）时等于要求 400 世界像素间距，每帧互相猛推，整图就是打架。
      // 拖动中只做「别完全重合」的软约束，否则整簇会被锁成刚性块、弹簧拉不动邻居；
      // 松手后才用完整间距。冻结节点与右键锁定节点不被推。
      if (node.fx == null && node.fy == null) {
        const own = (Number(node.radius) || 4) + (dragging ? 2 : 8)
        const gx = Math.floor(node.x / SIM.cell), gy = Math.floor(node.y / SIM.cell)
        for (let ox = -1; ox <= 1; ox++) for (let oy = -1; oy <= 1; oy++) {
          const list = grid.get(gx + ox, gy + oy)
          if (!list) continue
          for (const other of list) {
            if (other === node) continue
            let dx = node.x - other.x, dy = node.y - other.y, d2 = dx * dx + dy * dy
            const minSep = own + (Number(other.radius) || 4), minSep2 = minSep * minSep
            if (d2 >= minSep2) continue
            let d = Math.sqrt(d2)
            if (d < .01) {
              // 完全重合：按 id 哈希给一个确定方向分开，避免随机数让位置不可复现。
              const jitter = hashId(node.id) ^ hashId(other.id)
              dx = ((jitter & 1023) / 1023 - .5) || .25
              dy = ((jitter >>> 10 & 1023) / 1023 - .5) || .25
              d = Math.hypot(dx, dy) || 1
            }
            const push = minSep - d
            node.x += dx / d * push; node.y += dy / d * push
          }
        }
        node.vx *= .3; node.vy *= .3
      }
    }
  }

  return {
    get nodes() { return nodes },
    get edges() { return edges },
    edgesFor: id => local.edgesFor(id),
    get alpha() { return alpha },
    // 空闲时 alpha 落在地板即停止积分：心跳重绘不会让已收敛的布局漂移。
    get active() { return alpha > SIM.alphaTarget + 1e-4 },
    update,
    tick,
    beginLocalDrag(id) {
      const session = local.begin(id)
      for (const node of session?.members || []) if (node.fx == null && node.fy == null) fixedPositions.delete(node.id)
      return session
    },
    moveLocalDrag: (x, y) => local.move(x, y),
    stepLocal: () => local.step(options),
    releaseLocalDrag: immediate => local.release(immediate),
    cancelLocalDrag: () => local.cancel(),
    get localSession() { return local.session },
    get localActive() { return local.active },
    localDiagnostics: () => ({ ...local.diagnostics(), fixedPositionCache: fixedPositions.size, fixedPositionEvictions, positionScope }),
    settle(ticks = 200) {
      settling = true
      try { for (let i = 0; i < ticks; i++) tick() } finally { settling = false }
      alpha = SIM.alphaTarget
    },
    configure(next) {
      const distanceChanged = next?.distance !== undefined && next.distance !== options.distance
      options = { ...options, ...next }
      if (distanceChanged) {
        edgeLengths.clear()
        for (const edge of edges) {
          edge.baseLen = baseLenOf(edge.source, edge.target)
          edgeLengths.set(JSON.stringify([edge.from, edge.to, edge.kind || '']), edge.baseLen)
        }
      }
      reheat(.25)
    },
    reheat,
    cool() { alpha = SIM.alphaTarget; dragComp = null; dragging = false },
    applyPositions(positions) {
      if (!(positions instanceof Float64Array) || positions.length !== nodes.length * 2) return false
      if (!positions.every(Number.isFinite)) return false
      nodes.forEach((node, i) => {
        if (node.fx != null || node.fy != null) return
        node.x = positions[i * 2]; node.y = positions[i * 2 + 1]; node.vx = 0; node.vy = 0
      })
      for (const edge of edges) {
        edge.baseLen = Math.max(1, Math.hypot(edge.source.x - edge.target.x, edge.source.y - edge.target.y))
        edgeLengths.set(JSON.stringify([edge.from, edge.to, edge.kind || '']), edge.baseLen)
      }
      alpha = SIM.alphaTarget
      local.invalidate()
      return true
    },
    // pin = 用户右键锁定（计数、画标记）；hold = 拖动落点（留在原地但不计为锁定）。
    pin(id, x, y) {
      const state = cache.get(id)
      if (!state) return
      state.fx = x; state.fy = y; state.x = x; state.y = y; state.vx = 0; state.vy = 0; state.locked = true
      local.updatePosition(state)
      reheat(.3)
    },
    hold(id, x, y) {
      const state = cache.get(id)
      if (!state) return
      state.fx = x; state.fy = y; state.x = x; state.y = y; state.vx = 0; state.vy = 0
      local.updatePosition(state)
      reheat(.55)
    },
    // 松手：解除临时固定，但把相连边的自然长度改成当前距离 —— 节点留在原地不被
    // 拉回，同时仍是自由节点，之后拖别的节点还能带动它。
    release(id) {
      const state = cache.get(id)
      if (!state) return
      state.fx = null; state.fy = null; state.vx = 0; state.vy = 0
      for (const edge of edges) {
        if (edge.from !== id && edge.to !== id) continue
        edge.baseLen = Math.max(24, Math.hypot(edge.source.x - edge.target.x, edge.source.y - edge.target.y))
        edgeLengths.set(JSON.stringify([edge.from, edge.to, edge.kind || '']), edge.baseLen)
      }
      reheat(.2)
    },
    unpin(id) {
      const state = cache.get(id)
      if (!state) return
      state.fx = null; state.fy = null; state.vx = 0; state.vy = 0; state.locked = false; state.anchored = false
      fixedPositions.delete(id)
      reheat(.3)
    },
    unpinAll() {
      local.cancel(); fixedPositions.clear()
      for (const state of cache.values()) {
        state.fx = null; state.fy = null; state.vx = 0; state.vy = 0; state.locked = false; state.anchored = false
      }
      reheat(.35)
    },
    relayout() {
      local.cancel(); fixedPositions.clear()
      layoutFlower()
      local.invalidate()
      // 重排后按新几何重记弹簧原长，避免旧 baseLen 将节点拉回旧间距并引起振荡。
      // 与 configure 调整距离时使用相同规则。
      edgeLengths.clear()
      for (const edge of edges) {
        edge.baseLen = baseLenOf(edge.source, edge.target)
        edgeLengths.set(JSON.stringify([edge.from, edge.to, edge.kind || '']), edge.baseLen)
      }
      dragComp = null; dragging = false; alpha = 1
    },
    componentOf,
    startDragScope(id) {
      dragging = true
      const comp = componentOf(id)
      dragComp = comp ? { ids: comp.ids, members: comp.members } : null
      reheat(.35)
      return dragComp
    },
    setDragging(value) { dragging = value },
    clearDragScope() { dragComp = null; dragging = false },
    nodeById: id => cache.get(id),
    dispose() { local.dispose(); grid.dispose(); cache.clear(); fixedPositions.clear(); edgeLengths.clear(); nodes = []; edges = []; components = null; adjacency = new Map() },
  }
}

export function fitCamera(nodes, width, height, minZoom = .06) {
  if (!nodes.length) return { x: width / 2, y: height / 2, k: 1 }
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity
  for (const node of nodes) {
    const r = Number(node.radius) || 4
    left = Math.min(left, node.x - r); right = Math.max(right, node.x + r)
    top = Math.min(top, node.y - r); bottom = Math.max(bottom, node.y + r)
  }
  const k = clamp(Math.min(Math.max(32, width - 100) / Math.max(120, right - left),
    Math.max(32, height - 96) / Math.max(120, bottom - top)), minZoom, 1.6)
  return { x: width / 2 - (left + right) * k / 2, y: height / 2 - (top + bottom) * k / 2, k }
}

export function zoomCamera(camera, factor, point, minZoom = .06) {
  const k = clamp(camera.k * factor, minZoom, 5)
  return { k, x: point.x - (point.x - camera.x) * k / camera.k, y: point.y - (point.y - camera.y) * k / camera.k }
}

const overlaps = (a, b) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y

export function placeLabels(candidates, obstacles, width, height) {
  const occupied = [...obstacles], labels = []
  for (const candidate of candidates) {
    const { x, y, radius, textWidth } = candidate
    const positions = [
      { x: x - textWidth / 2, y: y + radius + 5 },
      { x: x - textWidth / 2, y: y - radius - 21 },
      { x: x + radius + 6, y: y - 8 },
      { x: x - radius - textWidth - 6, y: y - 8 },
    ]
    if (candidate.priority) for (const offset of [28, 48, 72]) positions.push(
      { x: x - textWidth / 2, y: y + radius + offset },
      { x: x - textWidth / 2, y: y - radius - 16 - offset },
      { x: x + radius + offset, y: y - 8 },
      { x: x - radius - textWidth - offset, y: y - 8 },
    )
    const box = positions.map(p => ({ ...p, width: textWidth, height: 16 }))
      .find(box => box.x >= 5 && box.y >= 5 && box.x + box.width <= width - 5 && box.y + box.height <= height - 5 &&
        !occupied.some(other => overlaps(box, other)))
    if (!box) continue
    occupied.push({ x: box.x - 3, y: box.y - 2, width: box.width + 6, height: box.height + 4 })
    labels.push({ ...candidate, box })
  }
  return labels
}

// ---- 画布控制器：相机、渲染、指针与键盘 ------------------------------------
export function createGraphView(canvas, { onFocus = () => {}, onZoom = () => {}, onPaint = () => {}, onViewport = () => {},
  onDiagnostic = () => {}, tooltip, reducedMotion = false, emptyLabel = '' } = {}) {
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Canvas 2D is unavailable')
  const layout = createForceLayout()
  let width = 1, height = 1, ratio = 1, camera = { x: 0, y: 0, k: 1 }
  let options = { ...DEFAULT_OPTIONS }, focused = '', hovered = null, gesture = null
  let positionScope = null
  let initialized = false, disposed = false, frame = null, lastTime = 0, accumulator = 0, classicView = false
  const pointers = new Map(), cleanup = [], handledPointerEvents = new WeakSet()
  const win = canvas.ownerDocument.defaultView
  const hitGrid = createSpatialGrid(SIM.cell)
  let hitDirty = true, workerPending = false, workerUsed = false, workerFallback = null, pendingLayoutGraph = null
  let webgl = null, webglAttempted = false, renderer = 'canvas2d'
  let fixedLargeLayout = false
  let dragCachedFrames = 0, dragCachePeakBytes = 0
  let localLayer = null
  const applyPrelayout = positions => {
    workerPending = false
    pendingLayoutGraph = null
    if (disposed || gesture || !layout.applyPositions(positions)) return
    fixedLargeLayout = layout.nodes.length >= options.workerThreshold
    hitDirty = true; fit()
  }
  const worker = createLayoutWorker(win, { onResult: positions => { workerUsed = true; applyPrelayout(positions) },
    onFallback: reason => {
      workerFallback = reason
      onDiagnostic({ code: 'GRAPH_LAYOUT_FALLBACK', reason })
      if (workerPending && pendingLayoutGraph) applyPrelayout(prelayoutGraph(pendingLayoutGraph))
    } })
  const world = point => ({ x: (point.x - camera.x) / camera.k, y: (point.y - camera.y) / camera.k })
  const radius = node => node.kind === 'cluster' ? clamp((Number(node.radius) || 10) * Math.sqrt(camera.k), 11 + Math.floor(Math.log10(Math.max(1, node.count || 1))) * 2, 26)
    : clamp((Number(node.radius) || 4) * Math.sqrt(camera.k), 2.5, 22)
  // 折叠动画/隐藏瞬间画布宽高为 0 时，除零会把 Infinity/NaN 写进相机坐标使整图永久空白。
  // 零尺寸时退回最后一个有效点并保证坐标有限，写相机前仍做有限数校验。
  let lastValidPoint = { x: (Number(width) || 1) / 2, y: (Number(height) || 1) / 2 }
  const point = event => {
    const rect = canvas.getBoundingClientRect()
    if (!rect || !(rect.width > 0) || !(rect.height > 0) || !Number.isFinite(rect.width) || !Number.isFinite(rect.height)) return lastValidPoint
    const p = { x: (event.clientX - rect.left) * width / rect.width, y: (event.clientY - rect.top) * height / rect.height }
    if (Number.isFinite(p.x) && Number.isFinite(p.y)) { lastValidPoint = p; return p }
    return lastValidPoint
  }
  // 命中测试走世界网格；千级节点时避免每次 pointermove 全量扫描。
  // prefer = 当前 hover：极小缩放下几十个节点会挤进同一个像素邻域，纯最近邻会每帧换人，
  // 看起来就是节点之间"打架闪现"。所以只有明显更近（>25%）才换目标。
  const hit = (p, prefer) => {
    const nodes = layout.nodes
    if (!nodes.length) return null
    const target = world(p), reach = Math.max(1, Math.ceil(40 / camera.k / SIM.cell))
    const gx = Math.floor(target.x / SIM.cell), gy = Math.floor(target.y / SIM.cell)
    if (hitDirty) { hitGrid.reset(); for (const node of nodes) hitGrid.insert(node); hitDirty = false }
    const near = node => Math.max(6, radius(node) + 4)
    let closest = null, distance = Infinity, preferDistance = Infinity
    const consider = node => {
      const sx = node.x * camera.k + camera.x, sy = node.y * camera.k + camera.y
      const d = Math.hypot(sx - p.x, sy - p.y)
      if (node === prefer) preferDistance = d
      if (d <= near(node) && d < distance) { closest = node; distance = d }
    }
    // At very small scales a screen target spans too many world-grid cells.
    if (reach > 8) for (const node of nodes) consider(node)
    else for (let ox = -reach; ox <= reach; ox++) for (let oy = -reach; oy <= reach; oy++) {
      for (const node of hitGrid.get(gx + ox, gy + oy) || []) consider(node)
    }
    // 磁滞：只有新候选确实更近（≥2px）才换目标。极小缩放下两颗点可能只差 2-3px，
    // 纯最近邻会随鼠标 1px 抖动来回换人 —— 高亮反复切换就是「打架闪现」。
    if (prefer && preferDistance <= near(prefer) && (!closest || distance > preferDistance - 2)) return prefer
    return closest
  }
  const hideTooltip = () => { if (tooltip) tooltip.hidden = true }
  const setHover = (node, p) => {
    if (hovered !== node) { hovered = node; requestDraw() }
    canvas.style.cursor = gesture ? 'grabbing' : node ? 'pointer' : 'grab'
    if (!tooltip) return
    tooltip.hidden = !node || !!gesture
    if (!node || gesture) return
    tooltip.textContent = node.kind === 'cluster' ? `${node.title || node.id} (${node.count})` : String(node.title || node.id)
    tooltip.style.left = `${clamp(p.x + 14, 6, Math.max(6, width - Math.min(260, width - 12)))}px`
    tooltip.style.top = `${(canvas.offsetTop || 0) + clamp(p.y + 16, 6, height - 60)}px`
  }
  const restoreGesture = current => {
    if (!current?.snapshot) return
    if (current.localPhysics) layout.cancelLocalDrag()
    hitDirty = true
    for (const saved of current.snapshot) {
      const state = layout.nodeById(saved.id)
      if (!state) continue
      state.fx = saved.fx; state.fy = saved.fy; state.locked = saved.locked === true; state.anchored = saved.anchored === true
      state.x = saved.x; state.y = saved.y; state.vx = 0; state.vy = 0
    }
    layout.clearDragScope()
  }
  const drawGrid = alpha => {
    const step = 34 * camera.k
    if (step < 12) return
    const ox = ((camera.x % step) + step) % step, oy = ((camera.y % step) + step) % step
    context.fillStyle = context.strokeStyle
    context.globalAlpha = alpha
    context.beginPath()
    for (let x = ox; x < width; x += step) for (let y = oy; y < height; y += step) context.rect(x, y, 1.2, 1.2)
    context.fill()
  }
  const invalidateDragLayer = () => { localLayer = null }
  const drawDraggedNode = (node, foreground, background, accent, emphasis = true) => {
    const x = node.x * camera.k + camera.x, y = node.y * camera.k + camera.y, r = radius(node)
    if (x < -50 || y < -50 || x > width + 50 || y > height + 50) return
    context.globalAlpha = 1; context.setLineDash([])
    if (!emphasis && layout.nodes.length > 2400 && camera.k < .3) {
      context.fillStyle = nodeColor(node); context.beginPath(); context.arc(x, y, 1, 0, TAU); context.fill()
      return
    }
    context.fillStyle = nodeColor(node); context.beginPath(); context.arc(x, y, r, 0, TAU); context.fill()
    if (node.kind === 'cluster') {
      context.font = '10px system-ui, sans-serif'; context.textAlign = 'center'; context.textBaseline = 'middle'
      context.fillStyle = background; context.fillText(String(node.count), x, y)
    }
    if (node.locked) { context.fillStyle = background; context.fillRect(x - 1.5, y - 1.5, 3, 3) }
    if (node.status === 'provisional') {
      context.strokeStyle = nodeColor(node); context.setLineDash([3, 3])
      context.beginPath(); context.ellipse(x, y, r + 5, r + 5, 0, 0, TAU); context.stroke(); context.setLineDash([])
    }
    if (emphasis) {
      context.strokeStyle = accent; context.lineWidth = 1.5
      context.beginPath(); context.ellipse(x, y, r + 4, r + 4, 0, 0, TAU); context.stroke()
    }
    if (options.labels && emphasis) {
      context.font = '12px system-ui, sans-serif'; context.textAlign = 'center'; context.textBaseline = 'top'
      context.strokeStyle = background; context.lineWidth = 3.5
      const label = String(node.title || node.id)
      context.strokeText(label, x, y + r + 4); context.fillStyle = foreground; context.fillText(label, x, y + r + 4)
    }
    context.globalAlpha = 1
  }
  const drawLocal = (session, foreground, background, accent) => {
    const batches = new Map()
    for (const edge of session.edgeSet) {
      const a = { x: edge.source.x * camera.k + camera.x, y: edge.source.y * camera.k + camera.y }
      const b = { x: edge.target.x * camera.k + camera.x, y: edge.target.y * camera.k + camera.y }
      if (Math.max(a.x, b.x) < -40 || Math.min(a.x, b.x) > width + 40
        || Math.max(a.y, b.y) < -40 || Math.min(a.y, b.y) > height + 40) continue
      const primary = edge.from === session.root.id || edge.to === session.root.id
      if (!primary && layout.nodes.length > 2400 && camera.k < .3) continue
      const color = edgeColor(edge, foreground, accent), key = JSON.stringify([primary, color, edge.manual])
      let batch = batches.get(key)
      if (!batch) batches.set(key, batch = { primary, color, manual: edge.manual, list: [] })
      batch.list.push({ edge, a, b })
    }
    for (const batch of [...batches.values()].sort((a, b) => Number(a.primary) - Number(b.primary))) {
      context.strokeStyle = batch.color
      context.globalAlpha = batch.primary ? .65 : .15; context.lineWidth = batch.primary ? 1.5 : .8
      context.setLineDash(batch.manual ? [5, 4] : [])
      context.beginPath()
      for (const { a, b } of batch.list) { context.moveTo(a.x, a.y); context.lineTo(b.x, b.y) }
      context.stroke(); context.setLineDash([])
      if (!batch.manual || camera.k < .3) continue
      context.fillStyle = batch.color
      context.beginPath()
      for (const { edge, a, b } of batch.list) {
        if (edge.rule === 'entity-mention' || edge.rule === 'conflict') continue
        const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy)
        if (d <= 22) continue
        const ux = dx / d, uy = dy / d, rr = radius(edge.target) + 3
        const hx = b.x - ux * rr, hy = b.y - uy * rr
        if (hx < -10 || hy < -10 || hx > width + 10 || hy > height + 10) continue
        context.moveTo(hx, hy)
        context.lineTo(hx - ux * 7 - uy * 3.4, hy - uy * 7 + ux * 3.4)
        context.lineTo(hx - ux * 7 + uy * 3.4, hy - uy * 7 - ux * 3.4)
        context.closePath()
      }
      context.fill()
    }
    for (const node of session.members) drawDraggedNode(node, foreground, background, accent, node === session.root)
    context.globalAlpha = 1
  }
  const draw = () => {
    context.setTransform(ratio, 0, 0, ratio, 0, 0)
    context.clearRect(0, 0, width, height)
    const style = win.getComputedStyle(canvas)
    const foreground = style.color || '#202020'
    const background = style.getPropertyValue('--dsw-alias-bg-layer-1').trim() || '#ffffff'
    const accent = style.getPropertyValue('--dsw-alias-brand-primary').trim() || '#3b5bdb'
    const dynamic = layout.localSession
    if (!dynamic) localLayer = null
    if (dynamic && localLayer?.session === dynamic && localLayer.version === dynamic.version) {
      context.drawImage(localLayer.canvas, 0, 0, width, height)
      drawLocal(dynamic, foreground, background, accent)
      dragCachedFrames++; onPaint(); return
    }
    const active = dynamic?.root.id || (gesture?.type === 'node' ? gesture.node?.id : null) || hovered?.id || focused
    const neighbors = new Set(active ? [active] : [])
    const far = layout.nodes.length > 2400 && camera.k < .3
    for (const edge of active ? layout.edgesFor(active) : []) {
      if (edge.from === active) neighbors.add(edge.to)
      if (edge.to === active) neighbors.add(edge.from)
    }
    context.strokeStyle = foreground
    // 呼吸只在模拟活跃时出现：冷却后不再为了透明度自续帧（空闲 = 零帧、零 GPU）。
    const breath = options.motion && !reducedMotion && layout.active ? .06 + .025 * Math.sin(Date.now() / 900) : .07
    if (options.grid !== false) drawGrid(breath)
    // 边：自动边实线、手动/worker 边虚线并按「主语 → 宾语」画箭头，两批各自一次 stroke。
    const k = camera.k, ox = camera.x, oy = camera.y
    // 按「rule 颜色 + 实/虚 + 是否簇间骨架」分组，每组一次 stroke；最多 6 色，开销可控。
    const batches = new Map()
    for (const edge of far ? [] : layout.edges) {
      if (dynamic && (dynamic.ids.has(edge.from) || dynamic.ids.has(edge.to))) continue
      const a = { x: edge.source.x * k + ox, y: edge.source.y * k + oy }
      const b = { x: edge.target.x * k + ox, y: edge.target.y * k + oy }
      if ((a.x < -40 && b.x < -40) || (a.x > width + 40 && b.x > width + 40)) continue
      if ((a.y < -40 && b.y < -40) || (a.y > height + 40 && b.y > height + 40)) continue
      const color = edgeColor(edge, foreground, accent)
      const skeleton = edge.source.kind !== 'memory' && edge.target.kind !== 'memory'
      const key = `${color}|${edge.manual ? 'd' : 's'}|${skeleton ? 'k' : 'n'}`
      let batch = batches.get(key)
      if (!batch) batches.set(key, batch = { color, manual: edge.manual, skeleton, list: [] })
      batch.list.push({ edge, a, b })
    }
    context.lineWidth = .8
    for (const batch of batches.values()) {
      context.strokeStyle = batch.color
      context.globalAlpha = active ? .055 : (batch.skeleton ? .1 : batch.manual ? .24 : .16)
      context.setLineDash(batch.manual ? [5, 4] : [])
      context.beginPath()
      for (const item of batch.list) { context.moveTo(item.a.x, item.a.y); context.lineTo(item.b.x, item.b.y) }
      context.stroke()
      context.setLineDash([])
      // 箭头只表示有向断言：提及/冲突是关系型证据，不画箭头（与 HTML 一致）。
      if (batch.manual && camera.k >= .3) {
        context.fillStyle = batch.color
        context.globalAlpha = active ? .22 : .4
        context.beginPath()
        for (const item of batch.list) {
          if (item.edge.rule === 'entity-mention' || item.edge.rule === 'conflict') continue
          const dx = item.b.x - item.a.x, dy = item.b.y - item.a.y, d = Math.hypot(dx, dy)
          if (d <= 22) continue
          const ux = dx / d, uy = dy / d, rr = radius(item.edge.target) + 3
          const hx = item.b.x - ux * rr, hy = item.b.y - uy * rr
          if (hx < -10 || hy < -10 || hx > width + 10 || hy > height + 10) continue
          context.moveTo(hx, hy)
          context.lineTo(hx - ux * 7 - uy * 3.4, hy - uy * 7 + ux * 3.4)
          context.lineTo(hx - ux * 7 + uy * 3.4, hy - uy * 7 - ux * 3.4)
          context.closePath()
        }
        context.fill()
      }
    }
    if (active) {
      context.globalAlpha = .6; context.lineWidth = 1.5; context.strokeStyle = accent
      context.beginPath()
      for (const edge of layout.edges) {
        if (edge.from !== active && edge.to !== active) continue
        if (dynamic) continue
        context.moveTo(edge.source.x * k + ox, edge.source.y * k + oy)
        context.lineTo(edge.target.x * k + ox, edge.target.y * k + oy)
      }
      context.stroke()
    }
    context.globalAlpha = 1
    context.strokeStyle = foreground
    let visible = []
    for (const node of layout.nodes) {
      if (dynamic?.ids.has(node.id)) continue
      const x = node.x * k + ox, y = node.y * k + oy
      // 留足裁剪余量：拖动时硬分离会把邻簇推开，小视口下也不该让节点突然消失
      // （可见性仍由下面的点层 LOD 与标签视口裁剪兜底）。
      if (x >= -120 && x <= width + 120 && y >= -120 && y <= height + 120) visible.push({ node, x, y, r: radius(node) })
    }
    const dots = far
    let gpuCanvas = null
    if (layout.nodes.length > 20000 && options.webgl !== false) {
      if (!webglAttempted) {
        webglAttempted = true
        webgl = createWebGLRenderer(canvas.ownerDocument, () => {
          renderer = 'canvas2d'; onDiagnostic({ code: 'GRAPH_WEBGL_FALLBACK', reason: 'context-lost' }); requestDraw()
        })
        if (!webgl) onDiagnostic({ code: 'GRAPH_WEBGL_FALLBACK', reason: 'webgl2-unavailable' })
      }
      if (dots) for (const point of visible) point.r = 1
      gpuCanvas = webgl?.draw(visible, width, height, ratio, nodeColor, node => !dots && !!active && !neighbors.has(node.id))
      if (gpuCanvas) context.drawImage(gpuCanvas, 0, 0, width, height)
    }
    renderer = gpuCanvas ? 'webgl2' : 'canvas2d'
    if (!gpuCanvas && layout.nodes.length > 20000 && visible.length > 8000) {
      const stride = Math.ceil(visible.length / 8000)
      visible = visible.filter((point, i) => i % stride === 0 || neighbors.has(point.node.id))
    }
    if (gpuCanvas) {
      // Labels, focus and tooltip still use the 2D/accessibility controller.
    } else if (dots) {
      // Keep the classic circular node shape in the distant layer too.
      const groups = new Map()
      for (const { node, x, y } of visible) {
        const color = nodeColor(node)
        let list = groups.get(color)
        if (!list) groups.set(color, list = [])
        list.push(x, y)
      }
      context.globalAlpha = 1
      for (const [color, list] of groups) {
        context.fillStyle = color
        context.beginPath()
        for (let i = 0; i < list.length; i += 2) {
          context.moveTo(list[i] + 1, list[i + 1]); context.arc(list[i], list[i + 1], 1, 0, TAU)
        }
        context.fill()
      }
    } else {
      // 详细层：按「颜色 + 是否淡出」分组，每节点仍恰好一次 ctx.arc。
      const groups = new Map()
      for (const p of visible) {
        const faded = !!active && !neighbors.has(p.node.id)
        const key = nodeColor(p.node) + (faded ? '|d' : '|n')
        let list = groups.get(key)
        if (!list) groups.set(key, list = [])
        list.push(p)
      }
      for (const [key, list] of groups) {
        const [color, mode] = key.split('|')
        context.globalAlpha = mode === 'd' ? .22 : 1
        context.fillStyle = color
        context.beginPath()
        for (const p of list) { context.moveTo(p.x + p.r, p.y); context.arc(p.x, p.y, p.r, 0, TAU) }
        context.fill()
      }
      context.globalAlpha = 1
      const queryHighlight = String(options.query || '').trim().toLowerCase()
      // 临时实体虚线环 / 固定标记：环用 ellipse、标记用 rect，均不污染 arc 计数。
      for (const p of visible) {
        const node = p.node
        if (node.kind === 'cluster') {
          context.font = '10px system-ui, sans-serif'; context.textAlign = 'center'; context.textBaseline = 'middle'
          context.fillStyle = background; context.fillText(String(node.count), p.x, p.y)
        }
        if (node.status === 'provisional') {
          context.strokeStyle = nodeColor(node); context.lineWidth = 1.2; context.setLineDash([3, 3])
          context.beginPath(); context.ellipse(p.x, p.y, p.r + 5, p.r + 5, 0, 0, TAU); context.stroke()
          context.setLineDash([])
        }
        if (node.locked) {
          context.fillStyle = background; context.globalAlpha = .95
          context.fillRect(p.x - 1.5, p.y - 1.5, 3, 3); context.globalAlpha = 1
        }
        if (node.id === active || node.id === hovered?.id) {
          context.strokeStyle = node.id === active ? accent : nodeColor(node); context.lineWidth = 1.5
          context.beginPath(); context.ellipse(p.x, p.y, p.r + 4, p.r + 4, 0, 0, TAU); context.stroke()
        }
        // 工作台搜索命中：与 HTML 的 query 高亮一致，不增加 arc 计数。
        if (queryHighlight && String(node.title || node.id).toLowerCase().includes(queryHighlight)) {
          context.strokeStyle = accent; context.lineWidth = 2
          context.beginPath(); context.ellipse(p.x, p.y, p.r + 4, p.r + 4, 0, 0, TAU); context.stroke()
        }
      }
    }
    context.globalAlpha = 1
    context.strokeStyle = foreground
    if (options.labels && !dots) {
      // 原版标签逻辑：按缩放决定铺多少、缩得越小字越淡、拖动/平移时只画焦点，
      // 冲突时下移一行、仍冲突就跳过；文字用背景色描边当 halo。
      context.font = '11.5px -apple-system,"PingFang SC","Microsoft YaHei",sans-serif'
      const inView = visible.filter(p => p.x > -60 && p.x < width + 60 && p.y > -60 && p.y < height + 60)
      const showAll = (camera.k >= .55 || visible.length < 34) && inView.length <= 260
      const minDeg = inView.length > 260 ? 9999 : 3
      const zoomFade = clamp((camera.k - .3) / .35, 0, 1)
      const panning = gesture?.type === 'pan' && gesture.moved
      const draggingNode = gesture?.type === 'node' && gesture.moved
      const interactive = (draggingNode || panning) && layout.nodes.length > 400
      const candidates = interactive
        ? inView.filter(p => p.node.id === active)
        : showAll ? inView : inView.filter(p => p.node.id === active || p.node.degree >= minDeg)
      const ordered = candidates.length > 260 ? candidates.slice(0, 260) : candidates
      ordered.sort((a, b) => Number(b.node.id === active) - Number(a.node.id === active) || b.node.degree - a.node.degree)
      const placed = []
      context.textAlign = 'center'; context.textBaseline = 'top'
      for (const p of ordered) {
        if (active && !neighbors.has(p.node.id)) continue
        const must = p.node.id === active
        if (!must) {
          if (!showAll && p.node.degree < minDeg) continue
          if (zoomFade < .02) continue
        }
        const label = p.node.kind === 'cluster' ? `${p.node.title || p.node.id} (${p.node.count})` : String(p.node.title || p.node.id)
        const w = context.measureText(label).width
        const boxOf = yy => ({ l: p.x - w / 2 - 3, t: yy - 1, r: p.x + w / 2 + 3, b: yy + 14 })
        const clash = r => placed.some(q => r.l < q.r && r.r > q.l && r.t < q.b && r.b > q.t)
        let yy = p.y + p.r + 4
        let box = boxOf(yy)
        if (clash(box)) { yy += 16; box = boxOf(yy); if (clash(box)) continue }
        if (box.l < 2 || box.r > width - 2 || box.b > height - 2) continue
        placed.push(box)
        context.globalAlpha = must ? 1 : .78 * Math.max(.35, zoomFade)
        context.lineWidth = 3.5; context.strokeStyle = background; context.lineJoin = 'round'
        context.strokeText(label, p.x, yy)
        context.fillStyle = foreground
        context.fillText(label, p.x, yy)
      }
      context.globalAlpha = 1
    } else if (options.labels && dots && active && !dynamic) {
      const focus = layout.nodes.find(node => node.id === active)
      if (focus) {
        context.font = '12px system-ui, sans-serif'; context.textAlign = 'center'; context.textBaseline = 'top'
        context.fillStyle = foreground
        context.fillText(String(focus.title || focus.id), focus.x * k + ox, focus.y * k + oy + 10)
      }
    }
    if (!layout.nodes.length && emptyLabel) {
      context.font = '13px system-ui, sans-serif'; context.textAlign = 'center'; context.textBaseline = 'middle'
      context.fillStyle = foreground; context.globalAlpha = .55
      context.fillText(emptyLabel, width / 2, height / 2); context.globalAlpha = 1
    }
    if (dynamic) {
      // Only the untouched background is cached. Every member of the actual
      // spring/collision solve and every incident edge is redrawn each frame.
      try {
        const layer = canvas.ownerDocument.createElement('canvas')
        const scale = Math.min(1, Math.sqrt(16 * 1024 * 1024 / (4 * canvas.width * canvas.height)))
        layer.width = Math.max(1, Math.floor(canvas.width * scale)); layer.height = Math.max(1, Math.floor(canvas.height * scale))
        const target = layer.getContext('2d')
        if (!target) throw new Error('canvas snapshot unavailable')
        target.drawImage(canvas, 0, 0, layer.width, layer.height)
        localLayer = { session: dynamic, version: dynamic.version, canvas: layer }
        dragCachePeakBytes = Math.max(dragCachePeakBytes, layer.width * layer.height * 4)
      } catch { localLayer = null }
      drawLocal(dynamic, foreground, background, accent)
    }
    // 每真正重绘一次计数一次：缩略图据此决定要不要拷贝，空闲期不再白拷纹理。
    onPaint()
  }
  const animate = time => {
    frame = null
    if (disposed) return
    // A press that has not moved yet must not run the local solve. Otherwise the
    // edge springs drag the stragglers toward the held node, and the click path
    // (no movement = click) restores every saved position — which reads as
    // "pulled over, then snapped back the moment you let go".
    const heldStill = gesture?.localPhysics === true && gesture.moved !== true
    const localStepping = layout.localActive && options.motion && !reducedMotion && !heldStill
    const stepping = !layout.localSession && options.motion && !reducedMotion && layout.active
    if (localStepping || stepping) {
      accumulator += lastTime ? Math.min(64, time - lastTime) : 17
      let steps = 0
      const maxSteps = localStepping ? 3 : layout.nodes.length >= options.workerThreshold ? 1 : 4
      for (; accumulator >= 1000 / 60 && steps < maxSteps; accumulator -= 1000 / 60, steps++) {
        if (localStepping) { if (layout.localActive) layout.stepLocal() }
        else layout.tick()
      }
      if (steps) hitDirty = true
      if (steps === maxSteps) accumulator = Math.min(accumulator, 1000 / 60)
      lastTime = time
    } else { lastTime = 0; accumulator = 0 }
    draw()
    // 只有物理仍在跑（模拟活跃 / 拖动 / 收敛）才自续帧。
    // 冷却后不再空转重绘：GPU 占用会随布局收敛回落，而不是长期占住一档。
    // 悬停、相机、数据变化、缩放等路径各自 requestDraw 一帧，画面依旧即时更新。
    const continueLocal = layout.localActive && options.motion && !reducedMotion && !heldStill
    const continueLayout = !layout.localSession && options.motion && !reducedMotion && layout.active
    if (continueLayout || continueLocal) requestDraw()
  }
  function requestDraw() {
    if (!disposed && frame === null) frame = win.requestAnimationFrame(animate)
  }
  const viewport = () => ({ zoom: camera.k, bbox: { minX: -camera.x / camera.k, minY: -camera.y / camera.k,
    maxX: (width - camera.x) / camera.k, maxY: (height - camera.y) / camera.k } })
  const notifyCamera = () => { invalidateDragLayer(); onZoom(camera.k); onViewport(viewport()); requestDraw() }
  const minimumZoom = () => classicView ? Math.min(.06, fitCamera(layout.nodes, width, height, 1e-6).k * .5) : .06
  const fit = () => { camera = fitCamera(layout.nodes, width, height, classicView ? 1e-6 : .06); hideTooltip(); notifyCamera() }
  const zoom = (factor, p = { x: width / 2, y: height / 2 }) => {
    if (!Number.isFinite(factor) || factor <= 0 || !Number.isFinite(p?.x) || !Number.isFinite(p?.y)) return
    worker.cancel(); workerPending = false; pendingLayoutGraph = null
    const next = zoomCamera(camera, factor, p, minimumZoom())
    if (!Number.isFinite(next.x) || !Number.isFinite(next.y) || !Number.isFinite(next.k) || next.k <= 0) return
    camera = next; hideTooltip(); notifyCamera()
  }
  const setViewport = value => {
    if (disposed || !value || typeof value !== 'object' || Array.isArray(value)
      || !Number.isFinite(value.zoom) || value.zoom < minimumZoom() || value.zoom > 5) return false
    const k = value.zoom, bbox = value.bbox
    let x, y
    if (bbox !== undefined) {
      if (!bbox || typeof bbox !== 'object' || Array.isArray(bbox) || value.x !== undefined || value.y !== undefined
        || ![bbox.minX, bbox.minY, bbox.maxX, bbox.maxY].every(Number.isFinite)
        || bbox.minX >= bbox.maxX || bbox.minY >= bbox.maxY) return false
      // Preserve the saved world origin and zoom across canvas resizes.
      x = k === camera.k && bbox.minX === -camera.x / k ? camera.x : -bbox.minX * k
      y = k === camera.k && bbox.minY === -camera.y / k ? camera.y : -bbox.minY * k
    } else { x = value.x; y = value.y }
    if (![x, y].every(Number.isFinite)) return false
    const minX = -x / k, minY = -y / k, maxX = (width - x) / k, maxY = (height - y) / k
    if (![minX, minY, maxX, maxY].every(Number.isFinite) || minX >= maxX || minY >= maxY) return false
    // A stale prelayout must not fit the camera after a programmatic restore.
    worker.cancel(); workerPending = false; pendingLayoutGraph = null
    if (camera.x === x && camera.y === y && camera.k === k) return true
    const zoomChanged = camera.k !== k
    camera = { x, y, k }
    if (gesture?.type === 'pinch' && pointers.size >= 2) {
      const [a, b] = [...pointers.values()]
      gesture.camera = { ...camera }
      gesture.distance = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y))
      gesture.center = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
    } else if (gesture && pointers.size) {
      const p = pointers.values().next().value
      if (gesture.node) {
        const w = world(p)
        gesture.offset = { x: gesture.node.x - w.x, y: gesture.node.y - w.y }
      } else { gesture.start = p; gesture.camera = { ...camera } }
    }
    invalidateDragLayer(); hideTooltip()
    if (zoomChanged) onZoom(k)
    // Restoring an RPC/search snapshot is not a new viewport-fetch request.
    requestDraw()
    return true
  }
  const resize = () => {
    const rect = canvas.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const nextWidth = rect.width, nextHeight = rect.height
    camera.x += (nextWidth - width) / 2; camera.y += (nextHeight - height) / 2
    width = nextWidth; height = nextHeight; ratio = Math.min(2, win.devicePixelRatio || 1)
    canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio)
    invalidateDragLayer()
    requestDraw()
  }
  const startPinch = () => {
    restoreGesture(gesture)
    const [a, b] = [...pointers.values()]
    gesture = { type: 'pinch', distance: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)), camera: { ...camera },
      center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, moved: true }
  }
  const down = event => {
    if (event.button !== 0 && event.pointerType !== 'touch') return
    event.preventDefault()
    worker.cancel(); workerPending = false
    canvas.focus({ preventScroll: true })
    const p = point(event)
    pointers.set(event.pointerId, p)
    canvas.setPointerCapture?.(event.pointerId)
    if (pointers.size >= 2) { startPinch(); hideTooltip(); return }
    const node = hit(p)
    const w = world(p)
    const component = node ? layout.componentOf(node.id) : null
    // Use the same rooted elastic solve at every scale. Shift remains the
    // explicit rigid translation gesture.
    const localPhysics = !!node && !event.shiftKey
    const mode = localPhysics ? 'node' : (node && component && event.shiftKey ? 'rigid' : 'component')
    const members = mode === 'rigid' ? component.members : (node ? [node] : [])
    gesture = { type: node ? 'node' : 'pan', node, mode, members, start: p, camera: { ...camera }, moved: false,
      localPhysics,
      offset: node ? { x: node.x - w.x, y: node.y - w.y } : null,
    snapshot: (localPhysics ? members : (component?.members || members)).map(m =>
      ({ id: m.id, x: m.x, y: m.y, fx: m.fx, fy: m.fy, locked: m.locked, anchored: m.anchored })) }
    if (node) {
      if (gesture.localPhysics) { layout.beginLocalDrag(node.id); layout.cool() }
      else {
        layout.startDragScope(node.id)
        // A normal drag is elastic; only the root is temporarily fixed.
        if (gesture.mode === 'rigid') for (const m of members) layout.hold(m.id, m.x, m.y)
        else layout.hold(node.id, node.x, node.y)
        layout.setDragging(true)
      }
    }
    hideTooltip()
    canvas.style.cursor = 'grabbing'
    requestDraw()
  }
  const move = event => {
    if (handledPointerEvents.has(event)) return
    handledPointerEvents.add(event)
    const p = point(event)
    if (!pointers.has(event.pointerId) || !gesture) { setHover(hit(p, hovered), p); return }
    pointers.set(event.pointerId, p)
    if (gesture.type === 'pinch') {
      if (pointers.size < 2) return
      const [a, b] = [...pointers.values()]
      const center = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
      camera = zoomCamera(gesture.camera, Math.hypot(b.x - a.x, b.y - a.y) / gesture.distance, gesture.center, minimumZoom())
      camera.x += center.x - gesture.center.x; camera.y += center.y - gesture.center.y
      notifyCamera()
    } else {
      gesture.moved ||= Math.hypot(p.x - gesture.start.x, p.y - gesture.start.y) > 5
      if (!gesture.moved) return
      if (gesture.node) {
        const w = world(p), node = gesture.node
        if (gesture.mode === 'rigid') {
          const nx = w.x + gesture.offset.x, ny = w.y + gesture.offset.y
          const dx = nx - node.fx, dy = ny - node.fy
          for (const m of gesture.members) layout.hold(m.id, m.fx + dx, m.fy + dy)
        } else if (gesture.localPhysics) layout.moveLocalDrag(w.x + gesture.offset.x, w.y + gesture.offset.y)
        else layout.hold(node.id, w.x + gesture.offset.x, w.y + gesture.offset.y)
        if (!gesture.localPhysics) {
          if (reducedMotion || !options.motion) layout.settle(2)
          else layout.tick()
        } else {
          layout.cool()
          if (reducedMotion || !options.motion) { layout.stepLocal(); layout.stepLocal() }
        }
        hitDirty = true
      } else {
        camera.x = gesture.camera.x + p.x - gesture.start.x; camera.y = gesture.camera.y + p.y - gesture.start.y
      }
      if (gesture.node) requestDraw()
      else notifyCamera()
    }
  }
  const up = event => {
    if (handledPointerEvents.has(event)) return
    handledPointerEvents.add(event)
    if (!pointers.has(event.pointerId)) return
    const cancelled = event.type === 'pointercancel'
    const selected = gesture?.node
    const click = !cancelled && !gesture?.moved && gesture?.type !== 'pinch' && (event.detail ?? 1) < 2
    if (click || cancelled) {
      // 单击不留下临时 pin；取消/Esc 恢复按下前的摆位。
      restoreGesture(gesture)
    } else if (selected && gesture.localPhysics) {
      layout.releaseLocalDrag(reducedMotion || !options.motion)
      if (reducedMotion || !options.motion) for (let i = 0; i < 240 && layout.localActive; i++) layout.stepLocal()
    } else if (selected && gesture.mode === 'component') {
      const saved = gesture.snapshot.find(item => item.id === selected.id)
      const state = layout.nodeById(selected.id)
      if (state) {
        if (saved?.locked || saved?.fx != null) {
          state.fx = state.x; state.fy = state.y; state.locked = saved.locked === true
          state.vx = 0; state.vy = 0
        } else {
          state.fx = state.x; state.fy = state.y
          state.anchored = true
          state.vx = 0; state.vy = 0
        }
      }
      layout.setDragging(false)
      if (reducedMotion || !options.motion) { layout.settle(120); layout.clearDragScope() }
      else layout.reheat(.3)
    } else if (selected) {
      // Shift-drag keeps the whole translated component at its new coordinates.
      for (const saved of gesture.snapshot) {
        const state = layout.nodeById(saved.id)
        if (!state) continue
        state.fx = state.x; state.fy = state.y; state.locked = saved.locked === true; state.anchored = true
        state.vx = 0; state.vy = 0
      }
      layout.cool()
    }
    pointers.delete(event.pointerId)
    gesture = null
    if (pointers.size) {
      const p = [...pointers.values()][0]
      gesture = { type: 'pan', start: p, camera: { ...camera }, moved: true }
    }
    if (canvas.hasPointerCapture?.(event.pointerId)) canvas.releasePointerCapture(event.pointerId)
    if (click) onFocus(selected?.id || '')
    hitDirty = true; hovered = null; canvas.style.cursor = 'grab'; hideTooltip(); requestDraw()
  }
  const listen = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts)
    cleanup.push(() => target.removeEventListener(type, fn, opts))
  }
  listen(canvas, 'pointerdown', down)
  listen(canvas, 'pointermove', move)
  listen(canvas, 'pointerup', up)
  listen(canvas, 'pointercancel', up)
  listen(canvas, 'lostpointercapture', event => {
    // Capture loss can happen during a live drag. Keep the gesture alive and
    // try to reacquire capture while the primary button is still held; the
    // real pointerup/pointercancel handlers own the final transition.
    if (!pointers.has(event.pointerId)) return
    if (gesture) gesture.captureLost = true
    if (event.buttons !== 0 || event.pressure > 0) {
      try { canvas.setPointerCapture?.(event.pointerId) } catch {}
      if (canvas.hasPointerCapture?.(event.pointerId) && gesture) gesture.captureLost = false
    }
  })
  listen(win, 'pointermove', event => { if (gesture?.captureLost) move(event) })
  listen(win, 'pointerup', event => { if (gesture?.captureLost) up(event) })
  listen(win, 'pointercancel', event => { if (gesture?.captureLost) up(event) })
  listen(canvas, 'pointerleave', () => { if (!gesture) { hovered = null; hideTooltip(); requestDraw() } })
  // Right-click marks an explicit pin; left-drag anchors do not count as pins.
  listen(canvas, 'contextmenu', event => {
    event.preventDefault()
    const node = hit(point(event))
    if (!node) return
    const state = layout.nodeById(node.id)
    if (!state) return
    if (state.locked) layout.unpin(node.id)
    else layout.pin(node.id, state.x, state.y)
    layout.setDragging(false)
    if (fixedLargeLayout) layout.cool()
    else if (reducedMotion || !options.motion) layout.settle(20)
    hitDirty = true
    requestDraw()
  })
  // 双击聚焦：第二次 pointerup 的 detail>=2 已在 up 里跳过，避免重复取数。
  listen(canvas, 'dblclick', event => { onFocus(hit(point(event))?.id || '') })
  listen(canvas, 'wheel', event => { event.preventDefault(); zoom(Math.exp(-clamp(event.deltaY, -160, 160) * .0025), point(event)) }, { passive: false })
  listen(canvas, 'keydown', event => {
    if (event.key === '+' || event.key === '=') zoom(1.25)
    else if (event.key === '-') zoom(.8)
    else if (event.key === '0' || event.key === 'Home') fit()
    else if (event.key === 'Escape') {
      restoreGesture(gesture); hitDirty = true; gesture = null; pointers.clear(); onFocus(''); hideTooltip(); requestDraw()
    } else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
      const step = event.shiftKey ? 90 : 30
      camera.x += event.key === 'ArrowLeft' ? step : event.key === 'ArrowRight' ? -step : 0
      camera.y += event.key === 'ArrowUp' ? step : event.key === 'ArrowDown' ? -step : 0
      notifyCamera()
    } else return
    event.preventDefault()
  })
  listen(win, 'blur', () => {
    restoreGesture(gesture); hitDirty = true; gesture = null; pointers.clear(); hovered = null; hideTooltip(); requestDraw()
  })
  const observer = win.ResizeObserver ? new win.ResizeObserver(resize) : null
  observer?.observe(canvas)
  listen(win, 'resize', resize)
  const themeObserver = win.MutationObserver ? new win.MutationObserver(() => { invalidateDragLayer(); requestDraw() }) : null
  themeObserver?.observe(canvas.ownerDocument.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] })
  if (canvas.ownerDocument.body) themeObserver?.observe(canvas.ownerDocument.body, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] })
  resize()
  return {
    update(graph, focus = '') {
      invalidateDragLayer()
      const nextPositionScope = graph.positionScope ?? graph.scope ?? 'default'
      if (positionScope !== null && positionScope !== nextPositionScope && gesture) {
        restoreGesture(gesture); gesture = null; pointers.clear()
      } else if (gesture?.node && !graph.nodes.some(node => node.id === gesture.node.id)) {
        restoreGesture(gesture); gesture = null; pointers.clear()
      }
      positionScope = nextPositionScope
      const previousIds = new Set(layout.nodes.map(node => node.id))
      const classic = graph.mode === 'classic'
      classicView = classic
      const prepositioned = !classic && graph.overview || (graph.nodes.length > 0 && graph.nodes.every(node => Number.isFinite(node.x) && Number.isFinite(node.y)))
      const changed = layout.update(graph)
      fixedLargeLayout = layout.nodes.length >= options.workerThreshold && (classic || prepositioned || (!changed && fixedLargeLayout))
      if (changed) { worker.cancel(); workerPending = false; hitDirty = true }
      focused = focus
      if (hovered && !layout.nodes.includes(hovered)) { hovered = null; hideTooltip() }
      if (!initialized && layout.nodes.length) {
        if (layout.nodes.length < options.workerThreshold && !prepositioned) layout.settle(220)
        initialized = true; fit()
      } else if (changed && layout.nodes.length < options.workerThreshold && !prepositioned && (reducedMotion || !options.motion)) layout.settle(180)
      if (changed && layout.nodes.length >= options.workerThreshold && !prepositioned && !classic) {
        const inputById = new Map(graph.nodes.map(node => [node.id, node]))
        pendingLayoutGraph = { nodes: layout.nodes.map(node => {
          const previous = previousIds.has(node.id) ? node : inputById.get(node.id)
          return { id: node.id, x: previous?.x, y: previous?.y }
        }), edges: (graph.edges || []).map(({ from, to }) => ({ from, to })) }
        workerPending = true
        if (!worker.request(pendingLayoutGraph) && workerPending) applyPrelayout(prelayoutGraph(pendingLayoutGraph))
      }
      requestDraw()
    },
    configure(next) {
      invalidateDragLayer()
      const forceChanged = ['repulsion', 'distance', 'center'].some(key => next[key] !== undefined && next[key] !== options[key])
      options = { ...options, ...next }
      if (forceChanged) {
        layout.configure(next)
        if (reducedMotion || !options.motion) layout.settle(160)
        hitDirty = true
      }
      requestDraw()
    },
    fit, zoom, viewport, setViewport,
    diagnostics() { return { workerPending, workerUsed, workerFallback, renderer, nodes: layout.nodes.length, fixedNodeDrag: false,
      localPhysics: layout.localDiagnostics(),
      dragCachedFrames, dragCachePeakBytes, dragCacheBytes: localLayer ? localLayer.canvas.width * localLayer.canvas.height * 4 : 0 } },
    isPinned(id) { return layout.nodeById(id)?.locked === true },
    pinnedCount() { return layout.nodes.reduce((count, node) => count + (node.locked ? 1 : 0), 0) },
    // 只读快照（屏幕坐标 + id）：验收按 id 追节点，不依赖绘制顺序。
    snapshot() {
      return layout.nodes.map(node => ({
        id: node.id, x: node.x * camera.k + camera.x, y: node.y * camera.k + camera.y,
        r: radius(node), worldX: node.x, worldY: node.y, worldRadius: node.radius,
        positionFixed: node.fx != null || node.fy != null, anchored: node.anchored === true,
        pinned: node.locked === true, degree: node.degree || 0,
      }))
    },
    unpinAll() {
      layout.unpinAll(); layout.clearDragScope()
      if (fixedLargeLayout) layout.cool()
      else if (reducedMotion || !options.motion) layout.settle(120)
      hitDirty = true
      requestDraw()
    },
    relayout() {
      restoreGesture(gesture); gesture = null; pointers.clear()
      layout.relayout()
      if (reducedMotion || !options.motion) layout.settle(220)
      hitDirty = true
      requestDraw()
    },
    dispose() {
      disposed = true
      restoreGesture(gesture); gesture = null; pointers.clear()
      if (frame !== null) win.cancelAnimationFrame(frame)
      for (const remove of cleanup) remove()
      worker.dispose(); webgl?.dispose(); hitGrid.dispose()
      observer?.disconnect(); themeObserver?.disconnect(); layout.dispose(); hideTooltip()
    },
  }
}
