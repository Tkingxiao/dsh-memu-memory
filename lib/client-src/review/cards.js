import { h } from '../constants.js'
import { libraryOptionLabel } from '../session-scope.js'
import { S, V } from '../theme.js'
import { Button, MERGE_REASON_LABEL_KEYS, Tag } from '../ui-primitives.js'
import { entityOf } from './helpers.js'

function renderEntityReviewEvidence(entity, t) {
  const rows = Array.isArray(entity.evidence) ? entity.evidence : entity.evidence ? [entity.evidence] : []
  if (!rows.length) return h('div', { style: { ...S.muted, overflowWrap: 'anywhere' } }, t('entityReviewNoEvidence'))
  return h('ul', { style: { margin: '5px 0 0', paddingLeft: 18, display: 'grid', gap: 5 } }, rows.slice(0, 5).map((entry, index) => {
    const title = typeof entry === 'string' ? '' : String(entry?.title || entry?.name || entry?.id || '')
    const summary = typeof entry === 'string' ? entry : String(entry?.summary || entry?.preview || entry?.content || entry?.text || '')
    const text = summary.length > 500 ? summary.slice(0, 500) + '…' : summary
    return h('li', { key: entry?.id || index, style: { fontSize: 12, lineHeight: 1.5, overflowWrap: 'anywhere' } },
      title ? h('strong', null, title, text ? ' · ' : '') : null, text || (title ? null : '—'))
  }))
}

function renderEntityReviewEntityCard(entity, label, t) {
  return h('section', {
    key: label,
    style: { minWidth: 0, padding: 10, border: `1px solid ${V.borderSoft}`, borderRadius: V.radiusSm, background: V.surfaceRaised },
  },
  h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 7, flexWrap: 'wrap' } },
    h('span', { style: { ...S.muted, flex: '0 0 auto' } }, t(label)),
    h('strong', { style: { minWidth: 0, flex: '1 1 130px', overflowWrap: 'anywhere' } }, entity.name || entity.id || '—'),
    entity.type ? h(Tag, null, `${t('entityReviewType')}: ${entity.type}`) : null),
  h('div', { style: { marginTop: 8 } },
    h('div', { style: { ...S.muted, fontWeight: 600 } }, t('entityReviewEvidence')),
    renderEntityReviewEvidence(entity, t)))
}

function renderEntityReviewCandidateCard({ item, identity, enabledLibraries, armed, busy, loading, runAction, t }) {
  const source = entityOf(item, 'source')
  const target = entityOf(item, 'target')
  const token = item.reviewToken || ''
  const base = JSON.stringify([identity, item.libraryId, source.id, target.id, token])
  const mergeKey = JSON.stringify([identity, item.libraryId, source.id, target.id, token, 'merge'])
  const excludeKey = JSON.stringify([identity, item.libraryId, source.id, target.id, token, 'exclude'])
  const reason = item.reason || item.matchReason || item.reasonCode || ''
  const reasonKey = MERGE_REASON_LABEL_KEYS[reason]
  const reasonDetail = item.reasonDetail || item.matchDetail || item.explanation || ''
  const valid = /^[a-f0-9]{64}$/i.test(token) && source.id && target.id && source.id !== target.id
  return h('article', { key: base, className: 'dshm-entity-review-card', 'data-library-id': item.libraryId },
    h('div', { className: 'dshm-entity-review-head' },
      h('strong', { style: { overflowWrap: 'anywhere' } }, t('entityReviewPair')),
      h(Tag, { tone: 'info' }, libraryOptionLabel(enabledLibraries.find(lib => lib.id === item.libraryId) || { id: item.libraryId }, enabledLibraries)),
      h(Tag, { tone: item.reviewState === 'human' ? 'warn' : undefined }, t(item.reviewState === 'human' ? 'entityReviewHuman' : 'entityReviewModel')),
      h(Tag, { tone: 'warn' }, reasonKey ? t(reasonKey) : String(reason || '—')),
      reasonDetail ? h('span', { style: { minWidth: 0, flex: '1 1 160px', fontSize: 12, overflowWrap: 'anywhere' } }, String(reasonDetail)) : null),
    item.reviewReason ? h('p', { className: 'dshm-settings-note' }, item.reviewReason) : null,
    h('div', { className: 'dshm-entity-review-pair' },
      renderEntityReviewEntityCard(source, 'entityReviewSource', t),
      renderEntityReviewEntityCard(target, 'entityReviewTarget', t)),
    h('div', { className: 'dshm-entity-review-actions' },
      h(Button, { primary: true, disabled: busy || loading || !valid, onClick: () => void runAction(item, 'merge') },
        armed === mergeKey ? t('entityMergeConfirm') : t('entityMergeAction')),
      h(Button, { style: S.ghost, disabled: busy || loading || !valid, onClick: () => void runAction(item, 'exclude') },
        armed === excludeKey ? t('entityReviewExcludeConfirm') : t('entityReviewExclude')),
      !valid ? h('span', { className: 'dshm-error', role: 'alert' }, t('entityReviewMissingToken')) : null))
}

export {
  renderEntityReviewCandidateCard,
}
