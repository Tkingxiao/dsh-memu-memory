import { React } from '../react.js'
import { h } from '../constants.js'
import { S, V } from '../theme.js'
import { BrowserMemoryCard, MemoryPageMore, memoryPool } from '../memory-browser.js'
import { libraryOptionLabel } from '../session-scope.js'
import { Button, Empty, LAYER_LABELS, Section, STATUS_LABELS, Tag, domainText, enumText } from '../ui-primitives.js'

function settingsArchivedMemoryRow(file, {
  t, busy, browseBusy, deleteArmed, setDeleteArmed, restoreMemory, deleteMemoryForever,
}) {
  const sourceLabels = { user_said: 'sourceUserSaid', inferred: 'sourceInferred', imagined: 'sourceImagined', told: 'sourceTold' }
  return h('div', { key: file.id, style: S.item },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' } },
      h('div', { style: S.row },
        h(Tag, null, enumText(t, LAYER_LABELS, file.layer || 'long_term')),
        h(Tag, { tone: 'warn' }, enumText(t, STATUS_LABELS, file.status || 'archived')),
        h(Tag, { tone: file.source === 'imagined' ? 'warn' : (file.source === 'user_said' ? 'info' : undefined) },
          enumText(t, sourceLabels, file.source || 'inferred')),
        file.updatedAt ? h('span', { style: S.muted }, String(file.updatedAt).slice(0, 10)) : null),
      h('div', { style: { display: 'flex', gap: 6, flexShrink: 0 } },
        h(Button, { onClick: () => restoreMemory(file.id), disabled: busy || browseBusy, style: S.ghost }, t('restore')),
        deleteArmed === file.id
          ? h(React.Fragment, null,
            h(Button, {
              onClick: () => deleteMemoryForever(file.id),
              disabled: busy || browseBusy,
              style: { ...S.ghost, color: V.danger, borderColor: V.danger },
            }, t('confirmDelete')),
            h(Button, { onClick: () => setDeleteArmed(''), disabled: browseBusy, style: S.ghost }, t('cancelDelete')))
          : h(Button, {
            onClick: () => setDeleteArmed(file.id),
            disabled: busy || browseBusy,
            title: t('browseArchivedHint'),
            style: { ...S.ghost, color: V.danger },
          }, t('deleteForever')))),
    file.title ? h('div', { style: { marginTop: 6 } }, h('strong', null, file.title)) : null,
    h('div', { style: { ...S.muted, marginTop: 4, whiteSpace: 'pre-wrap' } }, String(file.content || '').slice(0, 400)))
}

function SettingsBrowserSection({
  t, state, busy, browseLibId, setBrowseLibId, browseQuery, setBrowseQuery, browseDomain, setBrowseDomain,
  browseView, setBrowseView, browsePager, browseFiles, browseSource, newMem, setNewMem, addMemory,
  consolidateButton, importLibraryNow, exportLibraryNow, openBrowser, browseBusy, deleteArmed, setDeleteArmed,
  restoreMemory, deleteMemoryForever, cardSave, cardArchive, cardResolve, cardLoadFull,
  standalone, setPage, browserPage, graphPage, openWebUiPage,
}) {
  const browseShown = browseFiles.filter(file => memoryPool(file) === browseView)
  const archivedRow = (file) => settingsArchivedMemoryRow(file, {
    t, busy, browseBusy, deleteArmed, setDeleteArmed, restoreMemory, deleteMemoryForever,
  })
  return h(React.Fragment, null,
    h(Section, { title: t('newMemory') },
      h('input', {
        style: { ...S.input, width: '100%' }, value: newMem.title, placeholder: t('memoryTitle'),
        onChange: (e) => setNewMem((prev) => ({ ...prev, title: e.target.value })),
      }),
      h('textarea', {
        style: { ...S.textarea, marginTop: 6, minHeight: 80 }, value: newMem.content, placeholder: t('memoryContent'),
        onChange: (e) => setNewMem((prev) => ({ ...prev, content: e.target.value })),
      }),
      h('div', { className: 'dshm-inline-form', style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 8 } },
        h('input', {
          style: { ...S.input, flex: '1 1 150px', minWidth: 0 }, value: newMem.salientDate,
          placeholder: t('salientDatePlaceholder'),
          onChange: (e) => setNewMem((prev) => ({ ...prev, salientDate: e.target.value })),
        }),
        h('select', {
          style: S.input, value: newMem.layer,
          onChange: (e) => setNewMem((prev) => ({ ...prev, layer: e.target.value })),
        }, ['long_term', 'short_term', 'must_remember'].map((v) => h('option', { key: v, value: v }, enumText(t, LAYER_LABELS, v)))),
        h(Button, { onClick: addMemory, disabled: busy || browseBusy || !newMem.content.trim(), primary: true }, t('add')))),
    h(Section, {
      title: t('browser'),
      desc: t('descBrowser'),
      right: h('div', { style: { display: 'flex', gap: 8, flexShrink: 0 } },
        consolidateButton(browseLibId),
        h(Button, { onClick: () => importLibraryNow(), disabled: !browseLibId || browseBusy, style: S.ghost, title: t('importHint') }, t('importJson')),
        h(Button, { onClick: () => exportLibraryNow(), disabled: !browseLibId, style: S.ghost }, t('export')),
        h(Button, { onClick: () => exportLibraryNow({ includeAttachments: true }), disabled: !browseLibId, title: t('exportZip') }, t('exportZip')),
        h(Button, { onClick: () => openBrowser(browseLibId), disabled: busy || !browseLibId, primary: true }, t('reload'))),
    },
    h('div', { className: 'dshm-field dshm-field-wide', style: S.row },
      h('span', { className: 'dshm-field-label', style: S.label }, t('currentLibrary')),
      h('select', {
        style: { ...S.input, flex: 1 }, value: browseLibId,
        title: (state.libraries || []).find((lib) => lib.id === browseLibId)?.scopeKey || t('currentLibrary'),
        onChange: (e) => { setBrowseLibId(e.target.value); setBrowseQuery(''); setBrowseDomain('') },
      }, (state.libraries || []).map((l) => h('option', { key: l.id, value: l.id }, libraryOptionLabel(l, state.libraries || []))))),
    browseView === 'relations' ? null : h('div', { className: 'dshm-field dshm-field-wide', style: S.row },
      h('span', { className: 'dshm-field-label', style: S.label }, t('browseSearch')),
      h('input', {
        style: { ...S.input, flex: 1 }, type: 'search', value: browseQuery,
        placeholder: t('browseSearchPlaceholder'), 'aria-label': t('browseSearch'),
        onChange: (e) => setBrowseQuery(e.target.value),
      }),
      h('select', { value: browseDomain, title: t('wallDomainHint'), 'aria-label': t('wallFilterDomain'),
        onChange: event => setBrowseDomain(event.target.value) },
      h('option', { value: '' }, t('wallDomainAll')),
      [...new Set([...(browsePager.data.domains || []), browseDomain].filter(Boolean))].sort()
        .map(value => h('option', { key: value, value }, domainText(t, value)))),
      h('span', { className: 'dshm-settings-note', role: 'status' },
        `${t('memoryLoaded')} ${browseFiles.length} / ${browsePager.data.total}`),
      browseQuery
        ? h(Button, { style: S.ghost, onClick: () => setBrowseQuery(''), title: t('browseSearchClear') }, t('browseSearchClear'))
        : null),
    browseSource === 'index'
      ? h('div', { style: { ...S.muted, marginTop: 6 } }, t('browserIndexOnly'))
      : null,
    h('div', { className: 'dshm-nav-list is-row', role: 'tablist', style: { marginTop: 10 } },
      [['active', t('browseActiveTab')], ['archived', t('browseArchivedTab')], ['review', t('poolReview')], ['inactive', t('poolInactive')], ['relations', t('relations')]].map((pair) => {
        const value = pair[0]
        const count = browseFiles.filter(file => memoryPool(file) === value).length
        return h('button', {
          key: value,
          type: 'button',
          role: 'tab',
          'aria-selected': browseView === value,
          className: `dshm-nav-item${browseView === value ? ' on' : ''}`,
          onClick: () => { setBrowseView(value); setDeleteArmed('') },
        }, value === 'relations' ? pair[1] : pair[1] + ' (' + t('memoryLoaded') + ' ' + count + ')')
      })),
    browseView === 'archived' && browseShown.length > 0
      ? h('div', { style: { ...S.muted, marginTop: 6 } }, t('browseArchivedHint'))
      : null,
    browseView === 'relations'
      ? h('div', { className: 'dshm-graph-tools' },
        h(Tag, null, libraryOptionLabel((state.libraries || []).find(lib => lib.id === browseLibId) || { id: browseLibId }, state.libraries || [])),
        h(Button, { primary: true, disabled: !browseLibId, title: t('openGraphStudioHint'), onClick: () => {
          if (standalone) setPage(graphPage)
          else openWebUiPage('graph', { libraryId: browseLibId })
        } }, t('openGraphStudio')))
      : browseShown.length === 0
      ? h(Empty, null, browsePager.loading ? t('loading') : browseView === 'archived' ? t('browseArchivedEmpty') : t('noMemoriesView'))
      : h('div', { style: { ...S.list, marginTop: 10 } },
        browseShown.map(browseView === 'archived' ? archivedRow : (file) => h(BrowserMemoryCard, {
          key: file.id,
          file,
          t,
          busy,
          browseBusy,
          onSave: cardSave,
          onArchive: cardArchive,
          onResolve: cardResolve,
          onLoadFull: cardLoadFull,
        }))),
    browseView !== 'relations' ? h(MemoryPageMore, { pager: browsePager, loaded: browseFiles.length, t }) : null))
}

export { SettingsBrowserSection }
