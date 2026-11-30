import fs from 'node:fs'
import path from 'node:path'
import { dataDir, indexDir, readFailure, withFileLock } from './paths.js'
import { listLibrariesAll } from './state.js'
import { listArtifacts, indexLocation } from './rt-index/reader.js'
import { readJsonLimited, readPublished, validGeneration, validSegmentId } from './rt-index/manifest.js'
import { LEXICON_DOCUMENT_VERSION } from './lexicon-rt-source.js'

const DAY = 86400000
const isDirectory = file => {
  try { const stat = fs.lstatSync(file); return stat.isDirectory() && !stat.isSymbolicLink() } catch { return false }
}

function statOrNull(file) {
  try { return fs.lstatSync(file) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

function ordinaryTree(file) {
  const stat = statOrNull(file)
  if (!stat || stat.isSymbolicLink()) return false
  if (stat.isFile()) return true
  return stat.isDirectory() && fs.readdirSync(file).every(name => ordinaryTree(path.join(file, name)))
}

function safeArtifacts(root) {
  for (const name of fs.readdirSync(root).filter(validGeneration)) {
    const file = path.join(root, name)
    if (!isDirectory(file) || !ordinaryTree(file)) return false
  }
  const segments = path.join(root, 'segments')
  if (!statOrNull(segments)) return true
  return isDirectory(segments) && fs.readdirSync(segments).filter(validSegmentId).every(name => {
    const file = path.join(segments, name)
    return isDirectory(file) && ordinaryTree(file)
  })
}

function truthMissing({ libraryId, namespace }) {
  const directory = namespace === 'lexicon' ? path.join(dataDir(), 'lexicon') : indexDir()
  const stat = statOrNull(directory)
  if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) return false
  // A dangling link or unreadable path is not proof that source truth is absent.
  return statOrNull(path.join(directory, `${libraryId}.json`)) === null
}

function removeEmptyDirectory(directory) {
  if (!isDirectory(directory)) return
  try { fs.rmdirSync(directory) } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EBUSY'].includes(error.code)) throw error
  }
}

function reliableLibraries() {
  const libraries = listLibrariesAll()
  if (readFailure(path.join(dataDir(), 'state.json')) || !Array.isArray(libraries)) {
    throw new Error('library registry could not be read reliably')
  }
  return libraries
}

/** Disposable artifacts only. Unknown/corrupt identities and live references fail safe. */
export function pruneRtArtifacts({ now = Date.now(), olderThanDays = 7, dryRun = true } = {}) {
  if (!Number.isFinite(now) || !Number.isFinite(olderThanDays) || olderThanDays < 0) throw new Error('invalid rt retention time')
  const directory = path.join(dataDir(), 'rt')
  const result = { dryRun, olderThanDays, candidates: [], removed: [], kept: [] }
  if (!isDirectory(directory)) return result
  const libraries = reliableLibraries()
  const known = new Map(['memory', 'lexicon'].flatMap(namespace => [namespace === 'memory' ? null : 'global', ...libraries.map(library => library.id)].map(libraryId => {
    const location = indexLocation({ directory, libraryId, namespace })
    return [location.identity, { libraryId, namespace }]
  })))
  const cutoff = now - olderThanDays * DAY
  for (const identity of fs.readdirSync(directory)) {
    if (!/^[a-f0-9]{64}$/.test(identity)) continue
    const root = path.join(directory, identity)
    if (!isDirectory(root)) { result.kept.push({ identity, reason: 'not-regular-directory' }); continue }
    const lock = statOrNull(path.join(root, 'current.json.lock'))
    if (lock && (!lock.isFile() || lock.isSymbolicLink())) {
      result.kept.push({ identity, reason: 'unsafe-publication-lock' }); continue
    }
    let cleanedOrphan = false
    withFileLock(path.join(root, 'current.json'), () => {
      if (!isDirectory(directory) || !isDirectory(root)) {
        result.kept.push({ identity, reason: 'not-regular-directory' }); return
      }
      let manifest, options, inventory
      try {
        const pointer = readJsonLimited(path.join(root, 'current.json'), 4096)
        if (!validGeneration(pointer?.generation) || !/^[a-f0-9]{64}$/.test(pointer.sha256)) throw new Error('unsafe pointer')
        if (!isDirectory(path.join(root, pointer.generation))) throw new Error('unsafe generation')
        const owner = readJsonLimited(path.join(root, pointer.generation, 'manifest.json'), 1024 * 1024, pointer.sha256)
        const libraryId = owner?.libraryId
        const namespace = owner?.namespace
        if (!['memory', 'lexicon'].includes(namespace) || (libraryId === null ? namespace !== 'memory'
          : (typeof libraryId !== 'string' || !/^[a-z0-9_-]+$/i.test(libraryId)))) throw new Error('unknown identity')
        options = { directory, libraryId, namespace,
          documentVersion: namespace === 'lexicon' ? LEXICON_DOCUMENT_VERSION : 'memory-title-body-tags-captions-v1' }
        const location = indexLocation(options)
        if (location.identity !== identity) throw new Error('unknown identity')
        manifest = readPublished(location, options.documentVersion).manifest
        inventory = listArtifacts(options)
        if (inventory.state !== 'ready' || inventory.generation !== manifest.generation
          || inventory.artifacts.filter(item => item.referenced).length !== manifest.segments.length + 1) throw new Error('unreadable references')
      } catch {
        result.kept.push({ identity, reason: known.has(identity) ? 'references-unreadable' : 'identity-unknown' }); return
      }
      if (!safeArtifacts(root)) { result.kept.push({ identity, reason: 'unsafe-artifact-tree' }); return }
      // Registry includes archived libraries. Recheck it only after acquiring the
      // same publication lock used by the builder; historical inventories do not
      // establish orphanhood, and global artifacts are never orphan candidates.
      const registered = (options.namespace === 'memory' ? options.libraryId === null : options.libraryId === 'global')
        || reliableLibraries().some(item => item.id === options.libraryId)
      const orphan = !registered && truthMissing(options)
      if (!registered && !orphan) {
        result.kept.push({ identity, reason: 'unregistered-truth-present' }); return
      }
      const pointer = path.join(root, 'current.json')
      // Keep the ownership pointer until every known artifact can retire; a
      // newer unpublished artifact must not become an unidentifiable leftover.
      const retireCurrent = orphan && statOrNull(pointer)?.mtimeMs < cutoff
        && inventory.artifacts.every(item => item.mtimeMs < cutoff)
      const candidates = inventory.artifacts.filter(item => item.mtimeMs < cutoff
        && (item.referenced === false || retireCurrent))
      if (retireCurrent) candidates.push({ kind: 'pointer', name: 'current.json', path: pointer })
      for (const artifact of candidates) {
        const label = { identity, kind: artifact.kind, name: artifact.name }
        result.candidates.push(label)
        if (dryRun) continue
        const target = path.resolve(artifact.path)
        if (path.dirname(target) !== path.resolve(root)
          && path.dirname(target) !== path.join(path.resolve(root), 'segments')) throw new Error('unsafe rt artifact target')
        if (!isDirectory(directory) || !isDirectory(root) || !ordinaryTree(target)
          || (artifact.kind !== 'pointer' && !isDirectory(target))
          || (artifact.kind === 'segment' && !isDirectory(path.join(root, 'segments')))) {
          throw new Error('rt artifact changed to an unsafe path')
        }
        if (artifact.kind === 'pointer') fs.unlinkSync(target)
        else fs.rmSync(target, { recursive: true, force: true })
        result.removed.push(label)
      }
      cleanedOrphan = retireCurrent && !dryRun
    })
    // Never recursively remove the lock's parent. A concurrent builder/unknown
    // file keeps these directories nonempty, so an unlocked rmdir leaves it alone.
    if (cleanedOrphan && isDirectory(directory) && isDirectory(root)) {
      removeEmptyDirectory(path.join(root, 'segments'))
      removeEmptyDirectory(root)
    }
  }
  return result
}
