import { React } from '../react.js'
import { SETTINGS_PAGES, h } from '../constants.js'
import { openWebUiPage } from '../rpc.js'
import { NAV_GAP, NAV_ITEM_H, S, V } from '../theme.js'
import { Button, Modal, Section, Tag } from '../ui-primitives.js'
import { SETTINGS_PAGE_INDEX } from './page-model.js'

function settingsPageShell({
  t, embedded, standalone, page, setPage, pageDefs, pageBlocks,
  graphNavHidden, setGraphNavHidden, navListRef,
  engineStatusText, recommendedVersion,
  legacyRuntimeModal, integrationConfirm, integrationBusy, setIntegrationConfirm, confirmIntegration,
  notice, error, failedPatch, retryFailedPatch, discardFailedPatch,
  startupAlerts, dismissAlerts,
}) {
  const active = pageDefs[page] || pageDefs[0]
  const graphWide = standalone && page === SETTINGS_PAGE_INDEX.graph
  const startupAlertCard = startupAlerts.length
    ? h(Section, {
      title: t('diagAlertTitle'),
      desc: t('diagAlertDesc'),
      right: h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
        h(Button, { onClick: () => { void dismissAlerts(true) } }, t('diagAlertOpen')),
        h(Button, { style: S.ghost, onClick: () => { void dismissAlerts(false) } }, t('diagAlertLater'))),
    }, h('div', { style: S.list }, startupAlerts.slice(0, 4).map(alert => h('div', { key: alert.key || alert.code, style: S.item },
      h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
        h(Tag, { tone: 'danger' }, alert.level || 'error'),
        h('span', { style: { fontFamily: 'monospace', fontSize: 12 } }, alert.code),
        Number(alert.count) > 1 ? h('span', { style: S.muted }, `x${alert.count}`) : null),
      h('div', { style: { marginTop: 4 } }, alert.message)))))
    : null
  return h('div', {
    className: `dshm-root${graphWide ? ' is-graph-wide' : ''}${graphWide && graphNavHidden ? ' is-graph-navless' : ''}`,
    'data-dshm-surface': embedded ? 'sidebar' : 'dialog',
    style: { '--dshm-nav-h': `${NAV_ITEM_H}px`, '--dshm-nav-gap': `${NAV_GAP}px` },
  },
  legacyRuntimeModal,
  integrationConfirm ? h(Modal, { title: `${integrationConfirm.label} · ${t(integrationConfirm.enabled ? 'memoryConsumerConfirm' : 'memoryConsumerReturn')}`,
    onClose: () => { if (!integrationBusy) setIntegrationConfirm(null) },
    footer: h(React.Fragment, null,
      h(Button, { disabled: integrationBusy, onClick: () => setIntegrationConfirm(null) }, t('cancelDelete')),
      h(Button, { primary: true, disabled: integrationBusy, onClick: () => { void confirmIntegration(integrationConfirm) } }, t(integrationConfirm.enabled ? 'memoryConsumerConnect' : 'memoryConsumerDisconnect'))) }, h('p', null, t('memoryConsumerDetails'))) : null,
  h('div', { className: 'dshm-shell' },
    h('nav', { className: 'dshm-nav', role: 'tablist', 'aria-orientation': 'vertical' },
      graphWide ? h('button', {
        type: 'button', className: 'dshm-nav-handle',
        title: graphNavHidden ? t('gsShowNav') : t('gsHideNav'),
        'aria-label': graphNavHidden ? t('gsShowNav') : t('gsHideNav'),
        'aria-expanded': String(!graphNavHidden),
        onClick: () => setGraphNavHidden(value => !value),
      }, graphNavHidden ? '›' : '‹') : null,
      h('div', { className: 'dshm-brand' },
        h('div', { className: 'dshm-brand-tile' }, h('img', {
          src: '/dsh-memu-memory/ui-assets/icon.png', alt: '', width: 32, height: 32,
          onError: (event) => { if (event?.currentTarget) event.currentTarget.style.visibility = 'hidden' },
        })),
        h('div', { style: { minWidth: 0 } },
          h('div', { className: 'dshm-brand-name' }, t('nav')),
          h('div', { className: 'dshm-brand-tag' }, 'MEMORY'))),
      h('div', { ref: navListRef, className: `dshm-nav-list${embedded ? ' is-row' : ''}` },
        h('div', {
          className: 'dshm-nav-ind',
          style: { transform: `translateY(${page * (NAV_ITEM_H + NAV_GAP)}px)` },
          'aria-hidden': true,
        }),
        pageDefs.map((p, i) => h('button', {
          key: p.overline,
          type: 'button',
          role: 'tab',
          'aria-selected': page === i,
          className: `dshm-nav-item${page === i ? ' on' : ''}`,
          onClick: () => setPage(i),
        }, h(p.icon, { size: 15 }), h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, p.label))))),
    h('div', { className: 'dshm-page', key: `dshm-page-${page}` },
      h('header', { className: 'dshm-head' },
        h('div', { className: 'dshm-overline' }, active.overline),
        h('h2', { className: 'dshm-h1' }, active.label),
        h('p', { className: 'dshm-desc' }, active.desc),
        h('div', { className: 'dshm-status', style: { marginTop: 8 } },
          h(Tag, null, engineStatusText),
          h('span', null, ` ${t('recommended')} ${recommendedVersion || '?'}`),
          embedded || standalone ? null : h(Button, {
            onClick: () => { openWebUiPage(SETTINGS_PAGES[page]) },
            style: { ...S.ghost, marginLeft: 'auto' },
            title: t('openWebUiHint'),
          }, t('openMemu')))),
      notice ? h('div', { style: { padding: '8px 12px 0', fontSize: 12, color: V.accent } }, notice) : null,
      error ? h('div', { className: 'dshm-error' }, error) : null,
      failedPatch ? h('div', { className: 'dshm-error', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
        h('span', null, t('settingsUnsaved')),
        h(Button, { style: S.ghost, onClick: retryFailedPatch }, t('settingsRetry')),
        h(Button, { style: S.ghost, onClick: discardFailedPatch }, t('settingsDiscard'))) : null,
      page === SETTINGS_PAGE_INDEX.overview ? startupAlertCard : null,
      pageBlocks[page] || null)))
}

export { settingsPageShell }
