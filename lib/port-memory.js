// Host-independent port. Keep tool declarations in port-surface.js so importing
// memory operations never requires the optional @deepseek-ai/dsh-tools peer.
import * as memory from './memory.js'
import { loadPrivateIndex } from './state.js'
import { DUP_REJECT_DICE } from './text-similarity.js'

export {
  importMemories, domainOf, decayStrength, appliesToDomain,
  visibleToSession, isMemoryEligible,
} from './memory.js'

// Internal RPC management retains its broader list semantics.
export async function privateList(args = {}) {
  return portReadResult(await memory.privateList({ ...args, restricted: true, preferIndex: true }))
}

export async function globalList(args = {}) {
  return portReadResult(await memory.globalList({ ...args, restricted: true, preferIndex: true }))
}

export async function privateRecall(args = {}) {
  return portReadResult(await memory.privateRecall(args))
}

export async function globalRecall(args = {}) {
  return portReadResult(await memory.globalRecall(args))
}

function portReadResult(result) {
  const files = (result.files || []).map(file => {
    const related = (file.related || []).filter(item => item.available !== false && !item.missing)
    const disclosed = new Set(related.map(item => item.id))
    const clean = { ...file, related }
    for (const key of ['groupKey', 'groupRevision', 'conflictPair', 'conflictComplete', 'ref']) delete clean[key]
    if (!file.entry) return clean
    const entry = { ...file.entry }
    for (const key of ['absorbSnapshot', 'pendingAbsorb', 'vector', 'reviewReason', 'maintenance', 'maintenanceReview', 'maintenanceSnapshot', 'audit', 'auditTrail']) delete entry[key]
    if (entry.links) entry.links = entry.links.filter(link => disclosed.has(link.to))
    if (Array.isArray(entry.absorbedFrom)) entry.absorbedFrom = entry.absorbedFrom.filter(id => disclosed.has(id))
    for (const key of ['conflictingWith', 'conflicts_with', 'supersedes', 'supersededBy', 'absorbedBy', 'absorbedInto', 'representativeId']) {
      if (entry[key] && !disclosed.has(entry[key])) delete entry[key]
    }
    return { ...clean, entry, related }
  })
  const output = { files, raw: null }
  for (const key of ['libraryId', 'domain', 'source', 'warning', 'total', 'offset', 'recallRoute', 'confidence', 'abstained', 'abstainReason']) {
    if (result[key] !== undefined) output[key] = result[key]
  }
  return output
}

function portWriteResult(result, exec) {
  if (!result?.entry) return result
  const readable = memory.visibleToSession(result.entry, memory.sessionIdOf(exec))
  return {
    id: result.id,
    entry: readable ? portReadResult({ files: [{ entry: result.entry }] }).files[0].entry : null,
    ...(result.deduped === true ? { deduped: true, pending: result.pending === true,
      // A hidden duplicate can coexist with an unrelated visible candidate.
      // Only return an existing id when that candidate itself is a near-duplicate.
      ...(readable && result.existingId && result.similarity >= DUP_REJECT_DICE ? { existingId: result.existingId } : {}),
    } : {}),
  }
}

export async function privateRemember(args = {}) {
  return portWriteResult(await memory.privateRemember(args), args.exec)
}

function readableTarget(args) {
  const scope = memory.resolveLibrary(args)
  const index = loadPrivateIndex(scope.libraryId)
  const sessionId = memory.sessionIdOf(args.exec)
  const allowed = entry => entry && entry.status !== 'superseded'
    && memory.isMemoryEligible(entry, { allowFaded: true, allowHistorical: true })
    && memory.visibleToSession(entry, sessionId)
  const clean = String(args.id || '').trim().replace(/\.md$/, '')
  const exact = index.entries?.[clean]
  const visible = exact
    ? (allowed(exact) ? { [clean]: exact } : {})
    : Object.fromEntries(Object.entries(index.entries || {}).filter(([id, entry]) => id.startsWith(clean) && allowed(entry)))
  const id = memory.resolveEntryId({ entries: visible }, args.id)
  return { ...args, libraryId: scope.libraryId, id }
}

export async function privateUpdate(args = {}) {
  return portWriteResult(await memory.privateUpdate(readableTarget(args)), args.exec)
}

export function privateArchive(args = {}) {
  return portWriteResult(memory.privateArchive(readableTarget(args)), args.exec)
}

export {
  listLibraries, listLibrariesAll, getLibrary, createLibrary, ensureLibraryForCwd,
  getSessionBinding, ensureSession, effectiveScope,
} from './state.js'
