import { MEMORY_ROUTE_DEPENDENCIES } from './dependencies/memory.js'

const { listLibraries, getLibrary, getSessionBinding, loadPrivateIndex, readPrivateIndex, readGlobalIndex, effectiveScope, privateUpdate, privateRemember, globalSetStatus, decayStrength, importMemories, recordImportBatch, revertImportBatch, visibleToSession, isMemoryEligible, statsView, graphDomain, graphExport, restoreGraphData, getAttachment, attachmentPreview, exportMediaBundle, importMediaBundle, rollbackImportedMediaBlobs, warn, pageIndexSources, assertLibraryAccess, payloadLibraryId, requireAuthorizedSessionScope, execFor, requireSessionId, rpcErrorMessage, lexiconApi, lexiconTermVisibleToSession, mergeLexiconImport } = MEMORY_ROUTE_DEPENDENCIES

const routes = {
  async getStats(ctx, payload) {
    // Read-only: the statistics page must not create a library, and the counters
          // are a sidecar — a damaged one degrades the page, never the memories.
          const id = String(payload?.libraryId || '')
          if (!id) throw new Error('getStats requires a libraryId')
          if (!getLibrary(id)) throw new Error('library not found')
          const sessionScope = requireAuthorizedSessionScope(payload, id)
          const index = loadPrivateIndex(id)
          const rawEntries = index.entries || {}
          const entries = sessionScope
            ? Object.fromEntries(Object.entries(rawEntries).filter(([, entry]) => visibleToSession(entry, sessionScope.sessionId, sessionScope.binding)))
            : rawEntries
          return statsView({
            libraryId: id,
            entries,
            days: payload?.days,
            strengthOf: decayStrength,
          })
  },
  async addMemory(ctx, payload) {
    const id = String(payload?.libraryId || '')
          if (!getLibrary(id)) throw new Error('library not found')
          const sessionScope = requireAuthorizedSessionScope(payload, id)
          const layer = payload?.layer || 'long_term'
          if (layer === 'must_remember' && !String(payload?.pinReason || '').trim()) {
            throw new Error('pinReason is required for must_remember')
          }
          return privateRemember({
            libraryId: id,
            ...(sessionScope ? { exec: execFor(sessionScope.sessionId), context: payload?.context ?? sessionScope.binding.memoryContext } : {}),
            content: payload?.content,
            title: payload?.title,
            layer,
            pinReason: payload?.pinReason,
            pinSource: payload?.pinSource,
            tags: Array.isArray(payload?.tags) ? payload.tags : [],
            openLoop: payload?.openLoop === true,
            disclosure: payload?.disclosure || 'can_tell',
            // In coding sessions only an explicit personal owner opts into session mood.
            owner: payload?.owner || undefined,
            visibility: payload?.visibility || 'shared',
            confidence: payload?.confidence,
            // Left undefined when the panel does not send it, so privateRemember keeps
            // its `inferred` default. A human typing a memory is not the user saying it.
            source: payload?.source || undefined,
            // A date typed into the panel is a commitment the user wants raised, so it
            // is passed straight through; privateRemember validates and rejects junk.
            salientDate: payload?.salientDate ?? null,
          })
  },
  async updateMemory(ctx, payload) {
    const id = String(payload?.id || '')
          if (!id) throw new Error('id is required')
          const patch = payload?.patch || {}
          // 全局条目内容仍由 curator 写（硬规则 2）：管理面这里只开放「从归档恢复」，
          // 其余字段一律拒绝，不做静默丢弃。
          if (payload?.scope === 'global') {
            if (String(payload?.libraryId || '').trim()) throw new Error('global scope takes no libraryId')
            const keys = Object.keys(patch)
            if (keys.length !== 1 || keys[0] !== 'status' || patch.status !== 'active') {
              throw new Error('global memories only support restoring to active here; content stays curator-written')
            }
            return globalSetStatus({ id, status: 'active' })
          }
          // `layer` is here so the browser can promote a short_term draft to long_term,
          // which is the one upgrade path memory.js supports in place.
          // `source` is writable: correcting provenance is the point of showing it.
          // `salientDate` is writable for the same reason: an entry whose year was
          // dropped has to be repairable from the browser, not only from JSON.
          // `emotion`/`dominance` 可写：面板修的是那条记忆所述事件的感受。
          // `emotionSource` 故意不在名单里：来源是审计结论，能改就等于能伪造。
          const allowed = ['content', 'title', 'tags', 'status', 'openLoop', 'disclosure', 'confidence', 'owner', 'visibility', 'layer', 'source', 'salientDate', 'track', 'peak', 'moodValence', 'arousal', 'emotion', 'dominance', 'attachments', 'context']
          // An unknown key used to be dropped in silence, so a typo here or in a script
          // came back as a successful save that changed nothing. Refuse instead: the
          // caller can only fix a field name it is told is wrong.
          const unknown = Object.keys(patch).filter((key) => !allowed.includes(key))
          if (unknown.length) throw new Error(`unknown memory field: ${unknown.join(', ')}; editable: ${allowed.join(', ')}`)
          // The browser edit form must not offer must_remember: granting permanence
          // needs a pin reason, which only the creation path collects. Promoting to
          // must_remember here would hit privateUpdate's refusal anyway.
          if (patch?.layer === 'must_remember') throw new Error('must_remember needs a pin_reason; write it with memu_private_remember from a conversation')
          const args = { id }
          for (const key of allowed) if (patch[key] !== undefined) args[key] = patch[key]
          if (payload?.libraryId) args.libraryId = String(payload.libraryId)
          if (payload?.sessionId !== undefined || !payload?.libraryId) args.exec = execFor(requireSessionId(payload))
          return privateUpdate(args)
  },
  async importMemories(ctx, payload) {
    const id = String(payload?.libraryId || '')
          if (!getLibrary(id)) throw new Error('library not found')
          // Import and revert both write into the private library. A session with
          // private memory disabled (useLibrary:false) must reach neither branch;
          // requireAuthorizedSessionScope enforces the same binding + scope gate the
          // other private routes use. With no sessionId it returns null, so the
          // management plane keeps working.
          requireAuthorizedSessionScope(payload, id)
          if (payload?.revertBatchId) {
            const reverted = await revertImportBatch({ libraryId: id, batchId: String(payload.revertBatchId) })
            // Lexicon terms live behind a lazily loaded module that memory.js must not
            // reach across for, so the undo happens here, where the api already exists.
            let lexiconReverted = 0
            if (reverted.lexiconTermIds?.length) {
              try {
                const lexicon = await lexiconApi()
                for (const termId of reverted.lexiconTermIds) {
                  try { lexicon.deleteLexiconTerm({ libraryId: id, termId }); lexiconReverted += 1 } catch (error) {
                    warn(`revert import: lexicon term ${termId} kept: ${error?.message || error}`)
                  }
                }
              } catch (error) {
                warn(`revert import: lexicon module unavailable, terms kept: ${error?.message || error}`)
              }
            }
            return { ...reverted, lexiconReverted }
          }
          // The payload may be the parsed export (memories array) or the raw file text.
          let memories = payload?.memories
          let graphData = payload?.graph || null
          let lexiconData = payload?.lexicon && typeof payload.lexicon === 'object' && !Array.isArray(payload.lexicon) ? payload.lexicon : null
          let missingAttachments = 0
          let poolRollback = { addedShas: [], createdShas: [] }
          const cleanBundleTag = (value) => {
            const text = value ? String(value).trim() : ''
            return /^[A-Za-z0-9._-]{1,80}$/.test(text) && !['__proto__', 'constructor', 'prototype'].includes(text.toLowerCase()) ? text : null
          }
          let bundleId = cleanBundleTag(payload?.bundleId)
          if (payload?.archiveBase64) {
            const archive = importMediaBundle(id, Buffer.from(String(payload.archiveBase64), 'base64'))
            memories = archive.memories
            graphData = archive.graph
            if (archive.lexicon) lexiconData = lexiconData || archive.lexicon
            missingAttachments = archive.missing
            poolRollback = { addedShas: archive.addedShas || [], createdShas: archive.createdShas || [] }
            bundleId = bundleId || cleanBundleTag(archive.bundleId)
          }
          if (typeof memories === 'string') {
            let parsed = null
            try { parsed = JSON.parse(memories) } catch { throw new Error('that file is not valid JSON') }
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              if (Array.isArray(parsed.memories)) {
                memories = parsed.memories
                graphData = parsed.graph || null
                bundleId = bundleId || cleanBundleTag(parsed.bundleId)
                lexiconData = lexiconData || (parsed.lexicon && typeof parsed.lexicon === 'object' && !Array.isArray(parsed.lexicon) ? parsed.lexicon : null)
              }
              else throw new Error('this JSON has no "memories" array')
            } else if (Array.isArray(parsed)) memories = parsed
            else throw new Error('this JSON has no "memories" array')
          }
          if (!Array.isArray(memories)) throw new Error('memories must be an array')
          // One batch id per install: every entry created by this import carries it, so
          // `revertBatchId` can undo exactly this package without touching old rows.
          // 长度/字符强校验：1.9MB 的 bundleId 写入 2000 条索引会放大成 >3.8GB 字符串撑爆宿主。
          const importBatchId = bundleId || cleanBundleTag(payload?.importBatchId) || `bnd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
          let result
          try {
            result = await importMemories({ libraryId: id, memories, importBatchId })
          } catch (error) {
            try { rollbackImportedMediaBlobs(id, poolRollback) } catch {}
            throw error
          }
          if (result?.imported === 0 && (poolRollback.addedShas.length || poolRollback.createdShas.length)) {
            try { rollbackImportedMediaBlobs(id, poolRollback) } catch {}
          }
          // 先落批次记忆账本再补图谱/词典：后两步若抛错，已落库记忆仍有可撤销凭据。
          recordImportBatch({ libraryId: id, batchId: importBatchId, memories: result.ids || [], entities: [], lexicon: [] })
          const graphRestore = graphData && result.idMap ? restoreGraphData(id, graphData, result.idMap, { origin: importBatchId }) : null
          // 词典是版本化 member（§4.4）：包里带了才合并恢复；term 冲突（规范化后同词）
          // 更新既有词条，active+sensitive 一律跳过并上报，超长字段按核心 clip 落地、
          // term 本身越界/归一化为空才进 failed。
          const lexiconReport = lexiconData ? await mergeLexiconImport(id, lexiconData) : null
          // Record the manifest before answering: an import whose ledger is missing still
          // reverts its memories (index tag), but loses the graph and lexicon halves.
          recordImportBatch({
            libraryId: id,
            batchId: importBatchId,
            memories: result.ids || [],
            entities: graphRestore?.createdEntityIds || [],
            lexicon: lexiconReport?.addedTermIds || [],
          })
          const value = { libraryId: id, ...result, missingAttachments, importBatchId }
          return lexiconReport ? { ...value, lexicon: lexiconReport } : value
  },
  async exportLibrary(ctx, payload) {
    const id = String(payload?.libraryId || '')
          const lib = getLibrary(id)
          if (!lib) throw new Error('library not found')
          const sessionScope = requireAuthorizedSessionScope(payload, id)
          const index = loadPrivateIndex(id)
          const visibleEntries = Object.entries(index.entries || {}).filter(([, e]) => !sessionScope
            || (e?.visibility !== 'secret' && visibleToSession(e, sessionScope.sessionId, sessionScope.binding)))
          const visibleMemoryIds = sessionScope ? new Set(visibleEntries.map(([memId]) => memId)) : null
          // §4.4：导出包带上版本化词典 member。词典核心按需加载失败（加载异常/文件损坏）
          // 时导出不能整个失败——报 unavailable，让导入端知道这份包没有词典。
          let lexiconMember = { version: 1, terms: [], unavailable: null }
          try {
            const lexicon = await lexiconApi()
            const data = lexicon.loadLexicon(id)
            const termEntries = Object.entries(data.terms || {}).filter(([, e]) => !sessionScope
              || (e?.visibility !== 'secret' && lexiconTermVisibleToSession(e, sessionScope.binding)))
            lexiconMember = { version: 1, terms: termEntries.map(([termId, e]) => ({ id: termId, ...e })) }
          } catch (error) {
            lexiconMember.unavailable = rpcErrorMessage(error).slice(0, 300)
          }
          let exportedGraph = graphExport(id)
          if (sessionScope && exportedGraph && typeof exportedGraph === 'object') {
            const allowedEntityIds = new Set()
            for (const [, e] of visibleEntries) {
              for (const link of e?.links || []) {
                const pureMention = link?.source === 'auto' && link?.evidence?.rule === 'entity-mention'
                if (!pureMention && exportedGraph.entities?.[link?.to]) allowedEntityIds.add(link.to)
              }
            }
            const filteredEntities = Object.fromEntries(Object.entries(exportedGraph.entities || {})
              .filter(([entId, ent]) => allowedEntityIds.has(entId) || ent?.createdBySession === sessionScope.sessionId))
            const filteredRels = Object.fromEntries(Object.entries(exportedGraph.relationships || {})
              .filter(([, rel]) => {
                const fromId = rel?.fromId ?? rel?.from
                const toId = rel?.toId ?? rel?.to
                if (!filteredEntities[fromId] || !filteredEntities[toId]) return false
                if (visibleMemoryIds && Array.isArray(rel?.evidenceIds) && rel.evidenceIds.length) {
                  return rel.evidenceIds.every((evId) => visibleMemoryIds.has(evId))
                }
                return true
              }))
            exportedGraph = { ...exportedGraph, entities: filteredEntities, relationships: filteredRels }
          }
          const exported = {
            format: 'dsh-memu-memory-library@1',
            bundleId: `bnd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
            exportedAt: new Date().toISOString(),
            library: { id: lib.id, name: lib.name, scopeKey: lib.scopeKey || null, domain: lib.domain || null },
            memories: visibleEntries.map(([memId, e]) => {
              if (!visibleMemoryIds || !Array.isArray(e?.links)) return { id: memId, ...e }
              return {
                id: memId,
                ...e,
                links: e.links.filter((link) => visibleMemoryIds.has(link?.to) || exportedGraph?.entities?.[link?.to]),
              }
            }),
            graph: exportedGraph,
            lexicon: lexiconMember,
          }
          if (payload?.includeAttachments === true) {
            if (payload?.delivery === 'download') {
              const qs = sessionScope ? `?sessionId=${encodeURIComponent(sessionScope.sessionId)}` : ''
              return { filename: `${id}.zip`, downloadUrl: `/dsh-memu-memory/export/${id}.zip${qs}` }
            }
            return { format: 'dsh-memu-memory-library-zip@1', filename: `${id}.zip`, base64: exportMediaBundle(id, exported).toString('base64') }
          }
          return exported
  },
  async getAttachment(ctx, payload) {
    return getAttachment(payload || {})
  },
  async browseWall(ctx, payload) {
    const explicit = payloadLibraryId(payload)
          const sessionBound = payload?.sessionId !== undefined
          let libraryId = explicit || null
          if (!libraryId && sessionBound) {
            const binding = getSessionBinding(requireSessionId(payload))
            if (!binding?.libraryId) throw new Error('session is not bound to a memory library')
            libraryId = binding.libraryId
          }
          const libraries = libraryId ? [getLibrary(libraryId)] : listLibraries()
          if (libraries.some(library => !library)) throw new Error('library not found')
          const domainFilter = graphDomain(payload?.domain)
          const items = []
          const errors = []
          const sources = []
          let wallBinding = null
          if (sessionBound) {
            wallBinding = getSessionBinding(requireSessionId(payload))
            if (!wallBinding || !effectiveScope(wallBinding).useLibrary) throw new Error('private memory is not enabled for this conversation')
            assertLibraryAccess(getLibrary(libraryId), wallBinding)
          }
          for (const library of libraries) {
            try { sources.push({ scope: 'private', libraryId: library.id, library, index: readPrivateIndex(library.id) }) }
            catch { errors.push({ libraryId: library.id, error: 'memory index unavailable' }) }
          }
          // A session credential addresses only its bound private library; the
          // cross-library wall (including the shared global scope) is a standalone view.
          if (!sessionBound) {
            try { sources.push({ scope: 'global', libraryId: null, library: null, index: readGlobalIndex() }) }
            catch { errors.push({ libraryId: null, error: 'global index unavailable' }) }
          }
          const limit = Math.max(1, Math.min(5000, Number(payload?.limit) || 100))
          const offset = Math.max(0, Math.floor(Number(payload?.offset) || 0))
          const viewerId = wallBinding ? requireSessionId(payload) : null
          const page = pageIndexSources({ sources, limit, offset, domain: domainFilter, snapshotRevision: payload?.snapshotRevision,
            viewKey: 'browseWall', status: payload?.status || null, query: payload?.query || '',
            filter: wallBinding ? (entry) => isMemoryEligible(entry) && visibleToSession(entry, viewerId, wallBinding) : null,
          })
          for (const { id, entry, source } of page.rows) {
              const lib = source.library
              // An unstamped legacy entry reads as `general` in the private graph and
              // `unknown` in the global one (graph.js / listGlobal). The wall shows both
              // scopes side by side, so it keeps that split instead of inventing a third.
              const domain = graphDomain(entry.domain) || (lib ? 'general' : 'unknown')
              items.push({
                id, title: entry.title || '', preview: String(entry.content || '').slice(0, 180),
                libraryId: lib?.id || null, libraryName: lib?.name || 'global',
                domain,
                layer: entry.layer || 'long_term', status: entry.status || 'active',
                source: entry.source || 'inferred', confidence: entry.confidence ?? null,
                accuracy: entry.accuracy ?? null, createdAt: entry.createdAt || null, updatedAt: entry.updatedAt || null,
                expiresAt: entry.expiresAt || null, openLoop: entry.openLoop === true,
                marginalized: entry.marginalized === true, decay: Math.min(1, decayStrength(entry)),
                tags: Array.isArray(entry.tags) ? entry.tags : [], attachmentCount: entry.attachments?.length || 0,
                // Global entries carry F1/F2 metadata; the wall drawer reads it from the
                // same bounded item payload instead of a second full-body request.
                ...(lib ? {} : {
                  links: Array.isArray(entry.links) ? entry.links : [],
                  absorbedFrom: Array.isArray(entry.absorbedFrom) ? entry.absorbedFrom : [],
                  absorbedAt: entry.absorbedAt || null,
                  representativeId: entry.representativeId || null,
                  absorbOpId: entry.absorbOpId || null,
                }),
                // The first usable image becomes the card cover; the drawer requests
                // the full gallery from getMemory. Secret entries come back hidden
                // (no url), so the wall never fetches their pixels.
                attachments: lib && entry.attachments?.length ? attachmentPreview(lib.id, entry, viewerId || undefined) : [],
              })
          }
          // Global memory is shared across libraries and the wall always exposes a
          // global scope. Include it even when a single private library was selected:
          // the single-library authorization covers that library's private rows, and
          // global rows are not library-private data. Without this, the standalone
          // single-library fallback (hosts that deny the all-libraries read) shows an
          // empty global scope.
          return { items, total: page.total, offset, snapshotRevision: page.snapshotRevision,
            domains: page.domains, counts: page.counts, libraries, errors }
  },
}

export const memoryRoutes = Object.freeze(routes)
