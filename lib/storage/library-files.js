import fs from 'node:fs'
import path from 'node:path'
import { assertTrustedEntry, MANAGED_LIBRARY_INDEX_SUFFIXES, isManagedVectorFile, strictDescendant } from '../path-safety.js'
import { isSafeId } from '../paths.js'

export function createLibraryFileStore({
  dataDir,
  librariesDir,
  indexDir,
  fileSystem = fs,
  pathModule = path,
} = {}) {
  for (const [name, value] of Object.entries({ dataDir, librariesDir, indexDir })) {
    if (typeof value !== 'function') throw new TypeError(`library file store requires ${name}`)
  }
  if (!fileSystem || typeof fileSystem.existsSync !== 'function'
    || typeof fileSystem.readdirSync !== 'function' || typeof fileSystem.rmSync !== 'function'
    || typeof fileSystem.lstatSync !== 'function' || typeof fileSystem.realpathSync !== 'function') {
    throw new TypeError('library file store requires a filesystem adapter')
  }

  function removeLibraryFiles(id, { activeVectorDb } = {}) {
    if (!isSafeId(id)) throw new Error('invalid library id')
    const removed = []
    const dataRoot = pathModule.resolve(dataDir())
    const librariesRoot = pathModule.resolve(librariesDir())
    const indexRoot = pathModule.resolve(indexDir())
    const attachmentsRoot = pathModule.join(dataRoot, 'attachments')
    const evidenceRoot = pathModule.join(dataRoot, 'evidence')
    const safety = { fileSystem, pathModule }

    for (const root of [librariesRoot, indexRoot, attachmentsRoot, evidenceRoot]) {
      assertTrustedEntry(root, dataRoot, { ...safety, kind: 'directory', label: 'managed library directory' })
    }

    let activePath = null
    if (activeVectorDb) {
      activePath = pathModule.resolve(String(activeVectorDb))
      if (!activePath.endsWith('.sqlite3')) throw new Error('active vector database must be a sqlite file')
      if (!strictDescendant(activePath, librariesRoot, pathModule)) throw new Error('active vector database is outside the managed libraries root')
      assertTrustedEntry(librariesRoot, dataRoot, { ...safety, kind: 'directory', label: 'active vector root' })
      assertTrustedEntry(activePath, dataRoot, { ...safety, kind: 'file', label: 'active vector database' })
    }

    const legacyVectorDb = pathModule.join(librariesRoot, `${id}.sqlite3`)
    let vectorGenerationFiles = []
    try {
      vectorGenerationFiles = fileSystem.readdirSync(librariesRoot)
        .filter(name => isManagedVectorFile(name, id))
        .map(name => pathModule.join(librariesRoot, name))
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    const candidates = []
    const seen = new Set()
    const addCandidate = (file) => {
      if (!file) return
      const absolute = pathModule.resolve(file)
      if (seen.has(absolute)) return
      seen.add(absolute)
      candidates.push(absolute)
    }
    if (activePath) {
      addCandidate(activePath)
      addCandidate(`${activePath}-wal`)
      addCandidate(`${activePath}-shm`)
    }
    for (const suffix of ['', '-wal', '-shm']) addCandidate(`${legacyVectorDb}${suffix}`)
    for (const file of vectorGenerationFiles) addCandidate(file)
    for (const suffix of MANAGED_LIBRARY_INDEX_SUFFIXES) {
      addCandidate(pathModule.join(indexRoot, `${id}.${suffix}`))
    }

    for (const file of candidates) {
      const trusted = assertTrustedEntry(file, dataRoot, { ...safety, kind: 'file', label: 'managed library file' })
      if (trusted) { fileSystem.rmSync(trusted.real, { force: true }); removed.push(trusted.path) }
    }
    const attachments = pathModule.join(attachmentsRoot, id)
    const trustedAttachments = assertTrustedEntry(attachments, dataRoot, { ...safety, kind: 'directory', label: 'managed attachment directory' })
    if (trustedAttachments) fileSystem.rmSync(trustedAttachments.real, { recursive: true, force: true })
    const evidencePath = pathModule.join(evidenceRoot, id)
    const trustedEvidence = assertTrustedEntry(evidencePath, dataRoot, { ...safety, kind: 'directory', label: 'managed evidence directory' })
    if (trustedEvidence) { fileSystem.rmSync(trustedEvidence.real, { recursive: true, force: true }); removed.push(trustedEvidence.path) }
    return removed
  }

  return Object.freeze({ removeLibraryFiles })
}
