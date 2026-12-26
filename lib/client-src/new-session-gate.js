import { React } from './react.js'
import { h } from './constants.js'
import { useCurrentSession, useRpc, useSessionList } from './rpc.js'
import { notifyMemoryWrite } from './sync.js'
import { S, V } from './theme.js'
import { Button, Modal, Toggle } from './ui-primitives.js'
import { renderPromptCards } from './gate/cards.js'
import { CONTEXT_SCOPE_FIELDS, normalizeScopeContext } from './gate/context.js'
import { renderAdvancedLibraryPicker, renderDomainSelector, renderScopeFieldset } from './gate/renderers.js'

// One card = one pair of switches. The card the user clicks, the binding
// written on confirm, and the two checkboxes the sidebar then shows are the
// same three ideas, so the mapping lives in one place: any drift shows up as
// a switch that says the opposite of the card that was picked.
const LAYERS_OF = {
  none: { useLibrary: false, useGlobal: false },
  auto: { useLibrary: true, useGlobal: false },
  global: { useLibrary: false, useGlobal: true },
  both: { useLibrary: true, useGlobal: true },
}
// Only the layers survive "remember my choice"; a one-off pick does not.
const PREFERENCE_OF = { none: 'off', auto: 'auto', global: 'global', both: 'both' }
const CARD_OF = { off: 'none', auto: 'auto', global: 'global', both: 'both' }

function NewSessionGate({ ctx, t, suppressed = false }) {
  const current = useCurrentSession(ctx)
  const list = useSessionList(ctx)
  const call = useRpc(ctx)
  const decided = React.useRef(new Set())
  const knownSessions = React.useRef(null)
  // 已见过的空白会话即使抢先发了消息，也不能丢失尚未作答的询问。
  const pending = React.useRef(new Set())
  const visited = React.useRef(null)
  const deferred = React.useRef(null)
  const failures = React.useRef(new Map())
  const [prompt, setPrompt] = React.useState(null)
  // 默认停在「关闭」：看不见这个弹窗的端（手机原生界面盖住 web）不该被默认全开。
  const [choice, setChoice] = React.useState('none')
  // The card picks the layers; this only picks *which* library carries them.
  // Keeping the two apart is what stops an advanced pick from silently
  // meaning "and whatever the folder policy says about the other switch".
  const [pick, setPick] = React.useState('folder')
  const [libraryId, setLibraryId] = React.useState('')
  const [newName, setNewName] = React.useState('')
  const [dontShow, setDontShow] = React.useState(false)
  // The domain decides both the prompt variant and the memory filter. It
  // used to live only in the sidebar, which is exactly the switch people
  // forget after starting a coding session in an RP workspace.
  const [domain, setDomain] = React.useState('rp')
  const [memoryContext, setMemoryContext] = React.useState({})
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')

  const summary = current ? list.byId?.[current] : null
  const summaryCwd = summary?.cwd
  const summaryBlank = summary?.blank
  const summaryOrigin = summary?.origin

  const hasSummary = Boolean(summary)
  const promptSessionId = prompt?.sessionId

  React.useEffect(() => {
    const ids = new Set([...(Array.isArray(list.ids) ? list.ids : []), ...Object.keys(list.byId || {})])
    if (!ids.size) return
    // 首次列表是历史基线；只有此后新增的会话才可在非空白时进入询问。
    if (!knownSessions.current) {
      knownSessions.current = ids
      return
    }
    for (const id of ids) {
      if (knownSessions.current.has(id)) continue
      knownSessions.current.add(id)
      if (list.byId?.[id]?.origin !== 'subagent') pending.current.add(id)
    }
  }, [list])

  React.useEffect(() => {
    if (suppressed) return
    if (visited.current !== current) {
      visited.current = current
      deferred.current = null
      failures.current.delete(current)
    }
    if (!current || !hasSummary) return
    if (summaryOrigin === 'subagent') { decided.current.add(current); return }
    if (summaryBlank === true) pending.current.add(current)
    if (!pending.current.has(current)) return
    if (deferred.current === current || decided.current.has(current)) return
    if (!summaryCwd || promptSessionId === current) return
    let cancelled = false
    let retryTimer = null
    const check = async () => {
      if (cancelled) return
      try {
        const st = await call('getSessionPromptState', { sessionId: current, cwd: summaryCwd })
        if (cancelled) return
        if (st.binding?.scopeKey === '__default__') {
          await call('initSession', { sessionId: current, cwd: summaryCwd, createLibrary: false })
          if (cancelled) return
        }
        if (st.binding?.domainSource === 'chosen') {
          failures.current.delete(current)
          decided.current.add(current)
          return
        }
        const scopeChosen = st.binding && st.binding.scopeSource !== 'auto'
          && (typeof st.binding.useLibrary === 'boolean' || typeof st.binding.useGlobal === 'boolean')
        if (st.shouldPrompt === false) {
          failures.current.delete(current)
          decided.current.add(current)
          return
        }
        // 「不再询问」只对「文件夹已经替你定好两层」的情况静默套默认值：那种文件夹本来
        // 就没有可选项。其余情况仍然问一次，否则点过「不再询问」之后新会话永远拿不到选择
        // 机会（用户的实际情况就是开关是关的、却没有弹窗）。
        const folderPinned = typeof st.folder?.useLibrary === 'boolean' && typeof st.folder?.useGlobal === 'boolean'
        if (st.settings?.newSessionPromptDismissed && (scopeChosen || folderPinned)) {
          const card = CARD_OF[String(st.settings?.newSessionDefault || 'off')] || 'none'
          const layers = scopeChosen
            ? { useLibrary: st.binding.useLibrary !== false, useGlobal: st.binding.useGlobal !== false }
            : LAYERS_OF[card]
          await call('initSession', { sessionId: current, cwd: summaryCwd, createLibrary: layers.useLibrary })
          if (cancelled) return
          if (!scopeChosen) await call('setSessionScope', { sessionId: current, ...layers })
          if (cancelled) return
          failures.current.delete(current)
          decided.current.add(current)
          return
        }
        failures.current.delete(current)
        setError('')
        const defaultChoice = scopeChosen
          ? st.binding.useLibrary !== false ? st.binding.useGlobal !== false ? 'both' : 'auto'
            : st.binding.useGlobal !== false ? 'global' : 'none'
          : CARD_OF[String(st.settings?.newSessionDefault || 'off')] || 'none'
        setPrompt({
          sessionId: current,
          cwd: summaryCwd,
          libraries: (st.libraries || []).filter((l) => l.scopeKey !== '__default__'),
          domains: Array.isArray(st.domains) && st.domains.length ? st.domains : ['rp', 'coding', 'general', 'mixed'],
          folder: st.folder || null,
          memoryContext: st.binding?.memoryContext || {},
          sceneTime: st.binding?.sceneTime || null,
          defaultChoice,
        })
        setChoice(defaultChoice)
        setPick('folder')
        setDomain(st.binding?.messageChannel ? st.binding.domainOverride || st.binding.domain || 'general' : 'rp')
        setMemoryContext(st.binding?.memoryContext || {})
        setLibraryId((st.libraries || []).find((l) => l.scopeKey !== '__default__')?.id || '')
        // 询问一旦发出，这个对话就先停在「关闭」：手机端的原生界面会把 web
        // 弹窗整个盖住，未作答的对话不该因为文件夹策略的默认值而全开。这里只
        // 写关闭，不写任何开启决定；作答时 confirm 会写回用户真正选的那一层。
        if (!scopeChosen) {
          try {
            if (!st.binding) await call('initSession', { sessionId: current, cwd: summaryCwd, createLibrary: false })
            if (cancelled) return
            await call('setSessionScope', { sessionId: current, useLibrary: false, useGlobal: false, source: 'default-off' })
          } catch (writeError) {
            // 写不进就保持现状：默认值不该把询问本身卡死。
            if (!cancelled) setError(String(writeError?.message || writeError))
          }
          if (cancelled) return
        }
      } catch (e) {
        if (cancelled) return
        const count = (failures.current.get(current)?.count || 0) + 1
        const delay = Math.min(30_000, 1_000 * 2 ** Math.min(count - 1, 5))
        failures.current.set(current, { count, retryAt: Date.now() + delay })
        setError(String(e?.message || e))
        retryTimer = setTimeout(check, delay)
        void call('logClientEvent', { sessionId: current, kind: 'error', message: '新会话记忆询问检查失败，将自动重试', detail: String(e?.message || e) }).catch(() => {})
      }
    }
    const delay = Math.max(0, (failures.current.get(current)?.retryAt || 0) - Date.now())
    if (delay) retryTimer = setTimeout(check, delay)
    else void check()
    return () => { cancelled = true; clearTimeout(retryTimer) }
  }, [current, hasSummary, summaryCwd, summaryBlank, summaryOrigin, promptSessionId, suppressed, call])

  const confirm = async () => {
    if (!prompt) return
    setBusy(true)
    setError('')
    try {
      const context = normalizeScopeContext(memoryContext, t)
      // The card decides the two layers, and it decides them on *every*
      // branch. Leaving either one unwritten is what let ensureSession fill
      // it from the folder policy, so "private memory only" came back as
      // both switches checked in the sidebar.
      const layers = LAYERS_OF[choice] || LAYERS_OF.none
      // The advanced pick only says which library carries the private layer;
      // with no private layer there is nothing to point at.
      const target = layers.useLibrary ? pick : 'folder'
      if (target === 'existing' && libraryId) {
        await call('initSession', { sessionId: prompt.sessionId, cwd: prompt.cwd, libraryId })
      } else if (target === 'new' && newName.trim()) {
        const lib = await call('createLibrary', { name: newName.trim(), cwd: prompt.cwd })
        await call('initSession', { sessionId: prompt.sessionId, cwd: prompt.cwd, libraryId: lib.id })
      } else {
        // The folder's own library, created only when the private layer is
        // actually on: "no memory" and "global only" must not mint one.
        await call('initSession', { sessionId: prompt.sessionId, cwd: prompt.cwd, createLibrary: layers.useLibrary })
      }
      // Always write both switches, so the sidebar reflects the card and not
      // a policy default.
      await call('setSessionScope', { sessionId: prompt.sessionId, ...layers })
      if (CONTEXT_SCOPE_FIELDS.some(key => context[key] !== (prompt.memoryContext[key] || ''))) {
        const saved = await call('setMemoryContext', { sessionId: prompt.sessionId, context, sceneTime: prompt.sceneTime })
        if (CONTEXT_SCOPE_FIELDS.some(key => (saved?.memoryContext?.[key] || '') !== context[key])) throw new Error(t('contextNotApplied'))
        notifyMemoryWrite('context', saved?.libraryId)
      }
      // The domain is written in the same confirm as the memory layers, so
      // the prompt cannot leave the new conversation on the old default.
      await call('setDomain', { sessionId: prompt.sessionId, domain })
      if (dontShow) {
        // Never suppress a scope draft that failed to save. Only the layer
        // preference survives dismissal, not this conversation's role IDs.
        const preference = PREFERENCE_OF[choice]
        await call('setSettings', {
          patch: preference
            ? { newSessionPromptDismissed: true, newSessionDefault: preference }
            : { newSessionPromptDismissed: true },
        })
      }
      decided.current.add(prompt.sessionId)
      setPrompt(null)
    } catch (e) {
      setError(String(e?.message || e))
    } finally {
      setBusy(false)
    }
  }
  const later = async () => {
    if (!prompt) return
    // Dismissing the prompt must never create a library: record only the
    // "don't show again" preference and leave the session unbound.
    try {
      if (dontShow) await call('setSettings', { patch: { newSessionPromptDismissed: true } })
    } catch (e) {
      setError(String(e?.message || e))
    }
    // 宿主复用空白会话；“稍后”只在本次停留期间抑制询问。
    deferred.current = prompt.sessionId
    setPrompt(null)
  }

  if (suppressed || !prompt || prompt.sessionId !== current) return null
  const libraries = prompt.libraries || []
  const folder = prompt.folder || null
  return h(Modal, {
    title: t('memoryPromptTitle'),
    onClose: later,
    className: 'dshm-new-session',
    footer: [
      h(Button, { key: 'later', onClick: later, disabled: busy }, t('later')),
      h(Button, { key: 'ok', onClick: confirm, disabled: busy || (pick === 'existing' && !libraryId) || (pick === 'new' && !newName.trim()), primary: true }, t('confirm')),
    ],
  },
  h('div', { style: { ...S.muted, lineHeight: 1.6 } }, t('memoryPromptBody')),
  error ? h('div', { style: { color: V.danger, fontSize: 12, marginTop: 8 } }, error) : null,
  renderDomainSelector(t, prompt.domains || [], domain, busy, setDomain),
  renderScopeFieldset(t, memoryContext, busy, (key, value) =>
    setMemoryContext((previous) => ({ ...previous, [key]: value }))),
  renderPromptCards(t, folder, choice, busy, setChoice),
  // Existing/new library choice is a power feature; most people want the
  // folder's own library, so it stays collapsed.
  renderAdvancedLibraryPicker(t, libraries, pick, libraryId, newName, setPick, setLibraryId, setNewName),
  h('div', { className: 'dshm-prompt-remember', style: { ...S.row, marginTop: 12 } },
    h(Toggle, { checked: dontShow === true, label: t('rememberChoice'), onChange: setDontShow }),
    h('span', null, t('rememberChoice'))))
}


export {
  LAYERS_OF,
  PREFERENCE_OF,
  CARD_OF,
  NewSessionGate,
}
