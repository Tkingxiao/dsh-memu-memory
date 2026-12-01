import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

// 升级兼容与自愈：新版本必须能读旧格式 journal，锚点被旧版写脏时要能修复，
// 而不是把库永久锁死（线上表现就是每 5 分钟一条 DSH_MEMU_MAINTENANCE_JOURNAL_INVALID）。

const roots = []
function homeWith(files) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-ledger-compat-'))
  roots.push(home)
  for (const [name, value] of Object.entries(files || {})) {
    fs.writeFileSync(path.join(home, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2))
  }
  process.env.DSH_MEMU_HOME = home
  process.env.DSH_MEMU_MEMORY_HOME = home
  return home
}

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const digest = value => crypto.createHash('sha256')
  .update(JSON.stringify(value, (_, item) => isObject(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item))
  .digest('hex')

const readHub = async () => import('../lib/maintenance-ledger.js')

test.after(() => {
  for (const root of roots) { try { fs.rmSync(root, { recursive: true, force: true }) } catch {} }
})

test('a journal written before baseIdentity existed is still applied', async () => {
  const ledger = await readHub()
  const home = homeWith({})
  const result = ledger.checkpointMaintenanceLedger({})
  assert.ok(result.generation, 'checkpoint creates the baseline')
  const snapshot = JSON.parse(fs.readFileSync(path.join(home, 'maintenance.json'), 'utf8'))
  const meta = snapshot._journal
  // Six-key record: exactly what the previous build appended.
  const payload = {
    version: 1, generation: meta.generation, baseHash: meta.baseHash,
    sequence: 1, parentHash: meta.baseHash,
    patch: [{ scope: 'items', key: 'legacy-item', op: 'set', value: { key: 'legacy-item', state: 'pending' } }],
  }
  const record = { ...payload, checksum: digest(payload) }
  assert.equal(Object.keys(payload).length, 6)
  fs.appendFileSync(path.join(home, 'maintenance.journal.jsonl'), JSON.stringify(record) + '\n')

  const loaded = ledger.loadMaintenanceLedger()
  assert.deepEqual(loaded.items['legacy-item'], { key: 'legacy-item', state: 'pending' },
    'a legacy record must be replayed, not rejected as a corrupt journal')
})

const identityOf = file => {
  const stat = fs.statSync(file, { bigint: true })
  return digest([stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.size].map(String))
}

function appendLegacyRecords(home, count) {
  const meta = JSON.parse(fs.readFileSync(path.join(home, 'maintenance.json')))._journal
  let parentHash = meta.baseHash
  for (let sequence = 1; sequence <= count; sequence++) {
    const payload = { version: 1, generation: meta.generation, baseHash: meta.baseHash, sequence, parentHash,
      patch: [{ scope: 'items', key: `legacy-${sequence}`, op: 'set', value: { state: 'inflight', applyIntent: { action: `intent-${sequence}` } } }] }
    parentHash = digest(payload)
    fs.appendFileSync(path.join(home, 'maintenance.journal.jsonl'), JSON.stringify({ ...payload, checksum: parentHash }) + '\n')
  }
  return { meta, parentHash }
}

test('upgrading a 39-record legacy journal checkpoints before appending without losing intents', async () => {
  const ledger = await readHub(), home = homeWith({})
  ledger.checkpointMaintenanceLedger()
  const { meta } = appendLegacyRecords(home, 39)
  ledger.mutateMaintenanceLedger(data => { data.items.current = { state: 'pending' } })
  const loaded = ledger.loadMaintenanceLedger()
  assert.equal(Object.keys(loaded.items).length, 40)
  assert.equal(loaded.items['legacy-39'].applyIntent.action, 'intent-39')
  const records = fs.readFileSync(path.join(home, 'maintenance.journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(records.length, 1)
  assert.equal(records[0].sequence, 1)
  assert.notEqual(records[0].generation, meta.generation)
  assert.equal(records[0].baseIdentity, identityOf(path.join(home, 'maintenance.json')))
})

test('an already mixed legacy/new journal at line 40 replays all verified records and stays writable', async () => {
  const ledger = await readHub(), home = homeWith({})
  ledger.checkpointMaintenanceLedger()
  const { meta, parentHash } = appendLegacyRecords(home, 39)
  const payload = { version: 1, generation: meta.generation, baseHash: meta.baseHash,
    baseIdentity: identityOf(path.join(home, 'maintenance.json')), sequence: 40, parentHash,
    patch: [{ scope: 'items', key: 'new-40', op: 'set', value: { state: 'inflight', lease: { jobId: 'preserved' } } }] }
  const journal = path.join(home, 'maintenance.journal.jsonl')
  fs.appendFileSync(journal, JSON.stringify({ ...payload, checksum: digest(payload) }) + '\n')
  const original = fs.readFileSync(journal)
  assert.equal(ledger.loadMaintenanceLedger().items['new-40'].lease.jobId, 'preserved')
  assert.deepEqual(fs.readFileSync(journal), original, 'verified reads do not rewrite the journal')
  ledger.mutateMaintenanceLedger(data => { data.items.after = { state: 'settled' } })
  assert.equal(Object.keys(ledger.loadMaintenanceLedger().items).length, 41)
})

test('a mixed journal still refuses a real broken parent or a later changed identity without modifying files', async () => {
  const ledger = await readHub()
  for (const defect of ['parentHash', 'baseIdentity']) {
    const home = homeWith({})
    ledger.checkpointMaintenanceLedger()
    let { meta, parentHash } = appendLegacyRecords(home, 2)
    const file = path.join(home, 'maintenance.journal.jsonl')
    for (let sequence = 3; sequence <= 4; sequence++) {
      const payload = { version: 1, generation: meta.generation, baseHash: meta.baseHash,
        baseIdentity: identityOf(path.join(home, 'maintenance.json')), sequence, parentHash,
        patch: [{ scope: 'items', key: `new-${sequence}`, op: 'set', value: { state: 'pending' } }] }
      if (sequence === 4) payload[defect] = '0'.repeat(64)
      parentHash = digest(payload)
      fs.appendFileSync(file, JSON.stringify({ ...payload, checksum: parentHash }) + '\n')
    }
    const original = fs.readFileSync(file)
    assert.throws(() => ledger.loadMaintenanceLedger(), /journal parent mismatch at line 4/)
    assert.throws(() => ledger.mutateMaintenanceLedger(data => { data.items = {} }), /journal parent mismatch/)
    assert.deepEqual(fs.readFileSync(file), original)
  }
})

function staleAnchor(home, { withPending }) {
  const file = path.join(home, 'maintenance.json')
  const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (withPending) {
    const payload = {
      version: 1, generation: snapshot._journal.generation, baseHash: snapshot._journal.baseHash,
      baseIdentity: identityOf(file), sequence: 1, parentHash: snapshot._journal.baseHash,
      patch: [{ scope: 'items', key: 'pending-item', op: 'set', value: { key: 'pending-item', state: 'pending' } }],
    }
    fs.writeFileSync(path.join(home, 'maintenance.journal.jsonl'), JSON.stringify({ ...payload, checksum: digest(payload) }) + '\n')
  } else {
    fs.writeFileSync(path.join(home, 'maintenance.journal.jsonl'), '')
  }
  snapshot.items['dirty-item'] = { key: 'dirty-item', state: 'settled' }
  snapshot._journal.baseHash = '0'.repeat(64)
  snapshot._journal.checksum = digest(Object.fromEntries(Object.entries(snapshot._journal).filter(([k]) => k !== 'checksum')))
  fs.writeFileSync(file, JSON.stringify(snapshot, null, 2))
}

test('a stale anchor with an empty journal re-anchors itself', async () => {
  const ledger = await readHub()
  const home = homeWith({})
  ledger.checkpointMaintenanceLedger({})
  // 一个不认协议的旧版写入者改完数据、带走了旧锚点，然后什么都没留下待重放。
  staleAnchor(home, { withPending: false })
  const loaded = ledger.loadMaintenanceLedger()
  assert.deepEqual(loaded.items['dirty-item'], { key: 'dirty-item', state: 'settled' },
    'nothing can be lost when the journal is empty, so the on-disk data wins')
  assert.ok(fs.readdirSync(home).some(name => name.startsWith('maintenance.json.repaired-')),
    'the untrusted snapshot is still kept for recovery')
})

test('a stale anchor with pending patches fails closed and needs the explicit repair', async () => {
  const ledger = await readHub()
  const home = homeWith({})
  ledger.checkpointMaintenanceLedger({})
  staleAnchor(home, { withPending: true })
  assert.throws(() => ledger.loadMaintenanceLedger(), /anchor checksum mismatch/,
    'pending patches make the anchor load-bearing: never guess which base they belong to')
  assert.equal(ledger.repairMaintenanceStore(), true)
  const loaded = ledger.loadMaintenanceLedger()
  assert.deepEqual(loaded.items['dirty-item'], { key: 'dirty-item', state: 'settled' })
  assert.ok(ledger.checkpointMaintenanceLedger({}).generation, 'writes are unblocked again')
})

test('a genuinely unparseable snapshot still fails closed', async () => {
  const ledger = await readHub()
  const home = homeWith({ 'maintenance.json': '{"version":1,"items":"not-an-object"}' })
  assert.throws(() => ledger.loadMaintenanceLedger(), /invalid maintenance ledger/)
  assert.ok(!fs.readdirSync(home).some(name => name.startsWith('maintenance.json.repaired-')),
    'a snapshot that is not a ledger must not be silently rewritten')
})

test('healing never runs without the maintenance lock', async () => {
  const ledger = await readHub()
  const home = homeWith({})
  ledger.checkpointMaintenanceLedger({})
  const file = path.join(home, 'maintenance.json')
  const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'))
  snapshot._journal.baseHash = '0'.repeat(64)
  snapshot._journal.checksum = digest(Object.fromEntries(Object.entries(snapshot._journal).filter(([k]) => k !== 'checksum')))
  fs.writeFileSync(file, JSON.stringify(snapshot, null, 2))
  // The public read path takes the lock; a direct validate call must not repair.
  assert.throws(() => ledger.validateMaintenanceSnapshot(snapshot), /anchor checksum mismatch/)
  assert.ok(!fs.readdirSync(home).some(name => name.startsWith('maintenance.json.repaired-')),
    'backup validation must never mutate the live store')
})
