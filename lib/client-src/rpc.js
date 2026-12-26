import { React } from './react.js'
import { EMPTY_SESSIONS } from './constants.js'

async function rpc(ctx, endpoint, payload = {}) {
  const res = await ctx.connection.rpc.call('/dsh-memu-memory', endpoint, payload)
  if (!res || res.ok !== true) throw Object.assign(new Error(res?.error?.message || `rpc ${endpoint} failed`), { code: res?.error?.code })
  return res.value
}

/**
 * Opens the standalone page.
 *
 * The environment decides how, because two of the three ways are commonly
 * blocked: `window.open` (popup blocker) and `<a target="_blank">` (host or
 * browser policy). Navigating *this* tab always works but unloads DSH, and
 * coming back rebuilds the app from scratch — that "forced refresh" is what
 * we had before. So the fallback is an in-app overlay instead.
 *
 * Note `window.open(..., 'noopener')` returns null even on success, which is
 * why the blocked check must not pass that flag.
 */
function openWebUiPage(page = null, { libraryId = null } = {}) {
  // libraryId 走 query：SettingsPage 的 standalone 分支从 search 里取 browseLibId，
  // 跳进去就停在出错记忆所在的库；hash 只决定落到哪个页面。
  // 宿主主题随 URL 带过去，独立壳首帧就按当前深浅色绘制，避免 dark 下闪白。
  const params = new URLSearchParams()
  if (libraryId) params.set('libraryId', libraryId)
  let dark = false
  try { dark = document.body?.hasAttribute('data-ds-dark-theme') || document.documentElement?.dataset?.theme === 'dark' } catch {}
  params.set('theme', dark ? 'dark' : 'light')
  const query = '?' + params.toString()
  let url = '/dsh-memu-memory/ui' + query + '#/settings/' + (page || 'memories')
  try { url = new URL(url, window.location.href).toString() } catch {}
  let win = null
  try { win = window.open(url, '_blank') } catch { win = null }
  if (win) {
    // Keep the opener reference: the page's "返回 DSH" button closes this tab
    // and focuses the app. Same origin, so nothing crosses a trust boundary.
    try { win.focus() } catch {}
    return 'tab'
  }
  try {
    toggleWebUiOverlay(url)
    return 'overlay'
  } catch {
    return 'blocked'
  }
}

/** The same page in an iframe over the app: no new window, no unload. */
function toggleWebUiOverlay(url) {
  const ATTR = 'data-dsh-memu-memory-webui'
  const existing = document.querySelector(`[${ATTR}]`)
  if (existing) {
    if (typeof existing.__close === 'function') existing.__close()
    else existing.remove()
    return
  }
  // The host's own scrollbar sits at the viewport edge, outside any fixed
  // overlay, and shows up as a dark strip on the right. Freeze the host while
  // the panel is open and restore both scroll containers on close.
  const html = document.documentElement || null
  const body = document.body || null
  const previous = {
    html: html?.style?.overflow ?? '',
    body: body?.style?.overflow ?? '',
  }
  if (html?.style) html.style.overflow = 'hidden'
  if (body?.style) body.style.overflow = 'hidden'

  const wrap = document.createElement('div')
  wrap.setAttribute(ATTR, '')
  wrap.style.cssText = [
    'position:fixed', 'inset:0', 'z-index:2147483000', 'display:flex',
    'align-items:center', 'justify-content:center', 'padding:24px',
    // No backdrop-filter on this full-viewport wrapper. Behind it sits the
    // whole host app; with a maximized window every repaint inside the
    // iframe made WebView2 re-blur that backdrop and the panel flickered or
    // lost tiles. A plain dim is cheap and looks the same at 55% black.
    'background:rgba(6,8,12,.6)',
  ].join(';')

  const frame = document.createElement('iframe')
  frame.src = url
  frame.title = 'MemU WebUI'
  // No max-width: the page should fill the overlay's content box. The old
  // 1600px cap left a dark band on wide windows.
  frame.style.cssText = [
    'width:100%', 'height:100%', 'border:0',
    // Opaque, theme-aware: a transparent frame let the host show through
    // while the embedded page painted, which read as flashing at fullscreen.
    'border-radius:16px', 'background:var(--dsw-alias-bg-base, #f4f5f9)',
    'box-shadow:0 30px 80px -30px rgba(0,0,0,.85)',
  ].join(';')

  const closeOverlay = () => {
    try { document.removeEventListener('keydown', onKey) } catch {}
    try { window.removeEventListener('message', onMessage) } catch {}
    try { wrap.remove() } catch {}
    if (html?.style) html.style.overflow = previous.html
    if (body?.style) body.style.overflow = previous.body
  }
  wrap.__close = closeOverlay
  const onKey = (event) => { if (event.key === 'Escape') closeOverlay() }
  // The close control lives inside the page (next to 刷新), because a floating
  // one sat outside the panel and did not read as part of it.
  const onMessage = (event) => {
    if (event.origin !== window.location.origin) return
    if (!event.data || event.data.type !== 'dsh-memu-memory-webui-close') return
    closeOverlay()
  }
  document.addEventListener('keydown', onKey)
  window.addEventListener('message', onMessage)
  // Clicking the dimmed margin outside the panel also closes it.
  wrap.addEventListener('click', (event) => { if (event.target === wrap) closeOverlay() })

  wrap.appendChild(frame)
  document.body.appendChild(wrap)
}

function useRpc(ctx) {
  return React.useCallback((endpoint, payload) => rpc(ctx, endpoint, payload), [ctx])
}

function useCurrentSession(ctx) {
  const source = React.useMemo(() => {
    // 精简/移动端宿主未注入 sidebarRight/uiSession 时，Cordis 代理裸属性访问会抛
    // cannot get property without inject：全部包进 try/catch 且只优先走 ctx.get。
    const probe = (name) => {
      try { return ctx.get?.(name) } catch { return null }
    }
    const sr = probe('sidebarRight')
    if (sr?.mounted?.getSnapshot) {
      return { subscribe: sr.mounted.subscribe.bind(sr.mounted), get: sr.mounted.getSnapshot.bind(sr.mounted) }
    }
    const ui = probe('uiSession')
    const cur = ui?.adapter?.current
    if (cur?.getSnapshot) {
      return { subscribe: typeof cur.subscribe === 'function' ? cur.subscribe.bind(cur) : function () { return function () {} }, get: function () { return cur.getSnapshot()?.key } }
    }
    return null
  }, [ctx])
  return React.useSyncExternalStore(
    source?.subscribe || (() => () => {}),
    source?.get || (() => undefined),
    source?.get || (() => undefined),
  )
}

function useSessionList(ctx) {
  const store = ctx.sessions?.list
  const subscribe = React.useMemo(() => (store?.subscribe ? store.subscribe.bind(store) : () => () => {}), [store])
  const getSnapshot = React.useMemo(() => (store?.getSnapshot ? store.getSnapshot.bind(store) : () => EMPTY_SESSIONS), [store])
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export {
  rpc,
  openWebUiPage,
  toggleWebUiOverlay,
  useRpc,
  useCurrentSession,
  useSessionList,
}
