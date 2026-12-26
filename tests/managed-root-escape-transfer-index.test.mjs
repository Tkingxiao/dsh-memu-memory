import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-managed-xfer-'))
process.env.DSH_MEMU_HOME = base
process.env.DSH_MEMU_MEMORY_HOME = base

const state = await import('../lib/state.js')
const { exportManagedMemory, importManagedMemory } = await import('../lib/memory-transfer.js')
const { createIndexWriter } = await import('../lib/storage/index-store.js')

const homes = new Set([base])

test.after(() => {
  try { state.flushState() } catch {}
  for (const dir of homes) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} }
})

function useHome(name) {
  try { state.flushState() } catch {}
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-memu-${name}-`))
  homes.add(dir)
  process.env.DSH_MEMU_HOME = dir
  process.env.DSH_MEMU_MEMORY_HOME = dir
  try { state.clearCaches() } catch {}
  return dir
}

function linkDir(target, link) {
  try {
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } catch {
    return false
  }
}

function removeLink(link) {
  try { fs.unlinkSync(link) } catch { try { fs.rmdirSync(link) } catch {} }
}

function removePath(target) {
  try { fs.rmSync(target, { recursive: true, force: true }) } catch {}
}

function ownedLibrary(name) {
  const library = state.createLibrary({ name })
  state.updateState(value => {
    value.libraries[library.id].memoryIntegration = { consumerId: 'safety', ownerId: 'owner-safety' }
    return value
  })
  return library
}

test('index writer validates the managed file before acquiring the lock or writing', () => {
  let locks = 0
  let writes = 0
  let validations = 0
  const writer = createIndexWriter({
    withFileLock(file, action) { locks += 1; return action() },
    readJson: () => ({ version: 1, entries: {} }),
    writeJson() { writes += 1 },
    assertJsonShape() {},
    assertManagedFile() { validations += 1; throw new Error('memory index directory is linked') },
  })
  assert.throws(() => writer.write('index.json', { version: 1, entries: {} }), /linked/)
  assert.equal(locks, 0)
  assert.equal(writes, 0)
  assert.equal(validations, 1)
})

test('exportManagedMemory refuses a junctioned attachments root', (t) => {
  const dir = useHome('xfer-export-attachments')
  const library = ownedLibrary('xfer-export')
  const index = state.loadPrivateIndex(library.id)
  index.entries['mem-1'] = { layer: 'long_term', title: 't', content: 'c', status: 'active', createdAt: '2026-12-25T00:00:00.000Z' }
  state.savePrivateIndex(library.id, index)
  state.flushState()

  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-xfer-outside-'))
  fs.mkdirSync(path.join(outside, library.id), { recursive: true })
  fs.writeFileSync(path.join(outside, library.id, 'secret.txt'), 'keep')
  const attachmentsRoot = path.join(dir, 'attachments')
  removePath(attachmentsRoot)
  if (!linkDir(outside, attachmentsRoot)) { t.skip('directory links are unavailable on this platform'); removePath(outside); return }
  try {
    assert.throws(() => exportManagedMemory(library.id, 'owner-safety'), /attachments is linked or resolves outside/)
    assert.equal(fs.existsSync(path.join(outside, library.id, 'secret.txt')), true)
  } finally {
    removeLink(attachmentsRoot)
    removePath(outside)
  }
})

test('exportManagedMemory refuses a junctioned index root before reading sidecars', (t) => {
  const dir = useHome('xfer-export-index')
  const library = ownedLibrary('xfer-export-index')
  state.savePrivateIndex(library.id, { version: 1, entries: {} })
  state.flushState()

  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-xfer-index-outside-'))
  fs.writeFileSync(path.join(outside, `${library.id}.json`), JSON.stringify({ version: 1, entries: { 'mem-out': { content: 'external' } } }))
  const indexPath = path.join(dir, 'index')
  removePath(indexPath)
  if (!linkDir(outside, indexPath)) { t.skip('directory links are unavailable on this platform'); removePath(outside); return }
  try {
    assert.throws(() => exportManagedMemory(library.id, 'owner-safety'), /index is linked or resolves outside/)
  } finally {
    removeLink(indexPath)
    removePath(outside)
  }
})

test('importManagedMemory refuses a junctioned attachments root before writing assets', (t) => {
  const dir = useHome('xfer-import-attachments')
  const library = ownedLibrary('xfer-import')
  state.savePrivateIndex(library.id, { version: 1, entries: {} })
  state.flushState()

  const data = Buffer.from('hello asset')
  const snapshot = {
    schema: 'dsh.memory-snapshot',
    version: 1,
    ownerId: 'owner-safety',
    entries: [],
    assets: [{
      path: 'attachments/note.txt',
      data: data.toString('base64'),
      sha256: crypto.createHash('sha256').update(data).digest('hex'),
    }],
    extensions: {},
  }
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-import-outside-'))
  const attachmentsRoot = path.join(dir, 'attachments')
  removePath(attachmentsRoot)
  if (!linkDir(outside, attachmentsRoot)) { t.skip('directory links are unavailable on this platform'); removePath(outside); return }
  try {
    assert.throws(() => importManagedMemory(library.id, snapshot, 'owner-safety'), /attachments is linked or resolves outside/)
    assert.equal(fs.existsSync(path.join(outside, library.id, 'note.txt')), false)
  } finally {
    removeLink(attachmentsRoot)
    removePath(outside)
  }
})

test('state refuses private index read/write through a junctioned index root', (t) => {
  const dir = useHome('index-root')
  const library = state.createLibrary({ name: 'index-root' })
  state.savePrivateIndex(library.id, { version: 1, entries: { 'mem-a': { content: 'a', status: 'active' } } })
  state.flushState()

  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-index-outside-'))
  const externalIndex = path.join(outside, `${library.id}.json`)
  const original = JSON.stringify({ version: 1, entries: { 'mem-secret': { content: 'external' } } })
  fs.writeFileSync(externalIndex, original)
  const indexPath = path.join(dir, 'index')
  removePath(indexPath)
  if (!linkDir(outside, indexPath)) { t.skip('directory links are unavailable on this platform'); removePath(outside); return }
  try {
    assert.throws(() => state.readPrivateIndex(library.id), /memory index directory is linked|linked or resolves outside/)
    assert.throws(() => state.savePrivateIndex(library.id, { version: 1, entries: {} }), /memory index directory is linked|linked or resolves outside/)
    assert.equal(fs.readFileSync(externalIndex, 'utf8'), original)
    assert.deepEqual(fs.readdirSync(outside), [`${library.id}.json`])
  } finally {
    removeLink(indexPath)
    removePath(outside)
  }
})
