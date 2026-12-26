import { React } from '../react.js'
import { h } from '../constants.js'
import { EntityMergeReviewPanel } from '../entity-review.js'
import { GraphStudioPanel } from '../graph.js'
import { MemoryWallPanel } from '../memory-wall.js'
import { openWebUiPage } from '../rpc.js'
import { S } from '../theme.js'
import { Button, GlyphChart, GlyphLayers, Section } from '../ui-primitives.js'

function SettingsEntityMergeReviewPanelPage({
  t, state, call, entryLibraryId, browseLibId, localVector, wallFocus, setNotice,
  setBrowseLibId, setPage, browserPage, globalPage, openBrowser, librariesPage, helpPage,
}) {
  const firstRunCard = (state.libraries || []).length === 0
    ? h(Section, { title: t('firstRunTitle'), desc: t('firstRunDesc'), icon: GlyphLayers },
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h(Button, { primary: true, onClick: () => setPage(librariesPage) }, t('firstRunGoLibraries')),
        h(Button, { style: S.ghost, onClick: () => setPage(helpPage) }, t('firstRunGuide'))))
    : null
  return h(React.Fragment, null, firstRunCard,
    h(EntityMergeReviewPanel, { call, libraries: state.libraries || [], initialLibraryId: entryLibraryId, t }),
    h(MemoryWallPanel, { call, libraries: state.libraries || [], revision: state.revision, stamp: state.stamp, t,
      indexed: localVector.vector?.indexed || null,
      focus: wallFocus,
      initialLibraryId: browseLibId,
      onNotice: setNotice,
      onOpen: item => {
        if (item.libraryId) { setBrowseLibId(item.libraryId); setPage(browserPage); void openBrowser(item.libraryId) }
        else setPage(globalPage)
      } }))
}

function SettingsGraphSection({
  t, standalone, call, state, browseLibId, graphNavHidden, setGraphNavHidden, openGraphStudioLabel,
}) {
  return standalone
    ? h(GraphStudioPanel, {
      call, libraries: state.libraries || [], revision: state.revision, stamp: state.stamp, t,
      initialLibraryId: browseLibId,
      navHidden: graphNavHidden, onToggleNav: () => setGraphNavHidden(value => !value),
    })
    : h(Section, { title: t('pageGraph'), desc: t('descGraph'), icon: GlyphChart },
      h('div', { style: S.row },
        h(Button, { primary: true, title: t('openGraphStudioHint'),
          onClick: () => openWebUiPage('graph') }, openGraphStudioLabel)))
}

export { SettingsEntityMergeReviewPanelPage, SettingsGraphSection }
