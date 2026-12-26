import {
  getSessionQuery,
  listHostSessions,
  readHostSessionTitles,
  sessionQueryCapabilities,
} from '../../../host/index.js'

async function readSessionTitles(sessionQuery, ids) {
  const titles = new Map()
  if (!Array.isArray(ids) || ids.length === 0) return titles
  try {
    if (sessionQueryCapabilities(sessionQuery).readTitleSnapshots) {
      // One result per requested id: `{ sessionId, status, value: { session, title? } }`.
      for (const r of await readHostSessionTitles(sessionQuery, ids) || []) {
        if (r?.status !== 'fulfilled' || !r.sessionId) continue
        const title = r.value?.title?.title || r.value?.session?.title
        if (title && String(title).trim()) titles.set(r.sessionId, String(title).trim())
      }
    }
  } catch {}
  return titles
}

// The host's session corpus is the authority for "this conversation still
// exists". A binding in state.json is deliberately kept after a conversation is
// deleted so its memory library survives; it must not keep the dead row visible.
async function sessionCatalog(ctx) {
  const sessionQuery = getSessionQuery(ctx)
  if (!sessionQueryCapabilities(sessionQuery).listSessions) return null
  try {
    const records = (await listHostSessions(sessionQuery) || [])
      .filter((r) => r?.header?.origin !== 'subagent')
    // `listSessions()` also returns conversations the user archived or whose
    // workspace was removed from DSH: the session log survives both. The global
    // curation picker must apply the same visibility rules as the folder sidebar,
    // otherwise a deleted conversation stays selectable for extraction forever.
    let archived = new Set()
    let members = null
    try {
      const registry = ctx.get?.('workspaceRegistry')
      archived = new Set((registry?.archivedSessionIds || []).map(String))
      const union = new Set()
      for (const workspace of registry?.list?.() || []) {
        for (const id of workspace?.sessionIds || []) union.add(String(id))
      }
      // An empty registry means "no membership information", not "hide everything".
      if (union.size > 0) members = union
    } catch {}
    return {
      sessionQuery,
      byId: new Map(records.map((r) => [r.header.id, r])),
      archived,
      members,
    }
  } catch {
    return null
  }
}

async function recentSessions(ctx, limitHint) {
  const catalog = await sessionCatalog(ctx)
  if (!catalog) return []
  const limit = Math.max(1, Math.min(200, Number(limitHint) || 60))
  const filtered = [...catalog.byId.values()]
    .filter((r) => {
      const id = String(r.header.id)
      if (catalog.archived.has(id)) return false
      if (catalog.members && !catalog.members.has(id)) return false
      return true
    })
    .slice(0, limit)
  const titles = await readSessionTitles(catalog.sessionQuery, filtered.map((r) => r.header.id))
  return filtered.map((r) => ({
    id: r.header.id,
    title: titles.get(r.header.id) || r.header.title || '',
    cwd: r.header.cwd || '',
    createdAt: r.header.createdAt || null,
    agentPreset: r.header.agentPreset || '',
    origin: r.header.origin || null,
    live: r.live === true,
    persisted: r.persisted === true,
  }))
}

export { readSessionTitles, recentSessions, sessionCatalog }
