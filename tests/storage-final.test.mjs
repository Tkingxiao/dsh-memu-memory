import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createBackupStore,
  createLibraryFileStore,
  createPolicyStore,
  detectDomain,
  messageChannelOf,
  normalizeCwd,
} from '../lib/storage/index.js'

function fakeFileSystem({ files = [], directories = [] } = {}) {
  const existingFiles = new Set(files)
  const existingDirectories = new Set(directories)
  const removals = []
  const realpathSync = target => path.resolve(target)
  realpathSync.native = realpathSync
  return {
    removals,
    existsSync(target) {
      return existingFiles.has(target) || existingDirectories.has(target)
    },
    lstatSync(target) {
      const absolute = path.resolve(target)
      if (existingDirectories.has(absolute)) {
        return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }
      }
      if (existingFiles.has(absolute)) {
        return { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false }
      }
      throw Object.assign(new Error(`missing path: ${absolute}`), { code: 'ENOENT' })
    },
    readdirSync(directory) {
      if (!existingDirectories.has(directory)) {
        throw Object.assign(new Error(`missing directory: ${directory}`), { code: 'ENOENT' })
      }
      return [...existingFiles]
        .filter((file) => path.dirname(file) === directory)
        .map((file) => path.basename(file))
    },
    realpathSync,
    rmSync(target, options) {
      removals.push({ target, options })
      if (options?.recursive && existingDirectories.has(target)) {
        const prefix = target + path.sep
        for (const file of [...existingFiles]) if (file.startsWith(prefix)) existingFiles.delete(file)
      }
      existingFiles.delete(target)
      existingDirectories.delete(target)
    },
  }
}

function createBackupFixture(overrides = {}) {
  const events = []
  const report = { name: 'backup-one', dir: '/backups/backup-one', files: 3, bytes: 12, status: 'complete' }
  const checkpointMaintenance = () => {}
  const dependencies = {
    createBackup: async (options) => {
      events.push(['createBackup', options])
      return report
    },
    restoreFromBackup: async (name, options) => {
      events.push(['restoreFromBackup', name, options])
      return { name, restored: true }
    },
    listBackupEntries: () => {
      events.push(['listBackupEntries'])
      return [{ name: 'backup-one' }]
    },
    deleteBackupEntry: (name) => {
      events.push(['deleteBackupEntry', name])
      return { deleted: name, status: 'complete' }
    },
    flushState: () => events.push(['flushState']),
    flushIndexObservations: () => events.push(['flushIndexObservations']),
    clearCaches: () => events.push(['clearCaches']),
    observationBuffer: {
      pause: () => events.push(['pause']),
      resume: () => events.push(['resume']),
    },
    stamp: () => '2026-12-24T12:00:00.000Z',
    loadCheckpointMaintenance: async () => {
      events.push(['loadCheckpointMaintenance'])
      return checkpointMaintenance
    },
    ...overrides,
  }
  return {
    store: createBackupStore(dependencies),
    events,
    dependencies,
    checkpointMaintenance,
    report,
  }
}

test('library file store removes sqlite generations, index companions, attachments and evidence in order', () => {
  const root = path.join(os.tmpdir(), 'dsh-memu-memory-storage-final-order')
  const data = path.join(root, 'home')
  const libraries = path.join(data, 'libraries')
  const index = path.join(data, 'index')
  const id = 'lib_order'
  const activeVectorDb = path.join(libraries, 'active.a1b2c3d4.g1.sqlite3')
  const legacyVectorDb = path.join(libraries, `${id}.sqlite3`)
  const generation = path.join(libraries, `${id}.a1b2c3d4.g2.sqlite3`)
  const indexFiles = [
    'json',
    'social.json',
    'entities.json',
    'media.json',
    'stats.json',
    'link-suppression.json',
    'anchor-candidates.json',
    'anchor-reviews.json',
    'deleted.json',
    'imports.json',
  ].map((suffix) => path.join(index, `${id}.${suffix}`))
  const attachments = path.join(data, 'attachments', id)
  const evidence = path.join(data, 'evidence', id)
  const fileSystem = fakeFileSystem({
    files: [
      activeVectorDb,
      `${activeVectorDb}-wal`,
      `${activeVectorDb}-shm`,
      legacyVectorDb,
      `${legacyVectorDb}-wal`,
      `${legacyVectorDb}-shm`,
      generation,
      ...indexFiles,
    ],
    directories: [libraries, attachments, evidence],
  })
  const store = createLibraryFileStore({
    dataDir: () => data,
    librariesDir: () => libraries,
    indexDir: () => index,
    fileSystem,
  })

  const removed = store.removeLibraryFiles(id, { activeVectorDb })
  const expectedRemoved = [
    activeVectorDb,
    `${activeVectorDb}-wal`,
    `${activeVectorDb}-shm`,
    legacyVectorDb,
    `${legacyVectorDb}-wal`,
    `${legacyVectorDb}-shm`,
    generation,
    ...indexFiles,
    evidence,
  ]
  assert.deepEqual(removed, expectedRemoved)
  assert.deepEqual(
    fileSystem.removals.map(({ target }) => target),
    [...expectedRemoved.slice(0, -1), attachments, evidence],
  )
  assert.deepEqual(fileSystem.removals.find(({ target }) => target === attachments).options, { recursive: true, force: true })
  assert.deepEqual(fileSystem.removals.find(({ target }) => target === evidence).options, { recursive: true, force: true })
  assert.ok(fileSystem.removals
    .filter(({ target }) => target !== attachments && target !== evidence)
    .every(({ options }) => options.force === true && options.recursive === undefined))
})

test('library file store deletes real files while attachments stay out of the removed list', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-storage-final-real-'))
  try {
    const data = path.join(root, 'home')
    const libraries = path.join(data, 'libraries')
    const index = path.join(data, 'index')
    const id = 'lib_real'
    const activeVectorDb = path.join(libraries, 'active.a1b2c3d4.g1.sqlite3')
    const legacyVectorDb = path.join(libraries, `${id}.sqlite3`)
    fs.mkdirSync(libraries, { recursive: true })
    fs.mkdirSync(index, { recursive: true })
    for (const file of [
      activeVectorDb,
      legacyVectorDb,
      `${legacyVectorDb}-wal`,
      `${legacyVectorDb}-shm`,
      path.join(libraries, `${id}.a1b2c3d4.g2.sqlite3`),
      path.join(index, `${id}.social.json`),
      path.join(index, `${id}.deleted.json`),
      path.join(index, `${id}.imports.json`),
    ]) fs.writeFileSync(file, 'x')
    const attachments = path.join(data, 'attachments', id)
    const evidence = path.join(data, 'evidence', id)
    fs.mkdirSync(attachments, { recursive: true })
    fs.mkdirSync(evidence, { recursive: true })
    fs.writeFileSync(path.join(attachments, 'blob.bin'), 'x')
    fs.writeFileSync(path.join(evidence, 'record.json'), 'x')

    const store = createLibraryFileStore({
      dataDir: () => data,
      librariesDir: () => libraries,
      indexDir: () => index,
    })
    const removed = store.removeLibraryFiles(id, { activeVectorDb })

    assert.equal(fs.existsSync(activeVectorDb), false)
    assert.equal(fs.existsSync(legacyVectorDb), false)
    assert.equal(fs.existsSync(`${legacyVectorDb}-wal`), false)
    assert.equal(fs.existsSync(path.join(index, `${id}.social.json`)), false)
    assert.equal(fs.existsSync(path.join(index, `${id}.deleted.json`)), false)
    assert.equal(fs.existsSync(path.join(index, `${id}.imports.json`)), false)
    assert.equal(fs.existsSync(attachments), false)
    assert.equal(fs.existsSync(evidence), false)
    assert.equal(removed.includes(attachments), false)
    assert.equal(removed.includes(evidence), true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('library file store refuses ids that escape the attachment root before touching evidence', () => {
  const data = path.join(os.tmpdir(), 'dsh-memu-memory-storage-final-escape')
  const libraries = path.join(data, 'libraries')
  const index = path.join(data, 'index')
  const fileSystem = fakeFileSystem()
  const store = createLibraryFileStore({
    dataDir: () => data,
    librariesDir: () => libraries,
    indexDir: () => index,
    fileSystem,
  })
  assert.throws(() => store.removeLibraryFiles('../escaped'), /invalid library id/)
  assert.deepEqual(fileSystem.removals, [])
})

test('library file store rejects an active vector database outside its managed sqlite roots', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-active-root-'))
  try {
    const data = path.join(root, 'home')
    const libraries = path.join(data, 'libraries')
    const index = path.join(data, 'index')
    const outside = path.join(root, 'outside')
    const activeVectorDb = path.join(outside, 'active.sqlite3')
    fs.mkdirSync(libraries, { recursive: true })
    fs.mkdirSync(index, { recursive: true })
    fs.mkdirSync(outside, { recursive: true })
    fs.writeFileSync(activeVectorDb, 'keep')
    fs.writeFileSync(path.join(libraries, 'lib_safe.sqlite3'), 'x')
    const store = createLibraryFileStore({
      dataDir: () => data,
      librariesDir: () => libraries,
      indexDir: () => index,
    })

    assert.throws(() => store.removeLibraryFiles('lib_safe', { activeVectorDb }), /active vector database is outside/)
    assert.equal(fs.existsSync(activeVectorDb), true)
    assert.equal(fs.existsSync(path.join(libraries, 'lib_safe.sqlite3')), true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('library file store rejects redirected managed roots without touching their targets', (t) => {
  for (const managedName of ['attachments', 'evidence', 'index', 'libraries']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-memu-memory-${managedName}-link-`))
    const data = path.join(root, 'home')
    const outside = path.join(root, 'outside')
    const id = 'lib_victim'
    try {
      for (const directory of ['libraries', 'index']) {
        if (directory !== managedName) fs.mkdirSync(path.join(data, directory), { recursive: true })
      }
      fs.mkdirSync(path.join(outside, id), { recursive: true })
      fs.writeFileSync(path.join(outside, id, 'important.txt'), 'keep')
      try {
        fs.symlinkSync(outside, path.join(data, managedName), process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        t.skip('directory links are unavailable on this platform')
        return
      }
      const store = createLibraryFileStore({
        dataDir: () => data,
        librariesDir: () => path.join(data, 'libraries'),
        indexDir: () => path.join(data, 'index'),
      })
      assert.throws(() => store.removeLibraryFiles(id), /linked or resolves outside/)
      assert.equal(fs.existsSync(path.join(outside, id, 'important.txt')), true)
    } finally {
      try { fs.unlinkSync(path.join(data, managedName)) } catch {}
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
})

test('library file cleanup matches exact managed names instead of library-id prefixes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-memory-prefix-'))
  try {
    const data = path.join(root, 'home')
    const libraries = path.join(data, 'libraries')
    const index = path.join(data, 'index')
    fs.mkdirSync(libraries, { recursive: true })
    fs.mkdirSync(index, { recursive: true })
    const own = [
      path.join(libraries, 'lib.sqlite3'),
      path.join(libraries, 'lib.a1b2c3d4.g2.sqlite3'),
      path.join(index, 'lib.social.json'),
    ]
    const other = [
      path.join(libraries, 'lib.other.sqlite3'),
      path.join(libraries, 'lib.other.a1b2c3d4.g3.sqlite3'),
      path.join(index, 'lib.other.social.json'),
    ]
    for (const file of [...own, ...other]) fs.writeFileSync(file, 'x')
    const store = createLibraryFileStore({
      dataDir: () => data,
      librariesDir: () => libraries,
      indexDir: () => index,
    })
    store.removeLibraryFiles('lib')
    assert.ok(own.every(file => !fs.existsSync(file)))
    assert.ok(other.every(file => fs.existsSync(file)))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('backup store records create outcomes and returns defensive report copies', async () => {
  const { store, events, dependencies, checkpointMaintenance, report } = createBackupFixture()
  const directory = await store.backupDatabases({ label: 'manual' })

  assert.equal(directory, report.dir)
  assert.deepEqual(events.map(([name]) => name), ['loadCheckpointMaintenance', 'createBackup'])
  assert.equal(events[1][1].label, 'manual')
  assert.equal(events[1][1].flushState, dependencies.flushState)
  assert.equal(events[1][1].checkpointMaintenance, checkpointMaintenance)
  assert.deepEqual(store.lastBackupReportView(), {
    at: '2026-12-24T12:00:00.000Z',
    action: 'create',
    ...report,
  })
  const view = store.lastBackupReportView()
  view.files = 999
  assert.equal(store.lastBackupReportView().files, 3)
  assert.deepEqual(store.listBackups(), [{ name: 'backup-one' }])
})

test('backup store records failed creates and keeps the original error', async () => {
  const failure = Object.assign(new Error('snapshot refused'), { code: 'DSH_MEMU_BACKUP_BUSY' })
  const { store } = createBackupFixture({
    createBackup: async () => { throw failure },
  })
  await assert.rejects(() => store.backupDatabases(), (error) => error === failure)
  assert.deepEqual(store.lastBackupReportView(), {
    at: '2026-12-24T12:00:00.000Z',
    action: 'create',
    status: 'failed',
    code: 'DSH_MEMU_BACKUP_BUSY',
    error: 'snapshot refused',
    name: null,
    dir: null,
    files: 0,
    bytes: 0,
    snapshots: [],
    pruned: [],
    pruneFailed: [],
    pendingCleanup: 0,
    notice: null,
  })
})

test('backup store delegates deletion and reports the deleted name', () => {
  const { store } = createBackupFixture()
  assert.deepEqual(store.deleteBackup('backup-one'), { deleted: 'backup-one', status: 'complete' })
  assert.deepEqual(store.lastBackupReportView(), {
    at: '2026-12-24T12:00:00.000Z',
    action: 'delete',
    deleted: 'backup-one',
    status: 'complete',
  })
})

test('backup store flushes, pauses, restores and resumes in the original order', async () => {
  const beforeRestore = () => {}
  const { store, events, dependencies } = createBackupFixture()
  const result = await store.restoreBackup('backup-one', { beforeRestore, keep: 5 })

  assert.deepEqual(result, { name: 'backup-one', restored: true })
  assert.deepEqual(events.map(([name]) => name), ['flushIndexObservations', 'pause', 'restoreFromBackup', 'resume'])
  const options = events[2][2]
  assert.equal(options.beforeRestore, beforeRestore)
  assert.equal(options.flushState, dependencies.flushState)
  assert.equal(options.clearCaches, dependencies.clearCaches)
  assert.equal(options.keep, 5)
  assert.deepEqual(store.lastBackupReportView(), {
    at: '2026-12-24T12:00:00.000Z',
    action: 'restore',
    name: 'backup-one',
    restored: true,
  })
})

test('backup store swallows flush errors and resumes observations when restore fails', async () => {
  const failure = new Error('restore failed')
  const events = []
  const store = createBackupStore({
    createBackup: async () => ({ dir: '/backups/unused' }),
    restoreFromBackup: async () => {
      events.push('restore')
      throw failure
    },
    listBackupEntries: () => [],
    deleteBackupEntry: () => ({ deleted: 'none', status: 'missing' }),
    flushState: () => {},
    clearCaches: () => {},
    flushIndexObservations: () => {
      events.push('flush')
      throw new Error('flush failed')
    },
    observationBuffer: {
      pause: () => events.push('pause'),
      resume: () => events.push('resume'),
    },
    stamp: () => '2026-12-24T12:00:00.000Z',
    loadCheckpointMaintenance: async () => () => {},
  })

  await assert.rejects(() => store.restoreBackup('broken'), (error) => error === failure)
  assert.deepEqual(events, ['flush', 'pause', 'restore', 'resume'])
  assert.equal(store.lastBackupReportView(), null)
})

test('policy helpers preserve channel, domain and effective-scope semantics', () => {
  assert.equal(messageChannelOf({ kind: 'user', channel: 'QQ' }), 'qq')
  assert.equal(messageChannelOf({ kind: 'channel-qq' }), 'qq')
  assert.equal(messageChannelOf({ kind: 'plugin:other', channel: 'qq' }), null)
  assert.equal(messageChannelOf({ kind: 'tool', channel: 'qq' }), null)
  assert.equal(messageChannelOf({ kind: 'user', channel: 'bad\nchannel' }), null)
  assert.equal(messageChannelOf({ kind: 'user', channel: {} }), null)
  assert.equal(detectDomain({ cwd: '/workspace/project' }), 'coding')
  assert.equal(detectDomain({ agentPreset: 'persona-alice', cwd: '/workspace/project' }), 'rp')
  assert.equal(detectDomain({ cwd: '/workspace/project', messageChannel: 'qq' }), 'general')
  assert.equal(detectDomain({}), 'general')

  const scopeKey = normalizeCwd('/work/scope')
  let current = {
    libraries: {},
    sessions: {},
    workspacePolicies: { [scopeKey]: { useLibrary: false, useGlobal: true } },
  }
  const store = createPolicyStore({
    loadState: () => current,
    updateState(fn) {
      current = fn(structuredClone(current))
      return current
    },
    stamp: () => '2026-12-24T12:00:00.000Z',
  })

  assert.deepEqual(store.effectiveScope({ scopeKey, useLibrary: true, useGlobal: false }), {
    folder: { scopeKey, useLibrary: false, useGlobal: true },
    useLibrary: false,
    useGlobal: false,
    libraryBlocked: true,
    globalBlocked: false,
    enabled: false,
  })
  assert.deepEqual(store.effectiveScope({
    memoryIntegration: { connectionId: 'c1', consumerId: 'owner', ownerId: 'owner' },
    useLibrary: true,
  }), {
    folder: { useLibrary: true, useGlobal: false },
    useLibrary: false,
    useGlobal: false,
    libraryBlocked: true,
    globalBlocked: true,
    enabled: false,
  })
  const explicit = store.effectiveScope(
    { useLibrary: true, useGlobal: true },
    { useLibrary: true, useGlobal: false },
  )
  assert.equal(explicit.useLibrary, true)
  assert.equal(explicit.useGlobal, false)
  assert.equal(explicit.globalBlocked, true)
  assert.equal(explicit.enabled, true)
  assert.deepEqual(store.effectiveScope(), {
    folder: { useLibrary: true, useGlobal: true },
    useLibrary: true,
    useGlobal: true,
    libraryBlocked: false,
    globalBlocked: false,
    enabled: true,
  })
})

test('storage final modules require their dependencies and never import lib/state.js', () => {
  assert.throws(() => createLibraryFileStore(), /requires dataDir/)
  assert.throws(() => createBackupStore(), /requires createBackup/)
  const storageDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'storage')
  for (const name of ['library-files.js', 'backup-store.js', 'policy-store.js']) {
    const source = fs.readFileSync(path.join(storageDirectory, name), 'utf8')
    assert.equal(source.includes('../state.js'), false, `${name} must not import lib/state.js`)
  }
})
