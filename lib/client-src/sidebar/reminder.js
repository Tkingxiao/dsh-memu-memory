import { h } from '../constants.js'
import { S, V } from '../theme.js'
import { Button } from '../ui-primitives.js'

function renderEntityReviewReminder(t, libraryId, onOpen, onLater) {
  if (!libraryId) return null
  return h('section', { role: 'status', style: { ...S.section, border: `1px solid ${V.warn}`, borderLeftWidth: 4 } },
    h('strong', { style: { display: 'block', overflowWrap: 'anywhere' } }, t('entityReviewSidebarTitle')),
    h('div', { style: { ...S.muted, marginTop: 5, lineHeight: 1.5, overflowWrap: 'anywhere' } }, t('entityReviewSidebarDesc')),
    h('div', { style: { display: 'flex', gap: 7, flexWrap: 'wrap', marginTop: 9 } },
      h(Button, { primary: true, onClick: onOpen }, t('entityReviewSidebarOpen')),
      h(Button, { style: S.ghost, onClick: onLater }, t('entityReviewSidebarLater'))))
}

export {
  renderEntityReviewReminder,
}
