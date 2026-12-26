import { React } from '../react.js'
import { h } from '../constants.js'
import { notifyMemoryWrite } from '../sync.js'
import { Button, Tag } from '../ui-primitives.js'
import { buildReviewNameMap, buildReviewPagination, buildReviewRows, buildReviewScanState, buildReviewVisibleCount, groupReviewPairs, reviewKindText, selectAnchorReviewCandidates, selectMergeTarget } from './actions-scan.js'
import { renderReviewEntitiesSection, renderReviewEvidencePanel, renderReviewMergeGroups, renderReviewRejectedHistory, renderReviewReviewedSection, renderReviewTermsSection, renderReviewWorkspaceList } from './actions-render.js'

function GraphActionsPanel({ call, libraryId, sessionId, nodes = [], edges = [], selected,
  refreshKey, t, open, libraryControl, onSummary, onChanged, workspace = false }) {
  const [review, setReview] = React.useState(null)
  const [retry, setRetry] = React.useState(0)
  const [scanCursor, setScanCursor] = React.useState({ key: '', cursor: null })
  const [armed, setArmed] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState('')
  const [limit, setLimit] = React.useState(20)
  const reviewListRef = React.useRef(null)
  const reviewMoreRef = React.useRef(null)
  const [kinds, setKinds] = React.useState({})
  const [link, setLink] = React.useState({ fromId: '', toId: '', kind: 'relation', note: '', confidence: .7 })
  const [merge, setMerge] = React.useState({ sourceId: '', targetId: '' })
  const [reviewTab, setReviewTab] = React.useState('entities')
  const [evidence, setEvidence] = React.useState(null)
  const [picked, setPicked] = React.useState(() => new Set())
  const [reviewQuery, setReviewQuery] = React.useState('')
  const [focusedReview, setFocusedReview] = React.useState('')
  const [draftReview, setDraftReview] = React.useState(null)
  const [batchKind, setBatchKind] = React.useState('person')
  const [mergeTarget, setMergeTarget] = React.useState('')
  const detailRequest = React.useRef(0)
  const ownerRef = React.useRef(null)
  const identity = JSON.stringify([libraryId, sessionId])
  if (ownerRef.current?.identity !== identity) {
    if (ownerRef.current) ownerRef.current.alive = false
    ownerRef.current = { identity, alive: true, request: 0, busy: false }
  }
  const owner = ownerRef.current
  const current = () => owner.alive && ownerRef.current === owner
  const credentials = sessionId ? { sessionId } : {}
  React.useEffect(() => {
    detailRequest.current++; setPicked(new Set()); setFocusedReview(''); setDraftReview(null); setEvidence(null); setArmed('')
    setLimit(workspace ? 100 : 20)
    if (reviewListRef.current) reviewListRef.current.scrollTop = 0
  }, [identity, reviewTab])
  const scanKey = JSON.stringify([identity, refreshKey, retry])
  const cursor = scanCursor.key === scanKey ? scanCursor.cursor : null
  React.useEffect(() => {
    owner.alive = true
    return () => { owner.alive = false; owner.request++ }
  }, [identity])
  React.useEffect(() => {
    const request = ++owner.request
    if (!open || review?.key === scanKey && review.cursor === cursor && !review.loading) return undefined
    const previous = review?.identity === identity ? review : null
    setReview({ ...previous, identity, key: scanKey, cursor, loading: true })
    const mergeRead = call(workspace ? 'listEntityMergeReviews' : 'suggestEntityMerges', { libraryId, ...credentials, ...(cursor ? { cursor } : {}) })
    const anchorRead = cursor && previous?.anchorReady ? Promise.resolve(previous.anchor) : call('getAnchorCandidates', { libraryId, ...credentials })
    void anchorRead.then(anchor => {
      if (current() && owner.request === request) setReview(previous => ({ ...previous, anchor, anchorReady: true }))
    }, () => {})
    void Promise.allSettled([mergeRead, anchorRead]).then(([merges, anchors]) => {
      if (!current() || owner.request !== request) return
      if (merges.status === 'rejected' && cursor) {
        setArmed(''); setReview(null); setScanCursor({ key: scanKey, cursor: null })
        setNotice(t('gsReviewScanReset') + ': ' + String(merges.reason?.code || merges.reason?.message || merges.reason))
        return
      }
      setReview(buildReviewScanState({ identity, scanKey, cursor, previous, merges, anchors }))
    })
    return () => { if (owner.request === request) owner.request++ }
  }, [call, scanKey, cursor, open])
  React.useEffect(() => {
    if (!armed) return undefined
    const timer = setTimeout(() => setArmed(''), 2500)
    return () => clearTimeout(timer)
  }, [armed])
  React.useEffect(() => {
    if (!notice) return undefined
    const timer = setTimeout(() => setNotice(''), 9000)
    return () => clearTimeout(timer)
  }, [notice])
  const value = review?.identity === identity && (open || review.key === scanKey) ? review : null
  const reading = !!open && (!value || (!value.anchorReady && !value.mergeReady) || value.cursor !== cursor)
  const { allProvisional, provisional, candidates, reviewedEntities, reviewedTerms } = selectAnchorReviewCandidates(value?.anchor)
  const pairs = value?.merges || []
  const rejected = value?.rejected || []
  const visibleReviewCount = buildReviewVisibleCount({ reviewTab, provisional, candidates, pairs, reviewedEntities, reviewedTerms, rejected })
  React.useEffect(() => {
    if (!workspace || !open || visibleReviewCount <= limit || typeof IntersectionObserver === 'undefined' || !reviewMoreRef.current) return undefined
    let entered = false
    const observer = new IntersectionObserver(entries => {
      if (entered || !entries.some(entry => entry.isIntersecting)) return
      entered = true; setLimit(number => number + 100)
    }, { root: reviewListRef.current, rootMargin: '0px' })
    observer.observe(reviewMoreRef.current)
    return () => observer.disconnect()
  }, [workspace, open, identity, reviewTab, reviewQuery, visibleReviewCount, limit])
  const { pairTotal, pairTruncated, countCapped, pending, pendingLabel } = buildReviewPagination({ value, pairs, provisional, t })
  const names = buildReviewNameMap({ nodes, libraryId, anchor: value?.anchor, allProvisional, pairs, rejected })
  // Group only the server's suggested pairs; grouping never chooses or executes a merge.
  const groups = groupReviewPairs(pairs)
  const summaryKey = JSON.stringify([identity, pending, reading, countCapped, !!value?.incomplete])
  React.useEffect(() => {
    onSummary?.({ libraryId, pending, loading: reading, capped: countCapped, incomplete: !value || value.incomplete })
  }, [summaryKey])
  const actionKey = (method, payload) => JSON.stringify([identity, method, payload])
  const run = async (method, payload, receipt) => {
    if (!current() || owner.busy || reading) return
    const key = actionKey(method, payload)
    if (armed !== key) { setArmed(key); return }
    owner.busy = true; setBusy(true); setArmed('')
    try {
      const result = await call(method, { libraryId, ...credentials, ...payload })
      if (method === 'setEntityMergeRejection' && (result?.ok !== true || result.rejected !== payload.rejected)) throw new Error(t('scopeNotApplied'))
      notifyMemoryWrite(method === 'updateMemory' ? 'memory' : 'relation', libraryId)
      if (!current()) return
      setNotice(receipt(result)); setRetry(number => number + 1); onChanged?.()
    } catch (error) {
      if (current()) {
        const message = String(error?.message || error)
        const changed = error?.code === 'ENTITY_MERGE_CANDIDATE_CHANGED' || message.includes('ENTITY_MERGE_CANDIDATE_CHANGED')
        setNotice(changed && !message.includes('ENTITY_MERGE_CANDIDATE_CHANGED') ? 'ENTITY_MERGE_CANDIDATE_CHANGED: ' + message : message)
        if (method === 'setEntityMergeRejection' || method === 'mergeEntities' && changed) setRetry(number => number + 1)
      }
    } finally {
      owner.busy = false
      if (current()) setBusy(false)
    }
  }
  const action = (label, method, payload, receipt, disabled = false, title = label) => h(Button, {
    title: t(title), disabled: busy || reading || disabled, onClick: () => void run(method, payload, receipt),
  }, armed === actionKey(method, payload) ? t('gsConfirmAction') : t(label))
  const mergeAction = pair => action('entityMergeAction', 'mergeEntities', { targetId: pair.targetId, sourceIds: [pair.sourceId],
    ...(pair.reviewToken ? { reviewToken: pair.reviewToken } : {}) }, result => {
    let message = t('entityMergeDone').replace('{from}', names.get(pair.sourceId) || pair.sourceId)
      .replace('{to}', names.get(pair.targetId) || pair.targetId).replace('{links}', String(result?.remappedLinks ?? 0))
      .replace('{aliases}', String(result?.aliases?.length ?? 0))
    if (result?.droppedAliases?.length) message += ' ' + t('entityMergeDropped').replace('{n}', String(result.droppedAliases.length))
    if (result?.relationships?.conflicts?.length) message += ' ' + t('entityMergeConflict').replace('{n}', String(result.relationships.conflicts.length))
    return message
  }, !pair.sourceId || !pair.targetId || pair.sourceId === pair.targetId, 'entityMergeHint')
  const rejectAction = (pair, rejected) => action(rejected ? 'gsRejectMerge' : 'gsRestoreMerge', 'setEntityMergeRejection', {
    sourceId: pair.sourceId, targetId: pair.targetId, reviewToken: pair.reviewToken, rejected, confirmed: true,
  }, () => t(rejected ? 'gsMergeRejected' : 'gsMergeRestored'), !/^[a-f0-9]{64}$/i.test(pair.reviewToken || ''))
  const field = (label, element) => h('label', null, h('span', null, t(label)), element)
  const input = (label, inputValue, onChange, props = {}) => field(label,
    h('input', { className: 'dshm-gs-field', value: inputValue, 'aria-label': t(label), onChange: event => onChange(event.target.value), ...props }))
  const rawSelected = selected && (!selected.libraryId || selected.libraryId === libraryId) ? selected : null
  const visibleEdges = edges.filter(edge => !edge.libraryId || edge.libraryId === libraryId)
  const rawId = id => nodes.find(node => node.id === id)?.rawId || id
  const showTab = id => !workspace || reviewTab === id
  const evidenceKey = row => JSON.stringify([identity, row.id || null, row.term || null])
  const evidencePanel = (row, reviewed = false) => {
    const key = evidenceKey(row)
    const args = row.id ? { entityId: row.id } : { term: row.term }
    const active = evidence?.key === key ? evidence : null
    const reloadEvidence = () => {
        setEvidence({ key, loading: true })
        void call('getAnchorCandidates', { libraryId, ...credentials, evidenceFor: args }).then(value => {
          if (current()) setEvidence(previous => previous?.key === key ? { key, value } : previous)
        }).catch(error => { if (current()) setEvidence(previous => previous?.key === key ? { key, error: String(error.message || error) } : previous) })
    }
    return renderReviewEvidencePanel({ t, workspace, busy, active, args, reloadEvidence, action, reviewed })
  }
  if (!open) return null
  if (workspace) {
    const kindText = kind => reviewKindText(t, kind)
    const reviewRows = buildReviewRows({ reviewTab, provisional, candidates, pairs, reviewedEntities, reviewedTerms, rejected, names, reviewQuery })
    const selectedRows = reviewRows.filter(row => picked.has(row.key))
    const focused = reviewRows.find(row => row.key === focusedReview) || null
    const dirtyDraft = draftReview && JSON.stringify([draftReview.name, draftReview.aliases, draftReview.kind]) !== draftReview.saved
    const mergeIds = [...new Set(selectedRows.flatMap(row => row.id ? [row.id] : row.sourceId ? [row.sourceId, row.targetId] : []))]
    const targetId = selectMergeTarget(mergeIds, mergeTarget)
    const argsFor = row => row.id ? { entityId: row.id } : { term: row.term }
    const refreshReview = (reset = true) => {
      setArmed('')
      if (reset) { detailRequest.current++; setPicked(new Set()); setDraftReview(null); setEvidence(null) }
      setRetry(number => number + 1)
      if (reset) onChanged?.()
    }
    const batchAction = async (operation, rows = selectedRows) => {
      if (!current() || owner.busy || reading || !rows.length) return
      const key = JSON.stringify([identity, operation, rows.map(row => row.key), batchKind, targetId])
      if (armed !== key) { setArmed(key); return }
      owner.busy = true; setBusy(true); setArmed('')
      let processed = 0
      const failures = []
      try {
        if (operation === 'merge') {
          if (mergeIds.length < 2 || selectedRows.some(row => !row.id && !row.sourceId)) throw new Error(t('reviewBatchHint'))
          await call('mergeEntities', { libraryId, ...credentials, targetId, sourceIds: mergeIds.filter(id => id !== targetId),
            ...(rows.length === 1 && rows[0].sourceId ? { reviewToken: rows[0].reviewToken } : {}) })
          processed = rows.length
        } else {
          // Read revisions first, then apply; failures remain visible and are
          // never presented as an atomic all-or-nothing batch.
          const tasks = await Promise.all(rows.map(async row => {
            if (['cancel', 'hold', 'restore'].includes(operation) && !row.sourceId) {
              const proof = await call('getAnchorCandidates', { libraryId, ...credentials, evidenceFor: argsFor(row) })
              return { row, proof }
            }
            return { row }
          }))
          for (const { row, proof } of tasks) {
            if (!current()) break
            try {
              if (row.sourceId) {
                await call('setEntityMergeRejection', { libraryId, ...credentials, sourceId: row.sourceId, targetId: row.targetId,
                  reviewToken: row.reviewToken, rejected: operation !== 'restore', confirmed: true })
              } else if (['cancel', 'hold', 'restore'].includes(operation)) {
                await call('resolveAnchorReview', { libraryId, ...credentials, ...argsFor(row), reviewToken: proof.reviewToken,
                  result: operation === 'cancel' ? 'dismiss' : operation, confirmed: true })
              } else if (operation === 'confirm') {
                if (row.id) await call('confirmEntities', { libraryId, ...credentials, entityIds: [row.id] })
                else {
                  const created = await call('createEntity', { libraryId, ...credentials, name: row.draft?.name || row.term,
                    kind: row.draft?.kind || kinds[row.term] || batchKind, aliases: row.draft?.aliases || [] })
                  if (created?.status === 'archived') throw new Error(t('stArchived') + ': ' + (created.name || row.term))
                  if (created?.id && created.status !== 'confirmed') await call('confirmEntities', { libraryId, ...credentials, entityIds: [created.id] })
                  if (row.draft?.name && row.draft.name !== row.term) {
                    const proof = await call('getAnchorCandidates', { libraryId, ...credentials, evidenceFor: { term: row.term } })
                    await call('resolveAnchorReview', { libraryId, ...credentials, term: row.term, result: 'dismiss', reviewToken: proof.reviewToken, confirmed: true })
                  }
                }
              } else if (operation === 'kind') {
                if (row.id) {
                  const found = (await call('listEntities', { libraryId, ...credentials, entityId: row.id })).items[0]
                  await call('renameEntity', { libraryId, ...credentials, entityId: row.id, name: found.name,
                    aliases: found.aliases || [], kind: batchKind, expectedUpdatedAt: found.updatedAt })
                } else {
                  const proof = await call('getAnchorCandidates', { libraryId, ...credentials, evidenceFor: { term: row.term } })
                  await call('resolveAnchorReview', { libraryId, ...credentials, term: row.term, result: 'edit', reviewToken: proof.reviewToken, confirmed: true,
                    draft: { name: row.draft?.name || row.term, aliases: row.draft?.aliases || [], kind: batchKind } })
                }
              }
              processed++
            } catch (error) { failures.push(row.label + ': ' + String(error.message || error)) }
          }
        }
      } catch (error) { failures.push(String(error.message || error)) }
      finally {
        if (processed) notifyMemoryWrite('relation', libraryId)
        owner.busy = false
        if (current()) {
          setBusy(false); setPicked(new Set()); refreshReview(false)
          setNotice(t('reviewResult').replace('{n}', String(processed)).replace('{failed}', String(failures.length))
            + (failures.length ? '\n' + failures.join('\n') : ''))
        }
      }
    }
    const batchButton = (operation, label, disabled = false) => {
      const key = JSON.stringify([identity, operation, selectedRows.map(row => row.key), batchKind, targetId])
      return h(Button, { title: t(label), disabled: busy || reading || !selectedRows.length || disabled,
        onClick: () => void batchAction(operation) }, armed === key ? t('gsConfirmAction') : t(label))
    }
    const chooseRow = async row => {
      const request = ++detailRequest.current
      setFocusedReview(row.key); setDraftReview(null); setArmed('')
      if (row.sourceId) { setEvidence(null); return }
      const key = evidenceKey(row)
      setEvidence({ key, loading: true })
      try {
        const [proof, entity] = await Promise.all([
          call('getAnchorCandidates', { libraryId, ...credentials, evidenceFor: argsFor(row) }),
          row.id ? call('listEntities', { libraryId, ...credentials, entityId: row.id }) : Promise.resolve(null),
        ])
        if (!current() || detailRequest.current !== request) return
        setEvidence(previous => previous?.key === key ? { key, value: proof } : previous)
        const found = entity?.items?.[0]
        const name = found?.name || row.draft?.name || row.term
        const aliases = (found?.aliases || row.draft?.aliases || []).join(', ')
        const kind = found?.kind || row.draft?.kind || kinds[row.term] || batchKind
        setDraftReview({ key: row.key, name, aliases, kind, saved: JSON.stringify([name, aliases, kind]), expectedUpdatedAt: found?.updatedAt })
      } catch (error) { if (current()) setEvidence(previous => previous?.key === key ? { key, error: String(error.message || error) } : previous) }
    }
    const saveReview = async () => {
      if (!focused || !draftReview || owner.busy || draftReview.key !== focused.key) return
      owner.busy = true; setBusy(true)
      try {
        const savedDraft = { ...draftReview }
        if (focused.id) {
          const entity = await call('renameEntity', { libraryId, ...credentials, entityId: focused.id,
          name: draftReview.name, aliases: draftReview.aliases.split(',').map(value => value.trim()).filter(Boolean),
          kind: draftReview.kind, expectedUpdatedAt: draftReview.expectedUpdatedAt })
          savedDraft.expectedUpdatedAt = entity?.updatedAt
        } else {
          if (!draftReview.name.trim()) throw new Error(t('reviewName'))
          await call('resolveAnchorReview', { libraryId, ...credentials, term: focused.term, result: 'edit',
            reviewToken: evidence?.value?.reviewToken, confirmed: true, draft: { name: draftReview.name.trim(), kind: draftReview.kind,
              aliases: draftReview.aliases.split(',').map(value => value.trim()).filter(Boolean) } })
        }
        notifyMemoryWrite('relation', libraryId)
        if (current()) {
          savedDraft.saved = JSON.stringify([savedDraft.name, savedDraft.aliases, savedDraft.kind])
          setDraftReview(savedDraft); setNotice(t('saved')); refreshReview(false)
          if (focused.id) {
            const key = evidenceKey(focused)
            const proof = await call('getAnchorCandidates', { libraryId, ...credentials, evidenceFor: argsFor(focused) })
            if (current()) setEvidence(previous => previous?.key === key ? { key, value: proof } : previous)
          }
        }
      } catch (error) { if (current()) setNotice(String(error.message || error)) }
      finally { owner.busy = false; if (current()) setBusy(false) }
    }
    return h('section', { className: 'dshm-review-workspace dshm-gs-actions is-workspace', 'aria-label': t('gsReviewWorkspace') },
      h('header', { className: 'dshm-review-head' }, h('h2', null, t('gsReviewWorkspace')), libraryControl,
        h('input', { className: 'dshm-gs-field', type: 'search', placeholder: t('reviewSearch'), 'aria-label': t('reviewSearch'),
          value: reviewQuery, onChange: event => setReviewQuery(event.target.value) }),
        h(Tag, { tone: value?.anchor?.automation?.enabled ? 'info' : 'warn' }, t(value?.anchor?.automation?.enabled ? 'anchorAutoEnabled' : 'anchorAutoPaused')),
        h(Button, { title: t('refresh'), disabled: busy || reading, onClick: () => refreshReview() }, t('refresh'))),
      h('nav', { className: 'dshm-gs-review-tabs', role: 'tablist', 'aria-label': t('gsReviewWorkspace') },
        [['entities', 'gsReviewEntities', provisional.length], ['terms', 'gsReviewTerms', candidates.length],
          ['merges', 'gsReviewMerges', pairTotal], ['history', 'gsReviewHistory', reviewedEntities.length + reviewedTerms.length + rejected.length]]
          .map(([id, label, count]) => h('button', { key: id, type: 'button', role: 'tab', 'aria-selected': String(reviewTab === id),
            onClick: () => { setReviewTab(id); setPicked(new Set()); setFocusedReview(''); setEvidence(null); setArmed('') } }, t(label), h('span', null, String(count))))),
      h('div', { className: 'dshm-review-batch' },
        h('label', null, h('input', { type: 'checkbox', checked: reviewRows.length > 0 && reviewRows.every(row => picked.has(row.key)),
          'aria-label': t('reviewSelectAll'), onChange: event => setPicked(event.target.checked ? new Set(reviewRows.map(row => row.key)) : new Set()) }), t('reviewSelectAll')),
        h('span', null, t('reviewSelected').replace('{n}', String(selectedRows.length))),
        reviewTab === 'history' ? batchButton('restore', 'anchorRestore') : batchButton('cancel', 'reviewCancel'),
        ['entities', 'terms'].includes(reviewTab) ? batchButton('confirm', 'reviewBatchConfirm', dirtyDraft && selectedRows.some(row => row.key === draftReview.key)) : null,
        ['entities', 'terms'].includes(reviewTab) ? h(React.Fragment, null,
          h('select', { className: 'dshm-gs-field', 'aria-label': t('reviewBatchKind'), value: batchKind, onChange: event => { setBatchKind(event.target.value); setArmed('') } },
            ['person', 'place', 'thing', 'org'].map(kind => h('option', { key: kind, value: kind }, kindText(kind)))), batchButton('kind', 'reviewApplyKind')) : null,
        ['entities', 'merges'].includes(reviewTab) ? h(React.Fragment, null,
          h('select', { className: 'dshm-gs-field', value: targetId, disabled: mergeIds.length < 2, title: t('reviewTarget'), 'aria-label': t('reviewTarget'), onChange: event => { setMergeTarget(event.target.value); setArmed('') } },
            !mergeIds.length ? h('option', { value: '' }, t('reviewTarget')) : null,
            mergeIds.map(id => h('option', { key: id, value: id }, names.get(id) || id))), batchButton('merge', 'reviewBatchMerge', mergeIds.length < 2)) : null),
      notice ? h('p', { className: 'dshm-review-notice', role: 'status' }, notice) : null,
      value?.incomplete ? h('p', { role: 'alert' }, t('gsReviewUnavailable')) : null,
      h('div', { className: 'dshm-review-body' },
        renderReviewWorkspaceList({ t, reviewRows, reading, limit, focused, picked, setPicked, setArmed, chooseRow, setLimit,
          kindText, identity, reviewTab, reviewQuery, reviewListRef, reviewMoreRef, value, busy, setScanCursor, scanKey, kinds }),
        h('aside', { className: 'dshm-review-detail' }, focused ? h(React.Fragment, null,
          h('h3', null, focused.label),
          focused.sourceId ? h(React.Fragment, null,
            focused.reviewReason ? h('p', null, focused.reviewReason) : null,
            [focused.source, focused.target].filter(Boolean).map(entity => h('article', { key: entity.id }, h('h4', null, entity.name),
              (entity.memories || []).map(memory => h('p', { key: memory.id }, h('b', null, memory.title), ' · ', memory.preview)))),
            mergeAction(focused), rejectAction(focused, reviewTab !== 'history'))
            : h(React.Fragment, null,
              draftReview?.key === focused.key ? h('div', { className: 'dshm-gs-action-fields' },
                input('reviewName', draftReview.name, name => { setArmed(''); setDraftReview(previous => ({ ...previous, name })) }),
                input('reviewAliases', draftReview.aliases, aliases => { setArmed(''); setDraftReview(previous => ({ ...previous, aliases })) }),
                field('entityKind', h('select', { className: 'dshm-gs-field', 'aria-label': t('entityKind'), value: draftReview.kind,
                  onChange: event => { setArmed(''); setDraftReview(previous => ({ ...previous, kind: event.target.value })) } },
                ['person', 'place', 'thing', 'org'].map(kind => h('option', { key: kind, value: kind }, kindText(kind)))))) : null,
              evidencePanel(focused, reviewTab === 'history'),
              h('div', { className: 'dshm-review-detail-actions' },
                draftReview?.key === focused.key ? h(Button, { title: t('reviewSaveDraft'), disabled: busy || !dirtyDraft || !draftReview.name.trim(),
                  onClick: () => void saveReview() }, t('reviewSaveDraft')) : null,
                reviewTab !== 'history' ? (focused.id ? action('reviewConfirmEntity', 'confirmEntities', { entityIds: [focused.id] }, () => t('saved'), dirtyDraft)
                  : h(Button, { primary: true, title: t(dirtyDraft ? 'reviewSaveDraft' : 'reviewConfirmEntity'), disabled: busy || reading || dirtyDraft || !draftReview,
                    onClick: () => void batchAction('confirm', [focused]) },
                    armed === JSON.stringify([identity, 'confirm', [focused.key], batchKind, targetId]) ? t('gsConfirmAction') : t('reviewConfirmEntity'))) : null)))
          : h('p', { className: 'dshm-review-empty' }, t('reviewChoose')))),
      h('footer', { className: 'dshm-review-foot' }, t('reviewShowing').replace('{shown}', String(Math.min(limit, reviewRows.length))).replace('{total}', String(reviewRows.length)),
        reviewTab === 'merges' && countCapped ? h('span', null, t('gsReviewDiscovered').replace('{shown}', String(pairs.length)).replace('{total}', String(pairTotal))) : null))
  }
  return h('section', { className: `dshm-gs-actions${workspace ? ' is-workspace' : ''}`, 'aria-label': t('gsReviewWorkspace') },
    !workspace ? h('h3', null, t('gsReviewWorkspace')) : null,
    libraryControl,
    !workspace ? h('p', null, t('gsReviewScope')) : null,
    h('div', { className: 'dshm-gs-action-row' },
      h('strong', null, t('gsReviewPending'), ' ', pendingLabel),
      workspace && value?.anchor?.automation ? h(Tag, { tone: value.anchor.automation.enabled ? 'info' : 'warn' },
        t(value.anchor.automation.enabled ? 'anchorAutoEnabled' : 'anchorAutoPaused')) : null,
      h(Button, { title: t('gsReviewRefresh'), disabled: busy || reading, onClick: () => { setArmed(''); setRetry(number => number + 1) } }, t('gsReviewRestart'))),
    value?.incomplete ? h('p', { role: 'alert' }, t('gsReviewUnavailable')) : null,
    notice ? h('p', { className: 'dshm-gs-action-result', role: 'status' }, notice) : null,
    workspace ? h('div', { className: 'dshm-gs-review-tabs', role: 'tablist', 'aria-label': t('gsReviewWorkspace') },
      [['entities', 'gsReviewEntities', provisional.length], ['terms', 'gsReviewTerms', candidates.length],
        ['merges', 'gsReviewMerges', pairTotal], ['history', 'gsReviewHistory', reviewedEntities.length + reviewedTerms.length + rejected.length],
        ['tools', 'gsReviewTools', null]].map(([id, label, count]) => h('button', { key: id, type: 'button', role: 'tab',
          'aria-selected': String(reviewTab === id), onClick: () => { setReviewTab(id); setEvidence(null); setArmed('') } },
        t(label), count == null ? null : h('span', null, String(count))))) : null,
    renderReviewMergeGroups({ showTab, t, groups, pairTruncated, workspace, value, pairs, pairTotal, busy, reading, setArmed,
      scanKey, setScanCursor, names, mergeAction, rejectAction, input, merge, setMerge }),
    renderReviewRejectedHistory({ showTab, t, workspace, value, rejected, names, rejectAction }),
    renderReviewEntitiesSection({ showTab, t, workspace, value, provisional, limit, setLimit, evidencePanel, action }),
    renderReviewTermsSection({ showTab, t, workspace, value, candidates, limit, setLimit, kinds, setKinds, evidencePanel, action }),
    renderReviewReviewedSection({ showTab, t, workspace, reviewedEntities, reviewedTerms, kinds, setKinds, evidencePanel, action }),
    showTab('tools') ? h('details', { open: workspace }, h('summary', null, t('relationCreate')),
      workspace ? h('div', { className: 'dshm-gs-action-fields' },
        input('gsMergeSource', merge.sourceId, sourceId => setMerge(old => ({ ...old, sourceId }))),
        input('gsMergeTarget', merge.targetId, targetId => setMerge(old => ({ ...old, targetId }))), mergeAction(merge)) : null,
      h('p', null, t('gsLinkHint')),
      h('div', { className: 'dshm-gs-action-fields' },
        input('gsLinkSource', link.fromId, fromId => setLink(old => ({ ...old, fromId }))),
        input('gsLinkTarget', link.toId, toId => setLink(old => ({ ...old, toId }))),
        field('relationKind', h('select', { className: 'dshm-gs-field', 'aria-label': t('relationKind'), value: link.kind,
          onChange: event => setLink(old => ({ ...old, kind: event.target.value })) },
        ['relation', 'commitment', 'event', 'person', 'conflict', 'supersede'].map(kind => h('option', { key: kind, value: kind }, kind)))),
        input('gsLinkConfidence', link.confidence, confidence => setLink(old => ({ ...old, confidence })), { type: 'number', min: 0, max: 1, step: .05 }),
        field('relationNote', h('textarea', { className: 'dshm-gs-field', 'aria-label': t('relationNote'), value: link.note, maxLength: 500,
          onChange: event => setLink(old => ({ ...old, note: event.target.value })) })),
        rawSelected?.kind === 'memory' ? h(Button, { title: t('focusMemory'), onClick: () => setLink(old => ({ ...old, fromId: rawSelected.rawId || rawSelected.id })) }, t('focusMemory')) : null,
        action('relationCreate', 'linkEntries', { ...link, fromId: link.fromId.trim(), toId: link.toId.trim(), confidence: Number(link.confidence) }, () => t('gsLinkDone'),
          !link.fromId.trim() || !link.toId.trim() || link.fromId.trim() === link.toId.trim() || link.note.replace(/\s/g, '').length < 8
          || link.note.length > 500 || link.confidence === '' || !Number.isFinite(Number(link.confidence)) || Number(link.confidence) < 0 || Number(link.confidence) > 1),
        h('p', null, t('gsUnlinkHint')),
        action('relationRemove', 'unlinkEntry', { fromId: link.fromId.trim(), toId: link.toId.trim(), kind: link.kind },
          result => t('gsUnlinkDone').replace('{n}', String(result?.removed ?? 0)), !link.fromId.trim() || !link.toId.trim()))) : null,
    showTab('tools') ? h('details', { open: workspace }, h('summary', null, t('relationRemove'), ' / ', t('gsSuppressMemory')),
      h('p', null, t('gsUnlinkHint')),
      visibleEdges.slice(0, 20).map(edge => h('div', { className: 'dshm-gs-action-row', key: JSON.stringify([edge.from, edge.to, edge.kind]) },
        h('span', null, `${names.get(rawId(edge.from)) || rawId(edge.from)} → ${names.get(rawId(edge.to)) || rawId(edge.to)} · ${edge.kind} · ${edge.source || 'manual'}`),
        action('relationRemove', 'unlinkEntry', { fromId: rawId(edge.from), toId: rawId(edge.to), kind: edge.kind }, result => t('gsUnlinkDone').replace('{n}', String(result?.removed ?? 0))))),
      rawSelected?.kind === 'memory' ? h('div', { className: 'dshm-gs-action-row' },
        h('p', null, t('gsSuppressMemoryHint')),
        action('gsSuppressMemory', 'updateMemory', { id: rawSelected.rawId || rawSelected.id, patch: { status: 'suppressed' } }, () => t('gsSuppressedDone'))) : null,
      h('p', null, t('gsSuppressionHint')),
      action('purgeAutoLinks', 'purgeAutoLinks', {}, result => t('purgeAutoDone').replace('{n}', String(result?.removed ?? 0))),
      action('clearSuppression', 'clearLinkSuppression', {}, result => t('clearSuppressionDone').replace('{n}', String(result?.cleared ?? 0)))) : null)
}

export {
  GraphActionsPanel,
}
