import { React } from '../react.js'
import { h } from '../constants.js'
import { S } from '../theme.js'
import { SessionActionsPanel } from '../session-scope.js'
import { Button, Empty, Section, Tag } from '../ui-primitives.js'
import { SettingsBrowserSection } from './browser-section.js'
import { SettingsFoldersSection } from './folders-section.js'

function settingsLibrariesPage({
  t, call, standalone, currentPage, librariesPage, state, busy, newLibName, setNewLibName,
  createLibrary, refresh, consolidateButton, openBrowserFromLibrary, archiveLibrary,
  restoreLibraryNow, deleteLibraryNow, actionLabel,
}) {
  const renderLibraryItem = (lib) => h('div', { key: lib.id, style: S.item },
    h('div', { className: 'dshm-library-head' },
      h('div', { className: 'dshm-library-identity' },
        h('strong', null, lib.name || lib.id),
        h('div', { style: S.muted }, lib.id)),
      h('div', { className: 'dshm-library-actions' },
        consolidateButton(lib.id),
        h(Button, { onClick: () => openBrowserFromLibrary(lib.id) }, t('browse')),
        h(Button, { onClick: () => archiveLibrary(lib.id), disabled: busy }, t('archive')))),
    h('div', { className: 'dshm-library-scope', style: S.muted }, `${t('scope')}: ${lib.scopeKey || '—'}`),
    h('div', { style: S.row },
      h(Tag, null, `${t('privateCount')}: ${lib.privateCount ?? 0}`),
      h(Tag, null, `${t('pinned')}: ${lib.pinnedCount ?? 0}`),
      h(Tag, null, `${t('bound')}: ${lib.boundSessions ?? 0}`)))

  const renderArchivedItem = (lib) => h('div', { key: lib.id, style: S.item },
    h('div', { className: 'dshm-library-head' },
      h('div', { className: 'dshm-library-identity' },
        h('strong', null, lib.name || lib.id),
        h('div', { style: S.muted }, `${t('scope')}: ${lib.scopeKey || '—'}`)),
      h('div', { className: 'dshm-library-actions' },
        h(Button, { onClick: () => restoreLibraryNow(lib.id), disabled: busy, style: S.ghost }, t('restore')),
        h(Button, { onClick: () => deleteLibraryNow(lib), disabled: busy, style: S.ghost }, actionLabel('library:' + lib.id, t('deleteLibrary'))))),
    h('div', { style: S.row },
      lib.scopeMissing ? h(Tag, null, t('scopeMissing')) : null,
      h(Tag, null, `${t('privateCount')}: ${lib.privateCount ?? 0}`),
      lib.archivedAt ? h('span', { style: S.muted }, `${String(lib.archivedAt).slice(0, 10)}`) : null))

  return h(React.Fragment, null,
    standalone && currentPage === librariesPage ? h(SessionActionsPanel, { call, libraries: state.libraries || [], refreshKey: `${state.revision}:${state.stamp}`, t }) : null,
    h(Section, { title: t('newLibrary') },
      h('div', { style: S.row },
        h('input', {
          style: { ...S.input, flex: 1 }, value: newLibName, placeholder: t('name'),
          onChange: (e) => setNewLibName(e.target.value),
        }),
        h(Button, { onClick: createLibrary, disabled: busy || !newLibName.trim(), primary: true }, t('create')))),
    h(Section, { title: t('libraries'), desc: t('descLibraries'), right: h(Button, { onClick: refresh, style: S.ghost }, t('refresh')) },
      (state.libraries || []).length === 0
        ? h(Empty, null, t('noLibraries'))
        : h('div', { style: S.list }, (state.libraries || []).map(renderLibraryItem))),
    h(Section, { title: `${t('archivedLibraries')} (${(state.archivedLibraries || []).length})`, desc: t('archivedHint') },
      (state.archivedLibraries || []).length === 0
        ? h(Empty, null, t('noArchived'))
        : h('div', { style: S.list }, (state.archivedLibraries || []).map(renderArchivedItem))))
}

function SettingsLibrariesSection(props) {
  if (props.mode === 'browser') return SettingsBrowserSection(props)
  if (props.mode === 'folders') return SettingsFoldersSection(props)
  return settingsLibrariesPage(props)
}

export { SettingsLibrariesSection }
