import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-managed-storage-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home

const turnLog = await import('../lib/turn-log.js')
const evidence = await import('../lib/evidence.js')
const sqlite = await import('../lib/sqlite-store.js')

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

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

function evidenceInput(libraryId, eventId) {
  return {
    libraryId,
    sessionId: 'session-1',
    eventId,
    at: '2026-12-10T08:00:00.000Z',
    role: 'user',
    context: {},
    text: `evidence ${eventId}`,
    attachments: [],
    source: 'test',
    taint: [],
  }
}

test('deleteTurnLog refuses a junctioned sessions root and leaves the external log intact', (t) => {
  const sessionsRoot = path.join(home, 'sessions')
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-turnlog-outside-'))
  fs.writeFileSync(path.join(outside, 'sid.turnlog.jsonl'), '{"x":1}\n')
  removePath(sessionsRoot)
  if (!linkDir(outside, sessionsRoot)) { t.skip('directory links are unavailable on this platform'); removePath(outside); return }
  try {
    const result = turnLog.deleteTurnLog('sid')
    assert.equal(result.ok, false)
    assert.match(result.error, /linked|sessions root/)
    assert.equal(fs.existsSync(path.join(outside, 'sid.turnlog.jsonl')), true)
  } finally {
    removeLink(sessionsRoot)
    removePath(outside)
  }
})

test('deleteTurnLog still deletes a real log and is idempotent when the file is missing', () => {
  const sessionsRoot = path.join(home, 'sessions')
  removePath(sessionsRoot)
  fs.mkdirSync(sessionsRoot, { recursive: true })
  const file = path.join(sessionsRoot, 'real.turnlog.jsonl')
  fs.writeFileSync(file, '{"x":1}\n')
  const deleted = turnLog.deleteTurnLog('real')
  assert.equal(deleted.ok, true)
  assert.equal(deleted.deleted, true)
  assert.equal(fs.existsSync(file), false)
  const missing = turnLog.deleteTurnLog('real')
  assert.equal(missing.ok, true)
  assert.equal(missing.deleted, false)
})

test('evidence refuses a junctioned evidence root for append, rebuild and list, and never touches the external segment', (t) => {
  const evidenceRoot = path.join(home, 'evidence')
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-evidence-outside-'))
  const libraryId = 'lib-escape'
  fs.mkdirSync(path.join(outside, libraryId), { recursive: true })
  const externalSegment = path.join(outside, libraryId, '2025-01.jsonl')
  fs.writeFileSync(externalSegment, 'this is not valid json\n')
  removePath(evidenceRoot)
  if (!linkDir(outside, evidenceRoot)) { t.skip('directory links are unavailable on this platform'); removePath(outside); return }
  try {
    assert.throws(() => evidence.appendEvidence(evidenceInput(libraryId, 'e1'), { now: '2026-12-10T08:00:00.000Z' }), (error) => error?.code === 'EVIDENCE_UNSAFE_ROOT')
    assert.throws(() => evidence.rebuildEvidenceManifest(libraryId), (error) => error?.code === 'EVIDENCE_UNSAFE_ROOT')
    assert.throws(() => evidence.listEvidence(libraryId), (error) => error?.code === 'EVIDENCE_UNSAFE_ROOT')
    assert.equal(evidence.getEvidenceManifest(libraryId), null)
    // The corrupt external segment must not be quarantined/renamed by the rebuild attempt.
    assert.equal(fs.existsSync(externalSegment), true)
    assert.equal(fs.readFileSync(externalSegment, 'utf8'), 'this is not valid json\n')
    assert.deepEqual(fs.readdirSync(path.join(outside, libraryId)), ['2025-01.jsonl'])
  } finally {
    removeLink(evidenceRoot)
    removePath(outside)
  }
})

test('ensureJsonMigratedToSqlite skips a junctioned index root and never imports external JSON', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-sqlite-root-'))
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-sqlite-outside-'))
  const libraryId = 'lib-external'
  fs.writeFileSync(path.join(outside, `${libraryId}.json`), JSON.stringify({
    entries: { 'mem-external': { title: '外部记忆', content: '不应被镜像导入', status: 'active' } },
  }))
  const linked = linkDir(outside, path.join(root, 'index'))
  if (!linked) { t.skip('directory links are unavailable on this platform'); removePath(root); removePath(outside); return }
  try {
    sqlite.resetSqliteMigrationCache()
    const summary = sqlite.ensureJsonMigratedToSqlite({ root, force: true })
    assert.equal(summary.ok, true)
    const count = sqlite.withSqliteDb(sqlite.unifiedSqlitePath(root), { readOnly: true, create: false }, (db) => Number(
      db.prepare("SELECT count(*) AS n FROM memu_entries WHERE scope = 'private' AND library_id = ?").get(libraryId).n,
    ))
    assert.equal(count, 0)
    assert.equal(fs.existsSync(path.join(outside, `${libraryId}.json`)), true)
  } finally {
    removeLink(path.join(root, 'index'))
    removePath(root)
    removePath(outside)
  }
})
