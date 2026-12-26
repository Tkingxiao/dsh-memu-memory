import { GRAPH_ROUTE_DEPENDENCIES } from './dependencies/graph.js'

const { getSessionBinding, loadGlobalIndex, readGlobalIndex, effectiveScope, globalList, decayStrength, appliesToDomain, visibleToSession, isMemoryEligible, resolveLibrary, getGraph, getGraphOverview, listEntities, createEntity, confirmEntities, renameEntity, deleteEntity, mergeEntities, suggestEntityMerges, suggestEntityMergeReviews, setEntityMergeRejection, linkEntries, unlinkEntry, purgeAutoLinks, getRelationship, updateRelationship, generateAnchorCandidates, resetAnchorCandidatesCache, getAnchorCandidateEvidence, resolveAnchorReview, refreshPrivateAutoLinks, refreshEntityMentions, clearSuppression, suppressionSet, warn, execFor, requireSessionId, graphArgs, entityReviewRead, globalGraphApi } = GRAPH_ROUTE_DEPENDENCIES

const routes = {
  async getGraph(ctx, payload) {
    // Reuse the private graph endpoint instead of adding a second read method:
          // the authorization map and RPC method count stay unchanged. Global edges
          // have no entity store, so the module is loaded lazily like unlink.
          const args = payload?.sessionId === undefined ? (payload || {})
            : { ...payload, exec: execFor(requireSessionId(payload)) }
          if (args.scope === 'global') {
            let globalBinding = null
            if (payload?.sessionId !== undefined) {
              globalBinding = getSessionBinding(requireSessionId(payload))
              if (!globalBinding || globalBinding.memoryIntegration || effectiveScope(globalBinding).useGlobal !== true) throw new Error('global memory is disabled in this session')
            }
            const globalGraph = await globalGraphApi()
            if (globalBinding) {
              // 全局图谱同样受域过滤、上下文隔离与保密可见性约束：不向会话暴露越界或 secret 节点标题及聚类摘要。
              const viewerSessionId = requireSessionId(payload)
              const canReadGlobal = (entry) => Boolean(entry
                && appliesToDomain(entry, globalBinding)
                && isMemoryEligible(entry, { automatic: true })
                && visibleToSession(entry, viewerSessionId, globalBinding))
              if (args.overview === true) {
                return globalGraph.getGlobalGraphOverview({ ...args, canRead: canReadGlobal })
              }
              const graphResult = globalGraph.getGlobalGraph(args)
              const entries = readGlobalIndex().entries || {}
              const nodes = (graphResult.nodes || []).filter(node => node.missing || canReadGlobal(entries[node.id]))
              const nodeIds = new Set(nodes.map(node => node.id))
              const edges = (graphResult.edges || []).filter(edge => nodeIds.has(edge.from) && nodeIds.has(edge.to))
              const connected = new Set(edges.flatMap(edge => [edge.from, edge.to]))
              const pruned = nodes.filter(node => !node.missing || connected.has(node.id))
              const visibleDomains = [...new Set(pruned.filter(node => !node.missing && node.domain).map(node => node.domain))].sort()
              return { ...graphResult, nodes: pruned, edges, ...(Array.isArray(graphResult.domains) ? { domains: visibleDomains } : {}) }
            }
            return args.overview === true ? globalGraph.getGlobalGraphOverview(args) : globalGraph.getGlobalGraph(args)
          }
          if (args.overview === true) return getGraphOverview(args)
          return getGraph(args)
  },
  async listEntities(ctx, payload) {
    return listEntities(graphArgs(payload))
  },
  async createEntity(ctx, payload) {
    // 手工创建就是一次用户断言：直接 confirmed，并立刻挂上提及边。
          const args = graphArgs(payload)
          const targetLibraryId = resolveLibrary({ ...args, readOnly: true }).libraryId
          const entity = createEntity({ ...args, status: 'confirmed', confirmedBy: 'user', origin: 'user' })
          if (entity?.status === 'confirmed' && targetLibraryId) {
            let suppression = null
            try { suppression = suppressionSet(targetLibraryId) } catch {}
            try {
              refreshEntityMentions({ libraryId: targetLibraryId, entity, suppression,
                sessionId: payload?.sessionId === undefined ? null : requireSessionId(payload), operation: 'auto-link-create' })
            } catch {}
            resetAnchorCandidatesCache()
          }
          return entity
  },
  async renameEntity(ctx, payload) {
    return renameEntity(graphArgs(payload))
  },
  async deleteEntity(ctx, payload) {
    return deleteEntity(graphArgs(payload))
  },
  async mergeEntities(ctx, payload) {
    return mergeEntities(graphArgs(payload))
  },
  async suggestEntityMerges(ctx, payload) {
    return entityReviewRead(payload, suggestEntityMerges)
  },
  async listEntityMergeReviews(ctx, payload) {
    return entityReviewRead(payload, suggestEntityMergeReviews)
  },
  async setEntityMergeRejection(ctx, payload) {
    return setEntityMergeRejection(graphArgs(payload))
  },
  async getAnchorCandidates(ctx, payload) {
    // 派生数据：只读记忆/实体/词典，生成本库的待确认队列快照。
          return payload?.evidenceFor ? getAnchorCandidateEvidence({ ...graphArgs(payload),
            entityId: payload.evidenceFor.entityId, term: payload.evidenceFor.term })
            : generateAnchorCandidates({ ...graphArgs(payload), force: payload?.force === true })
  },
  async resolveAnchorReview(ctx, payload) {
    return resolveAnchorReview(graphArgs(payload))
  },
  async confirmEntities(ctx, payload) {
    // 人工确认是唯一入口：确认后同步补挂提及边，不等下次整理。
          const args = graphArgs(payload)
          const result = confirmEntities({ exec: args.exec, libraryId: args.libraryId, entityIds: args.entityIds, by: 'user' })
          resetAnchorCandidatesCache()
          return result
  },
  async purgeAutoLinks(ctx, payload) {
    // 关系图的“删除全部自动边”：只删 source:'auto'，并写抑制键防复活。
          const args = graphArgs(payload)
          const result = purgeAutoLinks(args)
          resetAnchorCandidatesCache()
          return result
  },
  async clearLinkSuppression(ctx, payload) {
    // 反向操作：清除本库的删除标记；deterministic 模式下顺带全量重算一次。
          const args = graphArgs(payload)
          if (args.exec) throw new Error('whole-library link maintenance requires explicit management access')
          const result = clearSuppression(args.libraryId)
          let rebuilt = null
          try {
            rebuilt = await refreshPrivateAutoLinks({ libraryId: payload?.libraryId, full: true })
          } catch (error) {
            try { warn('auto-link rebuild after suppression clear skipped: ' + (error?.message || error)) } catch {}
          }
          resetAnchorCandidatesCache()
          return { ...result, rebuilt: rebuilt?.applied ? (rebuilt.applied.added + rebuilt.applied.updated) : 0, skipped: rebuilt?.skipped || null }
  },
  async linkEntries(ctx, payload) {
    return linkEntries(graphArgs(payload))
  },
  async unlinkEntry(ctx, payload) {
    return unlinkEntry(graphArgs(payload))
  },
  async getRelationship(ctx, payload) {
    return getRelationship(graphArgs(payload))
  },
  async updateRelationship(ctx, payload) {
    return updateRelationship(graphArgs(payload))
  },
  async listGlobal(ctx, payload) {
    const hasSessionParam = payload?.sessionId !== undefined && payload?.sessionId !== null
          const sessionId = hasSessionParam ? requireSessionId(payload) : null
          if (sessionId) {
            const binding = getSessionBinding(sessionId)
            if (!binding || binding.memoryIntegration || effectiveScope(binding).useGlobal === false) {
              throw new Error('global memory is disabled for this conversation')
            }
          }
          const exec = sessionId ? execFor(sessionId) : { agent: null }
          try {
            const result = await globalList({ exec, domain: payload?.domain, preferIndex: true,
              limit: payload?.limit, offset: payload?.offset, snapshotRevision: payload?.snapshotRevision })
            return {
              warning: result.warning || null,
              source: result.source || null,
              total: result.total, offset: result.offset, snapshotRevision: result.snapshotRevision,
              files: (result.files || []).map((f) => ({
                id: f.name,
                title: f.entry?.title || f.description || '',
                domain: f.entry?.domain || 'unknown',
                appliesTo: f.entry?.appliesTo || [],
                confidence: f.entry?.confidence ?? null,
                evidence: f.entry?.evidence || [],
                layer: f.entry?.layer || 'long_term',
                decay: decayStrength(f.entry),
                createdAt: f.entry?.createdAt || null,
                updatedAt: f.entry?.updatedAt || null,
                source: f.entry?.source || 'inferred',
                status: f.entry?.status || 'active',
                content: String(f.content || '').slice(0, 600),
                // F1/F2 metadata: the global page renders link/absorb tags and the undo
                // button from these fields; without them every tag is silently absent.
                links: Array.isArray(f.entry?.links) ? f.entry.links : [],
                absorbedFrom: Array.isArray(f.entry?.absorbedFrom) ? f.entry.absorbedFrom : [],
                absorbedAt: f.entry?.absorbedAt || null,
                representativeId: f.entry?.representativeId || null,
                absorbOpId: f.entry?.absorbOpId || null,
              })),
            }
          } catch (error) {
            if (error?.code !== 'MEMU_ENGINE_NOT_READY') throw error
            const index = loadGlobalIndex()
            return {
              files: Object.entries(index.entries || {}).filter(([, e]) => (!payload?.domain || e.domain === payload.domain)
                && (!sessionId || (isMemoryEligible(e) && appliesToDomain(e, getSessionBinding(sessionId))))).map(([id, e]) => ({
                id, title: e.title || '', domain: e.domain || 'unknown', appliesTo: e.appliesTo || [],
                confidence: e.confidence ?? null, status: e.status || 'active', content: String(e.content || '').slice(0, 600),
                evidence: e.evidence || [], layer: e.layer || 'long_term', decay: decayStrength(e),
                createdAt: e.createdAt || null, updatedAt: e.updatedAt || null, source: e.source || 'inferred',
                links: Array.isArray(e.links) ? e.links : [],
                absorbedFrom: Array.isArray(e.absorbedFrom) ? e.absorbedFrom : [],
                absorbedAt: e.absorbedAt || null,
                representativeId: e.representativeId || null,
                absorbOpId: e.absorbOpId || null,
              })),
            }
          }
  },
}

export const graphRoutes = Object.freeze(routes)
