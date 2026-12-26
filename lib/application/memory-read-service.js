/**
 * Application boundary for reading private and global memory indexes.
 *
 * The service owns the list use cases, pagination/snapshot contract and DTO
 * projection. Storage, visibility and host/session lookups stay injected so
 * this module never imports `memory.js` or `state.js` and cannot form a cycle.
 */
export function createMemoryReadService(dependencies = {}) {
  const {
    resolveLibrary,
    assertScopeEnabled,
    sessionIdOf,
    memorySessionId,
    bindingForSession,
    peekBinding,
    domainOf,
    memorySourcesFor,
    domainIsolationEnabled,
    entryInDomainScope,
    isMemoryEligible,
    visibleToSession,
    appliesToDomain,
    getSessionBinding,
    getLibrary,
    readPrivateIndex,
    readGlobalIndex,
    pageIndexSources,
    effectiveVectorRoute,
    engineRoute,
  } = dependencies

  const required = {
    resolveLibrary,
    assertScopeEnabled,
    sessionIdOf,
    memorySessionId,
    bindingForSession,
    peekBinding,
    domainOf,
    memorySourcesFor,
    domainIsolationEnabled,
    entryInDomainScope,
    isMemoryEligible,
    visibleToSession,
    appliesToDomain,
    getSessionBinding,
    getLibrary,
    readPrivateIndex,
    readGlobalIndex,
    pageIndexSources,
    effectiveVectorRoute,
    engineRoute,
  }
  for (const [name, value] of Object.entries(required)) {
    if (typeof value !== 'function') throw new TypeError(`createMemoryReadService requires ${name}`)
  }

  /**
   * 列表一律以索引为权威分页（引擎 listFiles 只用于诊断对账）：向量路由下也不会漏掉
   * vectorPending 或仅落索引的条目，且保持 total/offset/snapshotRevision/status/query 契约。
   */
  async function privateList({ exec, libraryId, preferIndex = false, limit = null, offset = 0, restricted = false, snapshotRevision = null, status = null, domain = null, query = '' }) {
    const scope = resolveLibrary({ exec, libraryId, readOnly: true })
    if (scope.binding) assertScopeEnabled(scope.binding)
    const viewSessionId = sessionIdOf(exec) ? memorySessionId(exec) : null
    const viewBinding = bindingForSession(exec, scope.binding, viewSessionId) ?? getSessionBinding(viewSessionId)
    const currentDomain = domainOf(scope.binding)
    const cross = !libraryId && scope.binding
      ? memorySourcesFor(scope.binding, currentDomain) : [{ libraryId: scope.libraryId, primary: true }]
    const isolateDomain = domainIsolationEnabled()
    const sources = cross.map(source => ({ ...source, scope: 'private', index: readPrivateIndex(source.libraryId) }))
    const page = pageIndexSources({ sources, limit, offset, snapshotRevision, status, domain, query,
      viewKey: JSON.stringify(['privateList', viewSessionId, viewBinding?.memoryContext, scope.binding?.scopeKey, restricted, currentDomain, isolateDomain]),
      filter: (entry, source) => (isolateDomain
        ? entryInDomainScope(entry, { domain: currentDomain, binding: scope.binding, libraryId: source.libraryId, primary: source.primary === true })
        : (source.primary || !entry.domain || entry.domain === currentDomain))
        && ((!viewSessionId && !restricted) || (isMemoryEligible(entry) && visibleToSession(entry, viewSessionId, viewBinding))),
    })
    const names = new Map(sources.map(source => [source.libraryId, getLibrary(source.libraryId)?.name || source.libraryId]))
    const multi = sources.length > 1
    return {
      libraryId: scope.libraryId, source: 'index',
      warning: !preferIndex && effectiveVectorRoute() !== 'lexical' && engineRoute() === 'lexical'
        ? '本地向量未激活（只有 requested，尚未建成 active 代际）；以下列表来自索引，向量库为空' : null,
      ...(multi ? { libraries: sources.map(source => ({ id: source.libraryId, name: names.get(source.libraryId) })) } : {}),
      total: page.total, offset: page.offset, snapshotRevision: page.snapshotRevision, domains: page.domains, counts: page.counts,
      summary: page.summary,
      files: structuredClone(page.rows.map(({ id, source, entry }) => ({ name: id, description: entry.title || '', content: String(entry.content || ''), entry,
        ...(multi ? { libraryId: source.libraryId, libraryName: names.get(source.libraryId) } : {}),
      }))), raw: null, parseWarning: null,
    }
  }

  async function globalList(args) {
    return structuredClone(await globalListImpl(args))
  }

  async function globalListImpl({ exec, domain, preferIndex = false, restricted = false, limit = null, offset = 0, snapshotRevision = null }) {
    const binding = peekBinding(exec)
    if (binding) assertScopeEnabled(binding, { layer: 'global' })
    const index = readGlobalIndex()
    // The domain parameter is a filter, not just a label: the tool schema promises
    // "Optional domain filter", so a caller asking for one domain must not get all.
    const domainFilter = (file) => (!domain || (file.entry?.domain || 'unknown') === domain)
      && ((!sessionIdOf(exec) && !restricted) || (isMemoryEligible(file.entry)
        && visibleToSession(file.entry, memorySessionId(exec), binding)
        && (!sessionIdOf(exec) || appliesToDomain(file.entry, binding || { domain: 'general' }))))
    // 索引是列表的权威来源（与 privateList 一致）；引擎 listFiles 只作诊断对账。
    const route = engineRoute()
    const warning = !preferIndex && effectiveVectorRoute() !== 'lexical' && route === 'lexical'
      ? '本地向量未激活（只有 requested，尚未建成 active 代际）；以下列表来自索引，向量库为空'
      : null
    const page = pageIndexSources({ sources: [{ scope: 'global', libraryId: null, index }], limit, offset, snapshotRevision,
      viewKey: JSON.stringify(['globalList', sessionIdOf(exec), binding?.memoryContext, domainOf(binding), domain, restricted]),
      filter: entry => domainFilter({ entry }),
    })
    return {
      domain: domain || (binding ? domainOf(binding) : 'general'),
      source: 'index',
      warning,
      total: page.total, offset: page.offset, snapshotRevision: page.snapshotRevision,
      files: page.rows.map(({ id, entry }) => ({
        name: id,
        description: entry.title || '',
        content: String(entry.content || ''),
        entry,
      })),
      raw: null,
      parseWarning: null,
    }
  }

  return Object.freeze({ privateList, globalList })
}
