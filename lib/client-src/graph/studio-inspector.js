import { React } from '../react.js'
import { h } from '../constants.js'
import { libraryOptionLabel } from '../session-scope.js'
import { domainText } from '../ui-primitives.js'
import { RelationshipPanel } from './canvas.js'
import { gsKind, graphRuleText } from './shared.js'

function buildGraphBranchModel({ branchNodes, branchEdges, branchId, degree }) {
  const branchNode = branchNodes.find(node => node.id === branchId) || null
  const tier1 = branchId ? branchEdges.filter(edge => edge.from === branchId || edge.to === branchId)
    .map(edge => ({ id: edge.from === branchId ? edge.to : edge.from, edge })) : []
  const tier1Ids = new Set(tier1.map(item => item.id))
  const tier2 = branchId ? branchEdges.filter(edge => tier1Ids.has(edge.from) || tier1Ids.has(edge.to))
    .map(edge => ({ id: tier1Ids.has(edge.from) ? edge.to : edge.from, edge }))
    .filter(item => item.id !== branchId && !tier1Ids.has(item.id)) : []
  return { branchNode, tier1, tier2, degree: degree.get(branchId) ?? 0 }
}

function renderGraphBranch({ t, branchNodes, branchEdges, branchId, view, titles, degree,
  locateManaged, setFocus, setView, setInspectorOpen }) {
  const { branchNode, tier1, tier2, degree: branchDegree } = buildGraphBranchModel({ branchNodes, branchEdges, branchId, degree })
  const branchRow = item => {
    const other = branchNodes.find(node => node.id === item.id) || { kind: 'memory' }
    return h('div', { key: `${item.id}:${item.edge.from}:${item.edge.to}`, className: 'dshm-gs-br-item' },
      h('i', { className: `dshm-gs-br-dot dshm-gs-c-${gsKind(other)}` }),
      h('div', { className: 'dshm-gs-br-col' },
        h('div', { className: 'dshm-gs-br-nm', onClick: () => { if (view === 'manage') locateManaged(other); else { setFocus(item.id); setView('graph') } } },
          other.title || titles.get(item.id) || item.id),
        h('div', { className: 'dshm-gs-br-meta' },
          `${item.edge.kind || 'link'} · ${item.edge.source === 'auto' ? t('graphAutoLink') : t('edgeFilterManual')}`)),
      h('button', { type: 'button', className: 'dshm-gs-mini', title: t('gsLocate'),
        onClick: () => { if (view === 'manage') locateManaged(other); else { setFocus(item.id); setView('graph'); setInspectorOpen(true) } } }, t('gsLocate')))
  }
  return h('aside', { className: 'dshm-gs-branch' },
    h('div', { className: 'dshm-gs-br-head' },
      h('h3', null, t('gsBranch')), h('p', null, t('gsBranchHint'))),
    h('div', { className: 'dshm-gs-br-body' },
      branchNode ? h(React.Fragment, null,
        h('div', { className: 'dshm-gs-br-hero' },
          h('div', { className: `dshm-gs-glyph dshm-gs-c-${gsKind(branchNode)}` }, '◆'),
          h('div', { className: 'dshm-gs-hero-t' },
            h('b', null, String(branchNode.title || branchNode.id)),
            h('span', null, `${t('gsDegree')} ${branchNode.degree ?? branchDegree}`))),
        h('div', { className: 'dshm-gs-br-sec' },
          h('h4', null, `${t('gsTier1')} (${tier1.length})`),
          tier1.slice(0, 30).map(branchRow)),
        tier2.length ? h('details', { className: 'dshm-gs-fold' },
          h('summary', null, `${t('gsTier2')} (${tier2.length})`),
          tier2.slice(0, 30).map(branchRow)) : null)
        : h('div', { className: 'dshm-gs-br-empty' }, t('gsNoSelection'))))
}

function renderGraphInspectorBody({ t, selected, degree, focusEdges, focus, titles, libraries, graphLibrary, showGlobal,
  call, entities, panelFiles, graphTotals, visibleEdges, autoCount, pendingCount, setFocus }) {
  return selected
    ? h(React.Fragment, null,
      h('div', { className: 'dshm-gs-sec' },
        h('div', { className: 'dshm-gs-hero' },
          h('div', { className: `dshm-gs-glyph dshm-gs-c-${gsKind(selected)}`, 'aria-hidden': 'true' },
            selected.kind === 'memory' ? '●' : '◆'),
          h('div', { className: 'dshm-gs-hero-t' },
            h('h3', null, String(selected.title || selected.id)),
            h('div', { className: 'dshm-gs-tags' },
              h('span', { className: 'dshm-gs-tag' }, String(selected.kind || 'memory')),
              selected.layer ? h('span', { className: 'dshm-gs-tag neutral' }, String(selected.layer)) : null,
              // Memory nodes carry their domain from the server; entity nodes do not.
              selected.domain ? h('span', { className: 'dshm-gs-tag neutral' }, domainText(t, selected.domain)) : null,
              selected.status === 'provisional' ? h('span', { className: 'dshm-gs-tag warn' }, t('gsPending')) : null))),
        h('dl', { className: 'dshm-gs-kv' },
          h('dt', null, 'ID'), h('dd', null, String(selected.rawId || selected.id)),
          h('dt', null, t('gsDegree')), h('dd', null, String(degree.get(selected.id) || 0)),
          h('dt', null, t('gsStrength')), h('dd', null, Number(selected.strength || 0).toFixed(2)))),
      h('div', { className: 'dshm-gs-sec' },
        h('div', { className: 'dshm-gs-sec-head' }, h('h3', null, t('relations')),
          h('span', { className: 'dshm-gs-count' }, String(focusEdges.length))),
        h('div', { className: 'dshm-gs-edge-list' }, focusEdges.slice(0, 20).map(edge => {
          const other = edge.from === focus ? edge.to : edge.from
          return h('div', { key: `${edge.from}:${edge.to}:${edge.kind || ''}`, className: 'dshm-gs-edge',
            onClick: () => setFocus(other) },
          h('div', { className: 'dshm-gs-edge-top' },
            h('span', { className: 'dshm-gs-edge-arrow' },
              `${titles.get(edge.from) || edge.from} → ${titles.get(edge.to) || edge.to}`),
            h('span', { className: 'dshm-gs-conf' }, Number(edge.confidence || 0).toFixed(2))),
          edge.note ? h('p', { className: 'dshm-gs-why' }, String(edge.note)) : null,
          edge.evidence ? h('p', { className: 'dshm-gs-why' },
            [edge.evidence.surface, edge.evidence.field, Number.isInteger(edge.evidence.offset) ? '@' + edge.evidence.offset : ''].filter(Boolean).join(' · ')) : null,
          h('div', { className: 'dshm-gs-meta' },
            h('span', { className: 'dshm-gs-tag neutral' }, String(edge.kind || 'relation')),
            h('span', { className: 'dshm-gs-tag neutral' }, libraryOptionLabel(libraries.find(lib => lib.id === (edge.libraryId || graphLibrary)) || { id: edge.libraryId || graphLibrary }, libraries)),
            h('span', { className: `dshm-gs-tag ${edge.source === 'auto' ? 'auto' : 'manual'}` },
              edge.source === 'auto' ? t('graphAutoLink') : t('edgeFilterManual')),
            edge.rule ? h('span', { className: 'dshm-gs-tag neutral' }, graphRuleText(edge.rule, t)) : null))
        }))),
      showGlobal ? null : h('details', { className: 'dshm-gs-fold' },
        h('summary', null, t('relations')),
        h(RelationshipPanel, { key: graphLibrary, call, libraryId: graphLibrary, entities, files: panelFiles, t })))
    : h(React.Fragment, null,
      h('div', { className: 'dshm-gs-stats' },
        [[t('gsNodes'), graphTotals.nodes], [t('gsEdges'), graphTotals.edges],
          [t('gsVisible'), visibleEdges.length], [t('gsAutoEdges'), autoCount],
          [t('gsPending'), pendingCount]].map(([label, value]) =>
          h('div', { key: label, className: 'dshm-gs-stat' }, h('b', null, String(value)), h('span', null, label)))),
      h('div', { className: 'dshm-gs-hintbox' }, t('gsShortcuts')),
      h('div', { className: 'dshm-gs-hintbox' }, t('graphPinHint'), ' · ', t('graphScopeHint')))
}

function renderGraphInspector(props) {
  const { t, selected } = props
  return h('aside', { className: 'dshm-gs-inspector' },
    h('div', { className: 'dshm-gs-ins-head' },
      h('div', { className: 'dshm-gs-ins-title' },
        h('h2', null, t('gsInspector')),
        h('span', { className: 'dshm-gs-count' }, selected ? String(selected.title || selected.id) : t('gsNoSelection'))),
      h('p', null, t('gsInspectorHint'))),
    h('div', { className: 'dshm-gs-ins-body' },
      renderGraphInspectorBody(props)))
}

export {
  buildGraphBranchModel,
  renderGraphBranch,
  renderGraphInspector,
}
