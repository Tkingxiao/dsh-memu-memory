import { LEXICON_ROUTE_DEPENDENCIES } from './dependencies/lexicon.js'

const { listLibraries, getSessionBinding, domainOf, normalizeMemoryContext, ALL_LEXICON_ID, GLOBAL_LEXICON_ID, lexiconSearch, lexiconSources, requireAuthorizedSessionScope, requireSessionId, lexiconApi, lexiconTermVisibleToSession, lexiconLibraryId, lexiconTermView, lexiconFilterPage, LEXICON_PUBLIC_STATUSES } = LEXICON_ROUTE_DEPENDENCIES

const routes = {
  async lexiconList(ctx, payload) {
    const lexicon = await lexiconApi()
          // 「全部词典」：合并全局词典 + 所有私有库，只读聚合。每条带来源库 id/名，
          // 客户端据此把编辑/归档/删除路由回词条所属的那一本；写操作不接受 'all'。
          if (String(payload?.libraryId || '').trim() === ALL_LEXICON_ID) {
            const rows = []
            const errors = []
            const collect = (bookId, bookName) => {
              let data
              try { data = lexicon.loadLexicon(bookId) } catch (error) {
                // 损坏/被隔离的库跳过并留痕（fail-open 必配可观测信号），不让一本坏库
                // 拖垮整个聚合视图——与 browseWall 的逐库 errors 同一口径。
                errors.push({ libraryId: bookId, error: String(error?.message || error) })
                return
              }
              for (const [termId, e] of Object.entries(data.terms || {})) {
                const status = e?.status || 'active'
                if (!LEXICON_PUBLIC_STATUSES.includes(status)) continue
                rows.push({ ...e, id: termId, status, libraryId: bookId, libraryName: bookName })
              }
            }
            collect(GLOBAL_LEXICON_ID, GLOBAL_LEXICON_ID)
            for (const library of listLibraries()) collect(library.id, library.name || library.id)
            const view = lexiconFilterPage(rows, payload)
            return {
              libraryId: ALL_LEXICON_ID,
              scope: 'all',
              version: null,
              items: view.rows.map((e) => ({ ...lexiconTermView(e), libraryId: e.libraryId, libraryName: e.libraryName })),
              total: view.total,
              page: view.page,
              pages: view.pages,
              pageSize: view.pageSize,
              counts: view.counts,
              statusCounts: view.statusCounts,
              domain: view.domain, domains: view.domains, domainCounts: view.domainCounts,
              errors,
            }
          }
          const libraryId = lexiconLibraryId(payload)
          const sessionScope = requireAuthorizedSessionScope(payload, libraryId)
          const data = lexicon.loadLexicon(libraryId)
          // 公开两态（§2.1）：pending/rejected 是内部状态与墓碑，列表永不返回。
          const rows = Object.entries(data.terms || {})
            .map(([termId, e]) => ({ ...e, id: termId, libraryId, status: e?.status || 'active' }))
            .filter((e) => LEXICON_PUBLIC_STATUSES.includes(e.status)
              && (!sessionScope || lexiconTermVisibleToSession(e, sessionScope.binding)))
          const view = lexiconFilterPage(rows, payload)
          return {
            libraryId,
            scope: libraryId === GLOBAL_LEXICON_ID ? 'global' : 'private',
            version: data.version ?? null,
            items: view.rows.map(lexiconTermView),
            total: view.total,
            page: view.page,
            pages: view.pages,
            pageSize: view.pageSize,
            counts: view.counts,
            statusCounts: view.statusCounts,
            domain: view.domain, domains: view.domains, domainCounts: view.domainCounts,
          }
  },
  async lexiconSearch(ctx, payload) {
    const explicit = String(payload?.libraryId || '').trim()
          const libraryId = lexiconLibraryId(payload)
          const query = String(payload?.q ?? payload?.query ?? '').trim()
          if (!query) throw new Error('q is required')
          const explicitSessionScope = explicit && payload?.sessionId !== undefined ? requireAuthorizedSessionScope(payload, libraryId) : null
          // 会话路径带着该会话的 memoryContext 做可见过滤；设置页无 sessionId 显式选库时是管理视角。
          const binding = explicit ? null : getSessionBinding(requireSessionId(payload))
          const lexicon = await lexiconApi()
          const includeArchived = payload?.includeArchived === true
          const hits = binding
            ? (lexiconSources(binding).length
              ? lexiconSearch(binding, query, { includeArchived }).items
              : [])
            : await lexicon.searchLexicon(
              { libraryId, query, memoryContext: explicitSessionScope ? normalizeMemoryContext(explicitSessionScope.binding.memoryContext) : {} },
              { includeArchived },
            )
          return {
            libraryId,
            ...(binding ? { scope: 'session' } : {}),
            items: (Array.isArray(hits) ? hits : []).map((hit) => {
              const e = hit?.entry && typeof hit.entry === 'object' ? hit.entry : hit
              return {
                id: hit?.id || hit?.termId || null,
                ...(hit?.libraryId ? { libraryId: hit.libraryId, libraryName: hit.libraryName || null, lexiconScope: hit.lexiconScope || 'private' } : {}),
                term: e?.term,
                kind: e?.kind || 'term',
                meaning: String(e?.meaning || '').slice(0, 2000),
                usage: String(e?.usage || '').slice(0, 800),
                aliases: Array.isArray(e?.aliases) ? e.aliases.slice(0, 20) : [],
                sensitivity: e?.sensitivity || 'normal',
                status: e?.status || 'active',
                strength: typeof e?.strength === 'number' ? e.strength : null,
                evidence: Array.isArray(e?.evidence) ? e.evidence.slice(0, 6) : [],
                sourceMemoryId: e?.sourceMemoryId || null,
              }
            }),
          }
  },
  async lexiconAdd(ctx, payload) {
    const libraryId = lexiconLibraryId(payload)
          const sessionScope = requireAuthorizedSessionScope(payload, libraryId)
          const term = String(payload?.term || '').trim()
          const kind = String(payload?.kind || '').trim()
          const meaning = String(payload?.meaning || '').trim()
          if (!term) throw new Error('term is required')
          if (!kind) throw new Error('kind is required')
          if (!meaning) throw new Error('meaning is required')
          let resolvedContext = payload?.context
          if (sessionScope?.binding?.memoryContext) {
            const boundCtx = sessionScope.binding.memoryContext
            const incomingCtx = payload?.context && typeof payload.context === 'object' && !Array.isArray(payload.context)
              ? payload.context
              : {}
            const mergedCtx = normalizeMemoryContext({ ...boundCtx, ...incomingCtx })
            if (['channelId', 'characterId', 'worldId', 'branchId'].some((key) => boundCtx[key] && mergedCtx[key] !== boundCtx[key])) {
              throw new Error('lexicon context cannot widen or change the bound conversation')
            }
            resolvedContext = mergedCtx
          }
          const lexicon = await lexiconApi()
          // 领域戳只打给私有库：全局词典是跨领域共享的词汇表，把它戳成当前领域就等于
          // 降级成某一次会话的私有词。没有会话上下文（standalone 管理面）也不戳。
          const stampDomain = libraryId !== GLOBAL_LEXICON_ID && sessionScope
            ? domainOf(sessionScope.binding)
            : null
          const result = await lexicon.upsertLexiconTerm({
            libraryId,
            term,
            kind,
            meaning,
            usage: payload?.usage,
            aliases: Array.isArray(payload?.aliases) ? payload.aliases : undefined,
            examples: Array.isArray(payload?.examples) ? payload.examples : undefined,
            context: resolvedContext,
            knownBy: payload?.knownBy,
            visibility: payload?.visibility,
            sensitivity: payload?.sensitivity,
            confidence: payload?.confidence,
            evidence: payload?.evidence,
            ...(stampDomain ? { domain: stampDomain } : {}),
            // 面板/管理入口是"用户"来源，直接落 active；敏感字段校验在核心层。
            source: 'user',
            status: 'active',
          })
          return { libraryId, ...result }
  },
  async lexiconUpdate(ctx, payload) {
    const libraryId = lexiconLibraryId(payload)
          const sessionScope = requireAuthorizedSessionScope(payload, libraryId)
          const termId = String(payload?.termId || '').trim()
          if (!termId) throw new Error('termId is required')
          const patch = payload?.patch && typeof payload.patch === 'object' && !Array.isArray(payload.patch) ? payload.patch : {}
          // 只开放内容与观感字段；生命周期（归档/恢复）走 lexiconArchive / lexiconRestore，
          // 来源与类型不在这里改。
          // 与 updateMemory 同一规矩：名单外的键明确报错，不静默丢弃。
          const allowed = ['meaning', 'usage', 'aliases', 'examples', 'sensitivity', 'strength', 'visibility', 'context', 'knownBy']
          const unknown = Object.keys(patch).filter((key) => !allowed.includes(key))
          if (unknown.length) throw new Error(`unknown lexicon field: ${unknown.join(', ')}; editable: ${allowed.join(', ')}`)
          const lexicon = await lexiconApi()
          const data = lexicon.loadLexicon(libraryId)
          const existing = (data.terms || {})[termId]
          if (!existing || (sessionScope && !lexiconTermVisibleToSession(existing, sessionScope.binding))) throw new Error('unknown lexicon term')
          let resolvedContext = patch.context ?? existing.context
          if (sessionScope?.binding?.memoryContext) {
            const boundCtx = sessionScope.binding.memoryContext
            const incomingCtx = resolvedContext && typeof resolvedContext === 'object' && !Array.isArray(resolvedContext)
              ? resolvedContext
              : {}
            const mergedCtx = normalizeMemoryContext({ ...boundCtx, ...incomingCtx })
            if (['channelId', 'characterId', 'worldId', 'branchId'].some((key) => boundCtx[key] && mergedCtx[key] !== boundCtx[key])) {
              throw new Error('lexicon context cannot widen or change the bound conversation')
            }
            resolvedContext = mergedCtx
          }
          // 按 termId 原地更新（修改 context / knownBy 时不会分裂出第二条重复词条）。
          const result = await lexicon.upsertLexiconTerm({
            libraryId,
            targetTermId: termId,
            term: existing.term,
            kind: existing.kind,
            meaning: patch.meaning ?? existing.meaning,
            usage: patch.usage ?? existing.usage,
            aliases: patch.aliases ?? existing.aliases,
            examples: patch.examples ?? existing.examples,
            context: resolvedContext,
            knownBy: patch.knownBy !== undefined ? patch.knownBy : (patch.context !== undefined ? patch.context?.knownBy : existing.context?.knownBy),
            visibility: patch.visibility ?? existing.visibility,
            sensitivity: patch.sensitivity ?? existing.sensitivity,
            strength: patch.strength ?? existing.strength,
            confidence: existing.confidence,
            evidence: existing.evidence,
            source: 'user',
          })
          return { libraryId, termId, ...result }
  },
  async lexiconDelete(ctx, payload) {
    {
          const libraryId = lexiconLibraryId(payload)
          const sessionScope = requireAuthorizedSessionScope(payload, libraryId)
          const termId = String(payload?.termId || '').trim()
          if (!termId) throw new Error('termId is required')
          const lexicon = await lexiconApi()
          if (sessionScope) {
            const existing = (lexicon.loadLexicon(libraryId).terms || {})[termId]
            if (!existing || !lexiconTermVisibleToSession(existing, sessionScope.binding)) throw new Error('unknown lexicon term')
          }
          const result = await lexicon.deleteLexiconTerm({ libraryId, termId })
          return { libraryId, ...result }
        }
        // 归档 / 恢复（§2.3）：公开生命周期的两个用户动作，只承认 active↔archived；
        // legacy pending 由迁移收口，rejected 是墓碑（核心 typed 拒绝）。
  },
  async lexiconArchive(ctx, payload) {
    const libraryId = lexiconLibraryId(payload)
          const sessionScope = requireAuthorizedSessionScope(payload, libraryId)
          const termId = String(payload?.termId || '').trim()
          if (!termId) throw new Error('termId is required')
          const lexicon = await lexiconApi()
          if (sessionScope) {
            const existing = (lexicon.loadLexicon(libraryId).terms || {})[termId]
            if (!existing || !lexiconTermVisibleToSession(existing, sessionScope.binding)) throw new Error('unknown lexicon term')
          }
          const result = await lexicon.archiveLexiconTerm({ libraryId, termId })
          return { libraryId, ...result }
  },
  async lexiconRestore(ctx, payload) {
    const libraryId = lexiconLibraryId(payload)
          const sessionScope = requireAuthorizedSessionScope(payload, libraryId)
          const termId = String(payload?.termId || '').trim()
          if (!termId) throw new Error('termId is required')
          const lexicon = await lexiconApi()
          if (sessionScope) {
            const existing = (lexicon.loadLexicon(libraryId).terms || {})[termId]
            if (!existing || !lexiconTermVisibleToSession(existing, sessionScope.binding)) throw new Error('unknown lexicon term')
          }
          const result = await lexicon.restoreLexiconTerm({ libraryId, termId })
          return { libraryId, ...result }
  },
}

export const lexiconRoutes = Object.freeze(routes)