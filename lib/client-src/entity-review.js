import { React } from './react.js'
import { h } from './constants.js'
import { libraryOptionLabel } from './session-scope.js'
import { notifyMemoryWrite } from './sync.js'
import { S, V } from './theme.js'
import { Button, Empty, GlyphLayers, Section } from './ui-primitives.js'
import { renderEntityReviewCandidateCard } from './review/cards.js'
import { entityOf, entityReviewCandidateKey } from './review/helpers.js'

function EntityMergeReviewPanel({ call, libraries = [], initialLibraryId = '', sessionId = null, t }) {
  const allLibraries = Array.isArray(libraries) ? libraries : []
  const enabledLibraries = allLibraries.filter(lib => lib?.folderPrivateEnabled !== false)
  const initiallyDisabled = Boolean(initialLibraryId && allLibraries.some(lib => lib.id === initialLibraryId && lib.folderPrivateEnabled === false))
  const [libraryId, setLibraryId] = React.useState(initiallyDisabled ? 'all' : (initialLibraryId || (enabledLibraries.length > 1 ? 'all' : enabledLibraries[0]?.id || 'all')))
  const [snapshot, setSnapshot] = React.useState(null)
  const [cursorState, setCursorState] = React.useState({ key: '', cursor: null })
  const [retry, setRetry] = React.useState(0)
  const [armed, setArmed] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const requestRef = React.useRef(0)
  const reviewCache = React.useRef(new Map())
  const activeLibraryId = libraryId === 'all' || enabledLibraries.some(lib => lib.id === libraryId) ? libraryId : 'all'
  const books = activeLibraryId === 'all' ? enabledLibraries : enabledLibraries.filter(lib => lib.id === activeLibraryId)
  const aggregate = activeLibraryId === 'all'
  const identity = JSON.stringify([activeLibraryId, sessionId, books.map(lib => lib.id)])
  const identityRef = React.useRef(identity)
  identityRef.current = identity
  const cursor = cursorState.key === identity ? cursorState.cursor : null
  const requestKey = JSON.stringify([identity, cursor, retry])

  React.useEffect(() => {
    const request = ++requestRef.current
    let alive = true
    setArmed('')
    setError('')
    setBusy(false)
    if (!books.length) {
      setSnapshot({ key: requestKey, loading: false, items: [], total: null, totalExact: false })
      return () => { alive = false }
    }
    setSnapshot(previous => ({ ...(previous?.identity === identity ? previous : reviewCache.current.get(identity)), identity, key: requestKey, loading: true }))
    const targets = books.filter(lib => !cursor || cursor[lib.id])
    const read = async lib => {
      const result = await call('listEntityMergeReviews', {
        libraryId: lib.id, ...(sessionId && !aggregate && lib.id === (initialLibraryId || enabledLibraries[0]?.id) ? { sessionId } : {}), limit: 20,
        ...(cursor?.[lib.id] ? { cursor: cursor[lib.id] } : {}),
      })
      return { ...result, libraryId: lib.id }
    }
    const fetchPages = async () => {
      const results = new Array(targets.length)
      let index = 0
      await Promise.all(Array.from({ length: Math.min(4, targets.length) }, async () => {
        while (alive && requestRef.current === request && index < targets.length) {
          const i = index++
          try { results[i] = { status: 'fulfilled', value: await read(targets[i]) } }
          catch (reason) { results[i] = { status: 'rejected', reason } }
        }
      }))
      return results
    }
    void fetchPages().then(results => {
      if (!alive || requestRef.current !== request) return
      const pages = results.filter(row => row.status === 'fulfilled').map(row => row.value)
      const failures = results.flatMap((row, index) => row.status === 'rejected'
        ? [`${libraryOptionLabel(targets[index], enabledLibraries)}: ${String(row.reason?.message || row.reason)}`] : [])
      const exact = !cursor && !failures.length && pages.every(page => page.totalExact === true && Number.isSafeInteger(page.total) && page.total >= 0)
      const next = Object.fromEntries(pages.filter(page => typeof page.nextCursor === 'string' && page.nextCursor)
        .map(page => [page.libraryId, page.nextCursor]))
      const pageItems = pages.flatMap(page => (Array.isArray(page.items) ? page.items : []).map(item => ({ ...item, libraryId: page.libraryId })))
      const prevCached = cursor ? reviewCache.current.get(identity) : null
      const isAppend = Boolean(cursor && prevCached?.items?.length)
      let mergedItems = pageItems
      if (isAppend) {
        const seenKeys = new Set(prevCached.items.map(item => String(item.id || item.key || JSON.stringify([item.fromId, item.toId, item.name]))))
        const extra = pageItems.filter(item => {
          const k = String(item.id || item.key || JSON.stringify([item.fromId, item.toId, item.name]))
          if (seenKeys.has(k)) return false
          seenKeys.add(k); return true
        })
        mergedItems = [...prevCached.items, ...extra]
      }
      const totalExact = isAppend ? Boolean(prevCached.totalExact) : exact
      const nextSnapshot = {
        identity, key: requestKey,
        loading: false,
        items: mergedItems,
        total: totalExact ? (isAppend && prevCached.total != null ? prevCached.total : pages.reduce((sum, page) => sum + page.total, 0)) : null,
        totalExact,
        nextCursor: Object.keys(next).length ? next : (isAppend ? prevCached.nextCursor || null : null),
      }
      reviewCache.current.set(identity, nextSnapshot)
      while (reviewCache.current.size > 8) reviewCache.current.delete(reviewCache.current.keys().next().value)
      setSnapshot(nextSnapshot)
      setError(failures.join('\n'))
    }).catch(failure => {
      if (!alive || requestRef.current !== request) return
      setSnapshot({ key: requestKey, loading: false, items: [], total: null, totalExact: false, nextCursor: null })
      setError(String(failure?.message || failure))
    })
    return () => {
      alive = false
      if (requestRef.current === request) requestRef.current++
    }
  }, [call, identity, activeLibraryId, sessionId, cursor, retry])

  React.useEffect(() => {
    if (!armed) return undefined
    const timer = setTimeout(() => setArmed(''), 2500)
    return () => clearTimeout(timer)
  }, [armed])

  const current = snapshot?.identity === identity ? snapshot : reviewCache.current.get(identity) || null
  const loading = !current || current.key !== requestKey || current.loading
  const pending = (Array.isArray(current?.items) ? current.items : []).filter(item =>
    item && item.pending !== false && (!item.status || item.status === 'pending' || item.status === 'pending_review'))
  const shown = pending.length
  const total = Number.isSafeInteger(current?.total) ? current.total : shown
  const countLabel = current?.totalExact
    ? t('entityReviewCountExact').replace('{shown}', String(shown)).replace('{total}', String(total))
    : t('entityReviewCountApprox').replace('{shown}', String(shown))

  const runAction = async (item, action) => {
    const source = entityOf(item, 'source')
    const target = entityOf(item, 'target')
    const token = item.reviewToken
    if (!/^[a-f0-9]{64}$/i.test(token || '') || !source.id || !target.id || source.id === target.id) {
      setError(t('entityReviewMissingToken'))
      setArmed('')
      return
    }
    const itemLibraryId = item.libraryId
    if (!books.some(lib => lib.id === itemLibraryId) || busy || loading) return
    const key = JSON.stringify([identity, itemLibraryId, source.id, target.id, token, action])
    if (armed !== key) { setArmed(key); return }
    setArmed('')
    setBusy(true)
    setError('')
    setNotice('')
    try {
      if (action === 'merge') {
        await call('mergeEntities', {
          libraryId: itemLibraryId, ...(sessionId && !aggregate && itemLibraryId === (initialLibraryId || enabledLibraries[0]?.id) ? { sessionId } : {}), targetId: target.id, sourceIds: [source.id], reviewToken: token,
        })
      } else {
        const result = await call('setEntityMergeRejection', {
          libraryId: itemLibraryId, ...(sessionId && !aggregate && itemLibraryId === (initialLibraryId || enabledLibraries[0]?.id) ? { sessionId } : {}), sourceId: source.id, targetId: target.id,
          reviewToken: token, rejected: true, confirmed: true,
        })
        if (result?.ok !== true || result.rejected !== true) throw new Error(t('scopeNotApplied'))
      }
      notifyMemoryWrite('relation', itemLibraryId)
      if (identityRef.current !== identity) return
      setNotice(t(action === 'merge' ? 'entityReviewMergeDone' : 'entityReviewExcludeDone'))
      setCursorState({ key: identity, cursor: null })
      setRetry(value => value + 1)
    } catch (failure) {
      if (identityRef.current === identity) setError(String(failure?.message || failure))
    } finally { if (identityRef.current === identity) setBusy(false) }
  }
  const candidateCard = item => renderEntityReviewCandidateCard({
    key: entityReviewCandidateKey(identity, item), item, identity, enabledLibraries, armed, busy, loading, runAction, t,
  })

  return h(Section, {
    title: t('entityReviewTitle'), desc: t('entityReviewDesc'), icon: GlyphLayers,
    right: h(Button, { style: S.ghost, disabled: busy || loading, onClick: () => { setArmed(''); setCursorState({ key: identity, cursor: null }); setRetry(value => value + 1) } }, t('refresh')),
  },
  enabledLibraries.length
    ? h('label', { className: 'dshm-entity-review-toolbar' },
      h('span', null, t('entityReviewLibrary')),
      h('select', { className: 'dshm-setting-input', value: activeLibraryId, 'aria-label': t('entityReviewLibrary'),
        onChange: event => { setArmed(''); setCursorState({ key: '', cursor: null }); setLibraryId(event.target.value) } },
      enabledLibraries.length > 1 ? h('option', { value: 'all' }, t('allLibraries')) : null,
      enabledLibraries.map(lib => h('option', { key: lib.id, value: lib.id }, libraryOptionLabel(lib, enabledLibraries)))))
    : h('div', { style: S.muted }, t('entityReviewEmpty')),
  h('div', { className: 'dshm-entity-review-status', role: 'status' },
    current && activeLibraryId ? h('span', null, countLabel) : null,
    loading ? h('span', null, t('entityReviewLoading')) : null),
  initiallyDisabled ? h('div', { className: 'dshm-settings-note', role: 'status', style: { marginTop: 8 } }, t('entityReviewFolderDisabled')) : null,
  error ? h('div', { className: 'dshm-error', role: 'alert', style: { marginTop: 8, overflowWrap: 'anywhere' } }, `${t('entityReviewError')}: ${error}`) : null,
  notice ? h('div', { role: 'status', style: { ...S.muted, margin: '8px 0', color: V.accent } }, notice) : null,
  h('div', { className: 'dshm-entity-review-content', 'aria-busy': loading },
  activeLibraryId && !error && pending.length === 0 ? h(Empty, null, t(loading ? 'entityReviewLoading' : 'entityReviewAllEmpty')) : null,
  h('div', { className: 'dshm-entity-review-list' }, pending.filter(item => item.reviewState === 'human').map(candidateCard)),
  pending.some(item => item.reviewState !== 'human') ? h('details', { className: 'dshm-entity-review-auto' },
    h('summary', null, t('entityReviewModel'), ' · ', String(pending.filter(item => item.reviewState !== 'human').length)),
    h('p', { className: 'dshm-settings-note' }, t('entityReviewAutoHint')),
    h('div', { className: 'dshm-entity-review-list' }, pending.filter(item => item.reviewState !== 'human').map(candidateCard))) : null,
  current?.nextCursor ? h(Button, { style: { ...S.ghost, marginTop: 8 }, disabled: busy || loading, onClick: () => {
    setArmed(''); setCursorState({ key: identity, cursor: current.nextCursor })
  } }, t('entityReviewMore')) : null))
}


export {
  EntityMergeReviewPanel,
}
