import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import sqlite from 'node:sqlite'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-sqlite-store-'))
process.env.DSH_MEMU_HOME = home
process.env.DSH_MEMU_MEMORY_HOME = home
process.env.MEMU_CONFIG = path.join(home, 'config.env')

const {
  encodeFloat32Vector,
  decodeFloat32Vector,
  cosineSimilarity,
  commitRecallFiles,
  retrieveRecallFiles,
  listRecallFiles,
  forgetRecallFile,
  ensureJsonMigratedToSqlite,
  unifiedSqlitePath,
  queryUnifiedEntryCandidates,
  snapshotSqliteDatabase,
  resetSqliteMigrationCache,
  removeLibraryFromSqlite,
  withSqliteDb,
} = await import('../lib/sqlite-store.js')
const { probeBuiltinSqlite, ENGINE_VERSION } = await import('../lib/builtin-engine.js')
const state = await import('../lib/state.js')
const lexicon = await import('../lib/lexicon.js')
const memuConfig = await import('../lib/memu-config.js')
const memory = await import('../lib/memory.js')

test.after(() => {
  try { state.flushState() } catch {}
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
})

test('probeBuiltinSqlite confirms built-in node:sqlite and FTS5 are ready', () => {
  const probe = probeBuiltinSqlite({ force: true })
  assert.equal(probe.ok, true)
  assert.equal(probe.fts5, true)
  assert.equal(probe.version, ENGINE_VERSION)
  assert.ok(probe.sqliteVersion)
})

test('Float32 vector codec handles round-trips and unaligned Uint8Array slices', () => {
  const src = [0.5, -0.25, 0.75, 0.125]
  const buf = encodeFloat32Vector(src)
  assert.equal(buf.byteLength, 16)
  // Place bytes at an unaligned offset (+1 byte) to verify aligned copy decoding.
  const padded = new Uint8Array(buf.byteLength + 1)
  padded.set(buf, 1)
  const unaligned = padded.subarray(1)
  const decoded = decodeFloat32Vector(unaligned)
  assert.equal(decoded.length, 4)
  for (let i = 0; i < src.length; i += 1) {
    assert.ok(Math.abs(decoded[i] - src[i]) < 1e-6)
  }
  assert.ok(Math.abs(cosineSimilarity(decoded, new Float32Array(src)) - 1) < 1e-6)
  assert.equal(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([0, 1])), 0)
  assert.equal(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0, 0])), 0)
})

test('commitRecallFiles / retrieveRecallFiles / listRecallFiles / forgetRecallFile handle CJK + entities + dual embedding BLOBs', () => {
  const dbPath = path.join(home, 'recall-unit.sqlite3')
  commitRecallFiles(dbPath, {
    files: [
      { name: 'mem-a', description: '港口灯塔约定', content: '2026-12-25 在 error_code:E_CONN_RESET 检查港口灯塔和白兰地。' },
      { name: 'mem-b', description: '咖啡豆记录', content: '早餐喜欢手冲耶加雪菲咖啡，加少许燕麦奶。' },
    ],
    vectors: [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
    ],
  })

  // Both memu_recall_files and memu_recall_file_segments must carry embedding BLOBs
  // to satisfy verify-vector-recovery.mjs queries.
  withSqliteDb(dbPath, { readOnly: true, create: false }, (db) => {
    const fileEmbs = db.prepare('SELECT name FROM memu_recall_files WHERE embedding IS NOT NULL').all()
    const segEmbs = db.prepare('SELECT count(*) AS n FROM memu_recall_file_segments WHERE embedding IS NOT NULL').get()
    assert.equal(fileEmbs.length, 2)
    assert.equal(Number(segEmbs.n), 2)
  })

  const cjkHit = retrieveRecallFiles(dbPath, { query: '港口灯塔 E_CONN_RESET', queryVector: [0.98, 0.05, 0, 0], topK: 5 })
  assert.equal(cjkHit.files[0].name, 'mem-a')
  assert.ok(cjkHit.files[0].similarity > 0.95)
  assert.ok(cjkHit.files[0].lexical > 0)

  const listed = listRecallFiles(dbPath)
  assert.equal(listed.recall_files.length, 2)
  assert.equal(listed.recall_files.every((f) => f.hasEmbedding), true)

  const forgotten = forgetRecallFile(dbPath, 'mem-a')
  assert.equal(forgotten.deleted, 1)
  assert.equal(forgotten.segments, 1)
  assert.equal(listRecallFiles(dbPath).recall_files.length, 1)
})

test('ensureRecallSchema upgrades legacy Python memu-cli sqlite3 files non-destructively', () => {
  const legacyDb = path.join(home, 'legacy-python.sqlite3')
  const db = new sqlite.DatabaseSync(legacyDb)
  db.exec(`
    CREATE TABLE memu_recall_files (id INTEGER PRIMARY KEY, name TEXT UNIQUE);
    CREATE TABLE memu_recall_file_segments (id INTEGER PRIMARY KEY, recall_file_id INTEGER);
    INSERT INTO memu_recall_files(name) VALUES ('old-row');
  `)
  db.close()

  commitRecallFiles(legacyDb, {
    files: [{ name: 'new-row', description: '升级后新行', content: 'node:sqlite 写入正常' }],
    vectors: [[0.5, 0.5, 0, 0]],
  })

  const listed = listRecallFiles(legacyDb)
  assert.deepEqual(listed.recall_files.map((r) => r.name).sort(), ['new-row', 'old-row'])
})

test('ensureRecallSchema adds UNIQUE(name) to legacy recall files tables so repeated writes upsert and preserve rows', () => {
  const legacyDb = path.join(home, 'legacy-no-unique.sqlite3')
  const db = new sqlite.DatabaseSync(legacyDb)
  db.exec(`
    CREATE TABLE memu_recall_files (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO memu_recall_files(id, name, description, content, updated_at)
      VALUES (7, 'mem-keep', '旧描述', '旧内容不得丢了', '2026-01-01T00:00:00.000Z');
  `)
  db.close()

  commitRecallFiles(legacyDb, {
    files: [
      { name: 'mem-keep', description: '更新描述', content: '更新后的内容' },
      { name: 'mem-new', description: '新条目', content: '新增内容' },
    ],
    vectors: [[1, 0, 0], [0, 1, 0]],
  })
  commitRecallFiles(legacyDb, {
    files: [{ name: 'mem-keep', description: '再次更新', content: '再次更新后的内容' }],
    vectors: [[0.5, 0.5, 0]],
  })

  withSqliteDb(legacyDb, { readOnly: true, create: false }, (verifyDb) => {
    const rows = verifyDb.prepare('SELECT id, name, description, content FROM memu_recall_files ORDER BY name').all()
    assert.deepEqual(rows.map((row) => row.name), ['mem-keep', 'mem-new'])
    assert.equal(Number(rows[0].id), 7, 'existing row id stays stable across upserts')
    assert.equal(rows[0].description, '再次更新')
    assert.equal(rows[0].content, '再次更新后的内容')
    assert.equal(rows[1].content, '新增内容')
    const uniqueNameIndex = verifyDb.prepare("PRAGMA index_list('memu_recall_files')").all().some((index) => {
      if (!Number(index.unique) || Number(index.partial || 0) !== 0) return false
      const indexName = String(index.name || '').replace(/"/g, '""')
      const cols = verifyDb.prepare(`PRAGMA index_info("${indexName}")`).all()
      return cols.length === 1 && cols[0].name === 'name'
    })
    assert.equal(uniqueNameIndex, true, 'legacy table gains a usable UNIQUE(name) index')
    const segments = verifyDb.prepare('SELECT recall_file_id, count(*) AS n FROM memu_recall_file_segments GROUP BY recall_file_id ORDER BY recall_file_id').all()
    assert.equal(segments.length, 2)
  })

  const listed = listRecallFiles(legacyDb)
  assert.equal(listed.recall_files.length, 2)
  assert.equal(listed.recall_files.find((row) => row.name === 'mem-keep').content, '再次更新后的内容')
})

test('legacy recall files tables with duplicate names collapse to the newest row on write', () => {
  const legacyDb = path.join(home, 'legacy-duplicate-names.sqlite3')
  const db = new sqlite.DatabaseSync(legacyDb)
  db.exec(`
    CREATE TABLE memu_recall_files (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE memu_recall_file_segments (
      id INTEGER PRIMARY KEY,
      recall_file_id INTEGER NOT NULL,
      segment_index INTEGER NOT NULL DEFAULT 0,
      content TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO memu_recall_files(id, name, description, content, updated_at) VALUES
      (1, 'dup', '旧描述一', '旧重复内容一', '2026-01-01T00:00:00.000Z'),
      (2, 'dup', '旧描述二', '旧重复内容二', '2026-01-02T00:00:00.000Z'),
      (3, 'other', '其他旧条目', '其他旧内容', '2026-01-03T00:00:00.000Z');
    INSERT INTO memu_recall_file_segments(id, recall_file_id, segment_index, content) VALUES
      (1, 1, 0, '旧重复分段一'),
      (2, 2, 0, '旧重复分段二'),
      (3, 3, 0, '其他旧分段');
  `)
  db.close()

  commitRecallFiles(legacyDb, {
    files: [
      { name: 'dup', description: '新描述', content: '新写入的重复名内容' },
      { name: 'fresh', description: '新条目', content: '新条目内容' },
    ],
    vectors: [[1, 0, 0], [0, 1, 0]],
  })

  withSqliteDb(legacyDb, { readOnly: true, create: false }, (verifyDb) => {
    const dupRows = verifyDb.prepare("SELECT id, content FROM memu_recall_files WHERE name = 'dup' ORDER BY id").all()
    assert.equal(dupRows.length, 1, 'legacy duplicate rows are removed on the committed write')
    assert.equal(Number(dupRows[0].id), 2)
    assert.equal(dupRows[0].content, '新写入的重复名内容', 'newest duplicate row is upserted')
    assert.equal(Number(verifyDb.prepare('SELECT count(*) AS n FROM memu_recall_files').get().n), 3)
    assert.equal(verifyDb.prepare("SELECT content FROM memu_recall_files WHERE name = 'other'").get().content, '其他旧内容')
    assert.ok(verifyDb.prepare("SELECT id FROM memu_recall_files WHERE name = 'fresh'").get())
    assert.equal(verifyDb.prepare('SELECT count(*) AS n FROM memu_recall_file_segments WHERE recall_file_id = 1').get().n, 0)
    assert.equal(verifyDb.prepare('SELECT content FROM memu_recall_file_segments WHERE recall_file_id = 2').get().content, '新写入的重复名内容')
    assert.equal(verifyDb.prepare('SELECT content FROM memu_recall_file_segments WHERE recall_file_id = 3').get().content, '其他旧分段')
    const indexes = verifyDb.prepare("PRAGMA index_list('memu_recall_files')").all()
    assert.equal(indexes.some((index) => Number(index.unique) === 1), false, 'no unique index is forced while duplicates exist')
  })

  commitRecallFiles(legacyDb, {
    files: [{ name: 'dup', description: '再写', content: '第二次写入' }],
  })
  withSqliteDb(legacyDb, { readOnly: true, create: false }, (verifyDb) => {
    assert.equal(Number(verifyDb.prepare("SELECT count(*) AS n FROM memu_recall_files WHERE name = 'dup'").get().n), 1)
    assert.equal(verifyDb.prepare('SELECT content FROM memu_recall_files WHERE id = 2').get().content, '第二次写入')
    const indexes = verifyDb.prepare("PRAGMA index_list('memu_recall_files')").all()
    assert.ok(indexes.some((index) => Number(index.unique) === 1), 'the next schema pass restores UNIQUE(name)')
  })
})

test('recall reads defend against duplicate names even before the write-side cleanup runs', () => {
  const legacyDb = path.join(home, 'legacy-duplicate-read.sqlite3')
  const db = new sqlite.DatabaseSync(legacyDb)
  db.exec(`
    CREATE TABLE memu_recall_files (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      embedding BLOB,
      dim INTEGER,
      updated_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE memu_recall_file_segments (
      id INTEGER PRIMARY KEY,
      recall_file_id INTEGER NOT NULL,
      segment_index INTEGER NOT NULL DEFAULT 0,
      content TEXT NOT NULL DEFAULT '',
      embedding BLOB,
      dim INTEGER
    );
    CREATE VIRTUAL TABLE memu_fts USING fts5(name UNINDEXED, title_tokens, body_tokens);
    INSERT INTO memu_recall_files(id, name, description, content, embedding, dim, updated_at) VALUES
      (1, 'dup-read', '旧灯塔', '旧灯塔正文', X'000000000000000000000040', 3, '2026-01-01T00:00:00.000Z'),
      (2, 'dup-read', '新灯塔', '新灯塔正文', X'0000803F000000000000000000000000', 4, '2026-01-02T00:00:00.000Z');
    INSERT INTO memu_recall_file_segments(id, recall_file_id, segment_index, content, embedding, dim) VALUES
      (1, 1, 0, '旧灯塔正文', X'000000000000000000000040', 3),
      (2, 2, 0, '新灯塔正文', X'0000803F000000000000000000000000', 4);
    INSERT INTO memu_fts(name, title_tokens, body_tokens) VALUES ('dup-read', '灯塔', '灯塔 正文');
  `)
  db.close()

  const listed = listRecallFiles(legacyDb)
  assert.equal(listed.recall_files.length, 1)
  assert.equal(listed.recall_files[0].content, '新灯塔正文')

  const lexical = retrieveRecallFiles(legacyDb, { query: '灯塔', topK: 5 })
  assert.equal(lexical.files.length, 1)
  assert.equal(lexical.files[0].content, '新灯塔正文')

  const vector = retrieveRecallFiles(legacyDb, { query: '灯塔', queryVector: [1, 0, 0, 0], topK: 5 })
  assert.equal(vector.files.length, 1)
  assert.equal(vector.files[0].content, '新灯塔正文')
})

test('JSON to SQLite unified mirror migrates smoothly, keeps .json files intact, and syncs incremental updates', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-migrate-'))
  const prevHome = process.env.DSH_MEMU_HOME
  const prevMemHome = process.env.DSH_MEMU_MEMORY_HOME
  process.env.DSH_MEMU_HOME = root
  process.env.DSH_MEMU_MEMORY_HOME = root
  state.clearCaches()
  resetSqliteMigrationCache()
  try {
    const lib = state.createLibrary({ name: 'Mirror Test', cwd: path.join(root, 'ws') })
    state.savePrivateIndex(lib.id, {
      entries: {
        'mem-1': { title: '旧JSON记忆', content: '红茶与蓝莓松饼放在窗台。', status: 'active', layer: 'long_term', visibility: 'shared' },
      },
    })
    state.saveGlobalIndex({
      entries: {
        'gmem-1': { title: '全局约定', content: '回复尽量简短。', status: 'active', layer: 'long_term', visibility: 'shared' },
      },
    })
    lexicon.upsertLexiconTerm({ libraryId: lib.id, term: '白塔', meaning: '北港旧灯塔简称' })
    state.flushState()

    // Force cold migration from existing JSON files on disk.
    fs.rmSync(unifiedSqlitePath(root), { force: true })
    resetSqliteMigrationCache()
    const migrated = ensureJsonMigratedToSqlite({ root, force: true })
    assert.equal(migrated.ok, true)
    assert.ok(migrated.migrated >= 3)
    assert.equal(fs.existsSync(path.join(root, 'state.json')), true, 'original state.json remains on disk')
    assert.equal(fs.existsSync(path.join(root, 'index', `${lib.id}.json`)), true, 'original private index JSON remains on disk')

    const hits = queryUnifiedEntryCandidates({ scope: 'private', libraryId: lib.id, query: '蓝莓松饼', root })
    assert.ok(hits.has('mem-1'))

    // Incremental write updates SQLite mirror too.
    state.updatePrivateIndex(lib.id, (idx) => {
      idx.entries['mem-2'] = { title: '新增记忆', content: '周五晚上一起看星海。', status: 'active', layer: 'long_term', visibility: 'shared' }
    })
    const hits2 = queryUnifiedEntryCandidates({ scope: 'private', libraryId: lib.id, query: '星海', root })
    assert.ok(hits2.has('mem-2'))

    withSqliteDb(unifiedSqlitePath(root), { readOnly: true, create: false }, (db) => {
      const lexCount = Number(db.prepare('SELECT count(*) AS n FROM memu_lexicon WHERE library_id = ?').get(lib.id).n)
      assert.equal(lexCount, 1)
    })
  } finally {
    state.clearCaches()
    resetSqliteMigrationCache()
    process.env.DSH_MEMU_HOME = prevHome
    process.env.DSH_MEMU_MEMORY_HOME = prevMemHome
    try { fs.rmSync(root, { recursive: true, force: true }) } catch {}
  }
})

test('removeLibraryFromSqlite keeps a lexicon mirror while its JSON exists and removes it after the JSON is gone', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-lexicon-delete-'))
  const libraryId = 'lib-lexicon-delete'
  try {
    fs.mkdirSync(path.join(root, 'index'), { recursive: true })
    fs.mkdirSync(path.join(root, 'lexicon'), { recursive: true })
    fs.writeFileSync(path.join(root, 'index', `${libraryId}.json`), JSON.stringify({
      entries: { 'mem-lex-delete': { title: '待删记忆', content: '正文', status: 'active' } },
    }))
    const lexiconFile = path.join(root, 'lexicon', `${libraryId}.json`)
    fs.writeFileSync(lexiconFile, JSON.stringify({
      terms: { 'lex-keep': { term: '保留词', meaning: '删库仍保留', status: 'active' } },
    }))
    resetSqliteMigrationCache()
    assert.equal(ensureJsonMigratedToSqlite({ root, force: true }).ok, true)

    const counts = () => withSqliteDb(unifiedSqlitePath(root), { readOnly: true, create: false }, (db) => ({
      entries: Number(db.prepare("SELECT count(*) AS n FROM memu_entries WHERE scope = 'private' AND library_id = ?").get(libraryId).n),
      lexicon: Number(db.prepare('SELECT count(*) AS n FROM memu_lexicon WHERE library_id = ?').get(libraryId).n),
      indexSync: Number(db.prepare('SELECT count(*) AS n FROM memu_file_sync WHERE rel_path = ?').get(`index/${libraryId}.json`).n),
      lexiconSync: Number(db.prepare('SELECT count(*) AS n FROM memu_file_sync WHERE rel_path = ?').get(`lexicon/${libraryId}.json`).n),
    }))

    assert.deepEqual(counts(), { entries: 1, lexicon: 1, indexSync: 1, lexiconSync: 1 })
    removeLibraryFromSqlite(libraryId, { root })
    assert.deepEqual(counts(), { entries: 0, lexicon: 1, indexSync: 0, lexiconSync: 1 },
      'the retained lexicon JSON keeps its SQLite mirror and sync row')

    fs.rmSync(lexiconFile, { force: true })
    removeLibraryFromSqlite(libraryId, { root })
    assert.deepEqual(counts(), { entries: 0, lexicon: 0, indexSync: 0, lexiconSync: 0 },
      'an explicitly removed lexicon JSON also removes its SQLite mirror')
  } finally {
    resetSqliteMigrationCache()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('pure-Node remote HTTP /v1/embeddings works end-to-end with testMemuConfig and hybrid privateRecall', async () => {
  const vecFor = (text) => {
    const s = String(text || '')
    return [
      /灯塔|harbor|港口/.test(s) ? 1 : 0.05,
      /咖啡|coffee|拿铁/.test(s) ? 1 : 0.05,
      /星海|telescope|天文/.test(s) ? 1 : 0.05,
      0.1,
    ]
  }
  let requests = 0
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/embeddings') {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        requests += 1
        const parsed = JSON.parse(body || '{}')
        const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input]
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          data: inputs.map((item, index) => ({ index, embedding: vecFor(item) })),
        }))
      })
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const prevBackend = state.getSettings().memoryBackend
  const prevSource = state.getSettings().vectorSource
  try {
    memuConfig.saveMemuConfig({
      provider: 'openai',
      model: 'mock-embed',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'local-test-token-123456',
    })
    state.updateSettings({ memoryBackend: 'api', vectorSource: 'api' })
    const probed = await memuConfig.testMemuConfig()
    assert.equal(probed.ok, true)
    assert.ok(probed.files >= 1)
    assert.ok(requests >= 2)

    const sessionId = 'sqlite-e2e-session'
    const cwd = path.join(home, 'sqlite-e2e-ws')
    state.ensureSession(sessionId, { cwd })
    state.setSessionBinding(sessionId, { useLibrary: true, useGlobal: true })
    const exec = { agent: { session: { header: { id: sessionId, cwd, agentPreset: 'coding' } } } }

    await memory.privateRemember({ exec, title: '港口秘密', content: '周三在港口灯塔下放了一把黄铜钥匙。', source: 'user_said' })
    await memory.privateRemember({ exec, title: '早餐习惯', content: '每天早上都要喝冰拿铁咖啡。', source: 'user_said' })

    const recalled = await memory.privateRecall({ exec, query: 'harbor 钥匙在哪里', purpose: 'explicit' })
    assert.equal(recalled.recallRoute, 'managed-vector-rrf')
    assert.ok(recalled.files.length >= 1)
    assert.equal(recalled.files[0].description || recalled.files[0].entry?.title, '港口秘密')
    assert.equal(recalled.trace?.legs?.lexicalBm25, true)
    assert.equal(recalled.trace?.legs?.vectorCosine, true)
  } finally {
    state.updateSettings({ memoryBackend: prevBackend, vectorSource: prevSource })
    server.close()
  }
})

test('snapshotSqliteDatabase folds live WAL frames into a self-contained database passing quick_check', async () => {
  const src = path.join(home, 'wal-live.sqlite3')
  const dst = path.join(home, 'wal-snap.sqlite3')
  const db = new sqlite.DatabaseSync(src)
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT); INSERT INTO items(label) VALUES ('one'), ('two'), ('three');")
  const snap = await snapshotSqliteDatabase(src, dst)
  db.close()
  assert.equal(snap.ok, true)
  assert.equal(snap.mode, 'sqlite-backup-api')
  assert.equal(snap.quickCheck, 'ok')
  assert.equal(fs.existsSync(dst + '-wal'), false)
  const check = withSqliteDb(dst, { readOnly: true, create: false }, (target) =>
    Number(target.prepare('SELECT count(*) AS n FROM items').get().n))
  assert.equal(check, 3)
})

test('large library (>512) FTS pre-filter preserves tail questions, resists archived crowding, auto-resyncs external JSON edits, and keeps observation flush incremental', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memu-sqlite-large-'))
  const prevHome = process.env.DSH_MEMU_HOME
  const prevMemHome = process.env.DSH_MEMU_MEMORY_HOME
  process.env.DSH_MEMU_HOME = root
  process.env.DSH_MEMU_MEMORY_HOME = root
  state.clearCaches()
  resetSqliteMigrationCache()
  try {
    const sessId = 'large-fts-session'
    const cwd = path.join(root, 'ws-large')
    const binding = state.ensureSession(sessId, { cwd })
    const exec = { agent: { session: { header: { id: sessId, cwd, agentPreset: 'coding' } } } }

    // Verify full-key state sync includes memoryIntegrations and shortMemoryHighWater
    state.saveState(state.updateState((st) => {
      st.memoryIntegrations = { 'dsh-fish:test': { enabled: true, libraryId: binding.libraryId } }
      st.shortMemoryHighWater = { testKey: 42 }
      return st
    }))
    withSqliteDb(unifiedSqlitePath(root), { readOnly: true, create: false }, (db) => {
      const keys = new Set(db.prepare('SELECT key FROM memu_state_kv').all().map((r) => String(r.key)))
      assert.equal(keys.has('memoryIntegrations'), true, 'memoryIntegrations must be mirrored')
      assert.equal(keys.has('shortMemoryHighWater'), true, 'shortMemoryHighWater must be mirrored')
    })

    const entries = {}
    for (let i = 0; i < 530; i += 1) {
      entries[`mem-vis-${i}`] = {
        title: `日常工作记录 ${i}`,
        content: `这是第 ${i} 条普通可见开发笔记，包含常规安排与进度同步。`,
        layer: 'long_term',
        status: 'active',
        visibility: 'shared',
        disclosure: 'can_tell',
        source: 'user_said',
        source_kind: 'user_said',
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
      }
    }
    // 270 archived entries attempting to crowd out active recall
    for (let i = 0; i < 270; i += 1) {
      entries[`mem-arch-${i}`] = {
        title: `旧归档拿铁记录 ${i}`,
        content: `拿铁 拿铁 拿铁 历史归档流水 ${i}`,
        layer: 'long_term',
        status: 'archived',
        visibility: 'shared',
        disclosure: 'can_tell',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      }
    }
    entries['mem-active-latte'] = {
      title: '当前饮品偏好',
      content: '周末下午偶尔会点一杯热拿铁配可颂，平时喝美式且不加糖浆。',
      layer: 'long_term',
      status: 'active',
      visibility: 'shared',
      disclosure: 'can_tell',
      source: 'user_said',
      source_kind: 'user_said',
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    }
    entries['mem-vault-code'] = {
      title: '灾备凭据位置',
      content: '冷备保险箱的恢复口令写在书房第3层蓝色铁盒里。',
      layer: 'long_term',
      status: 'active',
      visibility: 'shared',
      disclosure: 'can_tell',
      source: 'user_said',
      source_kind: 'user_said',
      createdAt: '2026-12-21T00:00:00.000Z',
      updatedAt: '2026-12-21T00:00:00.000Z',
    }

    state.savePrivateIndex(binding.libraryId, { version: 1, entries })

    // 1. Archived entries are excluded from memu_entries_fts and cannot crowd active hits
    const latteRecall = await memory.privateRecall({ exec, query: '拿铁', topK: 5 })
    assert.equal(latteRecall.files.some((f) => f.name === 'mem-active-latte'), true, 'archived entries must not crowd active hits')

    // 2. Long (>75 chars) Chinese message with opening chatter + tail question hits target
    const longQuery = '今天早上起来看到窗外下着鹅毛大雪，路上交通特别拥堵，折腾了快两个小时才赶到办公室坐下喝口热水查看常规安排，对了上次说的冷备保险箱恢复口令写在哪里来着？'
    const longRecall = await memory.privateRecall({ exec, query: longQuery, topK: 5 })
    assert.equal(longRecall.files.some((f) => f.name === 'mem-vault-code'), true, 'tail question in long CJK query must hit target')

    // 3. Observation-only flush (bumpRevision: false) updates JSON column without breaking FTS
    const observationFlush = (accessCount) => {
      const snapshot = state.loadPrivateIndex(binding.libraryId)
      snapshot.entries['mem-vault-code'].accessCount = accessCount
      const started = performance.now()
      state.savePrivateIndex(binding.libraryId, snapshot, { bumpRevision: false })
      return performance.now() - started
    }
    // Warm the path once (the first write in a fresh temp dir pays cold-cache and
    // scanner cost on Windows CI), then take the faster of two measured flushes so
    // one slow fsync on a shared runner cannot fail this incremental guard.
    observationFlush(5)
    const obsElapsed = Math.min(observationFlush(6), observationFlush(7))
    // An incremental flush only rewrites the JSON file and updates one SQLite row;
    // a regression back to the full 800-entry rebuild is far slower than this budget.
    const obsBudgetMs = process.platform === 'win32' ? 1500 : 400
    assert.ok(obsElapsed < obsBudgetMs, `incremental observation sync stayed fast (${obsElapsed.toFixed(1)}ms)`)
    withSqliteDb(unifiedSqlitePath(root), { readOnly: true, create: false }, (db) => {
      const row = db.prepare("SELECT json FROM memu_entries WHERE scope = 'private' AND library_id = ? AND id = 'mem-vault-code'").get(binding.libraryId)
      assert.equal(JSON.parse(row.json).accessCount, 7)
    })

    // 4. External on-disk JSON modification resyncs automatically on next candidate query
    await new Promise((r) => setTimeout(r, 25))
    const idxFile = path.join(root, 'index', `${binding.libraryId}.json`)
    const rawDisk = JSON.parse(fs.readFileSync(idxFile, 'utf8'))
    rawDisk.entries['mem-ext-added'] = {
      title: '外部脚本写入',
      content: '紫罗兰联络暗号是星河入梦。',
      layer: 'long_term',
      status: 'active',
      visibility: 'shared',
      disclosure: 'can_tell',
      source: 'user_said',
      source_kind: 'user_said',
      createdAt: '2026-12-23T00:00:00.000Z',
      updatedAt: '2026-12-23T00:00:00.000Z',
    }
    fs.writeFileSync(idxFile, JSON.stringify(rawDisk))

    const extRecall = await memory.privateRecall({ exec, query: '常规安排之外的紫罗兰联络暗号', topK: 5 })
    assert.equal(extRecall.files.some((f) => f.name === 'mem-ext-added'), true, 'externally added JSON entry must be resynced and recalled')
  } finally {
    state.clearCaches()
    resetSqliteMigrationCache()
    process.env.DSH_MEMU_HOME = prevHome
    process.env.DSH_MEMU_MEMORY_HOME = prevMemHome
    try { fs.rmSync(root, { recursive: true, force: true }) } catch {}
  }
})
