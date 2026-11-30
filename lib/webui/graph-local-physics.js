import { createMutableSpatialGrid } from './graph-spatial-grid.js'

const clamp = (n, low, high) => Math.max(low, Math.min(high, n))
const RELEASE_STEP_LIMIT = 120
const RELEASE_HARD_LIMIT = 240
const RELEASE_REPULSION_STEPS = 12
const RELEASE_STABLE_STEPS = 8
// While the pointer is held but not moving, the shape must still be allowed to
// finish travelling. Bounded so a blocked branch cannot spin the loop forever.
const DRAG_IDLE_STEP_LIMIT = 240
// A held drag counts as settled only when every connected member is actually at
// its transported target; velocity/move thresholds alone freeze deep branches
// mid-flight whenever the user pauses.
const DRAG_TRANSPORT_TOLERANCE = 1.5
// The drag transports the cluster on a leash instead of rigidly translating the
// saved shape. Inside the slack the node is free to relax under its own edge
// springs and repulsion, so the component flows and re-shapes like a tassel;
// once it trails past the slack it gets pulled along. Deeper branches get more
// slack, which is what makes the far end fan out instead of snapping in place.
const LEASH_RATIO_PER_DEPTH = .04
const LEASH_RATIO_MAX = .5
const LEASH_MAX = 64
// Shape memory stays on after the drop, but only past each node's slack: the
// cluster keeps the slack it earned while being dragged instead of snapping back
// into the exact pre-drag arrangement.
const SHAPE_MEMORY_WHILE_RELEASED = true
const RELEASE_VELOCITY_LIMIT = .4
const hash = value => {
  let n = 2166136261
  for (const char of String(value)) n = Math.imul(n ^ char.charCodeAt(0), 16777619)
  return n >>> 0
}
const direction = (a, b) => {
  const angle = ((hash(a.id) ^ Math.imul(hash(b.id), 31)) >>> 0) / 4294967296 * Math.PI * 2
  return [Math.cos(angle), Math.sin(angle)]
}

// Follow the complete connected component. The contact budget only limits
// unrelated obstacles awakened by collisions, never connected branches.
export function createLocalPhysics({ maxNodes = Infinity, maxEdges = Infinity } = {}) {
  const grid = createMutableSpatialGrid(48)
  let nodes = [], incident = new Map(), byId = new Map(), session = null, gridDirty = false, maxRadius = 6
  let last = { steps: 0, movedNodes: 0, activeNodes: 0, testedPairs: 0, unresolved: 0, hardOverlaps: 0,
    maxPenetration: 0, convergenceLimited: false, saturated: false, capacityLimited: false, retiredNodes: 0, activeEdges: 0, blockedByPins: 0 }
  const refreshGrid = () => { if (gridDirty) { grid.reset(nodes); gridDirty = false } }
  const fixed = node => !!node && (node.fx != null || node.fy != null)
  const collisionRange = node => (node.radius || 6) + maxRadius + 3
  const save = node => {
    if (!session.saved.has(node)) session.saved.set(node, { x: node.x, y: node.y, fx: node.fx, fy: node.fy, locked: node.locked, anchored: node.anchored })
  }
  const addEdges = node => {
    for (const edge of incident.get(node.id) || []) {
      // A retired or refreshed endpoint must not leave a one-sided spring
      // behind. It remains in the obstacle grid, but no longer belongs to the
      // active local solve.
      const from = byId.get(edge.from), to = byId.get(edge.to)
      const fromActive = session.ids.has(edge.from), toActive = session.ids.has(edge.to)
      if (!(fromActive && toActive) && !(fromActive && fixed(to)) && !(toActive && fixed(from))) continue
      if (session.edgeSet.has(edge)) continue
      const topology = session.topology.has(edge.from) && session.topology.has(edge.to)
      if (!topology && session.edgeSet.size >= maxEdges + session.topologyEdges) { session.saturated = true; session.edgeLimited = true; break }
      session.edgeSet.add(edge)
      if (topology) session.topologyEdges++
    }
  }
  const add = (node, depth = Infinity, topology = false) => {
    if (topology) session.topology.add(node.id)
    if (session.ids.has(node.id)) {
      if (depth < (session.depths.get(node.id) ?? Infinity)) session.depths.set(node.id, depth)
      return true
    }
    if (!topology && session.members.length >= maxNodes + session.topology.size - 1) { session.saturated = true; session.capacityBlocked = true; return false }
    save(node); session.ids.add(node.id); session.members.push(node); session.depths.set(node.id, depth); session.version++
    if (node !== session.root && node.anchored && !node.locked) {
      node.fx = null; node.fy = null; node.anchored = false
    }
    addEdges(node)
    return true
  }
  const expandTopology = root => {
    const queue = [{ node: root, depth: session.depths.get(root.id) || 0 }], seen = new Set([root.id])
    for (let i = 0; i < queue.length; i++) {
      const { node, depth } = queue[i]
      for (const edge of incident.get(node.id) || []) {
        const other = edge.source === node ? edge.target : edge.source
        if (seen.has(other.id)) continue
        seen.add(other.id)
        const nextDepth = depth + 1
        // Fixed points are obstacles, not topology boundaries. Continue past
        // them so a free branch on the far side can still be woken later.
        if (add(other, nextDepth, true)) queue.push({ node: other, depth: nextDepth })
      }
    }
  }
  const contact = (a, b, tolerance = 0, padding = 3) => {
    let dx = b.x - a.x, dy = b.y - a.y
    const min = (a.radius || 6) + (b.radius || 6) + padding
    const squared = dx * dx + dy * dy
    if (squared >= (min - tolerance) * (min - tolerance)) return null
    let d = Math.sqrt(squared)
    if (d < .00001) { [dx, dy] = direction(a, b); d = 0 }
    else { dx /= d; dy /= d }
    return { dx, dy, push: min - d }
  }
  const retireSeparated = current => {
    const keep = []
    for (const node of current.members) {
      let touching = current.topology.has(node.id)
      let springing = false
      if (Math.hypot(node.vx || 0, node.vy || 0) > .2) springing = true
      for (const edge of incident.get(node.id) || []) {
        if (springing) break
        if (current.released && current.releaseSteps >= 45 && !current.topology.has(node.id)) continue
        const other = edge.source === node ? edge.target : edge.source
        if (!current.ids.has(other.id)) continue
        const length = Math.hypot(other.x - node.x, other.y - node.y)
        if (Math.abs(length - edge.baseLen) > 12) springing = true
      }
      grid.visit(node.x, node.y, collisionRange(node), other => {
        if (!touching && other !== node && contact(node, other, .001, current.releaseSteps >= 160 ? 0 : current.releaseSteps >= 80 ? .2 : 3)) touching = true
      })
      if (touching || springing) keep.push(node)
      else { node.vx = 0; node.vy = 0; current.ids.delete(node.id); current.retiredNodes++ }
    }
    if (keep.length === current.members.length) return
    // Only contact-free nodes retire, after spring cooldown. They stay in the
    // obstacle grid and cancellation journal; a new contact can wake them again.
    current.members = keep; current.version++
    current.edgeSet.clear(); current.edgeLimited = false; current.topologyEdges = 0
    for (const node of keep) addEdges(node)
  }
  return {
    update(nextNodes, nextEdges) {
      const previous = session
      nodes = nextNodes; byId = new Map(nodes.map(node => [node.id, node])); incident = new Map()
      maxRadius = nodes.reduce((max, node) => Math.max(max, node.radius || 6), 6)
      for (const edge of nextEdges) for (const id of [edge.from, edge.to]) {
        if (!incident.has(id)) incident.set(id, [])
        incident.get(id).push(edge)
      }
      grid.reset(nodes)
      gridDirty = false
      if (previous && byId.get(previous.root.id) === previous.root) {
        previous.members = previous.members.filter(node => byId.get(node.id) === node)
        previous.ids = new Set(previous.members.map(node => node.id))
        previous.depths = new Map([...previous.depths].filter(([id]) => previous.ids.has(id)))
        previous.topology = new Set([...previous.topology].filter(id => previous.ids.has(id)))
        previous.edgeSet.clear(); previous.edgeLimited = false; previous.topologyEdges = 0; previous.version++
        expandTopology(previous.root)
        for (const node of previous.members) addEdges(node)
      } else session = null
    },
    begin(id) {
      const root = byId.get(id)
      if (!root) return null
      refreshGrid()
      session = { root, members: [], ids: new Set(), topology: new Set(), topologyEdges: 0, depths: new Map(), edgeSet: new Set(), saved: new Map(), version: 0,
        steps: 0, testedPairs: 0, moved: new Set(), dragging: true, settled: false, stableSteps: 0, idleSteps: 0,
        released: false, remaining: 0, releaseLimit: RELEASE_STEP_LIMIT, releaseSteps: 0, releaseStableSteps: 0,
        releaseHardLimit: RELEASE_HARD_LIMIT,
        saturated: false, capacityBlocked: false, edgeLimited: false, retiredNodes: 0, blockedByPins: 0 }
      add(root, 0, true); expandTopology(root)
      session.edgeSet.clear(); session.topologyEdges = 0
      for (const node of session.members) addEdges(node)
      root.fx = root.x; root.fy = root.y; root.vx = 0; root.vy = 0
      return session
    },
    move(x, y) {
      if (!session) return
      refreshGrid()
      const root = session.root
      root.x = root.fx = x; root.y = root.fy = y; root.vx = 0; root.vy = 0
      grid.update(root); session.settled = false; session.stableSteps = 0; session.idleSteps = 0
      // A pre-existing fixed point wins over a new drop. Project only the held
      // point, never another user's pin; report the constraint in diagnostics.
      session.blockedByPins = 0
      for (let pass = 0; pass < 4; pass++) {
        const obstacles = []
        grid.visit(root.x, root.y, 80, node => { if (node !== root && fixed(node)) obstacles.push(node) })
        let moved = false
        for (const other of obstacles) {
          const c = contact(other, root)
          if (!c) continue
          root.x += c.dx * (c.push + .01); root.y += c.dy * (c.push + .01)
          session.blockedByPins++; moved = true
        }
        root.fx = root.x; root.fy = root.y; grid.update(root)
        if (!moved) break
      }
    },
    step(options = {}) {
      if (!session || session.dragging && session.settled || session.remaining <= 0 && !session.released && !session.dragging) return false
      refreshGrid()
      const current = session, F = clamp(options.distance || 100, 1, 1000) / 100
      const springScale = current.released ? clamp((160 - current.releaseSteps) / 60, 0, 1) : 1
      const padding = current.released ? current.releaseSteps >= 160 ? 0 : current.releaseSteps >= 80 ? .2 : 3 : 3
      const repulsionScale = current.released
        ? Math.max(0, 1 - current.releaseSteps / RELEASE_REPULSION_STEPS) : 1
      if (current.released) {
        current.releaseSteps++
        // Under capacity pressure, retire only settled members that no longer
        // touch or carry spring energy; live motion keeps its topology intact.
        if (current.members.length > current.topology.size && current.releaseSteps >= RELEASE_REPULSION_STEPS
          && current.releaseSteps % 12 === 0) retireSeparated(current)
      }
      current.capacityBlocked = false
      let maxMove = 0, maxVelocity = 0
      const damping = .78
      for (const node of current.members) { node.vx *= damping; node.vy *= damping }
      const origin = current.saved.get(current.root)
      const pullX = current.root.x - origin.x, pullY = current.root.y - origin.y
      // A leash, not a rigid offset: within the slack the member keeps its own
      // edge-spring equilibrium, so the cluster re-shapes while it is dragged.
      const pullDistance = Math.hypot(pullX, pullY)
      let maxTransportOvershoot = 0
      for (const node of current.members) {
        if (fixed(node) || !current.topology.has(node.id)) continue
        if (current.released && !SHAPE_MEMORY_WHILE_RELEASED) continue
        const start = current.saved.get(node), depth = current.depths.get(node.id) || 1
        const targetX = start.x + pullX, targetY = start.y + pullY
        const dx = targetX - node.x, dy = targetY - node.y
        const distance = Math.hypot(dx, dy)
        // The slack scales with the pull, so a deep branch always trails by a
        // visible fraction of the drag (the tassel fan) yet still follows.
        const leash = Math.min(LEASH_MAX, pullDistance * Math.min(LEASH_RATIO_MAX, depth * LEASH_RATIO_PER_DEPTH))
        const overshoot = Math.max(0, distance - leash)
        maxTransportOvershoot = Math.max(maxTransportOvershoot, overshoot)
        if (overshoot <= 0) continue
        const stiffness = Math.max(.05, .12 / (1 + depth * .12)) * springScale
        node.vx += dx / distance * overshoot * stiffness
        node.vy += dy / distance * overshoot * stiffness
      }
      for (const edge of springScale ? current.edgeSet : []) {
        const a = edge.source, b = edge.target, dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1
        const degree = Math.max(1, Math.sqrt(Math.max(a.degree || 1, b.degree || 1)))
        const stiffness = .045
        const scale = current.topology.has(a.id) && current.topology.has(b.id) ? springScale
          : current.released ? Math.max(0, 1 - current.releaseSteps / 45) : 1
        const force = clamp((d - edge.baseLen * F) * stiffness / degree, -8, 8) * scale
        if (current.ids.has(a.id) && !fixed(a)) { a.vx += dx / d * force; a.vy += dy / d * force }
        if (current.ids.has(b.id) && !fixed(b)) { b.vx -= dx / d * force; b.vy -= dy / d * force }
      }
      for (const node of current.members) {
        if (fixed(node)) continue
        const beforeX = node.x, beforeY = node.y
        // Bounded repulsion still acts on non-touching neighbors; hard contact
        // below enforces the separate geometric non-overlap constraint.
        if (repulsionScale) grid.visit(node.x, node.y, 54, other => {
          if (other === node) return
          const dx = node.x - other.x, dy = node.y - other.y, d2 = dx * dx + dy * dy
          if (d2 > 1 && d2 < 54 * 54) { const f = repulsionScale * .8 * clamp(options.repulsion || 120, 1, 1000) / 120 / (d2 + 80); node.vx += dx * f; node.vy += dy * f }
        })
        node.x += clamp(node.vx, -48, 48); node.y += clamp(node.vy, -48, 48)
        grid.update(node)
        const move = Math.hypot(node.x - beforeX, node.y - beforeY)
        if (move > .0001) current.moved.add(node.id)
        maxMove = Math.max(maxMove, move)
      }
      // Tethers yield away from the root. Their extension is bounded separately
      // from spring force, so a fast pointer cannot leave kilometre-long links.
      for (let pass = 0; pass < 6; pass++) {
        let stretched = 0
        for (const edge of current.edgeSet) {
          if (!current.topology.has(edge.from) || !current.topology.has(edge.to)) continue
          let a = edge.source, b = edge.target
          if ((current.depths.get(a.id) ?? Infinity) > (current.depths.get(b.id) ?? Infinity)) [a, b] = [b, a]
          const startA = current.saved.get(a), startB = current.saved.get(b)
          if (!startA || !startB) continue
          const radial = current.released && current.releaseSteps >= 80
          const savedX = startB.x - startA.x, savedY = startB.y - startA.y
          // Regrabbing a stretched edge must not turn its old slack into a new
          // rest length. Preserve its direction within the original length.
          const referenceScale = radial ? 0 : F * Math.min(1, edge.baseLen / (Math.hypot(savedX, savedY) || 1))
          const dx = b.x - a.x - savedX * referenceScale
          const dy = b.y - a.y - savedY * referenceScale, d = Math.hypot(dx, dy) || 1
          const rest = edge.baseLen * F, limit = (radial ? rest : 0) + Math.max(12, Math.min(64, rest * .4))
          if (d <= limit + .01) continue
          const freeA = !fixed(a), freeB = !fixed(b)
          if (!freeA && !freeB) continue
          const sameDepth = current.depths.get(a.id) === current.depths.get(b.id)
          const shareA = freeA && (!freeB || sameDepth) ? (freeB ? .5 : 1) : 0
          const shareB = freeB ? 1 - shareA : 0, correction = d - limit
          for (const [node, share, sign] of [[a, shareA, 1], [b, shareB, -1]]) {
            if (!share) continue
            const x = sign * dx / d * correction * share, y = sign * dy / d * correction * share
            node.x += x; node.y += y
            node.vx = clamp(node.vx + x * .12, -48, 48); node.vy = clamp(node.vy + y * .12, -48, 48)
            current.moved.add(node.id); grid.update(node)
            maxMove = Math.max(maxMove, Math.hypot(x, y))
          }
          stretched++
        }
        if (!stretched) break
      }
      const contactPasses = current.released && current.releaseSteps >= 160 ? 12 : 5
      for (let pass = 0; pass < contactPasses; pass++) {
        let contacts = 0
        for (let i = 0; i < current.members.length; i++) {
          const node = current.members[i], others = []
          grid.visit(node.x, node.y, collisionRange(node), other => { if (other !== node) others.push(other) })
          for (const other of others) {
            current.testedPairs++
            const c = contact(node, other, .001, padding)
            if (!c) continue
            const a = !fixed(node), b = !fixed(other) && (current.ids.has(other.id) || add(other, (current.depths.get(node.id) || 0) + 1))
            if (!a && !b) continue
            const share = a && b ? .5 : 1, push = c.push + .005
            if (a) { node.x -= c.dx * push * share; node.y -= c.dy * push * share; node.vx *= .2; node.vy *= .2; current.moved.add(node.id); grid.update(node) }
            if (b) { other.x += c.dx * push * share; other.y += c.dy * push * share; other.vx *= .2; other.vy *= .2; current.moved.add(other.id); grid.update(other) }
            maxMove = Math.max(maxMove, push * share); contacts++
          }
        }
        if (!contacts) break
      }
      for (const node of current.members) maxVelocity = Math.max(maxVelocity, Math.hypot(node.vx || 0, node.vy || 0))
      current.steps++
      if (current.released) current.remaining = Math.max(0, current.releaseLimit - current.releaseSteps)
      let unresolved = 0, movableOverlaps = 0, hardOverlaps = 0, maxPenetration = 0, maxExtension = 0
      for (const edge of current.edgeSet) {
        if (!current.topology.has(edge.from) || !current.topology.has(edge.to)) continue
        const rest = edge.baseLen * F, limit = rest + Math.max(12, Math.min(64, rest * .4))
        maxExtension = Math.max(maxExtension, Math.hypot(edge.source.x - edge.target.x, edge.source.y - edge.target.y) - limit)
      }
      for (const node of current.members) grid.visit(node.x, node.y, collisionRange(node), other => {
        if (other === node || current.ids.has(other.id) && String(node.id) >= String(other.id)) return
        const c = contact(node, other, .05, padding)
        if (!c) return
        unresolved++
        if (!fixed(node) || !fixed(other)) movableOverlaps++
        if (c.push > padding + .05) { hardOverlaps++; maxPenetration = Math.max(maxPenetration, c.push - padding) }
      })
      last = { steps: current.steps, movedNodes: current.moved.size, activeNodes: current.members.length,
        testedPairs: current.testedPairs, unresolved, hardOverlaps, maxPenetration,
        convergenceLimited: current.released && current.remaining <= 0 && (unresolved > 0 || maxVelocity >= RELEASE_VELOCITY_LIMIT || maxExtension > 1),
        maxSpeed: maxVelocity, maxExtension, topologyNodes: current.topology.size,
        dragBlocked: false,
        saturated: current.saturated, capacityLimited: springScale > 0 && current.edgeLimited || unresolved > 0 && current.capacityBlocked,
        retiredNodes: current.retiredNodes, activeEdges: current.edgeSet.size, blockedByPins: current.blockedByPins }
      if (current.dragging) {
        current.idleSteps = (current.idleSteps || 0) + 1
        current.stableSteps = maxVelocity < .18 && maxMove < .18 && maxExtension < 1 && unresolved === 0
          && maxTransportOvershoot < DRAG_TRANSPORT_TOLERANCE ? current.stableSteps + 1 : 0
        if (current.stableSteps >= 4 || current.idleSteps >= DRAG_IDLE_STEP_LIMIT) {
          current.settled = true
          last.dragBlocked = unresolved > 0
          for (const node of current.members) { node.vx = 0; node.vy = 0 }
        }
      } else if (current.released) {
        current.releaseStableSteps = maxVelocity < RELEASE_VELOCITY_LIMIT && maxMove < RELEASE_VELOCITY_LIMIT && maxExtension < 1 && unresolved === 0
          ? current.releaseStableSteps + 1 : 0
        if (current.releaseStableSteps < RELEASE_STABLE_STEPS) {
          if (current.remaining <= 0 && (unresolved === 0 || movableOverlaps > 0) && current.releaseSteps < current.releaseHardLimit) {
            current.releaseLimit = Math.min(current.releaseHardLimit, current.releaseSteps + 30)
            current.remaining = current.releaseLimit - current.releaseSteps
            last.convergenceLimited = false
          }
          if (current.remaining > 0) return true
        }
        for (const node of current.members) { node.vx = 0; node.vy = 0 }
        session = null
      }
      return true
    },
    release() {
      if (!session) return
      session.dragging = false; session.settled = false; session.root.anchored = true
      session.released = true; session.releaseLimit = RELEASE_STEP_LIMIT
      session.remaining = session.releaseLimit; session.releaseSteps = 0; session.releaseStableSteps = 0
      // Preserve the drop exactly. Other free nodes relax around that point.
      session.root.fx = session.root.x; session.root.fy = session.root.y
    },
    cancel() {
      if (!session) return
      for (const [node, saved] of session.saved) {
        Object.assign(node, saved); node.vx = 0; node.vy = 0
        if (byId.get(node.id) === node) grid.update(node)
      }
      session = null
    },
    get session() { return session },
    edgesFor(id) { return incident.get(id) || [] },
    invalidate() { gridDirty = true },
    updatePosition(node) { if (!gridDirty) grid.update(node) },
    get active() { return !!session && (session.dragging ? !session.settled : session.remaining > 0) },
    diagnostics() { return { ...last, running: this.active, released: session?.released || false,
      dragging: session?.dragging || false, settled: session?.settled || false,
      maxNodes: Number.isFinite(maxNodes) ? maxNodes : null, maxEdges: Number.isFinite(maxEdges) ? maxEdges : null } },
    dispose() { grid.dispose(); nodes = []; incident.clear(); byId.clear(); session = null },
  }
}
