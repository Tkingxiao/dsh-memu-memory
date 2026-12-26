import { React } from './react.js'
import { NS, TAB_ID, TAB_KIND, h } from './constants.js'
import { en, zh } from './i18n.js'
import { LegacyRuntimeGate } from './legacy-runtime.js'
import { NewSessionGate } from './new-session-gate.js'
import { SettingsPage } from './settings-page.js'
import { BetterSidebarMemoryTab, MemoryTab } from './sidebar.js'
import { UI_CSS } from './theme.js'
import { GlyphStack } from './ui-primitives.js'

let ReactDOM = null
try { ReactDOM = require('react-dom/client') } catch {}

function MainGate({ ctx, t }) {
  const [legacyModalOpen, setLegacyModalOpen] = React.useState(false)
  return h(React.Fragment, null,
    h(NewSessionGate, { ctx, t, suppressed: legacyModalOpen }),
    h(LegacyRuntimeGate, { ctx, t, onOpenChange: setLegacyModalOpen }))
}

const name = NS
const mountStandalone = (container, options = {}) => {
  let sequence = 0
  const ctx = {
    standalone: true, get: () => undefined,
    connection: { rpc: { call: async (_path, endpoint, payload) => {
      const response = await fetch('/dsh-memu-memory/' + endpoint, {
        method: 'POST', credentials: 'same-origin', keepalive: true,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'standalone-' + (++sequence), method: endpoint, payload: payload || {} }),
      })
      const rawText = await response.text()
      let envelope = null
      try { envelope = JSON.parse(rawText) } catch {}
      if (!envelope) throw new Error('HTTP ' + response.status + ': ' + String(rawText || '').slice(0, 200))
      if (response.status === 401 || response.status === 403) {
        throw new Error(String(envelope.error?.message || rawText || 'unauthorized').slice(0, 300) + ' (HTTP ' + response.status + ')')
      }
      if (!envelope.result) {
        throw new Error(envelope.error?.message || ('Invalid RPC response: ' + response.status))
      }
      return envelope.result
    } } },
  }
  const dictionary = String(navigator.language || '').startsWith('zh') ? zh : en
  const t = key => dictionary[key] || key
  const style = document.createElement('style')
  style.textContent = UI_CSS
  document.head.appendChild(style)
  const root = ReactDOM.createRoot(container)
  root.render(options.sessionId ? h(MemoryTab, { ctx, t, sessionId: options.sessionId }) : h(SettingsPage, { ctx, t, embedded: false, standalone: true }))
  return () => { root.unmount(); style.remove() }
}
const inject = ['slots', 'locale', 'connection', 'sessions']

const apply = function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-memu-memory: locale')
  const t = ctx.locale.bind(NS)

  ctx.effect(() => {
    const style = document.createElement('style')
    style.setAttribute('data-dsh-memu-memory', 'ui')
    style.textContent = UI_CSS
    document.head.appendChild(style)
    return () => style.remove()
  }, 'dsh-memu-memory: settings stylesheet')

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: NS,
    order: 45,
    label: () => t('nav'),
    locale: NS,
    inject: () => ({ ctx, t }),
  }, SettingsPage))

  // One tab, not two. When dsh-better-sidebar is installed it hosts the panel
  // itself, and its start list shows both registries — so keeping the native
  // tab as well produced two identical "MemU 记忆" entries.
  let nativeDispose = null
  let nativeScope = null

  const betterSidebarOf = (scope) => {
    try {
      const service = scope.get?.('betterSidebar') || scope.betterSidebar
      return service && typeof service.registerTab === 'function' ? service : null
    } catch {
      return null
    }
  }

  const mountNativeTab = () => {
    if (nativeDispose || !nativeScope) return
    if (betterSidebarOf(nativeScope)) return
    nativeDispose = nativeScope.sidebarRightTabs.register({
      id: TAB_ID,
      kind: TAB_KIND,
      title: () => t('nav'),
      guide: [{
        id: 'memory',
        order: 60,
        title: () => t('nav'),
        description: () => t('guideDesc'),
        icon: GlyphStack,
      }],
    })
  }

  const unmountNativeTab = () => {
    if (!nativeDispose) return
    try { nativeDispose() } catch {}
    nativeDispose = null
  }

  ctx.inject(['sidebarRightTabs'], (scope) => {
    nativeScope = scope
    scope.effect(() => {
      mountNativeTab()
      return unmountNativeTab
    }, 'dsh-memu-memory: sidebar tab')
    scope.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab',
      key: TAB_ID,
    }, (props) => h(MemoryTab, { ...props, ctx, t }))), 'dsh-memu-memory: sidebar tab body')
  })

  // Optional third-party panel: dsh-better-sidebar. If it is not installed the
  // inject callback simply never runs, and the native sidebar tab above is all
  // there is. Never import its package — the client bundle purity gate rejects
  // value imports from plugins we do not depend on.
  try {
    ctx.inject?.(['betterSidebar'], (scope) => {
      const service = betterSidebarOf(scope)
      if (!service) return
      // Registered after us? The native tab is already visible; drop it now so
      // the two never coexist.
      unmountNativeTab()
      scope.effect(() => service.registerTab({
        id: `${NS}:memory-better`,
        title: () => t('nav'),
        order: 55,
        single: true,
        // better-sidebar hands every tab body its own props, including
        // `scope.sessionId`. Dropping them here left the panel with no way to
        // know which conversation its tab belonged to, so it fell back to the
        // on-screen conversation and wrote the switches to the wrong one.
        component: (props) => h(BetterSidebarMemoryTab, { ...props, ctx, t }),
      }) ?? null, 'dsh-memu-memory: better-sidebar tab')
    })
  } catch (error) {
    void error
  }

  if (ReactDOM?.createRoot && typeof document !== 'undefined') {
    ctx.inject(['sessions'], (scope) => {
      const container = document.createElement('div')
      container.setAttribute('data-dsh-memu-memory-gate', '')
      document.body.append(container)
      const root = ReactDOM.createRoot(container)
      root.render(h(MainGate, { ctx: scope, t }))
      scope.effect(() => () => {
        try { root.unmount() } catch {}
        container.remove()
      }, 'dsh-memu-memory: new session gate')
    })
  }
}

export {
  name,
  mountStandalone,
  inject,
  apply,
}
