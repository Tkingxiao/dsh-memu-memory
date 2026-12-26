import crypto from 'node:crypto'
import path from 'node:path'
import { indexDir, readJsonStrict, writeJson, withFileLock, isSafeId } from '../paths.js'
import { getSettings } from '../state.js'
import { privateDomainFilter, domainIsolationEnabled, isMemoryEligible, visibleToSession } from '../memory.js'
import { hasCjk, normalizeForIndex } from './normalize.js'

const fileFor = libraryId => {
  if (!isSafeId(libraryId)) throw new Error('invalid library id')
  return path.join(indexDir(), libraryId + '.anchor-reviews.json')
}

export function readAnchorReviews(libraryId) {
  const result = readJsonStrict(fileFor(libraryId))
  if (result.missing) return { version: 1, items: {} }
  if (!result.ok || result.value?.version !== 1 || !result.value.items || typeof result.value.items !== 'object' || Array.isArray(result.value.items)) {
    throw new Error('cannot read entity assertion reviews')
  }
  return result.value
}

// Access/injection counters are deliberately absent: reading a memory is not new
// identity evidence. Hash every matching row, including those outside the packet.
export function prepareAnchorReviewRows({ index, binding = null, sessionId = null }) {
  const inDomain = sessionId ? privateDomainFilter({ binding, isolate: domainIsolationEnabled(getSettings()) }) : () => true
  return Object.entries(index.entries || {}).filter(([, entry]) =>
    isMemoryEligible(entry, { automatic: true }) && entry.visibility !== 'secret'
    && !['never_say', 'only_if_asked'].includes(entry.disclosure)
    && (!sessionId || (visibleToSession(entry, sessionId, binding) && inDomain(entry))))
    .map(([id, entry]) => {
      const text = `${entry.title || ''}\n${entry.content || ''}`.normalize('NFKC').toLowerCase()
      return { id, entry, text, compact: normalizeForIndex(text) }
    })
}

export function anchorReviewSnapshot({ index, entity = null, term = entity?.name, binding = null, sessionId = null, preparedRows = null }) {
  const matchers = [term, ...(entity?.aliases || [])].filter(Boolean).map(name => {
    const raw = String(name).normalize('NFKC').toLowerCase().trim()
    const key = normalizeForIndex(raw)
    if (!key) return () => false
    if (hasCjk(key)) return row => row.compact.includes(key)
    const pattern = new RegExp(`(?<![a-z0-9])${raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`)
    return row => pattern.test(row.text)
  })
  const rows = (preparedRows || prepareAnchorReviewRows({ index, binding, sessionId }))
    .filter(row => (row.entry.links || []).some(link => entity && link.to === entity.id) || matchers.some(match => match(row)))
    .map(row => [row.id, row.entry])
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, entry]) => ({ id, title: String(entry.title || ''), content: String(entry.content || ''),
      source: entry.source || 'inferred', domain: entry.domain || 'general', context: entry.context || null,
      visibility: entry.visibility || 'shared', disclosure: entry.disclosure || 'can_tell',
      knownBy: entry.known_by || null, storyline: entry.storyline_id || null, branch: entry.branch_id || null }))
  const scope = [binding?.memoryContext || null, binding?.domainOverride || binding?.domain || null]
  const key = JSON.stringify([entity?.id || normalizeForIndex(term), scope])
  const signature = crypto.createHash('sha256').update(JSON.stringify([
    term, entity ? [entity.id, entity.name, entity.kind, entity.aliases || [], entity.status || 'provisional'] : null, rows,
  ])).digest('hex')
  return { key, signature, rows }
}

export function saveAnchorReview(libraryId, snapshot, result, now, assertCurrent, draft) {
  const file = fileFor(libraryId)
  withFileLock(file, () => {
    const store = readAnchorReviews(libraryId)
    assertCurrent?.()
    if (result === 'restore') {
      for (const [key, item] of Object.entries(store.items)) if (item?.signature === snapshot.signature) delete store.items[key]
    } else store.items[snapshot.key] = { signature: snapshot.signature, result, reviewedAt: new Date(now).toISOString(),
      ...((draft || store.items[snapshot.key]?.draft) ? { draft: draft || store.items[snapshot.key].draft } : {}) }
    store.items = Object.fromEntries(Object.entries(store.items)
      .sort(([, a], [, b]) => String(b.reviewedAt).localeCompare(String(a.reviewedAt))).slice(0, 2000))
    writeJson(file, store)
  })
}

export function anchorReviewResult(store, snapshot) {
  const item = store.items[snapshot.key]
  const result = item?.signature === snapshot.signature ? item.result
    : Object.values(store.items).find(row => row?.signature === snapshot.signature)?.result
  return ['confirm', 'dismiss', 'hold'].includes(result) ? result : null
}

export function anchorReviewDraft(store, snapshot) {
  const row = store.items[snapshot.key]?.signature === snapshot.signature ? store.items[snapshot.key]
    : Object.values(store.items).find(item => item?.signature === snapshot.signature)
  return row?.draft || null
}
