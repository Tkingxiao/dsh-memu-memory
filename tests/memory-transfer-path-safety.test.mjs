import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-transfer-safety-'))
process.env.DSH_HOME = home
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const state = await import('../lib/state.js')
const { exportManagedMemory, importManagedMemory, removeManagedMemory } = await import('../lib/memory-transfer.js')

test.after(() => {
  state.clearCaches()
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

function symlinkDirectory(target, link) {
  try {
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } catch {
    return false
  }
}

function removePath(file) {
  try { fs.unlinkSync(file) } catch {}
}

test('replaceExisting rejects a junctioned attachments root before deleting its target', (t) => {
  const library = state.createLibrary({ name: 'transfer-junction' })
  state.updateState(value => {
    value.libraries[library.id].memoryIntegration = { consumerId: 'safety', ownerId: 'owner-safety' }
    return value
  })
  const index = state.loadPrivateIndex(library.id)
  index.entries['mem-safety'] = {
    layer: 'long_term',
    title: '迁移安全测试',
    content: '验证 replaceExisting 不会跟随附件目录链接。',
    status: 'active',
    createdAt: '2026-12-25T00:00:00.000Z',
  }
  state.savePrivateIndex(library.id, index)
  const snapshot = exportManagedMemory(library.id, 'owner-safety')
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-transfer-outside-'))
  const attachmentsRoot = path.join(home, 'attachments')

  try {
    fs.mkdirSync(path.join(outside, library.id), { recursive: true })
    fs.writeFileSync(path.join(outside, library.id, 'important.txt'), 'keep')
    fs.rmSync(attachmentsRoot, { recursive: true, force: true })
    if (!symlinkDirectory(outside, attachmentsRoot)) {
      t.skip('directory links are unavailable on this platform')
      return
    }

    assert.throws(
      () => importManagedMemory(library.id, snapshot, 'owner-safety', { replaceExisting: true }),
      /managed library root attachments is linked or resolves outside/,
    )
    assert.equal(fs.existsSync(path.join(outside, library.id, 'important.txt')), true)
  } finally {
    removePath(attachmentsRoot)
    fs.rmSync(outside, { recursive: true, force: true })
  }
})

test('removeManagedMemory resume cleanup rejects a junctioned attachments root', async (t) => {
  const libraryId = 'lib_resume_junction'
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-transfer-resume-'))
  const attachmentsRoot = path.join(home, 'attachments')

  try {
    fs.mkdirSync(path.join(outside, libraryId), { recursive: true })
    fs.writeFileSync(path.join(outside, libraryId, 'important.txt'), 'keep')
    fs.rmSync(attachmentsRoot, { recursive: true, force: true })
    if (!symlinkDirectory(outside, attachmentsRoot)) {
      t.skip('directory links are unavailable on this platform')
      return
    }

    await assert.rejects(
      removeManagedMemory(libraryId, 'owner-safety', '', {}, { resumeCleanup: true }),
      /managed cleanup root attachments is linked or resolves outside/,
    )
    assert.equal(fs.existsSync(path.join(outside, libraryId, 'important.txt')), true)
  } finally {
    removePath(attachmentsRoot)
    fs.rmSync(outside, { recursive: true, force: true })
  }
})

test('removeManagedMemory matches exact managed file names instead of id prefixes', async () => {
  const libraries = path.join(home, 'libraries')
  const index = path.join(home, 'index')
  fs.mkdirSync(libraries, { recursive: true })
  fs.mkdirSync(index, { recursive: true })
  const id = 'lib_cleanup_exact'
  const own = [
    path.join(libraries, `${id}.sqlite3`),
    path.join(libraries, `${id}.a1b2c3d4.g2.sqlite3`),
    path.join(index, `${id}.json`),
    path.join(index, `${id}.social.json`),
  ]
  const other = [
    path.join(libraries, `${id}.other.sqlite3`),
    path.join(libraries, `${id}.other.a1b2c3d4.g3.sqlite3`),
    path.join(index, `${id}.other.json`),
    path.join(index, `${id}.other.social.json`),
  ]
  for (const file of [...own, ...other]) fs.writeFileSync(file, 'x')

  const result = await removeManagedMemory(id, 'owner-safety', '', {}, { resumeCleanup: true })
  assert.deepEqual(result, { ok: true, id })
  assert.ok(own.every(file => !fs.existsSync(file)))
  assert.ok(other.every(file => fs.existsSync(file)))
})
