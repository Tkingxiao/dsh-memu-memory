import { getLibrary, getSessionBinding, getWorkspacePolicy } from '../../../state.js'
import { redactSecrets } from '../../../paths.js'

function bindingView(binding) {
  if (!binding) return null
  const { inbound, shortMemoryRefs, ...value } = binding
  return inbound ? { ...value, inbound: {
    clock: inbound.clock || 0, pendingCount: inbound.pending?.length || 0, retryAt: inbound.retryAt || null,
  } } : value
}

function execFor(sessionId) {
  const binding = getSessionBinding(sessionId)
  const library = binding?.libraryId ? getLibrary(binding.libraryId) : null
  return {
    agent: {
      session: {
        header: {
          id: sessionId,
          cwd: library?.scopeKey || '',
          agentPreset: null,
        },
      },
    },
  }
}

function requireSessionId(payload) {
  const id = payload?.sessionId
  if (typeof id !== 'string' || !id.trim()) throw new Error('sessionId is required')
  return id.trim()
}

// Browser graph actions carry a session id as JSON, while the graph layer uses
// the same execution context as memory reads/writes for scope and visibility.
// Keep direct in-process callers compatible, but never let an HTTP session
// silently degrade into session-less entity management.
function graphArgs(payload) {
  if (payload?.sessionId === undefined) return payload || {}
  return { ...payload, exec: execFor(requireSessionId(payload)) }
}

function entityReviewRead(payload, reader) {
  // A session-bound request must continue through the ordinary graph/memory
  // authorization path. This soft-empty branch is only for host-level aggregate
  // reads from the WebUI, where an old client can still enumerate a library
  // whose folder policy has private memory disabled.
  if (payload?.sessionId === undefined) {
    const libraryId = typeof payload?.libraryId === 'string' ? payload.libraryId.trim() : ''
    const library = libraryId ? getLibrary(libraryId) : null
    if (library && getWorkspacePolicy(library.scopeKey)?.useLibrary === false) {
      return {
        items: [],
        rejectedItems: [],
        total: 0,
        totalExact: true,
        scanComplete: true,
        nextCursor: null,
        disabledByFolderPolicy: true,
      }
    }
  }
  return reader(graphArgs(payload))
}

// Everything that leaves the RPC boundary as an error string goes through here.
// The boundary is the one place a message reaches a renderer, a log file and a
// bug report at once, and upstream errors can quote request URLs or credentials.
const RPC_ERROR_MAX_CHARS = 600
function rpcErrorMessage(error) {
  const raw = String(error?.message || error || 'unknown error')
  try { return redactSecrets(raw).slice(0, RPC_ERROR_MAX_CHARS) } catch { return raw.slice(0, RPC_ERROR_MAX_CHARS) }
}

function rejectLibraryRoute(res) {
  if (res.headersSent) return
  // JSON 信封而非裸文本：standalone fetch 客户端会 response.json()，裸 "forbidden"
  // 抛 SyntaxError（Unexpected token），用户只看到白屏而不是可读错误。
  res.writeHead(403, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ ok: false, error: { code: 'dsh-memu-memory/forbidden', message: 'forbidden', details: {} } }))
}

export {
  bindingView,
  entityReviewRead,
  execFor,
  graphArgs,
  rejectLibraryRoute,
  requireSessionId,
  RPC_ERROR_MAX_CHARS,
  rpcErrorMessage,
}
