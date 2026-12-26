import { REVIEW_ROUTE_DEPENDENCIES } from './dependencies/review.js'

const { getLibrary, loadPrivateIndex, loadGlobalIndex, readPrivateIndex, resolveMemoryReview, visibleToSession, undoGlobalAbsorb, requireAuthorizedSessionScope, requireSessionId, globalGraphModulePromise, globalGraphApi } = REVIEW_ROUTE_DEPENDENCIES

const routes = {
  async listReviews(ctx, payload) {
    // Two queues now: the global curator's and each private library's own
          // (appendix B-14 — a private memory that contradicts an older one lands in
          // pending_review instead of being appended as equally true).
          const libraryId = payload?.libraryId ? String(payload.libraryId) : null
          const index = libraryId
            ? (getLibrary(libraryId) ? loadPrivateIndex(libraryId) : null)
            : loadGlobalIndex()
          if (libraryId && !index) throw new Error('library not found')
          // Reuse the exact gate resolveReview uses: a session that disabled private
          // memory (useLibrary:false) must not read the private pending queue, and a
          // no-library read goes through the global scope. No sessionId stays the
          // management plane (returns null), so aggregate reads keep working.
          const sessionScope = requireAuthorizedSessionScope(payload, libraryId, {
            scope: libraryId ? 'private' : 'global',
            notBoundMessage: 'session is not bound',
          })
          const reviewViewer = sessionScope ? requireSessionId(payload) : null
          return {
            scope: libraryId ? 'private' : 'global',
            libraryId,
            items: Object.entries(index.entries || {})
              .filter(([, e]) => e.status === 'pending_review' && (!sessionScope || visibleToSession(e, reviewViewer, sessionScope.binding)))
              .sort((a, b) => String(b[1].updatedAt || '').localeCompare(String(a[1].updatedAt || '')))
              .map(([id, e]) => ({
                id,
                libraryId,
                title: e.title || '',
                content: String(e.content || '').slice(0, 4000),
                domain: e.domain || (libraryId ? 'private' : 'unknown'),
                confidence: e.confidence ?? null,
                reviewReason: e.reviewReason || '',
                conflictingWith: e.conflictingWith || null,
                // 风险分与 pendingAbsorb 随队列下发，供 UI 显示
                // 「集合吸收」Tag、列出来源标题并按风险排序；旧条目按缺省读取。
                reviewRisk: e.reviewRisk ?? null,
                reviewRiskReasons: Array.isArray(e.reviewRiskReasons) ? e.reviewRiskReasons : [],
                pendingAbsorb: e.pendingAbsorb || null,
                evidence: (e.evidence || []).slice(0, 6),
                updatedAt: e.updatedAt || null,
              })),
          }
  },
  async resolveReview(ctx, payload) {
    {
          // unlink / undo-absorb 操作全局元数据，不执行内容复核
          // ——都不新增路由，仍走 resolveReview 已在的全局复核授权路径；但它们只作用于
          // 全局队列，带 libraryId 的调用是私有复核语义错位，直接报错。
          const reviewAction = String(payload?.action || '')
          if (reviewAction === 'unlink' || reviewAction === 'undo-absorb') {
            if (String(payload?.libraryId || '').trim()) {
              throw new Error(`${reviewAction} is a global review action; pass no libraryId`)
            }
            if (reviewAction === 'unlink') {
              // lib/global-graph.js（F1 包）的 removeGlobalLink，按需加载——与词典核心
              // 同一模式；模块缺席或未导出时抛固定错误（spec §6.7 RPC 约定）。
              try {
                const globalGraph = await globalGraphApi()
                return globalGraph.removeGlobalLink({
                  linkId: payload?.linkId, fromId: payload?.fromId, toId: payload?.toId, kind: payload?.kind,
                })
              } catch (error) {
                if (globalGraphModulePromise) throw error
                throw new Error('link removal lands with F1')
              }
            }
            return undoGlobalAbsorb({ id: String(payload?.id || '') })
          }
          const targetLibraryId = payload?.libraryId ? String(payload.libraryId) : null
          const sessionScope = requireAuthorizedSessionScope(payload, targetLibraryId, {
            scope: targetLibraryId ? 'private' : 'global',
            notBoundMessage: 'session is not bound',
          })
          if (sessionScope && targetLibraryId) {
            const candidate = readPrivateIndex(targetLibraryId).entries?.[String(payload?.id || '')]
            if (candidate && !visibleToSession(candidate, sessionScope.sessionId, sessionScope.binding)) throw new Error('no such pending review')
          }
          return resolveMemoryReview({
            libraryId: targetLibraryId,
            id: String(payload?.id || ''), action: reviewAction,
            resolution: payload?.resolution || 'replace', reason: payload?.reason || '',
            content: payload?.content, title: payload?.title,
            sessionId: payload?.sessionId ? String(payload.sessionId) : null,
          })
        }
        // —— 词典：每本私有库一份；入口先由显式 id（须存在）或会话映射到库 ——
  },
}

export const reviewRoutes = Object.freeze(routes)