import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rt-retention-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const { createRtIndex, indexLocation } = await import('../lib/rt-index/reader.js')
const { pruneRtArtifacts } = await import('../lib/rt-index-retention.js')
const { createLexiconRtSource, lexiconDocumentText, LEXICON_DOCUMENT_VERSION } = await import('../lib/lexicon-rt-source.js')
test.after(() => { state.flushState(); fs.rmSync(home, { recursive: true, force: true }) })
test.afterEach(() => fs.rmSync(path.join(home, 'rt'), { recursive: true, force: true }))

const DAY = 86400000
const NOW = Date.now()
const OLD = new Date(NOW - 30 * DAY)
let nextFixture = 0

function fixture({ global = false } = {}) {
  const scopeKey = path.join(home, `fixture-${++nextFixture}`)
  const library = global ? null : state.createLibrary({ name: 'rt retention fixture', scopeKey })
  const libraryId = library?.id ?? null
  const index = { version: 1, entries: { 'mem-kept': { title: 'violet', content: 'violet quartz' } } }
  if (library) state.savePrivateIndex(libraryId, index)
  const source = { index, revision: 'retention-fixture' }
  const directory = path.join(home, 'rt')
  const controller = createRtIndex({ directory, libraryId, mode: 'on' })
  assert.equal(controller.rebuild(source).ok, true)
  const { root, identity } = indexLocation({ directory, libraryId })
  const pointer = path.join(root, 'current.json')
  const truth = library ? path.join(home, 'index', `${libraryId}.json`) : null
  return { scopeKey, libraryId, index, source, controller, root, identity, pointer, truth }
}

function lexiconFixture(libraryId, { truth = true } = {}) {
  const options = { directory: path.join(home, 'rt'), libraryId, namespace: 'lexicon', mode: 'on',
    documentVersion: LEXICON_DOCUMENT_VERSION, documentText: lexiconDocumentText }
  const terms = { 'lex-kept': { term: 'violet', meaning: 'quartz' } }
  const source = createLexiconRtSource({ terms })
  const controller = createRtIndex(options)
  assert.equal(controller.rebuild(source).ok, true)
  assert.equal(controller.rebuild(source).ok, true)
  const location = indexLocation(options)
  const file = path.join(home, 'lexicon', `${libraryId}.json`)
  if (truth) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ terms })) }
  return { ...location, source, controller, pointer: path.join(location.root, 'current.json'), truth: file }
}

function ageTree(file, at = OLD) {
  const stat = fs.lstatSync(file)
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    for (const name of fs.readdirSync(file)) ageTree(path.join(file, name), at)
  }
  if (!stat.isSymbolicLink()) fs.utimesSync(file, at, at)
}

function deleteLibrary(item) {
  assert.equal(state.archiveLibrary(item.libraryId), true)
  assert.equal(state.deleteLibrary(item.libraryId).ok, true)
  assert.equal(fs.existsSync(item.truth), false)
}

function rowsFor(rows, item) {
  return rows.filter(row => row.identity === item.identity)
}

function rewriteManifest(item, change) {
  const pointer = JSON.parse(fs.readFileSync(item.pointer, 'utf8'))
  const file = path.join(item.root, pointer.generation, 'manifest.json')
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
  change(manifest)
  const bytes = JSON.stringify(manifest)
  fs.writeFileSync(file, bytes)
  pointer.sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
  fs.writeFileSync(item.pointer, JSON.stringify(pointer))
}

test('retention previews and removes old unreferenced artifacts while preserving current recall', () => {
  const library = state.createLibrary({ name: 'retention', cwd: path.join(home, 'workspace') })
  state.savePrivateIndex(library.id, { version: 1, entries: { 'mem-kept': { title: 'violet', content: 'violet quartz' } } })
  const directory = path.join(home, 'rt')
  const index = state.readPrivateIndex(library.id)
  const source = { index, revision: state.indexDataRevision(index) }
  const controller = createRtIndex({ directory, libraryId: library.id, mode: 'on' })
  assert.equal(controller.rebuild(source).ok, true)
  const first = controller.listArtifacts()
  assert.equal(controller.rebuild(source).ok, true)
  const old = new Date(Date.now() - 30 * 86400000)
  for (const artifact of first.artifacts) fs.utimesSync(artifact.path, old, old)
  const preview = pruneRtArtifacts()
  assert.equal(preview.candidates.length, 2)
  assert.equal(preview.removed.length, 0)
  const applied = pruneRtArtifacts({ dryRun: false })
  assert.equal(applied.removed.length, 2)
  assert.deepEqual(controller.search(source, 'violet', { visibleIds: ['mem-kept'] }).hits.map(hit => hit.id), ['mem-kept'])
  assert.ok(fs.existsSync(path.join(home, 'index', `${library.id}.json`)))
  const root = indexLocation({ directory, libraryId: library.id }).root
  fs.writeFileSync(path.join(root, 'current.json'), '{}')
  assert.ok(pruneRtArtifacts({ dryRun: false }).kept.some(item => item.reason === 'references-unreadable'))
})

test('deleted-library current artifacts and pointer have identical preview/apply plans and release the lock before rmdir', t => {
  const item = fixture()
  deleteLibrary(item)
  ageTree(item.root)
  const preview = pruneRtArtifacts({ now: NOW })
  assert.deepEqual(rowsFor(preview.candidates, item).map(row => row.kind).sort(), ['generation', 'pointer', 'segment'])
  assert.deepEqual(preview.removed, [])
  assert.ok(fs.existsSync(item.pointer))
  const lock = `${item.pointer}.lock`
  const remove = fs.rmSync
  const rmdir = fs.rmdirSync
  let checkedRootRemoval = false
  t.mock.method(fs, 'rmSync', (file, ...args) => {
    const target = path.resolve(file)
    assert.notEqual(target, item.root, 'the publication lock root is never removed recursively')
    assert.ok(fs.existsSync(lock), 'artifact deletion holds the publication lock')
    return remove(file, ...args)
  })
  t.mock.method(fs, 'rmdirSync', (file, ...args) => {
    if (path.resolve(file) === item.root) {
      checkedRootRemoval = true
      assert.equal(fs.existsSync(lock), false)
      assert.equal(args[0]?.recursive, undefined)
    }
    return rmdir(file, ...args)
  })
  const applied = pruneRtArtifacts({ now: NOW, dryRun: false })
  assert.deepEqual(applied.candidates, preview.candidates)
  assert.deepEqual(applied.removed, preview.candidates)
  assert.equal(checkedRootRemoval, true)
  assert.equal(fs.existsSync(item.root), false)
  t.mock.restoreAll()
})

test('archived registry entries keep published artifacts even when their truth file is missing', () => {
  const item = fixture()
  assert.equal(state.archiveLibrary(item.libraryId), true)
  fs.unlinkSync(item.truth)
  ageTree(item.root)
  const preview = pruneRtArtifacts({ now: NOW })
  const applied = pruneRtArtifacts({ now: NOW, dryRun: false })
  assert.deepEqual(preview.candidates, [])
  assert.deepEqual(applied.candidates, [])
  assert.deepEqual(applied.removed, [])
  assert.ok(fs.existsSync(item.pointer))
  assert.ok(state.listLibrariesAll().some(row => row.id === item.libraryId && row.archived))
})

test('unregistered libraries with truth present and the global namespace are never orphans', () => {
  const item = fixture()
  deleteLibrary(item)
  fs.writeFileSync(item.truth, JSON.stringify(item.index))
  const global = fixture({ global: true })
  ageTree(item.root)
  ageTree(global.root)
  const truthBefore = fs.readFileSync(item.truth)
  for (const dryRun of [true, false]) {
    const result = pruneRtArtifacts({ now: NOW, dryRun })
    assert.deepEqual(result.candidates, [])
    assert.ok(result.kept.some(row => row.identity === item.identity && row.reason === 'unregistered-truth-present'))
    assert.ok(fs.existsSync(global.pointer))
    assert.deepEqual(fs.readFileSync(item.truth), truthBefore)
  }
})

test('orphan current retirement waits for every referenced artifact and pointer to expire, including the exact cutoff', async t => {
  for (const fresh of ['pointer', 'generation', 'segment', 'cutoff']) await t.test(fresh, () => {
    const item = fixture()
    deleteLibrary(item)
    ageTree(item.root)
    const target = fresh === 'pointer' || fresh === 'cutoff' ? item.pointer
      : item.controller.listArtifacts().artifacts.find(row => row.kind === fresh).path
    const at = new Date(fresh === 'cutoff' ? NOW - 7 * DAY : NOW - DAY)
    fs.utimesSync(target, at, at)
    const preview = pruneRtArtifacts({ now: NOW })
    const applied = pruneRtArtifacts({ now: NOW, dryRun: false })
    assert.deepEqual(rowsFor(preview.candidates, item), [])
    assert.deepEqual(rowsFor(applied.candidates, item), [])
    assert.ok(fs.existsSync(item.pointer))
  })
})

test('orphan cleanup can retire old unused artifacts while a newer published generation remains protected', () => {
  const item = fixture()
  const first = item.controller.listArtifacts()
  assert.equal(item.controller.rebuild(item.source).ok, true)
  for (const row of first.artifacts) ageTree(row.path)
  deleteLibrary(item)
  const preview = pruneRtArtifacts({ now: NOW })
  const applied = pruneRtArtifacts({ now: NOW, dryRun: false })
  assert.equal(preview.candidates.length, 2)
  assert.deepEqual(applied.candidates, preview.candidates)
  assert.deepEqual(applied.removed, preview.candidates)
  assert.ok(fs.existsSync(item.pointer))
  assert.equal(item.controller.listArtifacts().state, 'ready')
})

test('newer unreferenced artifacts keep the orphan ownership pointer available for a later pass', () => {
  const item = fixture()
  deleteLibrary(item)
  ageTree(item.root)
  const newer = path.join(item.root, `g-${crypto.randomUUID()}`)
  fs.mkdirSync(newer)
  fs.writeFileSync(path.join(newer, 'manifest.json'), '{}')
  const preview = pruneRtArtifacts({ now: NOW })
  const applied = pruneRtArtifacts({ now: NOW, dryRun: false })
  assert.deepEqual(preview.candidates, [])
  assert.deepEqual(applied.candidates, [])
  assert.ok(fs.existsSync(item.pointer))
  ageTree(newer)
  const laterPreview = pruneRtArtifacts({ now: NOW })
  const later = pruneRtArtifacts({ now: NOW, dryRun: false })
  assert.equal(laterPreview.candidates.length, 4)
  assert.deepEqual(later.removed, laterPreview.candidates)
  assert.equal(fs.existsSync(item.root), false)
})

test('malformed, traversing and checksum-invalid pointers never authorize orphan cleanup', async t => {
  const corruptions = [
    ['malformed', () => '{'],
    ['empty', () => '{}'],
    ['traversal', pointer => JSON.stringify({ ...pointer, generation: '../outside' })],
    ['checksum', pointer => JSON.stringify({ ...pointer, sha256: '0'.repeat(64) })],
  ]
  for (const [name, corrupt] of corruptions) await t.test(name, () => {
    const item = fixture()
    deleteLibrary(item)
    const pointer = JSON.parse(fs.readFileSync(item.pointer, 'utf8'))
    fs.writeFileSync(item.pointer, corrupt(pointer))
    ageTree(item.root)
    for (const dryRun of [true, false]) {
      const result = pruneRtArtifacts({ now: NOW, dryRun })
      assert.deepEqual(rowsFor(result.candidates, item), [])
      assert.ok(rowsFor(result.kept, item).length)
      assert.ok(fs.existsSync(item.pointer))
    }
  })
})

test('unknown, legacy and corrupt manifest identities are retained even with a matching pointer checksum', async t => {
  const corruptions = [
    ['namespace', manifest => { manifest.namespace = 'other' }],
    ['missing-owner', manifest => { delete manifest.libraryId }],
    ['owner-mismatch', manifest => { manifest.libraryId = 'different-library' }],
    ['identity', manifest => { manifest.identity = '0'.repeat(64) }],
    ['manifest-version', manifest => { manifest.version = -1 }],
    ['unsafe-owner', manifest => { manifest.libraryId = '../truth' }],
  ]
  for (const [name, corrupt] of corruptions) await t.test(name, () => {
    const item = fixture()
    deleteLibrary(item)
    rewriteManifest(item, corrupt)
    ageTree(item.root)
    const result = pruneRtArtifacts({ now: NOW, dryRun: false })
    assert.deepEqual(rowsFor(result.candidates, item), [])
    assert.deepEqual(rowsFor(result.removed, item), [])
    assert.ok(rowsFor(result.kept, item).length)
    assert.ok(fs.existsSync(item.pointer))
  })
})

test('registry restoration including archive is rechecked after acquiring the publication lock', t => {
  const item = fixture()
  deleteLibrary(item)
  ageTree(item.root)
  const open = fs.openSync
  let restored = false
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = open(file, ...args)
    if (file === `${item.pointer}.lock` && !restored) {
      restored = true
      assert.equal(state.createLibrary({ name: 'restored', scopeKey: item.scopeKey }).id, item.libraryId)
      state.archiveLibrary(item.libraryId)
    }
    return fd
  })
  const result = pruneRtArtifacts({ now: NOW, dryRun: false })
  assert.equal(restored, true)
  assert.deepEqual(rowsFor(result.candidates, item), [])
  assert.ok(fs.existsSync(item.pointer))
})

test('truth restoration is rechecked after acquiring the publication lock', t => {
  const item = fixture()
  deleteLibrary(item)
  ageTree(item.root)
  const open = fs.openSync
  let restored = false
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = open(file, ...args)
    if (file === `${item.pointer}.lock` && !restored) {
      restored = true
      fs.writeFileSync(item.truth, JSON.stringify(item.index))
    }
    return fd
  })
  const result = pruneRtArtifacts({ now: NOW, dryRun: false })
  assert.equal(restored, true)
  assert.deepEqual(rowsFor(result.candidates, item), [])
  assert.ok(fs.existsSync(item.pointer))
  assert.deepEqual(JSON.parse(fs.readFileSync(item.truth, 'utf8')), item.index)
})

test('directory symlinks at the rt root, identity, generation, segment or nested artifact are never followed', async t => {
  for (const kind of ['rt', 'identity', 'generation', 'segments', 'segment', 'nested']) await t.test(kind, () => {
    const item = fixture()
    deleteLibrary(item)
    ageTree(item.root)
    const outside = fs.mkdtempSync(path.join(home, 'link-target-'))
    const sentinel = path.join(outside, 'source-truth.json')
    fs.writeFileSync(sentinel, 'must survive')
    const inventory = item.controller.listArtifacts()
    const segment = inventory.artifacts.find(row => row.kind === 'segment').path
    const target = kind === 'rt' ? path.join(home, 'rt') : kind === 'identity' ? item.root
      : kind === 'generation' ? inventory.artifacts.find(row => row.kind === 'generation').path
        : kind === 'segments' ? path.join(item.root, 'segments') : kind === 'segment' ? segment : path.join(segment, 'external')
    if (kind !== 'nested') fs.rmSync(target, { recursive: true, force: true })
    fs.symlinkSync(outside, target, 'junction')
    for (const dryRun of [true, false]) {
      const result = pruneRtArtifacts({ now: NOW, dryRun })
      assert.deepEqual(rowsFor(result.candidates, item), [])
      assert.deepEqual(rowsFor(result.removed, item), [])
      assert.equal(fs.readFileSync(sentinel, 'utf8'), 'must survive')
      assert.ok(fs.lstatSync(target).isSymbolicLink())
    }
    fs.unlinkSync(target)
  })
})

test('pointer file symlinks are retained without touching the target', t => {
  const item = fixture()
  deleteLibrary(item)
  const outside = path.join(home, 'external-pointer.json')
  fs.copyFileSync(item.pointer, outside)
  fs.unlinkSync(item.pointer)
  try { fs.symlinkSync(outside, item.pointer, 'file') } catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('file symlinks require Windows developer mode or symlink privilege'); return }
    throw error
  }
  ageTree(item.root)
  const before = fs.readFileSync(outside)
  for (const dryRun of [true, false]) {
    const result = pruneRtArtifacts({ now: NOW, dryRun })
    assert.deepEqual(rowsFor(result.candidates, item), [])
    assert.deepEqual(fs.readFileSync(outside), before)
    assert.ok(fs.lstatSync(item.pointer).isSymbolicLink())
  }
})

test('publication lock symlinks are left alone instead of being broken as stale locks', () => {
  const item = fixture()
  deleteLibrary(item)
  ageTree(item.root)
  const outside = fs.mkdtempSync(path.join(home, 'lock-target-'))
  const lock = `${item.pointer}.lock`
  fs.symlinkSync(outside, lock, 'junction')
  for (const dryRun of [true, false]) {
    const result = pruneRtArtifacts({ now: NOW, dryRun })
    assert.deepEqual(rowsFor(result.candidates, item), [])
    assert.ok(result.kept.some(row => row.identity === item.identity && row.reason === 'unsafe-publication-lock'))
    assert.ok(fs.lstatSync(lock).isSymbolicLink())
    assert.ok(fs.existsSync(item.pointer))
  }
})

test('a missing referenced segment retains the entire orphan instead of leaving a broken pointer', () => {
  const item = fixture()
  deleteLibrary(item)
  const segment = item.controller.listArtifacts().artifacts.find(row => row.kind === 'segment')
  fs.rmSync(segment.path, { recursive: true, force: true })
  ageTree(item.root)
  for (const dryRun of [true, false]) {
    const result = pruneRtArtifacts({ now: NOW, dryRun })
    assert.deepEqual(rowsFor(result.candidates, item), [])
    assert.ok(rowsFor(result.kept, item).length)
    assert.ok(fs.existsSync(item.pointer))
  }
})

test('a symlinked truth directory cannot prove that source truth is missing', () => {
  const item = fixture()
  deleteLibrary(item)
  ageTree(item.root)
  const truthDirectory = path.join(home, 'index')
  const moved = path.join(home, `index-before-link-${nextFixture}`)
  const outside = fs.mkdtempSync(path.join(home, 'truth-target-'))
  fs.renameSync(truthDirectory, moved)
  fs.symlinkSync(outside, truthDirectory, 'junction')
  try {
    for (const dryRun of [true, false]) {
      const result = pruneRtArtifacts({ now: NOW, dryRun })
      assert.deepEqual(rowsFor(result.candidates, item), [])
      assert.ok(fs.existsSync(item.pointer))
    }
  } finally {
    fs.unlinkSync(truthDirectory)
    fs.renameSync(moved, truthDirectory)
  }
})

test('a dangling truth symlink is still truth presence and cannot authorize orphan deletion', () => {
  const item = fixture()
  deleteLibrary(item)
  fs.symlinkSync(path.join(home, 'missing-truth-target'), item.truth, 'junction')
  ageTree(item.root)
  for (const dryRun of [true, false]) {
    const result = pruneRtArtifacts({ now: NOW, dryRun })
    assert.deepEqual(rowsFor(result.candidates, item), [])
    assert.ok(result.kept.some(row => row.identity === item.identity && row.reason === 'unregistered-truth-present'))
    assert.ok(fs.existsSync(item.pointer))
  }
})

test('unlocked directory cleanup preserves unknown files and a new concurrent lock', t => {
  const item = fixture()
  deleteLibrary(item)
  ageTree(item.root)
  const unknown = path.join(item.root, 'operator-notes.txt')
  fs.writeFileSync(unknown, 'keep unknown files')
  const rmdir = fs.rmdirSync
  const lock = `${item.pointer}.lock`
  let concurrentLock = false
  t.mock.method(fs, 'rmdirSync', (file, ...args) => {
    if (path.resolve(file) === item.root) {
      assert.equal(fs.existsSync(lock), false)
      fs.writeFileSync(lock, `${process.pid}\n`)
      concurrentLock = true
    }
    return rmdir(file, ...args)
  })
  const preview = pruneRtArtifacts({ now: NOW })
  const result = pruneRtArtifacts({ now: NOW, dryRun: false })
  assert.deepEqual(result.removed, preview.candidates)
  assert.equal(concurrentLock, true)
  assert.equal(fs.readFileSync(unknown, 'utf8'), 'keep unknown files')
  assert.ok(fs.existsSync(lock))
  assert.equal(fs.existsSync(item.pointer), false)
  t.mock.restoreAll()
})

test('lexicon namespace survives memory-library deletion and is never classified using missing memory truth', () => {
  const item = fixture()
  const directory = path.join(home, 'rt')
  const options = { directory, libraryId: item.libraryId, namespace: 'lexicon', mode: 'on',
    documentVersion: LEXICON_DOCUMENT_VERSION, documentText: lexiconDocumentText }
  const source = createLexiconRtSource({ terms: { 'lex-protected': { term: 'violet', meaning: 'quartz' } } })
  const controller = createRtIndex(options)
  assert.equal(controller.rebuild(source).ok, true)
  assert.equal(controller.rebuild(source).ok, true)
  const lexical = indexLocation(options)
  const pointer = path.join(lexical.root, 'current.json')
  const before = fs.readFileSync(pointer)
  const lexiconDirectory = path.join(home, 'lexicon')
  fs.mkdirSync(lexiconDirectory, { recursive: true })
  const truth = path.join(lexiconDirectory, `${item.libraryId}.json`)
  fs.writeFileSync(truth, JSON.stringify({ terms: { 'lex-protected': { term: 'violet', meaning: 'quartz' } } }))
  const truthBefore = fs.readFileSync(truth)
  deleteLibrary(item)
  ageTree(item.root)
  ageTree(lexical.root)
  const preview = pruneRtArtifacts({ now: NOW })
  const applied = pruneRtArtifacts({ now: NOW, dryRun: false })
  assert.equal(rowsFor(preview.candidates, item).length, 3)
  assert.deepEqual(rowsFor(preview.candidates, lexical), [])
  assert.deepEqual(rowsFor(applied.removed, lexical), [])
  assert.deepEqual(applied.removed, preview.candidates)
  assert.deepEqual(fs.readFileSync(pointer), before)
  assert.deepEqual(fs.readFileSync(truth), truthBefore)
  assert.equal(controller.listArtifacts().artifacts.length, 4, 'lexicon retention remains owned by its namespace policy')
  assert.deepEqual(controller.search(source, 'quartz', { visibleIds: ['lex-protected'] }).hits.map(row => row.id), ['lex-protected'])
})

test('active and archived lexicons retire only old unreferenced generations with identical preview/apply', () => {
  for (const archived of [false, true]) {
    const item = fixture()
    const lexicon = lexiconFixture(item.libraryId)
    if (archived) assert.equal(state.archiveLibrary(item.libraryId), true)
    ageTree(lexicon.root)
    const pointer = fs.readFileSync(lexicon.pointer)
    const truth = fs.readFileSync(lexicon.truth)
    const preview = pruneRtArtifacts({ now: NOW })
    assert.equal(rowsFor(preview.candidates, lexicon).length, 2)
    assert.deepEqual(rowsFor(preview.removed, lexicon), [])
    const applied = pruneRtArtifacts({ now: NOW, dryRun: false })
    assert.deepEqual(rowsFor(applied.removed, lexicon), rowsFor(preview.candidates, lexicon))
    assert.deepEqual(fs.readFileSync(lexicon.pointer), pointer)
    assert.deepEqual(fs.readFileSync(lexicon.truth), truth)
    assert.deepEqual(lexicon.controller.search(lexicon.source, 'quartz', { visibleIds: ['lex-kept'] }).hits.map(hit => hit.id), ['lex-kept'])
  }
})

test('global lexicon current references survive even without a global canonical file', () => {
  const lexicon = lexiconFixture('global', { truth: false })
  ageTree(lexicon.root)
  const before = fs.readFileSync(lexicon.pointer)
  const result = pruneRtArtifacts({ now: NOW, dryRun: false })
  assert.equal(rowsFor(result.removed, lexicon).length, 2)
  assert.deepEqual(fs.readFileSync(lexicon.pointer), before)
  assert.equal(lexicon.controller.listArtifacts().artifacts.filter(row => row.referenced).length, 2)
})

test('deleted library lexicon artifacts are orphaned only when lexicon truth is also absent', () => {
  const item = fixture()
  const lexicon = lexiconFixture(item.libraryId, { truth: false })
  deleteLibrary(item)
  ageTree(lexicon.root)
  const preview = pruneRtArtifacts({ now: NOW })
  assert.equal(rowsFor(preview.candidates, lexicon).length, 5)
  assert.ok(fs.existsSync(lexicon.pointer))
  const applied = pruneRtArtifacts({ now: NOW, dryRun: false })
  assert.deepEqual(rowsFor(applied.removed, lexicon), rowsFor(preview.candidates, lexicon))
  assert.equal(fs.existsSync(lexicon.root), false)
})

test('a lexicon truth junction cannot authorize orphan cleanup', () => {
  const item = fixture()
  const lexicon = lexiconFixture(item.libraryId, { truth: false })
  deleteLibrary(item)
  ageTree(lexicon.root)
  fs.mkdirSync(path.dirname(lexicon.truth), { recursive: true })
  fs.symlinkSync(path.join(home, 'missing-lexicon-truth'), lexicon.truth, 'junction')
  for (const dryRun of [true, false]) {
    const result = pruneRtArtifacts({ now: NOW, dryRun })
    assert.deepEqual(rowsFor(result.candidates, lexicon), [])
    assert.ok(fs.existsSync(lexicon.pointer))
    assert.ok(fs.lstatSync(lexicon.truth).isSymbolicLink())
  }
})

test('a corrupt registry cannot classify rt artifacts as orphaned through the empty-state fallback', () => {
  const item = fixture()
  ageTree(item.root)
  state.flushState()
  const stateFile = path.join(home, 'state.json')
  const original = fs.readFileSync(stateFile)
  state.clearCaches()
  fs.writeFileSync(stateFile, '{corrupt registry')
  try {
    assert.throws(() => pruneRtArtifacts({ now: NOW, dryRun: false }), /registry could not be read reliably/)
    assert.ok(fs.existsSync(item.pointer))
    assert.ok(fs.existsSync(item.truth))
  } finally {
    fs.writeFileSync(stateFile, original)
    state.clearCaches()
    state.loadState()
  }
})
