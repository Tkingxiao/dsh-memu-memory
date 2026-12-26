import fs from 'node:fs'
import path from 'node:path'
import sqlite from 'node:sqlite'
import { dataDir, indexDir, ensureDir, isSafeId, warn } from './paths.js'
import { trustedDirectory } from './path-safety.js'
import { tokenize } from './text-core.js'

const { DatabaseSync } = sqlite
const SQLITE_MAGIC = 'SQLite format 3' + String.fromCharCode(0)
const FTS_TOKENIZER = `unicode61 tokenchars ''_-+#@.:/''`
const UNIFIED_SCHEMA_VERSION = '2'
const FTS_QUERY_MAX_TERMS = 192
const NON_FTS_ENTRY_STATUSES = new Set(['archived', 'suppressed', 'pending_review'])
const CJK_STOP_UNIGRAMS = new Set([
  '的', '了', '在', '是', '我', '有', '和', '就', '不', '都', '一', '上', '也',
  '很', '到', '说', '要', '去', '你', '会', '着', '看', '好', '这', '那', '吗',
  '呢', '吧', '啊', '哦', '嗯',
])

// Track per-dataDir migration completion and per-(db, scope, library) row digests
// inside this process so incremental saves and observation flushes stay O(delta).
// Cleared by resetSqliteMigrationCache() (called from state.clearCaches()).
const migratedRoots = new Map()
const syncedIndexCache = new Map()
const syncedLexiconCache = new Map()
const syncedStateCache = new Map()

function indexCacheKey(dbPath, scope, libraryId) {
  return `${path.resolve(dbPath)}\u0000${scope}\u0000${scope === 'global' ? '' : String(libraryId || '')}`
}

function lexiconCacheKey(dbPath, libraryId) {
  return `${path.resolve(dbPath)}\u0000${String(libraryId || '')}`
}

function clearCachesForDb(dbPath) {
  const prefix = `${path.resolve(dbPath)}\u0000`
  for (const key of [...syncedIndexCache.keys()]) {
    if (key.startsWith(prefix)) syncedIndexCache.delete(key)
  }
  for (const key of [...syncedLexiconCache.keys()]) {
    if (key.startsWith(prefix)) syncedLexiconCache.delete(key)
  }
  syncedStateCache.delete(path.resolve(dbPath))
}

function normalizedEntryVisibility(entry) {
  const raw = String(entry?.visibility || 'shared')
  return raw === 'session' ? 'shared' : raw
}

function isFtsIndexableEntry(entry) {
  const status = String(entry?.status || 'active')
  return !NON_FTS_ENTRY_STATUSES.has(status)
}

function resolveRoot(root) {
  return path.resolve(root || dataDir())
}

// Resolve a JSON mirror source directory (index/ or lexicon/) to its trusted
// real path. A linked/junctioned directory must never be scanned, otherwise a
// redirect could pull external JSON into the unified SQLite mirror. Absent is
// fine (nothing to migrate); existing-but-not-real is skipped with a warning.
function trustedMirrorDir(resolvedRoot, name) {
  const target = path.join(resolvedRoot, name)
  const trusted = trustedDirectory(target, resolvedRoot)
  if (trusted) return trusted.real
  let exists = false
  try { fs.lstatSync(target); exists = true } catch (error) { if (error?.code !== 'ENOENT') throw error }
  if (exists) warn(`sqlite mirror migration skipped ${name}/: directory is linked or resolves outside ${resolvedRoot}`)
  return null
}

export function unifiedSqlitePath(root = dataDir()) {
  return path.join(resolveRoot(root), 'memu-unified.sqlite3')
}

export function resetSqliteMigrationCache() {
  migratedRoots.clear()
  syncedIndexCache.clear()
  syncedLexiconCache.clear()
  syncedStateCache.clear()
}

export function hasSqliteFileHeader(file) {
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const buffer = Buffer.alloc(SQLITE_MAGIC.length)
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0)
    return read === buffer.length && buffer.toString('latin1') === SQLITE_MAGIC
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

/**
 * Open a DatabaseSync handle for the duration of `fn`, always closing it in `finally`.
 * Keeps zero idle open handles so backup restore, deleteLibrary, and vector migration
 * never collide with locked files.
 */
export function withSqliteDb(dbPath, { readOnly = false, create = !readOnly } = {}, fn) {
  if (!dbPath || typeof dbPath !== 'string') throw new Error('sqlite db path is required')
  if (!create && !fs.existsSync(dbPath)) return null
  if (create) ensureDir(path.dirname(dbPath))
  const db = new DatabaseSync(dbPath, readOnly ? { readOnly: true } : {})
  try {
    if (!readOnly) {
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('PRAGMA synchronous = NORMAL')
      db.exec('PRAGMA foreign_keys = ON')
      db.exec('PRAGMA busy_timeout = 5000')
    }
    return fn(db)
  } finally {
    try { db.close() } catch {}
  }
}

// ------------------------------------------------------------ Float32 codec

export function encodeFloat32Vector(vector) {
  if (!vector) return null
  let arr
  if (vector instanceof Float32Array) {
    arr = vector
  } else if (Array.isArray(vector) || ArrayBuffer.isView(vector)) {
    const len = vector.length
    if (!len) return null
    arr = new Float32Array(len)
    for (let i = 0; i < len; i += 1) {
      const value = Number(vector[i])
      if (!Number.isFinite(value)) return null
      arr[i] = value
    }
  } else {
    return null
  }
  if (!arr.length) return null
  for (let i = 0; i < arr.length; i += 1) {
    if (!Number.isFinite(arr[i])) return null
  }
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength)
}

export function decodeFloat32Vector(blob) {
  if (blob === null || blob === undefined) return null
  if (typeof blob === 'string') {
    const trimmed = blob.trim()
    if (!trimmed) return null
    try {
      const parsed = JSON.parse(trimmed)
      if (!Array.isArray(parsed) || !parsed.length) return null
      const out = new Float32Array(parsed.length)
      for (let i = 0; i < parsed.length; i += 1) {
        const value = Number(parsed[i])
        if (!Number.isFinite(value)) return null
        out[i] = value
      }
      return out
    } catch {
      return null
    }
  }
  if (blob instanceof Float32Array) return blob
  if (Array.isArray(blob)) {
    if (!blob.length) return null
    const out = new Float32Array(blob.length)
    for (let i = 0; i < blob.length; i += 1) {
      const value = Number(blob[i])
      if (!Number.isFinite(value)) return null
      out[i] = value
    }
    return out
  }
  if (ArrayBuffer.isView(blob)) {
    if (blob.byteLength === 0 || blob.byteLength % 4 !== 0) return null
    // Copy into an aligned ArrayBuffer so sliced SQLite BLOB views never throw RangeError.
    const copy = new Uint8Array(blob.byteLength)
    copy.set(new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength))
    return new Float32Array(copy.buffer)
  }
  if (blob instanceof ArrayBuffer) {
    if (blob.byteLength === 0 || blob.byteLength % 4 !== 0) return null
    return new Float32Array(blob.slice(0))
  }
  return null
}

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]
    const y = b[i]
    dot += x * y
    normA += x * x
    normB += y * y
  }
  if (normA <= 0 || normB <= 0) return 0
  return dot / Math.sqrt(normA * normB)
}

// ------------------------------------------------------------- FTS5 helpers

export function tokenizeForFts(text) {
  const tokens = tokenize(String(text || ''))
  return tokens.join(' ')
}

function selectFtsQueryTokens(tokens, maxTerms = FTS_QUERY_MAX_TERMS) {
  if (tokens.length <= maxTerms) return tokens
  const multi = tokens.filter((t) => t.length >= 2)
  const isolatedSingle = []
  const coveredSingle = []
  for (const token of tokens) {
    if (token.length >= 2) continue
    if (multi.some((m) => m.includes(token))) {
      if (!CJK_STOP_UNIGRAMS.has(token)) coveredSingle.push(token)
    } else {
      isolatedSingle.push(token)
    }
  }
  const primary = [...multi, ...isolatedSingle]
  let picked
  if (primary.length <= maxTerms) {
    picked = [...primary, ...coveredSingle.slice(0, maxTerms - primary.length)]
  } else {
    // Preserve tail tokens (where natural-language questions usually sit) while
    // sampling prefix tokens evenly so long openings cannot starve the question.
    const tailKeep = Math.min(primary.length, Math.floor(maxTerms * 0.65))
    const headBudget = maxTerms - tailKeep
    const headPool = primary.slice(0, primary.length - tailKeep)
    const sampledHead = []
    if (headBudget > 0 && headPool.length > 0) {
      const step = headPool.length / headBudget
      for (let i = 0; i < headBudget; i += 1) {
        sampledHead.push(headPool[Math.min(headPool.length - 1, Math.floor(i * step))])
      }
    }
    picked = [...sampledHead, ...primary.slice(primary.length - tailKeep)]
  }
  return [...new Set(picked)].slice(0, maxTerms)
}

export function buildFtsMatchQuery(query) {
  const tokens = tokenize(String(query || ''))
  if (!tokens.length) return ''
  const selected = selectFtsQueryTokens(tokens, FTS_QUERY_MAX_TERMS)
  // Quote every token so FTS5 operators (AND/OR/NOT/NEAR/colon/minus) stay literal.
  return selected.map((token) => '"' + token.replace(/"/g, '""') + '"').join(' OR ')
}

// ------------------------------------------------- recall / vector database

function tableColumns(db, tableName) {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all()
  return new Set(rows.map((row) => String(row.name)))
}

function addColumnIfMissing(db, tableName, existing, colName, definition) {
  if (existing.has(colName)) return
  db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${definition}`)
  existing.add(colName)
}

function hasUniqueRecallFilesNameIndex(db) {
  const indexes = db.prepare("PRAGMA index_list('memu_recall_files')").all()
  for (const index of indexes) {
    if (!Number(index.unique)) continue
    if (Number(index.partial || 0) !== 0) continue
    const indexName = String(index.name || '').replace(/"/g, '""')
    const columns = db.prepare(`PRAGMA index_info("${indexName}")`).all()
    if (columns.length === 1 && String(columns[0].name) === 'name') return true
  }
  return false
}

function recallFilesHaveDuplicateNames(db) {
  return Boolean(db.prepare(`
    SELECT 1 AS duplicate
    FROM memu_recall_files
    WHERE name IS NOT NULL
    GROUP BY name
    HAVING COUNT(*) > 1
    LIMIT 1
  `).get())
}

function ensureRecallFilesNameUniqueIndex(db) {
  if (hasUniqueRecallFilesNameIndex(db)) return true
  if (recallFilesHaveDuplicateNames(db)) {
    warn('memu_recall_files has duplicate name values; keeping legacy schema and using update/insert fallback')
    return false
  }
  try {
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS memu_recall_files_name_unique_idx ON memu_recall_files(name)')
  } catch (error) {
    warn(`could not add UNIQUE(name) to memu_recall_files: ${error?.message || error}; using update/insert fallback`)
    return false
  }
  if (!hasUniqueRecallFilesNameIndex(db)) {
    warn('memu_recall_files has no usable UNIQUE(name) index; using update/insert fallback')
    return false
  }
  return true
}

export function ensureRecallSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memu_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memu_recall_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      track TEXT NOT NULL DEFAULT 'memory',
      description TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      title_tokens TEXT NOT NULL DEFAULT '',
      body_tokens TEXT NOT NULL DEFAULT '',
      embedding BLOB,
      dim INTEGER,
      updated_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS memu_recall_file_segments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recall_file_id INTEGER NOT NULL,
      segment_index INTEGER NOT NULL DEFAULT 0,
      content TEXT NOT NULL DEFAULT '',
      embedding BLOB,
      dim INTEGER,
      FOREIGN KEY(recall_file_id) REFERENCES memu_recall_files(id) ON DELETE CASCADE
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS memu_fts USING fts5(
      name UNINDEXED,
      title_tokens,
      body_tokens,
      tokenize = '${FTS_TOKENIZER}'
    );
  `)
  // Non-destructive upgrade for legacy Python memu-cli .sqlite3 files.
  const fileCols = tableColumns(db, 'memu_recall_files')
  addColumnIfMissing(db, 'memu_recall_files', fileCols, 'track', "TEXT NOT NULL DEFAULT 'memory'")
  addColumnIfMissing(db, 'memu_recall_files', fileCols, 'description', "TEXT NOT NULL DEFAULT ''")
  addColumnIfMissing(db, 'memu_recall_files', fileCols, 'content', "TEXT NOT NULL DEFAULT ''")
  addColumnIfMissing(db, 'memu_recall_files', fileCols, 'title_tokens', "TEXT NOT NULL DEFAULT ''")
  addColumnIfMissing(db, 'memu_recall_files', fileCols, 'body_tokens', "TEXT NOT NULL DEFAULT ''")
  addColumnIfMissing(db, 'memu_recall_files', fileCols, 'embedding', 'BLOB')
  addColumnIfMissing(db, 'memu_recall_files', fileCols, 'dim', 'INTEGER')
  addColumnIfMissing(db, 'memu_recall_files', fileCols, 'updated_at', "TEXT NOT NULL DEFAULT ''")
  ensureRecallFilesNameUniqueIndex(db)

  const segCols = tableColumns(db, 'memu_recall_file_segments')
  addColumnIfMissing(db, 'memu_recall_file_segments', segCols, 'segment_index', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing(db, 'memu_recall_file_segments', segCols, 'content', "TEXT NOT NULL DEFAULT ''")
  addColumnIfMissing(db, 'memu_recall_file_segments', segCols, 'embedding', 'BLOB')
  addColumnIfMissing(db, 'memu_recall_file_segments', segCols, 'dim', 'INTEGER')

  db.prepare("INSERT OR REPLACE INTO memu_meta(key, value) VALUES ('schema_engine', 'builtin-sqlite-fts5')").run()
}

export function commitRecallFiles(dbPath, { files = [], vectors = null, segmentVectors = null } = {}) {
  const list = Array.isArray(files) ? files : []
  return withSqliteDb(dbPath, { readOnly: false, create: true }, (db) => {
    ensureRecallSchema(db)
    const now = new Date().toISOString()
    const hasUniqueName = hasUniqueRecallFilesNameIndex(db)
    const upsertFile = hasUniqueName
      ? db.prepare(`
          INSERT INTO memu_recall_files (name, track, description, content, title_tokens, body_tokens, embedding, dim, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(name) DO UPDATE SET
            track = excluded.track,
            description = excluded.description,
            content = excluded.content,
            title_tokens = excluded.title_tokens,
            body_tokens = excluded.body_tokens,
            embedding = excluded.embedding,
            dim = excluded.dim,
            updated_at = excluded.updated_at
        `)
      : null
    const updateFileById = hasUniqueName
      ? null
      : db.prepare(`
          UPDATE memu_recall_files SET
            track = ?,
            description = ?,
            content = ?,
            title_tokens = ?,
            body_tokens = ?,
            embedding = ?,
            dim = ?,
            updated_at = ?
          WHERE id = ?
        `)
    const insertFile = hasUniqueName
      ? null
      : db.prepare(`
          INSERT INTO memu_recall_files (name, track, description, content, title_tokens, body_tokens, embedding, dim, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
    const findId = db.prepare('SELECT id FROM memu_recall_files WHERE name = ? ORDER BY updated_at DESC, id DESC LIMIT 1')
    const delFts = db.prepare('DELETE FROM memu_fts WHERE name = ?')
    const insFts = db.prepare('INSERT INTO memu_fts (name, title_tokens, body_tokens) VALUES (?, ?, ?)')
    const delSegs = db.prepare('DELETE FROM memu_recall_file_segments WHERE recall_file_id = ?')
    const insSeg = db.prepare('INSERT INTO memu_recall_file_segments (recall_file_id, segment_index, content, embedding, dim) VALUES (?, ?, ?, ?, ?)')
    const findDuplicateIds = db.prepare('SELECT id FROM memu_recall_files WHERE name = ? AND id != ?')
    const delFileById = db.prepare('DELETE FROM memu_recall_files WHERE id = ?')

    const committed = []
    db.exec('BEGIN IMMEDIATE')
    try {
      for (let i = 0; i < list.length; i += 1) {
        const file = list[i]
        const name = String(file?.name || '').trim()
        if (!name) continue
        const track = 'memory'
        const description = String(file?.description ?? '').slice(0, 180)
        const content = String(file?.content ?? '')
        const titleTokens = tokenizeForFts(description)
        const bodyTokens = tokenizeForFts(content)

        const rawFileVec = Array.isArray(vectors) ? vectors[i] : null
        const fileVecBuf = encodeFloat32Vector(rawFileVec)
        const fileDim = fileVecBuf ? fileVecBuf.byteLength / 4 : null

        const segEntries = Array.isArray(segmentVectors?.[i]) ? segmentVectors[i] : null
        const fallbackFileVec = fileVecBuf || (segEntries?.length ? encodeFloat32Vector(segEntries[0]?.vector) : null)
        const fallbackDim = fallbackFileVec ? fallbackFileVec.byteLength / 4 : null

        let fileId
        if (upsertFile) {
          upsertFile.run(name, track, description, content, titleTokens, bodyTokens, fallbackFileVec, fallbackDim, now)
          fileId = Number(findId.get(name).id)
        } else {
          const existing = findId.get(name)
          if (existing) {
            fileId = Number(existing.id)
            updateFileById.run(track, description, content, titleTokens, bodyTokens, fallbackFileVec, fallbackDim, now, fileId)
            for (const duplicate of findDuplicateIds.all(name, fileId)) {
              const duplicateId = Number(duplicate.id)
              delSegs.run(duplicateId)
              delFileById.run(duplicateId)
            }
          } else {
            insertFile.run(name, track, description, content, titleTokens, bodyTokens, fallbackFileVec, fallbackDim, now)
            fileId = Number(findId.get(name).id)
          }
        }

        delFts.run(name)
        insFts.run(name, titleTokens, bodyTokens)

        delSegs.run(fileId)
        if (segEntries && segEntries.length) {
          for (let s = 0; s < segEntries.length; s += 1) {
            const seg = segEntries[s]
            const segBuf = encodeFloat32Vector(seg?.vector) || fallbackFileVec
            const segDim = segBuf ? segBuf.byteLength / 4 : null
            insSeg.run(fileId, s, String(seg?.content ?? content), segBuf, segDim)
          }
        } else {
          // Always mirror at least one segment row carrying the embedding BLOB so
          // recovery verification querying memu_recall_file_segments sees it too.
          insSeg.run(fileId, 0, content, fallbackFileVec, fallbackDim)
        }
        committed.push(name)
      }
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch {}
      throw error
    }
    return {
      ok: true,
      committed: committed.length,
      count: committed.length,
      recall_files: committed.map((name) => ({ name, track: 'memory' })),
      resources: [],
    }
  })
}

function latestRowsByName(rows) {
  const latest = new Map()
  for (const row of rows) {
    const name = String(row.name)
    if (!latest.has(name)) latest.set(name, row)
  }
  return [...latest.values()]
}

export function retrieveRecallFiles(dbPath, { query, queryVector = null, topK = 24, allowedNames = null } = {}) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { files: [], segments: [], resources: [], mode: 'sqlite-fts5' }
  }
  const limit = Math.max(1, Math.min(200, Number(topK) || 24))
  const qVec = decodeFloat32Vector(queryVector)
  const ftsQuery = buildFtsMatchQuery(query)
  const allowSet = allowedNames instanceof Set
    ? allowedNames
    : (Array.isArray(allowedNames) ? new Set(allowedNames.map(String)) : null)
  const isAllowedRecallName = (name) => !allowSet || allowSet.has(name) || allowSet.has(name.replace(/\.md$/i, ''))
  if (allowSet && allowSet.size === 0) {
    return { files: [], segments: [], resources: [], mode: qVec ? 'hybrid-sqlite-fts5-vector' : 'sqlite-fts5' }
  }

  return withSqliteDb(dbPath, { readOnly: true, create: false }, (db) => {
    const fileCols = tableColumns(db, 'memu_recall_files')
    if (!fileCols.size) return { files: [], segments: [], resources: [], mode: 'sqlite-fts5' }

    const hasFts = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memu_fts'").get())
    const ftsScores = new Map()
    if (hasFts && ftsQuery) {
      try {
        const ftsFetchCap = allowSet ? Math.max(limit * 8, 256) : Math.max(limit * 4, 64)
        const rows = db.prepare(`
          SELECT name, -bm25(memu_fts, 0.0, 2.5, 1.0) AS score
          FROM memu_fts
          WHERE memu_fts MATCH ?
          ORDER BY bm25(memu_fts, 0.0, 2.5, 1.0)
          LIMIT ?
        `).all(ftsQuery, ftsFetchCap)
        for (const row of rows) {
          const name = String(row.name)
          if (!isAllowedRecallName(name)) continue
          const score = Number(row.score)
          if (Number.isFinite(score) && score > 0) ftsScores.set(name, score)
        }
      } catch {
        // Malformed legacy FTS state degrades to vector/empty without crashing recall.
      }
    }

    const hasEmbeddingCol = fileCols.has('embedding')
    const descExpr = fileCols.has('description') ? 'description' : "'' AS description"
    const contentExpr = fileCols.has('content') ? 'content' : "'' AS content"
    const trackExpr = fileCols.has('track') ? 'track' : "'memory' AS track"
    const updatedExpr = fileCols.has('updated_at') ? 'updated_at' : "'' AS updated_at"

    if (!qVec) {
      if (!ftsScores.size) return { files: [], segments: [], resources: [], mode: 'sqlite-fts5' }
      const hitNames = [...ftsScores.keys()]
      const placeholders = hitNames.map(() => '?').join(', ')
      const hitRows = db.prepare(`
        SELECT id, name, ${trackExpr}, ${descExpr}, ${contentExpr}, ${updatedExpr}
        FROM memu_recall_files
        WHERE name IN (${placeholders})
        ORDER BY name, updated_at DESC, id DESC
      `).all(...hitNames)
      const rankedOnly = latestRowsByName(hitRows)
        .map((row) => {
          const name = String(row.name)
          const ftsScore = ftsScores.get(name) ?? 0
          return {
            name,
            track: String(row.track || 'memory'),
            description: String(row.description || ''),
            content: String(row.content || ''),
            score: ftsScore,
            similarity: null,
            lexical: ftsScore,
          }
        })
        .filter((item) => item.lexical > 0 && isAllowedRecallName(item.name))
        .sort((a, b) => b.score - a.score || b.lexical - a.lexical)
        .slice(0, limit)
      return { files: rankedOnly, segments: [], resources: [], mode: 'sqlite-fts5' }
    }

    const embExpr = hasEmbeddingCol ? 'embedding' : 'NULL AS embedding'
    const allFiles = latestRowsByName(db.prepare(`
      SELECT id, name, ${trackExpr}, ${descExpr}, ${contentExpr}, ${embExpr}, ${updatedExpr}
      FROM memu_recall_files
      ORDER BY name, updated_at DESC, id DESC
    `).all())

    const simScores = new Map()
    const bestSegments = new Map()
    const fileRawBlobs = new Map()
    if (qVec) {
      let dimMismatches = 0
      let mismatchedDim = null
      const idToName = new Map()
      for (const row of allFiles) {
        const name = String(row.name)
        if (!isAllowedRecallName(name)) continue
        const numId = Number(row.id)
        idToName.set(numId, name)
        if (row.embedding) fileRawBlobs.set(numId, row.embedding)
        const vec = decodeFloat32Vector(row.embedding)
        if (vec) {
          if (vec.length !== qVec.length) {
            dimMismatches += 1
            mismatchedDim = vec.length
            continue
          }
          const sim = cosineSimilarity(qVec, vec)
          if (Number.isFinite(sim) && sim > (simScores.get(name) ?? -Infinity)) {
            simScores.set(name, sim)
          }
        }
      }
      const hasSegTable = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memu_recall_file_segments'").get())
      if (hasSegTable && idToName.size > 0) {
        const segCols = tableColumns(db, 'memu_recall_file_segments')
        if (segCols.has('embedding')) {
          const segContentExpr = segCols.has('content') ? 'content' : "'' AS content"
          const segs = db.prepare(`SELECT recall_file_id, ${segContentExpr}, embedding FROM memu_recall_file_segments WHERE embedding IS NOT NULL`).all()
          for (const seg of segs) {
            const fileId = Number(seg.recall_file_id)
            const name = idToName.get(fileId)
            if (!name) continue
            const parentBlob = fileRawBlobs.get(fileId)
            if (parentBlob && ArrayBuffer.isView(parentBlob) && ArrayBuffer.isView(seg.embedding)
              && parentBlob.byteLength === seg.embedding.byteLength
              && Buffer.compare(
                Buffer.from(parentBlob.buffer, parentBlob.byteOffset, parentBlob.byteLength),
                Buffer.from(seg.embedding.buffer, seg.embedding.byteOffset, seg.embedding.byteLength),
              ) === 0) {
              continue
            }
            const vec = decodeFloat32Vector(seg.embedding)
            if (!vec) continue
            if (vec.length !== qVec.length) {
              dimMismatches += 1
              mismatchedDim = vec.length
              continue
            }
            const sim = cosineSimilarity(qVec, vec)
            if (!Number.isFinite(sim)) continue
            if (sim > (simScores.get(name) ?? -Infinity)) {
              simScores.set(name, sim)
              bestSegments.set(name, { name, content: String(seg.content || ''), similarity: sim })
            }
          }
        }
      }
      if (dimMismatches > 0) {
        const err = new Error(`vector dimension mismatch: query has ${qVec.length} dims, stored index has ${mismatchedDim} dims`)
        err.code = 'MEMU_VECTOR_DIMENSION_MISMATCH'
        throw err
      }
    }

    const byName = new Map()
    for (const row of allFiles) {
      const name = String(row.name)
      if (!isAllowedRecallName(name)) continue
      const ftsScore = ftsScores.get(name) ?? 0
      const hasSim = simScores.has(name)
      const similarity = hasSim ? simScores.get(name) : null
      if (ftsScore <= 0 && (!hasSim || similarity <= 0)) continue
      let score
      if (qVec) {
        const simNorm = similarity !== null ? Math.max(0, similarity) : 0
        const ftsNorm = ftsScore > 0 ? ftsScore / (ftsScore + 4) : 0
        score = simNorm * 0.7 + ftsNorm * 0.3
      } else {
        score = ftsScore
      }
      byName.set(name, {
        name,
        track: String(row.track || 'memory'),
        description: String(row.description || ''),
        content: String(row.content || ''),
        score,
        similarity,
        lexical: ftsScore,
      })
    }

    const ranked = [...byName.values()]
      .sort((a, b) => b.score - a.score || (b.similarity ?? -1) - (a.similarity ?? -1) || b.lexical - a.lexical)
      .slice(0, limit)
    const segments = ranked
      .map((item) => bestSegments.get(item.name))
      .filter(Boolean)
    return {
      files: ranked,
      segments,
      resources: [],
      mode: qVec ? 'hybrid-sqlite-fts5-vector' : 'sqlite-fts5',
    }
  }) || { files: [], segments: [], resources: [], mode: 'sqlite-fts5' }
}

export function listRecallFiles(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return { recall_files: [] }
  return withSqliteDb(dbPath, { readOnly: true, create: false }, (db) => {
    const fileCols = tableColumns(db, 'memu_recall_files')
    if (!fileCols.size) return { recall_files: [] }
    const trackExpr = fileCols.has('track') ? 'track' : "'memory' AS track"
    const descExpr = fileCols.has('description') ? 'description' : "'' AS description"
    const contentExpr = fileCols.has('content') ? 'content' : "'' AS content"
    const updatedExpr = fileCols.has('updated_at') ? 'updated_at' : "'' AS updated_at"
    const hasEmbExpr = fileCols.has('embedding') ? 'CASE WHEN embedding IS NOT NULL THEN 1 ELSE 0 END AS has_embedding' : '0 AS has_embedding'
    const rows = latestRowsByName(db.prepare(`
      SELECT id, name, ${trackExpr}, ${descExpr}, ${contentExpr}, ${hasEmbExpr}, ${updatedExpr}
      FROM memu_recall_files
      ORDER BY name, updated_at DESC, id DESC
    `).all())
    return {
      recall_files: rows.map((row) => ({
        name: String(row.name),
        track: String(row.track || 'memory'),
        description: String(row.description || ''),
        content: String(row.content || ''),
        hasEmbedding: Number(row.has_embedding) === 1,
      })),
    }
  }) || { recall_files: [] }
}

export function forgetRecallFile(dbPath, name) {
  if (!dbPath || !fs.existsSync(dbPath)) return { deleted: 0, segments: 0, missing: true }
  return withSqliteDb(dbPath, { readOnly: false, create: false }, (db) => {
    const fileCols = tableColumns(db, 'memu_recall_files')
    if (!fileCols.size) return { deleted: 0, segments: 0 }
    const ids = db.prepare('SELECT id FROM memu_recall_files WHERE name = ?').all(String(name)).map((r) => Number(r.id))
    let segments = 0
    const hasSeg = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memu_recall_file_segments'").get())
    const hasFts = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memu_fts'").get())
    db.exec('BEGIN IMMEDIATE')
    try {
      if (hasSeg) {
        const delSeg = db.prepare('DELETE FROM memu_recall_file_segments WHERE recall_file_id = ?')
        for (const id of ids) segments += Number(delSeg.run(id).changes || 0)
      }
      if (hasFts) db.prepare('DELETE FROM memu_fts WHERE name = ?').run(String(name))
      const deleted = Number(db.prepare('DELETE FROM memu_recall_files WHERE name = ?').run(String(name)).changes || 0)
      db.exec('COMMIT')
      return { deleted, segments }
    } catch (error) {
      try { db.exec('ROLLBACK') } catch {}
      throw error
    }
  }) || { deleted: 0, segments: 0, missing: true }
}

// ---------------------------------------- unified mirror & JSON migration

function ensureUnifiedSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memu_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memu_file_sync (
      rel_path TEXT PRIMARY KEY,
      mtime_ms REAL NOT NULL,
      ctime_ms REAL NOT NULL DEFAULT 0,
      size INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memu_state_kv (
      key TEXT PRIMARY KEY,
      json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memu_entries (
      scope TEXT NOT NULL,
      library_id TEXT NOT NULL,
      id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      layer TEXT NOT NULL DEFAULT 'long_term',
      domain TEXT NOT NULL DEFAULT 'general',
      visibility TEXT NOT NULL DEFAULT 'shared',
      updated_at TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      json TEXT NOT NULL,
      PRIMARY KEY (scope, library_id, id)
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS memu_entries_fts USING fts5(
      scope UNINDEXED,
      library_id UNINDEXED,
      id UNINDEXED,
      title_tokens,
      body_tokens,
      tokenize = '${FTS_TOKENIZER}'
    );
    CREATE TABLE IF NOT EXISTS memu_lexicon (
      library_id TEXT NOT NULL,
      term_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      term TEXT NOT NULL DEFAULT '',
      aliases_text TEXT NOT NULL DEFAULT '',
      definition TEXT NOT NULL DEFAULT '',
      json TEXT NOT NULL,
      PRIMARY KEY (library_id, term_id)
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS memu_lexicon_fts USING fts5(
      library_id UNINDEXED,
      term_id UNINDEXED,
      surface_tokens,
      body_tokens,
      tokenize = '${FTS_TOKENIZER}'
    );
  `)
  const syncCols = tableColumns(db, 'memu_file_sync')
  addColumnIfMissing(db, 'memu_file_sync', syncCols, 'ctime_ms', 'REAL NOT NULL DEFAULT 0')
  const verRow = db.prepare("SELECT value FROM memu_meta WHERE key = 'unified_schema_version'").get()
  if (String(verRow?.value || '') !== UNIFIED_SCHEMA_VERSION) {
    // Purge non-active entries from FTS5 created by older development schemas.
    const inactiveRows = db.prepare("SELECT scope, library_id, id FROM memu_entries WHERE status IN ('archived', 'suppressed', 'pending_review')").all()
    if (inactiveRows.length) {
      const delInactiveFts = db.prepare('DELETE FROM memu_entries_fts WHERE scope = ? AND library_id = ? AND id = ?')
      for (const r of inactiveRows) delInactiveFts.run(String(r.scope), String(r.library_id), String(r.id))
    }
    db.prepare("INSERT OR REPLACE INTO memu_meta(key, value) VALUES ('unified_schema_version', ?)").run(UNIFIED_SCHEMA_VERSION)
  }
  db.prepare("INSERT OR REPLACE INTO memu_meta(key, value) VALUES ('engine', 'builtin-sqlite-fts5')").run()
}

function statFileIfRegular(filePath) {
  try {
    const stat = fs.lstatSync(filePath)
    return stat.isFile() && !stat.isSymbolicLink() ? stat : null
  } catch {
    return null
  }
}

function readValidJsonQuiet(filePath) {
  const stat = statFileIfRegular(filePath)
  if (!stat) return null
  try {
    const value = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? { value, stat } : null
  } catch {
    return null
  }
}

function loadSyncedCacheForScope(db, dbPath, scope, libraryId) {
  const cacheKey = indexCacheKey(dbPath, scope, libraryId)
  let map = syncedIndexCache.get(cacheKey)
  if (map) return map
  map = new Map()
  const rows = db.prepare('SELECT id, status, visibility, title, content, json FROM memu_entries WHERE scope = ? AND library_id = ?').all(scope, libraryId)
  if (!rows.length) {
    syncedIndexCache.set(cacheKey, map)
    return map
  }
  const ftsRowids = new Map(
    db.prepare('SELECT rowid AS fts_rowid, id FROM memu_entries_fts WHERE scope = ? AND library_id = ?')
      .all(scope, libraryId)
      .map((r) => [String(r.id), Number(r.fts_rowid)]),
  )
  for (const row of rows) {
    const id = String(row.id)
    const title = String(row.title || '')
    const content = String(row.content || '')
    const ftsRowid = ftsRowids.has(id) ? ftsRowids.get(id) : null
    map.set(id, {
      json: String(row.json || ''),
      ftsKey: `${title}\u0000${content}`,
      inFts: ftsRowid !== null,
      ftsRowid,
      visibility: String(row.visibility || 'shared'),
    })
  }
  syncedIndexCache.set(cacheKey, map)
  return map
}

function fileSyncRowMatchesStat(row, stat) {
  if (!row || !stat) return false
  if (Number(row.mtime_ms) !== stat.mtimeMs || Number(row.size) !== stat.size) return false
  const rowCtime = Number(row.ctime_ms || 0)
  if (rowCtime > 0 && stat.ctimeMs > 0 && rowCtime !== stat.ctimeMs) return false
  return true
}

function writeIndexIntoDb(db, scope, libraryId, index, { dbPath = '', observationOnly = false, changedIds = null } = {}) {
  const entries = index?.entries && typeof index.entries === 'object' && !Array.isArray(index.entries) ? index.entries : {}
  const prevMap = dbPath ? loadSyncedCacheForScope(db, dbPath, scope, libraryId) : null

  const changedSet = Array.isArray(changedIds) && changedIds.length ? new Set(changedIds) : null
  let subsetValid = Boolean(prevMap && prevMap.size > 0)
  if (subsetValid && (observationOnly || changedSet)) {
    for (const [id, entry] of Object.entries(entries)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      if (!prevMap.has(id) && (observationOnly || !changedSet?.has(id))) {
        subsetValid = false
        break
      }
    }
    if (subsetValid && observationOnly) {
      for (const oldId of prevMap.keys()) {
        const cur = entries[oldId]
        if (!cur || typeof cur !== 'object' || Array.isArray(cur)) {
          subsetValid = false
          break
        }
      }
    }
  }

  if (observationOnly && subsetValid) {
    const updJsonOnly = db.prepare('UPDATE memu_entries SET json = ? WHERE scope = ? AND library_id = ? AND id = ?')
    const updVisAndJson = db.prepare('UPDATE memu_entries SET visibility = ?, json = ? WHERE scope = ? AND library_id = ? AND id = ?')
    const targets = changedSet ? changedIds : Object.keys(entries)
    for (const id of targets) {
      const entry = entries[id]
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const prev = prevMap.get(id)
      if (!prev) continue
      const nextJson = JSON.stringify(entry)
      const normVis = normalizedEntryVisibility(entry)
      if (prev.json === nextJson && prev.visibility === normVis) continue
      if (prev.visibility !== normVis) {
        updVisAndJson.run(normVis, nextJson, scope, libraryId, id)
        prev.visibility = normVis
      } else {
        updJsonOnly.run(nextJson, scope, libraryId, id)
      }
      prev.json = nextJson
    }
    return
  }

  if (!prevMap || prevMap.size === 0) {
    db.prepare('DELETE FROM memu_entries WHERE scope = ? AND library_id = ?').run(scope, libraryId)
    db.prepare('DELETE FROM memu_entries_fts WHERE scope = ? AND library_id = ?').run(scope, libraryId)
    const insEntry = db.prepare(`
      INSERT INTO memu_entries (scope, library_id, id, status, layer, domain, visibility, updated_at, title, content, json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const insFts = db.prepare(`
      INSERT INTO memu_entries_fts (scope, library_id, id, title_tokens, body_tokens)
      VALUES (?, ?, ?, ?, ?)
    `)
    const freshMap = new Map()
    for (const [id, entry] of Object.entries(entries)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const title = String(entry.title || '')
      const content = String(entry.content || '')
      const jsonStr = JSON.stringify(entry)
      const normVis = normalizedEntryVisibility(entry)
      const inFts = isFtsIndexableEntry(entry)
      insEntry.run(
        scope,
        libraryId,
        id,
        String(entry.status || 'active'),
        String(entry.layer || 'long_term'),
        String(entry.domain || 'general'),
        normVis,
        String(entry.updatedAt || entry.createdAt || ''),
        title,
        content,
        jsonStr,
      )
      let ftsRowid = null
      if (inFts) {
        const res = insFts.run(scope, libraryId, id, tokenizeForFts(title), tokenizeForFts(content))
        ftsRowid = Number(res.lastInsertRowid)
      }
      freshMap.set(id, { json: jsonStr, ftsKey: `${title}\u0000${content}`, inFts, ftsRowid, visibility: normVis })
    }
    if (dbPath) syncedIndexCache.set(indexCacheKey(dbPath, scope, libraryId), freshMap)
    return
  }

  const upsertEntry = db.prepare(`
    INSERT OR REPLACE INTO memu_entries (scope, library_id, id, status, layer, domain, visibility, updated_at, title, content, json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const delEntry = db.prepare('DELETE FROM memu_entries WHERE scope = ? AND library_id = ? AND id = ?')
  const delFtsByRowid = db.prepare('DELETE FROM memu_entries_fts WHERE rowid = ?')
  const delFtsOne = db.prepare('DELETE FROM memu_entries_fts WHERE scope = ? AND library_id = ? AND id = ?')
  const insFts = db.prepare(`
    INSERT INTO memu_entries_fts (scope, library_id, id, title_tokens, body_tokens)
    VALUES (?, ?, ?, ?, ?)
  `)
  const removeFtsRow = (id, prev) => {
    if (prev && Number.isInteger(prev.ftsRowid)) delFtsByRowid.run(prev.ftsRowid)
    else delFtsOne.run(scope, libraryId, id)
  }

  for (const [oldId, prev] of [...prevMap.entries()]) {
    const cur = entries[oldId]
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) {
      delEntry.run(scope, libraryId, oldId)
      if (prev.inFts) removeFtsRow(oldId, prev)
      prevMap.delete(oldId)
    }
  }

  const scanIds = subsetValid && changedSet
    ? changedIds
    : Object.keys(entries)

  for (const id of scanIds) {
    const entry = entries[id]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const jsonStr = JSON.stringify(entry)
    const normVis = normalizedEntryVisibility(entry)
    const prev = prevMap.get(id)
    if (prev && prev.json === jsonStr && prev.visibility === normVis) continue
    const title = String(entry.title || '')
    const content = String(entry.content || '')
    const ftsKey = `${title}\u0000${content}`
    const nextInFts = isFtsIndexableEntry(entry)

    upsertEntry.run(
      scope,
      libraryId,
      id,
      String(entry.status || 'active'),
      String(entry.layer || 'long_term'),
      String(entry.domain || 'general'),
      normVis,
      String(entry.updatedAt || entry.createdAt || ''),
      title,
      content,
      jsonStr,
    )

    let nextFtsRowid = prev?.ftsRowid ?? null
    if (!prev) {
      if (nextInFts) {
        const res = insFts.run(scope, libraryId, id, tokenizeForFts(title), tokenizeForFts(content))
        nextFtsRowid = Number(res.lastInsertRowid)
      }
    } else if (prev.inFts && !nextInFts) {
      removeFtsRow(id, prev)
      nextFtsRowid = null
    } else if (!prev.inFts && nextInFts) {
      const res = insFts.run(scope, libraryId, id, tokenizeForFts(title), tokenizeForFts(content))
      nextFtsRowid = Number(res.lastInsertRowid)
    } else if (nextInFts && prev.ftsKey !== ftsKey) {
      removeFtsRow(id, prev)
      const res = insFts.run(scope, libraryId, id, tokenizeForFts(title), tokenizeForFts(content))
      nextFtsRowid = Number(res.lastInsertRowid)
    }
    prevMap.set(id, { json: jsonStr, ftsKey, inFts: nextInFts, ftsRowid: nextFtsRowid, visibility: normVis })
  }
}

function loadSyncedLexiconCache(db, dbPath, libraryId) {
  const cacheKey = lexiconCacheKey(dbPath, libraryId)
  let map = syncedLexiconCache.get(cacheKey)
  if (map) return map
  map = new Map()
  const rows = db.prepare('SELECT term_id, term, aliases_text, definition, json FROM memu_lexicon WHERE library_id = ?').all(libraryId)
  if (!rows.length) {
    syncedLexiconCache.set(cacheKey, map)
    return map
  }
  const ftsRowids = new Map(
    db.prepare('SELECT rowid AS fts_rowid, term_id FROM memu_lexicon_fts WHERE library_id = ?')
      .all(libraryId)
      .map((r) => [String(r.term_id), Number(r.fts_rowid)]),
  )
  for (const row of rows) {
    const termId = String(row.term_id)
    map.set(termId, {
      json: String(row.json || ''),
      ftsKey: `${String(row.term || '')}\u0000${String(row.aliases_text || '')}\u0000${String(row.definition || '')}`,
      ftsRowid: ftsRowids.has(termId) ? ftsRowids.get(termId) : null,
    })
  }
  syncedLexiconCache.set(cacheKey, map)
  return map
}

function writeLexiconIntoDb(db, libraryId, data, { dbPath = '' } = {}) {
  const terms = data?.terms && typeof data.terms === 'object' && !Array.isArray(data.terms) ? data.terms : {}
  const prevMap = dbPath ? loadSyncedLexiconCache(db, dbPath, libraryId) : null
  if (!prevMap || prevMap.size === 0) {
    db.prepare('DELETE FROM memu_lexicon WHERE library_id = ?').run(libraryId)
    db.prepare('DELETE FROM memu_lexicon_fts WHERE library_id = ?').run(libraryId)
    const insTerm = db.prepare(`
      INSERT INTO memu_lexicon (library_id, term_id, status, term, aliases_text, definition, json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    const insFts = db.prepare(`
      INSERT INTO memu_lexicon_fts (library_id, term_id, surface_tokens, body_tokens)
      VALUES (?, ?, ?, ?)
    `)
    const freshMap = new Map()
    for (const [termId, entry] of Object.entries(terms)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const term = String(entry.term || '')
      const aliases = Array.isArray(entry.aliases) ? entry.aliases.map(String).join(' ') : ''
      const definition = String(entry.definition || entry.meaning || entry.content || '')
      const jsonStr = JSON.stringify(entry)
      insTerm.run(libraryId, termId, String(entry.status || 'active'), term, aliases, definition, jsonStr)
      const res = insFts.run(libraryId, termId, tokenizeForFts(`${term} ${aliases}`), tokenizeForFts(definition))
      freshMap.set(termId, { json: jsonStr, ftsKey: `${term}\u0000${aliases}\u0000${definition}`, ftsRowid: Number(res.lastInsertRowid) })
    }
    if (dbPath) syncedLexiconCache.set(lexiconCacheKey(dbPath, libraryId), freshMap)
    return
  }

  const upsertTerm = db.prepare(`
    INSERT OR REPLACE INTO memu_lexicon (library_id, term_id, status, term, aliases_text, definition, json)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  const delTerm = db.prepare('DELETE FROM memu_lexicon WHERE library_id = ? AND term_id = ?')
  const delFtsByRowid = db.prepare('DELETE FROM memu_lexicon_fts WHERE rowid = ?')
  const delFtsOne = db.prepare('DELETE FROM memu_lexicon_fts WHERE library_id = ? AND term_id = ?')
  const insFts = db.prepare(`
    INSERT INTO memu_lexicon_fts (library_id, term_id, surface_tokens, body_tokens)
    VALUES (?, ?, ?, ?)
  `)
  for (const [oldId, prev] of [...prevMap.entries()]) {
    const cur = terms[oldId]
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) {
      delTerm.run(libraryId, oldId)
      if (Number.isInteger(prev?.ftsRowid)) delFtsByRowid.run(prev.ftsRowid)
      else delFtsOne.run(libraryId, oldId)
      prevMap.delete(oldId)
    }
  }
  for (const [termId, entry] of Object.entries(terms)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const jsonStr = JSON.stringify(entry)
    const prev = prevMap.get(termId)
    if (prev && prev.json === jsonStr) continue
    const term = String(entry.term || '')
    const aliases = Array.isArray(entry.aliases) ? entry.aliases.map(String).join(' ') : ''
    const definition = String(entry.definition || entry.meaning || entry.content || '')
    const ftsKey = `${term}\u0000${aliases}\u0000${definition}`
    upsertTerm.run(libraryId, termId, String(entry.status || 'active'), term, aliases, definition, jsonStr)
    let ftsRowid = prev?.ftsRowid ?? null
    if (!prev) {
      const res = insFts.run(libraryId, termId, tokenizeForFts(`${term} ${aliases}`), tokenizeForFts(definition))
      ftsRowid = Number(res.lastInsertRowid)
    } else if (prev.ftsKey !== ftsKey) {
      if (Number.isInteger(prev.ftsRowid)) delFtsByRowid.run(prev.ftsRowid)
      else delFtsOne.run(libraryId, termId)
      const res = insFts.run(libraryId, termId, tokenizeForFts(`${term} ${aliases}`), tokenizeForFts(definition))
      ftsRowid = Number(res.lastInsertRowid)
    }
    prevMap.set(termId, { json: jsonStr, ftsKey, ftsRowid })
  }
}

function writeStateIntoDb(db, stateObj, { dbPath = '' } = {}) {
  if (!stateObj || typeof stateObj !== 'object' || Array.isArray(stateObj)) return
  const resolvedDb = dbPath ? path.resolve(dbPath) : ''
  let prevState = resolvedDb ? syncedStateCache.get(resolvedDb) : null
  if (resolvedDb && !prevState) {
    prevState = new Map(db.prepare('SELECT key, json FROM memu_state_kv').all().map((r) => [String(r.key), String(r.json || '')]))
    syncedStateCache.set(resolvedDb, prevState)
  }
  const now = new Date().toISOString()
  const existingKeys = prevState
    ? new Set(prevState.keys())
    : new Set(db.prepare('SELECT key FROM memu_state_kv').all().map((r) => String(r.key)))
  const upsert = db.prepare('INSERT OR REPLACE INTO memu_state_kv (key, json, updated_at) VALUES (?, ?, ?)')
  const delKey = db.prepare('DELETE FROM memu_state_kv WHERE key = ?')
  for (const [key, value] of Object.entries(stateObj)) {
    if (value === undefined) continue
    const jsonStr = JSON.stringify(value)
    existingKeys.delete(key)
    if (prevState && prevState.get(key) === jsonStr) continue
    upsert.run(key, jsonStr, now)
    if (prevState) prevState.set(key, jsonStr)
  }
  for (const staleKey of existingKeys) {
    delKey.run(staleKey)
    if (prevState) prevState.delete(staleKey)
  }
}

function isExcludedIndexFile(fileName) {
  if (!fileName.endsWith('.json')) return true
  if (fileName === 'vector-active.json' || fileName === 'global.json') return true
  if (fileName.endsWith('.entities.json')) return true
  if (fileName.endsWith('.deleted.json')) return true
  if (fileName.endsWith('.link-suppression.json')) return true
  if (fileName.endsWith('.imports.json')) return true
  if (fileName.endsWith('.adj.json')) return true
  if (fileName.endsWith('.social.json')) return true
  if (fileName.endsWith('.media.json')) return true
  if (fileName.endsWith('.stats.json')) return true
  if (fileName.endsWith('.anchor-candidates.json')) return true
  if (fileName.endsWith('.anchor-reviews.json')) return true
  const base = fileName.slice(0, -'.json'.length)
  return !isSafeId(base)
}

/**
 * Smooth, non-destructive JSON -> SQLite mirror migration.
 * Never throws, never modifies or quarantines any .json file on disk, and skips
 * corrupt/unreadable JSON files so existing fail-closed JSON guards stay intact.
 */
export function ensureJsonMigratedToSqlite({ root = dataDir(), force = false } = {}) {
  const resolvedRoot = resolveRoot(root)
  if (!force && migratedRoots.get(resolvedRoot) === true) {
    return { skipped: true, path: unifiedSqlitePath(resolvedRoot) }
  }
  const dbPath = unifiedSqlitePath(resolvedRoot)
  if (force) clearCachesForDb(dbPath)
  try {
    const summary = withSqliteDb(dbPath, { readOnly: false, create: true }, (db) => {
      ensureUnifiedSchema(db)
      const existingRows = db.prepare('SELECT rel_path, mtime_ms, ctime_ms, size FROM memu_file_sync').all()
      const synced = new Map(existingRows.map((row) => [String(row.rel_path), {
        mtimeMs: Number(row.mtime_ms),
        ctimeMs: Number(row.ctime_ms || 0),
        size: Number(row.size),
      }]))
      const seen = new Set()
      let migrated = 0
      let removed = 0

      const upsertSync = db.prepare('INSERT OR REPLACE INTO memu_file_sync (rel_path, mtime_ms, ctime_ms, size) VALUES (?, ?, ?, ?)')
      const deleteSync = db.prepare('DELETE FROM memu_file_sync WHERE rel_path = ?')

      const candidates = []
      const stateFile = path.join(resolvedRoot, 'state.json')
      if (statFileIfRegular(stateFile)) candidates.push({ kind: 'state', relPath: 'state.json', fullPath: stateFile })

      const idxDir = trustedMirrorDir(resolvedRoot, 'index')
      if (idxDir) {
        const globalFile = path.join(idxDir, 'global.json')
        if (statFileIfRegular(globalFile)) candidates.push({ kind: 'global', relPath: 'index/global.json', fullPath: globalFile })
        try {
          for (const name of fs.readdirSync(idxDir)) {
            if (isExcludedIndexFile(name)) continue
            const libraryId = name.slice(0, -'.json'.length)
            const fullPath = path.join(idxDir, name)
            if (statFileIfRegular(fullPath)) candidates.push({ kind: 'private', libraryId, relPath: `index/${name}`, fullPath })
          }
        } catch {}
      }

      const lexDir = trustedMirrorDir(resolvedRoot, 'lexicon')
      if (lexDir) {
        try {
          for (const name of fs.readdirSync(lexDir)) {
            if (!name.endsWith('.json')) continue
            const libraryId = name.slice(0, -'.json'.length)
            if (!isSafeId(libraryId)) continue
            const fullPath = path.join(lexDir, name)
            if (statFileIfRegular(fullPath)) candidates.push({ kind: 'lexicon', libraryId, relPath: `lexicon/${name}`, fullPath })
          }
        } catch {}
      }

      db.exec('BEGIN IMMEDIATE')
      try {
        for (const item of candidates) {
          seen.add(item.relPath)
          const stat = statFileIfRegular(item.fullPath)
          if (!stat) continue
          const prev = synced.get(item.relPath)
          if (!force && prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size
            && (!prev.ctimeMs || prev.ctimeMs === stat.ctimeMs)) continue
          const parsed = readValidJsonQuiet(item.fullPath)
          if (!parsed) continue
          if (item.kind === 'state') {
            writeStateIntoDb(db, parsed.value, { dbPath })
          } else if (item.kind === 'global') {
            if (!parsed.value.entries || typeof parsed.value.entries !== 'object' || Array.isArray(parsed.value.entries)) continue
            writeIndexIntoDb(db, 'global', '', parsed.value, { dbPath })
          } else if (item.kind === 'private') {
            if (!parsed.value.entries || typeof parsed.value.entries !== 'object' || Array.isArray(parsed.value.entries)) continue
            writeIndexIntoDb(db, 'private', item.libraryId, parsed.value, { dbPath })
          } else if (item.kind === 'lexicon') {
            if (!parsed.value.terms || typeof parsed.value.terms !== 'object' || Array.isArray(parsed.value.terms)) continue
            writeLexiconIntoDb(db, item.libraryId, parsed.value, { dbPath })
          }
          upsertSync.run(item.relPath, parsed.stat.mtimeMs, parsed.stat.ctimeMs, parsed.stat.size)
          migrated += 1
        }
        for (const relPath of synced.keys()) {
          if (seen.has(relPath)) continue
          if (relPath === 'index/global.json') {
            db.prepare("DELETE FROM memu_entries WHERE scope = 'global'").run()
            db.prepare("DELETE FROM memu_entries_fts WHERE scope = 'global'").run()
            syncedIndexCache.delete(indexCacheKey(dbPath, 'global', ''))
          } else if (relPath.startsWith('index/') && relPath.endsWith('.json')) {
            const libraryId = relPath.slice('index/'.length, -'.json'.length)
            db.prepare("DELETE FROM memu_entries WHERE scope = 'private' AND library_id = ?").run(libraryId)
            db.prepare("DELETE FROM memu_entries_fts WHERE scope = 'private' AND library_id = ?").run(libraryId)
            syncedIndexCache.delete(indexCacheKey(dbPath, 'private', libraryId))
          } else if (relPath.startsWith('lexicon/') && relPath.endsWith('.json')) {
            const libraryId = relPath.slice('lexicon/'.length, -'.json'.length)
            db.prepare('DELETE FROM memu_lexicon WHERE library_id = ?').run(libraryId)
            db.prepare('DELETE FROM memu_lexicon_fts WHERE library_id = ?').run(libraryId)
            syncedLexiconCache.delete(lexiconCacheKey(dbPath, libraryId))
          }
          deleteSync.run(relPath)
          removed += 1
        }
        db.prepare("INSERT OR REPLACE INTO memu_meta(key, value) VALUES ('last_sync_at', ?)").run(new Date().toISOString())
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch {}
        throw error
      }
      return { ok: true, migrated, removed, totalCandidates: candidates.length, path: dbPath }
    })
    migratedRoots.set(resolvedRoot, true)
    return summary
  } catch (error) {
    clearCachesForDb(dbPath)
    warn(`sqlite mirror migration skipped: ${error?.message || error}`)
    return { ok: false, error: String(error?.message || error), path: dbPath }
  }
}

export function syncIndexToSqlite(scope, libraryId, index, { relPath = null, root = dataDir(), observationOnly = false, changedIds = null, preWriteStat = null } = {}) {
  const resolvedRoot = resolveRoot(root)
  const dbPath = unifiedSqlitePath(resolvedRoot)
  const normalizedLib = scope === 'global' ? '' : String(libraryId || '')
  const rel = relPath || (scope === 'global' ? 'index/global.json' : `index/${libraryId}.json`)
  try {
    const stat = statFileIfRegular(path.join(resolvedRoot, rel.split('/').join(path.sep)))
    withSqliteDb(dbPath, { readOnly: false, create: true }, (db) => {
      ensureUnifiedSchema(db)
      db.exec('BEGIN IMMEDIATE')
      try {
        let effectiveObsOnly = observationOnly
        let effectiveChangedIds = changedIds
        if (preWriteStat) {
          const syncRow = db.prepare('SELECT mtime_ms, ctime_ms, size FROM memu_file_sync WHERE rel_path = ?').get(rel)
          if (!fileSyncRowMatchesStat(syncRow, preWriteStat)) {
            syncedIndexCache.delete(indexCacheKey(dbPath, scope, normalizedLib))
            effectiveObsOnly = false
            effectiveChangedIds = null
          }
        }
        writeIndexIntoDb(db, scope, normalizedLib, index, {
          dbPath,
          observationOnly: effectiveObsOnly,
          changedIds: effectiveChangedIds,
        })
        if (stat) {
          db.prepare('INSERT OR REPLACE INTO memu_file_sync (rel_path, mtime_ms, ctime_ms, size) VALUES (?, ?, ?, ?)')
            .run(rel, stat.mtimeMs, stat.ctimeMs, stat.size)
        }
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch {}
        throw error
      }
    })
  } catch {
    syncedIndexCache.delete(indexCacheKey(dbPath, scope, normalizedLib))
  }
}

export function syncLexiconToSqlite(libraryId, data, { relPath = null, root = dataDir() } = {}) {
  const resolvedRoot = resolveRoot(root)
  const dbPath = unifiedSqlitePath(resolvedRoot)
  const normalizedLib = String(libraryId || '')
  const rel = relPath || `lexicon/${libraryId}.json`
  try {
    const stat = statFileIfRegular(path.join(resolvedRoot, rel.split('/').join(path.sep)))
    withSqliteDb(dbPath, { readOnly: false, create: true }, (db) => {
      ensureUnifiedSchema(db)
      db.exec('BEGIN IMMEDIATE')
      try {
        writeLexiconIntoDb(db, normalizedLib, data, { dbPath })
        if (stat) {
          db.prepare('INSERT OR REPLACE INTO memu_file_sync (rel_path, mtime_ms, ctime_ms, size) VALUES (?, ?, ?, ?)')
            .run(rel, stat.mtimeMs, stat.ctimeMs, stat.size)
        }
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch {}
        throw error
      }
    })
  } catch {
    syncedLexiconCache.delete(lexiconCacheKey(dbPath, normalizedLib))
  }
}

export function syncStateToSqlite(stateObj, { root = dataDir() } = {}) {
  const resolvedRoot = resolveRoot(root)
  const dbPath = unifiedSqlitePath(resolvedRoot)
  try {
    const stat = statFileIfRegular(path.join(resolvedRoot, 'state.json'))
    withSqliteDb(dbPath, { readOnly: false, create: true }, (db) => {
      ensureUnifiedSchema(db)
      db.exec('BEGIN IMMEDIATE')
      try {
        writeStateIntoDb(db, stateObj, { dbPath })
        if (stat) {
          db.prepare('INSERT OR REPLACE INTO memu_file_sync (rel_path, mtime_ms, ctime_ms, size) VALUES (?, ?, ?, ?)')
            .run('state.json', stat.mtimeMs, stat.ctimeMs, stat.size)
        }
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch {}
        throw error
      }
    })
  } catch {
    syncedStateCache.delete(path.resolve(dbPath))
  }
}

export function removeLibraryFromSqlite(libraryId, { root = dataDir() } = {}) {
  const id = String(libraryId)
  if (!isSafeId(id)) return
  const resolvedRoot = resolveRoot(root)
  const dbPath = unifiedSqlitePath(resolvedRoot)
  const lexiconFile = path.join(resolvedRoot, 'lexicon', `${id}.json`)
  const keepLexicon = Boolean(statFileIfRegular(lexiconFile))
  syncedIndexCache.delete(indexCacheKey(dbPath, 'private', id))
  if (!keepLexicon) syncedLexiconCache.delete(lexiconCacheKey(dbPath, id))
  if (!fs.existsSync(dbPath)) return
  try {
    withSqliteDb(dbPath, { readOnly: false, create: false }, (db) => {
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare("DELETE FROM memu_entries WHERE scope = 'private' AND library_id = ?").run(id)
        db.prepare("DELETE FROM memu_entries_fts WHERE scope = 'private' AND library_id = ?").run(id)
        if (!keepLexicon) {
          db.prepare('DELETE FROM memu_lexicon WHERE library_id = ?').run(id)
          db.prepare('DELETE FROM memu_lexicon_fts WHERE library_id = ?').run(id)
          db.prepare('DELETE FROM memu_file_sync WHERE rel_path IN (?, ?)').run(`index/${id}.json`, `lexicon/${id}.json`)
        } else {
          db.prepare('DELETE FROM memu_file_sync WHERE rel_path = ?').run(`index/${id}.json`)
        }
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch {}
        throw error
      }
    })
  } catch {}
}

function ensureSingleJsonFileSynced(resolvedRoot, dbPath, scope, libraryId) {
  const rel = scope === 'global' ? 'index/global.json' : `index/${libraryId}.json`
  const fullPath = path.join(resolvedRoot, rel.split('/').join(path.sep))
  const stat = statFileIfRegular(fullPath)
  if (!stat) return true
  const inSync = withSqliteDb(dbPath, { readOnly: true, create: false }, (db) => {
    const syncCols = tableColumns(db, 'memu_file_sync')
    if (!syncCols.size) return false
    const hasCtime = syncCols.has('ctime_ms')
    const row = db.prepare(`SELECT mtime_ms, ${hasCtime ? 'ctime_ms' : '0 AS ctime_ms'}, size FROM memu_file_sync WHERE rel_path = ?`).get(rel)
    if (!row) return false
    if (Number(row.mtime_ms) !== stat.mtimeMs || Number(row.size) !== stat.size) return false
    if (hasCtime && Number(row.ctime_ms) > 0 && Number(row.ctime_ms) !== stat.ctimeMs) return false
    return true
  })
  if (inSync) return true
  const parsed = readValidJsonQuiet(fullPath)
  if (!parsed || !parsed.value.entries || typeof parsed.value.entries !== 'object' || Array.isArray(parsed.value.entries)) {
    return false
  }
  try {
    const normalizedLib = scope === 'global' ? '' : String(libraryId || '')
    withSqliteDb(dbPath, { readOnly: false, create: false }, (db) => {
      ensureUnifiedSchema(db)
      db.exec('BEGIN IMMEDIATE')
      try {
        // Force fresh DB diff when an external process bypassed in-memory state.
        syncedIndexCache.delete(indexCacheKey(dbPath, scope, normalizedLib))
        writeIndexIntoDb(db, scope, normalizedLib, parsed.value, { dbPath })
        db.prepare('INSERT OR REPLACE INTO memu_file_sync (rel_path, mtime_ms, ctime_ms, size) VALUES (?, ?, ?, ?)')
          .run(rel, parsed.stat.mtimeMs, parsed.stat.ctimeMs, parsed.stat.size)
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch {}
        throw error
      }
    })
    return true
  } catch {
    return false
  }
}

/**
 * Large-library FTS5 candidate pre-filter. Returns null when the mirror is absent,
 * out-of-sync on a read-only filesystem, or query cannot produce FTS tokens so
 * callers fall back seamlessly to the full eligible subset. Never returns scores
 * for direct ranking (anti-side-channel rule).
 */
export function queryUnifiedEntryCandidates({ scope = 'private', libraryId = '', query, limit = 256, root = dataDir() } = {}) {
  const resolvedRoot = resolveRoot(root)
  const dbPath = unifiedSqlitePath(resolvedRoot)
  if (!fs.existsSync(dbPath)) return null
  const ftsQuery = buildFtsMatchQuery(query)
  if (!ftsQuery) return null
  if (!ensureSingleJsonFileSynced(resolvedRoot, dbPath, scope, libraryId)) return null
  try {
    return withSqliteDb(dbPath, { readOnly: true, create: false }, (db) => {
      const hasFts = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memu_entries_fts'").get())
      if (!hasFts) return null
      const maxRows = Math.max(16, Math.min(2000, Number(limit) || 256))
      const rows = scope === 'global'
        ? db.prepare(`
          SELECT id FROM memu_entries_fts
          WHERE scope = 'global' AND memu_entries_fts MATCH ?
          ORDER BY bm25(memu_entries_fts, 0.0, 0.0, 0.0, 2.5, 1.0)
          LIMIT ?
        `).all(ftsQuery, maxRows)
        : db.prepare(`
          SELECT id FROM memu_entries_fts
          WHERE scope = 'private' AND library_id = ? AND memu_entries_fts MATCH ?
          ORDER BY bm25(memu_entries_fts, 0.0, 0.0, 0.0, 2.5, 1.0)
          LIMIT ?
        `).all(String(libraryId || ''), ftsQuery, maxRows)
      const set = new Set(rows.map((row) => String(row.id)))
      set.truncated = rows.length >= maxRows
      return set
    })
  } catch {
    return null
  }
}

// -------------------------------------------------- native online WAL backup

function sqliteRuntimeVersion() {
  try {
    const db = new DatabaseSync(':memory:')
    try {
      return String(db.prepare('SELECT sqlite_version() AS v').get()?.v || 'unknown')
    } finally {
      db.close()
    }
  } catch {
    return 'unknown'
  }
}

export async function snapshotSqliteDatabase(from, to) {
  if (process.env.DSH_MEMU_BACKUP_NO_SQLITE === '1') {
    return { ok: false, unavailable: true, error: 'builtin node:sqlite backup disabled by DSH_MEMU_BACKUP_NO_SQLITE=1' }
  }
  let source = null
  try {
    ensureDir(path.dirname(to))
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.rmSync(to + suffix, { force: true }) } catch {}
    }
    source = new DatabaseSync(from)
    try { source.exec('PRAGMA busy_timeout = 5000') } catch {}
    if (typeof sqlite.backup === 'function') {
      await sqlite.backup(source, to)
    } else {
      const escaped = to.replace(/'/g, "''")
      source.exec(`VACUUM INTO '${escaped}'`)
    }
    source.close()
    source = null

    if (!fs.existsSync(to) || fs.statSync(to).size <= 0 || !hasSqliteFileHeader(to)) {
      return { ok: false, error: 'snapshot has no SQLite database header' }
    }
    const check = withSqliteDb(to, { readOnly: true, create: false }, (target) => {
      const row = target.prepare('PRAGMA quick_check').get()
      return String(row?.quick_check ?? Object.values(row || {})[0] ?? 'unknown')
    })
    if (check !== 'ok') {
      return { ok: false, error: 'snapshot failed pragma quick_check: ' + String(check).slice(0, 200) }
    }
    for (const suffix of ['-wal', '-shm']) {
      try { fs.rmSync(to + suffix, { force: true }) } catch {}
    }
    return {
      ok: true,
      mode: 'sqlite-backup-api',
      engine: 'builtin-sqlite-fts5',
      via: 'node:sqlite',
      sqlite: sqliteRuntimeVersion(),
      quickCheck: 'ok',
    }
  } catch (error) {
    return { ok: false, error: String(error?.message || error).slice(0, 400) }
  } finally {
    if (source) {
      try { source.close() } catch {}
    }
  }
}

export { indexDir }
