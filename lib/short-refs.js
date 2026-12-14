import { randomBytes } from 'node:crypto'
import { registerSessionMemoryRefs, sessionMemoryRefAt, setRecallError } from './state.js'
import { isSafeId, memoryRefKey, warn } from './paths.js'

const MEMORY_ID = /^g?mem[-_][a-z0-9_-]+$/i
const SHORT_REF = /^(?:M([1-9]\d*)|\[M([1-9]\d*)\])$/i

// Only structured refs from the final selection may acquire a number. State is
// committed before rendering. A failed allocation falls back to the original IDs.
export function shortMemoryRefs(sessionId, refs) {
  if (!sessionId || !refs?.length) return new Map()
  const valid = refs.filter(ref => MEMORY_ID.test(ref?.id) && (ref.scope === 'global' && ref.libraryId == null
    || ref.scope === 'private' && isSafeId(ref.libraryId)))
  try {
    const names = registerSessionMemoryRefs(sessionId, valid)
    return new Map(names.map((name, index) => [memoryRefKey(valid[index]), name]))
  } catch (error) {
    const message = `memory references unavailable: ${error?.message || error}`
    warn(message)
    try { setRecallError(sessionId, message) } catch {}
    return new Map()
  }
}

// The number is a pointer only. Tool handlers must still check current scope,
// library, visibility and exact existence before calling the usual memory APIs.
export function resolveShortMemoryRef(sessionId, value, scope) {
  const match = typeof value === 'string' && SHORT_REF.exec(value.trim())
  if (!match) return null
  try {
    const encoded = sessionMemoryRefAt(sessionId, Number(match[1] || match[2]))
    const row = typeof encoded === 'string' && JSON.parse(encoded)
    if (Array.isArray(row) && row.length === 3) {
      const [kind, libraryId, id] = row
      if (kind === scope && typeof id === 'string' && MEMORY_ID.test(id)
        && (scope === 'global' ? libraryId === null : scope === 'private' && isSafeId(libraryId))) {
        return { scope, libraryId, id }
      }
    }
  } catch {
    // Never pass the contents of a malformed slot to a model or log.
    warn('invalid or unavailable short memory reference table')
  }
  throw Object.assign(new Error('unknown memory reference in this conversation or scope'), { code: 'MEMORY_NOT_FOUND' })
}

// Each injection owns its placeholders. Only renderers create them, so a quoted
// card, library suffix or full ID inside user text cannot consume another slot.
// Allocate in final display order, after truncation and budget selection.
export function memoryDisplay(sessionId, homeLibraryId) {
  const prefix = `\uE000${randomBytes(5).toString('hex')}:`
  const markers = new RegExp(`${prefix}(\\d+)\uE001`, 'g')
  const parts = []
  const mark = (ref, original, suffix = false) => `${prefix}${parts.push({ ref, original, suffix }) - 1}\uE001`
  return {
    id: (id, libraryId = homeLibraryId) => mark({ scope: libraryId == null ? 'global' : 'private', libraryId, id }, id),
    library: (ref, separator) => mark(ref, separator + 'library=' + ref.libraryId, true),
    render(text) {
      const refs = []
      for (const [, index] of text.matchAll(markers)) {
        const part = parts[index]
        if (part && !part.suffix) refs.push(part.ref)
      }
      const names = shortMemoryRefs(sessionId, refs)
      return text.replace(markers, (token, index) => {
        const part = parts[index]
        if (!part) return token
        const name = names.get(memoryRefKey(part.ref))
        if (!name) return part.original
        if (!part.suffix) return name
        return part.ref.libraryId === homeLibraryId ? '' : ' · 跨库只读'
      })
    },
  }
}
