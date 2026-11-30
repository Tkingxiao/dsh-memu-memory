import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p4-adjacency-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const { getGraphAdjacency, graphAdjacencyLocation, graphAdjacencyDiagnostics, clearGraphAdjacencyCache,
  GRAPH_ADJACENCY_LIMITS: limits } = await import('../lib/graph-adjacency-index.js')
const { setWarnSink } = await import('../lib/paths.js')
const { listDiagnostics } = await import('../lib/diagnostics.js')
let sequence = 0
test.afterEach(() => { clearGraphAdjacencyCache(); setWarnSink(null) })
test.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }))

function graph() {
  return {
    nodes: ['c', 'a', 'b', 'isolated'].map(id => ({ id, title: 'PRIVATE_TITLE', content: 'PRIVATE_BODY', domain: 'SECRET_DOMAIN' })),
    edges: [
      { from: 'a', to: 'b', kind: 'related', note: 'PRIVATE_NOTE', evidence: { quote: 'PRIVATE_EVIDENCE' } },
      { from: 'b', to: 'a', kind: 'causes' },
      { from: 'a', to: 'missing', kind: 'related' },
      { from: 'a', to: 'a', kind: 'related' },
      { from: 'a', to: 'b', kind: 'related' },
      { from: 'c', to: 'b', kind: 'mentions' },
    ],
  }
}
function setup(overrides = {}) {
  const data = graph()
  return { directory: path.join(home, `case-${++sequence}`, 'rt', 'graph-adjacency'),
    scope: 'private', libraryId: 'library-a', key: ['session-a', { knownBy: ['alice'], role: 'owner', domain: null }],
    revision: 'source-r1', entityRevision: 'entities-r1', build: () => data, ...overrides }
}
function current(options) {
  const location = graphAdjacencyLocation(options)
  const pointer = JSON.parse(fs.readFileSync(location.pointer, 'utf8')).payload
  const slot = path.join(location.root, pointer.slot)
  return { ...location, publication: pointer, slot, index: path.join(slot, 'edges.idx'),
    nodes: path.join(slot, 'nodes.json'), manifest: path.join(slot, 'manifest.json') }
}
function persisted(options) {
  const initial = getGraphAdjacency(options)
  assert.equal(initial.backend, 'source'); assert.equal(initial.published, true)
  const result = getGraphAdjacency(options)
  assert.equal(result.backend, 'persistent'); assert.equal(result.fallback, null)
  return result
}
function canonical(value) {
  return JSON.stringify(Array.isArray(value) ? value.map(item => JSON.parse(canonical(item)))
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, JSON.parse(canonical(value[key]))])) : value)
}
const digest = value => crypto.createHash('sha256').update(value).digest('hex')
function replacePointer(location, payload) {
  fs.writeFileSync(location.pointer, JSON.stringify({ payload, checksum: digest(canonical(payload)) }))
}
function rehash(options, change) {
  const location = current(options)
  const manifest = JSON.parse(fs.readFileSync(location.manifest, 'utf8'))
  change(location, manifest)
  for (const [name, file] of [['nodes.json', location.nodes], ['edges.idx', location.index]]) {
    const bytes = fs.readFileSync(file)
    manifest.files[name] = { bytes: bytes.length, sha256: digest(bytes) }
  }
  const bytes = JSON.stringify(manifest)
  fs.writeFileSync(location.manifest, bytes)
  replacePointer(location, { ...location.publication, manifest: digest(bytes) })
}
function tree(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(item => {
    const file = path.join(directory, item.name)
    return item.isDirectory() ? tree(file) : [file]
  })
}

test('real binary publication preserves directed rows, ordinals, duplicates, self-loops and isolated IDs', () => {
  let calls = 0
  const options = setup({ build: () => { calls++; return graph() } })
  const value = persisted(options), location = current(options)
  assert.ok(fs.statSync(location.index).size > 40)
  assert.equal(fs.readFileSync(location.index).toString('ascii', 0, 4), 'DMGA')
  assert.deepEqual(value.nodeIds, ['a', 'b', 'c', 'isolated'])
  assert.equal(value.edgeCount, 5)
  assert.deepEqual(value.outgoing('a').map(row => row.ordinal), [0, 3, 4])
  assert.deepEqual(value.incoming('a').map(row => [row.from, row.to, row.ordinal]), [['b', 'a', 1], ['a', 'a', 3]])
  assert.deepEqual(value.incoming('b').map(row => row.ordinal), [0, 4, 5])
  assert.deepEqual(value.outgoing('isolated'), [])
  assert.deepEqual(value.incoming('absent'), [])
  assert.deepEqual(value.readAll().map(row => row.ordinal), [0, 1, 3, 4, 5])
  assert.equal(calls, 1, 'a persistent query must not scan canonical links')
  const ids = value.nodeIds, rows = value.outgoing('a')
  ids[0] = 'changed'; rows[0].to = 'changed'
  assert.equal(value.nodeIds[0], 'a'); assert.equal(value.outgoing('a')[0].to, 'b')
})

test('restart uses the published topology with a builder that would fail', () => {
  const options = setup()
  persisted(options)
  const moduleUrl = new URL('../lib/graph-adjacency-index.js', import.meta.url).href
  const script = `import {getGraphAdjacency} from ${JSON.stringify(moduleUrl)};
    const options = ${JSON.stringify({ ...options, build: undefined })};
    options.build = () => { throw new Error('source builder must not run after restart') };
    const result = getGraphAdjacency(options);
    console.log(JSON.stringify({backend: result.backend, rows: result.incoming('b'), count: result.edgeCount}));`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: { ...process.env }, timeout: 30000 })
  assert.equal(result.status, 0, result.stderr)
  const output = JSON.parse(result.stdout)
  assert.equal(output.backend, 'persistent'); assert.equal(output.count, 5)
  assert.deepEqual(output.rows.map(row => row.ordinal), [0, 4, 5])
})

test('batch selection deduplicates ordinals, preserves source order and validates once per batch', () => {
  const options = setup(), value = persisted(options), original = fs.lstatSync
  let calls = 0
  try {
    fs.lstatSync = function () { calls++; return original.apply(this, arguments) }
    assert.deepEqual(value.selectMany({ outgoing: ['a', 'a', 'c'], incoming: ['a', 'b'] }).map(row => row.ordinal), [0, 1, 3, 4, 5])
    const small = calls; calls = 0
    assert.deepEqual(value.outgoingMany(Array(3000).fill('a')).map(row => row.ordinal), [0, 3, 4])
    assert.ok(calls <= small + 10, `batch stat count grew with IDs: ${calls} vs ${small}`)
  } finally { fs.lstatSync = original }
  assert.deepEqual(value.incomingMany(['a', 'b']).map(row => row.ordinal), [0, 1, 3, 4, 5])
  assert.throws(() => value.selectMany({ outgoing: 'a' }), TypeError)
})

test('a batch detects damage during its record read and returns only current source topology', () => {
  const data = graph(), options = setup({ build: () => data }), value = persisted(options), location = current(options)
  const read = fs.readSync, open = fs.openSync, close = fs.closeSync, fds = new Set()
  let changed = false
  try {
    fs.openSync = function (file) { const fd = open.apply(this, arguments); if (file === location.index) fds.add(fd); return fd }
    fs.closeSync = function (fd) { fds.delete(fd); return close.apply(this, arguments) }
    fs.readSync = function (fd, bytes, offset, length, position) {
      const count = read.apply(this, arguments)
      if (!changed && fds.has(fd)) {
        changed = true
        const edit = fs.openSync(location.index, 'r+')
        try { fs.writeSync(edit, Buffer.from([0xff]), 0, 1, fs.statSync(location.index).size - 1) } finally { fs.closeSync(edit) }
        data.edges = [{ from: 'b', to: 'c', kind: 'current' }]
      }
      return count
    }
    assert.deepEqual(value.selectMany({ outgoing: ['a', 'b'], incoming: ['c'] }), [{ from: 'b', to: 'c', kind: 'current', ordinal: 0 }])
    assert.equal(changed, true); assert.equal(value.backend, 'source'); assert.equal(value.fallback, 'GRAPH_ADJACENCY_CORRUPT')
  } finally { fs.readSync = read; fs.openSync = open; fs.closeSync = close }
})

test('only topology is persisted; raw keys, revision strings and graph text do not enter artifacts or diagnostics', () => {
  const options = setup({ key: ['RAW_PERMISSION_SECRET'], revision: 'RAW_REVISION_SECRET', entityRevision: 'RAW_ENTITY_SECRET' })
  persisted(options)
  const text = tree(options.directory).map(file => fs.readFileSync(file).toString('utf8')).join('\n')
  for (const secret of ['PRIVATE_TITLE', 'PRIVATE_BODY', 'PRIVATE_NOTE', 'PRIVATE_EVIDENCE', 'SECRET_DOMAIN',
    'RAW_PERMISSION_SECRET', 'RAW_REVISION_SECRET', 'RAW_ENTITY_SECRET', 'library-a']) assert.equal(text.includes(secret), false, secret)
  const diagnostics = JSON.stringify(graphAdjacencyDiagnostics())
  assert.equal(diagnostics.includes(options.directory), false)
  assert.equal(diagnostics.includes('RAW_PERMISSION_SECRET'), false)
})

for (const [label, change] of [
  ['source revision', options => ({ ...options, revision: 'source-r2' })],
  ['entity sidecar signature', options => ({ ...options, entityRevision: 'entities-r2' })],
]) test(`${label} invalidates disk data and current request returns current authorized edges`, () => {
  const options = setup()
  persisted(options)
  const next = change(options), data = graph()
  data.edges = [{ from: 'c', to: 'a', kind: 'new' }]
  const result = getGraphAdjacency({ ...next, build: () => data })
  assert.equal(result.backend, 'source'); assert.equal(result.fallback, 'GRAPH_ADJACENCY_STALE'); assert.equal(result.published, true)
  assert.deepEqual(result.readAll(), [{ from: 'c', to: 'a', kind: 'new', ordinal: 0 }])
  assert.deepEqual(getGraphAdjacency(next).readAll(), result.readAll())
})

test('full permission values, domains, scopes and owners have isolated physical publications', () => {
  const base = setup()
  const variants = [base,
    { ...base, key: ['session-a', { knownBy: ['carol'], role: 'owner', domain: null }] },
    { ...base, key: ['session-a', { knownBy: ['alice'], role: 'guest', domain: null }] },
    { ...base, key: ['session-a', { knownBy: ['alice'], role: 'owner', domain: 'rp' }] },
    { ...base, scope: 'global', libraryId: null, entityRevision: 'none' },
    { ...base, libraryId: 'library-b' }]
  const roots = new Set()
  variants.forEach((options, i) => {
    const data = graph(); data.edges = [data.edges[i % data.edges.length]]
    const result = persisted({ ...options, build: () => data })
    roots.add(graphAdjacencyLocation(options).root)
    assert.deepEqual(result.readAll(), getGraphAdjacency({ ...options, build: () => { throw Error('permission cache collision') } }).readAll())
  })
  assert.equal(roots.size, variants.length)
  const reordered = { ...base, key: ['session-a', { domain: null, role: 'owner', knownBy: ['alice'] }] }
  assert.equal(graphAdjacencyLocation(base).root, graphAdjacencyLocation(reordered).root)
  assert.notEqual(graphAdjacencyLocation({ ...base, key: ['a', 'b'] }).root, graphAdjacencyLocation({ ...base, key: ['b', 'a'] }).root)
})

for (const field of ['key', 'revision', 'entityRevision']) test(`absent ${field} never falls into a default persisted identity`, () => {
  const options = setup(); delete options[field]
  assert.throws(() => getGraphAdjacency(options), TypeError)
  assert.equal(fs.existsSync(options.directory), false)
})
test('incomplete, cyclic and non-JSON permissions are rejected before filesystem work', () => {
  const cycle = {}; cycle.self = cycle
  for (const key of [null, '', { role: undefined }, { role: NaN }, { role: new Date() }, cycle, [,'x']]) {
    const options = setup({ key })
    assert.throws(() => getGraphAdjacency(options), TypeError)
    assert.equal(fs.existsSync(options.directory), false)
  }
})

for (const warm of [false, true]) test(`${warm ? 'warm handle' : 'cold process cache'} detects same-size corruption with restored mtime, warns and returns current source IDs`, () => {
  let builds = 0
  const data = graph(), options = setup({ build: () => { builds++; return data } }), value = persisted(options), location = current(options)
  if (!warm) clearGraphAdjacencyCache()
  const before = fs.statSync(location.index), bytes = fs.readFileSync(location.index)
  bytes[bytes.length - 1] ^= 1
  fs.writeFileSync(location.index, bytes); fs.utimesSync(location.index, before.atime, before.mtime)
  const messages = []; setWarnSink(message => messages.push(message))
  data.edges = [{ from: 'b', to: 'c', kind: 'recovered' }]
  const result = warm ? value : getGraphAdjacency(options)
  assert.deepEqual(result.outgoing('b'), [{ from: 'b', to: 'c', kind: 'recovered', ordinal: 0 }])
  assert.equal(result.backend, 'source'); assert.equal(result.fallback, 'GRAPH_ADJACENCY_CORRUPT')
  assert.equal(result.published, true); assert.equal(builds, 2)
  assert.ok(messages.some(message => message.includes('GRAPH_ADJACENCY_CORRUPT')))
  assert.ok(listDiagnostics({ scope: 'graph' }).items.some(item => item.code === 'GRAPH_ADJACENCY_CORRUPT'))
})

for (const name of ['edges.idx', 'nodes.json', 'manifest.json', 'current.json']) test(`deleting ${name} from a warm publication falls back during that call and repairs next request`, () => {
  const data = graph(), options = setup({ build: () => data }), value = persisted(options), location = current(options)
  fs.unlinkSync(name === 'current.json' ? location.pointer : path.join(location.slot, name))
  data.edges = [{ from: 'c', to: 'a', kind: 'fresh' }]
  assert.deepEqual(value.incoming('a'), [{ from: 'c', to: 'a', kind: 'fresh', ordinal: 0 }])
  assert.equal(value.backend, 'source'); assert.equal(value.published, true)
  assert.equal(getGraphAdjacency(options).backend, 'persistent')
})

for (const [label, mutate] of [
  ['pointer checksum', options => { const file = current(options).pointer; const item = JSON.parse(fs.readFileSync(file)); item.checksum = '0'.repeat(64); fs.writeFileSync(file, JSON.stringify(item)) }],
  ['pointer identity', options => { const location = current(options); replacePointer(location, { ...location.publication, identity: '0'.repeat(64) }) }],
  ['pointer slot traversal', options => { const location = current(options); replacePointer(location, { ...location.publication, slot: '../outside' }) }],
  ['manifest version', options => rehash(options, (_, manifest) => { manifest.version++ })],
  ['manifest identity', options => rehash(options, (_, manifest) => { manifest.identity = '0'.repeat(64) })],
  ['binary endpoint', options => rehash(options, location => { const bytes = fs.readFileSync(location.index); const edges = bytes.readUInt32LE(12); bytes.writeUInt32LE(9999, bytes.length - edges * 16); fs.writeFileSync(location.index, bytes) })],
  ['binary offsets', options => rehash(options, location => { const bytes = fs.readFileSync(location.index); bytes.writeUInt32LE(1, 32); fs.writeFileSync(location.index, bytes) })],
  ['duplicate node dictionary', options => rehash(options, location => { const metadata = JSON.parse(fs.readFileSync(location.nodes)); metadata.ids[1] = metadata.ids[0]; fs.writeFileSync(location.nodes, JSON.stringify(metadata)) })],
]) test(`cold validation rejects ${label} even when outer file checksums are valid`, () => {
  const options = setup(); persisted(options); mutate(options); clearGraphAdjacencyCache()
  const value = getGraphAdjacency(options)
  assert.equal(value.backend, 'source'); assert.equal(value.fallback, 'GRAPH_ADJACENCY_CORRUPT')
  assert.deepEqual(value.readAll().map(row => row.ordinal), [0, 1, 3, 4, 5])
})

for (const operation of ['pointer rename', 'file fsync', 'manifest rename']) test(`${operation} failure preserves old active revision, and retry recovers without growing slots`, () => {
  const options = setup(); persisted(options)
  const location = current(options), oldPointer = fs.readFileSync(location.pointer)
  const data = graph(); data.edges = [{ from: 'c', to: 'a', kind: 'new' }]
  const next = { ...options, revision: 'r2', build: () => data }, rename = fs.renameSync, sync = fs.fsyncSync
  try {
    fs.renameSync = function (from, to) {
      if ((operation === 'pointer rename' && to === location.pointer)
        || (operation === 'manifest rename' && path.basename(to) === 'manifest.json')) throw Object.assign(Error('injected failure'), { code: 'EIO' })
      return rename.apply(this, arguments)
    }
    fs.fsyncSync = function (fd) {
      if (operation === 'file fsync' && fs.fstatSync(fd).isFile()) throw Object.assign(Error('injected fsync'), { code: 'EIO' })
      return sync.apply(this, arguments)
    }
    const value = getGraphAdjacency(next)
    assert.equal(value.backend, 'source'); assert.equal(value.published, false)
    assert.deepEqual(value.readAll(), [{ from: 'c', to: 'a', kind: 'new', ordinal: 0 }])
  } finally { fs.renameSync = rename; fs.fsyncSync = sync }
  assert.deepEqual(fs.readFileSync(location.pointer), oldPointer)
  assert.equal(getGraphAdjacency({ ...options, build: () => { throw Error('old active was lost') } }).backend, 'persistent')
  assert.equal(getGraphAdjacency(next).published, true)
  assert.equal(getGraphAdjacency(next).backend, 'persistent')
  assert.ok(fs.readdirSync(location.root).filter(name => name.startsWith('slot-')).length <= 2)
})

test('first-publication failure leaves bounded reserved files and a later request can rebuild them', () => {
  const options = setup(), rename = fs.renameSync
  try {
    fs.renameSync = function (from, to) {
      if (path.basename(to) === 'manifest.json') throw Object.assign(Error('first publication interrupted'), { code: 'EIO' })
      return rename.apply(this, arguments)
    }
    assert.equal(getGraphAdjacency(options).published, false)
  } finally { fs.renameSync = rename }
  assert.equal(getGraphAdjacency(options).published, true)
  assert.equal(getGraphAdjacency(options).backend, 'persistent')
})

test('publication read-back rejects a silently altered edge write before replacing the active pointer', () => {
  const options = setup(); persisted(options)
  const location = current(options), before = fs.readFileSync(location.pointer), rename = fs.renameSync
  try {
    fs.renameSync = function (from, to) {
      const result = rename.apply(this, arguments)
      if (path.basename(to) === 'edges.idx') {
        const bytes = fs.readFileSync(to); bytes[bytes.length - 1] ^= 1; fs.writeFileSync(to, bytes)
      }
      return result
    }
    const value = getGraphAdjacency({ ...options, revision: 'r2' })
    assert.equal(value.backend, 'source'); assert.equal(value.published, false)
    assert.deepEqual(fs.readFileSync(location.pointer), before)
  } finally { fs.renameSync = rename }
  assert.equal(getGraphAdjacency({ ...options, build: () => { throw Error('old publication was replaced') } }).backend, 'persistent')
})

test('an interrupted namespace ownership fsync can recover only its exact validated pending marker', () => {
  const options = setup(), sync = fs.fsyncSync
  try {
    fs.fsyncSync = function (fd) { if (fs.fstatSync(fd).isFile()) throw Object.assign(Error('bootstrap interrupted'), { code: 'EIO' }); return sync.apply(this, arguments) }
    assert.equal(getGraphAdjacency(options).published, false)
  } finally { fs.fsyncSync = sync }
  assert.equal(getGraphAdjacency(options).published, true)
  assert.equal(getGraphAdjacency(options).backend, 'persistent')
  const unknown = setup()
  fs.mkdirSync(unknown.directory, { recursive: true })
  fs.writeFileSync(path.join(unknown.directory, 'owner.json.next'), '{"unrecognized":true}')
  const value = getGraphAdjacency(unknown)
  assert.equal(value.published, false)
  assert.equal(fs.readFileSync(path.join(unknown.directory, 'owner.json.next'), 'utf8'), '{"unrecognized":true}')
})

test('an interrupted identity-owner rename recovers its exact pending marker under the namespace lock', () => {
  const options = setup(), location = graphAdjacencyLocation(options), rename = fs.renameSync
  try {
    fs.renameSync = function (from, to) {
      if (to === path.join(location.root, 'owner.json')) throw Object.assign(Error('identity owner interrupted'), { code: 'EIO' })
      return rename.apply(this, arguments)
    }
    assert.equal(getGraphAdjacency(options).published, false)
  } finally { fs.renameSync = rename }
  assert.deepEqual(fs.readdirSync(location.root), ['owner.json.next'])
  const recovered = getGraphAdjacency(options)
  assert.equal(recovered.backend, 'source'); assert.equal(recovered.published, true)
  assert.deepEqual(recovered.outgoing('a').map(row => row.ordinal), [0, 3, 4])
  assert.equal(getGraphAdjacency({ ...options, build: () => { throw Error('recovered identity must survive reload') } }).backend, 'persistent')
})

test('pending identity ownership is recovered during inventory but unknown siblings and unmarked empty roots remain unclaimed', () => {
  const options = setup(), location = graphAdjacencyLocation(options), rename = fs.renameSync
  try {
    fs.renameSync = function (from, to) {
      if (to === path.join(location.root, 'owner.json')) throw Object.assign(Error('identity interrupted'), { code: 'EIO' })
      return rename.apply(this, arguments)
    }
    assert.equal(getGraphAdjacency(options).published, false)
  } finally { fs.renameSync = rename }
  assert.equal(getGraphAdjacency({ ...options, key: ['other-permission'] }).published, true)
  assert.equal(fs.existsSync(path.join(location.root, 'owner.json')), true)
  const unknown = setup({ directory: options.directory, key: ['unrecognized-identity'] }), root = graphAdjacencyLocation(unknown).root
  fs.mkdirSync(root)
  assert.equal(getGraphAdjacency(unknown).published, false)
  assert.deepEqual(fs.readdirSync(root), [])
  const pending = JSON.parse(fs.readFileSync(path.join(location.root, 'owner.json')))
  pending.payload.identity = graphAdjacencyLocation(unknown).identity
  pending.checksum = digest(canonical(pending.payload))
  fs.writeFileSync(path.join(root, 'owner.json.next'), JSON.stringify(pending))
  fs.writeFileSync(path.join(root, 'truth'), 'preserve')
  assert.equal(getGraphAdjacency(unknown).published, false)
  assert.equal(fs.existsSync(path.join(root, 'owner.json')), false)
  assert.equal(fs.readFileSync(path.join(root, 'truth'), 'utf8'), 'preserve')
})

test('many revisions reuse exactly two slots and warm queries create no directories', () => {
  const options = setup()
  for (let i = 0; i < 35; i++) {
    const next = { ...options, revision: `r-${i}` }
    assert.equal(getGraphAdjacency(next).published, true)
    assert.equal(getGraphAdjacency(next).backend, 'persistent')
  }
  const location = current(options), before = tree(options.directory).sort()
  for (let i = 0; i < 25; i++) getGraphAdjacency({ ...options, revision: 'r-34' }).outgoing('a')
  assert.deepEqual(tree(options.directory).sort(), before)
  assert.deepEqual(fs.readdirSync(location.root).sort(), ['current.json', 'owner.json', 'slot-0', 'slot-1'])
  assert.ok(tree(options.directory).length <= 10)
  assert.ok(tree(options.directory).reduce((sum, file) => sum + fs.statSync(file).size, 0) < limits.maxDiskBytes)
})

test('permission churn evicts safely owned oldest identities at the namespace cap; old handles recover from current source', () => {
  const options = setup(), value = persisted(options), first = current(options)
  fs.utimesSync(first.pointer, new Date('2001-01-01'), new Date('2001-01-01'))
  for (let i = 1; i < limits.maxIdentities + 8; i++) {
    const next = { ...options, key: ['permission', i] }
    assert.equal(getGraphAdjacency(next).published, true)
    assert.equal(getGraphAdjacency(next).backend, 'persistent')
    assert.ok(fs.readdirSync(options.directory).filter(name => /^[a-f0-9]{64}$/.test(name)).length <= limits.maxIdentities)
  }
  assert.equal(fs.existsSync(first.root), false)
  assert.deepEqual(value.outgoing('a').map(row => row.ordinal), [0, 3, 4])
  assert.equal(value.backend, 'source'); assert.equal(value.published, true)
  assert.ok(graphAdjacencyDiagnostics().evictedIdentities > 0)
})

test('unknown artifacts are preserved and prevent unsafe slot recycling', () => {
  const options = setup(); persisted(options)
  const location = current(options), unknown = path.join(location.root, 'truth.sqlite3')
  fs.writeFileSync(unknown, 'never delete')
  const value = getGraphAdjacency({ ...options, revision: 'r2' })
  assert.equal(value.backend, 'source'); assert.equal(value.published, false)
  assert.equal(fs.readFileSync(unknown, 'utf8'), 'never delete')
  assert.equal(getGraphAdjacency(options).backend, 'persistent')
})

test('a disk budget refusal leaves the active artifact untouched and does not append a new generation', () => {
  const options = setup(); persisted(options)
  const location = current(options)
  fs.truncateSync(location.index, limits.maxDiskBytes)
  const value = getGraphAdjacency({ ...options, revision: 'r2' })
  assert.equal(value.backend, 'source'); assert.equal(value.published, false)
  assert.equal(fs.statSync(location.index).size, limits.maxDiskBytes)
  assert.equal(fs.existsSync(path.join(location.root, 'slot-1', 'edges.idx')), false)
  assert.equal(graphAdjacencyDiagnostics().lastError, 'GRAPH_ADJACENCY_CAPACITY')
})

for (const target of ['namespace', 'identity', 'slot', 'file', 'lock']) test(`${target} link refuses persistence and never follows or deletes target data`, t => {
  const options = setup(); persisted(options)
  const location = current(options), outside = path.join(home, `outside-${++sequence}`)
  fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'sentinel'), 'safe')
  let link, destination, kind
  if (target === 'namespace') { link = options.directory; destination = outside; kind = 'junction' }
  else if (target === 'identity') { link = location.root; destination = outside; kind = 'junction' }
  else if (target === 'slot') { link = location.slot; destination = outside; kind = 'junction' }
  else if (target === 'lock') { link = path.join(options.directory, 'publication.lock'); destination = path.join(outside, 'sentinel'); kind = 'file' }
  else { link = location.index; destination = path.join(outside, 'sentinel'); kind = 'file' }
  if (fs.existsSync(link)) fs.renameSync(link, `${link}.saved`)
  try { fs.symlinkSync(destination, link, process.platform === 'win32' ? kind : undefined) } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) { t.skip(`links unavailable: ${error.code}`); return }
    throw error
  }
  const value = getGraphAdjacency(options)
  assert.equal(value.backend, 'source'); assert.equal(value.fallback, 'GRAPH_ADJACENCY_UNSAFE'); assert.equal(value.published, false)
  assert.deepEqual(value.incoming('b').map(row => row.ordinal), [0, 4, 5])
  assert.equal(fs.readFileSync(path.join(outside, 'sentinel'), 'utf8'), 'safe')
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true)
})

test('a hard-linked edge artifact is never trusted or recycled', () => {
  const options = setup(); persisted(options)
  const location = current(options), outside = path.join(home, `hardlink-${++sequence}`)
  fs.linkSync(location.index, outside)
  const before = fs.readFileSync(outside), value = getGraphAdjacency(options)
  assert.equal(value.backend, 'source'); assert.equal(value.published, false)
  assert.equal(value.fallback, 'GRAPH_ADJACENCY_UNSAFE')
  assert.deepEqual(fs.readFileSync(outside), before)
})

test('files are created as 0600 on POSIX; Windows mode does not claim to replace ACLs', t => {
  const options = setup(); persisted(options)
  if (process.platform === 'win32') { t.skip('POSIX mode bits are not a Windows ACL contract'); return }
  for (const file of tree(options.directory)) assert.equal(fs.statSync(file).mode & 0o777, 0o600)
})

test('metadata cache is bounded and caller-held handles do not pin evicted states', () => {
  const values = []
  for (let i = 0; i < 35; i++) values.push(persisted(setup()))
  const snapshot = graphAdjacencyDiagnostics()
  assert.equal(snapshot.cache.maxBytes, 16 * 1024 * 1024)
  assert.equal(snapshot.cache.maxEntries, 32)
  assert.ok(snapshot.cache.size <= 32); assert.ok(snapshot.cache.bytes <= snapshot.cache.maxBytes)
  clearGraphAdjacencyCache()
  assert.equal(graphAdjacencyDiagnostics().cache.bytes, 0)
  assert.equal(values[0].incoming('b').length, 3)
  assert.ok(graphAdjacencyDiagnostics().cache.size <= 1)
})

test('an oversized metadata view is queried correctly without entering the resident cache', () => {
  const ids = Array.from({ length: 90000 }, (_, i) => `n${String(i).padStart(6, '0')}${'x'.repeat(90)}`)
  const options = setup({ build: () => ({ nodes: ids.map(id => ({ id })), edges: [{ from: ids[0], to: ids.at(-1), kind: 'related' }] }) })
  const value = persisted(options)
  assert.deepEqual(value.outgoing(ids[0]), [{ from: ids[0], to: ids.at(-1), kind: 'related', ordinal: 0 }])
  const snapshot = graphAdjacencyDiagnostics()
  assert.equal(snapshot.cache.size, 0); assert.equal(snapshot.cache.bytes, 0); assert.ok(snapshot.cache.oversized > 0)
})

test('builder failure is propagated rather than represented as a successful empty graph', () => {
  const options = setup({ build: () => { throw Error('canonical read failed') } })
  assert.throws(() => getGraphAdjacency(options), /canonical read failed/)
  assert.equal(fs.existsSync(graphAdjacencyLocation(options).root), false)
})

test('empty authorized graphs persist, and malformed source data does not silently become empty', () => {
  const options = setup({ build: () => ({ nodes: [], edges: [] }) }), value = persisted(options)
  assert.deepEqual(value.nodeIds, []); assert.deepEqual(value.readAll(), []); assert.equal(value.edgeCount, 0)
  for (const build of [() => null, () => ({ nodes: [], edges: null }), () => ({ nodes: [{ id: '' }], edges: [] })]) {
    assert.throws(() => getGraphAdjacency(setup({ build })), /invalid authorized graph/)
  }
})

test('actual getGraphOverview service measures a 3k near-view using bounded batch validation', async t => {
  const state = await import('../lib/state.js')
  const { getGraphOverview } = await import('../lib/graph.js')
  const session = `adjacency-3k-${++sequence}`, libraryId = state.ensureSession(session, { cwd: path.join(home, session), agentPreset: 'rp' }).libraryId
  const entries = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => {
    const id = `perf-${String(i).padStart(5, '0')}`
    return [id, { title: `Node ${i}`, status: 'active', visibility: 'shared', strength: .8,
      links: i < 2999 ? [{ to: `perf-${String(i + 1).padStart(5, '0')}`, kind: 'relation' }] : [] }]
  }))
  state.savePrivateIndex(libraryId, { entries })
  const coldStart = performance.now(), overview = getGraphOverview({ libraryId }), coldMs = performance.now() - coldStart
  const query = { libraryId, bbox: overview.bbox, zoom: 1, limit: 3000 }
  const original = fs.lstatSync, samples = [], counts = [], cacheBefore = graphAdjacencyDiagnostics()
  let result, calls = 0
  try {
    fs.lstatSync = function () { calls++; return original.apply(this, arguments) }
    for (let i = 0; i < 3; i++) {
      calls = 0
      const start = performance.now(); result = getGraphOverview(query); samples.push(performance.now() - start); counts.push(calls)
    }
  } finally { fs.lstatSync = original; state.flushState() }
  assert.equal(result.nodes.length, 3000); assert.equal(result.edges.length, 2999)
  assert.ok(result.edges.every(edge => entries[edge.from].links.some(link => link.to === edge.to)))
  const diagnostic = graphAdjacencyDiagnostics()
  assert.equal(diagnostic.fallbacks, cacheBefore.fallbacks)
  assert.ok(diagnostic.hits > cacheBefore.hits)
  assert.ok(counts.every(count => count < 800), `per-node full validation returned: ${JSON.stringify(counts)}`)
  t.diagnostic(JSON.stringify({ measurement: 'getGraphOverview-3k-near-view', coldSourceAndPublishMs: coldMs,
    warmServiceMs: samples, lstatPerService: counts, nodes: result.nodes.length, edges: result.edges.length,
    transientBuffersExcludedFromResidentCap: true }))
})

test('the derived namespace is excluded from truth backups and package runtime payloads', async () => {
  const directory = path.join(home, 'rt', 'graph-adjacency'), options = setup({ directory })
  persisted(options)
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ version: 1, sessions: {} }))
  const { createBackup } = await import('../lib/backup.js')
  const backup = await createBackup({ label: 'adjacency-exclusion', checkpointMaintenance: () => null })
  const files = tree(backup.dir).map(file => path.relative(backup.dir, file).replaceAll('\\', '/'))
  assert.equal(files.some(file => file.includes('graph-adjacency') || file.endsWith('edges.idx')), false)
  const packageJson = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'))
  assert.equal(packageJson.files.some(file => /^(rt|data)(\/|$)/.test(file)), false)
})
