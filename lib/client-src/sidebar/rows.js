import { h } from '../constants.js'
import { S } from '../theme.js'
import { Bar, Button, LAYER_LABELS, Tag, domainText, enumText, sessionLabel } from '../ui-primitives.js'
import { SIDEBAR_SOURCE_LABELS, runKindLabel } from './formatters.js'

function renderRunRow(row, t) {
  return h('div', { key: row.id, style: S.item },
    h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
      h(Tag, null, runKindLabel(t, row.kind)),
      h('span', { style: S.muted }, new Date(row.at).toLocaleTimeString())),
    h('div', { style: { marginTop: 2, whiteSpace: 'pre-wrap', fontSize: 12 } }, row.message))
}

function renderPrivateItem(f, t, boundLibraryId, onArchive) {
  return h('div', { key: f.id, style: S.item },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8 } },
      h('strong', null, f.title || f.id),
      h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
        h(Tag, null, enumText(t, LAYER_LABELS, f.layer || 'long_term')),
        // Cross-library rows carry the owning library; the sidebar is narrow,
        // so only rows that do not belong to the bound library get the tag.
        f.libraryName && f.libraryId && f.libraryId !== boundLibraryId
          ? h(Tag, { tone: 'info' }, f.libraryName)
          : null,
        f.marginalized ? h(Tag, null, t('marginalizedTag')) : null,
        f.openLoop ? h(Tag, null, t('openLoopTag')) : null,
        // The sidebar is narrow, so only the two values that change how a memory
        // must be handled get a tag: a quote may be repeated verbatim, an invented
        // one must not be presented as fact. `inferred` is the default here.
        f.source === 'user_said' ? h(Tag, { tone: 'info' }, enumText(t, SIDEBAR_SOURCE_LABELS, 'user_said')) : null,
        f.source === 'imagined' ? h(Tag, { tone: 'warn' }, enumText(t, SIDEBAR_SOURCE_LABELS, 'imagined')) : null)),
    typeof f.decay === 'number'
      ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, margin: '8px 0 2px' } },
        h('span', { style: { ...S.muted, minWidth: 64 } }, t('decay')),
        h(Bar, { value: f.decay }))
      : null,
    h('div', { style: { ...S.muted, marginTop: 4, whiteSpace: 'pre-wrap' } }, String(f.preview ?? f.content ?? '').slice(0, 500)),
    f.marginalReason ? h('div', { style: { ...S.muted, marginTop: 4, fontStyle: 'italic' } }, `“${f.marginalReason}”`) : null,
    h('div', { style: { marginTop: 6 } }, h(Button, { onClick: () => onArchive(f.id, f.libraryId || null), style: S.ghost }, t('archive'))))
}

function renderGlobalItem(f, t) {
  return h('div', { key: f.id, style: S.item },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8 } },
      h('strong', null, f.title || f.id),
      h(Tag, null, domainText(t, f.domain))),
    h('div', { style: { ...S.muted, marginTop: 4, whiteSpace: 'pre-wrap' } }, String(f.preview ?? f.content ?? '').slice(0, 400)))
}

function renderSessionChoice(s, t, checked, onToggle) {
  return h('label', {
    key: s.id,
    style: { ...S.item, display: 'flex', gap: 8, alignItems: 'flex-start' },
  },
  h('input', {
    type: 'checkbox',
    checked,
    onChange: (event) => onToggle(s.id, event.target.checked),
  }),
  h('div', { style: { minWidth: 0 } },
    h('div', null, sessionLabel(s), s.live ? h('span', { style: S.muted }, ' · live') : null),
    h('div', { style: S.muted }, `${s.cwd || '—'} · ${s.agentPreset || 'general'}`)))
}

export {
  renderGlobalItem,
  renderPrivateItem,
  renderRunRow,
  renderSessionChoice,
}
