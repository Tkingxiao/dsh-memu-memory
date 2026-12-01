import crypto from 'node:crypto'
import { indexReadRevision } from './state.js'
import { createBoundedCache } from './bounded-cache.js'

// Only ids and sort/filter heads are retained; bodies stay in the authoritative
// index. A page is hydrated after selection, never for the whole library.
const pages = createBoundedCache({ name: 'indexPages', maxBytes: 24 * 1024 * 1024, maxEntries: 32, ttlMs: 60000 })

export function memoryChanged() {
  const error = new Error('MEMORY_CHANGED: memory changed between pages; restart from offset 0')
  error.code = 'MEMORY_CHANGED'
  return error
}

export function pageIndexSources({ sources, offset = 0, limit = null, snapshotRevision = null, viewKey = '', filter = null, domain = null, status = null, query = '' }) {
  const revisions = sources.map(source => [source.scope || 'private', source.libraryId || null, indexReadRevision(source.index)])
  const fingerprint = JSON.stringify([revisions, viewKey, domain || null, status || null, query || ''])
  const revision = crypto.createHash('sha256').update(fingerprint).digest('hex')
  if (snapshotRevision != null && snapshotRevision !== revision) throw memoryChanged()
  // Unknown (non-admitted) objects must never share a cached directory.
  const cacheable = revisions.every(row => row[2] !== null)
  let directory = cacheable ? pages.get(revision) : null
  if (!directory) {
    const rows = []
    const domains = new Set()
    const counts = { active: 0, archived: 0 }
    const summary = { total: 0, active: 0, pinned: 0, marginalized: 0, openLoop: 0, archived: 0 }
    const now = Date.now()
    const needle = String(query || '').normalize('NFKC').toLowerCase()
    for (let sourceIndex = 0; sourceIndex < sources.length; sourceIndex++) {
      const source = sources[sourceIndex]
      for (const id in source.index.entries || {}) {
        const entry = source.index.entries[id]
        if (filter && !filter(entry, source, id)) continue
        const entryDomain = String(entry.domain || (source.scope === 'global' ? 'unknown' : 'general')).normalize('NFKC').trim().toLowerCase()
        domains.add(entryDomain)
        if (domain && entryDomain !== domain) continue
        const entryStatus = entry.status || 'active'
        if (status && entryStatus !== status) continue
        if (needle && ![id, entry.title, entry.content, ...(entry.tags || [])].join(' ').normalize('NFKC').toLowerCase().includes(needle)) continue
        counts[entryStatus === 'archived' ? 'archived' : 'active']++
        summary.total++
        if (entry.marginalized === true) summary.marginalized++
        if (entryStatus === 'archived') summary.archived++
        if (!['archived', 'suppressed', 'expired', 'pending_review', 'superseded'].includes(entryStatus)
          && (!entry.expiresAt || Date.parse(entry.expiresAt) > now)) {
          summary.active++
          if (entry.layer === 'must_remember') summary.pinned++
          if (entry.openLoop === true) summary.openLoop++
        }
        rows.push({ id, sourceIndex, at: String(entry.updatedAt || entry.createdAt || '') })
      }
    }
    rows.sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id)
      || String(sources[a.sourceIndex].libraryId || '').localeCompare(String(sources[b.sourceIndex].libraryId || '')))
    directory = { rows, domains: [...domains].sort(), counts, summary }
    if (cacheable) pages.set(revision, directory)
  }
  const start = Math.max(0, Math.floor(Number(offset) || 0))
  const size = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.min(5000, Math.floor(Number(limit))) : null
  return {
    rows: directory.rows.slice(start, size ? start + size : undefined).map(({ id, sourceIndex }) => ({
      id, source: sources[sourceIndex], entry: sources[sourceIndex].index.entries[id],
    })),
    total: directory.rows.length, offset: start, snapshotRevision: revision,
    domains: directory.domains.slice(), counts: { ...directory.counts },
    summary: { ...directory.summary },
  }
}
