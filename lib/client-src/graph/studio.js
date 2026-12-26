import { React } from '../react.js'
import { h } from '../constants.js'
import { libraryOptionLabel } from '../session-scope.js'
import { notifyMemoryWrite } from '../sync.js'
import { useDebouncedValue } from '../ui-primitives.js'
import { GraphCanvas } from './canvas.js'
import { GLOBAL_GRAPH_ID, GraphStudioMinimap, graphRuleOf, graphRuleText } from './shared.js'
import { useGraphManagement } from './management.js'
import { GraphActionsPanel } from './actions-panel.js'
import { buildGraphLegendItems, renderGraphCanvasTools, renderGraphForcePop, renderGraphRail } from './studio-overlays.js'
import { renderGraphBranch, renderGraphInspector } from './studio-inspector.js'
import { renderGraphManager } from './studio-manager.js'

function GraphStudioPanel({ call, libraries, revision, stamp, t, navHidden = false, onToggleNav = null, sessionId = null, initialLibraryId = '' }) {
  const [graphLib, setGraphLib] = React.useState(initialLibraryId)
  // 默认落在有数据的私有库：全局图常常是空的，一进页面就空白会让人以为图坏了。
  const firstPrivate = libraries[0]?.id || ''
  const graphLibrary = graphLib === GLOBAL_GRAPH_ID ? GLOBAL_GRAPH_ID
    : (graphLib && libraries.some(lib => lib.id === graphLib) ? graphLib : (firstPrivate || GLOBAL_GRAPH_ID))
  const showGlobal = graphLibrary === GLOBAL_GRAPH_ID
  const [graph, setGraph] = React.useState({ nodes: [], edges: [] })
  const [focus, setFocus] = React.useState('')
  const [graphBranch, setGraphBranch] = React.useState(null)
  const [graphCursor, setGraphCursor] = React.useState({ key: '', offset: 0 })
  const [graphViewport, setGraphViewport] = React.useState(null)
  const [error, setError] = React.useState('')
  const [view, setView] = React.useState('graph')
  const [query, setQuery] = React.useState('')
  const rawGraphQuery = query.trim().slice(0, 256)
  const graphQuery = useDebouncedValue(rawGraphQuery)
  const queryPending = rawGraphQuery !== graphQuery
  const [domain, setDomain] = React.useState('')
  const graphDomain = domain.normalize('NFKC').trim().toLowerCase()
  const [source, setSource] = React.useState('all')
  const [rulesOff, setRulesOff] = React.useState(() => new Set())
  const [ruleOpen, setRuleOpen] = React.useState(false)
  const [ruleRight, setRuleRight] = React.useState(false)
  const rulePopWrapRef = React.useRef(null)
  const [legendOpen, setLegendOpen] = React.useState(false)
  const [forceOpen, setForceOpen] = React.useState(false)
  const [minimap, setMinimap] = React.useState(false)
  const [grid, setGrid] = React.useState(true)
  const [labels, setLabels] = React.useState(true)
  const [motion, setMotion] = React.useState(true)
  React.useLayoutEffect(() => {
    if (!ruleOpen) return
    const reposition = () => {
      const wrap = rulePopWrapRef.current
      const panel = wrap?.closest?.('.dshm-gs')
      const wrapRect = wrap?.getBoundingClientRect?.()
      const panelRect = panel?.getBoundingClientRect?.()
      if (!wrapRect || !panelRect || !Number.isFinite(window.innerWidth)) return
      const width = Math.min(230, panelRect.width - 16)
      const leftBound = Math.max(8, panelRect.left + 8)
      const rightBound = Math.min(window.innerWidth - 8, panelRect.right - 8)
      const leftFits = wrapRect.left + width <= rightBound
      const rightFits = wrapRect.right - width >= leftBound
      const next = !leftFits && (rightFits || wrapRect.right - leftBound > rightBound - wrapRect.left)
      setRuleRight(current => current === next ? current : next)
    }
    reposition()
    window.addEventListener('resize', reposition)
    return () => window.removeEventListener('resize', reposition)
  }, [ruleOpen])
  const [forces, setForces] = React.useState({ repulsion: 120, distance: 100, center: 0 })
  // 窄屏下检视面板是覆盖层，会挡住画布；默认收起，画布优先。
  const [inspectorOpen, setInspectorOpen] = React.useState(() =>
    typeof window === 'undefined' || typeof window.matchMedia !== 'function'
      ? true : !window.matchMedia('(max-width: 1100px)').matches)
  const [zoom, setZoom] = React.useState(1)
  const [toast, setToast] = React.useState('')
  const [mgrKind, setMgrKind] = React.useState('')
  const [mgrStatus, setMgrStatus] = React.useState('')
  const [mgrSort, setMgrSort] = React.useState('degree')
  const [mgrSelected, setMgrSelected] = React.useState('')
  const [mgrLib, setMgrLib] = React.useState('')
  const [addLib, setAddLib] = React.useState('')
  const [mgrOrphans, setMgrOrphans] = React.useState(false)
  const [mgrFocus, setMgrFocus] = React.useState(null)
  const [branchWidth, setBranchWidth] = React.useState(420)
  // 管理视图的增删节点：新增走 addMemory / createEntity，删除两段确认。
  const [mgrBusy, setMgrBusy] = React.useState(false)
  const [mgrArmed, setMgrArmed] = React.useState('')
  const [mgrDeleteRefused, setMgrDeleteRefused] = React.useState('')
  const [reloadKey, setReloadKey] = React.useState(0)
  const [homeKey, setHomeKey] = React.useState(0)
  const [reviewOpen, setReviewOpen] = React.useState(false)
  const [reviewLib, setReviewLib] = React.useState('')
  const [reviewSummary, setReviewSummary] = React.useState(null)
  const [addOpen, setAddOpen] = React.useState(false)
  const [draft, setDraft] = React.useState({ type: 'memory', title: '', content: '', layer: 'long_term', name: '', kind: 'person' })
  // 编辑已有节点：记忆读 getMemory，实体按 ID 有界读取，保留完整别名。
  // 两者都与新增表单互斥，共用同一套网格样式。
  const [editBusy, setEditBusy] = React.useState(false)
  const [editOpen, setEditOpen] = React.useState(false)
  const [editDraft, setEditDraft] = React.useState(null)
  // 「全部记忆库」合并的是各私有库，新增必须选目标库；没有私有库时落到全局索引，只读。
  const mergedScope = showGlobal && libraries.length > 0
  const reviewLibrary = libraries.some(lib => lib.id === reviewLib) ? reviewLib
    : mergedScope ? firstPrivate : showGlobal ? '' : graphLibrary
  const writable = !showGlobal || mergedScope
  const managementLibrary = mgrLib === 'all' ? 'all' : libraries.some(lib => lib.id === mgrLib) ? mgrLib
    : mergedScope ? 'all' : showGlobal ? '' : graphLibrary
  const addTargetLib = managementLibrary === 'all' ? (libraries.some(lib => lib.id === addLib) ? addLib : firstPrivate) : managementLibrary
  const managementCredentials = id => sessionId && id === (initialLibraryId || firstPrivate) ? { sessionId } : {}
  const managerId = (id, libraryId) => managementLibrary === 'all' ? JSON.stringify([libraryId, id]) : id
  const canvasId = node => mergedScope ? JSON.stringify([node.libraryId, node.rawId || node.id]) : node.rawId || node.id
  const locateManaged = node => {
    if (!node) return
    if (!mergedScope && graphLibrary !== node.libraryId) setGraphLib(node.libraryId)
    navigateGraph(canvasId(node)); setView('graph'); setInspectorOpen(true)
  }
  const apiRef = React.useRef(null)
  const searchRef = React.useRef(null)
  // 缩略图的画笔登记处：主画布 onPaint 直接叫它，空闲期零定时器。
  const minimapPaint = React.useRef(null)
  const beat = `${revision ?? ''}:${stamp ?? ''}`
  const cameraScope = JSON.stringify([graphLibrary, graphDomain, graphBranch, homeKey, sessionId, libraries.map(lib => lib.id)])
  const navigationKey = JSON.stringify([cameraScope, graphQuery])
  const managementScope = JSON.stringify([graphLibrary, managementLibrary, sessionId, graphDomain])
  const managedFocus = mgrFocus?.scope === managementScope ? mgrFocus.id : ''
  const management = useGraphManagement({ call, active: view === 'manage' && !queryPending, libraryId: managementLibrary, libraries,
    sessionId: managementCredentials(managementLibrary).sessionId, domain: graphDomain, query: graphQuery,
    nodeKind: managedFocus ? '' : mgrKind, nodeStatus: managedFocus ? '' : mgrStatus,
    includeOrphans: mgrOrphans, focusId: managedFocus, focusLibraryId: mgrFocus?.libraryId,
    refreshKey: JSON.stringify([beat, reloadKey]), t })
  const managerNodes = management.nodes
  const selectedManagerNode = managerNodes.find(node => node.id === mgrSelected) || null
  const editOwnerKey = JSON.stringify([navigationKey, rawGraphQuery, managementScope, mgrOrphans, managedFocus, mgrSelected, view])
  const addOwner = React.useRef(null)
  const addOwnerKey = JSON.stringify([managementScope, addTargetLib, rawGraphQuery, mgrSelected, view, addOpen])
  if (addOwner.current?.key !== addOwnerKey) {
    if (addOwner.current) addOwner.current.alive = false
    addOwner.current = { key: addOwnerKey, alive: true }
  }
  const creationOwner = addOwner.current
  React.useEffect(() => { creationOwner.alive = true; setMgrBusy(false); return () => { creationOwner.alive = false } }, [addOwnerKey])
  const editRequest = React.useRef(null)
  if (editRequest.current?.key !== editOwnerKey) {
    if (editRequest.current) editRequest.current.alive = false
    editRequest.current = { key: editOwnerKey, alive: true, request: 0 }
  }
  const editOwner = editRequest.current
  const editCurrent = request => editRequest.current === editOwner && editOwner.alive && editOwner.request === request
  React.useEffect(() => {
    editOwner.alive = true
    setMgrBusy(false); setEditBusy(false); setEditOpen(false); setEditDraft(null)
    return () => { editOwner.alive = false; editOwner.request++ }
  }, [editOwnerKey])
  const viewportControl = React.useRef(null)
  const libraryLayout = React.useRef(null)
  if (viewportControl.current?.key !== navigationKey) {
    if (viewportControl.current) { clearTimeout(viewportControl.current.timer); viewportControl.current.alive = false }
    viewportControl.current = { key: navigationKey, epoch: 0, timer: null, signature: '', alive: true }
  }
  if (libraryLayout.current?.key !== cameraScope) libraryLayout.current = { key: cameraScope, transforms: {} }
  const viewportOwner = viewportControl.current
  const viewport = !graphQuery && graphViewport?.key === cameraScope ? graphViewport : null
  const nearViewport = viewport && viewport.zoom >= 1
  const graphKey = JSON.stringify([navigationKey, rawGraphQuery, beat, reloadKey, viewport])
  const graphOffset = graphCursor.key === graphKey ? graphCursor.offset : 0
  const graphRequestKey = JSON.stringify([graphKey, graphOffset])
  const graphRequest = React.useRef(graphRequestKey)
  graphRequest.current = graphRequestKey
  const viewportSource = React.useRef(null)
  viewportSource.current = { key: navigationKey, overview: !rawGraphQuery && !graphQuery && graph.overview === true
    && graph.mode !== 'classic' && graph.fitKey === navigationKey }
  const onGraphViewport = React.useCallback(value => {
    const owner = viewportControl.current, box = value?.bbox
    if (!owner?.alive || owner.key !== navigationKey || !viewportSource.current?.overview
      || viewportSource.current.key !== navigationKey || !(value?.zoom > 0)
      || !box || !['minX', 'minY', 'maxX', 'maxY'].every(name => Number.isFinite(box[name]))
      || box.minX >= box.maxX || box.minY >= box.maxY) return
    const signature = JSON.stringify([value.zoom, box])
    if (signature === owner.signature) return
    owner.signature = signature
    const epoch = ++owner.epoch
    clearTimeout(owner.timer)
    owner.timer = setTimeout(() => {
      if (viewportControl.current !== owner || !owner.alive || owner.epoch !== epoch) return
      setGraphViewport({ key: cameraScope, zoom: value.zoom, bbox: { ...box }, epoch })
    }, 250)
  }, [navigationKey, cameraScope])
  React.useEffect(() => {
    viewportOwner.alive = true
    return () => { viewportOwner.alive = false; clearTimeout(viewportOwner.timer) }
  }, [navigationKey])
  const notify = message => setToast(message)

  // 一切轮询仍走 SettingsPage 的心跳：revision/stamp 变动才重新取数。
  React.useEffect(() => {
    if (queryPending || view !== 'graph') return undefined
    // A heartbeat during the trailing window must not read the previous camera.
    if (viewportOwner.epoch && viewport?.epoch !== viewportOwner.epoch) return undefined
    let alive = true
    const epoch = viewportOwner.epoch
    const current = () => alive && viewportOwner.alive && viewportControl.current === viewportOwner
      && viewportOwner.epoch === epoch && graphRequest.current === graphRequestKey
    const load = async () => {
      try {
        const layout = libraryLayout.current
        const credentials = !mergedScope ? managementCredentials(graphLibrary) : {}
        const argsFor = (libraryId, limit) => {
          const shift = layout.transforms[libraryId]?.shiftX || 0
          return { overview: true, layout: 'classic', ...credentials, ...(libraryId ? { libraryId } : { scope: 'global' }),
            domain: graphDomain || undefined, depth: 2, limit, offset: graphOffset,
            ...(graphQuery ? { query: graphQuery } : viewport ? { zoom: viewport.zoom, bbox: { ...viewport.bbox,
              minX: viewport.bbox.minX - shift, maxX: viewport.bbox.maxX - shift } }
              : graphBranch ? { clusterId: graphBranch.clusterId } : {}) }
        }
        // Assemble the classic graph before painting so fit/zoom always see every node.
        const readLibrary = async (libraryId, limit = 3000) => {
          const nodes = new Map(), edges = new Map(), domains = new Set()
          let offset = graphOffset, metadata = {}, pageLimit = graphQuery || graphBranch || nearViewport ? limit : 3000
          while (current()) {
            const value = await call('getGraph', { ...argsFor(libraryId, pageLimit), offset })
            if (value?.overview && value.mode !== 'classic') return value
            if (metadata.revision !== undefined && metadata.revision !== value?.revision) throw new Error('Graph changed while loading; refresh to retry')
            metadata = value || {}
            for (const node of value?.nodes || []) nodes.set(node.id, node)
            for (const edge of value?.edges || []) edges.set(JSON.stringify([edge.from, edge.to, edge.kind]), edge)
            for (const valueDomain of value?.domains || []) domains.add(valueDomain)
            if (!Number.isInteger(value?.nextOffset)) break
            if (value.nextOffset <= offset) throw new Error('Invalid graph page offset')
            offset = value.nextOffset
            if (value.mode === 'classic') pageLimit = 3000
          }
          return { ...metadata, nextOffset: null, truncated: false, nodes: [...nodes.values()], edges: [...edges.values()], domains: [...domains] }
        }
        const publish = value => {
          if (!current()) return
          if (graphOffset && graph.pageKey === graphKey && graph.revision !== value.revision) {
            setGraphCursor({ key: '', offset: 0 })
            setGraph({ nodes: [], edges: [] })
            return
          }
          setGraph(previous => {
            if (!graphOffset || previous.pageKey !== graphKey) return { ...value, pageKey: graphKey, fitKey: navigationKey, cameraScope, searchActive: !!graphQuery }
            const nodes = new Map([...previous.nodes, ...value.nodes].map(node => [node.id, node]))
            const edges = new Map([...previous.edges, ...value.edges].map(edge => [JSON.stringify([edge.from, edge.to, edge.kind]), edge]))
            return { ...value, pageKey: graphKey, fitKey: navigationKey, cameraScope, searchActive: !!graphQuery, nodes: [...nodes.values()], edges: [...edges.values()] }
          })
        }
        if (showGlobal && libraries.length) {
          const allBooks = !graphQuery && graphBranch ? libraries.filter(lib => lib.id === graphBranch.libraryId) : libraries
          const books = allBooks.filter(lib => {
            const transform = layout.transforms[lib.id], bounds = transform?.bbox
            return !viewport || !bounds || bounds.maxX + transform.shiftX >= viewport.bbox.minX
              && bounds.minX + transform.shiftX <= viewport.bbox.maxX && bounds.maxY >= viewport.bbox.minY && bounds.minY <= viewport.bbox.maxY
          }).slice(0, graphQuery || nearViewport ? 3000 : undefined)
          const limit = graphQuery || nearViewport ? Math.max(1, Math.floor(3000 / Math.max(1, books.length))) : graphBranch && !viewport ? 3000 : 200
          const results = await Promise.allSettled(books.map(lib => readLibrary(lib.id, limit)))
          if (!current()) return
          const nodes = new Map(), edges = new Map(), domains = new Set(), failures = []
          const totals = {}, revisions = [], nextOffsets = []
          let nextLibraryX = 0
          let overview = false, mode = 'clusters'
          for (let i = 0; i < results.length; i++) {
            const result = results[i], lib = books[i]
            if (result.status === 'rejected') { failures.push(lib.name || lib.id); continue }
            overview ||= result.value.overview === true
            mode = result.value.mode || mode
            revisions.push([lib.id, result.value.revision])
            if (Number.isInteger(result.value.nextOffset)) nextOffsets.push(result.value.nextOffset)
            const key = id => JSON.stringify([lib.id, id])
            // Each library has its own world origin; keep their prelaid-out graphs apart.
            const bounds = result.value.bbox
            const placed = result.value.overview && result.value.mode !== 'classic' && bounds && Number.isFinite(bounds.minX) && Number.isFinite(bounds.maxX)
            const shiftX = layout.transforms[lib.id]?.shiftX ?? (placed ? nextLibraryX - bounds.minX : 0)
            layout.transforms[lib.id] = { shiftX, bbox: bounds, totals: result.value.totals, revision: result.value.revision, domains: result.value.domains }
            if (placed) nextLibraryX = Math.max(nextLibraryX, shiftX + bounds.maxX + 200)
            for (const node of result.value.nodes) nodes.set(key(node.id), {
              ...node, id: key(node.id), rawId: node.id, libraryId: lib.id,
              ...(placed && Number.isFinite(node.x) ? { x: node.x + shiftX,
                ...(node.bbox ? { bbox: { ...node.bbox, minX: node.bbox.minX + shiftX, maxX: node.bbox.maxX + shiftX } } : {}) } : {}),
            })
            for (const edge of result.value.edges) {
              const from = key(edge.from), to = key(edge.to)
              edges.set(JSON.stringify([from, to, edge.kind]), { ...edge, from, to, libraryId: lib.id })
            }
            for (const valueDomain of result.value.domains) domains.add(valueDomain)
          }
          for (const lib of allBooks) {
            for (const [name, count] of Object.entries(layout.transforms[lib.id]?.totals || {})) totals[name] = (totals[name] || 0) + count
            for (const valueDomain of layout.transforms[lib.id]?.domains || []) domains.add(valueDomain)
          }
          if (!current()) return
          if (!books.length) { overview = true; mode = graphQuery || nearViewport ? 'detail' : 'clusters' }
          publish({ nodes: [...nodes.values()], edges: [...edges.values()], domains: [...domains].sort(), overview, mode,
            totals: overview ? totals : undefined, revision: JSON.stringify(revisions),
            nextOffset: !nearViewport && nextOffsets.length ? Math.min(...nextOffsets) : null })
          setError(failures.length ? t('gsLoadPartial') + failures.join(', ') : '')
        } else {
          const value = await readLibrary(showGlobal ? null : graphLibrary)
          if (!current()) return
          publish(value && Array.isArray(value.nodes)
            ? { ...value, ...(nearViewport ? { nextOffset: null } : {}), nodes: value.nodes, edges: value.edges || [], domains: value.domains || [] } : { nodes: [], edges: [] })
          setError('')
        }
      } catch (failure) { if (current()) { setGraph({ nodes: [], edges: [] }); setError(String(failure?.message || failure)) } }
    }
    void load()
    return () => { alive = false }
  }, [call, graphKey, graphOffset, queryPending, view])
  // Overview must not be followed by an unbounded side read of every entity.
  const entities = React.useMemo(() => showGlobal ? [] : (graph.nodes || [])
    .filter(node => !['memory', 'global', 'cluster'].includes(node.kind) && !node.missing)
    .map(node => ({ ...node, name: node.title || node.id })), [graph, showGlobal])
  React.useEffect(() => {
    if (!toast) return undefined
    const timer = setTimeout(() => setToast(''), 2200)
    return () => clearTimeout(timer)
  }, [toast])
  // 破坏性操作 = 二次点击，2.5s 未确认自动复原（§7.3）。
  React.useEffect(() => {
    if (!mgrArmed) return undefined
    const timer = setTimeout(() => { setMgrArmed(''); setMgrDeleteRefused('') }, 2500)
    return () => clearTimeout(timer)
  }, [mgrArmed])
  React.useEffect(() => {
    if (typeof document === 'undefined' || !document.addEventListener) return undefined
    const onKey = event => {
      const tag = event.target?.tagName
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return
      if (event.key === '/') { event.preventDefault(); searchRef.current?.focus?.() }
      else if (event.key === 'f' || event.key === 'F') apiRef.current?.fit?.()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  const nodes = graph.nodes || [], edges = graph.edges || []
  const nodeIds = React.useMemo(() => new Set(nodes.map(node => node.id)), [graph])
  const degree = React.useMemo(() => {
    const map = new Map()
    for (const edge of edges) {
      map.set(edge.from, (map.get(edge.from) || 0) + 1)
      map.set(edge.to, (map.get(edge.to) || 0) + 1)
    }
    return map
  }, [graph])
  const rules = React.useMemo(() => [...new Set(edges.map(graphRuleOf).filter(Boolean))].sort(), [graph])
  const disabledRuleCount = rules.filter(rule => rulesOff.has(rule)).length
  const q = query.trim().toLowerCase()
  const visibleEdges = React.useMemo(() => {
    const matched = new Set(q ? nodes.filter(node => String(node.title || node.id).toLowerCase().includes(q))
      .map(node => node.id) : [])
    return edges.filter(edge => {
      if (edge.from === edge.to || !nodeIds.has(edge.from) || !nodeIds.has(edge.to)) return false
      if (source === 'auto' && edge.source !== 'auto') return false
      if (source === 'manual' && edge.source === 'auto') return false
      const rule = graphRuleOf(edge)
      if (rule && rulesOff.has(rule)) return false
      if (q && !graph.searchActive && !matched.has(edge.from) && !matched.has(edge.to)) return false
      return true
    })
  }, [graph, q, source, rulesOff, nodeIds])
  const canvasGraph = React.useMemo(() => ({ ...graph, nodes, edges: visibleEdges }), [graph, visibleEdges])
  // Search membership comes from RPC; the canvas query only highlights loaded nodes.
  const canvasOptions = React.useMemo(() => ({ ...forces, labels, motion, grid, query: q }),
    [forces, labels, motion, grid, q])
  const titles = React.useMemo(() => new Map(nodes.map(node => [node.id, node.title || node.id])), [graph])
  const panelFiles = React.useMemo(() => nodes.map(node => ({ id: node.id, title: node.title || node.id })), [graph])
  const selected = nodes.find(node => node.id === focus) || null
  const navigateGraph = id => {
    const node = nodes.find(item => item.id === id)
    if (node?.kind === 'cluster') {
      setGraphBranch({ libraryId: node.libraryId || (showGlobal ? null : graphLibrary), clusterId: node.clusterId || node.rawId || node.id })
      setFocus(''); setMgrSelected('')
    } else setFocus(id || '')
  }
  const graphTotals = graph.totals || { nodes: nodes.length, edges: edges.length }
  const focusEdges = edges.filter(edge => edge.from === focus || edge.to === focus)
  const autoCount = edges.filter(edge => edge.source === 'auto').length
  const reviewCurrent = reviewSummary?.libraryId === reviewLibrary ? reviewSummary : null
  const pendingCount = reviewCurrent?.pending == null ? t('gsReviewUnchecked')
    : reviewCurrent.capped ? t('gsReviewPartialCount').replace('{n}', String(reviewCurrent.pending))
      : `${reviewCurrent.pending}${reviewCurrent.incomplete ? '?' : ''}`
  const reviewChanged = React.useCallback(() => setReloadKey(value => value + 1), [])
  const manageRows = React.useMemo(() => [...managerNodes].sort((a, b) => mgrSort === 'degree' ? (b.degree || 0) - (a.degree || 0)
    : mgrSort === 'strength' ? (Number(b.strength) || 0) - (Number(a.strength) || 0)
      : String(mgrSort === 'id' ? a.id : a.title || a.id).localeCompare(String(mgrSort === 'id' ? b.id : b.title || b.id))),
  [managerNodes, mgrSort])

  const segBtn = (label, value, current, action) => h('button', {
    type: 'button', 'aria-pressed': String(current === value), onClick: () => action(value),
  }, t(label))
  const toggleRule = rule => setRulesOff(current => {
    const next = new Set(current)
    if (next.has(rule)) next.delete(rule); else next.add(rule)
    return next
  })
  const exportPng = () => {
    if (view !== 'graph') return
    const url = apiRef.current?.exportPng?.()
    if (!url || typeof document === 'undefined') return
    const link = document.createElement('a')
    link.href = url; link.download = 'relationship-graph.png'
    document.body?.appendChild?.(link); link.click?.(); link.remove?.()
    notify(t('gsExport'))
  }
  const fit = () => {
    if (graphBranch) {
      setGraphBranch(null); setGraphCursor({ key: '', offset: 0 }); setFocus(''); setMgrSelected(''); setHomeKey(value => value + 1)
    } else apiRef.current?.fit?.()
  }
  const zoomBy = factor => apiRef.current?.zoom?.(factor)
  // 增删节点：记忆走 addMemory（事实级去重会返回 deduped），实体走 createEntity
  // （RPC 层强制 confirmed 并补提及边）。写入后立即重取图，不等心跳。
  const removeKey = mgrSelected ? JSON.stringify(['remove', managementScope, rawGraphQuery, mgrSelected, management.revision]) : ''
  const removeArmed = Boolean(removeKey) && mgrArmed === removeKey
  const canAdd = writable && Boolean(addTargetLib) && !mgrBusy
    && (draft.type === 'memory' ? Boolean(draft.content.trim()) : Boolean(draft.name.trim()))
  const canSave = Boolean(editDraft) && editDraft.ownerKey === editOwnerKey && !editBusy
    && (editDraft.kind === 'memory' ? Boolean(editDraft.content.trim()) : Boolean(editDraft.name.trim()))
  // updateMemory 只支持 short_term→long_term 升级与 must_remember 降级；
  // 提升到 must_remember 必须走带 pin 理由的写入口，这里不提供。
  const editLayers = !editDraft || editDraft.kind !== 'memory' ? []
    : editDraft.layer === 'must_remember' ? ['must_remember', 'long_term']
      : editDraft.layer === 'short_term' ? ['short_term', 'long_term'] : ['long_term']
  const addNode = async () => {
    if (!canAdd) return
    const owner = creationOwner, libraryId = addTargetLib, scope = managementScope
    const current = () => owner.alive && addOwner.current === owner
    setMgrBusy(true)
    try {
      if (draft.type === 'entity') {
        const name = draft.name.trim()
        const entity = await call('createEntity', { libraryId, ...managementCredentials(libraryId), name, kind: draft.kind })
        notifyMemoryWrite('relation', libraryId)
        if (!current()) return
        setMgrOrphans(true)
        setMgrFocus(entity?.id ? { scope, id: entity.id, libraryId } : null)
        setMgrSelected(entity?.id ? managerId(entity.id, libraryId) : '')
        setDraft(value => ({ ...value, name: '' }))
        notify(t('gsNodeCreated').replace('{name}', name))
      } else {
        const payload = { libraryId, ...managementCredentials(libraryId), content: draft.content.trim(), title: draft.title.trim() || undefined, layer: draft.layer }
        if (draft.layer === 'must_remember') { payload.pinReason = 'user_explicit_note'; payload.pinSource = 'user_explicit' }
        const created = await call('addMemory', payload)
        if (!current()) { if (!created?.deduped) notifyMemoryWrite('memory', libraryId); return }
        if (created?.deduped === true) {
          notify(t('dedupedNotice').replace('{id}', created.existingId || '?'))
          return
        }
        notifyMemoryWrite('memory', libraryId)
        setMgrFocus(created?.id ? { scope, id: created.id, libraryId } : null)
        setMgrSelected(created?.id ? managerId(created.id, libraryId) : '')
        setDraft(value => ({ ...value, title: '', content: '' }))
        notify(t('memorySaved'))
      }
      setAddOpen(false)
      setReloadKey(value => value + 1)
    } catch (failure) { if (current()) notify(String(failure?.message || failure)) } finally { if (current()) setMgrBusy(false) }
  }
  const removeSelected = async () => {
    const node = selectedManagerNode
    const libraryId = node?.libraryId
    if (!node || node.kind === 'cluster' || !libraryId || !writable || mgrBusy) return
    if (mgrArmed !== removeKey) { setMgrArmed(removeKey); return }
    const request = ++editOwner.request
    const credentials = managementCredentials(libraryId)
    setMgrBusy(true)
    try {
      if (node.kind === 'memory') {
        // 永久删除只接受已归档条目：先归档再删；两段确认已由按钮承担。
        await call('archiveMemory', { libraryId, ...credentials, id: node.rawId || node.id })
        // The archive is already committed even if the following delete is denied.
        notifyMemoryWrite('memory', libraryId)
        if (viewportControl.current === viewportOwner && viewportOwner.alive) setReloadKey(value => value + 1)
        await call('deleteMemory', { libraryId, ...credentials, id: node.rawId || node.id, confirmed: true })
        notifyMemoryWrite('memory', libraryId)
      } else {
        await call('deleteEntity', { libraryId, ...credentials, entityId: node.rawId || node.id, force: mgrDeleteRefused === node.id })
        notifyMemoryWrite('relation', libraryId)
      }
      if (!editCurrent(request)) return
      notify(t(node.kind === 'memory' ? 'memoryDeleted' : 'gsNodeDeleted'))
      setMgrArmed(''); setMgrDeleteRefused(''); setMgrSelected(''); setMgrFocus(null)
      setEditOpen(false); setEditDraft(null)
      if (focus === node.id) setFocus('')
      setReloadKey(value => value + 1)
    } catch (failure) {
      if (!editCurrent(request)) return
      const message = String(failure?.message || failure)
      // 实体仍被引用：保留 armed，再点一次升级为 force（连同引用一起删）。
      if (/referenced|引用/.test(message)) setMgrDeleteRefused(node.id)
      notify(message)
    } finally { if (editCurrent(request)) setMgrBusy(false) }
  }
  // 编辑已有节点：先读完整数据再开表单，避免拿节点摘要当正文保存。
  const cancelEdit = () => {
    editOwner.request++
    setEditBusy(false); setEditOpen(false); setEditDraft(null)
  }
  const editNode = async () => {
    const node = selectedManagerNode
    const libraryId = node?.libraryId
    if (!node || node.kind === 'cluster' || !libraryId || !writable || editBusy) return
    const request = ++editOwner.request
    setEditBusy(true)
    try {
      if (node.kind === 'memory') {
        const loaded = await call('getMemory', { libraryId, ...managementCredentials(libraryId), id: node.rawId || node.id })
        if (!editCurrent(request)) return
        const entry = loaded?.entry || {}
        setEditDraft({ id: node.rawId || node.id, kind: 'memory', libraryId, ownerKey: editOwnerKey,
          title: entry.title || '', content: entry.content || '', layer: entry.layer || 'long_term' })
      } else {
        const list = await call('listEntities', { libraryId, ...managementCredentials(libraryId), entityId: node.rawId || node.id })
        if (!editCurrent(request)) return
        if (list?.items?.length !== 1 || list.items[0].id !== (node.rawId || node.id)
          || list.items[0].aliases !== undefined && !Array.isArray(list.items[0].aliases)) throw new Error(t('gsManagerUnavailable'))
        const found = list.items[0]
        setEditDraft({ id: node.rawId || node.id, kind: 'entity', libraryId, ownerKey: editOwnerKey,
          name: found.name || node.title || '', aliases: (found.aliases || []).join(', ') })
      }
      setAddOpen(false)
      setEditOpen(true)
    } catch (failure) { if (editCurrent(request)) notify(String(failure?.message || failure)) }
    finally { if (editCurrent(request)) setEditBusy(false) }
  }
  const saveEdit = async () => {
    if (!canSave) return
    const request = ++editOwner.request
    setEditBusy(true)
    try {
      if (editDraft.kind === 'memory') {
        const patch = { content: editDraft.content, layer: editDraft.layer, title: String(editDraft.title ?? '') }
        await call('updateMemory', { libraryId: editDraft.libraryId, ...managementCredentials(editDraft.libraryId), id: editDraft.id, patch })
        notifyMemoryWrite('memory', editDraft.libraryId)
      } else {
        // renameEntity 的 aliases 是整体替换：必须带上当前列表，否则会被清空。
        const aliases = String(editDraft.aliases || '').split(',').map(value => value.trim()).filter(Boolean)
        await call('renameEntity', { libraryId: editDraft.libraryId, ...managementCredentials(editDraft.libraryId), entityId: editDraft.id,
          name: editDraft.name.trim(), aliases })
        notifyMemoryWrite('relation', editDraft.libraryId)
      }
      if (!editCurrent(request)) return
      notify(t('saved'))
      setEditOpen(false); setEditDraft(null)
      setReloadKey(value => value + 1)
    } catch (failure) { if (editCurrent(request)) notify(String(failure?.message || failure)) }
    finally { if (editCurrent(request)) setEditBusy(false) }
  }

  const topbar = h('header', { className: 'dshm-gs-topbar' },
    h('div', { className: 'dshm-gs-brand' },
      h('div', { className: 'dshm-gs-mark', 'aria-hidden': 'true' }, 'M'),
      h('div', { className: 'dshm-gs-brand-txt' },
        h('strong', null, t('pageGraph')), h('small', null, 'GRAPH STUDIO'))),
    h('div', { className: 'dshm-gs-divider' }),
    h('div', { className: 'dshm-gs-seg', role: 'group', 'aria-label': t('pageGraph') },
      segBtn('graphView', 'graph', view, setView), segBtn('gsManage', 'manage', view, setView),
      segBtn('gsReviewWorkspace', 'review', view, setView)),
    view === 'graph' ? h('select', {
      className: 'dshm-gs-field is-graph-control', value: graphLibrary,
      title: showGlobal ? t('gsAllLibraries') : (libraries.find(lib => lib.id === graphLibrary)?.scopeKey || t('currentLibrary')),
      'aria-label': t('currentLibrary'), onChange: event => {
        setGraphLib(event.target.value); setGraphBranch(null); setFocus(''); setMgrSelected(''); setGraph({ nodes: [], edges: [] })
      },
    },
    h('option', { value: GLOBAL_GRAPH_ID }, t('gsAllLibraries')),
    libraries.map(lib => h('option', { key: lib.id, value: lib.id }, libraryOptionLabel(lib, libraries)))) : null,
    h('label', { className: 'dshm-gs-domain', title: t('gsDomainHint') },
      h('input', { className: 'dshm-gs-field', type: 'search', value: domain, list: 'dshm-graph-domains',
        placeholder: t('gsDomainAll'), 'aria-label': t('gsDomain'),
        onChange: event => {
          const next = event.target.value
          setDomain(next)
          if (next.normalize('NFKC').trim().toLowerCase() !== graphDomain) {
            setGraphBranch(null); setFocus(''); setMgrSelected(''); setGraph({ nodes: [], edges: [] })
          }
        } }),
      h('datalist', { id: 'dshm-graph-domains' },
        [...new Set(['rp', 'coding', 'general', 'mixed', ...(graph.domains || [])])].sort()
          .map(value => h('option', { key: value, value })))),
    h('label', { className: 'dshm-gs-search' },
      h('span', { className: 'dshm-gs-search-icon', 'aria-hidden': 'true' }, '⌕'),
      h('input', { ref: searchRef, className: 'dshm-gs-field', type: 'search', value: query,
        placeholder: t('gsSearch'), 'aria-label': t('gsSearch'), maxLength: 256,
        onChange: event => { setMgrFocus(null); setQuery(event.target.value) } })),
    h('div', { className: 'dshm-gs-seg is-graph-control', role: 'group', 'aria-label': t('gsRules') },
      segBtn('edgeFilterAll', 'all', source, setSource),
      segBtn('edgeFilterAuto', 'auto', source, setSource),
      segBtn('edgeFilterManual', 'manual', source, setSource)),
    h('div', { className: 'dshm-gs-popwrap', ref: rulePopWrapRef },
      h('button', { type: 'button', className: 'dshm-gs-btn', title: t('gsRules'), 'aria-label': t('gsRules'),
        'aria-expanded': String(ruleOpen), onClick: () => setRuleOpen(value => !value) },
      t('gsRules'), h('span', { className: 'dshm-gs-count' }, `${rules.length - disabledRuleCount}/${rules.length}`)),
      ruleOpen ? h('div', { className: 'dshm-gs-pop is-open' + (ruleRight ? ' is-right' : '') }, h('h4', null, t('gsRules')),
        rules.length ? rules.map(rule => h('label', { key: rule },
          h('input', { type: 'checkbox', checked: !rulesOff.has(rule), onChange: () => toggleRule(rule) }), graphRuleText(rule, t)))
          : h('p', { className: 'dshm-gs-pop-empty' }, t('gsNoRules'))) : null),
    h('div', { className: 'dshm-gs-spacer' }),
    reviewLibrary ? h('button', { type: 'button', className: 'dshm-gs-btn is-graph-control', title: t('gsReviewScope'),
      'aria-label': t('gsReview'), 'aria-expanded': String(reviewOpen), onClick: () => {
        setReviewOpen(true); setView('review')
      } }, t('gsReview'), h('span', { className: 'dshm-gs-count' }, pendingCount)) : null,
    h('span', { className: 'dshm-gs-themechip', 'aria-pressed': 'true' },
      h('i', { className: 'dshm-gs-dot' }), t('gsLocalData')),
    h('button', { type: 'button', className: 'dshm-gs-btn is-graph-control', title: t('gsExport'), onClick: exportPng }, t('gsExport')),
    h('button', { type: 'button', className: 'dshm-gs-btn dshm-gs-icon', title: t('gsCollapse'),
      'aria-label': t('gsCollapse'), onClick: () => setInspectorOpen(value => !value) }, '⇥'))

  // 力参数弹层贴在 rail 的「图谱设置」按钮正右边，而不是画布右下角。
  const forcePop = renderGraphForcePop({ t, forces, setForces, labels, setLabels, motion, setMotion, notify })
  const rail = renderGraphRail({ t, zoomBy, fit, labels, setLabels, grid, setGrid, minimap, setMinimap,
    apiRef, notify, forceOpen, setForceOpen, forcePop, focus })
  const legendItems = buildGraphLegendItems(t)
  const canvasTools = renderGraphCanvasTools({ t, zoom, zoomBy, fit, legendOpen, setLegendOpen, legendItems })

  const stage = h('main', { className: 'dshm-gs-stage' },
    h(GraphCanvas, { graph: canvasGraph, focus, onFocus: navigateGraph, t, chrome: false,
      options: canvasOptions, apiRef, onZoom: setZoom, onViewport: onGraphViewport, onPaint: () => minimapPaint.current?.() }),
    canvasTools,
    minimap ? h(GraphStudioMinimap, { active: true, t, notifyRef: minimapPaint }) : null,
    h('div', { className: `dshm-gs-toast${toast ? ' show' : ''}`, role: 'status' }, toast),
    error ? h('div', { className: 'dshm-gs-toast show', role: 'alert' }, error) : null)

  const inspector = renderGraphInspector({ t, selected, degree, focusEdges, focus, titles, libraries, graphLibrary,
    showGlobal, call, entities, panelFiles, graphTotals, visibleEdges, autoCount, pendingCount, setFocus })

  // 管理视图的「连接分支」侧栏：可拖动分隔条调宽度，复刻 HTML 的 br-resizer。
  const startBranchResize = event => {
    event.preventDefault?.()
    const startX = event.clientX || 0, startWidth = branchWidth
    const onMove = moveEvent => setBranchWidth(Math.max(240, Math.min(620, startWidth + startX - (moveEvent.clientX || 0))))
    const onUp = () => {
      window.removeEventListener?.('pointermove', onMove)
      window.removeEventListener?.('pointerup', onUp)
    }
    window.addEventListener?.('pointermove', onMove)
    window.addEventListener?.('pointerup', onUp)
  }
  const branchId = mgrSelected || focus
  const branchNodes = view === 'manage' ? managerNodes : nodes
  const branchEdges = view === 'manage' ? management.edges : edges
  const branchPanel = renderGraphBranch({ t, branchNodes, branchEdges, branchId, view, titles, degree,
    locateManaged, setFocus, setView, setInspectorOpen })

  const manager = renderGraphManager({ t, libraries, managementLibrary, setMgrLib, setMgrSelected, setMgrFocus,
    setMgrArmed, cancelEdit, mgrOrphans, setMgrOrphans, mgrKind, setMgrKind, mgrStatus, setMgrStatus, mgrSort,
    setMgrSort, writable, removeArmed, selectedManagerNode, mgrBusy, management, removeSelected, mgrDeleteRefused,
    mgrSelected, editBusy, editNode, addOpen, setAddOpen, addTargetLib, setAddLib, draft, setDraft, canAdd, addNode,
    editOpen, editDraft, editOwnerKey, editLayers, setEditDraft, canSave, saveEdit, branchWidth, startBranchResize,
    branchPanel, managedFocus, mgrFocus, manageRows, locateManaged, setView })

  const reviewPage = h('section', { className: 'dshm-gs-review-page', 'aria-label': t('gsReviewWorkspace') },
    reviewLibrary ? h(GraphActionsPanel, {
      key: reviewLibrary, call, libraryId: reviewLibrary, sessionId: managementCredentials(reviewLibrary).sessionId,
      nodes: managerNodes, edges: focusEdges, selected: selectedManagerNode, refreshKey: beat,
      t, workspace: true, open: view === 'review', onSummary: setReviewSummary, onChanged: reviewChanged,
      libraryControl: h('label', { className: 'dshm-gs-action-fields' }, t('gsReviewLibrary'),
        h('select', { className: 'dshm-gs-field', value: reviewLibrary, 'aria-label': t('gsReviewLibrary'),
          onChange: event => setReviewLib(event.target.value) }, libraries.map(lib => h('option', { key: lib.id, value: lib.id }, libraryOptionLabel(lib, libraries)))))
    }) : h('p', null, t('anchorNoCandidates')))
  const status = view === 'review' ? h('footer', { className: 'dshm-gs-status' },
    h('span', null, libraryOptionLabel(libraries.find(lib => lib.id === reviewLibrary) || { id: reviewLibrary }, libraries)),
    h('span', null, t('gsReviewPending'), ' ', h('b', null, String(pendingCount))))
    : view === 'manage' ? h('footer', { className: 'dshm-gs-status' },
      h('span', null, managementLibrary === 'all' ? t('gsAllLibraries')
        : managementLibrary ? libraryOptionLabel(libraries.find(lib => lib.id === managementLibrary) || { id: managementLibrary }, libraries)
          : t('gsManagerChoose')),
      h('span', { className: 'dshm-gs-count' }, t('gsManagerPage').replace('{n}', String(managerNodes.length))
        .replace('{total}', String(management.total ?? '—'))))
    : h('footer', { className: 'dshm-gs-status' },
      graph.overview ? h('span', null, t(graph.mode === 'clusters' ? 'gsClusters' : 'memoryLoaded'), ' ', String(nodes.length)) : null,
      Number.isInteger(graph.nextOffset) ? h('button', { type: 'button', className: 'dshm-gs-btn', title: t('browseLoadMore'),
        onClick: () => setGraphCursor({ key: graphKey, offset: graph.nextOffset }) }, t('browseLoadMore')) : null,
      h('span', { className: 'dshm-gs-live' }, h('i'), t('gsLocalData')),
      h('span', { className: 'dshm-gs-status-sep' }),
      h('span', null, t('gsNodes'), ' ', h('b', null, String(graphTotals.nodes))),
      h('span', null, t('gsEdges'), ' ', h('b', null, String(graphTotals.edges))),
      h('span', null, t('gsVisible'), ' ', h('b', null, String(visibleEdges.length))),
      h('span', null, t('gsAutoEdges'), ' ', h('b', null, String(autoCount))),
      h('span', null, t('gsPending'), ' ', h('b', null, String(pendingCount))),
      h('span', { className: 'dshm-gs-status-right' }, t('gsRender'), ' ', h('b', null, '—'),
        ' · ', t('graphPinHint')))

  return h('div', { className: `dshm-gs${inspectorOpen ? '' : ' is-collapsed'}${view === 'manage' ? ' is-manage' : ''}${view === 'review' ? ' is-review' : ''}${minimap ? ' show-minimap' : ''}` },
    topbar, rail, stage, inspector, manager, reviewPage, status)
}

export {
  GraphStudioPanel,
}
