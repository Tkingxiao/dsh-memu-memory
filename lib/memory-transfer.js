import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { dataDir, ensureDir, writeJson, readJson, readFailure, indexDir, librariesDir, isSafeId } from './paths.js'
import { savePrivateIndex, getLibrary, archiveLibrary, deleteLibrary, flushIndexObservations } from './state.js'
import { syncLexiconToSqlite, removeLibraryFromSqlite } from './sqlite-store.js'
import { assertTrustedEntry, isManagedLibraryIndexFile, isManagedVectorFile, MANAGED_LIBRARY_INDEX_SUFFIXES } from './path-safety.js'

export const TRANSFER_SCHEMA = 'dsh.memory-snapshot'
export const TRANSFER_VERSION = 1
export const snapshotHash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const snapshotEnvelope = snapshot => ({ ...snapshot,
  entries: snapshot.entries.map(row => ({ ...row, entry: null })),
  assets: snapshot.assets.map(asset => ({ ...asset, data: null })) })
export function validateTransactionId(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(value)) throw new Error('invalid memory transfer transaction')
  return value
}

const object = value => value && typeof value === 'object' && !Array.isArray(value)

function managedRoots() {
  const root = path.resolve(dataDir())
  return {
    root,
    libraries: path.resolve(librariesDir()),
    index: path.resolve(indexDir()),
    attachments: path.join(root, 'attachments'),
    evidence: path.join(root, 'evidence'),
    lexicon: path.join(root, 'lexicon'),
  }
}

function assertManagedRoots(roots, names, label) {
  for (const name of names) {
    assertTrustedEntry(roots[name], roots.root, { kind: 'directory', label: `${label} ${name}` })
  }
}

function removeTrustedManagedFile(file, root, label) {
  const trusted = assertTrustedEntry(file, root, { kind: 'file', label })
  if (!trusted) return false
  fs.rmSync(trusted.real, { force: true })
  return true
}

function portableIndex(libraryId) {
  if (!isSafeId(libraryId)) throw new Error('invalid managed library identity')
  const roots = managedRoots()
  assertManagedRoots(roots, ['index'], 'managed index root')
  const file = path.join(roots.index, `${libraryId}.json`)
  const trusted = assertTrustedEntry(file, roots.root, { label: 'managed index file' })
  const target = trusted ? trusted.real : file
  const index = readJson(target, { version: 1, entries: {} })
  if (readFailure(target)) throw new Error('portable memory index could not be read; restore verified data before migrating')
  if (!object(index) || !object(index.entries)) throw new Error('invalid portable memory index')
  return index
}

export function validateSnapshot(snapshot, ownerId) {
  if (snapshot?.schema !== TRANSFER_SCHEMA || snapshot.version !== TRANSFER_VERSION || snapshot.ownerId !== ownerId
    || !Array.isArray(snapshot.entries) || !Array.isArray(snapshot.assets)
    || !object(snapshot.extensions)) throw new Error('unsupported memory transfer snapshot')
  const ids = new Set()
  for (const row of snapshot.entries) {
    if (!/^mem-[a-zA-Z0-9_-]+$/.test(row?.id || '') || ids.has(row.id) || !object(row.entry) || typeof row.entry.content !== 'string') throw new Error('invalid or duplicate portable memory entry')
    ids.add(row.id)
  }
  const assetPaths = new Set()
  for (const asset of snapshot.assets) {
    const key = typeof asset?.path === 'string' ? asset.path.toLowerCase() : ''
    if (!/^attachments\/[a-zA-Z0-9._/-]+$/.test(asset?.path || '') || assetPaths.has(key)
      || asset.path.split('/').some(part => !part || part === '.' || part.endsWith('.') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))
      || typeof asset.data !== 'string' || Buffer.from(asset.data, 'base64').toString('base64') !== asset.data
      || crypto.createHash('sha256').update(Buffer.from(asset.data, 'base64')).digest('hex') !== asset.sha256) throw new Error('invalid memory transfer asset')
    assetPaths.add(key)
  }
  for (const [name, data] of Object.entries(snapshot.extensions?.memu?.sidecars || {})) {
    if (!/^(index\/[a-z-]+\.json|lexicon\/lexicon\.json)$/.test(name) || typeof data !== 'string') throw new Error('invalid memory sidecar')
    JSON.parse(Buffer.from(data, 'base64').toString('utf8'))
  }
  return snapshot
}

function assetFiles(base, prefix = '') {
  if (!fs.existsSync(base)) return []
  if (fs.lstatSync(base).isSymbolicLink()) throw new Error('memory transfer refuses linked attachments')
  return fs.readdirSync(base, { withFileTypes: true }).flatMap(item => {
    if (item.isSymbolicLink()) throw new Error('memory transfer refuses linked attachments')
    const relative = prefix + item.name
    return item.isDirectory() ? assetFiles(path.join(base, item.name), relative + '/') : [relative]
  })
}

export function exportManagedMemory(libraryId, ownerId, envelope = {}) {
  try { flushIndexObservations() } catch {}
  const library = getLibrary(libraryId)
  if (!library?.memoryIntegration || library.memoryIntegration.ownerId !== ownerId) throw new Error('managed library owner mismatch')
  const roots = managedRoots()
  // 读取侧同样要验证受管根：attachments/index/lexicon 若被替换成链接，
  // 导出会把受管根之外的文件打包进快照。缺失的根按空处理，已存在的链接直接拒绝。
  assertManagedRoots(roots, ['attachments', 'index', 'lexicon'], 'managed export root')
  // Transfer the stored fields verbatim; runtime reads can normalize legacy values.
  const index = portableIndex(libraryId)
  const trustedAttachments = assertTrustedEntry(path.join(roots.attachments, libraryId), roots.root, {
    kind: 'directory', label: 'managed attachment directory',
  })
  const directory = trustedAttachments ? trustedAttachments.real : null
  const storedAssets = new Map((envelope.assets || []).map(asset => [asset.path, asset]))
  const assetOrder = new Map([...storedAssets.keys()].map((name, index) => [name, index]))
  const files = directory ? assetFiles(directory) : []
  files.sort((a, b) => (assetOrder.get(`attachments/${a}`) ?? Infinity) - (assetOrder.get(`attachments/${b}`) ?? Infinity) || a.localeCompare(b))
  const assets = files.map(file => {
    const data = fs.readFileSync(path.join(directory, file))
    return { ...storedAssets.get(`attachments/${file}`), path: `attachments/${file}`, sha256: crypto.createHash('sha256').update(data).digest('hex'), data: data.toString('base64') }
  })
  const sidecars = {}
  const sidecarNames = new Set([...Object.keys(envelope.extensions?.memu?.sidecars || {}),
    ...['entities', 'media', 'stats', 'link-suppression', 'anchor-candidates'].map(suffix => `index/${suffix}.json`), 'lexicon/lexicon.json'])
  for (const name of sidecarNames) {
    if (!/^(index\/[a-z-]+\.json|lexicon\/lexicon\.json)$/.test(name)) throw new Error('invalid memory sidecar')
    const file = name.startsWith('index/') ? path.join(roots.index, `${libraryId}.${name.slice(6)}`) : path.join(roots.lexicon, `${libraryId}.json`)
    const trusted = assertTrustedEntry(file, roots.root, { label: 'managed sidecar file' })
    if (trusted) sidecars[name] = fs.readFileSync(trusted.real).toString('base64')
  }
  const extensions = { ...envelope.extensions }
  if (Object.keys(sidecars).length || extensions.memu?.sidecars) extensions.memu = { ...extensions.memu, sidecars }
  const metadata = Object.fromEntries(Object.entries(index).filter(([key, value]) => key !== 'entries' && (key !== 'version' || value !== 1)))
  if (Object.keys(metadata).length) extensions.memu = { ...extensions.memu, index: { ...extensions.memu?.index, ...metadata } }
  const storedRows = new Map((envelope.entries || []).map(row => [row.id, row]))
  return validateSnapshot({ ...envelope, schema: TRANSFER_SCHEMA, version: 1, ownerId,
    entries: Object.entries(index.entries || {}).map(([id, entry]) => ({ ...storedRows.get(id), id, entry })), assets,
    extensions }, ownerId)
}

export function backupTransfer(snapshot, direction, transactionId = crypto.randomUUID()) {
  validateTransactionId(transactionId)
  validateSnapshot(snapshot, snapshot?.ownerId)
  if (!/^[a-z-]+$/.test(direction)) throw new Error('invalid memory transfer identity')
  const directory = ensureDir(path.join(dataDir(), 'integration-backups'))
  const file = path.join(directory, `${transactionId}-${direction}.json`)
  const hash = snapshotHash(snapshot)
  if (fs.existsSync(file)) {
    const previous = readTransferBackup(transactionId, snapshot.ownerId, direction)
    if (snapshotHash(previous) !== hash) throw new Error('memory backup transaction already contains another snapshot')
    return { file, hash, count: snapshot.entries.length, transactionId }
  }
  writeJson(file, { schema: 'dsh.memory-transfer-backup', version: 1, createdAt: new Date().toISOString(), hash, snapshot })
  const verified = readJson(file, null)
  if (verified?.hash !== hash || snapshotHash(verified.snapshot) !== hash) throw new Error('memory backup verification failed')
  return { file, hash, count: snapshot.entries.length, transactionId }
}

export function readTransferBackup(transactionId, ownerId, direction = 'memory') {
  validateTransactionId(transactionId)
  if (!/^[a-z-]+$/.test(direction)) throw new Error('invalid memory transfer identity')
  const backup = readJson(path.join(dataDir(), 'integration-backups', `${transactionId}-${direction}.json`), null)
  if (!backup?.snapshot || snapshotHash(backup.snapshot) !== backup.hash) throw new Error('memory backup is missing or corrupt')
  return validateSnapshot(backup.snapshot, ownerId)
}

export function importManagedMemory(libraryId, snapshot, ownerId, { replaceExisting = false } = {}) {
  validateSnapshot(snapshot, ownerId)
  const library = getLibrary(libraryId)
  if (!library?.memoryIntegration || library.memoryIntegration.ownerId !== ownerId) throw new Error('managed library owner mismatch')
  const roots = managedRoots()
  // 写入侧必须验证受管根，否则一个被替换成链接的 attachments/index/lexicon
  // 会把导入内容写到受管数据根之外。缺失的根随后按需创建，链接直接拒绝。
  assertManagedRoots(roots, ['attachments', 'index', 'lexicon'], 'managed library root')
  if (replaceExisting) {
    // stage 专用显式重置：清空复用托管库旧索引、旧附件与快照未覆盖的词典 sidecar，避免二次迁移被旧残留卡死。
    assertManagedRoots(roots, ['evidence'], 'managed library root')
    const attachmentsDir = path.join(roots.attachments, libraryId)
    assertTrustedEntry(attachmentsDir, roots.root, { kind: 'directory', label: 'managed attachment directory' })
    savePrivateIndex(libraryId, { version: 1, entries: {} })
    const trustedAttachments = assertTrustedEntry(attachmentsDir, roots.root, { kind: 'directory', label: 'managed attachment directory' })
    if (trustedAttachments) fs.rmSync(trustedAttachments.real, { recursive: true, force: true })
    const snapshotSidecars = snapshot.extensions?.memu?.sidecars || {}
    for (const rel of ['lexicon', 'index']) {
      const dir = roots[rel]
      const prefix = `${libraryId}.`
      let names = []
      try {
        names = fs.readdirSync(dir)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
      for (const file of names) {
        const managed = rel === 'lexicon' ? file === `${libraryId}.json` : isManagedLibraryIndexFile(file, libraryId)
        if (!managed) continue
        const sidecarName = rel === 'lexicon' ? 'lexicon/lexicon.json' : `index/${file.slice(prefix.length)}`
        if (!Object.hasOwn(snapshotSidecars, sidecarName)) {
          if (removeTrustedManagedFile(path.join(dir, file), roots.root, 'managed library sidecar') && rel === 'lexicon') {
            try { syncLexiconToSqlite(libraryId, { terms: {} }) } catch {}
          }
        }
      }
    }
  }
  const existing = portableIndex(libraryId)
  const entries = Object.fromEntries(snapshot.entries.map(row => [row.id, structuredClone(row.entry)]))
  if (Object.keys(existing.entries || {}).length && snapshotHash(existing.entries) !== snapshotHash(entries)) throw new Error('target memory library is not empty; resolve the previous transfer before retrying')
  savePrivateIndex(libraryId, { ...(snapshot.extensions?.memu?.index || {}), entries })
  if (snapshotHash(portableIndex(libraryId).entries) !== snapshotHash(entries)) throw new Error('target memory verification failed')
  const attachmentsPath = path.join(roots.attachments, libraryId)
  ensureDir(attachmentsPath)
  const trustedAttachments = assertTrustedEntry(attachmentsPath, roots.root, { kind: 'directory', label: 'managed attachment directory' })
  if (!trustedAttachments) throw new Error('managed attachment directory is unavailable')
  const directory = trustedAttachments.real
  assetFiles(directory)
  for (const asset of snapshot.assets || []) {
    const target = path.resolve(directory, asset.path.slice('attachments/'.length))
    if (!target.startsWith(directory + path.sep)) throw new Error('memory attachment escaped the managed library')
    const parent = path.dirname(target)
    ensureDir(parent)
    // The library dir itself is already trusted; only a deeper parent needs the
    // strict-descendant check (and must not be a junction).
    if (parent !== directory) assertTrustedEntry(parent, directory, { kind: 'directory', label: 'managed attachment subdirectory' })
    fs.writeFileSync(target, Buffer.from(asset.data, 'base64'))
    if (crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex') !== asset.sha256) throw new Error('memory attachment verification failed')
  }
  for (const [name, data] of Object.entries(snapshot.extensions?.memu?.sidecars || {})) {
    const base = name.startsWith('index/') ? roots.index : roots.lexicon
    ensureDir(base)
    const trustedRoot = assertTrustedEntry(base, roots.root, { kind: 'directory', label: 'managed sidecar root' })
    if (!trustedRoot) throw new Error('managed sidecar root is unavailable')
    const target = name.startsWith('index/') ? path.join(trustedRoot.real, `${libraryId}.${name.slice(6)}`) : path.join(trustedRoot.real, `${libraryId}.json`)
    ensureDir(path.dirname(target))
    assertTrustedEntry(target, trustedRoot.real, { label: 'managed sidecar file' })
    const rawBuf = Buffer.from(data, 'base64')
    fs.writeFileSync(target, rawBuf)
    if (fs.readFileSync(target).toString('base64') !== data) throw new Error('memory sidecar verification failed')
    if (!name.startsWith('index/')) {
      try { syncLexiconToSqlite(libraryId, JSON.parse(rawBuf.toString('utf8'))) } catch {}
    }
  }
  const envelope = snapshotEnvelope(snapshot)
  const verified = exportManagedMemory(libraryId, ownerId, envelope)
  if (snapshotHash(verified) !== snapshotHash(snapshot)) throw new Error('target memory verification failed')
  return { count: verified.entries.length, hash: snapshotHash(verified) }
}

export async function removeManagedMemory(libraryId, ownerId, expected, envelope = {}, { resumeCleanup = false } = {}) {
  if (!isSafeId(libraryId)) throw new Error('invalid cleanup library identity')
  let result = { ok: true, id: libraryId }
  if (!getLibrary(libraryId) && !resumeCleanup) throw new Error('source library is missing; verified cleanup receipt required')
  if (getLibrary(libraryId) && snapshotHash(exportManagedMemory(libraryId, ownerId, envelope)) !== expected) throw new Error('source memory changed during transfer; source retained')
  if (getLibrary(libraryId)) {
    const current = exportManagedMemory(libraryId, ownerId, envelope)
    if (snapshotHash(current) !== expected) throw new Error('source memory changed during transfer; source retained')
    archiveLibrary(libraryId)
    result = deleteLibrary(libraryId, { force: true })
    if (!result.ok || getLibrary(libraryId)) throw new Error('source memory cleanup did not complete')
  } else if (!resumeCleanup) throw new Error('source library is missing; verified cleanup receipt required')
  const roots = managedRoots()
  assertManagedRoots(roots, ['libraries', 'index', 'attachments', 'evidence', 'lexicon'], 'managed cleanup root')
  const removeFiles = (base, match) => {
    let names = []
    try {
      names = fs.readdirSync(base)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    for (const name of names) if (match(name)) removeTrustedManagedFile(path.join(base, name), roots.root, 'managed cleanup file')
  }
  removeFiles(roots.libraries, name => isManagedVectorFile(name, libraryId))
  removeFiles(roots.index, name => isManagedLibraryIndexFile(name, libraryId))
  const attachments = path.join(roots.attachments, libraryId)
  const trustedAttachments = assertTrustedEntry(attachments, roots.root, { kind: 'directory', label: 'managed attachment directory' })
  if (trustedAttachments) fs.rmSync(trustedAttachments.real, { recursive: true, force: true })
  const evidence = path.join(roots.evidence, libraryId)
  const trustedEvidence = assertTrustedEntry(evidence, roots.root, { kind: 'directory', label: 'managed evidence directory' })
  if (trustedEvidence) fs.rmSync(trustedEvidence.real, { recursive: true, force: true })
  const lexicon = path.join(roots.lexicon, `${libraryId}.json`)
  removeTrustedManagedFile(lexicon, roots.root, 'managed lexicon file')
  try { removeLibraryFromSqlite(libraryId) } catch {}
  for (const suffix of MANAGED_LIBRARY_INDEX_SUFFIXES) {
    if (fs.existsSync(path.join(roots.index, `${libraryId}.${suffix}`))) throw new Error('source memory sidecar cleanup did not complete')
  }
  return result
}
