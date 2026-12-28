import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-backup-'))
process.env.DSH_MEMU_HOME = home

const state = await import('../lib/state.js')

test.after(() => {
  try { state.flushState() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test('a backup carries every store and a checksum manifest', async () => {
  const binding = state.ensureSession('backup-session', { cwd: path.join(home, 'proj') })
  state.updatePrivateIndex(binding.libraryId, (index) => {
    index.entries['mem-keep'] = { id: 'mem-keep', content: '别丢', layer: 'long_term', status: 'active' }
  })
  state.setWorkspacePolicy(path.join(home, 'proj'), { useLibrary: true })

  const dest = await state.backupDatabases()
  assert.ok(fs.existsSync(path.join(dest, 'state.json')))
  assert.ok(fs.existsSync(path.join(dest, 'index', `${binding.libraryId}.json`)))

  const manifest = JSON.parse(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8'))
  assert.ok(manifest.createdAt)
  assert.ok(manifest.files['state.json'].sha256)
  assert.ok(manifest.files[`index/${binding.libraryId}.json`].sha256)
})

test('restore puts the backed-up content back and keeps a safety copy', async () => {
  const binding = state.getSessionBinding('backup-session')
  const backups = state.listBackups()
  assert.ok(backups.length >= 1)
  const target = backups[0]
  assert.equal(target.hasManifest, true)

  // Change the live data after the backup was taken.
  state.updatePrivateIndex(binding.libraryId, (index) => {
    index.entries['mem-after'] = { id: 'mem-after', content: '后来才写的', layer: 'long_term', status: 'active' }
  })
  assert.ok(state.loadPrivateIndex(binding.libraryId).entries['mem-after'])

  const result = await state.restoreBackup(target.name)
  assert.ok(result.safety, 'a restore backs the live data up first')
  const restored = state.loadPrivateIndex(binding.libraryId)
  assert.ok(restored.entries['mem-keep'], 'the backed-up entry is back')
  assert.equal(restored.entries['mem-after'], undefined, 'the later write is gone')
})

test('a backup with a broken checksum is refused', async () => {
  const backups = state.listBackups()
  const target = backups[0]
  const manifestPath = path.join(target.dir, 'manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.files['state.json'].sha256 = '0'.repeat(64)
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))

  await assert.rejects(async () => await state.restoreBackup(target.name), /corrupt|checksum/i)
})

test('an incomplete backup is refused', async () => {
  const dest = await state.backupDatabases()
  const name = path.basename(dest)
  fs.rmSync(path.join(dest, 'state.json'))
  await assert.rejects(async () => await state.restoreBackup(name), /incomplete/i)
})

test('backup names that try to escape the backups directory are rejected', async () => {
  await assert.rejects(async () => await state.restoreBackup('../../etc'), /invalid backup name/i)
  assert.throws(() => state.deleteBackup('../../etc'), /invalid backup name/i)
})

test('a backup can be deleted, and only that one', async () => {
  const keep = await state.backupDatabases()
  const drop = await state.backupDatabases()
  const before = state.listBackups().length
  assert.equal(state.deleteBackup(path.basename(drop)).deleted, path.basename(drop))
  assert.equal(fs.existsSync(drop), false)
  assert.equal(fs.existsSync(keep), true, 'other backups are untouched')
  assert.equal(state.listBackups().length, before - 1)
  assert.throws(() => state.deleteBackup(path.basename(drop)), /not found/i)
})

// ---------------------------------------------------------------------------
// Retention, staging and recovery.
// Every test below runs in its own temporary data root: no real user backup is
// created, pruned or restored by this file.
// ---------------------------------------------------------------------------
const backup = await import('../lib/backup.js')
const { settingsRoutes } = await import('../lib/application/routes/settings-routes.js')

function tempRoot(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-' + tag + '-'))
  process.env.DSH_MEMU_HOME = dir
  delete process.env.DSH_MEMU_BACKUP_NO_SQLITE
  backup.resetBackupPythonProbe()
  state.clearCaches()
  return dir
}

function releaseRoot(dir) {
  state.clearCaches()
  process.env.DSH_MEMU_HOME = home
  delete process.env.DSH_MEMU_BACKUP_NO_SQLITE
  backup.resetBackupPythonProbe()
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
}

function seed(root, text) {
  fs.mkdirSync(path.join(root, 'index'), { recursive: true })
  fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify({ version: 1, marker: text }))
  fs.writeFileSync(path.join(root, 'index', 'lib-a.json'), JSON.stringify({ marker: text, entries: {} }))
  return root
}

function completeNames() {
  return backup.scanBackups({ verify: true }).filter((entry) => entry.status === 'complete').map((entry) => entry.name)
}

function statusOf(name) {
  const entry = backup.scanBackups().find((item) => item.name === name)
  return entry ? entry.status : null
}

function linkDirectory(target, link) {
  try {
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } catch {
    return false
  }
}

function linkFile(target, link) {
  try {
    fs.symlinkSync(target, link, 'file')
    return true
  } catch {
    return false
  }
}

test('backup guards accept canonical aliases of the configured data root', async (t) => {
  const root = tempRoot('root-alias')
  const nativeRealpath = fs.realpathSync.native
  const realRoot = nativeRealpath(root)
  const canonical = path.join(path.dirname(realRoot), path.basename(realRoot) + '-canonical')
  t.mock.method(fs.realpathSync, 'native', (file, ...args) => {
    const real = nativeRealpath(file, ...args)
    const relative = path.relative(realRoot, real)
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative)) ? path.join(canonical, relative) : real
  })
  try {
    seed(root, 'root alias')
    const keep = await backup.createBackup({ keep: 10 })
    const drop = await backup.createBackup({ keep: 10 })
    assert.equal(statusOf(keep.name), 'complete')
    assert.equal(statusOf(drop.name), 'complete')
    assert.equal(backup.deleteBackupEntry(drop.name).deleted, drop.name)
    assert.equal(fs.existsSync(drop.dir), false)
    assert.equal(fs.existsSync(keep.dir), true)
    assert.deepEqual(backup.pruneBackups({ keep: 0 }).deleted, [keep.name])
  } finally {
    t.mock.restoreAll()
    releaseRoot(root)
  }
})

test('a redirected backups root is never counted or deleted', async () => {
  const root = tempRoot('redirected-root')
  try {
    seed(root, 'linked root')
    const created = await backup.createBackup({ keep: 10 })
    const backups = path.join(root, 'backups')
    const outside = path.join(root, 'redirected-backups')
    fs.renameSync(backups, outside)
    fs.symlinkSync(outside, backups, process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal(statusOf(created.name), 'unknown')
    assert.throws(() => backup.deleteBackupEntry(created.name), /redirected path/)
    const pruned = backup.pruneBackups({ keep: 0 })
    assert.deepEqual(pruned.deleted, [])
    assert.deepEqual(pruned.kept, [])
    assert.equal(pruned.pendingCleanup, 0)
    assert.ok(fs.existsSync(path.join(outside, created.name, 'state.json')))
    assert.equal(fs.existsSync(path.join(outside, '.backup.lock')), false, 'prune never locks through a redirected root')
    assert.equal(fs.existsSync(path.join(outside, '.retention-notice.json')), false, 'prune never writes through a redirected root')
  } finally { releaseRoot(root) }
})

test('retention keeps only the newest three complete backups', async () => {
  const root = tempRoot('keep3')
  try {
    seed(root, 'v0')
    assert.deepEqual(backup.pruneBackups().deleted, [], 'an empty root prunes nothing')
    const made = []
    for (let round = 1; round <= 6; round += 1) {
      seed(root, 'v' + round)
      made.push((await backup.createBackup()).name)
      const complete = completeNames()
      assert.ok(complete.length <= 3, 'at most three complete backups after ' + round + ' creations')
      assert.deepEqual(complete.slice().sort(), made.slice(-3).slice().sort(), 'the newest three are the ones kept')
    }
    assert.equal(made.length, 6)
    for (const old of made.slice(0, 3)) assert.equal(fs.existsSync(path.join(root, 'backups', old)), false, 'older backups are cleaned up')
    for (const kept of made.slice(3)) assert.equal(fs.existsSync(path.join(root, 'backups', kept)), true)
  } finally { releaseRoot(root) }
})

test('backups created in the same millisecond stay distinct and ordered', async () => {
  const root = tempRoot('samems')
  try {
    seed(root, 'same')
    const first = (await backup.createBackup()).name
    const second = (await backup.createBackup()).name
    assert.notEqual(first, second, 'the name is unique even within one millisecond')
    const entries = backup.scanBackups()
    assert.equal(entries.length, 2)
    assert.notEqual(entries[0].uniqueId, entries[1].uniqueId)
    assert.deepEqual(entries.map((entry) => entry.name), [second, first].sort().reverse(), 'newest first and deterministic')
    assert.match(entries[0].name, /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}-[0-9]{3}Z/)
  } finally { releaseRoot(root) }
})

test('a failed creation publishes nothing and deletes no usable backup', async () => {
  const root = tempRoot('failed-create')
  try {
    seed(root, 'good')
    const kept = (await backup.createBackup()).name
    // A directory where a file belongs: the copy must fail, not paper over it.
    fs.mkdirSync(path.join(root, 'prompts', 'manifest.json'), { recursive: true })
    await assert.rejects(async () => await backup.createBackup(), /non-file|symbolic/i)
    assert.deepEqual(completeNames(), [kept], 'the previous backup is intact')
    assert.equal(backup.scanBackups().length, 1, 'nothing was published')
    assert.deepEqual(fs.readdirSync(path.join(root, 'backups', '.staging')), [], 'the staging directory was discarded')
  } finally { releaseRoot(root) }
})

test('leftovers of a crashed run are reclaimed, never published', async () => {
  const root = tempRoot('crash')
  try {
    seed(root, 'crash')
    const backups = path.join(root, 'backups')
    const abandoned = path.join(backups, '.staging', '2020-01-01T00-00-00-000Z.999999.crashed')
    fs.mkdirSync(abandoned, { recursive: true })
    fs.writeFileSync(path.join(abandoned, 'state.json'), '{}')
    // Power loss between copying the stores and writing the completion marker.
    const unpublished = path.join(backups, '2020-01-01T00-00-00-000Z-powerloss')
    fs.mkdirSync(unpublished, { recursive: true })
    fs.writeFileSync(path.join(unpublished, 'state.json'), '{}')
    const created = await backup.createBackup()
    assert.equal(fs.existsSync(abandoned), false, 'staging of a dead process is reclaimed')
    assert.equal(fs.existsSync(unpublished), true, 'an unpublished directory is reported, never deleted')
    assert.equal(statusOf(path.basename(unpublished)), 'unknown')
    assert.equal(statusOf(created.name), 'complete')
    const pruned = backup.pruneBackups({ keep: 1 })
    assert.deepEqual(pruned.deleted, [], 'an unpublished directory never counts as a backup')
    assert.equal(fs.existsSync(unpublished), true)
    assert.ok(pruned.skipped.some((item) => item.name === path.basename(unpublished)), 'it is reported as skipped')
  } finally { releaseRoot(root) }
})

test('a backup whose bytes drifted is not counted as valid, and is not silently deleted', async () => {
  const root = tempRoot('corrupt')
  try {
    seed(root, 'one')
    const first = (await backup.createBackup({ keep: 10 })).name
    seed(root, 'two')
    await backup.createBackup({ keep: 10 })
    seed(root, 'three')
    await backup.createBackup({ keep: 10 })
    seed(root, 'four')
    const newest = (await backup.createBackup({ keep: 10 })).name
    const victim = path.join(root, 'backups', first, 'state.json')
    const original = fs.readFileSync(victim, 'utf8')
    const flipped = original.slice(0, -2) + (original.slice(-2) === '1}' ? '2}' : '1}')
    assert.equal(Buffer.byteLength(flipped), Buffer.byteLength(original), 'same size, different bytes')
    fs.writeFileSync(victim, flipped)
    await assert.rejects(async () => await backup.restoreFromBackup(first, { keep: 10 }), /corrupt|checksum/i)
    const pruned = backup.pruneBackups()
    assert.equal(fs.existsSync(path.join(root, 'backups', first)), true, 'a corrupt backup is reported, not quietly removed')
    assert.ok(pruned.skipped.some((item) => item.name === first && item.status === 'corrupt'), 'it is reported as corrupt')
    assert.equal(completeNames().length, 3, 'only intact backups occupy the three slots')
    assert.ok(completeNames().includes(newest))
  } finally { releaseRoot(root) }
})

test('retention reuses unchanged backup digests but detects same-size edits with restored mtime', async t => {
  const root = tempRoot('retention-digests')
  try {
    seed(root, 'verified-original')
    const created = await backup.createBackup({ keep: 10 })
    const file = path.join(created.dir, 'index', 'lib-a.json')
    const read = t.mock.method(fs, 'readFileSync')
    assert.ok(backup.pruneBackups({ keep: 10 }).kept.includes(created.name))
    assert.equal(read.mock.calls.filter(call => call.arguments[0] === file).length, 0, 'unchanged files reuse an already verified checksum')
    assert.equal(backup.scanBackups({ verify: true }).find(row => row.name === created.name).status, 'complete')
    assert.equal(read.mock.calls.filter(call => call.arguments[0] === file).length, 1, 'explicit verification still hashes bytes')
    const info = fs.statSync(file)
    const original = fs.readFileSync(file, 'utf8')
    fs.writeFileSync(file, original.replace('verified-original', 'modified-original'))
    fs.utimesSync(file, info.atime, info.mtime)
    const pruned = backup.pruneBackups({ keep: 0 })
    assert.deepEqual(pruned.deleted, [])
    assert.ok(pruned.skipped.some(row => row.name === created.name && row.status === 'corrupt'))
    assert.equal(fs.existsSync(file), true, 'a corrupt backup never justifies removal of another backup')
  } finally { t.mock.restoreAll(); releaseRoot(root) }
})

test('unknown and legacy directories survive retention untouched', async () => {
  const root = tempRoot('foreign')
  try {
    seed(root, 'x')
    const good = (await backup.createBackup({ keep: 10 })).name
    const backups = path.join(root, 'backups')
    const handMade01 = path.join(backups, 'my-own-backup')
    fs.mkdirSync(handMade01, { recursive: true })
    fs.writeFileSync(path.join(handMade01, 'state.json'), '{}')
    // A backup written by an older engine: manifest without the completion marker.
    const legacyName = '2020-01-01T00-00-00-000Z-legacy'
    const legacy = path.join(backups, legacyName)
    fs.mkdirSync(legacy, { recursive: true })
    fs.writeFileSync(path.join(legacy, 'state.json'), '{}')
    fs.writeFileSync(path.join(legacy, 'manifest.json'), JSON.stringify({ version: 1, createdAt: '2020-01-01T00:00:00.000Z', files: { 'state.json': { bytes: 2, sha256: 'x' } } }))
    const pruned = backup.pruneBackups({ keep: 0 })
    assert.deepEqual(pruned.deleted, [good])
    assert.equal(fs.existsSync(handMade01), true, 'an unmanaged directory is never deleted')
    assert.equal(fs.existsSync(legacy), true, 'an incomplete backup is never deleted')
    assert.equal(statusOf('my-own-backup'), 'unknown')
    assert.equal(statusOf(legacyName), 'incomplete')
  } finally { releaseRoot(root) }
})

test('a backup that cannot be deleted safely is reported and left in place', async () => {
  const root = tempRoot('delete-fail')
  try {
    seed(root, 'a')
    const older = (await backup.createBackup({ keep: 10 })).name
    seed(root, 'b')
    const newer = (await backup.createBackup({ keep: 10 })).name
    const nested = path.join(root, 'backups', older, 'attachments')
    fs.mkdirSync(nested, { recursive: true })
    const outside = path.join(root, 'outside')
    fs.mkdirSync(outside, { recursive: true })
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'important')
    // A junction inside the backup makes a recursive delete unsafe.
    fs.symlinkSync(outside, path.join(nested, 'link'), 'junction')
    const pruned = backup.pruneBackups({ keep: 1 })
    assert.deepEqual(pruned.deleted, [])
    assert.equal(pruned.failed.length, 1, 'the refusal is reported')
    assert.match(pruned.failed[0].error, /link/i)
    assert.equal(fs.existsSync(path.join(root, 'backups', older)), true, 'nothing was deleted')
    assert.equal(fs.existsSync(path.join(root, 'backups', newer)), true)
    assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'important', 'the link target is untouched')
  } finally { releaseRoot(root) }
})

test('one lock serializes create, restore, delete and prune', async () => {
  const root = tempRoot('lock')
  try {
    seed(root, 'lock')
    // Reentrant: a restore makes its own safety backup while holding the lock.
    const inner = await backup.withBackupLock(async () => (await backup.createBackup({ keep: 10 })).name)
    assert.ok(inner)
    const lock = path.join(root, 'backups', '.backup.lock')
    fs.writeFileSync(lock, String(process.pid))
    try {
      await assert.rejects(async () => await backup.createBackup(), /busy/i)
    } finally { fs.rmSync(lock, { force: true }) }
    let deadPid = null
    for (let candidate = 999999; candidate < 1000100 && deadPid === null; candidate += 1) {
      try { process.kill(candidate, 0) } catch (error) { if (error && error.code === 'ESRCH') deadPid = candidate }
    }
    if (deadPid !== null) {
      fs.writeFileSync(lock, String(deadPid))
      const recovered = await backup.createBackup({ keep: 10 })
      assert.ok(fs.existsSync(recovered.dir), 'a lock left by a dead process is reclaimed')
      assert.equal(fs.existsSync(lock), false, 'the lock is released')
    }
  } finally { releaseRoot(root) }
})

test('restoring the oldest of four keeps the target and its safety backup', async () => {
  const root = tempRoot('restore-oldest')
  try {
    seed(root, 'oldest')
    const target = (await backup.createBackup({ keep: 10, label: 'manual' })).name
    for (const text of ['second', 'third', 'fourth']) {
      seed(root, text)
      await backup.createBackup({ keep: 10 })
    }
    assert.equal(completeNames().length, 4)
    const result = await backup.restoreFromBackup(target, { keep: 3 })
    assert.equal(result.restored, target)
    assert.ok(result.safety, 'a safety backup was made')
    assert.equal(fs.existsSync(path.join(root, 'backups', path.basename(result.safety))), true)
    assert.equal(fs.existsSync(path.join(root, 'backups', target)), true, 'the restore target is never pruned')
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8')).marker, 'oldest', 'the backed-up text is back')
    assert.equal(completeNames().length, 4, 'target plus safety may exceed three during the restore')
    const pruned = backup.pruneBackups({ keep: 3 })
    assert.equal(pruned.kept.length, 3, 'retention is reclaimed right after the operation')
    assert.equal(pruned.pendingCleanup, 0)
  } finally { releaseRoot(root) }
})

test('a restore validates the whole inventory before it writes anything', async () => {
  const root = tempRoot('restore-guard')
  try {
    seed(root, 'backup')
    const name = (await backup.createBackup({ keep: 10 })).name
    seed(root, 'live')
    const liveBefore = fs.readFileSync(path.join(root, 'state.json'), 'utf8')
    const liveIndex = fs.readFileSync(path.join(root, 'index', 'lib-a.json'), 'utf8')
    fs.rmSync(path.join(root, 'backups', name, 'index', 'lib-a.json'))
    await assert.rejects(async () => await backup.restoreFromBackup(name, { keep: 10 }), /incomplete/i)
    assert.equal(fs.readFileSync(path.join(root, 'state.json'), 'utf8'), liveBefore, 'the live root is untouched')
    assert.equal(fs.readFileSync(path.join(root, 'index', 'lib-a.json'), 'utf8'), liveIndex)
    assert.equal(fs.existsSync(path.join(root, 'backups', name, 'state.json')), true)
  } finally { releaseRoot(root) }
})

test('a restore that fails while writing stays recoverable through its safety backup', async () => {
  const root = tempRoot('restore-fail')
  try {
    seed(root, 'backup')
    fs.mkdirSync(path.join(root, 'attachments'), { recursive: true })
    fs.writeFileSync(path.join(root, 'attachments', 'a.txt'), 'attachment')
    const name = (await backup.createBackup({ keep: 10 })).name
    seed(root, 'live')
    fs.writeFileSync(path.join(root, 'attachments', 'a.txt'), 'attachment')
    let caught = null
    try {
      await backup.restoreFromBackup(name, {
        keep: 10,
        beforeRestore: async () => {
          const safety = await backup.createBackup({ keep: 10, label: 'before-restore' })
          // Break one restore target only after a complete safety backup exists.
          fs.rmSync(path.join(root, 'attachments'), { recursive: true, force: true })
          fs.writeFileSync(path.join(root, 'attachments'), 'not a directory')
          return safety
        },
      })
    } catch (error) { caught = error }
    assert.ok(caught, 'the restore failed')
    assert.equal(caught.code, 'DSH_MEMU_BACKUP_RESTORE_FAILED')
    assert.ok(caught.safety, 'the failure names the safety backup it kept')
    assert.match(caught.message, /saved as/i)
    const safety = path.join(root, 'backups', caught.safety)
    assert.equal(fs.existsSync(path.join(safety, 'state.json')), true)
    // Recovery: repair the obstacle, then roll back with the safety backup.
    fs.rmSync(path.join(root, 'attachments'), { force: true })
    fs.mkdirSync(path.join(root, 'attachments'), { recursive: true })
    const rollback = await backup.restoreFromBackup(caught.safety, { keep: 10 })
    assert.equal(rollback.restored, caught.safety)
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8')).marker, 'live')
  } finally { releaseRoot(root) }
})

test('a restore that starts with an ordinary file at an optional tree root still saves safety first', async () => {
  for (const tree of ['attachments', 'evidence', 'prompts']) {
    const root = tempRoot('restore-file-pit-' + tree)
    try {
      seed(root, 'backup')
      fs.mkdirSync(path.join(root, tree), { recursive: true })
      fs.writeFileSync(path.join(root, tree, 'keep.txt'), tree)
      const name = (await backup.createBackup({ keep: 10 })).name
      seed(root, 'live')
      fs.rmSync(path.join(root, tree), { recursive: true, force: true })
      fs.writeFileSync(path.join(root, tree), 'not a directory')
      const vector = path.join(root, 'index', 'vector-active.json')
      fs.writeFileSync(vector, JSON.stringify({ version: 1, generation: 1, active: null }))

      const before = new Set(completeNames())
      let caught = null
      try {
        await backup.restoreFromBackup(name, { keep: 10 })
      } catch (error) { caught = error }
      assert.ok(caught, `the restore failed for ${tree}`)
      assert.equal(caught.code, 'DSH_MEMU_BACKUP_RESTORE_FAILED')
      assert.ok(caught.safety, `the default restore made its safety backup before rejecting ${tree}`)
      assert.match(caught.message, /saved as/i)
      const safety = path.join(root, 'backups', caught.safety)
      assert.equal(before.has(caught.safety), false, 'the default beforeRestore created a new backup')
      const safetyEntry = backup.scanBackups({ verify: true }).find(entry => entry.name === caught.safety)
      assert.equal(safetyEntry?.status, 'complete')
      assert.equal(safetyEntry?.label, 'before-restore')
      assert.equal(fs.existsSync(path.join(safety, 'state.json')), true)
      assert.equal(fs.existsSync(path.join(safety, 'index', 'lib-a.json')), true)
      assert.equal(fs.existsSync(vector), true, 'a refusal before live writes keeps the vector pointer active')
    } finally { releaseRoot(root) }
  }
})

test('the settings restore route keeps a safety backup before refusing an ordinary optional-tree file', async () => {
  const root = tempRoot('route-restore-optional-file')
  try {
    seed(root, 'backup')
    fs.mkdirSync(path.join(root, 'attachments'), { recursive: true })
    fs.writeFileSync(path.join(root, 'attachments', 'keep.txt'), 'attachment')
    const name = path.basename(await state.backupDatabases())
    seed(root, 'live')
    // After the backup, occupy the optional attachments tree with an ordinary file.
    fs.rmSync(path.join(root, 'attachments'), { recursive: true, force: true })
    fs.writeFileSync(path.join(root, 'attachments'), 'not a directory')

    const before = new Set(completeNames())
    let caught = null
    try {
      await settingsRoutes.restoreBackup({}, { name })
    } catch (error) { caught = error }

    assert.ok(caught, 'the real settings restore route refused the replacement')
    assert.equal(caught.code, 'DSH_MEMU_BACKUP_RESTORE_FAILED')
    assert.ok(caught.safety, 'the real entry point saved a safety backup before refusing the ordinary file')
    assert.match(caught.message, /saved as/i)
    const safety = path.join(root, 'backups', caught.safety)
    assert.equal(before.has(caught.safety), false, 'the safety backup is a fresh snapshot')
    const safetyEntry = backup.scanBackups({ verify: true }).find((entry) => entry.name === caught.safety)
    assert.equal(safetyEntry?.status, 'complete')
    assert.equal(safetyEntry?.label, 'before-restore')
    assert.equal(fs.existsSync(path.join(safety, 'state.json')), true)
    assert.equal(fs.existsSync(path.join(safety, 'index', 'lib-a.json')), true)
    const snapshotState = JSON.parse(fs.readFileSync(path.join(safety, 'state.json'), 'utf8'))
    const snapshotIndex = JSON.parse(fs.readFileSync(path.join(safety, 'index', 'lib-a.json'), 'utf8'))
    assert.equal(snapshotState.marker, 'live', 'the safety snapshot captured the live state')
    assert.equal(snapshotIndex.marker, 'live', 'the safety snapshot captured the live index')
    assert.equal(fs.readFileSync(path.join(root, 'attachments'), 'utf8'), 'not a directory', 'the ordinary file is untouched')
  } finally { releaseRoot(root) }
})

test('a restore callback that fails before live writes does not retire the vector pointer', async () => {
  const root = tempRoot('restore-before-failure')
  try {
    seed(root, 'backup')
    const name = (await backup.createBackup({ keep: 10 })).name
    seed(root, 'live')
    const vector = path.join(root, 'index', 'vector-active.json')
    fs.writeFileSync(vector, JSON.stringify({ version: 1, generation: 1, active: null }))
    await assert.rejects(
      () => backup.restoreFromBackup(name, {
        keep: 10,
        beforeRestore: async () => { throw new Error('callback refused before writes') },
      }),
      /callback refused before writes/,
    )
    assert.equal(fs.existsSync(vector), true)
  } finally { releaseRoot(root) }
})

test('a restore failure after live replacement begins still retires the vector pointer', async () => {
  const root = tempRoot('restore-partway-vector')
  try {
    seed(root, 'backup')
    fs.mkdirSync(path.join(root, 'attachments'), { recursive: true })
    fs.writeFileSync(path.join(root, 'attachments', 'a.txt'), 'backup attachment')
    const name = (await backup.createBackup({ keep: 10 })).name
    seed(root, 'live')
    fs.mkdirSync(path.join(root, 'attachments'), { recursive: true })
    fs.writeFileSync(path.join(root, 'attachments', 'a.txt'), 'live attachment')
    const vector = path.join(root, 'index', 'vector-active.json')
    fs.writeFileSync(vector, JSON.stringify({ version: 1, generation: 1, active: null }))
    let caught = null
    try {
      await backup.restoreFromBackup(name, {
        keep: 10,
        beforeRestore: async () => {
          const safety = await backup.createBackup({ keep: 10, label: 'before-restore' })
          fs.rmSync(path.join(root, 'attachments', 'a.txt'))
          fs.mkdirSync(path.join(root, 'attachments', 'a.txt'))
          return safety
        },
      })
    } catch (error) { caught = error }
    assert.equal(caught?.code, 'DSH_MEMU_BACKUP_RESTORE_FAILED')
    assert.equal(fs.existsSync(vector), false, 'a failed replacement retires the vector pointer')
    assert.ok(fs.readdirSync(path.join(root, 'index')).some(name => name.startsWith('vector-active.json.stale-')))
  } finally { releaseRoot(root) }
})

test('a backup from before the vector journal retires the stale live pointer', async () => {
  const root = tempRoot('vector')
  try {
    seed(root, 'text-only')
    const name = (await backup.createBackup({ keep: 10 })).name
    const live = path.join(root, 'index', 'vector-active.json')
    fs.writeFileSync(live, JSON.stringify({
      version: 1,
      generation: 2,
      active: {
        status: 'active',
        generation: 2,
        fingerprint: 'abcdef01',
        profile: { id: 'small' },
        databases: { global: { path: 'libraries/global.abcdef01.g2.sqlite3' }, libraries: {} },
      },
    }))
    const result = await backup.restoreFromBackup(name, { keep: 10 })
    assert.equal(result.vectorActive, 'cleared')
    assert.equal(fs.existsSync(live), false, 'the stale pointer is gone')
    assert.ok(fs.readdirSync(path.join(root, 'index')).some((file) => file.indexOf('vector-active.json.stale-') === 0), 'it was moved aside, not lost')
  } finally { releaseRoot(root) }
})

test('retention and restore refuse paths that leave the data root', async () => {
  const root = tempRoot('traversal')
  try {
    seed(root, 'tv')
    const name = (await backup.createBackup({ keep: 10 })).name
    const manifestPath = path.join(root, 'backups', name, 'manifest.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.files['../escaped.json'] = { bytes: 2, sha256: 'x' }
    fs.writeFileSync(manifestPath, JSON.stringify(manifest))
    await assert.rejects(async () => await backup.restoreFromBackup(name, { keep: 10 }), /invalid backup manifest path/)
    assert.throws(() => backup.deleteBackupEntry('..'), /invalid backup name/)
    assert.throws(() => backup.deleteBackupEntry('.staging'), /invalid backup name/)
    const outside = path.join(root, 'outside')
    fs.mkdirSync(outside, { recursive: true })
    const linkedName = '2020-01-01T00-00-00-000Z-linked'
    fs.symlinkSync(outside, path.join(root, 'backups', linkedName), 'junction')
    assert.equal(statusOf(linkedName), 'unknown', 'a link is never treated as a backup')
    const pruned = backup.pruneBackups({ keep: 0 })
    assert.deepEqual(pruned.deleted, [], 'a manifest with an escaping path is never deleted')
    assert.ok(pruned.skipped.some((item) => item.name === name), 'and it is reported instead')
    assert.equal(fs.existsSync(path.join(root, 'backups', linkedName)), true, 'the link is not followed or deleted')
    assert.equal(fs.existsSync(outside), true)
  } finally { releaseRoot(root) }
})

test('backup creation refuses a linked managed root and publishes nothing', async () => {
  const root = tempRoot('linked-create-root')
  try {
    seed(root, 'linked-create')
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-backup-attachments-'))
    fs.writeFileSync(path.join(outside, 'important.txt'), 'keep')
    fs.mkdirSync(path.join(root, 'attachments'), { recursive: true })
    fs.rmdirSync(path.join(root, 'attachments'))
    if (!linkDirectory(outside, path.join(root, 'attachments'))) {
      fs.rmSync(outside, { recursive: true, force: true })
      return
    }
    await assert.rejects(async () => await backup.createBackup({ keep: 10 }), /linked|symbolic|outside/i)
    assert.deepEqual(completeNames(), [], 'a refused source root never publishes a partial backup')
    assert.equal(fs.readFileSync(path.join(outside, 'important.txt'), 'utf8'), 'keep')
  } finally { releaseRoot(root) }
})

test('backup creation rejects a linked library database instead of silently omitting it', async () => {
  const root = tempRoot('linked-library-db')
  let linked = null
  let outside = null
  try {
    seed(root, 'linked-library-db')
    const libraries = path.join(root, 'libraries')
    fs.mkdirSync(libraries, { recursive: true })
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-backup-db-'))
    const external = path.join(outside, 'external.sqlite3')
    fs.writeFileSync(external, 'SQLite format 3\0external')
    linked = path.join(libraries, 'lib-a.sqlite3')
    if (!linkFile(external, linked)) return
    await assert.rejects(async () => await backup.createBackup({ keep: 10 }), /symbolic/i)
    assert.deepEqual(completeNames(), [], 'a refused managed file never publishes a partial backup')
    assert.equal(fs.readFileSync(external, 'latin1'), 'SQLite format 3\0external')
  } finally {
    if (linked) { try { fs.unlinkSync(linked) } catch {} }
    if (outside) fs.rmSync(outside, { recursive: true, force: true })
    releaseRoot(root)
  }
})

test('backup creation refuses a redirected backups root before writing into it', async () => {
  const root = tempRoot('linked-backups-create')
  try {
    seed(root, 'linked-backups')
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-backups-outside-'))
    if (!linkDirectory(outside, path.join(root, 'backups'))) {
      fs.rmSync(outside, { recursive: true, force: true })
      return
    }
    await assert.rejects(async () => await backup.createBackup({ keep: 10 }), /redirected path/i)
    assert.deepEqual(fs.readdirSync(outside), [], 'no staging or published backup is written outside the data root')
  } finally { releaseRoot(root) }
})

test('restore validates linked live parents before making a safety backup or writing', async () => {
  const root = tempRoot('linked-restore-target')
  try {
    seed(root, 'linked-restore')
    fs.mkdirSync(path.join(root, 'attachments'), { recursive: true })
    fs.writeFileSync(path.join(root, 'attachments', 'a.txt'), 'backup attachment')
    const name = (await backup.createBackup({ keep: 10 })).name
    const realAttachments = path.join(root, 'attachments-real')
    fs.renameSync(path.join(root, 'attachments'), realAttachments)
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-restore-attachments-'))
    fs.writeFileSync(path.join(outside, 'a.txt'), 'external attachment')
    if (!linkDirectory(outside, path.join(root, 'attachments'))) {
      fs.rmSync(outside, { recursive: true, force: true })
      return
    }
    const stateBefore = fs.readFileSync(path.join(root, 'state.json'), 'utf8')
    await assert.rejects(async () => await backup.restoreFromBackup(name, { keep: 10 }), /linked|symbolic|outside/i)
    assert.equal(fs.readFileSync(path.join(root, 'state.json'), 'utf8'), stateBefore, 'no live file was replaced')
    assert.equal(fs.readFileSync(path.join(outside, 'a.txt'), 'utf8'), 'external attachment', 'the junction target is untouched')
    assert.deepEqual(completeNames(), [name], 'no safety backup is created after the preflight refusal')
  } finally { releaseRoot(root) }
})

test('restore preflights managed roots even when the backup has no files below them', async () => {
  const root = tempRoot('linked-restore-root')
  try {
    seed(root, 'linked-evidence')
    const name = (await backup.createBackup({ keep: 10 })).name
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-evidence-outside-'))
    fs.mkdirSync(path.join(outside, 'lib-a'), { recursive: true })
    fs.writeFileSync(path.join(outside, 'lib-a', '2026-01.jsonl'), 'external evidence')
    if (!linkDirectory(outside, path.join(root, 'evidence'))) {
      fs.rmSync(outside, { recursive: true, force: true })
      return
    }
    await assert.rejects(async () => await backup.restoreFromBackup(name, { keep: 10 }), /evidence directory|linked|outside/i)
    assert.equal(fs.readFileSync(path.join(outside, 'lib-a', '2026-01.jsonl'), 'utf8'), 'external evidence')
  } finally { releaseRoot(root) }
})

test('restore rejects a linked library directory nested below a managed root', async () => {
  const root = tempRoot('linked-nested-evidence')
  try {
    seed(root, 'nested-evidence')
    const name = (await backup.createBackup({ keep: 10 })).name
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-nested-evidence-'))
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'external')
    fs.mkdirSync(path.join(root, 'evidence'), { recursive: true })
    if (!linkDirectory(outside, path.join(root, 'evidence', 'lib-a'))) {
      fs.rmSync(outside, { recursive: true, force: true })
      return
    }
    const vector = path.join(root, 'index', 'vector-active.json')
    fs.writeFileSync(vector, JSON.stringify({ version: 1, generation: 1, active: null }))
    let callbackRan = false
    await assert.rejects(
      () => backup.restoreFromBackup(name, {
        keep: 10,
        beforeRestore: async () => {
          callbackRan = true
          return await backup.createBackup({ keep: 10, label: 'before-restore' })
        },
      }),
      /evidence|linked|symbolic|outside/i,
    )
    assert.equal(callbackRan, false, 'the nested link is rejected before the restore callback')
    assert.equal(fs.existsSync(vector), true, 'the rejected restore leaves the vector pointer active')
    assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'external')
    assert.deepEqual(completeNames(), [name], 'the nested link is rejected before a safety backup is made')
  } finally { releaseRoot(root) }
})

test('the state API keeps its shape and reports the retention policy', async () => {
  const root = tempRoot('api')
  try {
    const binding = state.ensureSession('api-session', { cwd: path.join(root, 'proj') })
    state.updatePrivateIndex(binding.libraryId, (index) => {
      index.entries['mem-api'] = { id: 'mem-api', content: '接口', layer: 'long_term', status: 'active' }
    })
    const dir = await state.backupDatabases()
    assert.equal(typeof dir, 'string')
    assert.ok(fs.existsSync(path.join(dir, 'manifest.json')))
    for (let round = 0; round < 4; round += 1) await state.backupDatabases()
    const listed = state.listBackups()
    assert.ok(Array.isArray(listed))
    assert.ok(listed.length >= 1)
    assert.ok(listed.filter((item) => item.status === 'complete').length <= 3, 'at most three complete backups')
    for (const item of listed) {
      assert.equal(typeof item.name, 'string')
      assert.equal(typeof item.dir, 'string')
      assert.ok(item.createdAt)
      assert.equal(typeof item.files, 'number')
      assert.equal(typeof item.bytes, 'number')
      assert.equal(typeof item.hasManifest, 'boolean')
    }
    const report = state.lastBackupReportView()
    assert.equal(report.action, 'create')
    assert.match(report.notice, /at most 3/)
    const oldest = listed[listed.length - 1]
    const restored = await state.restoreBackup(oldest.name)
    assert.equal(restored.restored, oldest.name)
    assert.ok(restored.safety)
    assert.ok(state.loadPrivateIndex(binding.libraryId).entries['mem-api'], 'the restored library is readable')
  } finally { releaseRoot(root) }
})

test('the backup manifest carries identity, never a credential', async () => {
  const root = tempRoot('secrets')
  try {
    seed(root, 'secret')
    fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify({
      version: 1,
      settings: { apiKey: 'sk-abcdef0123456789abcdef', endpoint: 'https://user:pw@example.invalid/v1' },
    }))
    const name = (await backup.createBackup({ keep: 10 })).name
    const manifestText = fs.readFileSync(path.join(root, 'backups', name, 'manifest.json'), 'utf8')
    assert.equal(manifestText.indexOf('sk-abcdef0123456789abcdef'), -1, 'no key in the manifest')
    assert.equal(manifestText.indexOf('user:pw'), -1, 'no credential in a URL')
    const manifest = JSON.parse(manifestText)
    assert.equal(manifest.complete, true)
    assert.equal(typeof manifest.uniqueId, 'string')
    assert.ok(manifest.files['state.json'].sha256, 'the state file itself is still backed up')
  } finally { releaseRoot(root) }
})
// ---------------------------------------------------------------------------
// Live SQLite snapshotting (rule 2, builtin node:sqlite online backup API).
// ---------------------------------------------------------------------------
import sqlite from 'node:sqlite'

function sqliteFile(extra = '') {
  return Buffer.concat([Buffer.from('SQLite format 3', 'latin1'), Buffer.from([0]), Buffer.from(extra || 'x', 'latin1')])
}

function seedDatabase(root, rel, bytes) {
  const full = path.join(root, rel.split('/').join(path.sep))
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, bytes)
  return full
}

function stagedFiles(root) {
  return fs.readdirSync(path.join(root, 'backups', '.staging'))
}

function fakeSnapshot(behavior = 'ok') {
  return async (_from, to) => {
    if (behavior === 'ok') {
      fs.writeFileSync(to, Buffer.concat([sqliteFile(), Buffer.from('NATIVE-SNAPSHOT', 'latin1')]))
      return { ok: true, mode: 'sqlite-backup-api', engine: 'builtin-sqlite-fts5', via: 'node:sqlite', sqlite: 'builtin', quickCheck: 'ok' }
    }
    if (behavior === 'io-error') return { ok: false, error: 'disk I/O error' }
    if (behavior === 'bad-check') {
      fs.writeFileSync(to, sqliteFile())
      return { ok: true, quickCheck: 'database disk image is malformed' }
    }
    if (behavior === 'no-header') {
      fs.writeFileSync(to, 'not a database')
      return { ok: true, quickCheck: 'ok' }
    }
    throw new Error('snapshot crashed')
  }
}

test('a non-empty database is snapshotted via sqlite backup API, never copied', async () => {
  const root = tempRoot('native-snapshot')
  try {
    seed(root, 'live')
    const live = seedDatabase(root, 'libraries/lib-a.sqlite3', sqliteFile('LIVE-BYTES-ONLY'))
    seedDatabase(root, 'libraries/lib-a.sqlite3-wal', Buffer.alloc(64, 7))
    const created = await backup.createBackup({ keep: 10, sqliteSnapshot: fakeSnapshot('ok') })
    const copy = fs.readFileSync(path.join(created.dir, 'libraries', 'lib-a.sqlite3'))
    assert.equal(copy.toString('latin1').includes('NATIVE-SNAPSHOT'), true)
    assert.equal(copy.toString('latin1').includes('LIVE-BYTES-ONLY'), false)
    assert.equal(fs.existsSync(path.join(created.dir, 'libraries', 'lib-a.sqlite3-wal')), false)
    assert.equal(fs.readFileSync(live, 'latin1').includes('LIVE-BYTES-ONLY'), true)
    const manifest = JSON.parse(fs.readFileSync(path.join(created.dir, 'manifest.json'), 'utf8'))
    const snapshot = manifest.snapshot.databases.find((item) => item.file === 'libraries/lib-a.sqlite3')
    assert.equal(snapshot.mode, 'sqlite-backup-api')
    assert.equal(snapshot.quickCheck, 'ok')
    assert.equal(snapshot.engine, 'builtin-sqlite-fts5')
  } finally { releaseRoot(root) }
})

test('a failed sqlite snapshot fails the whole backup and publishes nothing', async () => {
  for (const [behavior, expected] of [
    ['io-error', /disk I\/O error/],
    ['bad-check', /quick_check/],
    ['no-header', /no SQLite database header/],
  ]) {
    const root = tempRoot('snapshot-' + behavior)
    try {
      seed(root, behavior)
      seedDatabase(root, 'libraries/lib-a.sqlite3', sqliteFile('LIVE-BYTES'))
      let caught = null
      try { await backup.createBackup({ keep: 10, sqliteSnapshot: fakeSnapshot(behavior) }) } catch (error) { caught = error }
      assert.ok(caught, behavior + ': the backup refused')
      assert.equal(caught.code, 'DSH_MEMU_BACKUP_SNAPSHOT_FAILED')
      assert.match(caught.message, expected)
      assert.equal(backup.scanBackups().length, 0)
      assert.deepEqual(stagedFiles(root), [])
    } finally { releaseRoot(root) }
  }
})

test('a zero-byte placeholder is copied directly', async () => {
  const root = tempRoot('placeholder')
  try {
    seed(root, 'empty')
    seedDatabase(root, 'global.sqlite3', Buffer.alloc(0))
    const created = await backup.createBackup({ keep: 10 })
    const manifest = JSON.parse(fs.readFileSync(path.join(created.dir, 'manifest.json'), 'utf8'))
    const snapshot = manifest.snapshot.databases.find((item) => item.file === 'global.sqlite3')
    assert.equal(snapshot.mode, 'empty-placeholder')
    assert.equal(snapshot.quickCheck, 'empty')
    assert.equal(fs.statSync(path.join(created.dir, 'global.sqlite3')).size, 0)
  } finally { releaseRoot(root) }
})

test('a non-empty file that is not SQLite is refused instead of copied', async () => {
  const root = tempRoot('not-sqlite')
  try {
    seed(root, 'junk')
    seedDatabase(root, 'global.sqlite3', Buffer.alloc(4096, 65))
    let caught = null
    try { await backup.createBackup({ keep: 10 }) } catch (error) { caught = error }
    assert.ok(caught)
    assert.equal(caught.code, 'DSH_MEMU_BACKUP_NOT_SQLITE')
    assert.equal(backup.scanBackups().length, 0)
  } finally { releaseRoot(root) }
})

test('force-unavailable sqlite refuses rather than copies live bytes', async () => {
  const root = tempRoot('no-sqlite-switch')
  try {
    seed(root, 'live')
    seedDatabase(root, 'libraries/lib-a.sqlite3', sqliteFile('LIVE-BYTES'))
    process.env.DSH_MEMU_BACKUP_NO_SQLITE = '1'
    let caught = null
    try { await backup.createBackup({ keep: 10 }) } catch (error) { caught = error }
    assert.ok(caught)
    assert.equal(caught.code, 'DSH_MEMU_BACKUP_ENGINE_REQUIRED')
    assert.equal(backup.scanBackups().length, 0)
  } finally { releaseRoot(root) }
})

test('a refused backup is visible through the state API, not swallowed', async () => {
  const root = tempRoot('refusal-report')
  try {
    seed(root, 'live')
    seedDatabase(root, 'libraries/lib-a.sqlite3', sqliteFile('LIVE-BYTES'))
    process.env.DSH_MEMU_BACKUP_NO_SQLITE = '1'
    await assert.rejects(async () => await state.backupDatabases(), /node:sqlite/i)
    const report = state.lastBackupReportView()
    assert.equal(report.action, 'create')
    assert.equal(report.status, 'failed')
    assert.equal(report.code, 'DSH_MEMU_BACKUP_ENGINE_REQUIRED')
    assert.equal(report.dir, null)
  } finally { releaseRoot(root) }
})

test('builtin node:sqlite online backup folds a real live WAL into the snapshot', async () => {
  const root = tempRoot('real-wal')
  try {
    seed(root, 'real')
    const dbPath = seedDatabase(root, 'libraries/lib-real.sqlite3', '')
    const live = new sqlite.DatabaseSync(dbPath)
    live.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t(v) VALUES ('a'), ('b'), ('c');")
    try {
      const created = await backup.createBackup({ keep: 10 })
      const manifest = JSON.parse(fs.readFileSync(path.join(created.dir, 'manifest.json'), 'utf8'))
      const snapshot = manifest.snapshot.databases.find((item) => item.file === 'libraries/lib-real.sqlite3')
      assert.equal(snapshot.mode, 'sqlite-backup-api')
      assert.equal(snapshot.quickCheck, 'ok')
      assert.equal(snapshot.engine, 'builtin-sqlite-fts5')
      assert.equal(fs.existsSync(path.join(created.dir, 'libraries', 'lib-real.sqlite3-wal')), false)
      const verify = new sqlite.DatabaseSync(path.join(created.dir, 'libraries', 'lib-real.sqlite3'), { readOnly: true })
      try {
        assert.equal(verify.prepare('PRAGMA quick_check').get().quick_check, 'ok')
        assert.equal(Number(verify.prepare('SELECT count(*) AS n FROM t').get().n), 3)
      } finally { verify.close() }
    } finally { live.close() }
  } finally { releaseRoot(root) }
})

test('lib/backup.js cannot reach a Python interpreter or a copy fallback', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'lib', 'backup.js'), 'utf8')
  assert.equal(src.includes('DSH_MEMU_PYTHON'), false)
  assert.equal(src.includes('child_process'), false)
  assert.equal(src.includes('pythonCandidates'), false)
  assert.equal(src.includes('COPY_ATTEMPTS'), false)
  assert.equal(src.includes('guarded-copy'), false)
  assert.equal(src.includes('signatureOf'), false)
})
