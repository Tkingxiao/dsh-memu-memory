import { h } from '../constants.js'
import { Toggle } from '../ui-primitives.js'

function graphRailButton(t, label, text, action, pressed) {
  return h('button', {
    type: 'button', title: t(label), 'aria-label': t(label),
    'aria-pressed': pressed === undefined ? undefined : String(pressed), onClick: action,
  }, text)
}

function buildGraphLegendItems(t) {
  return [
    ['memory', t('gsLegendMemory')], ['must', t('gsLegendMust')],
    ['entity', t('gsLegendEntity')], ['provisional', t('gsLegendPending')],
    ['global', t('gsLegendGlobal')], ['missing', t('gsLegendMissing')],
  ]
}

function renderGraphForcePop({ t, forces, setForces, labels, setLabels, motion, setMotion, notify }) {
  return h('div', { className: 'dshm-gs-forcepop is-open' },
    h('h4', null, t('gsForce')),
    [['repulsion', 'graphRepulsion', 30, 350, 5], ['distance', 'graphDistance', 40, 220, 5],
      ['center', 'graphCenter', 0, 3, .05]].map(([key, label, min, max, step]) =>
      h('label', { key }, t(label),
        h('input', { type: 'range', min, max, step, value: forces[key], title: t(label), 'aria-label': t(label),
          onChange: event => setForces(value => ({ ...value, [key]: Number(event.target.value) })) }),
        h('output', null, Number(forces[key]).toFixed(2)))),
    h('div', { className: 'dshm-gs-forcepop-toggles' },
      h(Toggle, { checked: labels, label: t('graphLabels'), onChange: setLabels }),
      h(Toggle, { checked: motion, label: t('graphMotion'), onChange: setMotion })),
    h('button', { type: 'button', className: 'dshm-gs-mini', title: t('gsReset'),
      onClick: () => { setForces({ repulsion: 120, distance: 100, center: 0 }); notify(t('gsReset')) } }, t('gsReset')))
}

function renderGraphRail({ t, zoomBy, fit, labels, setLabels, grid, setGrid, minimap, setMinimap,
  apiRef, notify, forceOpen, setForceOpen, forcePop, focus }) {
  const railBtn = (label, text, action, pressed) => graphRailButton(t, label, text, action, pressed)
  return h('nav', { className: 'dshm-gs-rail', 'aria-label': t('graphView') },
    railBtn('graphZoomIn', '＋', () => zoomBy(1.25)),
    railBtn('graphZoomOut', '−', () => zoomBy(.8)),
    railBtn('graphFit', '⛶', fit),
    h('div', { className: 'dshm-gs-rail-sep' }),
    railBtn('graphLabels', 'Aa', () => setLabels(value => !value), labels),
    railBtn('gsGrid', '#', () => setGrid(value => !value), grid),
    railBtn('gsMinimap', '▭', () => setMinimap(value => !value), minimap),
    railBtn('graphRelayout', '↻', () => { apiRef.current?.relayout?.(); notify(t('graphRelayout')) }),
    h('div', { className: 'dshm-gs-rail-slot' },
      railBtn('graphOptions', '⚙', () => setForceOpen(value => !value), forceOpen),
      forceOpen ? forcePop : null),
    railBtn('graphUnpinAll', '⊘', () => { apiRef.current?.unpinAll?.(); notify(t('graphUnpinAll')) }),
    h('div', { className: 'dshm-gs-rail-sep' }),
    railBtn('gsFocusNode', '◎', () => { if (focus) notify(t('gsFocusNode')); else fit() }),
    h('div', { className: 'dshm-gs-rail-grow' }),
    railBtn('gsHelp', '?', () => notify(t('gsShortcuts'))))
}

function renderGraphCanvasTools({ t, zoom, zoomBy, fit, legendOpen, setLegendOpen, legendItems }) {
  return h('div', { className: 'dshm-gs-canvas-tools' },
    h('div', { className: 'dshm-gs-zoombar' },
      h('button', { type: 'button', title: t('graphZoomOut'), 'aria-label': t('graphZoomOut'), onClick: () => zoomBy(.8) }, '−'),
      h('output', { className: 'dshm-gs-zoomval' }, `${Math.round(zoom * 100)}%`),
      h('button', { type: 'button', title: t('graphZoomIn'), 'aria-label': t('graphZoomIn'), onClick: () => zoomBy(1.25) }, '＋'),
      h('button', { type: 'button', title: t('graphFit'), 'aria-label': t('graphFit'), onClick: fit }, '⛶')),
    h('div', { className: 'dshm-gs-legendwrap' },
      h('button', { type: 'button', className: 'dshm-gs-legendbtn', title: t('gsLegend'),
        'aria-expanded': String(legendOpen), onClick: () => setLegendOpen(value => !value) }, t('gsLegend')),
      legendOpen ? h('div', { className: 'dshm-gs-legendpop is-open' },
        h('h4', null, t('gsNodes')),
        legendItems.map(([kind, label]) => h('div', { key: kind, className: 'dshm-gs-legend-row' },
          h('i', { className: `dshm-gs-swatch dshm-gs-c-${kind}` }), label)),
        h('h4', null, t('gsEdges')),
        h('div', { className: 'dshm-gs-legend-row' }, h('i', { className: 'dshm-gs-line' }), t('gsLegendAuto')),
        h('div', { className: 'dshm-gs-legend-row' }, h('i', { className: 'dshm-gs-line dashed' }), t('gsLegendManual'))) : null))
}

export {
  buildGraphLegendItems,
  renderGraphCanvasTools,
  renderGraphForcePop,
  renderGraphRail,
}
