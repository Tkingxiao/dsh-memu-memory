import fs from 'node:fs'
import path from 'node:path'
import { isSafeId } from './paths.js'

export const MANAGED_LIBRARY_INDEX_SUFFIXES = Object.freeze([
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
])

export function strictDescendant(child, parent, pathModule = path) {
  const relative = pathModule.relative(pathModule.resolve(parent), pathModule.resolve(child))
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${pathModule.sep}`) && !pathModule.isAbsolute(relative)
}

function realpathOf(fileSystem, target) {
  if (typeof fileSystem?.realpathSync?.native === 'function') return fileSystem.realpathSync.native(target)
  if (typeof fileSystem?.realpathSync === 'function') return fileSystem.realpathSync(target)
  return null
}

/**
 * Resolve an existing entry contained below an existing trusted boundary.
 * The entry itself must be a regular file/directory and must not be a
 * symbolic link or Windows junction.
 */
export function trustedEntry(target, boundary, {
  kind = 'any',
  fileSystem = fs,
  pathModule = path,
} = {}) {
  try {
    const boundaryReal = realpathOf(fileSystem, pathModule.resolve(boundary))
    const absolute = pathModule.resolve(target)
    const stat = fileSystem.lstatSync(absolute)
    if (stat.isSymbolicLink()) return null
    if (kind === 'directory' && !stat.isDirectory()) return null
    if (kind === 'file' && !stat.isFile()) return null
    if (kind === 'any' && !stat.isFile() && !stat.isDirectory()) return null
    const real = realpathOf(fileSystem, absolute)
    if (!boundaryReal || !real || !strictDescendant(real, boundaryReal, pathModule)) return null
    return { path: absolute, real, stat }
  } catch {
    return null
  }
}

/**
 * Resolve a real directory contained below an existing trusted boundary.
 * The target itself must not be a symbolic link or Windows junction.
 */
export function trustedDirectory(target, boundary, options = {}) {
  return trustedEntry(target, boundary, { ...options, kind: 'directory' })
}

export function trustedFile(target, boundary, options = {}) {
  return trustedEntry(target, boundary, { ...options, kind: 'file' })
}

/**
 * Return null when the path is absent, otherwise return a trusted entry or
 * throw when it is linked/redirected outside the managed root.
 */
export function assertTrustedEntry(target, boundary, {
  kind = 'any',
  label = 'managed path',
  fileSystem = fs,
  pathModule = path,
} = {}) {
  const absolute = pathModule.resolve(target)
  let stat
  try {
    stat = fileSystem.lstatSync(absolute)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  const trusted = trustedEntry(absolute, boundary, { kind, fileSystem, pathModule })
  if (!trusted) throw new Error(`${label} is linked or resolves outside its managed root`)
  return trusted
}

export function isManagedLibraryIndexFile(name, libraryId) {
  if (!isSafeId(libraryId) || typeof name !== 'string' || !name.startsWith(`${libraryId}.`)) return false
  return MANAGED_LIBRARY_INDEX_SUFFIXES.includes(name.slice(libraryId.length + 1))
}

export function isManagedVectorFile(name, libraryId) {
  if (!isSafeId(libraryId) || typeof name !== 'string') return false
  if (name === `${libraryId}.sqlite3` || name === `${libraryId}.sqlite3-wal` || name === `${libraryId}.sqlite3-shm`) return true
  if (!name.startsWith(`${libraryId}.`)) return false
  return /^[A-Za-z0-9_-]{1,64}\.g[1-9]\d*\.sqlite3(?:-(?:wal|shm))?$/.test(name.slice(libraryId.length + 1))
}

export function directoryTreeMtime(dir) {
  try {
    const stat = fs.lstatSync(dir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null
    return stat.mtimeMs
  } catch {
    return null
  }
}
