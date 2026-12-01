import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-settlement-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
const state = await import('../lib/state.js')
const ledger = await import('../lib/maintenance-ledger.js')
const backup = await import('../lib/backup.js')
const paths = await import('../lib/paths.js')
const DAY = 86_400_000
const NOW = Date.parse('2026-11-30T00:00:00Z')
const OLD = NOW - 200 * DAY
const row = (extra = {}) => ({ libraryId: 'lib-fixture', memoryId: 'mem-fixture', reason: 'validity-ended', entryRevision: 'r1', ...extra })
const key = ledger.maintenanceKey('lib-fixture', 'mem-fixture', 'validity-ended')
const item = () => ledger.loadMaintenanceLedger().items[key]
const prune = (extra = {}) => ledger.pruneSettledMaintenanceItems({ now: NOW, olderThanDays: 180, dryRun: true, ...extra })

test.after(() => { try { state.flushState() } catch {}; fs.rmSync(home, { recursive: true, force: true }) })
test.beforeEach(() => ledger.mutateMaintenanceLedger(data => { data.items = {}; data.libraries = {} }))

test('a newly settled old candidate starts retention at settlement, not creation', () => {
  ledger.syncMaintenanceCandidates([row()], { now: OLD, scannedLibraries: ['lib-fixture'] })
  ledger.syncMaintenanceCandidates([], { now: NOW, scannedLibraries: ['lib-fixture'] })
  assert.equal(item().createdAt, new Date(OLD).toISOString())
  assert.equal(item().settledAt, new Date(NOW).toISOString())
  assert.deepEqual(prune().candidates, [])
  ledger.syncMaintenanceCandidates([], { now: NOW + DAY, scannedLibraries: ['lib-fixture'] })
  assert.equal(item().settledAt, new Date(NOW).toISOString(), 'rescans do not extend an established settlement clock')
})

test('a settled candidate clears its date when reopened and gets a fresh settlement date', () => {
  ledger.syncMaintenanceCandidates([row()], { now: OLD, scannedLibraries: ['lib-fixture'] })
  ledger.patchMaintenanceItem(key, null, { state: 'settled', lastReviewedAt: new Date(OLD).toISOString() })
  assert.equal(prune().candidates.length, 1)
  ledger.syncMaintenanceCandidates([row({ entryRevision: 'r2' })], { now: NOW - DAY, scannedLibraries: ['lib-fixture'] })
  assert.equal(item().state, 'pending')
  assert.equal(item().settledAt, undefined)
  const claimed = ledger.claimMaintenanceItem(key, { now: NOW, entryRevision: 'r2' })
  ledger.patchMaintenanceItem(key, claimed.lease.jobId, { state: 'settled', lease: null }, { now: NOW })
  assert.equal(item().settledAt, new Date(NOW).toISOString())
  assert.deepEqual(prune().candidates, [])
})

test('legacy settled rows without a valid settlement timestamp fail safe, even after rescans', () => {
  ledger.syncMaintenanceCandidates([row()], { now: OLD, scannedLibraries: ['lib-fixture'] })
  ledger.mutateMaintenanceLedger(data => { data.items[key].state = 'settled'; delete data.items[key].settledAt })
  ledger.syncMaintenanceCandidates([], { now: NOW, scannedLibraries: ['lib-fixture'] })
  assert.equal(item().settledAt, undefined)
  assert.deepEqual(prune().candidates, [])
  for (const bad of ['2026', '2026-02-30T00:00:00.000Z', 'not-a-date']) {
    ledger.mutateMaintenanceLedger(data => { data.items[key].settledAt = bad })
    assert.deepEqual(prune().candidates, [])
  }
})

test('active leases and apply intents veto settlement or retention', () => {
  ledger.syncMaintenanceCandidates([row()], { now: OLD, scannedLibraries: ['lib-fixture'] })
  const claimed = ledger.claimMaintenanceItem(key, { now: NOW, entryRevision: 'r1', leaseMs: DAY })
  ledger.syncMaintenanceCandidates([], { now: NOW, scannedLibraries: ['lib-fixture'] })
  assert.equal(item().state, 'inflight')
  assert.equal(item().lease.jobId, claimed.lease.jobId)
  ledger.patchMaintenanceItem(key, claimed.lease.jobId, { state: 'settled', settledAt: new Date(OLD).toISOString() })
  assert.deepEqual(prune().candidates, [])
  ledger.patchMaintenanceItem(key, claimed.lease.jobId, { lease: null, applyIntent: { action: 'update' } })
  assert.deepEqual(prune({ dryRun: false }).removed, [])
  assert.ok(item().applyIntent)
})

test('retention classifies live, archived and deleted libraries using the current registry', () => {
  const active = state.createLibrary({ name: 'retention-active', scopeKey: path.join(home, 'active') })
  const archived = state.createLibrary({ name: 'retention-archived', scopeKey: path.join(home, 'archived') })
  const deleted = state.createLibrary({ name: 'retention-deleted', scopeKey: path.join(home, 'deleted') })
  state.archiveLibrary(archived.id)
  state.archiveLibrary(deleted.id)
  assert.equal(state.deleteLibrary(deleted.id).ok, true)
  const keys = [active, archived, deleted].map(lib => ledger.maintenanceKey(lib.id, 'mem-fixture', 'validity-ended'))
  ledger.mutateMaintenanceLedger(data => {
    for (const [index, lib] of [active, archived, deleted].entries()) {
      data.items[keys[index]] = row({ key: keys[index], libraryId: lib.id, state: 'settled', settledAt: new Date(OLD).toISOString() })
    }
    // This is a historical fairness clock, not a library registry. Both kinds
    // of stale evidence are deliberate: live ids absent, deleted id present.
    data.libraries = { [deleted.id]: { lastCheckedAt: new Date(NOW).toISOString() } }
  })
  const preview = prune()
  assert.deepEqual(preview.candidates, keys)
  assert.deepEqual(preview.orphanedCandidates, [keys[2]])
  assert.equal(preview.orphanedCandidateCount, 1)
  assert.equal(preview.orphanedRemovedCount, 0)
  const applied = prune({ dryRun: false })
  assert.deepEqual(applied.removed, keys, 'aged metadata is eligible for every library lifecycle state')
  assert.deepEqual(applied.orphanedRemoved, [keys[2]])
  assert.equal(applied.orphanedRemovedCount, 1)
  assert.ok(state.getLibrary(active.id))
  assert.equal(state.getLibrary(archived.id).archived, true)
})

test('retention rechecks registry membership under the ledger lock and skips changed classifications', () => {
  ledger.mutateMaintenanceLedger(data => {
    data.items[key] = row({ key, state: 'settled', settledAt: new Date(OLD).toISOString() })
  })
  let reads = 0
  const result = prune({
    dryRun: false,
    listLibraries: () => {
      reads += 1
      assert.equal(fs.existsSync(ledger.maintenanceLedgerPath() + '.lock'), reads === 2)
      return reads === 1 ? [] : [{ id: 'lib-fixture', archived: true }]
    },
  })
  assert.equal(reads, 2)
  assert.deepEqual(result.orphanedCandidates, [key])
  assert.deepEqual(result.revalidated, [key])
  assert.deepEqual(result.removed, [])
  assert.equal(result.orphanedRemovedCount, 0)
  assert.ok(item())
})

test('retention revalidates the whole candidate after a concurrent rewrite with the same settledAt', t => {
  ledger.mutateMaintenanceLedger(data => {
    data.items[key] = row({ key, state: 'settled', settledAt: new Date(OLD).toISOString() })
  })
  const open = fs.openSync
  const file = ledger.maintenanceLedgerPath()
  let rewritten = false
  let locks = 0
  t.mock.method(fs, 'openSync', (target, ...args) => {
    if (target === path.resolve(file) + '.lock' && ++locks === 2 && !rewritten) {
      rewritten = true
      ledger.mutateMaintenanceLedger(current => { current.items[key].entryRevision = 'rewritten-after-preview' })
    }
    return open(target, ...args)
  })
  const result = prune({ dryRun: false })
  assert.equal(rewritten, true)
  assert.deepEqual(result.revalidated, [key])
  assert.deepEqual(result.removed, [])
  assert.equal(item().entryRevision, 'rewritten-after-preview')
})

test('retention protects apply intents, live leases and unknown dates even after library deletion', () => {
  const kept = {
    intent: { applyIntent: { action: 'update' } },
    lease: { lease: { jobId: 'active', until: new Date(NOW + DAY).toISOString() } },
    legacy: { settledAt: undefined },
    invalid: { settledAt: '2026-02-30T00:00:00.000Z' },
    pending: { state: 'pending' },
    cutoff: { settledAt: new Date(NOW - 180 * DAY).toISOString() },
    future: { settledAt: new Date(NOW + DAY).toISOString() },
  }
  ledger.mutateMaintenanceLedger(data => {
    for (const [id, extra] of Object.entries(kept)) data.items[id] = row({ key: id, state: 'settled', settledAt: new Date(OLD).toISOString(), ...extra })
    data.items.expired = row({ key: 'expired', state: 'settled', settledAt: new Date(OLD).toISOString(), lease: { until: new Date(OLD).toISOString() } })
  })
  const result = prune({ dryRun: false })
  assert.deepEqual(result.removed, ['expired'])
  assert.deepEqual(result.orphanedRemoved, ['expired'])
  assert.deepEqual(Object.keys(ledger.loadMaintenanceLedger().items).sort(), Object.keys(kept).sort())
})

test('a registry read failure aborts retention without changing the ledger', () => {
  ledger.mutateMaintenanceLedger(data => {
    data.items[key] = row({ key, state: 'settled', settledAt: new Date(OLD).toISOString() })
  })
  const before = fs.readFileSync(ledger.maintenanceLedgerPath(), 'utf8')
  assert.throws(() => prune({ dryRun: false, listLibraries: () => { throw new Error('registry unavailable') } }), /registry unavailable/)
  assert.equal(fs.readFileSync(ledger.maintenanceLedgerPath(), 'utf8'), before)
})

test('registry read-failure fallback is not accepted as an empty live-library catalog', () => {
  const file = path.join(home, 'state.json')
  state.flushState()
  const original = fs.readFileSync(file, 'utf8')
  const before = fs.readFileSync(ledger.maintenanceLedgerPath(), 'utf8')
  try {
    fs.writeFileSync(file, '{"libraries":')
    state.clearCaches()
    assert.throws(() => prune({ dryRun: false }), /registry could not be read reliably/)
    assert.equal(fs.readFileSync(ledger.maintenanceLedgerPath(), 'utf8'), before)
  } finally {
    fs.writeFileSync(file, original)
    state.clearCaches()
    state.listLibrariesAll()
  }
})

test('registry failure during lock revalidation also leaves candidate metadata intact', () => {
  ledger.mutateMaintenanceLedger(data => {
    data.items[key] = row({ key, state: 'settled', settledAt: new Date(OLD).toISOString() })
  })
  const before = fs.readFileSync(ledger.maintenanceLedgerPath(), 'utf8')
  let reads = 0
  assert.throws(() => prune({ dryRun: false, listLibraries: () => {
    if (++reads === 2) throw new Error('registry unavailable under lock')
    return []
  } }), /registry unavailable under lock/)
  assert.equal(reads, 2)
  assert.equal(fs.readFileSync(ledger.maintenanceLedgerPath(), 'utf8'), before)
})

test('corrupt maintenance reads never appear as an empty queue or permit a later overwrite', () => {
  ledger.checkpointMaintenanceLedger()
  const file = ledger.maintenanceLedgerPath()
  const original = fs.readFileSync(file, 'utf8')
  const broken = '{"version":1,"items":'
  try {
    fs.writeFileSync(file, broken)
    assert.throws(() => ledger.loadMaintenanceLedger(), /could not be read reliably/)
    assert.throws(() => ledger.mutateMaintenanceLedger(data => { data.items = {} }), /could not be read reliably/)
    assert.equal(fs.existsSync(file), false)
    const quarantined = fs.readdirSync(home).find(name => name.startsWith('maintenance.json.corrupt-'))
    assert.ok(quarantined)
    assert.equal(fs.readFileSync(path.join(home, quarantined), 'utf8'), broken)
  } finally {
    fs.writeFileSync(file, original)
    assert.deepEqual(ledger.loadMaintenanceLedger().items, {})
  }
})

// Persistence tests retain independent temporary data and never start a host.
const baseline = () => JSON.parse(fs.readFileSync(ledger.maintenanceLedgerPath(), 'utf8'))
const journalBytes = () => fs.readFileSync(ledger.maintenanceJournalPath(), 'utf8')
const journalRecords = () => journalBytes().trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
const canonicalHash = value => crypto.createHash('sha256').update(JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)).digest('hex')

function journalFixture(extra = {}) {
  ledger.mutateMaintenanceLedger(data => { data.items[key] = row({ key, state: 'pending', ...extra }) })
  ledger.checkpointMaintenanceLedger()
}

test('incremental patches preserve the baseline and unrelated metadata while durably saving intents and leases', () => {
  journalFixture()
  ledger.mutateMaintenanceLedger(data => {
    data.items.untouched = row({ memoryId: 'untouched', diagnostic: 'x'.repeat(32_000) })
    data.libraries.untouched = { lastCheckedAt: new Date(OLD).toISOString() }
    data.futureMetadata = { enabled: true }
  })
  ledger.checkpointMaintenanceLedger()
  const before = fs.readFileSync(ledger.maintenanceLedgerPath(), 'utf8')
  const intent = { action: 'update', nested: { status: 'done' } }
  const lease = { jobId: 'journal-lease', until: new Date(NOW + DAY).toISOString() }
  ledger.patchMaintenanceItem(key, null, { state: 'inflight', applyIntent: intent, lease })
  assert.equal(fs.readFileSync(ledger.maintenanceLedgerPath(), 'utf8'), before, 'a patch does not rewrite the full snapshot')
  assert.ok(Buffer.byteLength(journalBytes()) < 4000, 'the unrelated large row is absent from the patch')
  const records = journalRecords()
  assert.equal(records.length, 1)
  assert.equal(records[0].sequence, 1)
  assert.equal(records[0].parentHash, baseline()._journal.baseHash)
  const { checksum, ...payload } = records[0]
  assert.equal(checksum, canonicalHash(payload))
  assert.deepEqual(item().applyIntent, intent)
  assert.deepEqual(item().lease, lease)
  assert.equal(ledger.loadMaintenanceLedger().items.untouched.diagnostic.length, 32_000)
  assert.equal(ledger.loadMaintenanceLedger().futureMetadata.enabled, true)
  assert.equal(Object.hasOwn(ledger.loadMaintenanceLedger(), '_journal'), false, 'the public v1 logical image remains directly importable')
  ledger.mutateMaintenanceLedger(data => { delete data.items.untouched; delete data.libraries.untouched; delete data.futureMetadata })
  assert.equal(ledger.loadMaintenanceLedger().items.untouched, undefined)
  assert.equal(ledger.loadMaintenanceLedger().libraries.untouched, undefined)
  assert.equal(ledger.loadMaintenanceLedger().futureMetadata, undefined)
  ledger.checkpointMaintenanceLedger()
  assert.deepEqual(baseline().items[key].applyIntent, intent)
  assert.deepEqual(baseline().items[key].lease, lease)
  assert.equal(journalBytes(), '')
})

test('journal recovery survives process restart and preserves exact apply-intent and lease metadata', () => {
  journalFixture()
  const intent = { action: 'update', revision: 'before-effect' }
  ledger.patchMaintenanceItem(key, null, { applyIntent: intent, lease: { jobId: 'persisted-job', until: new Date(NOW + DAY).toISOString() } })
  const child = spawnSync(process.execPath, ['--import', './tests/loader-register.mjs', '--input-type=module', '-e',
    'const ledger = await import("./lib/maintenance-ledger.js"); process.stdout.write(JSON.stringify(ledger.loadMaintenanceLedger()));'],
  { cwd: process.cwd(), env: { ...process.env, DSH_MEMU_HOME: home, DSH_MEMU_MEMORY_HOME: home }, encoding: 'utf8', timeout: 30_000 })
  assert.equal(child.status, 0, child.stderr)
  const loaded = JSON.parse(child.stdout)
  assert.deepEqual(loaded.items[key].applyIntent, intent)
  assert.equal(loaded.items[key].lease.jobId, 'persisted-job')
})

test('same-path locking and file fsync cover append before mutation returns', t => {
  journalFixture()
  const open = fs.openSync
  const sync = fs.fsyncSync
  let journalFd, flushed = false
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (file === ledger.maintenanceJournalPath() && flags === 'r+') {
      assert.equal(fs.existsSync(ledger.maintenanceLedgerPath() + '.lock'), true)
      journalFd = open(file, flags, ...args)
      return journalFd
    }
    return open(file, flags, ...args)
  })
  t.mock.method(fs, 'fsyncSync', fd => { if (fd === journalFd) flushed = true; return sync(fd) })
  ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'prepared' } })
  assert.equal(flushed, true)
  assert.ok(item().applyIntent)
  if (process.platform !== 'win32') assert.equal(fs.statSync(ledger.maintenanceJournalPath()).mode & 0o777, 0o600)
})

test('short append writes are completed before the mutation is acknowledged', t => {
  journalFixture()
  const open = fs.openSync
  const write = fs.writeSync
  let journalFd, writes = 0
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    const fd = open(file, flags, ...args)
    if (file === ledger.maintenanceJournalPath() && flags === 'r+') journalFd = fd
    return fd
  })
  t.mock.method(fs, 'writeSync', (fd, bytes, offset, length, position) => {
    if (fd === journalFd && Buffer.isBuffer(bytes)) {
      writes += 1
      return write(fd, bytes, offset, Math.min(length, 29), position)
    }
    return write(fd, bytes, offset, length, position)
  })
  ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'short-write-safe' } })
  assert.ok(writes > 1)
  assert.equal(item().applyIntent.action, 'short-write-safe')
  assert.equal(journalRecords().length, 1)
})

test('an interrupted partial append rolls back to its original verified prefix', t => {
  journalFixture()
  ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'committed-before-failure' } })
  const original = journalBytes()
  const open = fs.openSync
  const write = fs.writeSync
  let journalFd, writes = 0
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    const fd = open(file, flags, ...args)
    if (file === ledger.maintenanceJournalPath() && flags === 'r+') journalFd = fd
    return fd
  })
  const writeMock = t.mock.method(fs, 'writeSync', (fd, bytes, offset, length, position) => {
    if (fd === journalFd && Buffer.isBuffer(bytes)) {
      if (++writes === 3) throw Object.assign(new Error('injected partial append failure'), { code: 'ENOSPC' })
      return write(fd, bytes, offset, Math.min(length, 19), position)
    }
    return write(fd, bytes, offset, length, position)
  })
  try { assert.throws(() => ledger.patchMaintenanceItem(key, null, { applyIntent: null }), /injected partial append failure/) }
  finally { writeMock.mock.restore() }
  assert.equal(journalBytes(), original)
  assert.equal(item().applyIntent.action, 'committed-before-failure')
})

test('no-op mutations append nothing and a thrown mutator cannot leak partial in-memory edits', () => {
  journalFixture()
  const snapshot = fs.readFileSync(ledger.maintenanceLedgerPath(), 'utf8')
  ledger.mutateMaintenanceLedger(() => 'unchanged')
  assert.equal(journalBytes(), '')
  assert.equal(fs.readFileSync(ledger.maintenanceLedgerPath(), 'utf8'), snapshot)
  assert.throws(() => ledger.mutateMaintenanceLedger(data => { data.items[key].state = 'settled'; throw new Error('aborted mutation') }), /aborted mutation/)
  assert.equal(item().state, 'pending')
  assert.equal(journalBytes(), '')
})

test('a mutation callback cannot nest a write, restore or checkpoint that invalidates the outer journal', () => {
  journalFixture({ applyIntent: { action: 'outer-protected' } })
  const snapshot = baseline()
  for (const operation of [() => ledger.patchMaintenanceItem(key, null, { applyIntent: null }),
    ledger.checkpointMaintenanceLedger, () => ledger.restoreMaintenanceSnapshot(snapshot)]) {
    assert.throws(() => ledger.mutateMaintenanceLedger(data => { data.items[key].attempts = 50; operation() }), /cannot nest writes or checkpoints/)
    assert.equal(item().applyIntent.action, 'outer-protected')
    assert.equal(item().attempts, undefined)
    assert.equal(journalBytes(), '')
  }
  ledger.patchMaintenanceItem(key, null, { attempts: 1 })
  assert.equal(item().attempts, 1)
})

test('only a final line without its newline commit marker may be trimmed before another append', () => {
  journalFixture()
  ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'must-survive' } })
  const committed = journalBytes()
  const warnings = []
  paths.setWarnSink(message => warnings.push(message))
  try {
    fs.appendFileSync(ledger.maintenanceJournalPath(), '{"version":1,"uncommitted":')
    assert.equal(item().applyIntent.action, 'must-survive')
    assert.equal(journalBytes(), committed + '{"version":1,"uncommitted":', 'a reader does not alter the log')
    ledger.patchMaintenanceItem(key, null, { lastError: null })
    assert.equal(journalRecords().length, 2)
    assert.equal(journalRecords()[1].sequence, 2)
    assert.ok(warnings.some(message => /uncommitted journal tail/.test(message)))
  } finally { paths.setWarnSink(null) }
})

test('valid JSON without a final newline is also uncommitted and cannot clear a prepared intent', () => {
  journalFixture()
  ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'committed' } })
  const committed = journalBytes()
  ledger.patchMaintenanceItem(key, null, { applyIntent: null })
  const uncommitted = journalBytes().slice(committed.length).trimEnd()
  fs.writeFileSync(ledger.maintenanceJournalPath(), committed + uncommitted)
  assert.equal(item().applyIntent.action, 'committed')
  ledger.patchMaintenanceItem(key, null, { attempts: 1 })
  assert.equal(journalRecords().length, 2)
  assert.equal(item().applyIntent.action, 'committed')
  assert.equal(item().attempts, 1)
})

test('a missing anchored journal is refused instead of exposing an older queue', () => {
  journalFixture()
  ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'pending-on-disk' } })
  const file = ledger.maintenanceJournalPath()
  const aside = file + '.missing-test'
  fs.renameSync(file, aside)
  try {
    for (const operation of [ledger.loadMaintenanceLedger, ledger.checkpointMaintenanceLedger,
      () => ledger.patchMaintenanceItem(key, null, { applyIntent: null })]) {
      assert.throws(operation, /anchored snapshot journal is missing/)
    }
    assert.equal(fs.existsSync(file), false)
  } finally { fs.renameSync(aside, file) }
  assert.equal(item().applyIntent.action, 'pending-on-disk')
})

test('a missing baseline never converts a journal containing tasks into a fresh empty store', () => {
  journalFixture()
  ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'baseline-required' } })
  const file = ledger.maintenanceLedgerPath()
  const aside = file + '.missing-test'
  const originalJournal = journalBytes()
  fs.renameSync(file, aside)
  try {
    const protectedRead = error => /journal baseline is missing/.test(error.message)
      || (error.message === 'maintenance ledger could not be read reliably' && Boolean(paths.readFailure(file)))
    assert.throws(ledger.loadMaintenanceLedger, protectedRead)
    assert.throws(() => ledger.mutateMaintenanceLedger(data => { data.items = {} }), protectedRead)
    assert.equal(fs.existsSync(file), false)
    assert.equal(journalBytes(), originalJournal)
  } finally { fs.renameSync(aside, file) }
  assert.equal(item().applyIntent.action, 'baseline-required')
})

test('a changed snapshot is refused while patches are pending, before any record is replayed', () => {
  journalFixture({ applyIntent: { action: 'anchor-protected' } })
  // 契约（2026-12-01 起）：只有「journal 为空」时锚点失配才自动重锚（没有待重放的补丁）；
  // 一旦有未应用补丁，锚点决定它们属于哪个 base，必须 fail-closed。这里先制造一条待应用补丁。
  ledger.patchMaintenanceItem(key, null, { attempts: 1 })
  const original = fs.readFileSync(ledger.maintenanceLedgerPath())
  for (const kind of ['data', 'generation']) {
    const raw = JSON.parse(original)
    if (kind === 'data') raw.items[key].applyIntent = null
    else raw._journal.generation = crypto.randomUUID()
    try {
      fs.writeFileSync(ledger.maintenanceLedgerPath(), JSON.stringify(raw))
      assert.throws(ledger.loadMaintenanceLedger, /snapshot anchor checksum mismatch/)
      assert.throws(() => ledger.patchMaintenanceItem(key, null, { applyIntent: null }), /snapshot anchor checksum mismatch/)
    } finally { fs.writeFileSync(ledger.maintenanceLedgerPath(), original) }
  }
  assert.equal(item().applyIntent.action, 'anchor-protected')
})

test('a JSON null snapshot is quarantined and remains write-protected until a valid image is restored', () => {
  journalFixture({ applyIntent: { action: 'null-is-not-empty' } })
  const file = ledger.maintenanceLedgerPath()
  const original = fs.readFileSync(file)
  try {
    fs.writeFileSync(file, 'null')
    assert.throws(ledger.loadMaintenanceLedger, /invalid maintenance ledger/)
    assert.throws(() => ledger.mutateMaintenanceLedger(data => { data.items = {} }), /could not be read reliably/)
    assert.equal(fs.existsSync(file), false)
    assert.ok(paths.readFailure(file))
  } finally { fs.writeFileSync(file, original) }
  assert.equal(item().applyIntent.action, 'null-is-not-empty')
})

test('journal IO read failures block mutations without overwriting the unread file', t => {
  journalFixture()
  ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'io-protected' } })
  const original = journalBytes()
  const read = fs.readFileSync
  const mock = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === ledger.maintenanceJournalPath()) throw Object.assign(new Error('injected read failure'), { code: 'EACCES' })
    return read(file, ...args)
  })
  try {
    for (const operation of [ledger.loadMaintenanceLedger, ledger.checkpointMaintenanceLedger,
      () => ledger.patchMaintenanceItem(key, null, { applyIntent: null })]) {
      assert.throws(operation, error => error.code === 'DSH_MEMU_MAINTENANCE_JOURNAL_IO')
    }
  } finally { mock.mock.restore() }
  assert.equal(journalBytes(), original)
  assert.equal(item().applyIntent.action, 'io-protected')
})

for (const kind of ['checksum', 'sequence', 'parent', 'base', 'operation', 'blank-line', 'invalid-json', 'invalid-utf8']) {
  test(`committed ${kind} damage blocks reads, writes and checkpoints without deleting an intent`, () => {
    journalFixture()
    ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'protected' } })
    ledger.patchMaintenanceItem(key, null, { attempts: 1 })
    const original = fs.readFileSync(ledger.maintenanceJournalPath())
    const records = journalRecords()
    const last = records[1]
    if (kind === 'checksum') last.patch[0].value.attempts = 200
    if (kind === 'sequence') last.sequence = 4
    if (kind === 'parent') last.parentHash = '0'.repeat(64)
    if (kind === 'base') last.baseHash = '1'.repeat(64)
    if (kind === 'operation') last.patch = [{ scope: 'root', key: 'items', op: 'delete' }]
    if (kind !== 'checksum') {
      const { checksum, ...payload } = last
      last.checksum = canonicalHash(payload)
    }
    let broken = Buffer.from(records.map(row => JSON.stringify(row)).join('\n') + '\n')
    if (kind === 'blank-line') broken = Buffer.from(JSON.stringify(records[0]) + '\n\n' + JSON.stringify(records[1]) + '\n')
    if (kind === 'invalid-json') broken = Buffer.from(JSON.stringify(records[0]) + '\n{broken}\n' + JSON.stringify(records[1]) + '\n')
    if (kind === 'invalid-utf8') broken = Buffer.concat([Buffer.from(JSON.stringify(records[0]) + '\n'), Buffer.from([255, 10])])
    const snapshot = fs.readFileSync(ledger.maintenanceLedgerPath())
    const warnings = []
    paths.setWarnSink(message => warnings.push(message))
    try {
      fs.writeFileSync(ledger.maintenanceJournalPath(), broken)
      for (const readOrWrite of [() => ledger.loadMaintenanceLedger(), () => ledger.patchMaintenanceItem(key, null, { applyIntent: null }), () => ledger.checkpointMaintenanceLedger()]) {
        assert.throws(readOrWrite, error => error.code === 'DSH_MEMU_MAINTENANCE_JOURNAL_INVALID')
      }
      assert.deepEqual(fs.readFileSync(ledger.maintenanceJournalPath()), broken)
      assert.deepEqual(fs.readFileSync(ledger.maintenanceLedgerPath()), snapshot)
      assert.ok(warnings.some(message => /writes are blocked/.test(message)))
    } finally {
      paths.setWarnSink(null)
      fs.writeFileSync(ledger.maintenanceJournalPath(), original)
    }
    assert.equal(item().applyIntent.action, 'protected')
  })
}

test('the record-count checkpoint is bounded and leaves the JSON baseline fully readable', () => {
  journalFixture()
  const initial = baseline()._journal.generation
  for (let count = 1; count <= ledger.MAINTENANCE_CHECKPOINT_RECORDS; count += 1) ledger.patchMaintenanceItem(key, null, { attempts: count })
  assert.equal(journalBytes(), '')
  assert.notEqual(baseline()._journal.generation, initial)
  assert.equal(baseline().items[key].attempts, ledger.MAINTENANCE_CHECKPOINT_RECORDS)
  assert.equal(item().attempts, ledger.MAINTENANCE_CHECKPOINT_RECORDS)
})

test('an oversized single patch checkpoints at the byte bound without truncating its metadata', () => {
  journalFixture()
  const intent = { action: 'large-intent', evidence: 'x'.repeat(ledger.MAINTENANCE_CHECKPOINT_BYTES) }
  ledger.patchMaintenanceItem(key, null, { applyIntent: intent })
  assert.equal(journalBytes(), '')
  assert.deepEqual(baseline().items[key].applyIntent, intent)
  assert.deepEqual(item().applyIntent, intent)
})

test('an automatic checkpoint failure preserves the durable commit and blocks growth until checkpoint succeeds', t => {
  journalFixture({ applyIntent: { action: 'survives-deferred-checkpoint' } })
  for (let count = 1; count < ledger.MAINTENANCE_CHECKPOINT_RECORDS; count += 1) ledger.patchMaintenanceItem(key, null, { attempts: count })
  const rename = fs.renameSync
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === ledger.maintenanceLedgerPath()) throw Object.assign(new Error('checkpoint unavailable'), { code: 'EIO' })
    return rename(from, to)
  })
  const warnings = []
  paths.setWarnSink(message => warnings.push(message))
  try {
    assert.doesNotThrow(() => ledger.patchMaintenanceItem(key, null, { attempts: ledger.MAINTENANCE_CHECKPOINT_RECORDS }))
    assert.equal(journalRecords().length, ledger.MAINTENANCE_CHECKPOINT_RECORDS)
    const committed = journalBytes()
    assert.equal(item().attempts, ledger.MAINTENANCE_CHECKPOINT_RECORDS)
    assert.ok(warnings.some(message => /checkpoint deferred after durable append/.test(message)))
    assert.throws(() => ledger.patchMaintenanceItem(key, null, { applyIntent: null }), /checkpoint unavailable/)
    assert.equal(journalBytes(), committed, 'the next append cannot exceed the checkpoint bound')
    assert.equal(item().applyIntent.action, 'survives-deferred-checkpoint')
  } finally { mock.mock.restore(); paths.setWarnSink(null) }
  ledger.patchMaintenanceItem(key, null, { attempts: 1000 })
  assert.equal(item().attempts, 1000)
  assert.equal(item().applyIntent.action, 'survives-deferred-checkpoint')
  assert.equal(journalRecords().length, 1)
})

test('snapshot-rename success followed by rotation failure recovers exactly once', t => {
  journalFixture()
  ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'prepared-once' } })
  const original = journalBytes()
  const rename = fs.renameSync
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === ledger.maintenanceJournalPath()) throw Object.assign(new Error('injected rotate failure'), { code: 'EIO' })
    return rename(from, to)
  })
  assert.throws(() => ledger.checkpointMaintenanceLedger(), /injected rotate failure/)
  mock.mock.restore()
  assert.equal(journalBytes(), original)
  assert.equal(baseline().items[key].applyIntent.action, 'prepared-once')
  assert.equal(item().applyIntent.action, 'prepared-once', 'covered old records are not reapplied')
  ledger.patchMaintenanceItem(key, null, { applyIntent: null, result: 'verified' })
  assert.equal(item().applyIntent, null)
  assert.equal(item().result, 'verified')
  assert.equal(journalRecords().length, 1)
  assert.equal(journalRecords()[0].sequence, 1)
})

test('a failed checkpoint rename leaves every committed journal record recoverable', t => {
  journalFixture()
  ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'before-checkpoint' } })
  const before = fs.readFileSync(ledger.maintenanceLedgerPath(), 'utf8')
  const journal = journalBytes()
  const rename = fs.renameSync
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === ledger.maintenanceLedgerPath()) throw Object.assign(new Error('injected snapshot failure'), { code: 'EIO' })
    return rename(from, to)
  })
  assert.throws(() => ledger.checkpointMaintenanceLedger(), /injected snapshot failure/)
  mock.mock.restore()
  assert.equal(fs.readFileSync(ledger.maintenanceLedgerPath(), 'utf8'), before)
  assert.equal(journalBytes(), journal)
  assert.equal(item().applyIntent.action, 'before-checkpoint')
})

test('failed append fsync rolls back to the verified prefix and cannot acknowledge a lost intent', t => {
  journalFixture()
  ledger.patchMaintenanceItem(key, null, { attempts: 1 })
  const original = journalBytes()
  const open = fs.openSync
  const sync = fs.fsyncSync
  let journalFd, failed = false
  const openMock = t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    const fd = open(file, flags, ...args)
    if (file === ledger.maintenanceJournalPath() && flags === 'r+') journalFd = fd
    return fd
  })
  const syncMock = t.mock.method(fs, 'fsyncSync', fd => {
    if (fd === journalFd && !failed) { failed = true; throw Object.assign(new Error('injected fsync failure'), { code: 'EIO' }) }
    return sync(fd)
  })
  assert.throws(() => ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'not-committed' } }), /injected fsync failure/)
  syncMock.mock.restore()
  openMock.mock.restore()
  assert.equal(failed, true)
  assert.equal(journalBytes(), original)
  assert.equal(item().applyIntent, undefined)
  assert.equal(item().attempts, 1)
})

test('a replaced checkpoint file wins over the journal instead of replaying it', () => {
  journalFixture()
  const checkpoint = fs.readFileSync(ledger.maintenanceLedgerPath())
  ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'later-live-intent' } })
  const originalJournal = journalBytes()
  assert.equal(item().applyIntent.action, 'later-live-intent')
  const replacement = ledger.maintenanceLedgerPath() + '.external-restore'
  fs.writeFileSync(replacement, checkpoint)
  fs.renameSync(replacement, ledger.maintenanceLedgerPath())
  // 契约（2026-12-01 起）：外部恢复的图像胜过预写日志——不回放、也不锁死。
  // 旧契约是抛 "snapshot file was replaced" 并永久拒绝，结果任何一次复制/重装/旧版写入
  // 都会把这个库变成每 5 分钟一条 DSH_MEMU_MAINTENANCE_JOURNAL_INVALID 的死循环。
  assert.equal(ledger.loadMaintenanceLedger().items[key].applyIntent, undefined,
    'the restored snapshot wins: the stale journal is never replayed onto it')
  const saved = fs.readdirSync(home).filter(name => name.startsWith('maintenance.journal.jsonl.superseded-'))
  assert.ok(saved.some(name => fs.readFileSync(path.join(home, name), 'utf8') === originalJournal),
    'the skipped journal is kept as an observable recovery artifact')
  // 写入立即解锁，且被跳过的意图不会被补投回来。
  ledger.patchMaintenanceItem(key, null, { attempts: 2 })
  assert.equal(item().applyIntent, undefined)
  assert.equal(item().attempts, 2)
})

test('checkpointed logical export supports an older full-image writer and a later journal upgrade', () => {
  journalFixture()
  const lease = { jobId: 'legacy-export-lease', until: new Date(NOW + DAY).toISOString() }
  ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'export-protected' }, lease })
  ledger.checkpointMaintenanceLedger()
  const generation = baseline()._journal.generation
  const legacy = ledger.loadMaintenanceLedger()
  assert.equal(Object.hasOwn(legacy, '_journal'), false)
  assert.equal(journalBytes(), '')
  legacy.items[key].attempts = 20
  fs.writeFileSync(ledger.maintenanceLedgerPath(), JSON.stringify(legacy))
  assert.equal(item().attempts, 20)
  assert.equal(item().applyIntent.action, 'export-protected')
  ledger.patchMaintenanceItem(key, null, { attempts: 21 })
  assert.equal(item().attempts, 21)
  assert.equal(item().applyIntent.action, 'export-protected')
  assert.deepEqual(item().lease, lease)
  assert.notEqual(baseline()._journal.generation, generation)
  assert.equal(journalRecords().length, 1)
})

test('managed backup checkpoints the full queue and restore cannot replay a later same-base journal', async () => {
  journalFixture({ state: 'inflight', lease: { jobId: 'backup-live-lease', until: new Date(NOW + DAY).toISOString() } })
  ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'saved-intent' } })
  const dest = await state.backupDatabases({ keep: 10 })
  const snapshot = JSON.parse(fs.readFileSync(path.join(dest, 'maintenance.json'), 'utf8'))
  const manifest = JSON.parse(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8'))
  assert.ok(manifest.files['maintenance.json'].sha256)
  assert.equal(manifest.files['maintenance.journal.jsonl'], undefined, 'the backup contains a self-contained checkpoint')
  assert.equal(snapshot.items[key].applyIntent.action, 'saved-intent')
  assert.equal(snapshot.items[key].lease.jobId, 'backup-live-lease')
  const backedUpGeneration = snapshot._journal.generation
  ledger.patchMaintenanceItem(key, null, { state: 'settled', applyIntent: null, lease: null }, { now: NOW })
  const staleJournal = journalBytes()
  assert.equal(journalRecords()[0].generation, backedUpGeneration, 'this is the dangerous same-base restore case')
  const result = await state.restoreBackup(path.basename(dest), { keep: 10 })
  assert.ok(result.safety)
  assert.equal(item().applyIntent.action, 'saved-intent')
  assert.equal(item().lease.jobId, 'backup-live-lease')
  assert.equal(item().state, 'inflight')
  assert.notEqual(baseline()._journal.generation, backedUpGeneration)
  const empty = journalBytes()
  assert.equal(empty, '')
  fs.writeFileSync(ledger.maintenanceJournalPath(), staleJournal)
  assert.throws(() => ledger.loadMaintenanceLedger(), /does not match the snapshot generation or base hash/)
  fs.writeFileSync(ledger.maintenanceJournalPath(), empty)
  assert.equal(item().applyIntent.action, 'saved-intent')
})

test('restoring a backup predating maintenance journaling preserves the current pending queue', async () => {
  journalFixture()
  const old = await backup.createBackup({ keep: 10 })
  const manifestFile = path.join(old.dir, 'manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  delete manifest.files['maintenance.json']
  fs.writeFileSync(manifestFile, JSON.stringify(manifest))
  fs.unlinkSync(path.join(old.dir, 'maintenance.json'))
  ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'current-pending' }, lease: { jobId: 'held', until: new Date(NOW + DAY).toISOString() } })
  await backup.restoreFromBackup(old.name, { keep: 10 })
  assert.equal(item().applyIntent.action, 'current-pending')
  assert.equal(item().lease.jobId, 'held')
  assert.equal(journalBytes(), '')
})

test('invalid maintenance backup anchor is refused before any live file is replaced', async () => {
  journalFixture()
  const created = await backup.createBackup({ keep: 10 })
  const file = path.join(created.dir, 'maintenance.json')
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw._journal.baseHash = '0'.repeat(64)
  fs.writeFileSync(file, JSON.stringify(raw))
  const manifestFile = path.join(created.dir, 'manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
  manifest.files['maintenance.json'] = { bytes: fs.statSync(file).size, sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') }
  fs.writeFileSync(manifestFile, JSON.stringify(manifest))
  ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'live-protected' } })
  const before = fs.readFileSync(ledger.maintenanceLedgerPath())
  const beforeJournal = journalBytes()
  await assert.rejects(() => backup.restoreFromBackup(created.name, { keep: 10 }), /snapshot anchor checksum mismatch/)
  assert.deepEqual(fs.readFileSync(ledger.maintenanceLedgerPath()), before)
  assert.equal(journalBytes(), beforeJournal)
  assert.equal(item().applyIntent.action, 'live-protected')
})

test('a damaged live journal refuses backup publication and managed restore instead of dropping queued work', async () => {
  journalFixture()
  const created = await backup.createBackup({ keep: 10 })
  ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'damaged-but-retained' } })
  const file = ledger.maintenanceJournalPath()
  const original = fs.readFileSync(file)
  const broken = Buffer.concat([original, Buffer.from('{bad committed record}\n')])
  const snapshot = fs.readFileSync(ledger.maintenanceLedgerPath())
  const backupsBefore = backup.listBackupEntries().map(entry => entry.name).sort()
  try {
    fs.writeFileSync(file, broken)
    await assert.rejects(() => state.backupDatabases({ keep: 10 }), error => error.code === 'DSH_MEMU_MAINTENANCE_JOURNAL_INVALID')
    assert.equal(state.lastBackupReportView().status, 'failed')
    await assert.rejects(() => state.restoreBackup(created.name, { keep: 10 }), /no safety backup could be made/)
    assert.deepEqual(backup.listBackupEntries().map(entry => entry.name).sort(), backupsBefore)
    assert.deepEqual(fs.readFileSync(file), broken)
    assert.deepEqual(fs.readFileSync(ledger.maintenanceLedgerPath()), snapshot)
  } finally { fs.writeFileSync(file, original) }
  assert.equal(item().applyIntent.action, 'damaged-but-retained')
})

test('a failed restore retains a complete safety checkpoint that restores the prior intent and live lease', async t => {
  journalFixture({ applyIntent: { action: 'target-backup' } })
  const target = await state.backupDatabases({ keep: 10 })
  const lease = { jobId: 'before-failed-restore', until: new Date(NOW + DAY).toISOString() }
  ledger.patchMaintenanceItem(key, null, { state: 'inflight', applyIntent: { action: 'latest-live-intent' }, lease })
  const rename = fs.renameSync
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === path.join(home, 'state.json') && from.includes('.restore-')) {
      assert.equal(fs.existsSync(ledger.maintenanceLedgerPath() + '.lock'), false, 'large non-maintenance copies do not hold the maintenance file lock')
      throw Object.assign(new Error('injected restore copy failure'), { code: 'EIO' })
    }
    return rename(from, to)
  })
  let caught
  try { await state.restoreBackup(path.basename(target), { keep: 10 }) } catch (error) { caught = error }
  finally { mock.mock.restore() }
  assert.equal(caught?.code, 'DSH_MEMU_BACKUP_RESTORE_FAILED')
  assert.ok(caught.safety)
  const safety = JSON.parse(fs.readFileSync(path.join(home, 'backups', caught.safety, 'maintenance.json'), 'utf8'))
  assert.equal(safety.items[key].applyIntent.action, 'latest-live-intent')
  assert.deepEqual(safety.items[key].lease, lease)
  assert.equal(item().applyIntent.action, 'target-backup', 'the partial restore has a valid fresh maintenance generation')
  const failedGeneration = baseline()._journal.generation
  await state.restoreBackup(caught.safety, { keep: 10 })
  assert.equal(item().applyIntent.action, 'latest-live-intent')
  assert.deepEqual(item().lease, lease)
  assert.equal(item().state, 'inflight')
  assert.notEqual(baseline()._journal.generation, failedGeneration)
  assert.equal(journalBytes(), '')
})

test('backup checkpoint hooks and snapshot copying run under the same maintenance lock', async t => {
  journalFixture()
  ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'hook-protected' } })
  const copy = fs.copyFileSync
  let copied = false, checkpointed = false
  t.mock.method(fs, 'copyFileSync', (from, to, ...args) => {
    if (from === ledger.maintenanceLedgerPath()) {
      assert.equal(checkpointed, true)
      assert.equal(fs.existsSync(ledger.maintenanceLedgerPath() + '.lock'), true)
      copied = true
    }
    return copy(from, to, ...args)
  })
  const created = await backup.createBackup({ keep: 10, checkpointMaintenance: options => {
    assert.equal(fs.existsSync(ledger.maintenanceLedgerPath() + '.lock'), true)
    const result = ledger.checkpointMaintenanceLedger(options)
    checkpointed = true
    return result
  } })
  assert.equal(copied, true)
  assert.equal(JSON.parse(fs.readFileSync(path.join(created.dir, 'maintenance.json'), 'utf8')).items[key].applyIntent.action, 'hook-protected')
})

test('independent writer processes serialize patch sequences without losing either prepared intent', async () => {
  journalFixture()
  const source = 'const ledger = await import("./lib/maintenance-ledger.js"); const { retryStoreWrite } = await import("./lib/paths.js"); for (let i = 0; i < 8; i++) await retryStoreWrite(() => ledger.mutateMaintenanceLedger(data => { data.items[process.argv[1] + i] = { state: "inflight", applyIntent: { action: process.argv[1] }, lease: { jobId: process.argv[1] + i, until: "2027-01-01T00:00:00.000Z" } }; }));'
  const run = name => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', './tests/loader-register.mjs', '--input-type=module', '-e', source, name],
      { cwd: process.cwd(), env: { ...process.env, DSH_MEMU_HOME: home, DSH_MEMU_MEMORY_HOME: home }, stdio: ['ignore', 'ignore', 'pipe'], timeout: 30_000 })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`writer ${name} exited ${code}: ${stderr}`)))
  })
  await Promise.all([run('writer-a-'), run('writer-b-')])
  const recovered = ledger.loadMaintenanceLedger()
  for (const name of ['writer-a-', 'writer-b-']) for (let i = 0; i < 8; i += 1) {
    assert.equal(recovered.items[name + i].applyIntent.action, name)
    assert.equal(recovered.items[name + i].lease.jobId, name + i)
  }
  const records = journalRecords()
  assert.equal(records.length, 16)
  assert.deepEqual(records.map(record => record.sequence), Array.from({ length: 16 }, (_, index) => index + 1))
  for (let index = 1; index < records.length; index += 1) assert.equal(records[index].parentHash, records[index - 1].checksum)
})

test('a missing checkpoint with an existing empty journal refuses reads, writes, checkpoints and backups', () => {
  // Prior quarantine evidence must not mask this distinct missing-baseline guard.
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-missing-checkpoint-'))
  const env = { ...process.env, DSH_MEMU_HOME: isolated, DSH_MEMU_MEMORY_HOME: isolated }
  const run = source => spawnSync(process.execPath,
    ['--import', './tests/loader-register.mjs', '--input-type=module', '-e', source],
    { cwd: process.cwd(), env, encoding: 'utf8', timeout: 30_000 })
  try {
    const loss = run(`import assert from 'node:assert/strict'; import fs from 'node:fs';
      const l = await import('./lib/maintenance-ledger.js');
      const b = await import('./lib/backup.js');
      l.mutateMaintenanceLedger(data => { data.items.protected = {
        applyIntent: { action: 'checkpointed-intent' }, lease: { jobId: 'checkpointed-lease', until: '2027-01-01T00:00:00.000Z' }
      } });
      l.checkpointMaintenanceLedger();
      const file = l.maintenanceLedgerPath();
      assert.equal(fs.readFileSync(l.maintenanceJournalPath(), 'utf8'), '');
      fs.copyFileSync(file, file + '.saved'); fs.unlinkSync(file);
      for (const action of [l.loadMaintenanceLedger, () => l.mutateMaintenanceLedger(data => { data.items = {} }),
        l.checkpointMaintenanceLedger, () => l.checkpointMaintenanceLedger({ ifExists: true })]) {
        assert.throws(action, /journal baseline is missing/);
        assert.equal(fs.existsSync(file), false);
      }
      await assert.rejects(() => b.createBackup({ keep: 10 }), /journal baseline is missing/);`)
    assert.equal(loss.status, 0, loss.stderr)
    const restarted = run(`import assert from 'node:assert/strict'; import fs from 'node:fs';
      const l = await import('./lib/maintenance-ledger.js');
      assert.throws(l.loadMaintenanceLedger, { code: 'DSH_MEMU_MAINTENANCE_JOURNAL_INVALID' });
      const file = l.maintenanceLedgerPath();
      fs.copyFileSync(file + '.saved', file);
      const item = l.loadMaintenanceLedger().items.protected;
      assert.equal(item.applyIntent.action, 'checkpointed-intent');
      assert.equal(item.lease.jobId, 'checkpointed-lease');`)
    assert.equal(restarted.status, 0, restarted.stderr)
  } finally { fs.rmSync(isolated, { recursive: true, force: true }) }
})

test('a live aged maintenance owner is not evicted and both processes preserve their acknowledged intents', async () => {
  journalFixture()
  const ready = path.join(home, 'aged-writer-ready')
  const resume = path.join(home, 'aged-writer-resume')
  const source = `import fs from 'node:fs'; import path from 'node:path';
    const l = await import('./lib/maintenance-ledger.js');
    l.mutateMaintenanceLedger(data => {
      fs.writeFileSync(${JSON.stringify(ready)}, String(process.pid));
      const deadline = Date.now() + 15000;
      while (!fs.existsSync(${JSON.stringify(resume)})) {
        if (Date.now() > deadline) throw new Error('resume deadline exceeded');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
      data.items['aged-writer-a'] = { applyIntent: { action: 'intent-a' }, lease: { jobId: 'lease-a', until: '2027-01-01T00:00:00.000Z' } };
    });`
  const child = spawn(process.execPath, ['--import', './tests/loader-register.mjs', '--input-type=module', '-e', source],
    { cwd: process.cwd(), env: { ...process.env }, stdio: ['ignore', 'ignore', 'pipe'], timeout: 30_000 })
  let stderr = ''
  child.stderr.on('data', bytes => { stderr += bytes })
  const exited = new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve) })
  try {
    const deadline = Date.now() + 10000
    while (!fs.existsSync(ready)) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`writer was not ready: ${stderr}`)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const lock = ledger.maintenanceLedgerPath() + '.lock'
    const owner = fs.readFileSync(lock, 'utf8')
    const old = new Date(Date.now() - 61_000)
    fs.utimesSync(lock, old, old)
    assert.throws(() => ledger.mutateMaintenanceLedger(data => { data.items['aged-writer-b'] = { applyIntent: { action: 'intent-b' } } }), { code: 'DSH_MEMU_STORE_BUSY' })
    assert.equal(fs.readFileSync(lock, 'utf8'), owner)
    assert.throws(() => ledger.checkpointMaintenanceLedger(), { code: 'DSH_MEMU_STORE_BUSY' })
    await assert.rejects(() => backup.createBackup({ keep: 10 }), { code: 'DSH_MEMU_STORE_BUSY' })
  } finally {
    fs.writeFileSync(resume, 'resume')
    assert.equal(await exited, 0, stderr)
    fs.rmSync(ready, { force: true }); fs.rmSync(resume, { force: true })
  }
  ledger.mutateMaintenanceLedger(data => { data.items['aged-writer-b'] = { applyIntent: { action: 'intent-b' }, lease: { jobId: 'lease-b' } } })
  const recovered = ledger.loadMaintenanceLedger()
  assert.equal(recovered.items['aged-writer-a'].applyIntent.action, 'intent-a')
  assert.equal(recovered.items['aged-writer-a'].lease.jobId, 'lease-a')
  assert.equal(recovered.items['aged-writer-b'].applyIntent.action, 'intent-b')
  assert.equal(recovered.items['aged-writer-b'].lease.jobId, 'lease-b')
})

test('a displaced maintenance owner refuses its stale append and does not unlink the replacement lock', () => {
  journalFixture({ applyIntent: { action: 'retained-intent' } })
  const lock = ledger.maintenanceLedgerPath() + '.lock'
  const before = journalBytes()
  try {
    assert.throws(() => ledger.mutateMaintenanceLedger(data => {
      data.items[key].applyIntent.action = 'stale-intent'
      fs.unlinkSync(lock)
      fs.writeFileSync(lock, 'replacement owner')
    }), { code: 'DSH_MEMU_STORE_BUSY' })
    assert.equal(fs.readFileSync(lock, 'utf8'), 'replacement owner')
    assert.equal(journalBytes(), before)
  } finally { fs.rmSync(lock, { force: true }) }
  assert.equal(item().applyIntent.action, 'retained-intent')
})

test('unrelated same-process backup operations cannot prune an async restore safety backup', async () => {
  journalFixture({ applyIntent: { action: 'restore-target' } })
  const target = await backup.createBackup({ keep: 10 })
  ledger.patchMaintenanceItem(key, null, { applyIntent: { action: 'before-restore' } })
  let ready, resume, safety
  const entered = new Promise(resolve => { ready = resolve })
  const gate = new Promise(resolve => { resume = resolve })
  const restoring = backup.restoreFromBackup(target.name, { beforeRestore: async () => {
    safety = await backup.createBackup({ keep: 10, label: 'audit-safety' })
    ready()
    await gate
    return safety
  } })
  await entered
  let restored
  try {
    for (let i = 0; i < 3; i++) await assert.rejects(() => backup.createBackup(), { code: 'DSH_MEMU_STORE_BUSY' })
    assert.throws(() => backup.pruneBackups(), { code: 'DSH_MEMU_STORE_BUSY' })
    assert.throws(() => backup.deleteBackupEntry(safety.name), { code: 'DSH_MEMU_STORE_BUSY' })
    assert.ok(fs.existsSync(safety.dir))
    assert.ok(backup.activeLeases()[target.name])
  } finally { resume(); restored = await restoring }
  assert.equal(restored.safety, safety.dir)
  assert.ok(fs.existsSync(restored.safety))
  const saved = JSON.parse(fs.readFileSync(path.join(safety.dir, 'maintenance.json'), 'utf8'))
  assert.equal(saved.items[key].applyIntent.action, 'before-restore')
  assert.equal(item().applyIntent.action, 'restore-target')
})

test('a crash before the backup lock PID write recovers only after the empty-owner grace period', async () => {
  journalFixture()
  const source = `import fs from 'node:fs'; import path from 'node:path';
    const backup = await import('./lib/backup.js');
    const open = fs.openSync, write = fs.writeFileSync; let lockFd;
    fs.openSync = (file, flags, ...args) => {
      const fd = open(file, flags, ...args);
      if (file === path.join(process.env.DSH_MEMU_MEMORY_HOME, 'backups', '.backup.lock')) lockFd = fd;
      return fd;
    };
    fs.writeFileSync = (file, ...args) => { if (file === lockFd) process.exit(73); return write(file, ...args) };
    await backup.createBackup();`
  const child = spawnSync(process.execPath, ['--import', './tests/loader-register.mjs', '--input-type=module', '-e', source],
    { cwd: process.cwd(), env: { ...process.env }, encoding: 'utf8', timeout: 30_000 })
  const lock = path.join(home, 'backups', '.backup.lock')
  try {
    assert.equal(child.status, 73, child.stderr)
    assert.equal(fs.statSync(lock).size, 0)
    await assert.rejects(() => backup.createBackup({ keep: 10 }), { code: 'DSH_MEMU_STORE_BUSY' })
    const old = new Date(Date.now() - 60_000)
    fs.utimesSync(lock, old, old)
    const recovered = await backup.createBackup({ keep: 10 })
    assert.ok(fs.existsSync(recovered.dir))
    assert.equal(fs.existsSync(lock), false)
  } finally { fs.rmSync(lock, { force: true }) }
})
