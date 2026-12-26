function entityOf(item, side) {
  const nested = side === 'source'
    ? item.source || item.sourceEntity || item.entities?.source
    : item.target || item.targetEntity || item.entities?.target
  const prefix = side === 'source' ? 'source' : 'target'
  return {
    id: nested?.id || item[`${prefix}Id`] || '',
    name: nested?.name || nested?.title || item[`${prefix}Name`] || item[`${prefix}Id`] || '',
    type: nested?.type || nested?.kind || item[`${prefix}Type`] || item[`${prefix}Kind`] || '',
    evidence: nested?.evidence || nested?.memories || item[`${prefix}Evidence`] || item[`${prefix}Memories`] || [],
  }
}

function entityReviewCandidateKey(identity, item) {
  const source = entityOf(item, 'source')
  const target = entityOf(item, 'target')
  return JSON.stringify([identity, item.libraryId, source.id, target.id, item.reviewToken || ''])
}

export {
  entityOf,
  entityReviewCandidateKey,
}
