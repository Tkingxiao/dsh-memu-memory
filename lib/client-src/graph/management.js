import { React } from '../react.js'

function useGraphManagement({ call, active, libraryId, libraries, sessionId, domain, query, nodeKind, nodeStatus, includeOrphans, focusId, focusLibraryId, refreshKey, t }) {
  const [cursor, setCursor] = React.useState(null)
  const [retry, setRetry] = React.useState(0)
  const [page, setPage] = React.useState(null)
  const key = JSON.stringify([active, libraryId, libraries?.map(lib => lib.id), sessionId, domain, query, nodeKind, nodeStatus, includeOrphans, focusId, focusLibraryId, refreshKey, retry])
  const offset = cursor?.key === key ? cursor.offset : 0
  const requestKey = JSON.stringify([key, offset, cursor?.key === key ? cursor.revision : null])
  const request = React.useRef(null)
  if (request.current?.key !== requestKey) {
    if (request.current) request.current.alive = false
    request.current = { key: requestKey, alive: true }
  }
  const owner = request.current
  React.useEffect(() => {
    owner.alive = true
    if (!active || !libraryId) return () => { owner.alive = false }
    const current = () => owner.alive && request.current === owner
    setPage({ key: requestKey, loading: true })
    void (async () => {
      let start = offset, expected = cursor?.key === key ? cursor.revision : undefined
      const changed = () => Object.assign(new Error(t('gsManagerChanged')), { code: 'GRAPH_MANAGEMENT_CHANGED' })
      const read = async (id, position, limit, revision) => {
        const args = { overview: true, management: true, libraryId: id, ...(sessionId && libraryId !== 'all' ? { sessionId } : {}),
          domain: domain || undefined, ...(nodeKind ? { nodeKind } : {}), ...(nodeStatus ? { nodeStatus } : {}),
          includeOrphans, depth: 0, limit, offset: position }
        const value = await call('getGraph', { ...args, ...(focusId ? { focusId } : query ? { query } : {}) })
        if (!current()) return null
        if (revision !== undefined && value?.revision !== revision) throw changed()
        const nodes = value?.nodes, next = position + (nodes?.length || 0)
        if (value?.overview !== true || value.mode !== 'detail' || !Array.isArray(nodes) || nodes.length > limit
          || !Number.isSafeInteger(value.total) || value.total < next
          || nodes.some(node => typeof node.id !== 'string' || node.kind === 'cluster')
          || new Set(nodes.map(node => node.id)).size !== nodes.length
          || (value.nextOffset ?? null) !== (next < value.total ? next : null)
          || next < value.total && (!nodes.length || !value.revision)) throw changed()
        return value
      }
      for (let attempt = 0; current(); attempt++) {
        try {
          let value
          if (libraryId === 'all') {
            const books = (libraries || []).filter(lib => !focusId || lib.id === focusLibraryId)
            const snapshots = new Array(books.length)
            let index = 0
            // Only metadata and one display page: no full-library fan-out.
            await Promise.all(Array.from({ length: Math.min(4, books.length) }, async () => {
              while (current() && index < books.length) {
                const i = index++
                snapshots[i] = await read(books[i].id, 0, 1)
              }
            }))
            if (!current()) return
            const revision = JSON.stringify(books.map((lib, i) => [lib.id, snapshots[i].revision, snapshots[i].total]))
            if (expected !== undefined && revision !== expected) throw changed()
            const total = snapshots.reduce((sum, snapshot) => sum + snapshot.total, 0)
            if (start > total) throw changed()
            const nodes = [], edges = []
            let base = 0
            for (let i = 0; i < books.length && nodes.length < 60; i++) {
              const snapshot = snapshots[i], id = books[i].id
              if (start < base + snapshot.total) {
                const offset = Math.max(0, start - base), limit = Math.min(60 - nodes.length, snapshot.total - offset)
                const page = offset === 0 && limit <= snapshot.nodes.length ? snapshot : await read(id, offset, limit, snapshot.revision)
                if (!current()) return
                if (page.total !== snapshot.total) throw changed()
                const key = raw => JSON.stringify([id, raw])
                nodes.push(...page.nodes.map(node => ({ ...node, rawId: node.id, id: key(node.id), libraryId: id })))
                edges.push(...(page.edges || []).map(edge => ({ ...edge, from: key(edge.from), to: key(edge.to), libraryId: id })))
              }
              base += snapshot.total
            }
            value = { nodes, edges, total, revision, nextOffset: start + nodes.length < total ? start + nodes.length : null }
          } else {
            value = await read(libraryId, start, 60, expected)
            if (!current()) return
            value = { ...value, nodes: value.nodes.map(node => ({ ...node, libraryId })) }
          }
          setPage({ ...value, key: requestKey, offset: start, loading: false })
          return
        } catch (failure) {
          if (!current()) return
          if (failure?.code === 'GRAPH_MANAGEMENT_CHANGED' && attempt < 2) { start = 0; expected = undefined; continue }
          setPage({ key: requestKey, nodes: [], edges: [], offset: 0, loading: false,
            error: (focusId ? t('gsManagerUnavailable') + ': ' : '') + String(failure?.message || failure) })
          return
        }
      }
    })()
    return () => { owner.alive = false }
  }, [call, requestKey])
  const loaded = page?.key === requestKey ? page : null
  return { ...(loaded || {}), nodes: loaded?.nodes || [], edges: loaded?.edges || [],
    loading: !!active && !!libraryId && (!loaded || loaded.loading),
    previous: () => loaded && setCursor({ key, offset: Math.max(0, loaded.offset - 60), revision: loaded.revision }),
    next: () => Number.isInteger(loaded?.nextOffset) && setCursor({ key, offset: loaded.nextOffset, revision: loaded.revision }),
    refresh: () => { setCursor(null); setRetry(value => value + 1) } }
}

export {
  useGraphManagement,
}
