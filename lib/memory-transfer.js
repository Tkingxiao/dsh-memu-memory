import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { dataDir, ensureDir, writeJson, readJson, indexDir, librariesDir, isSafeId } from './paths.js'
import { loadPrivateIndex, savePrivateIndex, getLibrary, archiveLibrary, deleteLibrary } from './state.js'
import { dropRtLibrary, indexLocation } from './rt-index-service.js'

export const TRANSFER_SCHEMA = 'dsh.memory-snapshot'
export const TRANSFER_VERSION = 1
export const snapshotHash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function validateSnapshot(snapshot, ownerId) {
  if (snapshot?.schema !== TRANSFER_SCHEMA || snapshot.version !== TRANSFER_VERSION || snapshot.ownerId !== ownerId
    || !Array.isArray(snapshot.entries) || !Array.isArray(snapshot.assets || [])) throw new Error('unsupported memory transfer snapshot')
  const ids = new Set()
  for (const row of snapshot.entries) {
    if (!/^mem-[a-zA-Z0-9_-]+$/.test(row?.id || '') || ids.has(row.id) || !row.entry || typeof row.entry.content !== 'string') throw new Error('invalid or duplicate portable memory entry')
    ids.add(row.id)
  }
  for (const asset of snapshot.assets || []) {
    if (!/^attachments\/[a-zA-Z0-9._/-]+$/.test(asset.path) || asset.path.split('/').includes('..')
      || crypto.createHash('sha256').update(Buffer.from(asset.data, 'base64')).digest('hex') !== asset.sha256) throw new Error('invalid memory transfer asset')
  }
  for (const [name, data] of Object.entries(snapshot.extensions?.memu?.sidecars || {})) {
    if (!/^(index\/[a-z-]+\.json|lexicon\/lexicon\.json)$/.test(name) || typeof data !== 'string') throw new Error('invalid memory sidecar')
    JSON.parse(Buffer.from(data, 'base64').toString('utf8'))
  }
  return snapshot
}

function assetFiles(base, prefix = '') {
  if (!fs.existsSync(base)) return []
  return fs.readdirSync(base, { withFileTypes: true }).flatMap(item => {
    if (item.isSymbolicLink()) throw new Error('memory transfer refuses linked attachments')
    const relative = prefix + item.name
    return item.isDirectory() ? assetFiles(path.join(base, item.name), relative + '/') : [relative]
  })
}

export function exportManagedMemory(libraryId, ownerId, envelope = {}) {
  const library = getLibrary(libraryId)
  if (!library?.memoryIntegration || library.memoryIntegration.ownerId !== ownerId) throw new Error('managed library owner mismatch')
  const index = loadPrivateIndex(libraryId)
  const directory = path.join(dataDir(), 'attachments', libraryId)
  const assets = assetFiles(directory).map(file => {
    const data = fs.readFileSync(path.join(directory, file))
    return { path: `attachments/${file}`, sha256: crypto.createHash('sha256').update(data).digest('hex'), data: data.toString('base64') }
  })
  const sidecars = {}
  for (const suffix of ['entities', 'media', 'stats', 'link-suppression', 'anchor-candidates']) {
    const file = path.join(indexDir(), `${libraryId}.${suffix}.json`)
    if (fs.existsSync(file)) sidecars[`index/${suffix}.json`] = fs.readFileSync(file).toString('base64')
  }
  const lexicon = path.join(dataDir(), 'lexicon', `${libraryId}.json`)
  if (fs.existsSync(lexicon)) sidecars['lexicon/lexicon.json'] = fs.readFileSync(lexicon).toString('base64')
  const extensions = { ...envelope.extensions }
  if (Object.keys(sidecars).length) extensions.memu = { ...extensions.memu, sidecars }
  return validateSnapshot({ ...envelope, schema: TRANSFER_SCHEMA, version: 1, ownerId,
    entries: Object.entries(index.entries || {}).map(([id, entry]) => ({ id, entry })), assets,
    extensions }, ownerId)
}

export function backupTransfer(snapshot, direction, transactionId = crypto.randomUUID()) {
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(transactionId) || !/^[a-z-]+$/.test(direction)) throw new Error('invalid memory transfer identity')
  const directory = ensureDir(path.join(dataDir(), 'integration-backups'))
  const file = path.join(directory, `${transactionId}-${direction}.json`)
  const hash = snapshotHash(snapshot)
  writeJson(file, { schema: 'dsh.memory-transfer-backup', version: 1, createdAt: new Date().toISOString(), hash, snapshot })
  const verified = readJson(file, null)
  if (verified?.hash !== hash || snapshotHash(verified.snapshot) !== hash) throw new Error('memory backup verification failed')
  return { file, hash, count: snapshot.entries.length, transactionId }
}

export function importManagedMemory(libraryId, snapshot, ownerId) {
  validateSnapshot(snapshot, ownerId)
  const existing = loadPrivateIndex(libraryId)
  const entries = Object.fromEntries(snapshot.entries.map(row => [row.id, structuredClone(row.entry)]))
  if (Object.keys(existing.entries || {}).length && snapshotHash(existing.entries) !== snapshotHash(entries)) throw new Error('target memory library is not empty; resolve the previous transfer before retrying')
  savePrivateIndex(libraryId, { ...(snapshot.extensions?.memu?.index || {}), entries })
  if (snapshotHash(loadPrivateIndex(libraryId).entries) !== snapshotHash(entries)) throw new Error('target memory verification failed')
  const directory = path.resolve(dataDir(), 'attachments', libraryId)
  for (const asset of snapshot.assets || []) {
    const target = path.resolve(directory, asset.path.slice('attachments/'.length))
    if (!target.startsWith(directory + path.sep)) throw new Error('memory attachment escaped the managed library')
    ensureDir(path.dirname(target))
    fs.writeFileSync(target, Buffer.from(asset.data, 'base64'))
    if (crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex') !== asset.sha256) throw new Error('memory attachment verification failed')
  }
  for (const [name, data] of Object.entries(snapshot.extensions?.memu?.sidecars || {})) {
    const target = name.startsWith('index/') ? path.join(indexDir(), `${libraryId}.${name.slice(6)}`) : path.join(dataDir(), 'lexicon', `${libraryId}.json`)
    ensureDir(path.dirname(target))
    fs.writeFileSync(target, Buffer.from(data, 'base64'))
    if (fs.readFileSync(target).toString('base64') !== data) throw new Error('memory sidecar verification failed')
  }
  return { count: snapshot.entries.length, hash: snapshotHash(snapshot) }
}

export async function removeManagedMemory(libraryId, ownerId, expected, envelope = {}, { resumeCleanup = false } = {}) {
  if (!isSafeId(libraryId)) throw new Error('invalid cleanup library identity')
  await dropRtLibrary(libraryId)
  let result = { ok: true, id: libraryId }
  if (getLibrary(libraryId)) {
    const current = exportManagedMemory(libraryId, ownerId, envelope)
    if (snapshotHash(current) !== expected) throw new Error('source memory changed during transfer; source retained')
    archiveLibrary(libraryId)
    result = deleteLibrary(libraryId, { force: true })
    if (!result.ok || getLibrary(libraryId)) throw new Error('source memory cleanup did not complete')
  } else if (!resumeCleanup) throw new Error('source library is missing; verified cleanup receipt required')
  const removeFiles = (base, match) => {
    for (const name of fs.existsSync(base) ? fs.readdirSync(base) : []) if (match(name)) fs.rmSync(path.join(base, name), { force: true })
  }
  removeFiles(librariesDir(), name => name.startsWith(libraryId + '.') && /\.sqlite3(?:-wal|-shm)?$/.test(name))
  removeFiles(indexDir(), name => name.startsWith(libraryId + '.') && name.endsWith('.json'))
  const attachmentsBase = path.resolve(dataDir(), 'attachments')
  const attachments = path.resolve(attachmentsBase, libraryId)
  if (!attachments.startsWith(attachmentsBase + path.sep)) throw new Error('memory attachment cleanup path escaped')
  fs.rmSync(attachments, { recursive: true, force: true })
  const lexicon = path.join(dataDir(), 'lexicon', `${libraryId}.json`)
  fs.rmSync(lexicon, { force: true })
  const rtBase = path.resolve(dataDir(), 'rt')
  const rtRoot = path.resolve(indexLocation({ directory: rtBase, libraryId }).root)
  if (!rtRoot.startsWith(rtBase + path.sep)) throw new Error('derived memory path escaped')
  fs.rmSync(rtRoot, { recursive: true, force: true })
  for (const suffix of ['', '.entities', '.media', '.stats', '.link-suppression', '.anchor-candidates']) {
    if (fs.existsSync(path.join(indexDir(), `${libraryId}${suffix}.json`))) throw new Error('source memory sidecar cleanup did not complete')
  }
  return result
}
