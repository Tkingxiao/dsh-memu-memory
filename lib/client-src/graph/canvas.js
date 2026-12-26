import { React } from '../react.js'
import { h } from '../constants.js'
import { notifyMemoryWrite } from '../sync.js'
import { S } from '../theme.js'
import { Button, GlyphSliders, Toggle } from '../ui-primitives.js'

let graphModulePromise = null
function loadGraphModule() {
  if (window.DshMemuGraph) return Promise.resolve(window.DshMemuGraph)
  if (!graphModulePromise) graphModulePromise = new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = '/dsh-memu-memory/ui-assets/graph-view.js'
    script.async = true
    const timer = setTimeout(() => fail(), 15000)
    const fail = () => {
      clearTimeout(timer); script.remove(); graphModulePromise = null
      reject(new Error('Graph module unavailable'))
    }
    script.onerror = fail
    script.onload = () => {
      clearTimeout(timer)
      if (!window.DshMemuGraph) { fail(); return }
      resolve(window.DshMemuGraph)
    }
    document.head.appendChild(script)
  })
  return graphModulePromise
}

// chrome=false 时外壳（rail / 参数弹层 / 状态栏）由 Graph Studio 工作台自己画，
// 画布与引擎保持同一份实现：拖动、pin、弹簧链、簇作用域都不变。
function GraphCanvas({ graph, focus, onFocus, t, chrome = true, options: controlledOptions = null,
  apiRef = null, onZoom = null, onPaint = null, onViewport = null }) {
  const ref = React.useRef(null)
  const tooltipRef = React.useRef(null)
  const viewRef = React.useRef(null)
  const latest = React.useRef({ graph, focus, onFocus, t })
  latest.current = { graph, focus, onFocus, t }
  const zoomNotify = React.useRef(onZoom)
  zoomNotify.current = onZoom
  const viewportNotify = React.useRef(onViewport)
  viewportNotify.current = onViewport
  const updating = React.useRef(false)
  const fittedKey = React.useRef(null)
  const cameraReturn = React.useRef(null)
  const cameraScene = React.useRef(null)
  const update = (view, value, selected) => {
    if (!view) return
    updating.current = true
    try {
      const previous = cameraScene.current
      if (previous?.scope !== value.cameraScope) cameraReturn.current = null
      if (value.searchActive && previous && !previous.search && previous.scope === value.cameraScope) {
        cameraReturn.current = { scope: value.cameraScope, viewport: view.viewport?.() }
      }
      const restore = !value.searchActive && previous?.search && cameraReturn.current?.scope === value.cameraScope
        ? cameraReturn.current.viewport : null
      view.update(value, selected)
      if (value.fitKey && fittedKey.current !== value.fitKey) {
        if (restore && typeof view.setViewport === 'function') view.setViewport(restore)
        else if (fittedKey.current !== null) view.fit()
        fittedKey.current = value.fitKey
      }
      cameraScene.current = { scope: value.cameraScope, search: value.searchActive === true }
    } finally { updating.current = false }
  }
  const [zoom, setZoom] = React.useState(1)
  const [settingsOpen, setSettingsOpen] = React.useState(false)
  const [options, setOptions] = React.useState({ repulsion: 120, distance: 100, center: 0, labels: true, motion: true })
  const effectiveOptions = controlledOptions || options
  const optionsRef = React.useRef(effectiveOptions)
  optionsRef.current = effectiveOptions
  const [loadError, setLoadError] = React.useState(false)
  const [attempt, setAttempt] = React.useState(0)
  React.useEffect(() => {
    const canvas = ref.current
    if (!canvas?.getContext) return undefined
    let disposed = false
    setLoadError(false)
    void loadGraphModule().then(module => {
      if (disposed) return
      const view = module.createGraphView(canvas, {
        onFocus: id => latest.current.onFocus(id),
        onZoom: value => { setZoom(value); zoomNotify.current?.(value) },
        onViewport: value => { if (!updating.current) viewportNotify.current?.(value) },
        // 主画布每重绘一次通知一次：缩略图由它直接驱动，不自己轮询。
        onPaint: () => { onPaint?.() },
        tooltip: tooltipRef.current,
        reducedMotion: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
        emptyLabel: latest.current.t('graphEmpty'),
      })
      viewRef.current = view
      // 只读句柄：浏览器验收与状态栏需要问「现在有几个节点被右键锁定」。
      canvas.__dshmGraphView = view
      view.configure(optionsRef.current)
      update(view, latest.current.graph, latest.current.focus)
    }).catch(() => { if (!disposed) setLoadError(true) })
    return () => {
      disposed = true
      viewRef.current?.dispose(); viewRef.current = null
      try { delete canvas.__dshmGraphView } catch {}
    }
  }, [attempt])
  React.useEffect(() => { update(viewRef.current, graph, focus) }, [graph, focus])
  React.useEffect(() => { viewRef.current?.configure(effectiveOptions) }, [effectiveOptions])
  React.useEffect(() => {
    if (!apiRef) return undefined
    apiRef.current = {
      zoom: factor => viewRef.current?.zoom(factor),
      fit: () => viewRef.current?.fit(),
      viewport: () => viewRef.current?.viewport?.(),
      unpinAll: () => viewRef.current?.unpinAll?.(),
      relayout: () => viewRef.current?.relayout?.(),
      exportPng: () => ref.current?.toDataURL?.('image/png') || '',
    }
    return () => { apiRef.current = null }
  }, [apiRef])
  const icon = (label, text, action, extra = {}) => h('button', {
    type: 'button', className: 'dshm-graph-icon', title: t(label), 'aria-label': t(label), onClick: action, ...extra,
  }, text)
  return h('div', { className: 'dshm-graph-viewport' },
    chrome ? h('div', { className: 'dshm-graph-toolbar' },
      icon('graphZoomOut', '-', () => viewRef.current?.zoom(.8)),
      h('output', { className: 'dshm-graph-scale', 'aria-label': t('graphView') }, Math.round(zoom * 100) + '%'),
      icon('graphZoomIn', '+', () => viewRef.current?.zoom(1.25)),
      icon('graphFit', '⛶', () => viewRef.current?.fit()),
      icon('graphUnpinAll', '⊙', () => viewRef.current?.unpinAll?.()),
      icon('graphRelayout', '↻', () => viewRef.current?.relayout?.()),
      icon('graphOptions', h(GlyphSliders), () => setSettingsOpen(value => !value), { 'aria-expanded': settingsOpen })) : null,
    chrome && settingsOpen ? h('div', { className: 'dshm-graph-options' },
      [['repulsion', 'graphRepulsion', 30, 350, 5], ['distance', 'graphDistance', 40, 220, 5],
        ['center', 'graphCenter', 0, 3, .05]].map(([key, label, min, max, step]) =>
        h('label', { key }, t(label), h('input', { type: 'range', min, max, step, value: options[key],
          'aria-label': t(label), title: t(label),
          onChange: event => setOptions(value => ({ ...value, [key]: Number(event.target.value) })) }))),
      [['labels', 'graphLabels'], ['motion', 'graphMotion']].map(([key, label]) =>
        h('div', { key, style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 } },
          h('span', null, t(label)),
          h(Toggle, { checked: options[key] === true, label: t(label),
            onChange: value => setOptions(current => ({ ...current, [key]: value })) }))),
      h('div', { className: 'dshm-graph-actions' },
        h(Button, { title: t('graphUnpinAll'), onClick: () => viewRef.current?.unpinAll?.() }, t('graphUnpinAll')),
        h(Button, { title: t('graphRelayout'), onClick: () => viewRef.current?.relayout?.() }, t('graphRelayout')))) : null,
    h('canvas', { ref, className: 'dshm-graph-canvas', role: 'img', tabIndex: 0, 'aria-label': t('graphView') }),
    h('div', { ref: tooltipRef, className: 'dshm-graph-tooltip', hidden: true, 'aria-hidden': true }),
    loadError ? h('div', { className: 'dshm-graph-error', role: 'alert' },
      h('button', { className: 'dshm-btn', type: 'button', onClick: () => setAttempt(value => value + 1) }, t('graphLoadError'))) : null)
}

function RelationshipPanel({ call, libraryId, entities, files, t }) {
  const [from, setFrom] = React.useState('')
  const [to, setTo] = React.useState('')
  const [snapshot, setSnapshot] = React.useState(null)
  const [message, setMessage] = React.useState('')
  React.useEffect(() => {
    setFrom(''); setTo(''); setSnapshot(null)
  }, [libraryId])
  React.useEffect(() => {
    if (!message) return undefined
    const timer = setTimeout(() => setMessage(''), 2600)
    return () => clearTimeout(timer)
  }, [message])
  React.useEffect(() => {
    let alive = true
    setSnapshot(null)
    if (from && to && from !== to) void call('getRelationship', { libraryId, fromId: from, toId: to })
      .then(value => { if (alive) setSnapshot(value.relationship || { state: {} }) })
      .catch(error => { if (alive) setMessage(String(error.message || error)) })
    return () => { alive = false }
  }, [call, libraryId, from, to])
  const options = entities.map(entity => h('option', { key: entity.id, value: entity.id }, entity.name))
  return h('details', null, h('summary', null, t('relationState')),
    h('div', { className: 'dshm-graph-tools' },
      h('select', { value: from, title: t('focusMemory'), onChange: event => setFrom(event.target.value) }, h('option', { value: '' }, '—'), options),
      ' → ', h('select', { value: to, title: t('relationTarget'), onChange: event => setTo(event.target.value) }, h('option', { value: '' }, '—'), options)),
    snapshot ? h('form', { key: from + to + (snapshot.revision || 0), onSubmit: async event => {
      event.preventDefault()
      const values = new FormData(event.currentTarget)
      const state = {}
      for (const key of ['familiarity', 'trust', 'warmth']) state[key] = values.get(key) === '' ? null : Number(values.get(key))
      for (const key of ['boundaries', 'callbacks', 'openPromises']) state[key] = String(values.get(key) || '').split('\n').map(value => value.trim()).filter(Boolean)
      try {
        const value = await call('updateRelationship', { libraryId, fromId: from, toId: to, state, evidenceIds: [values.get('evidence')], reason: values.get('reason') })
        setSnapshot(value.relationship); setMessage(t('saved')); notifyMemoryWrite('relation', libraryId)
      } catch (error) { setMessage(String(error.message || error)) }
    } },
      h('div', { className: 'dshm-graph-tools' }, ['familiarity', 'trust', 'warmth'].map(key => h('label', { key }, t(key),
        h('input', { type: 'number', name: key, min: 0, max: 1, step: .05, defaultValue: snapshot.state?.[key] ?? '' })))),
      ['boundaries', 'callbacks', 'openPromises'].map(key => h('label', { key, className: 'dshm-relation-field' }, t(key),
        h('textarea', { name: key, rows: 2, defaultValue: (snapshot.state?.[key] || []).join('\n') }))),
      h('div', { className: 'dshm-graph-tools' },
        h('select', { name: 'evidence', required: true, title: t('relationEvidence'), defaultValue: snapshot.evidenceIds?.[0] || '' },
          h('option', { value: '' }, t('relationEvidence')), files.map(file => h('option', { key: file.id, value: file.id }, file.title || file.id))),
        h('input', { name: 'reason', required: true, minLength: 8, placeholder: t('relationNote'), defaultValue: snapshot.reason || '' }),
        h('button', { type: 'submit', className: 'dshm-btn', style: S.btn }, t('save'))),
      snapshot.history?.length ? h('details', null, h('summary', null, t('relationHistory') + ' (' + snapshot.history.length + ')'),
        snapshot.history.slice(-10).reverse().map((item, index) => h('p', { key: index }, item.validFrom + ' → ' + item.validTo + ' · ' + item.reason))) : null) : null,
    message ? h('p', { role: 'status' }, message) : null)
}

export {
  graphModulePromise,
  loadGraphModule,
  GraphCanvas,
  RelationshipPanel,
}
