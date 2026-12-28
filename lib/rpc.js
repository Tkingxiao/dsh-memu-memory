import { importMemories } from './memory.js'
import { disposeConsolidationRoute } from './fork-model.js'
import { activationUsesFlatSpec } from './curator.js'
import { scheduleFlavor } from './salient-wake.js'
import { noteHostSurface } from './host-surface.js'
import { webUiHtml, WEBUI_PATH, standaloneHtml, standaloneAssetResponse, SETTINGS_PATH } from './webui.js'
import { attachmentThumbnail, streamMediaExport, importMediaStream, rollbackImportedMediaBlobs } from './media.js'
import { warn } from './paths.js'
import { recordErrorDiagnostic } from './diagnostics.js'
import { RPC_ROUTE_POLICY } from './rpc-auth.js'
import { defaultRuntime } from './composition/runtime.js'
import { rejectLibraryRoute, rpcErrorMessage } from './application/routes/dependencies.js'

const { authorizeRpcRequest, dispatch } = defaultRuntime

let rejectionGuardWarned = false

function peerRejection(peer) {
  if (!peer || typeof peer !== 'object') return undefined
  // Modern Peers carry the connection-layer principal. Exact plugin routes do
  // not pass through the host's /api owner-only shortcut, so enforce it here.
  if ('principal' in peer && peer.principal?.kind !== 'owner') return 403
  if (
    peer.disposed === true
    || peer.closed === true
    || peer.signal?.aborted === true
    || peer.readonly === true
    || peer.isOwner === false
    || (typeof peer.role === 'string' && peer.role && peer.role !== 'owner' && peer.role !== 'admin')
  ) return 403
  return undefined
}

function requestRejectionOf(connection, req) {
  try {
    if (typeof connection?.requestRejection === 'function') return connection.requestRejection(req)
    // 0.2.3-alpha.1 起 requestRejection 从 connection 服务上移除，公开面换成
    // `admit(request): { peer } | { rejection }`，因此按接口存在性选择守卫。
    // isTrustedApiRequest 仅在服务实际暴露该方法时使用。
    if (typeof connection?.admit === 'function') {
      const admission = connection.admit(req)
      // 契约形状为同步 { rejection } | { peer }；返回 Promise/{} 等异常形状时 fail-closed 拒绝并告警一次。
      if (admission && typeof admission === 'object' && typeof admission.then !== 'function') {
        if ('rejection' in admission) return admission.rejection
        if (admission.peer !== undefined) return peerRejection(admission.peer)
      }
      try { warn('dsh-memu-memory: connection.admit returned an unrecognized admission shape; request denied fail-closed') } catch {}
      return 403
    }
    if (typeof connection?.isTrustedApiRequest === 'function') {
      return connection.isTrustedApiRequest(req) === true ? undefined : 401
    }
  } catch { return 403 }
  if (!rejectionGuardWarned) {
    rejectionGuardWarned = true
    try {
      warn('dsh-memu-memory: host exposes no request-admission guard on connection (neither requestRejection nor admit); RPC routes stay open and rely on per-library authorization only')
    } catch {}
  }
  // 没有守卫能力时保持原语义（放行）：仓库的取舍是「宁可降级并留一行日志，也不 fail
  // closed」。逐条库授权只在宿主实现 authorizeLibrary 时才生效，而它在任何已核对的宿主上
  // 都不存在——所以这一行 warn 是本插件唯一的越权信号，不能省。
  return undefined
}

const ENDPOINT = '/dsh-memu-memory'
export function registerRpc(ctx) {
  try {
    ctx.inject(['connection', 'webServer'], (c) => {
      // §13.6 结构指纹：记录装载时探测到的宿主接口形状，供核对兼容性台账
      // （docs/host-versions.md §13.1）。全部来自既有探测，不做判断、不比版本号。
      try {
        noteHostSurface('rpcGuard', typeof c.connection?.requestRejection === 'function' ? 'requestRejection'
          : typeof c.connection?.admit === 'function' ? 'admit'
            : typeof c.connection?.isTrustedApiRequest === 'function' ? 'isTrustedApiRequest' : 'none')
        const subagents = typeof ctx.get === 'function' ? ctx.get('subagents') : null
        noteHostSurface('activation', subagents?.startActivation ? (activationUsesFlatSpec(subagents) ? 'flat' : 'nested') : 'none')
        // 可选 schedule 服务此刻可能尚未 active：先记一次（缺失为 none），getState 会实时刷新。
        noteHostSurface('schedule', scheduleFlavor(typeof ctx.get === 'function' ? ctx.get('schedule') : null) || 'none')
      } catch { /* 指纹只是旁证，探测失败不得影响装载 */ }
      c.effect(
        () => {
          const route = {
          kind: 'prefix',
          path: ENDPOINT,
          auth: 'required',
          handler: async (req, res, peer) => {
            // Modern WebServer authenticates before dispatch. Retain the capability
            // guard for older hosts and direct handler integrations.
            const rejection = peer ? peerRejection(peer) : requestRejectionOf(c.connection, req)
            if (rejection !== undefined) {
              const status = rejection === 401 || rejection === 503 ? rejection : 403
              res.writeHead(status)
              res.end(status === 401 ? 'unauthorized' : status === 503 ? 'unavailable' : 'forbidden')
              return
            }
            const requestUrl = new URL(req.url || '/', 'http://dsh.internal')
            const pathname = requestUrl.pathname
              .replace(/^\/dsh-memu(?=\/|$)/, ENDPOINT)
            // Entry inventory (§10): dispatch is reachable from exactly
            // three places, each behind authorizeLibraryRoute — the export/import
            // URL routes below (authorized before any body or media read), the
            // GET attachment route (same), and the generic POST gate after the
            // envelope parse. Every other GET here serves static UI bytes or 405s;
            // no handler code path reaches dispatch without passing one gate.
            const exportMatch = /^\/dsh-memu-memory\/export\/([A-Za-z0-9._-]+)\.zip$/.exec(pathname)
            if (req.method === 'GET' && exportMatch) {
              const sessionId = requestUrl.searchParams.has('sessionId') ? requestUrl.searchParams.get('sessionId') : undefined
              if (!(await authorizeRpcRequest(c.connection, req, 'exportLibrary', { libraryId: exportMatch[1], ...(sessionId !== undefined ? { sessionId } : {}) })).allowed) {
                rejectLibraryRoute(res)
                return
              }
              try {
                const payload = await dispatch(ctx, 'exportLibrary', { libraryId: exportMatch[1], ...(sessionId !== undefined ? { sessionId } : {}) })
                await streamMediaExport(exportMatch[1], payload, res)
              } catch (error) {
                recordErrorDiagnostic(error, { code: 'RPC_EXPORT_FAILED', scope: 'rpc', source: 'rpc', operation: 'export', alert: false,
                  context: { sessionId, libraryId: exportMatch[1] } })
                if (!res.headersSent) { res.writeHead(400); res.end('attachment export unavailable') }
              }
              return
            }
            const importMatch = /^\/dsh-memu-memory\/import\/([A-Za-z0-9._-]+)\.zip$/.exec(pathname)
            if (req.method === 'POST' && importMatch) {
              const sessionId = requestUrl.searchParams.has('sessionId') ? requestUrl.searchParams.get('sessionId') : undefined
              if (!(await authorizeRpcRequest(c.connection, req, 'importMemories', { libraryId: importMatch[1], ...(sessionId !== undefined ? { sessionId } : {}) })).allowed) {
                rejectLibraryRoute(res)
                return
              }
              try {
                const bundle = await importMediaStream(importMatch[1], req)
                let value
                try {
                  value = await dispatch(ctx, 'importMemories', {
                    libraryId: importMatch[1], memories: bundle.memories, graph: bundle.graph,
                    lexicon: bundle.lexicon || null, bundleId: bundle.bundleId || null,
                  })
                } catch (error) {
                  try { rollbackImportedMediaBlobs(importMatch[1], bundle) } catch {}
                  throw error
                }
                if (value?.imported === 0) {
                  try { rollbackImportedMediaBlobs(importMatch[1], bundle) } catch {}
                }
                res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
                res.end(JSON.stringify({ ok: true, value: { ...value, missingAttachments: bundle.missing } }))
              } catch (error) {
                recordErrorDiagnostic(error, { code: 'RPC_IMPORT_FAILED', scope: 'rpc', source: 'rpc', operation: 'import', alert: false,
                  context: { sessionId, libraryId: importMatch[1] } })
                res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
                res.end(JSON.stringify({ ok: false, error: { message: rpcErrorMessage(error) } }))
              }
              return
            }
            if (req.method === 'GET' && pathname.startsWith('/dsh-memu-memory/ui-assets/')) {
              const asset = standaloneAssetResponse(pathname, req.headers?.['if-none-match'] || null)
              const type = pathname.endsWith('.png') ? 'image/png' : pathname.endsWith('.svg') ? 'image/svg+xml' : 'application/javascript; charset=utf-8'
              if (asset === null) {
                res.writeHead(404, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' })
                res.end('')
                return
              }
              if (asset.notModified) {
                res.writeHead(304, { 'Cache-Control': 'no-cache', ETag: asset.etag, 'X-Content-Type-Options': 'nosniff' })
                res.end()
                return
              }
              res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', ETag: asset.etag, 'X-Content-Type-Options': 'nosniff' })
              res.end(asset.body)
              return
            }
            if (req.method === 'GET' && (pathname === SETTINGS_PATH || pathname === `${SETTINGS_PATH}/`)) {
              res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
              res.end(standaloneHtml())
              return
            }
            const attachment = /^\/dsh-memu-memory\/attachment\/([A-Za-z0-9._-]+)\/([a-f0-9]{64})$/.exec(pathname)
            if (req.method === 'GET' && attachment) {
              const sessionId = requestUrl.searchParams.has('sessionId') ? requestUrl.searchParams.get('sessionId') : undefined
              if (!(await authorizeRpcRequest(c.connection, req, 'getAttachment', { libraryId: attachment[1], ...(sessionId !== undefined ? { sessionId } : {}) })).allowed) {
                rejectLibraryRoute(res)
                return
              }
              try {
                const thumbnail = await attachmentThumbnail({ libraryId: attachment[1], sha256: attachment[2], sessionId: sessionId ?? null })
                if (!thumbnail) { res.writeHead(404, { 'Cache-Control': 'no-store' }); res.end('attachment missing'); return }
                res.writeHead(200, { 'Content-Type': thumbnail.mime, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' })
                res.end(thumbnail.data)
              } catch (error) {
                recordErrorDiagnostic(error, { code: 'RPC_ATTACHMENT_FAILED', scope: 'rpc', source: 'rpc', operation: 'read', alert: false,
                  context: { sessionId, libraryId: attachment[1] } })
                res.writeHead(error.status || 503, { 'Cache-Control': 'no-store' })
                res.end(error.status === 403 ? 'forbidden' : 'attachment unavailable')
              }
              return
            }
            // The standalone memory wall. Same origin, so the RPC below passes the
            // same auth check the host's own client does.
            if (req.method === 'GET' && (pathname === WEBUI_PATH || pathname === `${WEBUI_PATH}/`)) {
              res.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-store',
              })
              res.end(webUiHtml())
              return
            }
            if (req.method !== 'POST') {
              res.writeHead(405, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ ok: false, error: { code: 'dsh-memu-memory/bad-request', message: 'expected POST', details: {} } }))
              return
            }
            const endpoint = pathname.startsWith(`${ENDPOINT}/`)
              ? pathname.slice(ENDPOINT.length + 1)
              : undefined
            if (!endpoint) {
              res.writeHead(404)
              res.end()
              return
            }
            const chunks = []
            let size = 0
            for await (const chunk of req) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
              size += buf.byteLength
              if (size > 2 * 1024 * 1024) {
                res.writeHead(413, { 'Content-Type': 'application/json', connection: 'close' })
                res.end(JSON.stringify({ ok: false, error: { code: 'dsh-memu-memory/too-large', message: 'body too large', details: {} } }))
                req.destroy()
                return
              }
              chunks.push(buf)
            }
            let envelope
            try {
              envelope = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
            } catch {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ ok: false, error: { code: 'dsh-memu-memory/bad-request', message: 'body is not JSON', details: {} } }))
              return
            }
            if (!envelope || envelope.type !== 'client-request' || typeof envelope.rpcId !== 'string' || typeof envelope.method !== 'string') {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ ok: false, error: { code: 'dsh-memu-memory/bad-request', message: 'invalid client-request envelope', details: {} } }))
              return
            }
            let result
            if (envelope.method !== endpoint) {
              result = {
                ok: false,
                error: {
                  code: 'dsh-memu-memory/bad-request',
                  message: `method ${envelope.method} does not match endpoint ${endpoint}`,
                  details: {},
                },
              }
            } else {
              const payload = envelope.payload || {}
              const auth = await authorizeRpcRequest(c.connection, req, endpoint, payload)
              if (!auth.allowed) {
                if (auth.unknownEndpoint) {
                  const error = new Error(`unknown endpoint: ${endpoint}`)
                  recordErrorDiagnostic(error, { code: 'RPC_HANDLER_FAILED', scope: 'rpc', source: 'rpc', operation: 'dispatch',
                    correlationId: envelope.rpcId, context: { sessionId: payload.sessionId, libraryId: payload.libraryId }, alert: false })
                  result = {
                    ok: false,
                    error: {
                      code: 'dsh-memu-memory/error',
                      message: rpcErrorMessage(error),
                      details: {},
                    },
                  }
                } else {
                  rejectLibraryRoute(res)
                  return
                }
              } else {
                try {
                  result = { ok: true, value: await dispatch(ctx, endpoint, payload) }
                } catch (error) {
                  recordErrorDiagnostic(error, { code: 'RPC_HANDLER_FAILED', scope: 'rpc', source: 'rpc', operation: 'dispatch',
                    correlationId: envelope.rpcId, context: { sessionId: payload.sessionId, libraryId: payload.libraryId }, alert: false })
                  result = {
                    ok: false,
                    error: {
                      code: error?.code || 'dsh-memu-memory/error',
                      message: rpcErrorMessage(error),
                      details: {},
                    },
                  }
                }
              }
            }
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ type: 'server-response', rpcId: envelope.rpcId, result }))
          },
          }
          const disposers = [c.webServer.register(route), c.webServer.register({ ...route, path: '/dsh-memu' })]
          return () => { for (const dispose of disposers) dispose?.() }
        },
        'dsh-memu-memory: rpc',
      )
      try { c.logger?.info?.(`dsh-memu-memory: rpc route ${ENDPOINT} registered`) } catch {}
      // 自定义整理 route 的进程级清理（lib/fork-model.js）：plugin 卸载/停用时把在宿主
      // llm 注册表挂的 dsh-memu-custom route 卸下来。幂等；未注册时是 no-op。这里没有
      // index.js 的改动额度，registerRpc 恰好拥有一个随宿主作用域 dispose 的 effect 面，
      // 生命周期跟随 RPC 注册体走是等价的。
      if (typeof c.effect === 'function') {
        c.effect(() => disposeConsolidationRoute, 'dsh-memu-memory: consolidation route')
      }
    })
  } catch (error) {
    try { ctx.logger?.warn?.(`dsh-memu-memory: rpc unavailable: ${error?.message || error}`) } catch {}
    recordErrorDiagnostic(error, { code: 'RPC_REGISTRATION_FAILED', scope: 'rpc', source: 'rpc', operation: 'start', alert: false })
  }
}

export { ENDPOINT, dispatch, RPC_ROUTE_POLICY, authorizeRpcRequest }
