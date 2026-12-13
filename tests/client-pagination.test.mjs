import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { buildGraphOverview, selectGraphOverview } from '../lib/graph-overview.js'

const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const tick = () => new Promise(resolve => setTimeout(resolve, 0))
const defer = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const rows = (start, count, prefix = 'm') => Array.from({ length: count }, (_, i) => ({ id: prefix + (start + i), libraryId: 'lib-a', status: 'active', layer: 'long_term' }))
const managementGraph = (nodes, args, revision = 'r1') => selectGraphOverview(buildGraphOverview({ nodes, edges: [] }, { revision }), args)
const action = (tree, label) => pick(tree, node => node.type === 'button' && (node.props['aria-label'] === label || node.props.children === label))[0]
const managerRows = tree => pick(tree, node => node.props?.className?.startsWith('dshm-gs-mgr-row'))
const pick = (tree, predicate) => {
  const found = []
  const visit = node => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(visit); return }
    if (predicate(node)) found.push(node)
    visit(node.props?.children)
  }
  visit(tree)
  return found
}

// Real client closures, with persistent refs, dependency-aware effects and cleanup.
function client() {
  let active, internals
  const slot = initial => {
    const owner = active, index = owner.cursor++
    if (!owner.hooks[index]) owner.hooks[index] = { value: typeof initial === 'function' ? initial() : initial }
    return [owner.hooks[index], owner]
  }
  const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]))
  const React = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.length === 1 ? children[0] : children } }),
    Fragment: Symbol('Fragment'), memo: value => value,
    useState(initial) {
      const [state, owner] = slot(initial)
      return [state.value, value => { state.value = typeof value === 'function' ? value(state.value) : value; owner.dirty = true }]
    },
    useRef(value) { return slot(() => ({ current: value }))[0].value },
    useMemo(fn, deps) { const [state] = slot(null); if (!same(state.deps, deps)) { state.value = fn(); state.deps = deps } return state.value },
    useCallback(fn, deps) { return React.useMemo(() => fn, deps) },
    useEffect(fn, deps) { const [state, owner] = slot(null); if (!same(state.deps, deps)) owner.pending.push(() => { state.cleanup?.(); state.deps = deps; state.cleanup = fn() }) },
    useLayoutEffect(fn, deps) { React.useEffect(fn, deps) },
    useSyncExternalStore(_subscribe, get) { return get() },
  }
  const observers = []
  class Observer {
    constructor(callback, options) { Object.assign(this, { callback, options, disconnected: false }); observers.push(this) }
    observe(node) { this.node = node }
    disconnect() { this.disconnected = true }
  }
  const context = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, URLSearchParams, URL,
    IntersectionObserver: Observer,
    document: { querySelector: () => null, addEventListener() {}, removeEventListener() {}, body: { style: {} } },
    window: { addEventListener() {}, removeEventListener() {}, location: { hash: '', search: '' },
      __ModuleLoader__: { load: ({ factory }) => { internals = factory(name => { if (name === 'react') return React; throw new Error(name) }).__test } } },
  }
  vm.runInNewContext(source.replace('return module.exports', 'exports.__test = { useMemoryPages, useDebouncedValue, MemoryPageMore, MemoryWallPanel, MemoryAttachments, EntityMergeReviewPanel, LexiconPanel, GraphStudioPanel, GraphCanvas, GraphActionsPanel, SessionActionsPanel, PipIndexesInput, BrowserMemoryCard }; return module.exports'), context)
  const render = (component, initialProps) => {
    const owner = { hooks: [], pending: [], dirty: false, cursor: 0, props: initialProps, value: null }
    owner.draw = (props = owner.props) => {
      owner.props = props; owner.cursor = 0; owner.pending = []; owner.dirty = false
      active = owner
      owner.value = component(props)
      for (const node of pick(owner.value, node => node.props?.ref)) node.props.ref.current = node.props.ref.current || { scrollTop: 450 }
      return owner.value
    }
    owner.flush = async () => {
      for (let i = 0; i < 5; i++) {
        owner.draw()
        for (const effect of owner.pending) effect()
        await tick()
        if (!owner.dirty) break
      }
      return owner.draw()
    }
    owner.close = () => { for (const hook of owner.hooks) hook?.cleanup?.() }
    owner.draw()
    return owner
  }
  return { ...internals, render, observers, context }
}

test('the unified graph inherits a browser entry library before its first read', async () => {
  const ui = client(), calls = []
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, libraries: [{ id: 'lib-a' }, { id: 'lib-b' }], initialLibraryId: 'lib-b',
    call: async (method, args) => { calls.push({ method, args }); return { nodes: [], edges: [], overview: true, mode: 'clusters', total: { nodes: 0, edges: 0 } } } })
  const tree = await panel.flush()
  assert.equal(pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'currentLibrary')[0].props.value, 'lib-b')
  assert.equal(calls.filter(row => row.method === 'getGraph').length, 1)
  assert.ok(calls.filter(row => row.method === 'getGraph').every(row => row.args.libraryId === 'lib-b' && row.args.overview === true))
  assert.ok(!calls.some(row => ['listEntities', 'suggestEntityMerges', 'getAnchorCandidates'].includes(row.method)))
  panel.close()
})

test('entity review panel shows pending pair evidence, marks inexact totals and scopes reads by library', async () => {
  const ui = client(), calls = []
  const candidate = {
    id: 'review-1', status: 'pending', sourceId: 'sibling-a', targetId: 'sibling-b',
    sourceName: '林澄', targetName: '林澈', sourceType: 'person', targetType: 'person',
    reason: 'edit-distance', reasonDetail: '名字接近，但关系与身份仍需核对', reviewToken: 'a'.repeat(64),
    sourceEvidence: [{ id: 'ma', title: '合租的哥哥', summary: '林澄是林澈的哥哥。' }],
    targetEvidence: [{ id: 'mb', title: '妹妹的生日', summary: '林澈提到自己的妹妹。' }],
  }
  const panel = ui.render(ui.EntityMergeReviewPanel, { libraries: [{ id: 'lib-a', name: 'RP' }], t: key => key,
    call: async (method, args) => {
      calls.push({ method, args })
      return { items: [candidate], total: 3, totalExact: false, nextCursor: 'next-page' }
    } })
  let tree = await panel.flush()
  assert.deepEqual(calls.map(row => row.method), ['listEntityMergeReviews'])
  assert.equal(calls[0].args.libraryId, 'lib-a')
  assert.equal(calls[0].args.limit, 20)
  assert.ok(pick(tree, node => node.props?.children === 'entityReviewCountApprox').length)
  assert.ok(!pick(tree, node => node.props?.children === 'entityReviewCountExact').length)
  for (const text of ['林澄', '林澈', 'person', '名字接近，但关系与身份仍需核对', '林澄是林澈的哥哥。', '林澈提到自己的妹妹。']) {
    assert.ok(JSON.stringify(tree).includes(text), `missing candidate detail: ${text}`)
  }
  assert.equal(pick(tree, node => node.type?.name === 'Button' && node.props.children === 'entityMergeAction').length, 1)
  assert.equal(pick(tree, node => node.type?.name === 'Button' && node.props.children === 'entityReviewExclude').length, 1)
  assert.equal(calls.some(row => ['mergeEntities', 'setEntityMergeRejection'].includes(row.method)), false, 'rendering a candidate never writes')
  panel.close()
})

test('entity review panel suppresses AI-resolved candidates and refuses writes without a review token', async () => {
  const ui = client(), calls = []
  const pending = { id: 'pending', sourceId: 's', targetId: 't', sourceName: 'A', targetName: 'B', status: 'pending' }
  const resolved = { id: 'resolved', sourceId: 'x', targetId: 'y', sourceName: 'X', targetName: 'Y', status: 'merged', pending: false }
  const panel = ui.render(ui.EntityMergeReviewPanel, { libraries: [{ id: 'lib-a' }], t: key => key,
    call: async (method, args) => {
      calls.push({ method, args })
      return { items: [pending, resolved], total: 1, totalExact: true }
    } })
  let tree = await panel.flush()
  assert.ok(JSON.stringify(tree).includes('entityReviewModel'))
  assert.ok(!JSON.stringify(tree).includes('resolved'), 'AI-resolved entries are not shown to the user')
  const buttons = []
  const visit = node => {
    if (!node) return
    if (Array.isArray(node)) { node.forEach(visit); return }
    if (typeof node !== 'object') return
    if (typeof node.type === 'function') { visit(node.type(node.props)); return }
    if (node.type === 'button') buttons.push(node)
    visit(node.props?.children)
  }
  visit(tree)
  assert.equal(buttons.filter(node => node.props.children === 'entityMergeAction').length, 1)
  assert.equal(buttons.filter(node => node.props.children === 'entityReviewExclude').length, 1)
  assert.ok(buttons.filter(node => ['entityMergeAction', 'entityReviewExclude'].includes(node.props.children))
    .every(node => node.props.disabled), 'missing review tokens disable both destructive decisions')
  assert.ok(!calls.some(row => ['mergeEntities', 'setEntityMergeRejection'].includes(row.method)))
  panel.close()
})

test('entity merge and exclusion require matching second clicks and send the review token', async () => {
  const ui = client(), calls = []
  const candidate = { source: { id: 'source', name: 'Mira', type: 'person', evidence: ['called Mira the older sister'] },
    target: { id: 'target', name: 'Mira Chen', type: 'person', evidence: ['Mira Chen is the younger sister'] },
    reason: 'containment', reviewToken: 'b'.repeat(64) }
  const panel = ui.render(ui.EntityMergeReviewPanel, { libraries: [{ id: 'lib-rp' }], t: key => key,
    call: async (method, args) => {
      calls.push({ method, args })
      if (method === 'listEntityMergeReviews') return { items: [candidate], total: 1, totalExact: true }
      if (method === 'setEntityMergeRejection') return { ok: true, rejected: true }
      return { remappedLinks: 2 }
    } })
  let tree = await panel.flush()
  const button = (label) => {
    let found
    const visit = node => {
      if (!node || found) return
      if (Array.isArray(node)) { node.forEach(visit); return }
      if (typeof node !== 'object') return
      if (typeof node.type === 'function') { visit(node.type(node.props)); return }
      if (node.type === 'button' && node.props.children === label) found = node
      visit(node.props?.children)
    }
    visit(tree)
    return found
  }
  button('entityMergeAction').props.onClick()
  tree = await panel.flush()
  assert.equal(calls.filter(row => row.method === 'mergeEntities').length, 0)
  pick(tree, node => node.type?.name === 'Button' && node.props.children === 'entityMergeConfirm')[0].props.onClick()
  tree = await panel.flush()
  const merge = calls.find(row => row.method === 'mergeEntities')
  assert.equal(merge.args.libraryId, 'lib-rp')
  assert.equal(merge.args.targetId, 'target')
  assert.deepEqual(Array.from(merge.args.sourceIds), ['source'])
  assert.equal(merge.args.reviewToken, candidate.reviewToken)

  button('entityReviewExclude').props.onClick()
  tree = await panel.flush()
  assert.equal(calls.filter(row => row.method === 'setEntityMergeRejection').length, 0)
  pick(tree, node => node.type?.name === 'Button' && node.props.children === 'entityReviewExcludeConfirm')[0].props.onClick()
  await panel.flush()
  const exclusion = calls.find(row => row.method === 'setEntityMergeRejection')
  assert.equal(exclusion.args.libraryId, 'lib-rp')
  assert.equal(exclusion.args.sourceId, 'source')
  assert.equal(exclusion.args.targetId, 'target')
  assert.equal(exclusion.args.reviewToken, candidate.reviewToken)
  assert.equal(exclusion.args.rejected, true)
  assert.equal(exclusion.args.confirmed, true)
  panel.close()
})

test('wall and library fetch one first page and only continue at a real bottom intersection', async () => {
  for (const [method, rowsKey, firstLimit, nextLimit] of [['browseWall', 'items', 100, 300], ['browseLibrary', 'files', 60, 120]]) {
    const ui = client(), calls = []
    const pager = ui.render(ui.useMemoryPages, { method, rowsKey, firstLimit, nextLimit, payload: { libraryId: 'lib-a' },
      call: async (_method, args) => { calls.push(args); return { [rowsKey]: rows(args.offset, Math.min(args.limit, 500 - args.offset)), total: 500, snapshotRevision: 'r1' } } })
    let value = await pager.flush()
    assert.equal(calls.length, 1, method + ' must not drain the library in the background')
    assert.equal(calls[0].limit, firstLimit)
    assert.equal(value.data[rowsKey].length, firstLimit)
    const first = value.data[rowsKey][0]
    const more = ui.render(ui.MemoryPageMore, { pager: value, loaded: firstLimit, t: key => key })
    await more.flush()
    assert.equal(more.value.props.key, JSON.stringify([value.pageKey, 0, firstLimit]), 'the sentinel must not become a moving browser scroll anchor')
    const observer = ui.observers.at(-1), node = observer.node
    assert.equal(observer.options.rootMargin, '0px')
    observer.callback([{ isIntersecting: false }])
    await tick()
    assert.equal(calls.length, 1)
    observer.callback([{ isIntersecting: true }]); observer.callback([{ isIntersecting: true }])
    value = await pager.flush()
    assert.equal(calls.length, 2, 'overlapping intersections share one in-flight request')
    assert.equal(calls[1].offset, firstLimit)
    assert.equal(calls[1].limit, nextLimit)
    assert.equal(calls[1].snapshotRevision, 'r1')
    assert.equal(value.data[rowsKey][0], first, 'appending preserves existing card objects and keys')
    assert.equal(node.scrollTop, 450, 'appending never changes the scroll container')
    assert.equal(more.draw({ pager: value, loaded: value.data[rowsKey].length, t: key => key }).props.key,
      JSON.stringify([value.pageKey, 0, firstLimit + nextLimit]))
    observer.callback([{ isIntersecting: true }])
    await tick()
    assert.equal(calls.length, 2, 'queued notifications from the previous sentinel cannot drain another page')
    more.close(); pager.close()
    assert.equal(observer.disconnected, true)
  }
})

test('pagination has no 40-page or 12000-row cap', async () => {
  const ui = client(), calls = [], total = 12361
  const pager = ui.render(ui.useMemoryPages, { method: 'browseWall', rowsKey: 'items', payload: {},
    call: async (_method, args) => { calls.push(args); return { items: rows(args.offset, Math.min(args.limit, total - args.offset)), total, snapshotRevision: 'stable' } } })
  let value = await pager.flush()
  while (value.hasMore) { await value.more(); value = pager.draw() }
  assert.equal(value.data.items.length, total)
  assert.equal(new Set(value.data.items.map(row => row.id)).size, total)
  assert.ok(calls.length > 40)
  assert.equal(calls.at(-1).snapshotRevision, 'stable')
  pager.close()
})

test('a restarted snapshot requires a fresh bottom entry instead of following browser scroll anchoring', async () => {
  const ui = client()
  let reads = 0
  const panel = ui.render(ui.MemoryPageMore, { pager: { pageKey: 'same', generation: 1, hasMore: true,
    loading: false, data: { total: 100 }, more: () => { reads++ } }, loaded: 60, t: key => key })
  await panel.flush()
  const observer = ui.observers.at(-1)
  observer.callback([{ isIntersecting: true }])
  assert.equal(reads, 0, 'a layout-clamped scroll position is not another user continuation')
  observer.callback([{ isIntersecting: false }]); observer.callback([{ isIntersecting: true }])
  assert.equal(reads, 1)
  panel.close()
})

test('MEMORY_CHANGED discards every old row before restarting and bounds restarts across pages', async () => {
  for (const failure of [() => Object.assign(new Error('changed'), { code: 'MEMORY_CHANGED' }), () => new Error('rpc: MEMORY_CHANGED: changed')]) {
    const ui = client(), calls = []
    let generation = 0
    const pager = ui.render(ui.useMemoryPages, { method: 'browseWall', rowsKey: 'items', payload: {},
      call: async (_method, args) => {
        calls.push(args)
        if (args.offset) throw failure()
        return { items: rows(0, 60, 'generation-' + ++generation + '-'), total: 100, snapshotRevision: 'r' + generation }
      } })
    let value = await pager.flush()
    await value.more(); value = pager.draw()
    assert.ok(value.data.items.every(row => row.id.startsWith('generation-2-')), 'no row from the abandoned snapshot may survive')
    assert.equal(calls[2].offset, 0)
    assert.equal(calls[2].snapshotRevision, undefined)
    assert.equal(value.generation, 1, 'even equal-sized restart pages replace the browser scroll anchor')
    await value.more(); value = pager.draw()
    await value.more(); value = pager.draw()
    assert.equal(generation, 3, 'only two automatic first-page restarts per query')
    assert.equal(value.error, 'MEMORY_CHANGED')
    assert.equal(value.data.items.length, 0)
    const before = calls.length
    await value.more()
    assert.equal(calls.length, before, 'a stopped pager cannot restart from another observer callback')
    await value.reload(); value = pager.draw()
    assert.equal(generation, 4, 'an explicit reload begins a fresh retry budget')
    pager.close()
  }
})

test('duplicate rows, changed revisions and empty intermediate pages restart instead of hiding gaps', async () => {
  for (const malformed of [
    { items: rows(0, 20), total: 100, snapshotRevision: 'r1' },
    { items: rows(60, 20), total: 100, snapshotRevision: 'r2' },
    { items: [], total: 100, snapshotRevision: 'r1' },
    { items: rows(60, 20), total: 101, snapshotRevision: 'r1' },
    { items: rows(60, 20), total: 100, snapshotRevision: 'r1', offset: 61 },
  ]) {
    const ui = client(), calls = []
    const pager = ui.render(ui.useMemoryPages, { method: 'browseWall', rowsKey: 'items', payload: {},
      call: async (_method, args) => { calls.push(args); return args.offset ? malformed : { items: rows(0, 60), total: 100, snapshotRevision: 'r1' } } })
    const value = await pager.flush()
    await value.more()
    assert.deepEqual(calls.map(args => args.offset), [0, 60, 0])
    assert.equal(pager.draw().data.items.length, 60)
    pager.close()
  }
})

test('switching filters invalidates a pending response before effects commit, including unmount', async () => {
  const ui = client(), old = defer(), next = defer(), calls = []
  const props = { method: 'browseLibrary', rowsKey: 'files', payload: { libraryId: 'old' },
    call: async (_method, args) => { calls.push(args); return args.libraryId === 'old' ? old.promise : next.promise } }
  const pager = ui.render(ui.useMemoryPages, props)
  await pager.flush()
  pager.draw({ ...props, payload: { libraryId: 'new', query: 'unloaded body', domain: 'rp', status: 'archived' } })
  old.resolve({ files: rows(0, 1, 'stale'), total: 1, snapshotRevision: 'old' })
  await tick()
  assert.equal(pager.draw().data.files.length, 0, 'old data is never published under the new selector')
  await pager.flush()
  assert.equal(calls.at(-1).query, 'unloaded body')
  assert.equal(calls.at(-1).offset, 0)
  pager.close()
  next.resolve({ files: rows(0, 1, 'after-unmount'), total: 1, snapshotRevision: 'new' })
  await tick()
  assert.equal(pager.draw().data.files.length, 0)
})

test('search uses trailing debounce and cancels an obsolete timer', async () => {
  const ui = client(), search = ui.render(props => ui.useDebouncedValue(props.value), { value: '' })
  await search.flush()
  search.draw({ value: 'first' }); await search.flush()
  search.draw({ value: 'final' }); await search.flush()
  assert.equal(search.value, '')
  await new Promise(resolve => setTimeout(resolve, 280))
  assert.equal(search.draw(), 'final')
  search.close()
})

test('manual paging and observable errors remain usable without IntersectionObserver', async () => {
  const ui = client()
  delete ui.context.IntersectionObserver
  let more = 0, reload = 0
  const pager = { hasMore: true, loading: false, data: { total: 100 }, more: () => { more++ }, reload: () => { reload++ } }
  const control = ui.render(ui.MemoryPageMore, { pager, loaded: 60, t: key => key })
  let tree = await control.flush()
  pick(tree, node => node.type?.name === 'Button')[0].props.onClick()
  assert.equal(more, 1)
  tree = control.draw({ pager: { ...pager, error: 'MEMORY_CHANGED' }, loaded: 0, t: key => key })
  assert.equal(tree.props.role, 'alert')
  assert.equal(tree.props.children[0], 'memoryPageChanged')
  pick(tree, node => node.type?.name === 'Button')[0].props.onClick()
  assert.equal(reload, 1)
  control.close()
})

test('wall search is server-side even when the matching text is beyond its preview', async () => {
  const ui = client(), calls = []
  const props = { t: key => key, libraries: [{ id: 'lib-a' }], onOpen() {},
    call: async (method, args) => {
      calls.push({ method, args })
      return { items: args.query ? [{ ...rows(0, 1)[0], title: 'short title', preview: 'unrelated first 180 characters', domain: 'rp' }] : rows(0, 60),
        total: args.query ? 1 : 1000, snapshotRevision: args.query || 'all', domains: ['rp', 'coding'] }
    } }
  const wall = ui.render(ui.MemoryWallPanel, props)
  let tree = await wall.flush()
  assert.equal(calls.length, 1)
  pick(tree, node => node.type === 'input' && node.props.type === 'search')[0].props.onChange({ target: { value: 'body-tail-needle' } })
  await wall.flush()
  assert.equal(calls.length, 1, 'no RPC on each keystroke')
  await new Promise(resolve => setTimeout(resolve, 280))
  tree = await wall.flush()
  assert.equal(calls.at(-1).args.query, 'body-tail-needle')
  assert.equal(pick(tree, node => node.props?.className === 'dshm-wall-item').length, 1, 'the client must not filter away a server hit by its preview')
  pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'wallFilterDomain')[0].props.onChange({ target: { value: 'rp' } })
  tree = await wall.flush()
  assert.equal(calls.at(-1).args.domain, 'rp')
  assert.equal(calls.at(-1).args.offset, 0)
  pick(tree, node => node.type === 'button' && String(node.props.children).startsWith('browseArchivedTab'))[0].props.onClick()
  await wall.flush()
  assert.equal(calls.at(-1).args.status, 'archived')
  wall.close()
})

test('image disclosures defer thumbnails until first expansion and retain them through collapse', async () => {
  const ui = client()
  const gallery = ui.render(ui.MemoryAttachments, { t: key => key, items: [{ sha256: 'a', url: '/image-a', caption: 'Real description' }] })
  let tree = await gallery.flush()
  const toggle = () => pick(tree, node => node.type === 'button')[0]
  assert.equal(toggle().props['aria-expanded'], false)
  assert.equal(pick(tree, node => node.type === 'img').length, 0)
  toggle().props.onClick()
  tree = await gallery.flush()
  const image = pick(tree, node => node.type === 'img')[0]
  assert.equal(image.props.src, '/image-a')
  assert.equal(toggle().props['aria-expanded'], true)
  assert.equal(pick(tree, node => node.props?.id === toggle().props['aria-controls']).length, 1)
  toggle().props.onClick()
  tree = await gallery.flush()
  assert.equal(toggle().props['aria-expanded'], false)
  assert.equal(pick(tree, node => node.type === 'img').length, 1, 'closing keeps the image mounted for the transition')
  assert.equal(pick(tree, node => node.props?.id === toggle().props['aria-controls'])[0].props.inert, '')
  toggle().props.onClick()
  tree = await gallery.flush()
  pick(tree, node => node.type === 'img')[0].props.onError()
  tree = await gallery.flush()
  assert.equal(pick(tree, node => node.type === 'img').length, 0)
  assert.ok(JSON.stringify(tree).includes('attachmentMissing'))
  gallery.close()
})

test('drawer closing retains the panel for its exit and ignores late reads and obsolete saves', async () => {
  const ui = client(), oldRead = defer(), oldSave = defer()
  const files = rows(0, 2).map((row, i) => ({ ...row, title: 'Image memory ' + i, content: 'Full body ' + i }))
  let firstRead = true
  const wall = ui.render(ui.MemoryWallPanel, { t: key => key, libraries: [{ id: 'lib-a' }], onOpen() {},
    call: async (method, args) => {
      if (method === 'browseWall') return { items: files, total: 2, snapshotRevision: 'one' }
      if (method === 'updateMemory') return oldSave.promise
      if (firstRead) { firstRead = false; return oldRead.promise }
      return { id: args.id, libraryId: 'lib-a', entry: files.find(row => row.id === args.id) }
    } })
  let tree = await wall.flush()
  const cards = () => pick(tree, node => node.props?.className === 'dshm-wall-item')
  const drawer = () => pick(tree, node => node.props?.role === 'dialog')[0]
  const close = () => pick(tree, node => node.props?.className === 'dshm-x' && node.props['aria-label'] === 'close')[0].props.onClick()
  const finishExit = () => {
    const backdrop = pick(tree, node => String(node.props?.className || '').startsWith('dshm-drawer-backdrop'))[0]
    const target = {}
    backdrop.props.onAnimationEnd({ target, currentTarget: target, animationName: 'dshm-fade-out' })
  }
  cards()[0].props.onClick()
  tree = await wall.flush()
  assert.ok(drawer())
  close()
  tree = wall.draw()
  assert.ok(drawer(), 'exit animation keeps the drawer mounted')
  assert.equal(drawer().props.inert, '')
  oldRead.resolve({ id: 'm0', libraryId: 'lib-a', entry: files[0] })
  tree = await wall.flush()
  assert.equal(pick(tree, node => node.type === 'textarea').length, 0, 'a late read cannot change a closing drawer')
  finishExit()
  tree = await wall.flush()
  assert.equal(drawer(), undefined)
  assert.equal(ui.context.document.body.style.overflow, undefined)
  cards()[0].props.onClick()
  tree = await wall.flush()
  const save = pick(tree, node => node.type?.name === 'Button' && node.props.children === 'save')[0].props.onClick()
  close()
  tree = wall.draw()
  cards()[1].props.onClick()
  tree = await wall.flush()
  assert.equal(drawer().props['aria-label'], files[1].title)
  oldSave.resolve({ ok: true })
  await save
  tree = await wall.flush()
  assert.equal(drawer().props['aria-label'], files[1].title, 'an obsolete save cannot replace the newly opened memory')
  assert.equal(drawer().props.inert, undefined, 'reopening cancels the old close timer')
  wall.close()
})

test('wall aggregate 403 falls back once to the first library and keeps the aggregate choice disabled', async () => {
  const ui = client(), calls = []
  const wall = ui.render(ui.MemoryWallPanel, { t: key => key, libraries: [{ id: 'lib-a' }], onOpen() {},
    call: async (_method, args) => {
      calls.push(args)
      if (!args.libraryId) throw new Error('403 forbidden')
      return { items: rows(0, 1), total: 1, snapshotRevision: 'single' }
    } })
  const tree = await wall.flush()
  assert.deepEqual(calls.map(row => row.libraryId), [null, 'lib-a'])
  assert.ok(calls.every(row => row.sessionId === undefined), 'aggregate and fallback retain management authorization')
  const library = pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'currentLibrary')[0]
  assert.equal(library.props.value, 'lib-a')
  assert.equal(pick(library, node => node.type === 'option' && node.props.value === '')[0].props.disabled, true)
  assert.equal(pick(tree, node => node.props?.className === 'dshm-wall-item').length, 1)
  wall.close()
})

test('lexicon domain selection keeps aggregate authorization and routes writes to the source book', async () => {
  const ui = client(), calls = [], entry = { id: 'term-a', term: 'a', kind: 'term', meaning: 'meaning', domain: 'rp', libraryId: 'lib-b', status: 'active' }
  const props = { t: key => key, sessionId: 'session-a', libraries: [{ id: 'lib-a' }, { id: 'lib-b' }],
    call: async (method, args) => { calls.push({ method, args }); return method === 'lexiconList'
      ? { items: [entry], total: 1, page: 1, pages: 1, domains: ['rp', 'coding'], domainCounts: { rp: 1, coding: 2 } } : {} } }
  const panel = ui.render(ui.LexiconPanel, props)
  let tree = await panel.flush()
  pick(tree, node => node.type === 'select' && node.props.value === 'lib-a')[0].props.onChange({ target: { value: 'all' } })
  tree = await panel.flush()
  pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'wallFilterDomain')[0].props.onChange({ target: { value: 'rp' } })
  tree = await panel.flush()
  const request = calls.filter(row => row.method === 'lexiconList').at(-1).args
  assert.equal(request.libraryId, 'all')
  assert.equal(request.sessionId, undefined)
  assert.equal(request.domain, 'rp')
  assert.equal(request.page, 1)
  const domain = pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'wallFilterDomain')[0]
  assert.equal(pick(domain, node => node.type === 'option').length, 3, 'domain candidates survive narrowing')
  pick(tree, node => node.type?.name === 'Button' && node.props.children === 'lexiconArchive')[0].props.onClick()
  await tick()
  const write = calls.find(row => row.method === 'lexiconArchive')
  assert.equal(write.args.libraryId, 'lib-b')
  assert.equal(write.args.sessionId, undefined)
  panel.close()
})

test('lexicon ignores an old domain reply before effects commit and keeps the new request busy', async () => {
  const ui = client(), old = defer(), next = defer(), calls = []
  const answer = domain => ({ items: [{ id: domain, term: domain, kind: 'term', status: 'active', domain }],
    total: 1, page: 1, pages: 1, domains: ['old', 'new'] })
  const panel = ui.render(ui.LexiconPanel, { t: key => key, libraries: [{ id: 'lib-a' }],
    call: async (_method, args) => { calls.push(args); return args.domain === 'old' ? old.promise : args.domain === 'new' ? next.promise : answer('initial') } })
  let tree = await panel.flush()
  const domain = () => pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'wallFilterDomain')[0]
  domain().props.onChange({ target: { value: 'old' } })
  tree = await panel.flush()
  domain().props.onChange({ target: { value: 'new' } })
  tree = panel.draw()
  old.resolve(answer('old'))
  await tick()
  tree = await panel.flush()
  assert.equal(calls.at(-1).domain, 'new')
  assert.ok(!pick(tree, node => node.type === 'strong').some(node => node.props.children === 'old'), 'an old domain cannot repaint the new selector')
  assert.equal(pick(tree, node => node.type?.name === 'Button' && node.props.children === 'logRefresh')[0].props.disabled, true,
    'the old finally block cannot release the new request busy state')
  next.resolve(answer('new'))
  await tick()
  tree = await panel.flush()
  assert.ok(pick(tree, node => node.type === 'strong').some(node => node.props.children === 'new'))
  panel.close()
})

test('lexicon switching and writing use management authorization even with an unrelated live session', async () => {
  const ui = client(), calls = []
  const panel = ui.render(ui.LexiconPanel, { t: key => key, sessionId: 'bound-to-b', libraries: [{ id: 'lib-a' }, { id: 'lib-b' }],
    call: async (method, args) => {
      assert.equal(args.sessionId, undefined, 'a management selector cannot reuse a session credential for a different library')
      calls.push({ method, args })
      return method === 'lexiconList' ? { items: [{ id: 'term-1', term: 'term', meaning: 'definition', status: 'active' }], total: 1 } : {}
    } })
  const button = label => pick(tree, node => node.type?.name === 'Button' && node.props.children === label)[0]
  let tree = await panel.flush()
  for (const libraryId of ['lib-b', 'lib-a']) {
    pick(tree, node => node.type === 'select' && ['lib-a', 'lib-b'].includes(node.props.value))[0].props.onChange({ target: { value: libraryId } })
    tree = await panel.flush()
    assert.equal(calls.at(-1).args.libraryId, libraryId)
  }
  button('lexiconEdit').props.onClick()
  tree = await panel.flush()
  button('save').props.onClick()
  tree = await panel.flush()
  assert.equal(calls.find(row => row.method === 'lexiconUpdate').args.libraryId, 'lib-a')
  button('lexiconNew').props.onClick()
  tree = await panel.flush()
  for (const [key, value] of [['lexiconTerm', 'new term'], ['lexiconMeaning', 'new definition']]) {
    pick(tree, node => ['input', 'textarea'].includes(node.type) && node.props['aria-label'] === key)[0].props.onChange({ target: { value } })
    tree = await panel.flush()
  }
  button('lexiconCreate').props.onClick()
  await panel.flush()
  assert.equal(calls.find(row => row.method === 'lexiconAdd').args.libraryId, 'lib-a')
  assert.equal(calls.filter(row => row.method === 'lexiconList').length >= 5, true)
  panel.close()
})

test('graph overview stays bounded, expands clusters with their library and domain, and returns to overview', async () => {
  const ui = client(), calls = []
  const props = { t: key => key, libraries: [{ id: 'lib-a' }],
    call: async (method, args) => {
      calls.push({ method, args })
      if (method !== 'getGraph') return { items: [] }
      return { overview: true, mode: args.clusterId ? 'detail' : 'clusters', revision: 'r1',
        nodes: args.clusterId ? rows(0, 2) : [{ id: args.offset ? 'cluster-b' : 'cluster-a',
          clusterId: args.offset ? 'cluster-b' : 'cluster-a', kind: 'cluster', count: 1000, title: 'representative' }],
        edges: [], domains: ['rp'], totals: { nodes: 10000, edges: 9000, clusters: 10 }, nextOffset: args.clusterId || args.offset ? null : 200 }
    } }
  const graph = ui.render(ui.GraphStudioPanel, props)
  let tree = await graph.flush()
  assert.equal(calls.filter(row => row.method === 'getGraph').length, 1)
  assert.equal(calls[0].args.overview, true)
  assert.equal(calls[0].args.limit, 3000)
  assert.equal(calls.filter(row => row.method === 'listEntities').length, 0, 'overview must not fetch the full entity sidecar')
  const first = pick(tree, node => node.type?.name === 'GraphCanvas')[0].props.graph.nodes[0]
  assert.equal(pick(tree, node => node.type?.name === 'GraphCanvas')[0].props.graph.overview, true, 'the renderer receives overview metadata')
  pick(tree, node => node.type === 'button' && node.props.title === 'browseLoadMore')[0].props.onClick()
  tree = await graph.flush()
  assert.equal(calls.at(-1).args.offset, 200)
  assert.equal(pick(tree, node => node.type?.name === 'GraphCanvas')[0].props.graph.nodes.length, 2)
  assert.equal(pick(tree, node => node.type?.name === 'GraphCanvas')[0].props.graph.nodes[0], first, 'graph continuation retains existing nodes')
  pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'gsDomain')[0].props.onChange({ target: { value: ' RP ' } })
  tree = await graph.flush()
  pick(tree, node => node.type?.name === 'GraphCanvas')[0].props.onFocus('cluster-a')
  tree = await graph.flush()
  const detail = calls.filter(row => row.method === 'getGraph').at(-1).args
  assert.equal(detail.clusterId, 'cluster-a')
  assert.equal(detail.libraryId, 'lib-a')
  assert.equal(detail.domain, 'rp')
  assert.equal(detail.limit, 3000)
  const footer = pick(tree, node => node.type === 'footer')[0]
  assert.ok(pick(footer, node => node.type === 'b').some(node => node.props.children === '10000'), 'full graph totals are not replaced by two loaded nodes')
  pick(tree, node => node.type === 'button' && node.props['aria-label'] === 'graphFit')[0].props.onClick()
  tree = await graph.flush()
  assert.equal(calls.filter(row => row.method === 'getGraph').at(-1).args.clusterId, undefined)
  assert.equal(pick(tree, node => node.type?.name === 'GraphCanvas')[0].props.graph.nodes[0].kind, 'cluster')
  graph.close()
})

test('classic canvas automatically completes pages and keeps the full graph while zooming', async () => {
  const ui = client(), calls = []
  const nodes = Array.from({ length: 3405 }, (_, i) => ({ id: `classic-${i}`, title: `Memory ${i}`, kind: 'memory' }))
  const edges = nodes.slice(1).map((node, i) => ({ from: nodes[i].id, to: node.id, kind: 'relation' }))
  const model = buildGraphOverview({ nodes, edges, domains: ['rp'] }, { revision: 'complete-r1' })
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, libraries: [{ id: 'lib-a' }], sessionId: 'classic-session',
    call: async (method, args) => {
      calls.push({ method, args })
      assert.equal(method, 'getGraph'); assert.equal(args.layout, 'classic'); assert.equal(args.sessionId, 'classic-session')
      return selectGraphOverview(model, args)
    } })
  let tree = await panel.flush()
  const canvas = () => pick(tree, node => node.type?.name === 'GraphCanvas')[0]
  assert.equal(canvas().props.graph.mode, 'classic')
  assert.equal(canvas().props.graph.nodes.length, 3405)
  assert.equal(canvas().props.graph.edges.length, 3404)
  assert.equal(canvas().props.graph.nextOffset, null)
  assert.deepEqual(calls.map(row => row.args.offset), [0, 3000])
  const count = calls.length
  canvas().props.onViewport({ zoom: 2, bbox: { minX: 0, minY: 0, maxX: 100, maxY: 100 } })
  await new Promise(resolve => setTimeout(resolve, 280))
  tree = await panel.flush()
  assert.equal(calls.length, count, 'zoom must not fetch and replace the complete graph with a viewport subset')
  assert.equal(canvas().props.graph.nodes.length, 3405)
  panel.close()
})

test('classic all-library and global views complete their pages and preserve node ownership', async () => {
  const nodes = rows(0, 205), edges = nodes.slice(1).map((node, i) => ({ from: nodes[i].id, to: node.id, kind: 'relation' }))
  const model = buildGraphOverview({ nodes, edges }, { revision: 'all-pages-r1' })
  for (const libraries of [[], [{ id: 'lib-a' }, { id: 'lib-b' }]]) {
    const ui = client(), calls = []
    const panel = ui.render(ui.GraphStudioPanel, { t: key => key, libraries, initialLibraryId: '__global__',
      sessionId: 'aggregate-session', call: async (method, args) => {
        calls.push({ method, args })
        assert.equal(method, 'getGraph'); assert.equal(args.layout, 'classic')
        if (libraries.length) assert.equal(args.sessionId, undefined, 'aggregate reads use management authorization')
        else assert.equal(args.scope, 'global')
        return selectGraphOverview(model, args)
      } })
    const tree = await panel.flush(), data = pick(tree, node => node.type?.name === 'GraphCanvas')[0].props.graph
    assert.equal(data.mode, 'classic'); assert.equal(data.nextOffset, null)
    assert.equal(data.nodes.length, 205 * (libraries.length || 1))
    assert.equal(data.edges.length, 204 * (libraries.length || 1))
    assert.equal(new Set(data.nodes.map(node => node.id)).size, data.nodes.length)
    assert.ok(data.nodes.every(node => !Number.isFinite(node.x) && !Number.isFinite(node.y)))
    for (const library of libraries) {
      assert.equal(data.nodes.filter(node => node.libraryId === library.id).length, 205)
      assert.ok(data.nodes.filter(node => node.libraryId === library.id).every(node => node.id === JSON.stringify([library.id, node.rawId])))
      assert.deepEqual(calls.filter(row => row.args.libraryId === library.id).map(row => row.args.offset), [0])
    }
    panel.close()
  }
})

test('merged overview expands a cluster in its source library and ignores old filter replies', async () => {
  const ui = client(), pending = defer(), calls = []
  const props = { t: key => key, libraries: [{ id: 'lib-a' }, { id: 'lib-b' }],
    call: async (method, args) => {
      calls.push({ method, args })
      if (args.domain === 'old') return pending.promise
      return { overview: true, mode: args.clusterId ? 'detail' : 'clusters', revision: 'r1',
        nodes: [{ id: 'shared', clusterId: 'shared', kind: args.clusterId ? 'memory' : 'cluster', title: 'new-domain', x: 0, y: 0,
          bbox: { minX: -50, maxX: 50, minY: -50, maxY: 50 } }],
        edges: [], domains: ['old', 'new'], bbox: { minX: -100, maxX: 100, minY: -100, maxY: 100 },
        totals: { nodes: 1000, edges: 900, clusters: 1 }, nextOffset: null }
    } }
  const graph = ui.render(ui.GraphStudioPanel, props)
  let tree = await graph.flush()
  pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'currentLibrary')[0].props.onChange({ target: { value: '__global__' } })
  tree = await graph.flush()
  const canvas = () => pick(tree, node => node.type?.name === 'GraphCanvas')[0]
  assert.equal(canvas().props.graph.nodes.length, 2)
  const [a, b] = canvas().props.graph.nodes
  assert.ok(a.bbox.maxX < b.bbox.minX, 'different libraries cannot share an overlapping world origin')
  canvas().props.onFocus(b.id)
  tree = await graph.flush()
  assert.equal(calls.at(-1).args.libraryId, 'lib-b')
  assert.equal(calls.at(-1).args.clusterId, 'shared', 'namespaced canvas ids never leak into cluster RPCs')
  pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'gsDomain')[0].props.onChange({ target: { value: 'old' } })
  tree = await graph.flush()
  pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'gsDomain')[0].props.onChange({ target: { value: 'new' } })
  graph.draw()
  pending.resolve({ overview: true, mode: 'clusters', nodes: [{ id: 'stale', title: 'stale-domain' }], edges: [], domains: [] })
  await tick()
  tree = await graph.flush()
  assert.ok(canvas().props.graph.nodes.every(node => node.title === 'new-domain'))
  assert.equal(calls.at(-1).args.domain, 'new')
  graph.close()
})

test('graph viewport reads debounce, preserve credentials and reject replies as soon as another gesture starts', async () => {
  const ui = client(), pending = defer(), calls = []
  const response = args => ({ overview: true, mode: args.zoom >= 1 ? 'detail' : 'clusters', revision: 'r1',
    nodes: [{ id: args.bbox ? 'viewport-' + args.bbox.minX : 'cluster', kind: args.zoom >= 1 ? 'memory' : 'cluster', x: 0, y: 0 }],
    edges: [], domains: ['general'], totals: { nodes: 10000, edges: 9000 }, nextOffset: args.bbox ? 3000 : null })
  const props = { t: key => key, sessionId: 'bound-session', libraries: [{ id: 'lib-a' }],
    call: async (method, args) => { calls.push({ method, args }); return args.bbox?.minX === 20 ? pending.promise : response(args) } }
  const panel = ui.render(ui.GraphStudioPanel, props)
  let tree = await panel.flush()
  const canvas = () => pick(tree, node => node.type?.name === 'GraphCanvas')[0]
  const move = (minX, zoom = 2) => canvas().props.onViewport({ zoom, bbox: { minX, minY: -50, maxX: minX + 100, maxY: 50 } })
  move(10); move(20)
  await panel.flush()
  assert.equal(calls.length, 1, 'camera events wait for the trailing edge')
  await new Promise(resolve => setTimeout(resolve, 280))
  tree = await panel.flush()
  assert.equal(calls.length, 2, 'a burst sends only its latest bbox')
  assert.equal(calls[1].args.bbox.minX, 20)
  assert.equal(calls[1].args.sessionId, 'bound-session')
  assert.equal(calls[1].args.libraryId, 'lib-a')
  assert.equal(calls[1].args.limit, 3000)
  move(30)
  panel.draw({ ...props, stamp: 'heartbeat-during-gesture' })
  await panel.flush()
  assert.equal(calls.length, 2, 'a heartbeat inside the debounce window cannot refetch the old viewport')
  pending.resolve(response({ zoom: 2, bbox: { minX: 20 } }))
  await tick()
  tree = await panel.flush()
  assert.ok(!canvas().props.graph.nodes.some(node => node.id === 'viewport-20'), 'a newer gesture invalidates old data before its timer fires')
  await new Promise(resolve => setTimeout(resolve, 280))
  tree = await panel.flush()
  assert.equal(canvas().props.graph.nodes[0].id, 'viewport-30')
  assert.equal(canvas().props.graph.nextOffset, null, 'near views stay bounded instead of accumulating every viewport page')
  const before = calls.length
  await panel.flush(); await new Promise(resolve => setTimeout(resolve, 280)); await panel.flush()
  assert.equal(calls.length, before, 'publishing data cannot schedule another camera read')
  move(30, .5)
  await new Promise(resolve => setTimeout(resolve, 280))
  tree = await panel.flush()
  assert.equal(canvas().props.graph.mode, 'clusters')
  assert.equal(calls.at(-1).args.limit, 3000)
  move(50)
  panel.close()
  await new Promise(resolve => setTimeout(resolve, 280))
  assert.equal(calls.length, before + 1, 'unmount cancels a pending camera timer')
})

test('merged viewport converts world coordinates back to each source book and shares a 3000 node budget', async () => {
  const ui = client(), calls = []
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, sessionId: 'single-book-credential', libraries: [{ id: 'lib-a' }, { id: 'lib-b' }],
    call: async (_method, args) => { calls.push(args); return { overview: true, mode: args.zoom >= 1 ? 'detail' : 'clusters', revision: 'r1',
      nodes: [{ id: 'same', kind: args.zoom >= 1 ? 'memory' : 'cluster', x: 0, y: 0 }], edges: [], domains: ['general'],
      bbox: { minX: -100, maxX: 100, minY: -100, maxY: 100 }, totals: { nodes: 1000, edges: 900 }, nextOffset: null } } })
  let tree = await panel.flush()
  pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'currentLibrary')[0].props.onChange({ target: { value: '__global__' } })
  tree = await panel.flush()
  const canvas = () => pick(tree, node => node.type?.name === 'GraphCanvas')[0]
  const b = canvas().props.graph.nodes.find(node => node.libraryId === 'lib-b')
  const shift = b.x
  canvas().props.onViewport({ zoom: 2, bbox: { minX: shift - 90, maxX: shift + 50, minY: -50, maxY: 50 } })
  await new Promise(resolve => setTimeout(resolve, 280))
  tree = await panel.flush()
  assert.equal(calls.at(-1).libraryId, 'lib-b', 'an offscreen book does not get a detail read')
  assert.equal(calls.at(-1).bbox.minX, -90)
  assert.equal(calls.at(-1).bbox.maxX, 50)
  assert.equal(calls.at(-1).sessionId, undefined, 'aggregate management reads never borrow single-book credentials')
  assert.equal(canvas().props.graph.nodes[0].x, shift, 'the result is translated back into the unchanged merged world')
  assert.equal(canvas().props.graph.totals.nodes, 2000, 'offscreen libraries retain their full-graph totals')
  canvas().props.onViewport({ zoom: 2, bbox: { minX: 0, maxX: 700, minY: -50, maxY: 50 } })
  await new Promise(resolve => setTimeout(resolve, 280))
  tree = await panel.flush()
  assert.equal(calls.at(-1).limit + calls.at(-2).limit, 3000)
  assert.equal(calls.at(-1).bbox.minX, -shift)
  panel.close()
})

test('GraphCanvas does not echo programmatic update or navigation fit as a user viewport gesture', async () => {
  const ui = client(), gestures = [], updates = []
  let handlers
  ui.context.window.DshMemuGraph = { createGraphView(_canvas, options) {
    handlers = options
    return { update(value) { updates.push(value); options.onViewport({ zoom: 2, bbox: { minX: 0, minY: 0, maxX: 100, maxY: 100 } }) },
      configure() {}, fit() { options.onViewport({ zoom: .5, bbox: { minX: 0, minY: 0, maxX: 200, maxY: 200 } }) }, dispose() {} }
  } }
  const props = { graph: { nodes: [], edges: [], fitKey: 'overview' }, focus: '', onFocus() {}, t: key => key, onViewport: value => gestures.push(value) }
  const canvas = ui.render(ui.GraphCanvas, props)
  pick(canvas.value, node => node.type === 'canvas')[0].props.ref.current = { getContext() {} }
  await canvas.flush()
  assert.ok(updates.length > 0)
  assert.equal(gestures.length, 0)
  canvas.draw({ ...props, graph: { nodes: [], edges: [], fitKey: 'cluster' } })
  await canvas.flush()
  assert.equal(gestures.length, 0, 'navigation fit must not turn cluster expansion into a bbox request')
  handlers.onViewport({ zoom: 3, bbox: { minX: 1, minY: 2, maxX: 3, maxY: 4 } })
  assert.equal(gestures.length, 1, 'actual camera events are forwarded')
  canvas.close()
})

test('graph search debounces RPC, drops old raw-query replies and searches beyond the current viewport', async () => {
  const ui = client(), oldRead = defer(), calls = []
  const response = args => ({ overview: true, mode: args.query || args.bbox ? 'detail' : 'clusters', revision: 'r1',
    nodes: args.query ? [{ id: 'source-' + args.offset, kind: 'memory', title: 'Unmatched endpoint' },
      { id: 'target-' + args.offset, kind: 'person', title: 'Another endpoint' }] : [{ id: 'cluster', kind: 'cluster', clusterId: 'cluster' }],
    edges: args.query ? [{ from: 'source-' + args.offset, to: 'target-' + args.offset, kind: 'event', note: args.query }] : [],
    domains: ['general'], nextOffset: args.query && !args.offset ? 3000 : null })
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, sessionId: 'session-a', libraries: [{ id: 'lib-a' }],
    call: async (method, args) => { calls.push({ method, args }); return args.query === 'old' ? oldRead.promise : response(args) } })
  let tree = await panel.flush()
  const canvas = () => pick(tree, node => node.type?.name === 'GraphCanvas')[0]
  const search = value => pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'gsSearch')[0].props.onChange({ target: { value } })
  assert.equal(pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'gsSearch')[0].props.maxLength, 256)
  canvas().props.onViewport({ zoom: .5, bbox: { minX: 10, minY: 20, maxX: 110, maxY: 120 } })
  await new Promise(resolve => setTimeout(resolve, 280)); tree = await panel.flush()
  const cameraScope = canvas().props.graph.cameraScope, oldFitKey = canvas().props.graph.fitKey
  search('old'); await panel.flush()
  assert.equal(calls.at(-1).args.query, undefined)
  await new Promise(resolve => setTimeout(resolve, 280)); tree = await panel.flush()
  const oldArgs = calls.at(-1).args
  assert.equal(oldArgs.query, 'old')
  assert.equal(oldArgs.limit, 3000)
  assert.equal(oldArgs.sessionId, 'session-a')
  for (const key of ['bbox', 'zoom', 'clusterId']) assert.equal(oldArgs[key], undefined, key + ' cannot hide a search match')
  search('new'); tree = await panel.flush()
  oldRead.resolve({ ...response({ query: 'old', offset: 0 }), nodes: [{ id: 'stale', kind: 'memory' }] })
  await tick(); tree = await panel.flush()
  assert.equal(canvas().props.graph.nodes.some(node => node.id === 'stale'), false, 'raw input invalidates the old result before the new debounce expires')
  assert.equal(calls.filter(row => row.args.query).length, 1)
  await new Promise(resolve => setTimeout(resolve, 280)); tree = await panel.flush()
  assert.equal(calls.at(-1).args.query, 'new')
  assert.equal(canvas().props.graph.edges.length, 1, 'edge-note matches keep endpoints with nonmatching titles')
  assert.equal(canvas().props.graph.cameraScope, cameraScope)
  assert.notEqual(canvas().props.graph.fitKey, oldFitKey)
  const before = calls.length
  canvas().props.onViewport({ zoom: 3, bbox: { minX: 999, minY: 999, maxX: 1000, maxY: 1000 } })
  await new Promise(resolve => setTimeout(resolve, 280)); tree = await panel.flush()
  assert.equal(calls.length, before, 'search result fitting and gestures never start viewport reads')
  pick(tree, node => node.type === 'button' && node.props.title === 'browseLoadMore')[0].props.onClick()
  tree = await panel.flush()
  assert.equal(calls.at(-1).args.query, 'new')
  assert.equal(calls.at(-1).args.offset, 3000)
  assert.equal(canvas().props.graph.nodes.length, 4)
  search(''); await panel.flush()
  await new Promise(resolve => setTimeout(resolve, 280)); tree = await panel.flush()
  assert.equal(calls.at(-1).args.query, undefined)
  assert.equal(calls.at(-1).args.offset, 0)
  assert.equal(calls.at(-1).args.bbox.minX, 10, 'clearing search restores the prior viewport instead of the search camera')
  assert.equal(canvas().props.graph.fitKey, oldFitKey)
  assert.equal(canvas().props.graph.cameraScope, cameraScope)
  panel.close()
})

test('merged graph search leaves an expanded library branch and shares the detail budget without session credentials', async () => {
  const ui = client(), calls = []
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, sessionId: 'single-book-only', libraries: [{ id: 'lib-a' }, { id: 'lib-b' }],
    call: async (method, args) => { calls.push({ method, args }); return { overview: true, revision: 'r1', mode: args.query ? 'detail' : 'clusters',
      nodes: [{ id: 'cluster', kind: 'cluster', clusterId: 'cluster', x: 0, y: 0 }], edges: [], domains: [],
      bbox: { minX: -10, maxX: 10, minY: -10, maxY: 10 }, nextOffset: null } } })
  let tree = await panel.flush()
  pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'currentLibrary')[0].props.onChange({ target: { value: '__global__' } })
  tree = await panel.flush()
  const canvas = () => pick(tree, node => node.type?.name === 'GraphCanvas')[0]
  canvas().props.onFocus(canvas().props.graph.nodes.find(node => node.libraryId === 'lib-b').id)
  tree = await panel.flush()
  const before = calls.length
  pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'gsSearch')[0].props.onChange({ target: { value: 'evidence' } })
  await panel.flush(); await new Promise(resolve => setTimeout(resolve, 280)); tree = await panel.flush()
  const reads = calls.slice(before)
  assert.deepEqual(reads.map(row => row.args.libraryId).sort(), ['lib-a', 'lib-b'])
  assert.equal(reads.reduce((sum, row) => sum + row.args.limit, 0), 3000)
  assert.ok(reads.every(row => row.args.query === 'evidence' && !row.args.clusterId && !row.args.bbox && !row.args.sessionId))
  panel.close()
})

test('GraphCanvas saves the overview camera before search and restores it without echoing a viewport request', async () => {
  const ui = client(), restored = [], gestures = []
  const viewport = { zoom: .45, bbox: { minX: -100, minY: -50, maxX: 300, maxY: 250 } }
  let fits = 0
  ui.context.window.DshMemuGraph = { createGraphView(_canvas, options) {
    return { update() {}, configure() {}, viewport: () => viewport, fit() { fits++ },
      setViewport(value) { restored.push(value); options.onViewport(value) }, dispose() {} }
  } }
  const props = { graph: { nodes: [], edges: [], fitKey: 'overview', cameraScope: 'library-domain' },
    focus: '', onFocus() {}, t: key => key, onViewport: value => gestures.push(value) }
  const canvas = ui.render(ui.GraphCanvas, props)
  pick(canvas.value, node => node.type === 'canvas')[0].props.ref.current = { getContext() {} }
  await canvas.flush()
  canvas.draw({ ...props, graph: { ...props.graph, fitKey: 'query-a', searchActive: true } }); await canvas.flush()
  canvas.draw({ ...props, graph: { ...props.graph, fitKey: 'query-b', searchActive: true } }); await canvas.flush()
  canvas.draw(props); await canvas.flush()
  assert.equal(fits, 2, 'each distinct search fits its matches')
  assert.deepEqual(restored, [viewport])
  assert.equal(gestures.length, 0)
  canvas.close()
})

test('graph management reloads a committed archive even when permanent deletion is denied', async () => {
  const ui = client(), calls = [], deletion = defer()
  let archived = false
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, libraries: [{ id: 'lib-a' }],
    call: async (method, args) => {
      calls.push({ method, args })
      if (method === 'getGraph') return managementGraph([{ id: 'memory-a', kind: 'memory', status: archived ? 'archived' : 'active' }], args, archived ? 'r2' : 'r1')
      if (method === 'archiveMemory') { archived = true; return { ok: true } }
      if (method === 'deleteMemory') return deletion.promise
      return {}
    } })
  let tree = await panel.flush()
  action(tree, 'gsManage').props.onClick(); tree = await panel.flush()
  const reads = calls.filter(row => row.method === 'getGraph' && Object.hasOwn(row.args, 'includeOrphans')).length
  managerRows(tree)[0].props.onClick()
  tree = await panel.flush()
  pick(tree, node => node.type === 'button' && node.props['aria-label'] === 'gsRemoveNode')[0].props.onClick()
  tree = await panel.flush()
  assert.equal(calls.filter(row => row.method === 'archiveMemory').length, 0, 'first confirmation cannot archive')
  pick(tree, node => node.type === 'button' && node.props['aria-label'] === 'gsRemoveNode')[0].props.onClick()
  tree = await panel.flush()
  assert.equal(archived, true)
  assert.deepEqual(calls.filter(row => ['archiveMemory', 'deleteMemory'].includes(row.method)).map(row => row.method), ['archiveMemory', 'deleteMemory'])
  assert.ok(calls.filter(row => row.method === 'getGraph' && Object.hasOwn(row.args, 'includeOrphans')).length > reads,
    'the committed archive refreshes bounded manager data before delete completes')
  assert.deepEqual(managerRows(tree).map(row => row.props.key), ['memory-a'], 'management retains archived history')
  assert.equal(pick(managerRows(tree), node => node.type === 'span' && node.props.children === 'stArchived').length, 1)
  deletion.reject(new Error('delete forbidden')); await tick(); tree = await panel.flush()
  assert.deepEqual(managerRows(tree).map(row => row.props.key), ['memory-a'])
  assert.equal(pick(managerRows(tree), node => node.type === 'span' && node.props.children === 'stArchived').length, 1)
  assert.ok(pick(tree, node => node.props?.children === 'delete forbidden').length, 'the second-step failure remains visible')
  assert.equal(action(tree, 'gsRemoveNode').props.disabled, false, 'the failed delete releases its own busy state')
  panel.close()
})

test('bounded manager displays memory lifecycle status without treating it as entity confirmation', async () => {
  const ui = client()
  const statuses = ['active', 'archived', 'suppressed', 'superseded', 'pending_review', 'expired']
  const labels = ['stActive', 'stArchived', 'stSuppressed', 'stSuperseded', 'stPendingReview', 'stExpired']
  const nodes = statuses.map(status => ({ id: 'memory-' + status, kind: 'memory', status }))
  nodes.push({ id: 'memory-legacy', kind: 'memory' }, { id: 'entity-confirmed', kind: 'person', status: 'confirmed' })
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, libraries: [{ id: 'lib-a' }],
    call: async (method, args) => method === 'getGraph' ? managementGraph(nodes, args) : {} })
  let tree = await panel.flush()
  action(tree, 'gsManage').props.onClick(); tree = await panel.flush()
  for (const [index, status] of statuses.entries()) {
    const row = managerRows(tree).find(row => row.props.key === 'memory-' + status)
    assert.equal(pick(row, node => node.type === 'span' && node.props.children === labels[index]).length, 1, status)
    assert.equal(pick(row, node => node.props?.children === 'gsConfirmed').length, 0, status + ' is not an entity confirmation')
  }
  const legacy = managerRows(tree).find(row => row.props.key === 'memory-legacy')
  assert.equal(pick(legacy, node => node.type === 'span' && node.props.children === 'stActive').length, 1)
  const entity = managerRows(tree).find(row => row.props.key === 'entity-confirmed')
  assert.equal(pick(entity, node => node.type === 'span' && node.props.children === 'gsConfirmed').length, 1)
  panel.close()
})

test('graph edit reads cannot reopen after selection, library, add-form changes or unmount', async () => {
  for (const change of ['selection', 'library', 'add', 'unmount']) {
    const ui = client(), gate = defer(), calls = []
    const panel = ui.render(ui.GraphStudioPanel, { t: key => key, libraries: [{ id: 'lib-a' }, { id: 'lib-b' }],
      call: async (method, args) => {
        calls.push({ method, args })
        if (method === 'getGraph') return managementGraph(['a', 'b'].map(id => ({ id, kind: 'memory' })), args)
        if (method === 'getMemory') return gate.promise
        return {}
      } })
    let tree = await panel.flush()
    action(tree, 'gsManage').props.onClick(); tree = await panel.flush()
    const manageRow = id => pick(tree, node => node.props?.className?.startsWith('dshm-gs-mgr-row') && node.props.key === id)[0]
    manageRow('a').props.onClick(); tree = await panel.flush()
    pick(tree, node => node.type === 'button' && node.props['aria-label'] === 'gsEditNode')[0].props.onClick()
    tree = await panel.flush()
    assert.equal(calls.filter(row => row.method === 'getMemory').length, 1)
    if (change === 'selection') manageRow('b').props.onClick()
    if (change === 'library') pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'gsManagerScope')[0].props.onChange({ target: { value: 'lib-b' } })
    if (change === 'add') pick(tree, node => node.type === 'button' && node.props.title === 'gsAddNode')[0].props.onClick()
    if (change === 'unmount') panel.close()
    else tree = panel.draw()
    gate.resolve({ entry: { title: 'OLD A', content: 'Old complete body', layer: 'long_term' } })
    await tick()
    if (change === 'unmount') {
      assert.equal(panel.dirty, false, 'an unmounted read must not schedule state updates')
      continue
    }
    tree = await panel.flush()
    assert.equal(pick(tree, node => node.type === 'button' && node.props.children === 'save').length, 0, change + ' cancels the stale save target')
    assert.equal(pick(tree, node => node.type === 'input' && node.props.value === 'OLD A').length, 0)
    panel.close()
  }
})

test('an old graph save completion cannot close a new node draft or release its busy state', async () => {
  const ui = client(), gate = defer(), writes = []
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, libraries: [{ id: 'lib-a' }],
    call: async (method, args) => {
      if (method === 'getGraph') return managementGraph(['a', 'b'].map(id => ({ id, kind: 'memory' })), args)
      if (method === 'getMemory') return { entry: { title: args.id, content: 'Full body ' + args.id, layer: 'long_term' } }
      if (method === 'updateMemory') { writes.push(args); return gate.promise }
      return {}
    } })
  let tree = await panel.flush()
  action(tree, 'gsManage').props.onClick(); tree = await panel.flush()
  const row = id => pick(tree, node => node.props?.className?.startsWith('dshm-gs-mgr-row') && node.props.key === id)[0]
  const edit = () => pick(tree, node => node.type === 'button' && node.props['aria-label'] === 'gsEditNode')[0].props.onClick()
  row('a').props.onClick(); tree = await panel.flush()
  edit(); tree = await panel.flush()
  pick(tree, node => node.type === 'button' && node.props.children === 'save')[0].props.onClick()
  tree = await panel.flush()
  row('b').props.onClick(); tree = await panel.flush()
  edit(); tree = await panel.flush()
  pick(tree, node => node.type === 'textarea' && node.props['aria-label'] === 'memoryContent')[0].props.onChange({ target: { value: 'UNSAVED B' } })
  tree = await panel.flush()
  gate.resolve({ ok: true }); await tick(); tree = await panel.flush()
  assert.deepEqual(writes.map(args => args.id), ['a'])
  assert.equal(pick(tree, node => node.type === 'textarea' && node.props['aria-label'] === 'memoryContent')[0].props.value, 'UNSAVED B')
  assert.equal(pick(tree, node => node.type === 'button' && node.props.children === 'save')[0].props.disabled, false)
  panel.close()
})

test('unlinked entities remain discoverable, editable and explicitly deletable without entering the default canvas', async () => {
  const ui = client(), calls = []
  let entity = null
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, libraries: [{ id: 'lib-a' }], call: async (method, args) => {
    calls.push({ method, args })
    if (method === 'getGraph') return managementGraph(entity && args.includeOrphans ? [{ ...entity, title: entity.name, degree: 0 }] : [], args)
    if (method === 'createEntity') return entity = { id: 'ent-unique', name: args.name, kind: 'person', status: 'confirmed', aliases: ['Existing alias'] }
    if (method === 'listEntities') { assert.equal(args.entityId, entity.id); return { items: [entity], total: 1 } }
    if (method === 'renameEntity') { entity = { ...entity, name: args.name, aliases: args.aliases }; return entity }
    if (method === 'deleteEntity') { assert.equal(args.entityId, entity.id); entity = null; return { ok: true } }
    throw new Error(method)
  } })
  let tree = await panel.flush()
  assert.equal(calls.length, 1, 'folded management performs no additional reads')
  action(tree, 'gsManage').props.onClick(); tree = await panel.flush()
  assert.equal(managerRows(tree).length, 0)
  assert.equal(pick(tree, node => node.props?.role === 'note' && node.props.children === 'orphanPruneHint').length, 0)
  action(tree, 'gsAddNode').props.onClick(); tree = await panel.flush()
  action(tree, 'gsNodeEntity').props.onClick(); tree = await panel.flush()
  pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'entityName')[0].props.onChange({ target: { value: 'Unique orphan' } })
  tree = await panel.flush(); action(tree, 'add').props.onClick(); tree = await panel.flush()
  assert.equal(managerRows(tree).length, 1)
  assert.equal(managerRows(tree)[0].props.key, 'ent-unique')
  assert.equal(pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'gsIncludeOrphans')[0].props.checked, true)
  assert.equal(pick(tree, node => node.props?.role === 'note' && node.props.children === 'orphanPruneHint').length, 1)
  assert.ok(calls.some(row => row.method === 'getGraph' && row.args.focusId === 'ent-unique' && row.args.depth === 0))
  assert.equal(pick(tree, node => node.type?.name === 'GraphCanvas')[0].props.graph.nodes.length, 0)
  action(tree, 'refresh').props.onClick(); tree = await panel.flush()
  assert.equal(managerRows(tree)[0].props.key, entity.id, 'refresh reads the persisted ID rather than an optimistic row')
  action(tree, 'gsEditNode').props.onClick(); tree = await panel.flush()
  assert.equal(pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'entityAliases')[0].props.value, 'Existing alias')
  pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'entityName')[0].props.onChange({ target: { value: 'Renamed orphan' } })
  tree = await panel.flush(); action(tree, 'save').props.onClick(); tree = await panel.flush()
  assert.equal(entity.name, 'Renamed orphan')
  assert.deepEqual(Array.from(entity.aliases), ['Existing alias'])
  assert.equal(action(tree, 'gsRemoveNode').props.disabled, false)
  action(tree, 'gsRemoveNode').props.onClick(); tree = await panel.flush()
  assert.equal(calls.filter(row => row.method === 'deleteEntity').length, 0)
  action(tree, 'gsRemoveNode').props.onClick(); tree = await panel.flush()
  assert.equal(calls.filter(row => row.method === 'deleteEntity').length, 1)
  assert.equal(managerRows(tree).length, 0)
  assert.equal(pick(tree, node => node.type?.name === 'GraphCanvas')[0].props.graph.nodes.length, 0)
  panel.close()
})

test('management replaces 60 row pages, restarts a changed revision and stops after two automatic restarts', async () => {
  const ui = client(), calls = [], all = rows(0, 125).map(row => ({ ...row, kind: 'memory', title: row.id }))
  let revision = 'r1', changeOnNext = false, churn = false, serial = 0
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, libraries: [{ id: 'lib-a' }], call: async (method, args) => {
    calls.push({ method, args })
    if (changeOnNext && args.offset === 60) { changeOnNext = false; revision = 'r2' }
    const page = managementGraph(all, args, churn ? 'churn-' + serial++ : revision)
    return churn ? { ...page, nextOffset: 0 } : page
  } })
  let tree = await panel.flush()
  action(tree, 'gsManage').props.onClick(); tree = await panel.flush()
  assert.equal(managerRows(tree).length, 60)
  const firstIds = managerRows(tree).map(row => row.props.key)
  const before = calls.length
  await tick(); tree = await panel.flush(); assert.equal(calls.length, before, 'no background draining')
  action(tree, 'gsManagerNext').props.onClick(); tree = await panel.flush()
  assert.equal(managerRows(tree).length, 60)
  assert.ok(managerRows(tree).every(row => !firstIds.includes(row.props.key)))
  action(tree, 'gsManagerPrevious').props.onClick(); tree = await panel.flush()
  assert.deepEqual(managerRows(tree).map(row => row.props.key), firstIds)
  changeOnNext = true
  action(tree, 'gsManagerNext').props.onClick(); tree = await panel.flush()
  assert.deepEqual(managerRows(tree).map(row => row.props.key), firstIds, 'changed revisions restart at zero instead of blending snapshots')
  assert.equal(action(tree, 'gsManagerPrevious').props.disabled, true)
  assert.ok(calls.filter(row => Object.hasOwn(row.args, 'includeOrphans')).every(row => row.args.limit === 1 || row.args.limit === 60))
  churn = true
  const churnStart = calls.length
  action(tree, 'refresh').props.onClick(); tree = await panel.flush()
  assert.equal(calls.length - churnStart, 3, 'invalid page retries stop after the initial attempt plus two restarts without duplicate metadata reads')
  assert.equal(managerRows(tree).length, 0)
  assert.ok(pick(tree, node => node.props?.role === 'alert' && node.props.children.includes('gsManagerChanged')).length)
  panel.close()
})

test('exact entity editing accepts missing legacy aliases but refuses malformed aliases without a destructive save', async () => {
  for (const aliases of [undefined, null, 'broken']) {
    const ui = client(), calls = [], entity = { id: 'ent-legacy', name: 'Legacy', kind: 'person', ...(aliases === undefined ? {} : { aliases }) }
    const panel = ui.render(ui.GraphStudioPanel, { t: key => key, libraries: [{ id: 'lib-a' }], call: async (method, args) => {
      calls.push({ method, args })
      if (method === 'getGraph') return managementGraph([{ ...entity, title: entity.name }], args)
      if (method === 'listEntities') return { items: [entity], total: 1 }
      return { ok: true }
    } })
    let tree = await panel.flush()
    action(tree, 'gsManage').props.onClick(); tree = await panel.flush()
    managerRows(tree)[0].props.onClick(); tree = await panel.flush()
    action(tree, 'gsEditNode').props.onClick(); tree = await panel.flush()
    if (aliases === undefined) {
      assert.equal(pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'entityAliases')[0].props.value, '')
      action(tree, 'save').props.onClick(); tree = await panel.flush()
      assert.deepEqual(Array.from(calls.find(row => row.method === 'renameEntity').args.aliases), [])
    } else {
      assert.equal(pick(tree, node => node.type === 'button' && node.props.children === 'save').length, 0)
      assert.equal(calls.filter(row => row.method === 'renameEntity').length, 0)
    }
    assert.equal(calls.find(row => row.method === 'listEntities').args.entityId, 'ent-legacy')
    panel.close()
  }
})

test('all-library manager pages across libraries, namespaces duplicate ids and edits the owning library', async () => {
  const ui = client(), calls = []
  const libraries = [{ id: 'lib-a', name: 'Library A' }, { id: 'lib-b', name: 'Library B' }]
  const all = rows(0, 35).map(row => ({ ...row, kind: 'memory', title: 'Shared title ' + row.id }))
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, sessionId: 'session-a', libraries,
    call: async (method, args) => {
      calls.push({ method, args })
      if (method === 'getGraph') return managementGraph(all, args, args.libraryId + '-r1')
      if (method === 'getMemory') return { entry: { title: 'Full B', content: 'Complete B body' } }
      return { ok: true }
    } })
  let tree = await panel.flush()
  action(tree, 'gsManage').props.onClick(); tree = await panel.flush()
  pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'gsManagerScope')[0].props.onChange({ target: { value: 'all' } })
  tree = await panel.flush()
  assert.equal(managerRows(tree).length, 60)
  assert.equal(new Set(managerRows(tree).map(row => row.props.key)).size, 60)
  assert.equal(pick(tree, node => node.props?.className === 'dshm-gs-mgr-library').length, 60)
  const b = managerRows(tree).find(row => JSON.parse(row.props.key)[0] === 'lib-b')
  const rawId = JSON.parse(b.props.key)[1]
  b.props.onClick(); tree = await panel.flush()
  action(tree, 'gsEditNode').props.onClick(); tree = await panel.flush()
  assert.deepEqual(JSON.parse(JSON.stringify(calls.find(row => row.method === 'getMemory').args)), { libraryId: 'lib-b', id: rawId })
  action(tree, 'save').props.onClick(); tree = await panel.flush()
  assert.equal(calls.find(row => row.method === 'updateMemory').args.libraryId, 'lib-b')
  assert.equal(calls.find(row => row.method === 'updateMemory').args.id, rawId)
  const page1 = new Set(managerRows(tree).map(row => row.props.key))
  action(tree, 'gsManagerNext').props.onClick(); tree = await panel.flush()
  assert.equal(managerRows(tree).length, 10)
  assert.ok(managerRows(tree).every(row => !page1.has(row.props.key)))
  assert.equal(action(tree, 'gsManagerNext').props.disabled, true)
  assert.ok(calls.filter(row => Object.hasOwn(row.args, 'includeOrphans')).every(row => row.args.libraryId !== 'all' && row.args.limit <= 60))
  panel.close()
})

test('merged management opens all libraries and rejects stale page and creation completions', async () => {
  const ui = client(), calls = [], oldPage = defer(), oldCreate = defer()
  const all = rows(0, 70).map(row => ({ ...row, kind: 'memory', title: row.id }))
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, sessionId: 'session-a', libraries: [{ id: 'lib-a' }, { id: 'lib-b' }], call: async (method, args) => {
    calls.push({ method, args })
    if (method === 'createEntity') return oldCreate.promise
    if (Object.hasOwn(args, 'includeOrphans') && args.libraryId === 'lib-a' && args.offset === 60) return oldPage.promise
    return managementGraph(args.libraryId === 'lib-a' ? all : [{ id: 'b', title: 'B', kind: 'memory' }], args)
  } })
  let tree = await panel.flush()
  pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'currentLibrary')[0].props.onChange({ target: { value: '__global__' } })
  tree = await panel.flush(); const before = calls.length
  action(tree, 'gsManage').props.onClick(); tree = await panel.flush()
  assert.ok(calls.length > before)
  assert.equal(managerRows(tree).length, 60)
  assert.equal(action(tree, 'gsAddNode').props.disabled, false)
  assert.ok(calls.filter(row => Object.hasOwn(row.args, 'includeOrphans')).every(row => row.args.sessionId === undefined))
  const choose = value => pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'gsManagerScope')[0].props.onChange({ target: { value } })
  choose('lib-a'); tree = await panel.flush()
  action(tree, 'gsManagerNext').props.onClick(); tree = await panel.flush()
  choose('lib-b'); tree = await panel.flush()
  oldPage.resolve(managementGraph(all, { overview: true, bbox: { minX: -1e5, minY: -1e5, maxX: 1e5, maxY: 1e5 }, zoom: 1, offset: 60, limit: 60 }))
  tree = await panel.flush()
  assert.deepEqual(managerRows(tree).map(row => row.props.key), ['b'])
  choose('lib-a'); tree = await panel.flush()
  action(tree, 'gsAddNode').props.onClick(); tree = await panel.flush()
  action(tree, 'gsNodeEntity').props.onClick(); tree = await panel.flush()
  pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'entityName')[0].props.onChange({ target: { value: 'A only' } })
  tree = await panel.flush(); action(tree, 'add').props.onClick(); tree = await panel.flush()
  choose('lib-b'); tree = await panel.flush()
  oldCreate.resolve({ id: 'ent-a', name: 'A only' }); tree = await panel.flush()
  assert.equal(pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'gsManagerScope')[0].props.value, 'lib-b')
  assert.ok(!managerRows(tree).some(row => row.props.key === 'ent-a'))
  assert.equal(calls.find(row => row.method === 'createEntity').args.libraryId, 'lib-a')
  assert.ok(calls.filter(row => Object.hasOwn(row.args, 'includeOrphans') && row.args.libraryId === 'lib-b').every(row => row.args.sessionId === undefined))
  panel.close()
})

test('orphan focus never removes domain or session restrictions and disables unavailable edits', async () => {
  const ui = client(), calls = []
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, sessionId: 'restricted', libraries: [{ id: 'lib-a' }], call: async (method, args) => {
    calls.push({ method, args })
    if (method === 'createEntity') return { id: 'ent-invisible', name: args.name }
    return managementGraph([], args)
  } })
  let tree = await panel.flush()
  pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'gsDomain')[0].props.onChange({ target: { value: 'coding' } })
  tree = await panel.flush(); action(tree, 'gsManage').props.onClick(); tree = await panel.flush()
  action(tree, 'gsAddNode').props.onClick(); tree = await panel.flush()
  action(tree, 'gsNodeEntity').props.onClick(); tree = await panel.flush()
  pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'entityName')[0].props.onChange({ target: { value: 'Invisible entity' } })
  tree = await panel.flush(); action(tree, 'add').props.onClick(); tree = await panel.flush()
  assert.equal(managerRows(tree).length, 0)
  assert.equal(action(tree, 'gsEditNode').props.disabled, true)
  assert.equal(action(tree, 'gsRemoveNode').props.disabled, true)
  assert.ok(pick(tree, node => node.props?.role === 'alert' && node.props.children.includes('gsManagerUnavailable')).length)
  assert.ok(calls.filter(row => row.args.focusId).every(row => row.args.domain === 'coding' && row.args.sessionId === 'restricted'))
  assert.ok(!calls.some(row => row.method === 'listEntities'))
  panel.close()
})

test('manager search debounces server queries and ignores old replies and unmounted reads', async () => {
  const ui = client(), calls = [], old = defer(), leaving = defer()
  const all = rows(0, 130).map(row => ({ ...row, kind: 'memory', title: 'Other ' + row.id }))
  all.push({ id: 'ent-last', kind: 'person', title: 'Target outside the first page' })
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, sessionId: 'session-a', libraries: [{ id: 'lib-a' }], call: async (method, args) => {
    calls.push({ method, args })
    if (Object.hasOwn(args, 'includeOrphans') && args.query === 'old') return old.promise
    if (Object.hasOwn(args, 'includeOrphans') && args.query === 'leaving') return leaving.promise
    return managementGraph(all, args)
  } })
  let tree = await panel.flush()
  action(tree, 'gsManage').props.onClick(); tree = await panel.flush()
  const search = text => pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'gsSearch')[0].props.onChange({ target: { value: text } })
  search('old'); tree = await panel.flush()
  assert.equal(managerRows(tree).length, 0, 'raw input immediately invalidates the previous management result')
  assert.ok(!calls.some(row => row.args.query === 'old'))
  await new Promise(resolve => setTimeout(resolve, 280)); tree = await panel.flush()
  assert.ok(calls.some(row => row.args.query === 'old' && Object.hasOwn(row.args, 'includeOrphans')))
  search('ent-last'); tree = await panel.flush()
  await new Promise(resolve => setTimeout(resolve, 280)); tree = await panel.flush()
  assert.deepEqual(managerRows(tree).map(row => row.props.key), ['ent-last'])
  old.resolve(managementGraph(all, { query: 'Other', limit: 60, offset: 0 })); tree = await panel.flush()
  assert.deepEqual(managerRows(tree).map(row => row.props.key), ['ent-last'])
  search('leaving'); tree = await panel.flush()
  await new Promise(resolve => setTimeout(resolve, 280)); tree = await panel.flush()
  panel.close(); panel.dirty = false
  leaving.resolve(managementGraph([], { query: 'leaving' })); await tick()
  assert.equal(panel.dirty, false)
  assert.ok(calls.filter(row => Object.hasOwn(row.args, 'includeOrphans')).every(row => row.args.sessionId === 'session-a'))
})

test('graph candidate entry defers candidate and ngram reads until opened and never executes a merge', async () => {
  const ui = client(), calls = [], summaries = []
  const pairs = Array.from({ length: 20 }, (_, i) => ({ sourceId: 'entity-' + i, targetId: 'target', reason: 'edit-distance' }))
  const props = { libraryId: 'lib-a', sessionId: 'credential', open: false, t: key => key,
    onSummary: value => summaries.push(value), call: async (method, args) => {
      calls.push({ method, args })
      return method === 'suggestEntityMerges' ? { items: pairs, total: 37, truncated: true, limit: 20 } : { entities: { provisional: [{ id: 'p', name: 'Pending', kind: 'person' }], confirmed: [] },
        tiers: { tier1: [{ term: 'Candidate' }, { term: 'Pending', entityId: 'p', entityStatus: 'provisional' }], tier2: [] } }
    } }
  const panel = ui.render(ui.GraphActionsPanel, props)
  await panel.flush()
  assert.equal(panel.value, null)
  assert.equal(calls.length, 0, 'the collapsed entry must not start pair scanning or full-body ngram statistics')
  assert.equal(summaries.at(-1).pending, null, 'not checked must never be represented as an exact zero')
  panel.draw({ ...props, open: true })
  let tree = await panel.flush()
  assert.deepEqual(calls.map(item => item.method), ['suggestEntityMerges', 'getAnchorCandidates'])
  assert.ok(calls.every(item => item.args.libraryId === 'lib-a' && item.args.sessionId === 'credential'))
  assert.equal(summaries.at(-1).pending, 38, 'the exact pair total and existing provisional entities count as pending; statistical nominations do not')
  assert.equal(summaries.at(-1).capped, false, 'a known server total is exact even when the visible batch is truncated')
  assert.equal(summaries.at(-1).loading, false)
  assert.equal(pick(tree, node => node.type === 'strong' && Array.isArray(node.props.children) && node.props.children.includes('gsReviewPending')).length, 1)
  assert.equal(pick(tree, node => node.type?.name === 'Button' && node.props.children === 'entityMergeAction').length, 21)
  assert.equal(calls.length, 2, 'opening or grouping candidates cannot perform writes')
  panel.draw({ ...props, open: false, refreshKey: 1 }); await panel.flush()
  assert.equal(calls.length, 2, 'a revision change while collapsed only invalidates the cached count')
  assert.equal(summaries.at(-1).pending, null)
  panel.draw({ ...props, open: true, refreshKey: 1 }); tree = await panel.flush()
  assert.equal(calls.length, 4)
  panel.close()
})

test('159 mixed rows show 25 actual pending entities and keep 134 suggestions collapsed', async () => {
  const ui = client(), summaries = []
  const provisional = Array.from({ length: 25 }, (_, i) => ({ id: 'pending-' + i, name: 'Person ' + i, kind: 'person' }))
  const tiers = { tier1: Array.from({ length: 37 }, (_, i) => ({ term: 'Evidenced ' + i })),
    tier2: Array.from({ length: 97 }, (_, i) => ({ term: 'Statistical ' + i })) }
  const panel = ui.render(ui.GraphActionsPanel, { libraryId: 'lib-a', open: true, t: key => key,
    onSummary: value => summaries.push(value), call: async method => method === 'suggestEntityMerges'
      ? { items: [], total: 0, totalExact: true, scanComplete: true }
      : { entities: { provisional }, tiers } })
  const tree = await panel.flush()
  assert.equal(summaries.at(-1).pending, 25)
  const suggestions = pick(tree, node => node.type === 'details' && pick(node, child => child.type === 'summary'
    && String(child.props.children).includes('anchorNominations')).length)[0]
  assert.ok(suggestions)
  assert.notEqual(suggestions.props.open, true)
  assert.ok(pick(suggestions, node => node.type === 'summary' && String(node.props.children).includes('134')).length)
  panel.close()
})

test('review navigation follows Manage and opens a separate full-page workspace', async () => {
  const ui = client()
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, libraries: [{ id: 'lib-a' }],
    call: async () => ({ nodes: [], edges: [], overview: true, mode: 'classic', domains: [] }) })
  let tree = await panel.flush()
  const navigation = pick(tree, node => node.type === 'div' && node.props.className === 'dshm-gs-seg')[0]
  assert.deepEqual(pick(navigation, node => node.type === 'button').map(node => node.props.children), ['graphView', 'gsManage', 'gsReviewWorkspace'])
  action(tree, 'gsReviewWorkspace').props.onClick()
  tree = await panel.flush()
  assert.ok(tree.props.className.includes('is-review'))
  const review = pick(tree, node => node.type?.name === 'GraphActionsPanel')[0]
  assert.equal(review.props.workspace, true)
  assert.equal(review.props.open, true)
  assert.equal(review.props.libraryId, 'lib-a')
  const inspector = pick(tree, node => node.props?.className === 'dshm-gs-inspector')[0]
  assert.equal(pick(inspector, node => node.type?.name === 'GraphActionsPanel').length, 0)
  panel.close()
})

test('the full-page workspace separates 25 pending names, 134 suggestions and history', async () => {
  const ui = client()
  const provisional = Array.from({ length: 25 }, (_, i) => ({ id: 'entity-' + i, name: 'Person ' + i, kind: 'person' }))
  const panel = ui.render(ui.GraphActionsPanel, { workspace: true, libraryId: 'lib-a', open: true, t: key => key,
    call: async method => method === 'listEntityMergeReviews' ? { items: [], total: 0, totalExact: true }
      : { entities: { provisional: [...provisional, { id: 'held', name: 'Held', reviewResult: 'hold' }] },
        tiers: { tier1: Array.from({ length: 37 }, (_, i) => ({ term: 'Evidenced ' + i })),
          tier2: Array.from({ length: 97 }, (_, i) => ({ term: 'Statistical ' + i })) } } })
  let tree = await panel.flush()
  const tabs = pick(tree, node => node.props?.role === 'tab')
  assert.deepEqual(tabs.map(node => node.props.children[0]), ['gsReviewEntities', 'gsReviewTerms', 'gsReviewMerges', 'gsReviewHistory'])
  assert.deepEqual(tabs.map(node => node.props.children[1].props.children), ['25', '134', '0', '1'])
  assert.equal(pick(tree, node => node.props?.className?.startsWith('dshm-review-row')).length, 25)
  tabs[1].props.onClick()
  tree = await panel.flush()
  assert.equal(pick(tree, node => node.props?.className?.startsWith('dshm-review-row')).length, 100)
  const observer = ui.observers.at(-1)
  assert.equal(observer.options.root, pick(tree, node => node.props?.className === 'dshm-review-list')[0].props.ref.current)
  observer.callback([{ isIntersecting: false }])
  tree = await panel.flush()
  assert.equal(pick(tree, node => node.props?.className?.startsWith('dshm-review-row')).length, 100)
  observer.callback([{ isIntersecting: true }]); observer.callback([{ isIntersecting: true }])
  tree = await panel.flush()
  assert.equal(pick(tree, node => node.props?.className?.startsWith('dshm-review-row')).length, 134)
  assert.equal(pick(tree, node => node.props?.className === 'dshm-review-name')[0].props.children, 'Evidenced 0')
  assert.equal(pick(tree, node => node.props?.className === 'dshm-review-foot')[0].props.children[0], 'reviewShowing')
  panel.close()
})

test('review names paint before the merge scan and remain usable during a background refresh', async () => {
  const ui = client(), mergeRead = defer(), secondRead = defer()
  let reads = 0
  const props = { workspace: true, libraryId: 'lib-a', open: true, refreshKey: 'first', t: key => key,
    call: async method => method === 'listEntityMergeReviews' ? mergeRead.promise : ++reads === 1
      ? { entities: { provisional: [{ id: 'one', name: 'Visible name' }] } } : secondRead.promise }
  const panel = ui.render(ui.GraphActionsPanel, props)
  let tree = await panel.flush()
  assert.equal(pick(tree, node => node.props?.className === 'dshm-review-name')[0].props.children, 'Visible name')
  mergeRead.resolve({ items: [], total: 0, totalExact: true })
  await panel.flush()
  panel.draw({ ...props, refreshKey: 'next' })
  tree = await panel.flush()
  assert.equal(pick(tree, node => node.props?.className === 'dshm-review-name')[0].props.children, 'Visible name')
  assert.equal(pick(tree, node => node.props?.className === 'dshm-review-list')[0].props.ref.current.scrollTop, 0)
  secondRead.resolve({ entities: { provisional: [{ id: 'two', name: 'Updated name' }] } })
  tree = await panel.flush()
  assert.equal(pick(tree, node => node.props?.className === 'dshm-review-name')[0].props.children, 'Updated name')
  panel.close()
})

test('switching entity review libraries reuses only that library cached rows while refreshing', async () => {
  const ui = client(), refresh = defer()
  const reads = new Map()
  const props = { libraries: [{ id: 'lib-a' }, { id: 'lib-b' }], initialLibraryId: 'lib-a', t: key => key,
    call: async (_method, args) => {
      reads.set(args.libraryId, (reads.get(args.libraryId) || 0) + 1)
      if (reads.get(args.libraryId) > 1) return refresh.promise
      return { items: [{ sourceId: args.libraryId, targetId: 'target', sourceName: args.libraryId, targetName: 'Target', reviewState: 'human' }], total: 1, totalExact: true }
    } }
  const panel = ui.render(ui.EntityMergeReviewPanel, props)
  let tree = await panel.flush()
  const select = () => pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'entityReviewLibrary')[0]
  select().props.onChange({ target: { value: 'lib-b' } })
  tree = await panel.flush()
  assert.equal(pick(tree, node => node.props?.className === 'dshm-entity-review-card')[0].props['data-library-id'], 'lib-b')
  select().props.onChange({ target: { value: 'lib-a' } })
  tree = await panel.flush()
  assert.equal(pick(tree, node => node.props?.className === 'dshm-entity-review-card')[0].props['data-library-id'], 'lib-a')
  assert.equal(pick(tree, node => node.props?.className === 'dshm-entity-review-content')[0].props['aria-busy'], true)
  refresh.resolve({ items: [], total: 0, totalExact: true })
  await panel.flush()
  panel.close()
})

test('batch cancellation uses each evidence token, retains failures and requires two matching clicks', async () => {
  const ui = client(), calls = [], dismissed = new Set()
  const entities = ['a', 'b', 'c'].map(id => ({ id, name: 'Name ' + id, kind: 'person' }))
  const panel = ui.render(ui.GraphActionsPanel, { workspace: true, libraryId: 'lib-b', sessionId: 'review-owner', open: true,
    t: key => key === 'reviewResult' ? '{n} processed, {failed} failed' : key, call: async (method, args) => {
      calls.push({ method, args })
      if (method === 'listEntityMergeReviews') return { items: [], total: 0, totalExact: true }
      if (method === 'getAnchorCandidates' && args.evidenceFor) return { reviewToken: args.evidenceFor.entityId.repeat(64) }
      if (method === 'getAnchorCandidates') return { entities: { provisional: entities.map(row => ({ ...row, reviewResult: dismissed.has(row.id) ? 'dismiss' : null })) } }
      if (method === 'resolveAnchorReview') {
        if (args.entityId === 'b') throw new Error('candidate changed')
        dismissed.add(args.entityId)
        return { ok: true, result: args.result }
      }
      throw new Error('unexpected method ' + method)
    } })
  let tree = await panel.flush()
  pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'reviewSelectAll')[0].props.onChange({ target: { checked: true } })
  tree = await panel.flush()
  pick(tree, node => node.type?.name === 'Button' && node.props.children === 'reviewCancel')[0].props.onClick()
  tree = await panel.flush()
  assert.equal(calls.filter(row => row.method === 'resolveAnchorReview').length, 0)
  pick(tree, node => node.type?.name === 'Button' && node.props.children === 'gsConfirmAction')[0].props.onClick()
  tree = await panel.flush(); tree = await panel.flush()
  const writes = calls.filter(row => row.method === 'resolveAnchorReview')
  assert.equal(writes.length, 3)
  assert.ok(writes.every(row => row.args.libraryId === 'lib-b' && row.args.sessionId === 'review-owner'
    && row.args.reviewToken === row.args.entityId.repeat(64) && row.args.result === 'dismiss' && row.args.confirmed === true))
  assert.deepEqual(pick(tree, node => node.props?.className === 'dshm-review-name').map(node => node.props.children), ['Name b'])
  assert.ok(pick(tree, node => node.props?.role === 'status' && node.props.children.includes('2 processed, 1 failed')
    && node.props.children.includes('candidate changed')).length)
  panel.close()
})

test('multi-entity merge uses the selected master and only the selected library', async () => {
  const ui = client(), calls = []
  const panel = ui.render(ui.GraphActionsPanel, { workspace: true, libraryId: 'lib-a', open: true, t: key => key,
    call: async (method, args) => {
      calls.push({ method, args })
      if (method === 'listEntityMergeReviews') return { items: [], total: 0, totalExact: true }
      return { entities: { provisional: ['a', 'b', 'c'].map(id => ({ id, name: 'Name ' + id, kind: 'person' })) } }
    } })
  let tree = await panel.flush()
  pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'reviewSelectAll')[0].props.onChange({ target: { checked: true } })
  tree = await panel.flush()
  pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'reviewTarget')[0].props.onChange({ target: { value: 'c' } })
  tree = await panel.flush()
  pick(tree, node => node.type?.name === 'Button' && node.props.children === 'reviewBatchMerge')[0].props.onClick()
  tree = await panel.flush()
  assert.equal(calls.filter(row => row.method === 'mergeEntities').length, 0)
  pick(tree, node => node.type?.name === 'Button' && node.props.children === 'gsConfirmAction')[0].props.onClick()
  await panel.flush()
  const write = calls.find(row => row.method === 'mergeEntities')
  assert.equal(write.args.libraryId, 'lib-a')
  assert.equal(write.args.sessionId, undefined)
  assert.equal(write.args.targetId, 'c')
  assert.deepEqual(Array.from(write.args.sourceIds), ['a', 'b'])
  panel.close()
})

test('bounded candidate batches are user driven, retain count lower bounds and never claim partial zero is exact', async () => {
  const ui = client(), calls = [], summaries = []
  const pair = n => ({ sourceId: 'source-' + n, targetId: 'target-' + n, reviewToken: String(n).repeat(64) })
  const pages = [
    { items: [], total: null, totalExact: false, discoveredTotal: 0, scanComplete: false, nextCursor: 'cursor-1', scanStart: 0, scannedPairs: 4096 },
    { items: [pair(1), pair(2)], total: null, totalExact: false, discoveredTotal: 2, scanComplete: false, nextCursor: 'cursor-2', scanStart: 4096, scannedPairs: 8192 },
    { items: [pair(3)], total: null, totalExact: false, discoveredTotal: 1, scanComplete: true, nextCursor: null, scanStart: 8192, scannedPairs: 10000 },
  ]
  const panel = ui.render(ui.GraphActionsPanel, { libraryId: 'lib-a', open: true, t: key => key,
    onSummary: value => summaries.push(value), call: async (method, args) => {
      calls.push({ method, args })
      return method === 'getAnchorCandidates' ? {} : { ...pages[args.cursor === 'cursor-1' ? 1 : args.cursor === 'cursor-2' ? 2 : 0], pairSpace: 10000, rejectedTotal: 8, limit: 20 }
    } })
  let tree = await panel.flush()
  assert.equal(summaries.at(-1).pending, 0)
  assert.equal(summaries.at(-1).capped, true, 'a zero-hit batch still has an unknown total')
  assert.ok(pick(tree, node => node.props?.children === 'gsReviewDiscovered').length)
  assert.ok(pick(tree, node => node.props?.children === 'gsReviewScanIncomplete').length)
  assert.equal(calls.filter(row => row.method === 'suggestEntityMerges').length, 1, 'no background scan loop')
  for (const [cursor, lowerBound, shown] of [['cursor-1', 2, 3], ['cursor-2', 3, 2]]) {
    pick(tree, node => node.type?.name === 'Button' && node.props.children === 'gsReviewContinue')[0].props.onClick()
    tree = await panel.flush()
    assert.equal(calls.filter(row => row.method === 'suggestEntityMerges').at(-1).args.cursor, cursor)
    assert.equal(summaries.at(-1).pending, lowerBound)
    assert.equal(summaries.at(-1).capped, true, 'reaching the end cannot invent a server exact total')
    assert.equal(pick(tree, node => node.type?.name === 'Button' && node.props.children === 'entityMergeAction').length, shown, 'only this batch plus the manual form is kept')
  }
  assert.equal(calls.filter(row => row.method === 'getAnchorCandidates').length, 1, 'continuations reuse the open panels anchor result')
  assert.equal(pick(tree, node => node.type?.name === 'Button' && node.props.children === 'gsReviewContinue').length, 0)
  assert.ok(pick(tree, node => node.props?.children === 'gsReviewScanComplete').length)
  pick(tree, node => node.type?.name === 'Button' && node.props.children === 'gsReviewRestart')[0].props.onClick()
  tree = await panel.flush()
  assert.equal(calls.filter(row => row.method === 'suggestEntityMerges').at(-1).args.cursor, undefined)
  assert.equal(summaries.at(-1).pending, 0, 'a restarted scan discards the previous snapshot count')
  panel.close()
})

test('a stale or failed candidate continuation resets once and stops if the fresh first read also fails', async () => {
  for (const code of ['ENTITY_MERGE_SCAN_STALE', 'NETWORK_FAILURE']) {
    const ui = client(), calls = [], summaries = []
    const panel = ui.render(ui.GraphActionsPanel, { libraryId: 'lib-a', open: true, t: key => key,
      onSummary: value => summaries.push(value), call: async (method, args) => {
        calls.push({ method, args })
        if (method === 'getAnchorCandidates') return {}
        if (calls.filter(row => row.method === method).length === 1) return { items: [], total: null, totalExact: false,
          discoveredTotal: 0, scanComplete: false, nextCursor: 'stale-cursor' }
        throw Object.assign(new Error('scan failed'), { code })
      } })
    let tree = await panel.flush()
    pick(tree, node => node.type?.name === 'Button' && node.props.children === 'gsReviewContinue')[0].props.onClick()
    tree = await panel.flush(); await tick(); tree = await panel.flush()
    const scans = calls.filter(row => row.method === 'suggestEntityMerges')
    assert.deepEqual(scans.map(row => row.args.cursor), [undefined, 'stale-cursor', undefined])
    assert.equal(summaries.at(-1).incomplete, true)
    assert.equal(summaries.at(-1).capped, true)
    assert.ok(pick(tree, node => node.props?.role === 'alert').length)
    assert.equal(pick(tree, node => node.type?.name === 'Button' && node.props.children === 'gsReviewContinue').length, 0)
    panel.close()
  }
})

test('candidate writes abandon the old cursor and require fresh confirmation after reloading the first batch', async () => {
  const ui = client(), calls = []
  const pair = { sourceId: 'source', targetId: 'target', reviewToken: 'd'.repeat(64) }
  const panel = ui.render(ui.GraphActionsPanel, { libraryId: 'lib-a', open: true, t: key => key, call: async (method, args) => {
    calls.push({ method, args })
    if (method === 'getAnchorCandidates') return {}
    if (method === 'setEntityMergeRejection') return { ok: true, rejected: true }
    return { items: [pair], total: null, totalExact: false, discoveredTotal: 1, scanComplete: false,
      nextCursor: args.cursor ? 'cursor-2' : 'cursor-1', rejectedTotal: 0 }
  } })
  let tree = await panel.flush()
  pick(tree, node => node.type?.name === 'Button' && node.props.children === 'gsReviewContinue')[0].props.onClick()
  tree = await panel.flush()
  pick(tree, node => node.type?.name === 'Button' && node.props.children === 'gsRejectMerge')[0].props.onClick()
  tree = await panel.flush()
  pick(tree, node => node.type?.name === 'Button' && node.props.children === 'gsConfirmAction')[0].props.onClick()
  tree = await panel.flush()
  assert.deepEqual(calls.filter(row => row.method === 'suggestEntityMerges').map(row => row.args.cursor), [undefined, 'cursor-1', undefined])
  assert.equal(pick(tree, node => node.type?.name === 'Button' && node.props.children === 'gsConfirmAction').length, 0)
  assert.equal(calls.filter(row => row.method === 'setEntityMergeRejection').length, 1)
  panel.close()
})

test('graph pair exclusion and restoration need two clicks and reload authoritative totals', async () => {
  const ui = client(), calls = [], summaries = []
  const pair = { sourceId: 'ent-source', targetId: 'ent-target', reason: 'containment', reviewToken: 'a'.repeat(64) }
  let rejected = false, changed = 0
  const panel = ui.render(ui.GraphActionsPanel, { libraryId: 'lib-b', open: true, t: key => key,
    onSummary: value => summaries.push(value), onChanged: () => { changed++ }, call: async (method, args) => {
      calls.push({ method, args })
      if (method === 'suggestEntityMerges') return { items: rejected ? [] : [pair], total: rejected ? 40 : 41, truncated: true, limit: 20,
        rejectedItems: rejected ? [pair] : [], rejectedTotal: Number(rejected), rejectedTruncated: false }
      if (method === 'getAnchorCandidates') return {}
      if (method === 'setEntityMergeRejection') { rejected = args.rejected; return { ok: true, ...args } }
      throw new Error('unexpected write ' + method)
    } })
  let tree = await panel.flush()
  assert.equal(summaries.at(-1).pending, 41)
  for (const [label, next, total] of [['gsRejectMerge', true, 40], ['gsRestoreMerge', false, 41]]) {
    const writesBefore = calls.filter(row => row.method === 'setEntityMergeRejection').length
    pick(tree, node => node.type?.name === 'Button' && node.props.children === label)[0].props.onClick()
    tree = await panel.flush()
    assert.equal(calls.filter(row => row.method === 'setEntityMergeRejection').length, writesBefore)
    pick(tree, node => node.type?.name === 'Button' && node.props.children === 'gsConfirmAction')[0].props.onClick()
    tree = await panel.flush()
    const write = calls.filter(row => row.method === 'setEntityMergeRejection').at(-1)
    assert.equal(write.args.libraryId, 'lib-b')
    assert.equal(write.args.sessionId, undefined)
    assert.equal(write.args.sourceId, pair.sourceId)
    assert.equal(write.args.targetId, pair.targetId)
    assert.equal(write.args.reviewToken, pair.reviewToken)
    assert.equal(write.args.confirmed, true)
    assert.equal(write.args.rejected, next)
    assert.equal(summaries.at(-1).pending, total)
    assert.equal(changed, writesBefore + 1)
    assert.equal(pick(tree, node => node.type?.name === 'Button' && node.props.children === 'gsRestoreMerge').length, Number(next))
  }
  assert.equal(calls.filter(row => row.method === 'suggestEntityMerges').length, 3, 'both writes read fresh server totals')
  panel.close()
})

test('graph pair rejection failure preserves pending work and never reports success', async () => {
  const ui = client(), summaries = []
  let changed = 0
  const panel = ui.render(ui.GraphActionsPanel, { libraryId: 'lib-a', open: true, t: key => key,
    onSummary: value => summaries.push(value), onChanged: () => { changed++ }, call: async method => {
      if (method === 'suggestEntityMerges') return { items: [{ sourceId: 'ent-a', targetId: 'ent-b', reviewToken: 'b'.repeat(64) }], total: 1, limit: 20 }
      if (method === 'getAnchorCandidates') return {}
      throw new Error('review permission denied')
    } })
  let tree = await panel.flush()
  pick(tree, node => node.type?.name === 'Button' && node.props.children === 'gsRejectMerge')[0].props.onClick()
  tree = await panel.flush()
  pick(tree, node => node.type?.name === 'Button' && node.props.children === 'gsConfirmAction')[0].props.onClick()
  tree = await panel.flush()
  assert.equal(summaries.at(-1).pending, 1)
  assert.equal(changed, 0)
  assert.ok(pick(tree, node => node.props?.role === 'status' && node.props.children === 'review permission denied').length)
  panel.close()
})

test('graph merge needs two matching clicks, routes source library and reports actual RPC impact', async () => {
  const ui = client(), calls = []
  let changed = 0
  const panel = ui.render(ui.GraphActionsPanel, { libraryId: 'lib-b', sessionId: null, open: true,
    t: key => key === 'entityMergeDone' ? '{from}>{to}:{links}:{aliases}' : key, onChanged: () => { changed++ },
    call: async (method, args) => {
      calls.push({ method, args })
      if (method === 'suggestEntityMerges') return { items: [{ sourceId: 's', targetId: 't', reason: 'containment', reviewToken: 'c'.repeat(64) }] }
      if (method === 'getAnchorCandidates') return { entities: { confirmed: [{ id: 's', name: 'Source' }, { id: 't', name: 'Target' }] } }
      return { remappedLinks: 7, aliases: ['alias'], relationships: { conflicts: [] } }
    } })
  let tree = await panel.flush()
  pick(tree, node => node.type?.name === 'Button' && node.props.children === 'entityMergeAction')[0].props.onClick()
  tree = await panel.flush()
  assert.equal(calls.filter(item => item.method === 'mergeEntities').length, 0)
  pick(tree, node => node.type?.name === 'Button' && node.props.children === 'gsConfirmAction')[0].props.onClick()
  tree = await panel.flush()
  const write = calls.find(item => item.method === 'mergeEntities')
  assert.equal(write.args.libraryId, 'lib-b')
  assert.equal(write.args.sessionId, undefined)
  assert.deepEqual(Array.from(write.args.sourceIds), ['s'])
  assert.equal(write.args.targetId, 't')
  assert.equal(write.args.reviewToken, 'c'.repeat(64))
  assert.equal(changed, 1)
  assert.ok(pick(tree, node => node.props?.role === 'status' && node.props.children === 'Source>Target:7:1').length)
  panel.close()
})

test('graph actions reject old candidate replies and do not repaint a new library after an old write', async () => {
  const ui = client(), oldRead = defer(), write = defer(), calls = []
  let changed = 0
  const props = { libraryId: 'lib-a', open: true, t: key => key, onChanged: () => { changed++ },
    call: async (method, args) => {
      calls.push({ method, args })
      if (method === 'suggestEntityMerges') return args.libraryId === 'lib-a' ? oldRead.promise : { items: [] }
      if (method === 'getAnchorCandidates') return { entities: { provisional: [{ id: args.libraryId, name: args.libraryId }] } }
      return write.promise
    } }
  const panel = ui.render(ui.GraphActionsPanel, props)
  await panel.flush()
  panel.draw({ ...props, libraryId: 'lib-b' })
  oldRead.resolve({ items: [{ sourceId: 'old', targetId: 'stale' }] })
  await tick()
  let tree = await panel.flush()
  assert.equal(pick(tree, node => node.type?.name === 'Button' && node.props.children === 'entityMergeAction').length, 1, 'only the disabled manual merge remains')
  pick(tree, node => node.type?.name === 'Button' && node.props.children === 'anchorConfirm')[0].props.onClick()
  tree = await panel.flush()
  pick(tree, node => node.type?.name === 'Button' && node.props.children === 'gsConfirmAction')[0].props.onClick()
  await panel.flush()
  panel.draw({ ...props, libraryId: 'lib-c' })
  write.resolve({ confirmed: ['lib-b'] })
  await tick(); tree = await panel.flush()
  assert.equal(changed, 0, 'the completed old write notifies other views but cannot refresh the new selection')
  assert.equal(calls.find(item => item.method === 'confirmEntities').args.libraryId, 'lib-b')
  assert.equal(pick(tree, node => node.props?.role === 'status').length, 0)
  panel.close()
})

test('graph candidate failures remain incomplete and graph data refresh preserves the camera fit key', async () => {
  const ui = client(), summaries = []
  const review = ui.render(ui.GraphActionsPanel, { libraryId: 'lib-a', open: true, t: key => key,
    onSummary: value => summaries.push(value), call: async method => { if (method === 'suggestEntityMerges') throw new Error('forbidden'); return {} } })
  const body = await review.flush()
  assert.equal(summaries.at(-1).incomplete, true)
  assert.ok(pick(body, node => node.props?.role === 'alert' && node.props.children === 'gsReviewUnavailable').length)
  review.close()
  const graph = ui.render(ui.GraphStudioPanel, { t: key => key, libraries: [{ id: 'lib-a' }],
    call: async () => ({ overview: true, mode: 'clusters', nodes: [], edges: [], domains: [] }) })
  let tree = await graph.flush()
  const fitKey = pick(tree, node => node.type?.name === 'GraphCanvas')[0].props.graph.fitKey
  pick(tree, node => node.type?.name === 'GraphActionsPanel')[0].props.onChanged()
  tree = await graph.flush()
  assert.equal(pick(tree, node => node.type?.name === 'GraphCanvas')[0].props.graph.fitKey, fitKey, 'a write must not trigger fit or discard pinned-node coordinates')
  let fits = 0
  pick(tree, node => node.type?.name === 'GraphCanvas')[0].props.apiRef.current = { fit: () => { fits++ } }
  assert.equal(pick(tree, node => node.type === 'button' && node.props.title === 'gsOverview').length, 0)
  pick(tree, node => node.type === 'button' && node.props['aria-label'] === 'graphFit')[0].props.onClick()
  tree = await graph.flush()
  assert.equal(fits, 1, 'the existing toolbar fits the canvas without a duplicate footer action')
  assert.equal(pick(tree, node => node.type?.name === 'GraphCanvas')[0].props.graph.fitKey, fitKey)
  graph.close()
})

test('management type and status filters apply before pagination in every selected library', async () => {
  const ui = client(), calls = []
  const libraries = [{ id: 'lib-a' }, { id: 'lib-b' }]
  const data = [...rows(0, 130).map(row => ({ ...row, kind: 'memory', status: 'active' })),
    ...rows(0, 75, 'z-person-').map((row, i) => ({ ...row, kind: 'person', title: row.id, status: i % 2 ? 'provisional' : 'confirmed' }))]
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, libraries,
    call: async (method, args) => { calls.push({ method, args }); return managementGraph(data, args) } })
  let tree = await panel.flush()
  action(tree, 'gsManage').props.onClick(); tree = await panel.flush()
  assert.equal(pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'currentLibrary').length, 0,
    'management has one owning library selector')
  pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'gsManagerScope')[0].props.onChange({ target: { value: 'all' } })
  tree = await panel.flush()
  assert.equal(managerRows(tree).length, 60)
  const select = label => pick(tree, node => node.type === 'select' && node.props['aria-label'] === label)[0]
  const before = calls.length
  select('gsAllKinds').props.onChange({ target: { value: 'person' } })
  tree = await panel.flush()
  assert.equal(managerRows(tree).length, 60, 'persons beyond the unfiltered first page are available')
  assert.ok(managerRows(tree).every(row => JSON.stringify(row).includes('person')))
  assert.ok(calls.slice(before).every(row => row.args.nodeKind === 'person' && row.args.limit <= 60))
  assert.deepEqual([...new Set(calls.slice(before).map(row => row.args.libraryId))].sort(), ['lib-a', 'lib-b'])
  const manager = pick(tree, node => node.props?.className === 'dshm-gs-manager')[0]
  const count = pick(manager, node => node.props?.className === 'dshm-gs-count' && node.props.children === 'gsManagerPage')
  assert.equal(count.length, 0, 'the footer is the single management pagination summary')
  const first = new Set(managerRows(tree).map(row => row.props.key))
  action(tree, 'gsManagerNext').props.onClick(); tree = await panel.flush()
  assert.equal(managerRows(tree).length, 60)
  assert.ok(managerRows(tree).every(row => !first.has(row.props.key)))
  const statusBefore = calls.length
  select('gsAllStatus').props.onChange({ target: { value: 'confirmed' } })
  tree = await panel.flush()
  assert.equal(action(tree, 'gsManagerPrevious').props.disabled, true, 'filter changes restart at offset zero')
  assert.equal(managerRows(tree).length, 60)
  assert.ok(calls.slice(statusBefore).every(row => row.args.nodeKind === 'person' && row.args.nodeStatus === 'confirmed'))
  panel.close()
})

test('manager delete control stays neutral until a selected node is armed', async () => {
  const ui = client(), panel = ui.render(ui.GraphStudioPanel, { t: key => key, libraries: [{ id: 'lib-a' }],
    call: async (method, args) => method === 'getGraph' ? managementGraph([], args) : {} })
  let tree = await panel.flush()
  action(tree, 'gsManage').props.onClick(); tree = await panel.flush()
  const remove = action(tree, 'gsRemoveNode')
  assert.equal(remove.props.disabled, true)
  assert.ok(!remove.props.className.includes('is-danger'))
  assert.equal(remove.props.children, 'gsRemoveNode', 'an empty selection never looks like a pending destructive confirmation')
  panel.close()
})

test('manager sort selector has a visible label separate from filter controls', async () => {
  const ui = client(), panel = ui.render(ui.GraphStudioPanel, { t: key => key, libraries: [{ id: 'lib-a' }],
    call: async (method, args) => method === 'getGraph' ? managementGraph([], args) : {} })
  let tree = await panel.flush()
  action(tree, 'gsManage').props.onClick(); tree = await panel.flush()
  const wrapper = pick(tree, node => node.props?.className === 'dshm-gs-mgr-sort')[0]
  assert.ok(wrapper)
  assert.equal(pick(wrapper, node => node.type === 'span')[0].props.children, 'gsSort')
  assert.equal(pick(wrapper, node => node.type === 'select')[0].props['aria-label'], 'gsSort')
  panel.close()
})

test('management searches issue one bounded page request and never load the hidden canvas', async () => {
  const ui = client(), calls = [], all = rows(0, 90).map(row => ({ ...row, kind: 'memory', title: 'Searchable memory ' + row.id }))
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, libraries: [{ id: 'lib-a' }],
    call: async (method, args) => { calls.push({ method, args }); return managementGraph(all, args) } })
  let tree = await panel.flush()
  const before = calls.length
  action(tree, 'gsManage').props.onClick(); tree = await panel.flush()
  assert.equal(calls.length - before, 1, 'a management page no longer asks for metadata and then the same graph')
  assert.equal(calls.at(-1).args.management, true)
  assert.equal(calls.at(-1).args.limit, 60)
  const searchBefore = calls.length
  pick(tree, node => node.type === 'input' && node.props['aria-label'] === 'gsSearch')[0].props.onChange({ target: { value: 'Searchable' } })
  await panel.flush(); await new Promise(resolve => setTimeout(resolve, 280)); tree = await panel.flush()
  assert.equal(calls.length - searchBefore, 1, 'search never triggers a parallel full-canvas query')
  assert.equal(calls.at(-1).args.management, true)
  assert.equal(calls.at(-1).args.query, 'Searchable')
  assert.equal(calls.at(-1).args.limit, 60)
  assert.equal(managerRows(tree).length, 60)
  panel.close()
})

test('graph management footer reports its library and filtered page total instead of canvas edge totals', async () => {
  const ui = client(), nodes = rows(0, 75).map(row => ({ ...row, kind: 'memory', title: row.id }))
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key === 'gsManagerPage' ? 'Loaded {n} / filtered total {total} · page sorting'
      : key === 'gsAllLibraries' ? 'All libraries' : key,
    libraries: [{ id: 'lib-a', name: 'Target library' }],
    call: async (method, args) => {
      if (method !== 'getGraph') return {}
      if (args.management) return managementGraph(nodes, args)
      return { overview: true, mode: 'classic', nodes: [{ id: 'canvas-node', kind: 'memory' }],
        edges: [{ from: 'canvas-node', to: 'canvas-node-2', kind: 'relation' }],
        totals: { nodes: 900, edges: 800 }, domains: [] }
    } })
  let tree = await panel.flush()
  action(tree, 'gsManage').props.onClick()
  tree = await panel.flush()
  const footer = pick(tree, node => node.type === 'footer')[0]
  assert.equal(footer.props.children.length, 2)
  assert.equal(footer.props.children[0].props.children, 'Target library')
  assert.equal(footer.props.children[1].props.children, 'Loaded 60 / filtered total 75 · page sorting')
  assert.equal(pick(footer, node => node.type === 'b').length, 0, 'paged management rows are not reported as whole-graph totals')
  panel.close()
})

test('management keeps long node IDs distinguishable and exposes the full ID on hover', async () => {
  const ui = client(), ids = ['ent-abcdefghijklmnop-01', 'ent-abcdefghijklmnop-02']
  const nodes = ids.map(id => ({ id, kind: 'person', title: 'Same entity name', status: 'confirmed' }))
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, libraries: [{ id: 'lib-a' }],
    call: async (method, args) => method === 'getGraph' ? managementGraph(nodes, args) : {} })
  let tree = await panel.flush()
  action(tree, 'gsManage').props.onClick(); tree = await panel.flush()
  const cells = ids.map(id => {
    const row = managerRows(tree).find(item => item.props.key === id)
    return pick(row, node => node.props?.className === 'dshm-gs-mgr-id')[0]
  })
  assert.deepEqual(cells.map(cell => cell.props.children), ids.map(id => `${id.slice(0, 4)}…${id.slice(-3)}`))
  assert.deepEqual(cells.map(cell => cell.props.title), ids)
  assert.notEqual(cells[0].props.children, cells[1].props.children, 'shared ID prefixes do not make rows look identical')
  panel.close()
})

test('management exposes full node titles when the table shortens them', async () => {
  const ui = client(), titles = ['Shared entity name with suffix 01', 'Shared entity name with suffix 02']
  const nodes = titles.map((title, index) => ({ id: `entity-${index}`, kind: 'person', title, status: 'confirmed' }))
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, libraries: [{ id: 'lib-a' }],
    call: async (method, args) => method === 'getGraph' ? managementGraph(nodes, args) : {} })
  let tree = await panel.flush()
  action(tree, 'gsManage').props.onClick(); tree = await panel.flush()
  const cells = titles.map((_, index) => {
    const row = managerRows(tree).find(item => item.props.key === `entity-${index}`)
    return pick(row, node => node.props?.className === 'dshm-gs-mgr-title')[0]
  })
  assert.deepEqual(cells.map(cell => cell.props.title), titles)
  assert.deepEqual(cells.map(cell => cell.props.children[0]), titles)
  panel.close()
})

test('PNG export belongs to graph view and management cannot export its hidden canvas', async () => {
  const ui = client(); let exports = 0, clicks = 0
  ui.context.document.createElement = tag => {
    assert.equal(tag, 'a')
    return { click: () => { clicks++ }, remove() {} }
  }
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key, libraries: [{ id: 'lib-a' }],
    call: async (method, args) => {
      if (method !== 'getGraph') return {}
      if (args.management) return managementGraph(rows(0, 2), args)
      return { overview: true, mode: 'classic', nodes: rows(0, 2), edges: [], totals: { nodes: 2, edges: 0 }, domains: [] }
    } })
  let tree = await panel.flush()
  const canvas = pick(tree, node => node.type?.name === 'GraphCanvas')[0]
  canvas.props.apiRef.current = { exportPng: () => { exports++; return 'data:image/png;base64,test' } }
  const toolbarExport = () => pick(tree, node => node.type === 'button' && node.props.title === 'gsExport'
    && node.props.className.includes('is-graph-control'))[0]
  toolbarExport().props.onClick()
  assert.equal(exports, 1)
  assert.equal(clicks, 1)
  action(tree, 'gsManage').props.onClick()
  tree = await panel.flush()
  const manager = pick(tree, node => node.props?.className === 'dshm-gs-manager')[0]
  assert.equal(pick(manager, node => node.type === 'button' && node.props.title === 'gsExport').length, 0,
    'the paginated manager has no canvas export button')
  toolbarExport().props.onClick()
  assert.equal(exports, 1, 'a hidden graph toolbar event cannot export while management is active')
  assert.equal(clicks, 1)
  panel.close()
})

test('graph rule counts only include rules available in the current graph', async () => {
  const ui = client(), graphByLibrary = {
    'lib-a': ['legacy-a', 'legacy-b'],
    'lib-b': ['current'],
    'lib-c': [],
  }
  const panel = ui.render(ui.GraphStudioPanel, { t: key => key,
    libraries: [{ id: 'lib-a' }, { id: 'lib-b' }, { id: 'lib-c' }],
    call: async (method, args) => {
      if (method !== 'getGraph') return {}
      const rules = graphByLibrary[args.libraryId] || []
      return { mode: 'classic', nodes: rules.flatMap((_, index) => [{ id: `from-${index}` }, { id: `to-${index}` }]),
        edges: rules.map((rule, index) => ({ from: `from-${index}`, to: `to-${index}`, rule })), domains: [] }
    } })
  let tree = await panel.flush()
  const count = () => pick(tree, node => node.props?.className === 'dshm-gs-count'
    && node.type === 'span')[0]?.props.children
  const selectLibrary = async libraryId => {
    pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'currentLibrary')[0]
      .props.onChange({ target: { value: libraryId } })
    tree = await panel.flush()
  }
  const rulesButton = () => action(tree, 'gsRules')
  rulesButton().props.onClick()
  tree = await panel.flush()
  const disableRule = async rule => {
    const popup = pick(tree, node => node.props?.className?.startsWith('dshm-gs-pop'))[0]
    const label = pick(popup, node => node.type === 'label'
      && JSON.stringify(node.props.children).includes(rule))[0]
    assert.ok(label, `missing rule checkbox for ${rule}`)
    label.props.children[0].props.onChange()
    tree = await panel.flush()
  }
  assert.equal(count(), '2/2')
  await disableRule('legacy-a')
  await disableRule('legacy-b')
  assert.equal(count(), '0/2')
  await selectLibrary('lib-b')
  assert.equal(count(), '1/1', 'disabled rules from the previous graph do not reduce this graph count')
  await selectLibrary('lib-c')
  assert.equal(count(), '0/0', 'an empty graph never shows a negative enabled-rule count')
  panel.close()
})

test('standalone session actions require an explicit conversation and verify scope/domain write read-backs', async () => {
  const ui = client(), calls = []
  let domain = 'rp', enabled = true
  const panel = ui.render(ui.SessionActionsPanel, { t: key => key, libraries: [{ id: 'lib-a' }],
    call: async (method, args) => {
      calls.push({ method, args })
      if (method === 'listSessions') return { sessions: [{ id: 'session-a', cwd: 'D:/fixture', title: 'Fixture' }] }
      if (method === 'setDomain') { domain = args.domain; return {} }
      if (method === 'setSessionScope') { enabled = args.useLibrary; return {} }
      return { binding: { libraryId: 'lib-a', memoryContext: {} }, domain, domains: ['rp', 'coding'], folder: { useLibrary: true, useGlobal: true },
        effective: { useLibrary: enabled, useGlobal: true } }
    } })
  let tree = await panel.flush()
  assert.deepEqual(calls.map(row => row.method), ['listSessions'], 'a standalone page never guesses the active host conversation')
  pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'sessionActionsPick')[0].props.onChange({ target: { value: 'session-a' } })
  tree = await panel.flush()
  for (const label of ['usePrivate', 'useGlobal']) {
    assert.equal(pick(tree, node => node.type === 'span' && node.props.children === label).length, 1, 'each session scope switch has a visible label')
  }
  pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'domain')[0].props.onChange({ target: { value: 'coding' } })
  tree = await panel.flush()
  assert.deepEqual(calls.slice(-2).map(row => row.method), ['setDomain', 'getSidebarState'])
  assert.equal(calls.at(-1).args.sessionId, 'session-a')
  assert.equal(pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'domain')[0].props.value, 'coding')
  pick(tree, node => node.type?.name === 'Toggle' && node.props.label === 'usePrivate')[0].props.onChange(false)
  tree = await panel.flush()
  assert.equal(pick(tree, node => node.type?.name === 'Toggle' && node.props.label === 'usePrivate')[0].props.checked, false)
  assert.deepEqual(calls.slice(-2).map(row => row.method), ['setSessionScope', 'getSidebarState'])
  panel.close()
})

test('standalone session actions ignore an old write after a new conversation is selected', async () => {
  const ui = client(), pending = defer(), calls = []
  const panel = ui.render(ui.SessionActionsPanel, { t: key => key, libraries: [{ id: 'lib-a' }],
    call: async (method, args) => {
      calls.push({ method, args })
      if (method === 'listSessions') return { sessions: [{ id: 'a', cwd: 'D:/fixture' }, { id: 'b', cwd: 'D:/other' }] }
      if (method === 'setDomain') return pending.promise
      return { binding: { libraryId: 'lib-a' }, domain: args.sessionId === 'b' ? 'general' : 'rp', effective: { useLibrary: true, useGlobal: true } }
    } })
  let tree = await panel.flush()
  const choose = value => pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'sessionActionsPick')[0].props.onChange({ target: { value } })
  choose('a'); tree = await panel.flush()
  pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'domain')[0].props.onChange({ target: { value: 'coding' } })
  choose('b'); panel.draw()
  pending.resolve({}); await tick(); tree = await panel.flush()
  assert.equal(pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'domain')[0].props.value, 'general')
  assert.equal(calls.filter(row => row.method === 'getSidebarState' && row.args.sessionId === 'a').length, 1, 'an old completion must not refresh the old conversation')
  panel.close()
})

test('standalone session rebind uses setLibrary and a consolidation failure stays a failure', async () => {
  const ui = client(), calls = []
  let libraryId = 'lib-a'
  const panel = ui.render(ui.SessionActionsPanel, { t: key => key, libraries: [{ id: 'lib-a' }, { id: 'lib-b' }],
    call: async (method, args) => {
      calls.push({ method, args })
      if (method === 'listSessions') return { sessions: [{ id: 's', cwd: 'D:/fixture' }] }
      if (method === 'setLibrary') { libraryId = args.libraryId; return {} }
      if (method === 'generatePrivate') return { ok: false, error: 'fork unavailable' }
      return { binding: { libraryId }, domain: 'rp', effective: { useLibrary: true, useGlobal: true } }
    } })
  let tree = await panel.flush()
  pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'sessionActionsPick')[0].props.onChange({ target: { value: 's' } })
  tree = await panel.flush()
  pick(tree, node => node.type === 'select' && node.props['aria-label'] === 'sessionActionsLibrary')[0].props.onChange({ target: { value: 'lib-b' } })
  tree = await panel.flush()
  pick(tree, node => node.type?.name === 'Button' && node.props.children === 'sessionActionsBind')[0].props.onClick()
  tree = await panel.flush()
  assert.deepEqual(calls.slice(-2).map(row => row.method), ['setLibrary', 'getSidebarState'])
  assert.equal(libraryId, 'lib-b')
  pick(tree, node => node.type?.name === 'Button' && node.props.children === 'organize')[0].props.onClick()
  tree = await panel.flush()
  assert.equal(pick(tree, node => node.props?.role === 'status')[0].props.children, 'fork unavailable')
  panel.close()
})

test('package index drafts retain separators and reject credential-bearing or invalid URLs', async () => {
  const ui = client(), saved = []
  const panel = ui.render(ui.PipIndexesInput, { values: [], t: key => key, onChange: value => saved.push(Array.from(value)) })
  let tree = await panel.flush()
  let input = () => pick(tree, node => node.type === 'input')[0]
  input().props.onFocus()
  input().props.onChange({ target: { value: 'https://pypi.org/simple, ' } }); tree = await panel.flush()
  assert.equal(input().props.value, 'https://pypi.org/simple, ')
  assert.deepEqual(saved.at(-1), ['https://pypi.org/simple'])
  for (const value of ['https://user:secret@mirror.invalid/simple', 'https://mirror.invalid/simple?token=secret', 'file:///private', 'unfinished']) {
    const before = saved.length
    input().props.onChange({ target: { value } }); tree = await panel.flush()
    assert.equal(saved.length, before)
    assert.equal(input().props['aria-invalid'], true)
    assert.ok(pick(tree, node => node.props?.role === 'alert').length)
  }
  input().props.onChange({ target: { value: '' } }); tree = await panel.flush()
  assert.deepEqual(saved.at(-1), [])
  panel.close()
})
