import { React } from '../react.js'
import { h } from '../constants.js'
import { Button, MERGE_REASON_LABEL_KEYS, Tag } from '../ui-primitives.js'

function renderReviewEvidencePanel({ t, workspace, busy, active, args, reloadEvidence, action, reviewed }) {
  return h(React.Fragment, null,
    !workspace ? h(Button, { title: t('anchorEvidence'), disabled: busy || active?.loading, onClick: reloadEvidence }, t('anchorEvidence')) : null,
    active ? h('section', { className: 'dshm-gs-review-evidence', 'aria-label': t('reviewEvidenceTitle') },
      h('header', { className: 'dshm-review-evidence-head' }, h('h4', null, t('reviewEvidenceTitle'),
        Number.isSafeInteger(active.value?.total) ? ' · ' + active.value.total : ''),
        h('button', { type: 'button', className: 'dshm-gs-mini', title: t('reviewRefreshEvidence'), 'aria-label': t('reviewRefreshEvidence'),
          disabled: busy || active.loading, onClick: reloadEvidence }, '↻')),
      h('div', { className: 'dshm-review-evidence-items' },
        active.loading ? h('p', { role: 'status' }, t('loading')) : active.error ? h('p', { role: 'alert' }, active.error)
          : h(React.Fragment, null,
          active.value?.items?.length ? active.value.items.map(item => h('article', { key: item.id },
            h('strong', null, item.title || item.id), h('p', null, item.preview), h('small', null, item.source)))
            : h('p', null, t('anchorEvidenceEmpty')))),
      !active.loading && !active.error ? h('div', { className: 'dshm-gs-action-row' },
            (reviewed ? [['restore', 'anchorRestore']] : [['dismiss', 'anchorDismiss'], ['hold', 'anchorHold']]).map(([result, label]) =>
              action(label, 'resolveAnchorReview', { ...args, result, reviewToken: active.value?.reviewToken, confirmed: true }, () => t('anchorDecisionDone'), !active.value?.reviewToken))) : null) : null)
}

function renderReviewWorkspaceList({ t, reviewRows, reading, limit, focused, picked, setPicked, setArmed, chooseRow,
  setLimit, kindText, identity, reviewTab, reviewQuery, reviewListRef, reviewMoreRef, value, busy, setScanCursor, scanKey, kinds }) {
  return h('div', { className: 'dshm-review-list', ref: reviewListRef, 'aria-busy': reading },
    h('div', { className: 'dshm-review-table-head' }, h('span', null, ''), h('span', null, t('reviewName')), h('span', null, t('gsKind')), h('span', null, t('reviewSource'))),
    !reviewRows.length && reading ? h('p', { className: 'dshm-review-empty' }, t('loading')) : reviewRows.length ? reviewRows.slice(0, limit).map(row =>
      h('div', { key: row.key, className: `dshm-review-row${focused?.key === row.key ? ' is-selected' : ''}` },
        h('input', { type: 'checkbox', 'aria-label': row.label, checked: picked.has(row.key), onChange: event => {
          const checked = event.target.checked; setPicked(previous => { const next = new Set(previous); if (checked) next.add(row.key); else next.delete(row.key); return next }); setArmed('')
        } }),
        h('button', { type: 'button', className: 'dshm-review-name', onClick: () => void chooseRow(row) }, row.label),
        h('span', null, kindText(row.kind || row.draft?.kind || kinds[row.term] || row.source?.kind)),
        h('span', null, row.reviewResult ? t(row.reviewResult === 'dismiss' ? 'anchorStateDismiss' : 'anchorStateHold')
          : row.sourceId ? t(MERGE_REASON_LABEL_KEYS[row.reason] || 'mergeReasonDistance')
            : row.id ? t('anchorExistingEntity') : t(row.nominationTier === 1 ? 'anchorSignalEvidence' : 'anchorSignalStatistics'))))
      : h('p', { className: 'dshm-review-empty' }, t('gsReviewEmpty')),
    reviewRows.length > limit ? h('div', { className: 'dshm-review-more', key: JSON.stringify([identity, reviewTab, reviewQuery, limit]), ref: reviewMoreRef },
      h(Button, { title: t('gsReviewMore'), onClick: () => setLimit(number => number + 100) }, t('gsReviewMore'))) : null,
    reviewTab === 'merges' && value?.nextCursor ? h(Button, { title: t('gsReviewContinue'), disabled: busy,
      onClick: () => { setPicked(new Set()); setScanCursor({ key: scanKey, cursor: value.nextCursor }) } }, t('gsReviewContinue')) : null)
}

function renderReviewMergeGroups({ showTab, t, groups, pairTruncated, workspace, value, pairs, pairTotal, busy, reading,
  setArmed, scanKey, setScanCursor, names, mergeAction, rejectAction, input, merge, setMerge }) {
  return showTab('merges') ? h('details', { open: true }, h('summary', null, t('gsReviewGroups'), ' ', String(groups.length), pairTruncated ? '+' : ''),
    !workspace ? h('p', null, t('entityMergeHint')) : null,
    !workspace ? h('p', null, t('gsReviewLimit').replace('{limit}', String(value?.mergeLimit || 20))) : null,
    h('p', null, t(value?.totalExact ? 'gsReviewShowing' : 'gsReviewDiscovered').replace('{shown}', String(pairs.length)).replace('{total}', String(pairTotal))),
    Number.isSafeInteger(value?.scannedPairs) && Number.isSafeInteger(value?.pairSpace)
      ? h('p', null, t('gsReviewScanProgress').replace('{scanned}', String(value.scannedPairs)).replace('{space}', String(value.pairSpace))) : null,
    value?.mergeReady && !value.totalExact ? h('p', null, t(value.scanComplete ? 'gsReviewScanComplete' : 'gsReviewScanIncomplete')) : null,
    value?.nextCursor ? h(Button, { title: t('gsReviewContinue'), disabled: busy || reading, onClick: () => {
      setArmed(''); setScanCursor({ key: scanKey, cursor: value.nextCursor })
    } }, t('gsReviewContinue')) : null,
    groups.map(group => h('div', { className: 'dshm-gs-sec', key: [...group.ids].sort().join(':') },
      h('strong', null, [...group.ids].map(id => names.get(id) || id).join(' · ')),
      group.pairs.map(pair => h('div', { className: 'dshm-gs-action-row dshm-gs-merge-pair', key: pair.sourceId + ':' + pair.targetId },
        h('span', { title: pair.sourceId + ' → ' + pair.targetId }, (names.get(pair.sourceId) || pair.sourceId) + ' → ' + (names.get(pair.targetId) || pair.targetId)),
        h(Tag, null, t(MERGE_REASON_LABEL_KEYS[pair.reason] || 'mergeReasonDistance')),
        pair.reviewState === 'human' ? h(Tag, { tone: 'warn' }, t('entityReviewHuman')) : null,
        pair.reviewReason ? h('p', null, pair.reviewReason) : null,
        workspace ? h('details', { className: 'dshm-gs-review-evidence' }, h('summary', null, t('anchorEvidence')),
          [pair.source, pair.target].filter(Boolean).map(entity => h('article', { key: entity.id },
            h('strong', null, entity.name + ' · ' + entity.kind),
            entity.memories?.length ? entity.memories.map(memory => h('p', { key: memory.id },
              h('b', null, memory.title), ' · ', memory.preview)) : h('p', null, t('anchorEvidenceEmpty'))))) : null,
        mergeAction(pair), rejectAction(pair, true))))),
    !workspace ? h('div', { className: 'dshm-gs-action-fields' },
      input('gsMergeSource', merge.sourceId, sourceId => setMerge(old => ({ ...old, sourceId }))),
      input('gsMergeTarget', merge.targetId, targetId => setMerge(old => ({ ...old, targetId }))), mergeAction(merge)) : null) : null
}

function renderReviewRejectedHistory({ showTab, t, workspace, value, rejected, names, rejectAction }) {
  return showTab('history') ? h('details', { open: workspace }, h('summary', null, t('gsRejectedMerges'), ' ', value?.mergeReady ? String(value.rejectedTotal) : t('gsReviewUnchecked')),
    h('p', null, t('gsRejectedMergeHint')),
    h('p', null, t('gsReviewShowing').replace('{shown}', String(rejected.length)).replace('{total}', String(value?.rejectedTotal || 0))),
    rejected.map(pair => h('div', { className: 'dshm-gs-action-row', key: pair.sourceId + ':' + pair.targetId },
      h('span', { title: pair.sourceId + ' / ' + pair.targetId }, (names.get(pair.sourceId) || pair.sourceId) + ' / ' + (names.get(pair.targetId) || pair.targetId)),
      rejectAction(pair, false)))) : null
}

function renderReviewEntitiesSection({ showTab, t, workspace, value, provisional, limit, setLimit, evidencePanel, action }) {
  return showTab('entities') ? h('details', { open: true }, h('summary', null, t('anchorReviewTitle'), ' ', value?.anchorReady ? String(provisional.length) : t('gsReviewUnchecked')),
    !workspace ? h('p', null, t('anchorReviewHint')) : null,
    !provisional.length && value?.anchorReady ? h('p', null, t('gsReviewEmpty')) : null,
    provisional.slice(0, limit).map(entity => h('div', { className: 'dshm-gs-action-row', key: entity.id },
      h('span', { title: entity.id }, entity.name || entity.id), h(Tag, null, entity.kind), evidencePanel(entity),
      action('anchorConfirm', 'confirmEntities', { entityIds: [entity.id] }, result => t('anchorConfirmedDone').replace('{n}', String(result?.confirmed?.length ?? 0))))),
    provisional.length > limit
      ? h(Button, { title: t('gsReviewMore'), onClick: () => setLimit(number => number + 20) }, t('gsReviewMore')) : null) : null
}

function renderReviewTermsSection({ showTab, t, workspace, value, candidates, limit, setLimit, kinds, setKinds, evidencePanel, action }) {
  return showTab('terms') ? h('details', { open: workspace }, h('summary', null, t('anchorNominations') + ` (${candidates.length})`),
    !candidates.length && value?.anchorReady ? h('p', null, t('anchorNoCandidates')) : null,
    candidates.slice(0, limit).map(row => h('div', { className: 'dshm-gs-action-row', key: row.term },
      h('span', null, row.term),
      h(Tag, { tone: row.nominationTier === 1 ? 'info' : undefined }, t(row.nominationTier === 1 ? 'anchorSignalEvidence' : 'anchorSignalStatistics')),
      h('small', null, workspace ? t('anchorDocumentCount').replace('{n}', String(row.df))
        : t('anchorStats').replace('{df}', String(row.df)).replace('{cohesion}', String(row.cohesion)).replace('{freedom}', String(row.freedom))),
      h('select', { className: 'dshm-gs-field', 'aria-label': t('entityKind') + ': ' + row.term, value: kinds[row.term] || 'person',
        onChange: event => setKinds(old => ({ ...old, [row.term]: event.target.value })) },
      ['person', 'place', 'thing', 'org'].map(kind => h('option', { key: kind, value: kind }, kind))),
      evidencePanel(row),
      action('anchorConfirm', 'createEntity', { name: row.term, kind: kinds[row.term] || 'person' }, result =>
        result?.id ? t('gsNodeCreated').replace('{name}', result.name || row.term) : t('saved')))),
    candidates.length > limit
      ? h(Button, { title: t('gsReviewMore'), onClick: () => setLimit(number => number + 20) }, t('gsReviewMore')) : null) : null
}

function renderReviewReviewedSection({ showTab, t, workspace, reviewedEntities, reviewedTerms, kinds, setKinds, evidencePanel, action }) {
  return showTab('history') && (reviewedEntities.length || reviewedTerms.length) ? h('details', { open: workspace },
    h('summary', null, t('anchorReviewed') + ` (${reviewedEntities.length + reviewedTerms.length})`),
    reviewedEntities.map(entity => h('div', { className: 'dshm-gs-action-row', key: entity.id },
      h('span', null, entity.name), h(Tag, null, entity.kind), h(Tag, null, t(entity.reviewResult === 'dismiss' ? 'anchorStateDismiss' : 'anchorStateHold')), evidencePanel(entity, true),
      action('anchorConfirm', 'confirmEntities', { entityIds: [entity.id] }, result => t('anchorConfirmedDone').replace('{n}', String(result?.confirmed?.length ?? 0))))),
    reviewedTerms.map(row => h('div', { className: 'dshm-gs-action-row', key: row.term }, h('span', null, row.term),
      h('select', { className: 'dshm-gs-field', 'aria-label': t('entityKind') + ': ' + row.term, value: kinds[row.term] || 'person',
        onChange: event => setKinds(old => ({ ...old, [row.term]: event.target.value })) },
      ['person', 'place', 'thing', 'org'].map(kind => h('option', { key: kind, value: kind }, kind))),
      h(Tag, null, t(row.reviewResult === 'dismiss' ? 'anchorStateDismiss' : 'anchorStateHold')), evidencePanel(row, true),
      action('anchorConfirm', 'createEntity', { name: row.term, kind: kinds[row.term] || 'person' }, () => t('saved'))))) : null
}

export {
  renderReviewEntitiesSection,
  renderReviewEvidencePanel,
  renderReviewMergeGroups,
  renderReviewRejectedHistory,
  renderReviewReviewedSection,
  renderReviewTermsSection,
  renderReviewWorkspaceList,
}
