import { React } from './react.js'
import { h } from './constants.js'
import { S } from './theme.js'
import { notifyMemoryWrite } from './sync.js'
import { Button, Empty, Section, Toggle, domainText, sessionLabel } from './ui-primitives.js'

// Library selectors previously showed the whole absolute scope path, which made
// every option a long, nearly identical line. Keep the folder leaf as context and
// disambiguate same-looking names with a short id suffix only when needed.
function libraryBaseLabel(lib) {
  const name = String(lib?.name || lib?.id || '')
  const leaf = String(lib?.scopeKey || '').split(/[\\/]/).filter(Boolean).pop() || ''
  return leaf && leaf.toLowerCase() !== name.toLowerCase() ? `${name} · ${leaf}` : name
}
function libraryOptionLabel(lib, libraries = []) {
  const base = libraryBaseLabel(lib)
  const duplicated = (Array.isArray(libraries) ? libraries : []).filter((item) => libraryBaseLabel(item) === base).length > 1
  return duplicated ? `${base} · ${String(lib?.id || '').slice(-4)}` : base
}

// 域隔离的一句话提示：口径 + 同域库 + 无域旧记忆。条数只说本库，跨库的由共享库列表体现。
function domainScopeText(t, scope) {
  const parts = []
  if (scope.isolated) {
    parts.push(scope.sharedLibraries?.length
      ? t('domainScopeIsolatedShared').replace('{domain}', String(scope.domain || 'general')).replace('{libs}', scope.sharedLibraries.join('、'))
      : t('domainScopeIsolatedAlone'))
  } else {
    parts.push(t('domainScopeLibrary'))
  }
  if (scope.universalEntries) parts.push(t('domainScopeUniversal').replace('{n}', String(scope.universalEntries)))
  return parts.join(' · ')
}

function ContextScope({ binding, sessionId, call, t, onChanged }) {
  const [notice, setNotice] = React.useState('')
  const mounted = React.useRef(true)
  const pending = React.useRef(false)
  React.useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  React.useEffect(() => {
    if (!notice) return undefined
    const timer = setTimeout(() => setNotice(''), 2600)
    return () => clearTimeout(timer)
  }, [notice])
  if (!binding) return null
  return h('details', { className: 'dshm-scope' },
    h('summary', null, t('contextScope')),
    h('form', {
      className: 'dshm-scope-form',
      onSubmit: async event => {
        event.preventDefault()
        if (!mounted.current || pending.current) return
        const values = new FormData(event.currentTarget)
        const context = { ...binding.memoryContext }
        for (const key of ['channelId', 'characterId', 'worldId', 'branchId']) context[key] = String(values.get(key) || '').trim()
        pending.current = true
        setNotice('')
        try {
          const saved = await call('setMemoryContext', { sessionId, context, sceneTime: binding.sceneTime || null })
          if (['channelId', 'characterId', 'worldId', 'branchId'].some(key => (saved?.memoryContext?.[key] || '') !== context[key])) {
            throw new Error(t('contextNotApplied'))
          }
          notifyMemoryWrite('context', binding.libraryId)
          if (!mounted.current) return
          const refreshed = await onChanged?.()
          if (!mounted.current) return
          if (refreshed === false) throw new Error(t('contextRefreshFailed'))
          setNotice(t('saved'))
        } catch (error) {
          if (mounted.current) setNotice(String(error.message || error))
        } finally { pending.current = false }
      },
    },
    ['channelId', 'characterId', 'worldId', 'branchId'].map(key => h('label', { key, className: 'dshm-scope-field' },
      h('span', null, t(key)),
      h('input', {
        name: key,
        defaultValue: binding.memoryContext?.[key] || '',
        'aria-label': t(key),
        maxLength: 128,
      }))),
    h('p', { className: 'dshm-scope-hint' }, t('contextScopeHint')),
    h('div', { className: 'dshm-scope-actions' },
      h(Button, { type: 'submit', primary: true }, t('contextSave')),
      notice ? h('span', { className: 'dshm-scope-note', role: 'status' }, notice) : null)))
}

function SessionActionsPanel({ call, libraries, refreshKey, t }) {
  const [sessions, setSessions] = React.useState([])
  const [target, setTarget] = React.useState('')
  const [library, setLibrary] = React.useState('')
  const [view, setView] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState('')
  const [reload, setReload] = React.useState(0)
  const ownerRef = React.useRef(null)
  if (ownerRef.current?.target !== target) {
    if (ownerRef.current) ownerRef.current.alive = false
    ownerRef.current = { target, alive: true, request: 0, busy: false }
  }
  const owner = ownerRef.current
  const current = () => ownerRef.current === owner && owner.alive
  const refresh = React.useCallback(async () => {
    if (!target || !current()) return null
    const request = ++owner.request
    const value = await call('getSidebarState', { sessionId: target })
    if (!current() || owner.request !== request) return null
    setView({ target, value })
    return value
  }, [call, target])
  React.useEffect(() => {
    owner.alive = true
    return () => { owner.alive = false; owner.request++ }
  }, [target])
  React.useEffect(() => {
    let alive = true
    void call('listSessions', { limit: 200 }).then(value => { if (alive) setSessions(value?.sessions || []) })
      .catch(error => { if (alive) setNotice(String(error?.message || error)) })
    return () => { alive = false }
  }, [call, reload])
  React.useEffect(() => {
    void refresh().catch(error => { if (current()) setNotice(String(error?.message || error)) })
  }, [refresh, refreshKey, reload])
  React.useEffect(() => {
    if (!notice) return undefined
    const timer = setTimeout(() => setNotice(''), 2600)
    return () => clearTimeout(timer)
  }, [notice])
  const data = view?.target === target ? view.value : null
  const row = sessions.find(item => item.id === target)
  const chosenLibrary = library || data?.binding?.libraryId || libraries[0]?.id || ''
  const act = async (method, payload, message, expected) => {
    if (!target || !current() || owner.busy) return
    owner.busy = true; setBusy(true)
    try {
      const result = await call(method, { sessionId: target, ...payload })
      if (method === 'generatePrivate' && result?.ok !== true && result?.error) throw new Error(String(result.error))
      notifyMemoryWrite(method === 'generatePrivate' ? 'memory' : 'context', data?.binding?.libraryId || chosenLibrary)
      if (!current()) return
      const next = await refresh()
      if (next && expected && !expected(next)) throw new Error(t('scopeNotApplied'))
      if (current()) setNotice(method === 'generatePrivate' ? t('sessionActionsOrganizing') : message)
    } catch (error) { if (current()) setNotice(String(error?.message || error)) }
    finally { owner.busy = false; if (current()) setBusy(false) }
  }
  return h(Section, { title: t('sessionActions'), desc: t('sessionActionsHint') },
    h('div', { className: 'dshm-session-form' },
    h('div', { className: 'dshm-session-row' },
      h('label', { className: 'dshm-scope-field' }, t('sessionActionsPick'),
        h('select', { className: 'dshm-setting-input', value: target, 'aria-label': t('sessionActionsPick'),
          onChange: event => { setTarget(event.target.value); setLibrary(''); setBusy(false); setNotice('') } },
        h('option', { value: '' }, t('sessionActionsPick')), sessions.map(item => h('option', { key: item.id, value: item.id }, sessionLabel(item))))),
      h(Button, { title: t('refresh'), onClick: () => setReload(value => value + 1) }, t('refresh'))),
    notice ? h('p', { className: 'dshm-scope-note', role: 'status' }, notice) : null,
    target && !data ? h(Empty, null, t('loading')) : null,
    data ? h(React.Fragment, null,
      h('div', { className: 'dshm-session-row' },
      h('label', { className: 'dshm-scope-field' }, t('sessionActionsLibrary'),
        h('select', { className: 'dshm-setting-input', value: chosenLibrary, 'aria-label': t('sessionActionsLibrary'), onChange: event => setLibrary(event.target.value) },
          libraries.map(item => h('option', { key: item.id, value: item.id }, libraryOptionLabel(item, libraries))))),
      h(Button, { title: data.binding || row?.cwd ? t('sessionActionsBind') : t('needsWorkspaceFirst'), disabled: busy || (!data.binding && !row?.cwd) || !chosenLibrary,
        onClick: () => void act(data.binding ? 'setLibrary' : 'initSession', { ...(!data.binding ? { cwd: row.cwd } : {}), libraryId: chosenLibrary }, t('sessionActionsBound'), next => next.binding?.libraryId === chosenLibrary) }, t('sessionActionsBind'))),
      !data.binding && !row?.cwd ? h('p', { className: 'dshm-scope-note' }, t('needsWorkspaceFirst')) : null,
      data.binding ? h(React.Fragment, null,
        h('div', { className: 'dshm-session-options' },
        ['useLibrary', 'useGlobal'].map(key => h('div', { key, className: 'dshm-session-switch' },
          h('span', null, t(key === 'useLibrary' ? 'usePrivate' : 'useGlobal')),
          h(Toggle, { label: t(key === 'useLibrary' ? 'usePrivate' : 'useGlobal'),
            checked: data.effective?.[key] ?? data.binding[key] !== false, disabled: busy || data.folder?.[key] === false,
            title: data.folder?.[key] === false ? t('folderSwitchOff') : undefined,
            onChange: value => void act('setSessionScope', { [key]: value }, t('saved'), next => next.effective?.[key] === value) }))),
        h('label', { className: 'dshm-scope-field' }, t('domain'),
          h('select', { className: 'dshm-setting-input', value: data.domain || 'general', 'aria-label': t('domain'), disabled: busy,
            onChange: event => { const domain = event.target.value; void act('setDomain', { domain }, t('saved'), next => next.domain === domain) } },
          [...new Set(['general', 'rp', 'coding', 'mixed', ...(data.domains || []), data.domain].filter(Boolean))]
            .map(domain => h('option', { key: domain, value: domain }, domainText(t, domain)))))),
        data.domainScope
          ? h('div', { className: 'dshm-settings-note', style: { ...S.muted, fontSize: 11, lineHeight: 1.45, marginTop: 4 } },
            domainScopeText(t, data.domainScope))
          : null,
        h(ContextScope, { key: JSON.stringify([target, data.binding.memoryContext]), binding: data.binding, sessionId: target, call, t, onChanged: refresh }),
        h('div', { className: 'dshm-session-footer' },
          h(Button, { title: t('organize'), disabled: busy, onClick: () => void act('generatePrivate', {}, t('saved')) }, t('organize')))) : null) : null))
}


export {
  libraryBaseLabel,
  libraryOptionLabel,
  domainScopeText,
  ContextScope,
  SessionActionsPanel,
}
