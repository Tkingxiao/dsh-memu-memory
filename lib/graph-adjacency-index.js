import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { dataDir, warn, withFileLock } from './paths.js'
import { recordDiagnostic } from './diagnostics.js'
import { createBoundedCache } from './bounded-cache.js'

export const GRAPH_ADJACENCY_VERSION = 1
export const GRAPH_ADJACENCY_LIMITS = Object.freeze({
  maxBytes: 16 * 1024 * 1024, maxEntries: 32, ttlMs: 120000,
  maxDiskBytes: 256 * 1024 * 1024, maxIdentities: 16,
  maxIndexBytes: 128 * 1024 * 1024, maxNodesBytes: 16 * 1024 * 1024,
  maxNodes: 1000000, maxEdges: 4000000, slots: 2,
})
const NS = 'dsh-memu-memory/graph-adjacency'
const HEX = /^[a-f0-9]{64}$/
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const SLOT = /^slot-[01]$/
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0
const hash = value => crypto.createHash('sha256').update(value).digest('hex')
const json = value => JSON.stringify(value)
const stats = { loads: 0, hits: 0, fallbacks: 0, published: 0, publishFailures: 0, evictedIdentities: 0, lastError: null }
const cache = createBoundedCache({ name: 'graph-adjacency', ...GRAPH_ADJACENCY_LIMITS,
  sizeOf: state => 2048 + state.ids.reduce((n, id) => n + 48 + id.length * 2, 0)
    + state.kinds.reduce((n, kind) => n + 48 + kind.length * 2, 0) + state.out.byteLength + state.incoming.byteLength })

function failure(suffix) {
  const error = new Error(`graph adjacency ${suffix.toLowerCase()}`)
  error.code = `GRAPH_ADJACENCY_${suffix}`
  return error
}
function insist(ok, suffix = 'CORRUPT') { if (!ok) throw failure(suffix) }
function codeOf(error) {
  return /^GRAPH_ADJACENCY_(MISSING|STALE|CORRUPT|UNSAFE|IO|CAPACITY)$/.test(error?.code)
    ? error.code : error?.code === 'ENOENT' ? 'GRAPH_ADJACENCY_MISSING' : 'GRAPH_ADJACENCY_IO'
}
function report(code) {
  stats.lastError = code
  warn(`${code}: using current authorized graph source`)
  recordDiagnostic({ level: 'warn', scope: 'graph', code, alert: false,
    message: 'Graph adjacency unavailable; using current authorized graph source.',
    hint: 'The adjacency index is derived and is rebuilt on demand. Canonical graph data is unchanged.',
    source: 'graph-adjacency', detail: { code } })
}

// Only complete JSON descriptors are admitted. In particular, undefined cannot
// collapse a missing permission input into an existing persisted view.
function canonical(value) {
  const active = new Set()
  let count = 0
  function visit(item, depth) {
    if (++count > 100000 || depth > 32) throw new TypeError('graph adjacency descriptor too large')
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return item
    if (typeof item === 'number' && Number.isFinite(item)) return item
    if (typeof item !== 'object' || active.has(item)
      || (!Array.isArray(item) && ![Object.prototype, null].includes(Object.getPrototypeOf(item)))) {
      throw new TypeError('graph adjacency requires complete JSON descriptors')
    }
    active.add(item)
    const result = Array.isArray(item) ? Array.from(item, val => visit(val, depth + 1))
      : Object.fromEntries(Object.keys(item).sort().map(key => [key, visit(item[key], depth + 1)]))
    active.delete(item)
    return result
  }
  const text = json(visit(value, 0))
  if (Buffer.byteLength(text) > 1024 * 1024) throw new TypeError('graph adjacency descriptor too large')
  return text
}

export function graphAdjacencyLocation({ directory = path.join(dataDir(), 'rt', 'graph-adjacency'), scope, libraryId = null, key } = {}) {
  if (!['private', 'global'].includes(scope) || (scope === 'private' && (typeof libraryId !== 'string' || !libraryId.trim()))
    || (scope === 'global' && libraryId !== null) || key === undefined || key === null
    || (typeof key === 'string' && !key.trim()) || typeof directory !== 'string' || !directory) {
    throw new TypeError('graph adjacency requires scope, owner and complete permission key')
  }
  const identity = hash(canonical([GRAPH_ADJACENCY_VERSION, scope, libraryId, hash(canonical(key))]))
  directory = path.resolve(directory)
  const root = path.join(directory, identity)
  return { directory, identity, root, pointer: path.join(root, 'current.json') }
}

function descriptor(options) {
  const location = graphAdjacencyLocation(options)
  for (const key of ['revision', 'entityRevision']) {
    if (typeof options[key] !== 'string' || !options[key].trim() || options[key].length > 1048576) {
      throw new TypeError(`graph adjacency requires ${key}`)
    }
  }
  if (typeof options.build !== 'function') throw new TypeError('graph adjacency requires source builder')
  return { ...location, source: {
    revision: hash(options.revision), entityRevision: hash(options.entityRevision),
    permission: hash(canonical(options.key)), owner: hash(canonical([options.scope, options.libraryId ?? null])),
  } }
}

function stamp(stat) { return [stat.size, stat.mtimeNs, stat.ctimeNs, stat.ino, stat.dev].join(':') }
function inspect(file, directory = false) {
  const stat = fs.lstatSync(file, { bigint: true })
  insist(!stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n), 'UNSAFE')
  return stat
}
function directoryChain(directory, create = false) {
  const resolved = path.resolve(directory), base = path.parse(resolved).root
  let current = base
  inspect(current, true)
  for (const part of path.relative(base, resolved).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    if (create) {
      try { fs.mkdirSync(current, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
    }
    inspect(current, true)
  }
}
function readFile(file, max) {
  directoryChain(path.dirname(file))
  const before = inspect(file)
  insist(before.size <= BigInt(max), 'CAPACITY')
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
  try {
    insist(stamp(fs.fstatSync(fd, { bigint: true })) === stamp(before), 'UNSAFE')
    const result = Buffer.alloc(Number(before.size))
    let offset = 0
    while (offset < result.length) {
      const count = fs.readSync(fd, result, offset, result.length - offset, offset)
      insist(count > 0)
      offset += count
    }
    insist(stamp(fs.fstatSync(fd, { bigint: true })) === stamp(before) && stamp(inspect(file)) === stamp(before), 'CORRUPT')
    return result
  } finally { fs.closeSync(fd) }
}
function readJson(file, max = 32768) {
  try { return JSON.parse(readFile(file, max).toString('utf8')) } catch (error) {
    if (error instanceof SyntaxError) throw failure('CORRUPT')
    throw error
  }
}
function seal(payload) { return { payload, checksum: hash(canonical(payload)) } }
function unseal(value) {
  insist(value && typeof value === 'object' && HEX.test(value.checksum))
  insist(hash(canonical(value.payload)) === value.checksum)
  return value.payload
}
function syncDirectory(directory) {
  let fd
  try { fd = fs.openSync(directory, 'r'); fs.fsyncSync(fd) } catch (error) {
    if (!['EISDIR', 'EINVAL', 'ENOTSUP', 'EPERM', 'EACCES', 'EBADF'].includes(error.code)) throw error
  } finally { if (fd !== undefined) fs.closeSync(fd) }
}
function removeFile(file) {
  try { inspect(file); fs.unlinkSync(file) } catch (error) { if (error.code !== 'ENOENT') throw error }
}
function writeFile(file, bytes) {
  directoryChain(path.dirname(file))
  try { inspect(file) } catch (error) { if (error.code !== 'ENOENT') throw error }
  const next = `${file}.next`
  removeFile(next)
  let fd
  try {
    fd = fs.openSync(next, 'wx', 0o600)
    fs.writeFileSync(fd, bytes)
    fs.fsyncSync(fd)
    fs.closeSync(fd); fd = undefined
    directoryChain(path.dirname(file))
    fs.renameSync(next, file)
    syncDirectory(path.dirname(file))
  } finally { if (fd !== undefined) fs.closeSync(fd) }
}
const ownerPayload = identity => ({ namespace: NS, version: GRAPH_ADJACENCY_VERSION, identity })
function checkOwner(directory, identity, create = false, repairPending = false) {
  directoryChain(directory, create)
  const owner = path.join(directory, 'owner.json')
  try { insist(canonical(unseal(readJson(owner))) === canonical(ownerPayload(identity)), 'UNSAFE') } catch (error) {
    if (error.code !== 'ENOENT' || (!create && !repairPending)) throw error
    const names = fs.readdirSync(directory).filter(name => identity !== 'namespace' || name !== 'publication.lock')
    if (names.length === 1 && names[0] === 'owner.json.next') {
      insist(canonical(unseal(readJson(`${owner}.next`))) === canonical(ownerPayload(identity)), 'UNSAFE')
    } else insist(create && names.length === 0, 'UNSAFE')
    writeFile(owner, json(seal(ownerPayload(identity))))
  }
}
function locked(desc, action, create = false) {
  directoryChain(desc.directory, create)
  const lock = path.join(desc.directory, 'publication.lock')
  try { inspect(lock) } catch (error) { if (error.code !== 'ENOENT') throw error }
  return withFileLock(path.join(desc.directory, 'publication'), () => {
    directoryChain(desc.directory)
    checkOwner(desc.directory, 'namespace', create)
    return action()
  })
}
function pointerAt(desc) {
  checkOwner(desc.root, desc.identity)
  const pointer = unseal(readJson(desc.pointer))
  insist(pointer.namespace === NS && pointer.version === GRAPH_ADJACENCY_VERSION && pointer.identity === desc.identity
    && SLOT.test(pointer.slot) && UUID.test(pointer.generation) && HEX.test(pointer.manifest))
  return pointer
}
function sameSource(a, b) {
  return a && b && ['revision', 'entityRevision', 'permission', 'owner'].every(key => HEX.test(a[key]) && a[key] === b[key])
}
function fileStamps(desc, pointer) {
  directoryChain(desc.root)
  const slot = path.join(desc.root, pointer.slot)
  directoryChain(slot)
  return [path.join(desc.directory, 'owner.json'), path.join(desc.root, 'owner.json'), desc.pointer,
    path.join(slot, 'manifest.json'), path.join(slot, 'nodes.json'), path.join(slot, 'edges.idx')]
    .map(file => stamp(inspect(file))).join('|')
}
function layout(nodes, edges) {
  const out = 32, incoming = out + (nodes + 1) * 4, outRows = incoming + (nodes + 1) * 4
  const inRows = outRows + edges * 4, records = inRows + edges * 4
  return { out, incoming, outRows, inRows, records, bytes: records + edges * 16 }
}
function validId(id) { return typeof id === 'string' && id.length > 0 && Buffer.byteLength(id) <= 1024 }
function validKind(kind) { return typeof kind === 'string' && /^[A-Za-z0-9_.:-]{0,64}$/.test(kind) }
function validateBinary(buffer, ids, kinds, expectedEdges) {
  insist(buffer.length >= 40 && buffer.toString('ascii', 0, 4) === 'DMGA' && buffer.readUInt32LE(4) === GRAPH_ADJACENCY_VERSION)
  const nodes = buffer.readUInt32LE(8), edges = buffer.readUInt32LE(12)
  insist(nodes === ids.length && edges === expectedEdges && nodes <= GRAPH_ADJACENCY_LIMITS.maxNodes
    && edges <= GRAPH_ADJACENCY_LIMITS.maxEdges && buffer.readUInt32LE(16) === 16
    && buffer.subarray(20, 32).every(byte => byte === 0))
  const loc = layout(nodes, edges)
  insist(buffer.length === loc.bytes)
  let previous = -1
  for (let row = 0; row < edges; row++) {
    const pos = loc.records + row * 16
    insist(buffer.readUInt32LE(pos) < nodes && buffer.readUInt32LE(pos + 4) < nodes
      && buffer.readUInt32LE(pos + 8) < kinds.length && buffer.readUInt32LE(pos + 12) > previous)
    previous = buffer.readUInt32LE(pos + 12)
  }
  const arrays = []
  for (const [offset, rows, field] of [[loc.out, loc.outRows, 0], [loc.incoming, loc.inRows, 4]]) {
    // Copy offsets: a subarray would accidentally retain the whole edge table.
    const offsets = new Uint32Array(nodes + 1)
    for (let i = 0; i <= nodes; i++) offsets[i] = buffer.readUInt32LE(offset + i * 4)
    insist(offsets[0] === 0 && offsets[nodes] === edges)
    for (let i = 0; i < nodes; i++) {
      insist(offsets[i] <= offsets[i + 1] && offsets[i + 1] <= edges)
      let last = -1
      for (let j = offsets[i]; j < offsets[i + 1]; j++) {
        const row = buffer.readUInt32LE(rows + j * 4)
        insist(row < edges && row > last && buffer.readUInt32LE(loc.records + row * 16 + field) === i)
        last = row
      }
    }
    arrays.push(offsets)
  }
  return { out: arrays[0], incoming: arrays[1], loc }
}
function load(desc) {
  const pointer = pointerAt(desc), key = `${desc.root}:${hash(canonical(desc.source))}`
  const before = fileStamps(desc, pointer), cached = cache.get(key)
  if (cached && cached.signature === before && cached.generation === pointer.generation) { stats.hits++; return cached }
  cache.delete(key)
  const slot = path.join(desc.root, pointer.slot)
  const manifestBytes = readFile(path.join(slot, 'manifest.json'), 32768)
  insist(hash(manifestBytes) === pointer.manifest)
  let manifest
  try { manifest = JSON.parse(manifestBytes) } catch { throw failure('CORRUPT') }
  insist(manifest.namespace === NS && manifest.version === GRAPH_ADJACENCY_VERSION && manifest.identity === desc.identity
    && manifest.generation === pointer.generation && Number.isSafeInteger(manifest.edgeCount) && manifest.edgeCount >= 0
    && Number.isSafeInteger(manifest.nodeCount) && manifest.nodeCount >= 0)
  insist(sameSource(manifest.source, desc.source), 'STALE')
  const files = {}
  for (const [name, max] of [['nodes.json', GRAPH_ADJACENCY_LIMITS.maxNodesBytes], ['edges.idx', GRAPH_ADJACENCY_LIMITS.maxIndexBytes]]) {
    const info = manifest.files?.[name]
    insist(info && Number.isSafeInteger(info.bytes) && info.bytes >= 0 && info.bytes <= max && HEX.test(info.sha256))
    files[name] = readFile(path.join(slot, name), max)
    insist(files[name].length === info.bytes && hash(files[name]) === info.sha256)
  }
  let metadata
  try { metadata = JSON.parse(files['nodes.json']) } catch { throw failure('CORRUPT') }
  const { ids, kinds } = metadata
  insist(metadata.version === GRAPH_ADJACENCY_VERSION && Array.isArray(ids) && ids.length === manifest.nodeCount
    && ids.length <= GRAPH_ADJACENCY_LIMITS.maxNodes && Array.isArray(kinds) && kinds.length <= 65536
    && ids.every((id, i) => validId(id) && (i === 0 || compare(ids[i - 1], id) < 0))
    && kinds.every((kind, i) => validKind(kind) && (i === 0 || compare(kinds[i - 1], kind) < 0)))
  const binary = validateBinary(files['edges.idx'], ids, kinds, manifest.edgeCount)
  insist(fileStamps(desc, pointer) === before)
  const state = { ids, kinds, ...binary, edgeCount: manifest.edgeCount, signature: before,
    generation: pointer.generation, file: path.join(slot, 'edges.idx'), indexStamp: stamp(inspect(path.join(slot, 'edges.idx'))) }
  cache.set(key, state); stats.loads++
  return state
}
function topology(build) {
  const graph = build()
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) throw new TypeError('invalid authorized graph source')
  const ids = [...new Set(graph.nodes.map(node => {
    if (!validId(node?.id)) throw new TypeError('invalid authorized graph node ID')
    return node.id
  }))].sort(compare)
  const known = new Set(ids), edges = []
  graph.edges.forEach((edge, ordinal) => {
    if (!validId(edge?.from) || !validId(edge?.to) || !validKind(edge.kind ?? '')) throw new TypeError('invalid authorized graph edge')
    if (known.has(edge.from) && known.has(edge.to)) edges.push({ from: edge.from, to: edge.to, kind: edge.kind ?? '', ordinal })
  })
  return { ids, edges }
}
function encode(source) {
  const { ids, edges } = source, loc = layout(ids.length, edges.length)
  insist(ids.length <= GRAPH_ADJACENCY_LIMITS.maxNodes && edges.length <= GRAPH_ADJACENCY_LIMITS.maxEdges
    && loc.bytes <= GRAPH_ADJACENCY_LIMITS.maxIndexBytes && (!edges.length || edges.at(-1).ordinal <= 0xffffffff), 'CAPACITY')
  const kinds = [...new Set(edges.map(edge => edge.kind))].sort(compare)
  insist(kinds.length <= 65536, 'CAPACITY')
  const nodes = Buffer.from(json({ version: GRAPH_ADJACENCY_VERSION, ids, kinds }))
  insist(nodes.length <= GRAPH_ADJACENCY_LIMITS.maxNodesBytes, 'CAPACITY')
  const bytes = Buffer.alloc(loc.bytes), byId = new Map(ids.map((id, i) => [id, i])), byKind = new Map(kinds.map((kind, i) => [kind, i]))
  bytes.write('DMGA'); bytes.writeUInt32LE(GRAPH_ADJACENCY_VERSION, 4)
  bytes.writeUInt32LE(ids.length, 8); bytes.writeUInt32LE(edges.length, 12); bytes.writeUInt32LE(16, 16)
  const out = new Uint32Array(ids.length + 1), incoming = new Uint32Array(ids.length + 1)
  edges.forEach((edge, row) => {
    const from = byId.get(edge.from), to = byId.get(edge.to), pos = loc.records + row * 16
    out[from + 1]++; incoming[to + 1]++
    bytes.writeUInt32LE(from, pos); bytes.writeUInt32LE(to, pos + 4)
    bytes.writeUInt32LE(byKind.get(edge.kind), pos + 8); bytes.writeUInt32LE(edge.ordinal, pos + 12)
  })
  for (let i = 1; i <= ids.length; i++) { out[i] += out[i - 1]; incoming[i] += incoming[i - 1] }
  for (let i = 0; i <= ids.length; i++) { bytes.writeUInt32LE(out[i], loc.out + i * 4); bytes.writeUInt32LE(incoming[i], loc.incoming + i * 4) }
  const outCursor = out.slice(), inCursor = incoming.slice()
  edges.forEach((edge, row) => {
    bytes.writeUInt32LE(row, loc.outRows + outCursor[byId.get(edge.from)]++ * 4)
    bytes.writeUInt32LE(row, loc.inRows + inCursor[byId.get(edge.to)]++ * 4)
  })
  return { 'nodes.json': nodes, 'edges.idx': bytes }
}

const SLOT_FILES = new Set(['nodes.json', 'edges.idx', 'manifest.json', 'nodes.json.next', 'edges.idx.next', 'manifest.json.next'])
const ROOT_FILES = new Set(['owner.json', 'current.json', 'current.json.next', 'slot-0', 'slot-1'])
// Destruction is confined to exact reserved names below a checksum-validated
// ownership marker. Unknown content and all links/hardlinks prevent recycling.
function inventory(root, identity) {
  checkOwner(root, identity, false, true)
  const files = [], dirs = []
  let bytes = 0
  for (const name of fs.readdirSync(root)) {
    insist(ROOT_FILES.has(name), 'UNSAFE')
    const full = path.join(root, name)
    if (SLOT.test(name)) {
      inspect(full, true); dirs.push(full)
      for (const child of fs.readdirSync(full)) {
        insist(SLOT_FILES.has(child), 'UNSAFE')
        const file = path.join(full, child), info = inspect(file)
        files.push(file); bytes += Number(info.size)
      }
    } else { const info = inspect(full); files.push(full); bytes += Number(info.size) }
  }
  let age
  try { age = Number(inspect(path.join(root, 'current.json')).mtimeMs) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    age = Number(inspect(path.join(root, 'owner.json')).mtimeMs)
  }
  return { root, identity, files, dirs, bytes, age }
}
function eraseSlot(root, slot) {
  const directory = path.join(root, slot)
  try { inspect(directory, true) } catch (error) { if (error.code === 'ENOENT') return; throw error }
  const names = fs.readdirSync(directory)
  for (const name of names) { insist(SLOT_FILES.has(name), 'UNSAFE'); inspect(path.join(directory, name)) }
  for (const name of names) removeFile(path.join(directory, name))
}
function diskRoom(desc, reserve, newIdentity) {
  const roots = []
  let total = 0
  const names = fs.readdirSync(desc.directory)
  insist(names.length <= 128, 'CAPACITY')
  for (const name of names) {
    if (['owner.json', 'publication.lock'].includes(name)) continue
    insist(HEX.test(name), 'UNSAFE')
    const root = path.join(desc.directory, name)
    const item = inventory(root, name)
    total += item.bytes; roots.push(item)
  }
  let count = roots.length + (newIdentity ? 1 : 0)
  for (const item of roots.filter(item => item.root !== desc.root).sort((a, b) => a.age - b.age || compare(a.identity, b.identity))) {
    if (total + reserve <= GRAPH_ADJACENCY_LIMITS.maxDiskBytes && count <= GRAPH_ADJACENCY_LIMITS.maxIdentities) break
    inventory(item.root, item.identity)
    for (const file of item.files) removeFile(file)
    for (const dir of item.dirs) fs.rmdirSync(dir)
    fs.rmdirSync(item.root)
    for (const key of [...cache.keys()]) if (key.startsWith(`${item.root}:`)) cache.delete(key)
    total -= item.bytes; count--; stats.evictedIdentities++
  }
  insist(total + reserve <= GRAPH_ADJACENCY_LIMITS.maxDiskBytes && count <= GRAPH_ADJACENCY_LIMITS.maxIdentities, 'CAPACITY')
}
function publish(desc, source) {
  const files = encode(source)
  return locked(desc, () => {
    let exists = true
    try { inspect(desc.root, true) } catch (error) { if (error.code === 'ENOENT') exists = false; else throw error }
    if (exists) checkOwner(desc.root, desc.identity, false, true)
    let previous = null
    if (exists) {
      try { previous = pointerAt(desc) } catch (error) {
        if (codeOf(error) === 'GRAPH_ADJACENCY_UNSAFE') throw error
      }
    }
    // Without a trusted pointer, only a fully owned, ordinary reserved layout
    // may be reused. The other fixed slot remains untouched until publication.
    if (exists) inventory(desc.root, desc.identity)
    const slot = previous?.slot === 'slot-0' ? 'slot-1' : 'slot-0'
    if (exists) eraseSlot(desc.root, slot)
    const reserve = Object.values(files).reduce((n, buffer) => n + buffer.length, 0) + 65536
    diskRoom(desc, reserve, !exists)
    checkOwner(desc.root, desc.identity, true)
    const target = path.join(desc.root, slot)
    directoryChain(target, true)
    const generation = crypto.randomUUID(), manifest = {
      namespace: NS, version: GRAPH_ADJACENCY_VERSION, identity: desc.identity,
      generation, source: desc.source, nodeCount: source.ids.length, edgeCount: source.edges.length,
      files: Object.fromEntries(Object.entries(files).map(([name, buffer]) => [name, { bytes: buffer.length, sha256: hash(buffer) }])),
    }
    for (const [name, buffer] of Object.entries(files)) writeFile(path.join(target, name), buffer)
    for (const [name, info] of Object.entries(manifest.files)) {
      const written = readFile(path.join(target, name), info.bytes)
      insist(written.length === info.bytes && hash(written) === info.sha256)
    }
    const manifestBytes = Buffer.from(json(manifest))
    writeFile(path.join(target, 'manifest.json'), manifestBytes)
    insist(hash(readFile(path.join(target, 'manifest.json'), 32768)) === hash(manifestBytes))
    const pointer = { namespace: NS, version: GRAPH_ADJACENCY_VERSION, identity: desc.identity, slot, generation, manifest: hash(manifestBytes) }
    writeFile(desc.pointer, json(seal(pointer)))
    stats.published++
    return true
  }, true)
}

function binarySearch(ids, id) {
  if (typeof id !== 'string') return -1
  let lo = 0, hi = ids.length - 1
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2), order = compare(ids[mid], id)
    if (order === 0) return mid
    if (order < 0) lo = mid + 1
    else hi = mid - 1
  }
  return -1
}
function readRows(state, { outgoing = [], incoming = [], all = false }) {
  const fd = fs.openSync(state.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)), results = []
  try {
    insist(stamp(fs.fstatSync(fd, { bigint: true })) === state.indexStamp)
    let rows
    if (all) rows = Array.from({ length: state.edgeCount }, (_, i) => i)
    else {
      const found = new Set()
      for (const [ids, offsets, table] of [[outgoing, state.out, state.loc.outRows], [incoming, state.incoming, state.loc.inRows]]) {
        for (const id of new Set(ids)) {
          const index = binarySearch(state.ids, id)
          if (index < 0) continue
          const start = offsets[index], count = offsets[index + 1] - start
          if (!count) continue
          const order = Buffer.alloc(count * 4)
          insist(fs.readSync(fd, order, 0, order.length, table + start * 4) === order.length)
          for (let j = 0; j < count; j++) { const row = order.readUInt32LE(j * 4); insist(row < state.edgeCount); found.add(row) }
        }
      }
      rows = [...found].sort((a, b) => a - b)
    }
    const fromIds = new Set(outgoing), toIds = new Set(incoming)
    // Coalesce adjacent edge records, capped at 512 KiB transient read buffers.
    for (let i = 0; i < rows.length;) {
      let end = i + 1
      while (end < rows.length && rows[end] === rows[end - 1] + 1 && end - i < 32768) end++
      const bytes = Buffer.alloc((end - i) * 16)
      insist(fs.readSync(fd, bytes, 0, bytes.length, state.loc.records + rows[i] * 16) === bytes.length)
      for (let j = 0; j < end - i; j++) {
        const pos = j * 16, from = bytes.readUInt32LE(pos), to = bytes.readUInt32LE(pos + 4), kind = bytes.readUInt32LE(pos + 8)
        insist(from < state.ids.length && to < state.ids.length && kind < state.kinds.length
          && (all || fromIds.has(state.ids[from]) || toIds.has(state.ids[to])))
        results.push({ from: state.ids[from], to: state.ids[to], kind: state.kinds[kind], ordinal: bytes.readUInt32LE(pos + 12) })
      }
      i = end
    }
    insist(stamp(fs.fstatSync(fd, { bigint: true })) === state.indexStamp)
    return results
  } finally { fs.closeSync(fd) }
}

/** A handle never owns cached disk metadata; eviction releases it immediately. */
export function getGraphAdjacency(options = {}) {
  const desc = descriptor(options)
  let source = null, backend = 'persistent', fallback = null, generation = null, published = false
  function recover(error) {
    fallback = codeOf(error); backend = 'source'; generation = null
    stats.fallbacks++; report(fallback)
    source = topology(options.build)
    try { published = publish(desc, source) } catch (publishError) {
      stats.publishFailures++; report(codeOf(publishError))
    }
  }
  function use(select) {
    if (source) return select(null)
    try {
      return locked(desc, () => {
        const state = load(desc), pointer = pointerAt(desc)
        generation = state.generation
        const result = select(state)
        insist(fileStamps(desc, pointer) === state.signature)
        return result
      })
    } catch (error) {
      recover(error)
      return select(null)
    }
  }
  use(() => null)
  const read = ({ outgoing = [], incoming = [], all = false } = {}) => {
    if (!Array.isArray(outgoing) || !Array.isArray(incoming)) throw new TypeError('graph adjacency selection requires ID arrays')
    const from = new Set(outgoing), to = new Set(incoming)
    return use(state => state ? readRows(state, { outgoing, incoming, all })
      : source.edges.filter(edge => all || from.has(edge.from) || to.has(edge.to)).map(edge => ({ ...edge })))
  }
  return {
    get nodeIds() { return use(state => [...(state ? state.ids : source.ids)]) },
    get edgeCount() { return use(state => state ? state.edgeCount : source.edges.length) },
    outgoing: id => read({ outgoing: [id] }), incoming: id => read({ incoming: [id] }), readAll: () => read({ all: true }),
    selectMany: selection => read(selection), outgoingMany: ids => read({ outgoing: ids }), incomingMany: ids => read({ incoming: ids }),
    get backend() { return backend }, get fallback() { return fallback },
    get generation() { return generation }, get published() { return published },
  }
}

export function graphAdjacencyDiagnostics() { return { ...stats, cache: cache.stats(), limits: { ...GRAPH_ADJACENCY_LIMITS } } }
export function clearGraphAdjacencyCache() { cache.clear() }
