import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-retention-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const state = await import('../lib/state.js')
const turnLog = await import('../lib/turn-log.js')
const retention = await import('../lib/retention.js')
const { pruneSessionBindings } = state
const consolidation = await import('../lib/consolidation-ledger.js')
const maintenance = await import('../lib/maintenance-ledger.js')
const cycle = await import('../lib/cycle.js')
const paths = await import('../lib/paths.js')

const DAY = 86_400_000
const NOW = Date.parse('2026-11-30T00:00:00.000Z')
const oldAt = new Date(NOW - 200 * DAY)

test.after(() => {
  try { state.flushState() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test.afterEach(() => {
  for (const binding of state.listSessionBindings()) state.deleteSessionBinding(binding.sessionId)
  try { fs.rmSync(path.join(home, 'sessions'), { recursive: true, force: true }) } catch {}
  state.updateSettings({
    retentionDryRun: true,
    retentionBoundTurnLogsEnabled: true,
    retentionBoundTurnLogDays: 30,
    retentionOrphanTurnLogsEnabled: false,
    retentionOrphanTurnLogDays: 90,
    retentionMaintenanceLedgerEnabled: true,
    retentionMaintenanceLedgerDays: 180,
    retentionSessionBindingsEnabled: false,
    retentionSessionBindingDays: 180,
    retentionVectorPruneEnabled: true,
    retentionVectorKeepGenerations: 2,
    retentionVectorDays: 7,
  })
})

function oldBinding(id, extra = {}) {
  const binding = state.ensureSession(id, { cwd: path.join(home, `proj-${id}`), agentPreset: 'coding' })
  return state.setSessionBinding(id, { lastTurnAt: oldAt.toISOString(), ...extra })
}

function oldTurnLog(id, seq = [0, 3]) {
  turnLog.recordTurn(id, { seq, at: oldAt.toISOString(), user: 'old', model: 'turn' })
  const file = turnLog.turnLogPath(id)
  fs.utimesSync(file, oldAt, oldAt)
  return file
}

test('settings defaults keep apply dry-run and require separate orphan/session opt-in', () => {
  const settings = state.DEFAULT_SETTINGS
  assert.equal(settings.retentionDryRun, true)
  assert.equal(settings.retentionOrphanTurnLogsEnabled, false)
  assert.equal(settings.retentionSessionBindingsEnabled, false)
  assert.equal(settings.retentionOrphanTurnLogDays, 90)
  assert.equal(settings.retentionBoundTurnLogDays, 30)
  assert.equal(state.updateSettings({ retentionOrphanTurnLogDays: 0 }).retentionOrphanTurnLogDays, 1)
  assert.throws(() => state.updateSettings({ retentionOrphanTurnLogsEnabled: 'yes' }), /boolean/)
})

test('runRetentionPass is wired into cycle and remains non-destructive by default', async () => {
  oldBinding('bound-dry-run', { lastSleepSeq: 10 })
  const file = oldTurnLog('bound-dry-run')
  const ctx = { get: () => ({ get: () => null }) }
  const pass = retention.runRetentionPass(ctx, { now: NOW })
  assert.equal(pass.dryRun, true)
  assert.deepEqual(pass.boundTurnLogs.deleted, ['bound-dry-run'])
  assert.ok(fs.existsSync(file), 'dry-run must not remove the turn log')
  assert.equal(pass.orphanTurnLogs.skipped, 'explicit-opt-in-required')

  const swept = await cycle.runCyclePasses(ctx, { now: NOW, log: () => {} })
  assert.ok(swept.retention, 'cycle exposes the complete retention pass result')
  assert.equal(swept.retention.dryRun, true)
  assert.deepEqual(swept.turnLogs.deleted, ['bound-dry-run'])
  assert.ok(fs.existsSync(file), 'cycle invocation must respect the same dry-run gate')
})

test('turn logs are created mode 0600 and flushed; orphan deletion needs opt-in and age', () => {
  const orphan = oldTurnLog('orphan-one')
  const stat = fs.statSync(orphan)
  if (process.platform !== 'win32') assert.equal(stat.mode & 0o777, 0o600)

  let plan = turnLog.listOrphanTurnLogs([], { now: NOW, olderThanDays: 90 })
  assert.deepEqual(plan.candidates.map(row => row.name), ['orphan-one.turnlog.jsonl'])
  state.updateSettings({ retentionDryRun: false })
  let pass = retention.runRetentionPass({ get: () => ({ get: () => null }) }, { now: NOW })
  assert.equal(pass.orphanTurnLogs.skipped, 'explicit-opt-in-required')
  assert.ok(fs.existsSync(orphan))

  state.updateSettings({ retentionOrphanTurnLogsEnabled: true, retentionOrphanTurnLogDays: 90 })
  pass = retention.runRetentionPass({ get: () => ({ get: () => null }) }, { now: NOW })
  assert.deepEqual(pass.orphanTurnLogs.removed, ['orphan-one.turnlog.jsonl'])
  assert.equal(fs.existsSync(orphan), false)
})

test('session-binding apply rechecks a changing lease veto under lock', () => {
  oldBinding('lease-race')
  let checks = 0
  const result = pruneSessionBindings({
    now: NOW, olderThanDays: 180, dryRun: false,
    isBusy: () => (++checks >= 2),
  })
  assert.deepEqual(result.removed, [])
  assert.deepEqual(result.revalidated, ['lease-race'])
  assert.ok(state.getSessionBinding('lease-race'))
  assert.equal(checks, 2)
})

test('session-binding cleanup refuses an active consolidation lease', () => {
  const binding = oldBinding('lease-held')
  const lease = consolidation.beginJob({
    sessionId: 'lease-held', jobId: 'retention-test', snapshot: { throughSeq: 1 }, binding,
    now: NOW - 1, leaseMs: DAY,
  })
  assert.equal(lease.ok, true)
  state.updateSettings({ retentionDryRun: false, retentionSessionBindingsEnabled: true })
  const pass = retention.runRetentionPass({ get: () => ({ get: () => null }) }, { now: NOW })
  assert.deepEqual(pass.sessionBindings.removed, [])
  assert.ok(pass.sessionBindings.skipped.some(item => /lease/.test(item.reason)))
  assert.ok(state.getSessionBinding('lease-held'))
})

test('settled maintenance retention keeps pending/apply-intent records and never touches memory', () => {
  const candidate = {
    libraryId: 'library', memoryId: 'memory-id', reason: 'validity-ended',
    entryRevision: 'rev1', sessionId: 'session',
  }
  maintenance.syncMaintenanceCandidates([candidate], { now: NOW - 200 * DAY, scannedLibraries: ['library'] })
  maintenance.mutateMaintenanceLedger(ledger => {
    const items = Object.values(ledger.items)
    for (const item of items) {
      item.state = 'settled'
      item.createdAt = oldAt.toISOString()
      item.settledAt = oldAt.toISOString()
      item.lastCheckedAt = oldAt.toISOString()
      item.applyIntent = null
    }
    ledger.items['apply-intent'] = {
      ...items[0], key: 'apply-intent', state: 'settled', applyIntent: { action: 'update' },
    }
  })
  const preview = maintenance.pruneSettledMaintenanceItems({ now: NOW, olderThanDays: 180, dryRun: true })
  assert.equal(preview.candidates.length, 1)
  const applied = maintenance.pruneSettledMaintenanceItems({ now: NOW, olderThanDays: 180, dryRun: false })
  assert.equal(applied.removed.length, 1)
  assert.ok(maintenance.loadMaintenanceLedger().items['apply-intent'])
  assert.ok(state.loadPrivateIndex('library').entries['memory-id'] === undefined, 'this pass has no memory-entry deletion path')
})

test('runRetentionPass exposes deleted-library counts and preserves the actual memory index', () => {
  const library = state.createLibrary({ name: 'retention-memory', scopeKey: path.join(home, 'retention-memory') })
  state.updatePrivateIndex(library.id, index => {
    index.entries['retained-memory'] = { title: 'Retained fact', content: 'Retention never deletes this.', status: 'active' }
  })
  const indexFile = path.join(home, 'index', `${library.id}.json`)
  const original = fs.readFileSync(indexFile, 'utf8')
  maintenance.mutateMaintenanceLedger(ledger => {
    ledger.items = Object.fromEntries([
      ['existing-metadata', library.id], ['deleted-metadata', 'deleted-library'],
    ].map(([key, libraryId]) => [key, {
      key, libraryId, memoryId: 'retained-memory', state: 'settled', settledAt: oldAt.toISOString(),
    }]))
    ledger.libraries = { 'deleted-library': { lastCheckedAt: new Date(NOW).toISOString() } }
  })
  const dry = retention.runRetentionPass({}, { now: NOW })
  assert.equal(dry.dryRun, true)
  assert.deepEqual(dry.maintenanceLedger.orphanedCandidates, ['deleted-metadata'])
  assert.equal(dry.maintenanceLedger.orphanedCandidateCount, 1)
  assert.equal(dry.maintenanceLedger.removed.length, 0)
  state.updateSettings({ retentionDryRun: false })
  const applied = retention.runRetentionPass({}, { now: NOW })
  assert.deepEqual(applied.errors, [])
  assert.deepEqual(applied.maintenanceLedger.removed, ['existing-metadata', 'deleted-metadata'])
  assert.equal(applied.maintenanceLedger.orphanedRemovedCount, 1)
  assert.equal(fs.readFileSync(indexFile, 'utf8'), original)
})

test('a corrupt session registry between settings and binding reads never makes a bound turnlog orphaned', t => {
  oldBinding('registry-read-protected')
  const file = oldTurnLog('registry-read-protected')
  state.updateSettings({ retentionDryRun: false, retentionBoundTurnLogsEnabled: false,
    retentionOrphanTurnLogsEnabled: true, retentionOrphanTurnLogDays: 90,
    retentionMaintenanceLedgerEnabled: false, retentionSessionBindingsEnabled: false, retentionVectorPruneEnabled: false })
  state.flushState()
  const stateFile = path.join(home, 'state.json')
  const original = fs.readFileSync(stateFile)
  state.clearCaches()
  const stat = fs.statSync
  let changed = false
  const mock = t.mock.method(fs, 'statSync', (target, ...args) => {
    const value = stat(target, ...args)
    if (target === stateFile && !changed) {
      changed = true
      fs.writeFileSync(stateFile, '{truncated registry')
      const later = new Date(Date.now() + 5000)
      fs.utimesSync(stateFile, later, later)
    }
    return value
  })
  try {
    const result = retention.runRetentionPass({}, { now: NOW })
    assert.equal(changed, true)
    assert.ok(paths.readFailure(stateFile))
    assert.ok(result.errors.some(row => row.step === 'bindings-read'))
    assert.ok(result.errors.some(row => row.step === 'orphan-turn-logs'))
    assert.deepEqual(result.orphanTurnLogs.removed, [])
    assert.ok(fs.existsSync(file))
  } finally {
    mock.mock.restore()
    fs.writeFileSync(stateFile, original)
    state.clearCaches()
    state.loadState()
  }
})

test('orphan apply rechecks registry read-failure state after planning and reports a skipped unlink', t => {
  const file = oldTurnLog('orphan-read-race')
  state.updateSettings({ retentionDryRun: false, retentionBoundTurnLogsEnabled: false,
    retentionOrphanTurnLogsEnabled: true, retentionOrphanTurnLogDays: 90,
    retentionMaintenanceLedgerEnabled: false, retentionSessionBindingsEnabled: false, retentionVectorPruneEnabled: false })
  state.flushState()
  const stateFile = path.join(home, 'state.json')
  const original = fs.readFileSync(stateFile)
  const stat = fs.lstatSync
  let changed = false
  const mock = t.mock.method(fs, 'lstatSync', (target, ...args) => {
    const value = stat(target, ...args)
    if (target === file && !changed) {
      changed = true
      fs.writeFileSync(stateFile, '{truncated after plan')
      const later = new Date(Date.now() + 5000)
      fs.utimesSync(stateFile, later, later)
    }
    return value
  })
  try {
    const result = retention.runRetentionPass({}, { now: NOW })
    assert.equal(changed, true)
    assert.equal(result.orphanTurnLogs.candidates.length, 1)
    assert.deepEqual(result.orphanTurnLogs.removed, [])
    assert.ok(result.orphanTurnLogs.kept.some(row => row.name === path.basename(file) && /bindings-unreadable/.test(row.reason)))
    assert.ok(result.errors.some(row => row.step === 'orphan-turn-logs'))
    assert.ok(fs.existsSync(file))
  } finally {
    mock.mock.restore()
    fs.writeFileSync(stateFile, original)
    state.clearCaches()
    state.loadState()
  }
})

test('orphan turn-log cleanup refuses a linked sessions root', () => {
  oldTurnLog('linked-orphan')
  const sessions = path.join(home, 'sessions')
  const saved = path.join(home, 'sessions-saved-for-link-test')
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-turnlog-outside-'))
  const external = path.join(outside, 'linked-orphan.turnlog.jsonl')
  fs.writeFileSync(external, '{}\n', 'utf8')
  const old = new Date(NOW - 200 * DAY)
  fs.utimesSync(external, old, old)
  fs.renameSync(sessions, saved)
  let linked = false
  try {
    fs.symlinkSync(outside, sessions, process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
    const plan = turnLog.listOrphanTurnLogs([], { now: NOW, olderThanDays: 90 })
    assert.equal(plan.unsafeRoot, true)
    assert.deepEqual(plan.candidates, [])
    const candidate = { name: 'linked-orphan.turnlog.jsonl', size: fs.statSync(external).size, mtimeMs: fs.statSync(external).mtimeMs }
    assert.deepEqual(turnLog.deleteOrphanTurnLog(candidate, [], { now: NOW, olderThanDays: 90 }), { ok: false, reason: 'unsafe-path' })
    const gc = turnLog.gcTurnLogs([{ sessionId: 'linked-orphan', lastTurnAt: old.toISOString(), lastSleepSeq: 3 }], { now: NOW })
    assert.deepEqual(gc.deleted, [])
    assert.ok(gc.kept.some(item => item.reason === 'unsafe-sessions-root'))
    assert.equal(fs.existsSync(external), true)
  } finally {
    if (linked) { try { fs.unlinkSync(sessions) } catch {} }
    fs.renameSync(saved, sessions)
    fs.rmSync(outside, { recursive: true, force: true })
  }
})
