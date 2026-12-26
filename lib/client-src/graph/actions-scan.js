function normalizeMergePairs(rows) {
  return (rows || []).map(row => row.source && row.target
    ? { ...row, sourceId: row.source.id, targetId: row.target.id } : row)
}

function buildReviewScanState({ identity, scanKey, cursor, previous, merges, anchors }) {
  const mergeReady = merges.status === 'fulfilled'
  const anchorReady = anchors.status === 'fulfilled'
  return {
    identity,
    key: scanKey,
    cursor,
    loading: false,
    mergeReady,
    merges: mergeReady ? normalizeMergePairs(merges.value?.items) : [],
    mergeTotal: mergeReady && Number.isSafeInteger(merges.value?.total) ? merges.value.total : null,
    totalExact: mergeReady && merges.value?.totalExact !== false && merges.value?.scanComplete !== false
      && Number.isSafeInteger(merges.value?.total),
    discoveredTotal: mergeReady ? (cursor ? previous?.discoveredTotal || 0 : 0)
      + (Number.isSafeInteger(merges.value?.discoveredTotal) ? merges.value.discoveredTotal : merges.value?.items?.length || 0) : null,
    scanComplete: mergeReady && merges.value?.scanComplete !== false,
    nextCursor: mergeReady ? merges.value?.nextCursor || null : null,
    scannedPairs: mergeReady ? merges.value?.scannedPairs : null,
    pairSpace: mergeReady ? merges.value?.pairSpace : null,
    mergeTruncated: mergeReady && merges.value?.truncated === true,
    mergeLimit: mergeReady && Number.isSafeInteger(merges.value?.limit) ? merges.value.limit : 20,
    rejected: mergeReady ? normalizeMergePairs(merges.value?.rejectedItems) : [],
    rejectedTotal: mergeReady && Number.isSafeInteger(merges.value?.rejectedTotal) ? merges.value.rejectedTotal : 0,
    anchor: anchorReady ? anchors.value : null,
    anchorReady,
    incomplete: merges.status === 'rejected' || anchors.status === 'rejected',
  }
}

function selectAnchorReviewCandidates(anchor) {
  const allProvisional = anchor?.entities?.provisional || []
  const provisional = allProvisional.filter(entity => !entity.reviewResult)
  const candidates = [...(anchor?.tiers?.tier1 || []).map(row => ({ ...row, nominationTier: 1 })),
    ...(anchor?.tiers?.tier2 || []).map(row => ({ ...row, nominationTier: 2 }))]
    .filter(row => !row.entityId && row.entityStatus !== 'confirmed' && row.entityStatus !== 'archived' && !row.reviewResult)
  const reviewedEntities = allProvisional.filter(entity => entity.reviewResult)
  const reviewedTerms = [...(anchor?.tiers?.tier1 || []), ...(anchor?.tiers?.tier2 || [])]
    .filter(row => !row.entityId && row.reviewResult)
  return { allProvisional, provisional, candidates, reviewedEntities, reviewedTerms }
}

function buildReviewNameMap({ nodes, libraryId, anchor, allProvisional, pairs, rejected }) {
  return new Map([
    ...nodes.filter(node => (!node.libraryId || node.libraryId === libraryId) && node.kind !== 'cluster')
      .map(node => [node.rawId || node.id, node.title || node.id]),
    ...(anchor?.entities?.confirmed || []).map(entity => [entity.id, entity.name]),
    ...allProvisional.map(entity => [entity.id, entity.name]),
    ...[...pairs, ...rejected].flatMap(pair => [pair.source, pair.target]
      .filter(Boolean).map(entity => [entity.id, entity.name])),
  ])
}

function groupReviewPairs(pairs) {
  const groups = []
  for (const pair of pairs) {
    const matching = groups.filter(group => group.ids.has(pair.sourceId) || group.ids.has(pair.targetId))
    const group = matching[0] || { ids: new Set(), pairs: [] }
    if (!matching.length) groups.push(group)
    for (const other of matching.slice(1)) {
      for (const id of other.ids) group.ids.add(id)
      group.pairs.push(...other.pairs)
      groups.splice(groups.indexOf(other), 1)
    }
    group.ids.add(pair.sourceId)
    group.ids.add(pair.targetId)
    group.pairs.push(pair)
  }
  return groups
}

function reviewKindText(t, kind) {
  return ({ person: t('reviewKindPerson'), place: t('reviewKindPlace'), thing: t('reviewKindThing'), org: t('reviewKindOrg') })[kind] || kind || '—'
}

function reviewRowKey(row) {
  return row.sourceId ? 'pair:' + row.sourceId + ':' + row.targetId : row.id ? 'entity:' + row.id : 'term:' + row.term
}

function buildReviewRows({ reviewTab, provisional, candidates, pairs, reviewedEntities, reviewedTerms, rejected, names, reviewQuery }) {
  const sourceRows = reviewTab === 'entities' ? provisional : reviewTab === 'terms' ? candidates
    : reviewTab === 'merges' ? pairs : [...reviewedEntities, ...reviewedTerms, ...rejected]
  return sourceRows
    .map(row => ({
      ...row,
      key: reviewRowKey(row),
      label: row.name || row.draft?.name || row.term || `${names.get(row.sourceId) || row.sourceId} → ${names.get(row.targetId) || row.targetId}`,
    }))
    .filter(row => !reviewQuery || row.label.toLocaleLowerCase().includes(reviewQuery.toLocaleLowerCase()))
}

function buildReviewVisibleCount({ reviewTab, provisional, candidates, pairs, reviewedEntities, reviewedTerms, rejected }) {
  return reviewTab === 'entities' ? provisional.length : reviewTab === 'terms' ? candidates.length
    : reviewTab === 'merges' ? pairs.length : reviewedEntities.length + reviewedTerms.length + rejected.length
}

function buildReviewPagination({ value, pairs, provisional, t }) {
  const pairTotal = value?.totalExact ? value.mergeTotal : value?.discoveredTotal ?? pairs.length
  const pairTruncated = value?.mergeTruncated || (value?.mergeTotal == null && pairs.length >= (value?.mergeLimit || 20))
  const countCapped = !value?.totalExact || !value?.anchorReady
  const pending = value?.mergeReady || value?.anchorReady ? provisional.length + pairTotal : null
  const pendingLabel = pending == null ? t('gsReviewUnchecked') : countCapped
    ? t('gsReviewPartialCount').replace('{n}', String(pending)) : String(pending)
  return { pairTotal, pairTruncated, countCapped, pending, pendingLabel }
}

function selectMergeTarget(mergeIds, mergeTarget) {
  return mergeIds.includes(mergeTarget) ? mergeTarget : mergeIds[0] || ''
}

export {
  buildReviewNameMap,
  buildReviewPagination,
  buildReviewRows,
  buildReviewScanState,
  buildReviewVisibleCount,
  groupReviewPairs,
  normalizeMergePairs,
  reviewKindText,
  reviewRowKey,
  selectAnchorReviewCandidates,
  selectMergeTarget,
}
